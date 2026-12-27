"""Render an explicitly selected guide from saved timing, not from a DAW ruler."""
from bisect import bisect_left
import io
import math
import struct
import wave

from chordpilot_midi import _signature

RATE = 48_000


def _valid(time):
    if type(time) not in (int, float):
        return False
    try:
        return math.isfinite(time) and time >= 0
    except OverflowError:
        return False


def _ordered(times):
    return (isinstance(times, list) and bool(times)
            and all(_valid(t) for t in times)
            and all(a < b for a, b in zip(times, times[1:])))


def saved_click_events(chart, grouping):
    """Return (absolute seconds, accent) pairs without inferring a new grid."""
    beats, bars = chart.get("beat_times"), chart.get("bars")
    duration = chart.get("duration")
    if grouping not in ("saved", "dotted-quarter"):
        raise ValueError("Select saved pulses or explicit dotted-quarter grouping.")
    if not _valid(duration) or not 0 < duration <= 1800:
        raise ValueError("A saved chart duration up to 30 minutes is required.")
    if not _ordered(beats) or len(beats) < 2 or beats[-1] > duration:
        raise ValueError("Saved beat times must be valid and strictly increasing.")
    # An exact terminal grid anchor is a boundary, not an attack within
    # the half-open source recording. Do not synthesize an extra click.
    if round(beats[-1] * RATE) == round(duration * RATE):
        beats = beats[:-1]
    if len(beats) < 2:
        raise ValueError("Saved beat times must be valid and strictly increasing.")
    if not isinstance(bars, list) or any(not isinstance(bar, dict) for bar in bars):
        raise ValueError("Saved bar anchors are required.")
    starts = [bar.get("start") for bar in bars]
    if not _ordered(starts) or starts[-1] >= duration:
        raise ValueError("Saved bar anchors must be valid and strictly increasing.")
    indices = [bisect_left(beats, time - 0.5 / RATE) for time in starts]
    if any(i >= len(beats) or round(beats[i] * RATE) != round(t * RATE)
           for i, t in zip(indices, starts)) or len(set(indices)) != len(indices):
        raise ValueError("Each saved bar anchor must coincide with a saved pulse.")
    default_meter = _signature(chart.get("time_signature"))
    if grouping == "dotted-quarter" and indices[0] > 0:
        raise ValueError("Dotted-quarter cannot infer grouping before the first saved bar anchor.")
    # In saved-pulse mode, preserve source-time pulses before a first
    # full bar as unaccented lead-in; they have no adjudicated downbeat.
    events = [(t, False) for t in beats[:indices[0]]]
    for i, (lo, hi) in enumerate(zip(indices, indices[1:] + [len(beats)])):
        bar_meter = bars[i].get("time_signature")
        active_meter = _signature(bar_meter) if bar_meter else default_meter
        samples = beats[lo:hi]
        if grouping == "dotted-quarter":
            if bars[i].get("pickup_beats"):
                raise ValueError("Dotted-quarter cannot infer grouping for a pickup; select saved pulses.")
            if active_meter != (6, 8) or len(samples) not in (2, 6):
                raise ValueError("Dotted-quarter requires explicit 6/8 and 2 or 6 saved pulses in each bar.")
            if len(samples) == 6:
                samples = samples[::3]
        events += [(t, j == 0 and not bars[i].get("pickup_beats")) for j, t in enumerate(samples)]
    if any(round(b * RATE) - round(a * RATE) < RATE // 50
           for (a, _), (b, _) in zip(events, events[1:])):
        raise ValueError("Saved pulses are too close together for an unambiguous click.")
    return events


def _tone(accent):
    length = RATE // 100
    hz, peak = (1600, 13_000) if accent else (980, 6500)
    return struct.pack(f"<{length}h", *(round(peak * math.exp(-8 * i / length)
                       * math.cos(2 * math.pi * hz * i / RATE)) for i in range(length)))


def render_saved_click(chart, grouping):
    events = saved_click_events(chart, grouping)
    duration = round(chart["duration"] * RATE)
    tones = {accent: _tone(accent) for accent in (True, False)}
    pcm = bytearray(2 * duration)
    for seconds, accent in events:
        pos = round(seconds * RATE) * 2
        size = min(len(tones[accent]), len(pcm) - pos)
        pcm[pos:pos + size] = tones[accent][:size]
    out = io.BytesIO()
    with wave.open(out, "wb") as f:
        f.setparams((1, 2, RATE, 0, "NONE", ""))
        f.writeframes(pcm)
    return out.getvalue()
