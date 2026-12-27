"""Score frozen, source-matched timing labels; never fit offset, phase, tempo or meter."""
import argparse
import json
import math
import re
from pathlib import Path


def match(reference, predicted, tolerance, *, trace=None):
    """Maximum-cardinality monotonic match for sorted point times and fixed tolerance."""
    i = j = count = 0
    while i < len(reference) and j < len(predicted):
        delta = predicted[j] - reference[i]
        if abs(delta) <= tolerance + 1e-12:
            if trace is not None:
                trace["matched"].append([reference[i], predicted[j]])
            i += 1
            j += 1
            count += 1
        elif delta < 0:
            if trace is not None:
                trace["extra_prediction"].append(predicted[j])
            j += 1
        else:
            if trace is not None:
                trace["missed_reference"].append(reference[i])
            i += 1
    if trace is not None:
        trace["extra_prediction"].extend(predicted[j:])
        trace["missed_reference"].extend(reference[i:])
    return count


def inside(t, span):
    return span[0] <= t < span[1]


def validate_points(points, duration):
    if (any(not math.isfinite(t) or not 0 <= t < duration for t in points)
            or any(b <= a for a, b in zip(points, points[1:]))):
        raise ValueError("expected strictly increasing point times on the recording clock")


def validate_spans(spans, duration):
    if (any(not 0 <= a < b <= duration for a, b in spans)
            or any(b > c for (_, b), (c, _) in zip(spans, spans[1:]))):
        raise ValueError("expected ordered, nonoverlapping half-open windows")


def audit(reference, prediction, tolerances, *, trace_points=False):
    source = reference["source_sha256"]
    duration = reference["duration_s"]
    if not re.fullmatch(r"[a-f0-9]{64}", source) or source != prediction["source_sha256"]:
        raise ValueError("source SHA-256 mismatch")
    if not math.isfinite(duration) or duration <= 0 or duration != prediction["duration_s"]:
        raise ValueError("duration mismatch")
    if reference["basis"] not in {"independent_human", "publisher_aligned", "synthetic"}:
        raise ValueError("model output, saved corrections and acoustic proxies are not references")
    if prediction["origin"] != "automatic":
        raise ValueError("manual corrections must not be scored as automatic")
    if not tolerances or any(not math.isfinite(t) or t < 0 for t in tolerances):
        raise ValueError("expected finite nonnegative tolerances")
    result = dict(source_sha256=source, duration_s=duration, basis=reference["basis"],
                  meter_changes_reference=reference.get("meter_changes", []),
                  meter_caveat="Written meter is not validated by agreement on downbeat times.")
    no_pulse = reference.get("no_pulse", [])
    validate_spans(no_pulse, duration)
    for kind in ("beat", "downbeat"):
        windows = reference.get("windows", {}).get(kind, [])
        uncertain = reference.get("uncertain", {}).get(kind, [])
        validate_spans(windows, duration)
        validate_spans(uncertain, duration)
        if any(a < d and c < b for a, b in windows for c, d in uncertain):
            raise ValueError("uncertain intervals must be excluded from scored windows")
        expected = reference.get("points", {}).get(kind, [])
        found = prediction[kind + "s"]
        validate_points(expected, duration)
        validate_points(found, duration)
        if any(not any(inside(t, w) for w in windows) for t in expected):
            raise ValueError("point outside exhaustive scoring windows")
        if any(inside(t, interval) for t in expected for interval in no_pulse):
            raise ValueError("confident point contradicts no-pulse interval")
        available = prediction.get(kind + "s_available", True)
        if not isinstance(available, bool) or (not available and found):
            raise ValueError(f"{kind} timing output capability contradicts prediction data")
        if not available:
            # Preserve the existing capability flag in official onset-only diagnostics.
            result[kind] = dict(scoring_status="unsupported", reference_count=len(expected))
            continue
        # Do not match across boundaries even when a prediction is within tolerance.
        # A certified no-pulse interval is a hard scoring boundary, including
        # when it lies inside one exhaustive window. Predictions in that
        # interval remain false positives, never matches on an adjacent beat.
        parts = []
        for start,end in windows:
            cuts = sorted({start,end,*(t for interval in no_pulse for t in interval if start < t < end)})
            parts.append([
                ([t for t in expected if left <= t < right],
                 [t for t in found if left <= t < right])
                for left,right in zip(cuts,cuts[1:])
            ])
        n_pred = sum(len(p) for window in parts for _, p in window)
        n_ref = len(expected)
        row = dict(
            predictions_outside_scored_windows=len(found) - n_pred,
            no_pulse_false_outputs=[sum(inside(t, w) for t in found) for w in no_pulse],
            uncertain_intervals_covered=[any(inside(t, w) for t in found) for w in uncertain],
        )
        if windows:
            row["point_scores"] = {}
            for tolerance in tolerances:
                # Optional time pairs use the same monotonic match, never a new offset
                # fit or nearest-neighbour pass. Excluded uncertainty is never a miss.
                traces = [dict(bounds=w, matched=[], missed_reference=[], extra_prediction=[])
                          for w in windows] if trace_points else None
                total = sum(match(r, p, tolerance, trace=traces[i] if traces is not None else None)
                            for i, window in enumerate(parts) for r, p in window)
                row["point_scores"][f"{tolerance * 1000:g}ms"] = dict(
                    **({"windows": traces} if traces is not None else {}),
                    reference=n_ref, predicted=n_pred, matched=total,
                    precision=total / n_pred if n_pred else None,
                    recall=total / n_ref if n_ref else None,
                    f1=2 * total / (n_pred + n_ref) if n_pred + n_ref else None,
                )
        result[kind] = row
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path)
    parser.add_argument("prediction", type=Path)
    parser.add_argument("--trace-points", action="store_true",
                        help="list matched, missed reference and extra prediction times within each scored window")
    args = parser.parse_args()
    read = lambda path: json.loads(path.read_text(encoding="utf-8"))
    print(json.dumps(audit(read(args.reference), read(args.prediction), [.05, .07], trace_points=args.trace_points), indent=2))


if __name__ == "__main__":
    main()
