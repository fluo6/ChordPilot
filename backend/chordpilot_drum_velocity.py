"""Explicit measured-hit evidence for a single saved session; no automatic estimator."""
from collections import Counter
import hashlib
import json

from chordpilot_common import unavailable_saved_review_component
from chordpilot_midi import GM_DRUMS, _clock, _events, _number, render_midi


def _saved_drum_review_context(raw_session):
    session = json.loads(raw_session)
    chart = session.get("chart") if isinstance(session, dict) else None
    if not isinstance(chart, dict):
        raise ValueError("A saved ChordPilot session with a chart is required.")
    if unavailable_saved_review_component(chart, "drums"):
        raise ValueError("A saved session with current drum analysis is required.")
    if chart.get("midi_track", "all") not in ("all", "drums"):
        raise ValueError("Reviewed drum velocities require the drum track.")
    drums = _events(chart.get("drums"))
    bars = [b for b in chart.get("bars", []) if isinstance(b, dict)] if isinstance(chart.get("bars"), list) else []
    _, tick_at = _clock(chart, bars)
    def coordinate(hit):
        if not isinstance(hit, dict):
            return None
        t, name = hit.get("time"), hit.get("instrument")
        if not _number(t) or t < 0 or not isinstance(name, str) or name not in GM_DRUMS:
            return None
        return tick_at(t), GM_DRUMS[name]
    counts = Counter(coordinate(hit) for hit in drums)

    return chart, drums, coordinate, counts


def make_drum_velocity_template(raw_session):
    chart, drums, coordinate, counts = _saved_drum_review_context(raw_session)
    if not drums or chart["drums"].get("stale"):
        raise ValueError("A saved session with current drum analysis is required.")
    rows, ambiguous = [], 0
    for i, hit in enumerate(drums):
        key = coordinate(hit)
        if key is None:
            continue
        if counts[key] != 1:
            ambiguous += 1
            continue
        rows.append({"index": i, "time": hit["time"], "instrument": hit["instrument"], "velocity": None})
    if not rows:
        raise ValueError("No unambiguous saved drum attacks are available to review.")
    return {"schema": 1, "session_sha256": hashlib.sha256(raw_session).hexdigest(),
            "allow_blank_velocities": True, "excluded_ambiguous_attacks": ambiguous,
            "instructions": "Replace null only with independently reviewed MIDI velocity (1 to 127). Leave other velocities null. Use this with the same unmodified saved session.",
            "hits": rows}


def match_reviewed_drums(raw_session, evidence):
    if (not isinstance(evidence, dict) or type(evidence.get("schema")) is not int
            or evidence["schema"] != 1 or not isinstance(evidence.get("hits"), list)):
        raise ValueError("A version-1 reviewed drum velocity sidecar is required.")
    if evidence.get("session_sha256") != hashlib.sha256(raw_session).hexdigest():
        raise ValueError("Reviewed drum velocities belong to a different saved session.")
    chart, drums, coordinate, counts = _saved_drum_review_context(raw_session)
    section = chart.get("drums")
    if not isinstance(section, dict) or not section.get("ok") or section.get("stale"):
        raise ValueError("A saved session with current drum analysis is required.")
    accepted = {}
    seen = set()
    for reviewed in evidence["hits"]:
        if not isinstance(reviewed, dict):
            raise ValueError("Invalid reviewed drum entry.")
        i, velocity = reviewed.get("index"), reviewed.get("velocity")
        if type(i) is not int or not 0 <= i < len(drums) or i in seen:
            raise ValueError("Reviewed drum entries require valid, unique saved indices.")
        blank = evidence.get("allow_blank_velocities") is True and "velocity" in reviewed and velocity is None
        if not blank and (type(velocity) is not int or not 1 <= velocity <= 127):
            raise ValueError("Reviewed MIDI velocity must be an integer from 1 to 127.")
        hit = drums[i]
        key = coordinate(hit)
        t = reviewed.get("time")
        if (key is None or not _number(t) or t != hit["time"]
                or reviewed.get("instrument") != hit["instrument"]):
            raise ValueError("Reviewed drum time or class does not match the saved attack.")
        if counts[key] != 1:
            raise ValueError("Reviewed drum attack is ambiguous after MIDI tick rounding.")
        seen.add(i)
        if not blank:
            accepted[key] = velocity
    return chart, accepted


def matched_projection_velocities(source_chart, projected_chart, velocities):
    """A MIDI tick alone cannot identify a reviewed attack after edits."""
    source = source_chart.get("drums", {})
    target = projected_chart.get("drums", {})
    if (not isinstance(target, dict) or not target.get("ok") or target.get("stale")
            or not isinstance(source, dict) or not source.get("ok") or source.get("stale") or not source.get("fingerprint")
            or target.get("fingerprint") != source["fingerprint"]):
        raise ValueError("The edited drum analysis must be current and match the saved session.")
    bars = source_chart.get("bars")
    if not isinstance(bars, list) or any(not isinstance(bar, dict) for bar in bars):
        raise ValueError("The saved chart bars are invalid.")
    _, tick_at = _clock(source_chart, bars)

    def identities(section):
        unique = {}
        for hit in _events(section):
            if not isinstance(hit, dict):
                continue
            time, name = hit.get("time"), hit.get("instrument")
            if not _number(time) or time < 0 or not isinstance(name, str) or name not in GM_DRUMS:
                continue
            key = tick_at(time), GM_DRUMS[name]
            unique[key] = None if key in unique else (time, name)
        return unique
    original, edited = identities(source), identities(target)
    return {k: v for k, v in velocities.items() if original.get(k) is not None and original[k] == edited.get(k)}


def reviewed_drum_midi(raw_session, evidence):
    chart, accepted = match_reviewed_drums(raw_session, evidence)
    return render_midi(chart, reviewed_drum_velocities=accepted), len(accepted)
