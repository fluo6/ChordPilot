"""Explicit measured-hit evidence for a single saved session; no automatic estimator."""
from collections import Counter
import hashlib
import json

from chordpilot_midi import GM_DRUMS, _clock, _events, _number, render_midi


def match_reviewed_drums(raw_session, evidence):
    if (not isinstance(evidence, dict) or type(evidence.get("schema")) is not int
            or evidence["schema"] != 1 or not isinstance(evidence.get("hits"), list)):
        raise ValueError("A version-1 reviewed drum velocity sidecar is required.")
    if evidence.get("session_sha256") != hashlib.sha256(raw_session).hexdigest():
        raise ValueError("Reviewed drum velocities belong to a different saved session.")
    session = json.loads(raw_session)
    chart = session.get("chart") if isinstance(session, dict) else None
    if not isinstance(chart, dict):
        raise ValueError("A saved ChordPilot session with a chart is required.")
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
    accepted = {}
    seen = set()
    for reviewed in evidence["hits"]:
        if not isinstance(reviewed, dict):
            raise ValueError("Invalid reviewed drum entry.")
        i, velocity = reviewed.get("index"), reviewed.get("velocity")
        if type(i) is not int or not 0 <= i < len(drums) or i in seen:
            raise ValueError("Reviewed drum entries require valid, unique saved indices.")
        if type(velocity) is not int or not 1 <= velocity <= 127:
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
        accepted[key] = velocity
    return chart, accepted


def reviewed_drum_midi(raw_session, evidence):
    chart, accepted = match_reviewed_drums(raw_session, evidence)
    return render_midi(chart, reviewed_drum_velocities=accepted), len(accepted)
