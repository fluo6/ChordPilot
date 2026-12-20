# Export reviewed melody bends

These options use an independently checked melody contour. Ordinary desktop and web MIDI exports stay unchanged.

In the desktop MIDI track picker, choose **Saved lead melody + reviewed pitch bends** or **Saved detected tracks + reviewed pitch bends**. Select the saved session and its matching contour JSON. Use the same vocal source for the contour and melody, including when you choose a separate lead estimate.

For current edits, choose **Lead with edits + bends on unchanged notes** or **Tracks with edits + bends on unchanged notes**. A bend carries over only when a single event still has the original pitch, start and end. The export skips changed or ambiguous notes and reports the match count. A changed grid, fingerprint or vocal source requires a fresh review.

## Command line

1. Run `scripts/testing/melody-contour-sidecar.py` with the exact saved session and matching isolated vocal WAV, an explicit stem-to-session alignment, and a crop. Check the alignment, pitches, note boundaries and confidence gaps before choosing to use the evidence.
2. Pass the original saved session and the reviewed sidecar together:

```sh
python backend/chordpilot.py export saved.chordpilot-session.json midi with-bends.mid \
  --reviewed-melody-contour checked-contour.json --midi-track all
```

Use `--midi-track melody` for the lead alone. The command above exports saved detected events. The session and sidecar remain unchanged. A changed session or different note list needs a new sidecar.

Bends apply only to the Lead melody track and use a declared ±2 semitone range. Missing, low-confidence, isolated, or out-of-range samples are not extrapolated. Pitch returns to centre after each supported run; the export never bends overlapping notes on a shared channel. Note start/end, tempo, and all other tracks are unchanged. No usable curve means legacy MIDI bytes.

## Reviewed drum velocities

Choose **Prepare Drum Review** and select the saved session. In the resulting JSON, replace only the reviewed `null` velocities with integers from 1 to 127. Keep all timing and identification fields intact. Ambiguous hits are excluded. Choose **MIDI + Drum Velocity Review** to apply the review to the original save.

For both reviews together, use **Saved tracks + reviewed bends and drum velocity** with the same saved session for both files. The chart piano variant adds generated accompaniment. The CLI equivalents add `--reviewed-drum-velocities checked-drums.json` and optionally `--generated-accompaniment` to the all-tracks command above. Choose a fresh output filename.
