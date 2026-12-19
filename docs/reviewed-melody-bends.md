# Export reviewed melody bends (opt-in CLI)

This is an export path for an independently checked melody contour, not automatic pitch-bend detection. The desktop and web Export buttons still emit the original MIDI by default.

1. Run `scripts/testing/melody-contour-sidecar.py` with the exact saved session and matching isolated vocal WAV, an explicit stem-to-session alignment, and a crop. Check the alignment, pitches, note boundaries and confidence gaps before choosing to use the evidence.
2. Pass the original saved session and the reviewed sidecar together:

```sh
python backend/chordpilot.py export saved.chordpilot-session.json midi with-bends.mid \
  --reviewed-melody-contour checked-contour.json --midi-track all
```

Use `--midi-track melody` for the lead alone. This route exports the saved **detected** events, not edited Melody events. The session itself and sidecar are not modified. A changed session or different note list cannot reuse the sidecar.

Bends apply only to the Lead melody track and use a declared ±2 semitone range. Missing, low-confidence, isolated, or out-of-range samples are not extrapolated. Pitch returns to centre after each supported run; the export never bends overlapping notes on a shared channel. Note start/end, tempo, and all other tracks are unchanged. No usable curve means legacy MIDI bytes.

Current evidence covers archived measured values from six real vocal windows/cases and note timing stability against saved Overjoyed; the archived note boundaries are provisional. Independent note-boundary review, a desktop UI, edited-lead support, and cross-DAW validation remain outside the current acceptance.
