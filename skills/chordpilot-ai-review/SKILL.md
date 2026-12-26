---
name: chordpilot-ai-review
description: Use when reviewing a ChordPilot saved session, preparing a compact gig chord chart, checking ambiguous harmony, lyrics or song sections, or suggesting musical corrections from authorized recordings and evidence.
---

# ChordPilot AI review (draft)

ChordPilot is the musician's toolkit; use pretrained detection as a starting point. Use musical judgment for ambiguity rather than adding a new detector heuristic for every rare voicing. Keep the editable session, clock, playback and score authoritative.

## Start with the saved session

Work locally with the user's supplied/authorized session and recording. Do not fetch a protected track from the internet. No paid inference, custom training, or publication. Confirm exact take and written key (native/concert key can differ). Never replace a user's original data.

From a checkout containing the experimental bridge:

```sh
node scripts/experimental/ai-chart-review.cjs session.chordpilot-session.json > review.json
```

Read the compact packet, not the entire bulky session. It contains source-second beat and bar positions, current chord intervals, measured bass events, detector note evidence and alternatives where available. It omits media paths, waveform data, cover art, lyrics, studies and detailed spectrum. When needed, inspect the authorized original source for a bounded passage, not an unrelated recording. Packet values are model predictions; not human labels. Read the actual engine provenance and grid status. An explicitly opted-in SheetSage estimated clock is not a detected beat grid: verify against the source audio rather than treating its bar positions as truth. A missing note is not proof of absence.

## Review musically, not mechanically

- Beat/bar: listen to the click versus the recording when access exists. Distinguish pulse drift from a wrong downbeat, pickup, or half/double-time grouping. Preserve actual source seconds, never align by stretching a song to rounded BPM. If no independent evidence, report uncertainty rather than moving all beats.
- Harmony: prefer a playable, readable chart. Separate sustained harmonic changes from short passing bass or melody; don't erase a real change because it is brief. Consider guide tones and independent bass/upper pitches. Compare concert note evidence to concert labels before writing the gig key. Don't infer exact voicing, string, player, or dynamics from insufficient data.
- Sections and lyrics: use existing source labels or authorized audio/text. Align hints by bar/time; don't invent missing words or timing. Section boundaries may be provisional. Keep repetitions and written arrangement explicit.
- Presentation: use the existing compact chord-symbol component / chart export. Four bars per row where practical, no wrapping of a chord symbol, full-size roots with compact accidentals/suffixes, clear slash-bass, repeat/section cues, legible bar-aligned lyric hints. One page where readable; two pages if a dense chart or solo needs it.
- For bass/drums/melody, start with existing/pretrained output. Suggest only corrections justified by the available evidence. Keep exact fingering, elaborate voicing classification, ghost-note dynamics and bleed analysis optional, not prerequisites to a useful gig chart.

## Deliver review suggestions separately

For a chord-label proposal, create JSON with the original packet SHA-256 and existing event bounds. Use zero-based indexes; provide written-key labels. Example uses invented test chords, not a reference song:

```json
{"schema":"chordpilot.ai-proposal.v1","session_sha256":"<copy from review.json>","suggestions":[{"bar_index":0,"event_index":0,"start":0,"end":1,"from":"C","to":"Cm7","reason":"Possible minor third; audition before accepting."}]}
```

Only suggest edits where `proposal_allowed` is true. Read `proposal_locks` for the reason; manual edits, stale evidence, previously reviewed spans and ambiguous legacy receipts are protected. A saved original detector backup alone does **not** lock the whole bar: an untouched sibling with the same interval and written label remains eligible (the capture is transposed to the current written key before comparison). A changed/split/merged interval remains protected even if its manual flag is missing. This is conservative source-bound eligibility, not permission to overwrite human work. Explain protected concerns in prose instead.

Use a supported named chord formula, written uppercase root with optional single accidental, and optional slash-bass note. Common examples: `F#m7b5`, `Ebmaj9`, `G6/9/B`, `Cø7`, `D7(b9)`, `N.C.`. No whitespace, annotation, timing marks, chord sequences, or arbitrary suffixes. The validator permits the app's supported named export formulas and aliases, not every possible legitimate jazz symbol; unsupported names belong in prose for musician review, not forced simplification. The experimental checker validates source snapshot, target, bounds, old label, duplicates and this syntax. It does NOT establish musical correctness or modify the session.

```sh
node scripts/experimental/ai-chart-review.cjs session.chordpilot-session.json proposal.json
```

If validation fails, reload the current saved session and re-evaluate instead of rewriting the hash. Summarize the changes and uncertainty to the user. A musician can accept them using the existing editor; a future app import should reuse that editor's validated operations and retain detector history. No automatic apply in this MVP. Beat/meter edits, section changes, split/merge and instrument notes are advice only in this version.

## Done when

The musician gets a clearer chart or a small list of specific time-aligned checks, no original recording/session changes, and no unsupported accuracy claims. Stop if no meaningful correction is supported. Do not convert every ambiguous case into a product bug or new benchmark requirement.
