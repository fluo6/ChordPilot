# Optional local recognition engines (experimental)

ChordPilot remains usable offline with its existing built-in engines. These optional
plugins are **not** installed automatically. Recognition defaults and detected-only
MIDI exports are unchanged. No model weights or third-party binaries ship with
ChordPilot. Only configure code and models you trust, under their own licenses.
The Web runtime runs the same local backend on its host; never expose the
personal server to untrusted users merely to offer model access.

## Use

1. Save your existing session. Open the recording as a **new project** so this
   first-pass full-recording import cannot discard reviewed notes or chord/lyric edits.
2. In Analysis Setup, select Chords, and optionally Drums / Melody / Lyrics.
   Expand **Optional local engines**. Runner availability is checked on open;
   unavailable models are disabled, and **Recheck engine configuration** retries
   the local host. “Configured” confirms a runner exists, not verified weights,
   dependencies or GPU health. If status is unknown, the normal backend guard
   still applies. Choose a configured engine; Classic
   (Whisper for lyrics) remains the default. A notes selection of dettato
   supplies bass and melody; SheetSage supplies its estimated melody with chords.
   A dettato drum selection requires the Drums target. MOSS requires Lyrics.
3. Run Selected. A missing runner, invalid output or incompatible source grid
   reports an error rather than claiming a different engine ran. Choose Classic
   to return to the original behavior. Optional results are not cached, because
   locally installed weights/runners may change independently of ChordPilot.
4. If the estimated SheetSage clock ends noticeably before or after the audio,
   Song Details and the analysis log display the original model score end
   discrepancy. This is not proof of internal beat alignment or drift.
   Save As a new ChordPilot session. For MusicXML export choose Chord chart (the
   existing export), Lead sheet, or Full score. Full score has melody/chords,
   bass and drums; absent/stale material is left silent. The score quantizes
   notes/rests to readable notation; source seconds remain in the session. New score
   modes use detected performance events (not manual performance-track edits)
   and transpose pitched notation into the selected written key. Percussion is unchanged.
   Existing detected MIDI still uses neutral velocity 80; dettato measured
   velocities stay in the session for review, not silently promoted to MIDI.

## Host setup

Use absolute local paths in environment variables **before** starting ChordPilot.
A runner receives one source audio filename as an argv element and emits only the
specified stdout result. The process uses an isolated temporary working directory,
no shell; a trusted .py runner uses the application's Python. Dependencies must
already be installed in that environment, or the wrapper can invoke a trusted
separate Python (ChordFormer). Restart the app/server after configuring. The app
does not install or fetch checkpoints, and HTTP/IPC requests cannot provide paths,
commands, arguments or models for these slots.

| Slot | Selection | Setup variable |
|---|---|---|
| Chords | chordmini | CHORDPILOT_CHORDMINI_RUNNER |
| Chords | chordformer | CHORDPILOT_CHORDFORMER_RUNNER |
| Chords | sheetsage2-refined | CHORDPILOT_SHEETSAGE2_REFINED_RUNNER |
| Notes / drums | dettato | CHORDPILOT_DETTATO_RUNNER |
| Lyrics | moss-music-8b | CHORDPILOT_MOSS_MUSIC_8B_RUNNER |

### ChordMini (light CPU option)

Use the [pinned model](https://huggingface.co/musetric/chordmini-onnx/tree/8ab85fc0f61439900cd07ac21257a43eac57075c)
(MIT per model card). Install compatible numpy, scipy, librosa, onnxruntime in
your local Python environment. Keep the two files in a local model directory:
`chordnet.onnx` and `config.json`. The runner verifies SHA256 before inference.
For example, Windows PowerShell in the repo root:

```powershell
$env:CHORDPILOT_CHORDMINI_RUNNER = (Resolve-Path scripts/experimental/chordmini-runner.py).Path
$env:CHORDPILOT_CHORDMINI_MODEL_DIR = 'D:\models\chordmini'
python backend/chordpilot.py analyze 'D:\music\my-recording.wav' --chord-engine chordmini
```

On Linux/macOS set `export CHORDPILOT_CHORDMINI_RUNNER="$PWD/scripts/experimental/chordmini-runner.py"`
and `export CHORDPILOT_CHORDMINI_MODEL_DIR=/absolute/model/directory`. The runner uses
the same verified decoded recording clock as the backend. It returns supported
chord labels; N.C. includes unknown/out-of-vocabulary estimates, not proof of silence.
Slash bass is not hallucinated. Existing classic bass note evidence remains available.

### ChordFormer

Configure a trusted local [upstream checkout at 3da11c0](https://github.com/mwaseemrandhawa/ChordFormer/tree/3da11c078c802b3f5a2ff0f6f8ec184a41537844)
with dependencies/checkpoint(s) already installed; verify the upstream research
license/terms separately. Set `CHORDPILOT_CHORDFORMER_RUNNER` to
`scripts/experimental/chordformer-runner.py`, `CHORDPILOT_CHORDFORMER_REPO` to its checkout,
and optionally `CHORDPILOT_CHORDFORMER_PYTHON` to the absolute Python executable
in its venv. Default `CHORDPILOT_CHORDFORMER_FOLD=0` matches Codex's one-fold run;
use 0–4 or `ensemble` with all five installed. `CHORDPILOT_CHORDFORMER_DICT=submission`
(default) or `full` selects the upstream XHMM dictionary. The wrapper uses
the installed upstream Conformer/XHMM entry point, reads its LAB file, translates
degree-based slash basses, and rejects unsupported full-vocabulary formulas
instead of guessing. GPU inference remains to be verified on the Windows host.

### SheetSage2, dettato and MOSS through HOT-Step-CPP

Install the local [HOT-Step-CPP toolset](https://github.com/scragnog/HOT-Step-CPP)
and verified weights as described by the original projects. SheetSage2-Refined is
non-commercial CC BY-NC 4.0 per Codex's review; keep weights separately installed.
dettato 2.0 and MOSS model weights are reported Apache 2.0; check their model cards.
Set each desired RUNNER variable to the absolute
`scripts/experimental/hotstep-runner.py` path. Configure only the matching local tool
and model directory:

| Engine | Absolute executable env | Absolute model directory env |
|---|---|---|
| SheetSage2 | CHORDPILOT_HOTSTEP_ACE_TRAIN | CHORDPILOT_HOTSTEP_SHEETSAGE_MODELS |
| dettato | CHORDPILOT_HOTSTEP_ACE_MIDI | CHORDPILOT_HOTSTEP_DETTATO_MODELS |
| MOSS | CHORDPILOT_HOTSTEP_ACE_CAPTION | CHORDPILOT_HOTSTEP_MOSS_MODELS |

Optional `CHORDPILOT_HOTSTEP_MOSS_LM` is the absolute installed quantized LM file.
On Windows, `hotstep-runner.py` automatically searches `PATH`, optional
`CHORDPILOT_HOTSTEP_CUDA_DIR`, the tool directory, `CUDA_PATH\bin`, and an
installed PyTorch `torch\lib` directory for CUDA 12 runtime DLLs
(`cublas64_12.dll` and `cudart64_12.dll`) so `ggml-cuda.dll` uses GPU instead
of falling back to CPU. `MOSS-Music-8B` (Q4_K_M LM + F16 audio encoder, ~6.6 GB
weights plus KV cache) requires ~8 GiB free VRAM; on an 8 GiB GPU with other
GPU apps open, WDDM shared-memory spill can slow inference sharply.
Native WAV/MP3 recordings pass directly; other formats (such as `.flac`,
`.m4a`, `.ogg`, or `.webm`) are decoded read-only via `ffmpeg` into a temporary
PCM WAV inside the runner's isolated scratch directory without modifying the
original recording.
The SheetSage command transcribes a temporary manifest (it does not train);
dettato returns final indexed note events from JSONL and deletes its temporary MIDI;
MOSS produces an untimed text reference (max 420 seconds; never silently aligns
text to bars). If dettato does not return a drum track, a drums request fails
rather than reports silence. The note/drum slots share one dettato call.

For an optional local dettato installation whose default native batch fails
under host memory pressure, set the host-only environment variable
`CHORDPILOT_HOTSTEP_DETTATO_BATCH=1`. Use one digit from 1 to 8 or leave
the variable unset for the native default. An empty value is invalid.
The setting controls only the native runner batch size. Lower batching
can be much slower. A Linux CPU test on
a 44.5s controlled drum rail failed with the native default and completed
with batch 1 in 281s at about 1.23 GiB peak child RSS. On a shorter 10s
control, both paths produced exactly the same parsed events, but actual
performance and equivalence may vary with tool version and source. This
does not improve recognition accuracy or replace native CUDA validation.
Use HOT-Step-CPP v1.7.1 or a compatible version supporting
`--dettato-batch`.

For an 8 GiB GPU host where default exact-precision SheetSage2-Refined encoder
weights (~2.5 GB plus ~4.3 GB compute) spill into system memory on full-length
tracks, set `CHORDPILOT_HOTSTEP_SHEETSAGE_FAST=1` (0 or 1; unset keeps native
exact precision) to pass `--fast` (~1.3 GB weights).

The ABC parser supports standard major/minor key (including mid-score per-voice
major/minor key changes while keeping the opening key on the chart), fixed tempo,
measured meter and
opening pickup, ties, section comments, note/rest durations, chord quotes,
multi-bar rests and aligned voices. Select Beat This! if supported for a measured
bar grid. **Detected grid (strict)** remains the default and refuses a bar/pulse
mismatch rather than forcing alignment. For a new, unedited recording only,
you may explicitly choose **SheetSage timing → Model grid (estimated)** (or add
`--sheetsage-grid model` to a SheetSage CLI analysis). Reset analysis start,
manual beat offset and bar phase to zero. This uses the ABC meter, pickup and
nominal tempo from the original source beginning, with no tempo stretching to
fit the recording. It accepts only a small terminal duration discrepancy,
clips a partial ending or leaves an unmatched tail unknown, and rejects larger
disagreements. The source duration stays authoritative. Classic bass fragments
are reprojected only when their exact source-time attack identity is available;
otherwise omitted explicitly. Timed lyric references and independent detected
notes retain source seconds. The app and offline AI review packet identify the
estimated clock; compare it with the source audio before using the chart in a gig.
Neither timing mode extrapolates missing music or treats model estimates as
musician-confirmed labels. Unsupported repeat expansions,
modal keys, mid-score tempo changes and other ABC constructs fail
explicitly. Native model outputs and Windows GPU integration need independent
review before promotion.

## Runner output contracts

- ChordMini / ChordFormer: UTF-8 object with `segments`, sorted nonoverlapping
  `{start, end, chord}` in original audio seconds, supported chord spelling.
- SheetSage: UTF-8 ABC transcription (not arbitrary command/text).
- dettato: final UTF-8/UTF-16 JSONL; indexed `note_start` with instrument, pitch,
  time, velocity; paired `note_end` with index/time; final `done` with note count.
  An independently trusted wrapper can explicitly attest `drums_available:true`
  in `done` only when the drum model actually ran.
- MOSS: plain UTF-8/UTF-16 lyrics transcript. Text-only, no timestamps imagined.

The external engine names and source receipts are recorded in the canonical
chart, not its host executable paths. Open **Song Details → Model tracks ·
read-only** to inspect named extra transcriptions, valid note counts, native
MIDI pitch ranges and available velocity ranges. These are estimates from the
full mix, not individual isolated audio tracks. This summary does not export
extra parts or change the existing detected MIDI / MusicXML modes.
New score modes also work without any
external engine. For CLI export use
`python backend/chordpilot.py export chart.json musicxml score.musicxml --musicxml-mode full-score`
(the input is a chart JSON, not a complete session envelope). Do not overwrite input recordings.

For AI-assisted review see `skills/chordpilot-ai-review/SKILL.md` and the separate
experimental read-only review bridge. It validates suggestions against the exact
saved session and its existing musical edit locks. It does not apply suggestions.

In the app, **Lead sheet (with edits)** and **Full score (with edits)** use the reviewed source-time events and reject stale edits. Existing detected score choices and the default chord chart remain unchanged. The CLI MusicXML modes continue to accept the supplied chart events.

If a sustained dettato bass note sounds again at a barline after another
attack of the same pitch, choose **Bass (with edits)** or **All tracks
(with edits)** for MIDI, or **Full score (with edits)** for MusicXML.
These options reconnect contiguous pieces of the same original attack
before resolving overlaps, even without a manual edit. The detected
exports retain their original behavior and can include an extra attack.

In **Edit events**, a bass or vocal note that began in an earlier bar
shows its original start time next to the editable interval. When two
same-pitch notes carry into the bar, use that time to identify the row
to keep. Remove the other row before applying edits. You can shorten
the retained note without moving its original attack.

When importing MIDI alongside the recording, place both at time zero
and import the MIDI tempo map. Check the timing near the start, middle
and end against the audio. In a Qtractor 1.5.4 import test, combined
and separate files kept identical note ticks, but the imported project
retained only 50 of 401 tempo events. Some notes drifted by over a second.
Keep the original MIDI as the timing reference if the DAW simplifies
tempo changes between beats.
