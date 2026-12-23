# ChordPilot

ChordPilot is an Electron desktop MVP for creating editable chord charts from MP3/WAV files. Electron handles file selection, audio preview, cleanup, and export buttons. Python performs the analysis and export work through a simple JSON command line contract.

See [TODO.md](TODO.md) for open work, deferred features, known limitations and the current validation baseline.

## Features

- Select MP3/WAV audio from the desktop app.
- Run a Python analysis backend to estimate key, BPM, time signature, bars and chords, with optional experimental song-structure detection.
- Detect and edit supported chord changes inside a measure, with Auto changes, Fixed grid, and Legacy one-chord-per-bar timing modes.
- Choose fast full-mix analysis or high-quality Demucs stem separation, using accompaniment for chord tones and Bass for root/inversion evidence.
- View estimated bass rhythm in score/TAB, preserving separately measured same-pitch reattacks after a short mute. Fast notes, effects and suggested fingerings still need listening checks; see the [paired Sir Duke benchmark](docs/superpowers/validation/2026-10-19-sir-duke-bass-benchmark.md).
- Optionally run pretrained drum transcription and view a Drum Sheet in the Analysis sidebar, continuous chart, and table summary. See [drum analysis setup](docs/drum-analysis.md).
- Bass Notes / TAB and Drum Sheet use alphaTab for notation, 2/4 bars per line, playback highlighting and PDF export. Unplayable TAB pitches remain in complete standard notation with diagnostics; rendering errors provide a retry action without altering the analysis.
- Review chords, bass notes and drum hits by bar: listen, inspect original evidence, edit events and mark verified. Reviews and bass notation/TAB display preferences save with the session. See [review validation and limitations](docs/superpowers/validation/2026-10-19-overjoyed-transcription-review.md).
- Edit key, tempo, time signature, section names, bar numbers, chord symbols, repeats, and notes.
- Split, merge, add, duplicate, and delete bars while listening to the audio.
- Export cleaned charts to TXT, CSV, JSON, and MusicXML.

## Song structure

New charts start unlabelled rather than receiving a fixed Intro/Verse/Chorus
template. To detect likely boundaries and repeated **A/B groups**, enable
**Settings → Sources & stems → Detect Song Structure (experimental)** before
analysis. For an existing chart, open **Bar detail → Bar Settings → Song
structure → Detect sections**. This refresh uses the original full mix and
keeps the current chords, lyrics, stems and bar timing.

Name an occurrence, choose a musical role, set its repeated group, start a
section at the selected bar, or join it with the previous section. Musical role
and repeated group are independent: two occurrences can share group A while
having different names. Existing per-bar Section edits still apply to that
bar's time range. Automatic evidence stays separate from manual corrections;
**Use detected sections** explicitly switches back to the estimate.

In **Bar detail → Bar Settings → Song structure**, the **Section name** menu
applies immediately to the selected occurrence. Choose **Interlude** for a
connecting passage, or retain **Instrumental** as a broader description. Save
the session to keep your choice; the detected evidence remains available for
reset. Free-text names use **Mixed roles, groups and custom names**.

Sections are saved as source-time intervals in `chart.structure`. Legacy section
names are retained when opening old sessions. Reanalysis preserves same-source
edits, and changing the bar grid marks the automatic timing basis stale.
Automatic verse/chorus naming is not implemented yet. Full-song boundary/group
accuracy is unmeasured, so detection remains off by default; see the
[staged design](docs/superpowers/specs/2026-10-25-song-structure-design.md) and
[validation report](docs/superpowers/validation/2026-10-25-song-structure.md).

## Chord timing

Under **Analysis Options**, choose **Auto changes** to keep supported chord changes
inside each bar, **Fixed grid** to retain a chord for every subdivision cell, or
**Legacy, one per bar** for the original bar-level analysis. New analysis defaults
to Auto changes with a **One beat** grid. **Half bar** and **Half beat** provide
coarser or finer cells. Beat boundaries follow the detected beat timestamps; when
the beat detector has gaps, the grid falls back to the song tempo. Auto groups
matching neighbors and suppresses only a weak isolated passing estimate; a brief
confident change and silence remain separate events.

Older sessions without timing options continue to display their saved bar chords
and are identified as Legacy when reopened. Changing a chord event preserves its
original analysis evidence and marks timing-adjusted evidence as historical.

## Local Study

Open **Local Study** to inspect one short passage without changing the song's
chord chart. Hold **Ctrl** (or **Command** on macOS) and click the start and end
on a waveform, or enable **Select Range** and click twice. Selection also works
on Song waveform lanes and opens the study tab. Start/End fields accept precise
seconds; select at least 0.05 seconds.

In Local Study, **drag the waveform to pan**, **drag the highlighted selection
to move the range**, or **drag either edge to resize it**. Zoom in for finer
control. Range edits update Start/End immediately and keep existing analysis
history intact; analyze again to get results for the changed interval.

**Bass + Other** is the default: Other supplies harmonic notes and Bass supplies
root or inversion evidence. Choose other available stems or explicitly **Use
Full Mix**. Prepare stems through high-quality song analysis when needed; old
browser sessions may need that analysis run again to register their stems.
Study analysis requires NumPy/SciPy and the existing audio decoder and reports
unavailable dependencies rather than generating a draft chord.

**Analyze Selection** returns one chord suggestion, alternatives, confidence,
and a scrollable **88-key piano (A0–C8)**. New runs estimate octave-specific
pitches such as C3 and C5, and highlight only those detected keys, including
selected bass notes. Older runs retain their pitch-class evidence; reanalyze
to get octave highlights. **Play Selection**, **Loop Selection**, and Space audition the selected
original sources; chart transposition and pitch-shift previews do not change
study audio or evidence. Master volume and playback speed remain adjustable.

Name the passage, add notes or an optional corrected chord, and **Save Study**.
Then **Save Session** to persist it with the song. Save Session also includes
successful unsaved study runs. Open saved studies from the tab's list; every
successful rerun preserves its original inputs and results. Use the history
and comparison selectors to inspect differences across settings or algorithm
versions. History stays readable when audio or stems are unavailable.

## Setup

Install Node dependencies:

```powershell
npm install
```

Optional Python dependencies improve analysis quality:

```powershell
python -m pip install essentia librosa soundfile music21
```

High-quality stem mode additionally needs Demucs in the Python environment used by ChordPilot:

```powershell
python -m pip install demucs
```

If Demucs is installed in a different environment, set `CHORDPILOT_PYTHON` or `CHORDPILOT_DEMUCS` before launching the app.
When High Quality Stems mode runs and Demucs is missing, ChordPilot will try `python -m pip install --user demucs` automatically for the current user unless `CHORDPILOT_AUTO_INSTALL_DEMUCS=0` is set.

The MVP works without those libraries by falling back to a deterministic draft chart. For production analysis, install ffmpeg and add it to PATH. Later builds can bundle the backend with PyInstaller so users do not need a separate Python installation.

If multiple Python installations are present, point the app at the correct interpreter:

```powershell
$env:CHORDPILOT_PYTHON="C:\Path\To\python.exe"
npm start
```

For embedded distributions that need an explicit runtime home, also set `CHORDPILOT_PYTHONHOME`.

## Run

```powershell
npm start
```

### YouTube links on Windows

Paste a YouTube link and select **Start From Link**. If the downloader, audio conversion tools, or a compatible JavaScript runtime are missing, ChordPilot shows a confirmation popup. Select **Download & Install** to download the required tools from their official GitHub releases. The app verifies each download, shows setup progress, and continues the same YouTube link automatically. No restart, terminal commands, or administrator access are needed.

Automatic tool setup supports 64-bit Windows and stores its tools under ChordPilot's user data folder. Existing compatible tools are reused. You can cancel without losing the pasted link; if setup fails, select **Start From Link** again to retry. This setup covers YouTube tools (yt-dlp, FFmpeg/FFprobe, and Deno when no compatible Node.js or Deno is available). Python analysis dependencies follow the setup instructions above.

## Run in a browser on your LAN

The Docker runtime serves the full ChordPilot workflow to browsers on the same trusted local network. Build and start it from the repository root:

```bash
docker compose up -d --build
docker compose ps
```

On Linux, find the host computer's LAN address with:

```bash
hostname -I
```

From another laptop on the same network, open `http://<host-ip>:2712`. If the page is not reachable, allow inbound TCP port `2712` through the host computer's firewall and check that the laptops are not on an isolated guest or client network. The Compose port is published on all host interfaces.

This service has no authentication, TLS, or per-user isolation. Use it only on a trusted LAN and do not expose it directly to the public internet. Anyone who can reach the selected port can upload and download audio, inspect stored sessions, and start CPU-intensive analysis work.

Inspect health and follow logs with:

```bash
docker compose ps
docker compose logs -f chordpilot
```

To use a different host port, set `CHORDPILOT_PORT` when starting the stack, then open that port in the browser and firewall:

```bash
CHORDPILOT_PORT=2713 docker compose up -d --build
```

The default audio upload limit is 512 MiB. Override it in bytes with `CHORDPILOT_UPLOAD_LIMIT_BYTES` when starting Compose. Disk-backed session imports have a separate 96 MiB default (up to 128 MiB via `CHORDPILOT_SESSION_UPLOAD_LIMIT_BYTES`). The 10 MiB JSON request limit is unchanged; larger sessions use the dedicated import endpoint and larger chart exports use a single multipart chart payload with the same bounded limit.

All uploads, sessions, downloaded models, generated files, and analysis caches live in the `chordpilot-data` named volume. Stopping and removing the service preserves that volume:

```bash
docker compose down
```

Use the following only when you intentionally want to delete all ChordPilot uploads, sessions, models, generated files, and caches:

```bash
docker compose down -v
```

High-quality Demucs analysis runs on the CPU and can be slow. Its first run downloads the selected Demucs model into the persistent data volume; later runs reuse it. The current Python 3.11 audio dependency stack uses an amd64 Essentia wheel, so the Compose service targets `linux/amd64`. An ARM64 host therefore needs amd64 emulation (QEMU/binfmt, normally included with Docker Desktop), and the initial image build and analysis will be substantially slower under emulation.

**Hardware Recommendations for Better Performance:**
For significantly faster High-Quality analysis (stem separation), we strongly recommend running the native Desktop app (Electron) directly on a machine with a dedicated GPU or Apple Silicon. If you prefer to use this Docker LAN runtime, you can manually configure Docker for GPU passthrough (e.g., via the NVIDIA Container Toolkit) and update the backend script (`chordpilot_stems.py`) to use `device="cuda"` instead of `"cpu"`. Note that Docker Desktop for Mac does not support GPU passthrough to Linux containers.

Run the host-published API smoke test after the service is healthy:

```bash
npm run smoke:web
```

To verify that a saved session survives a container restart, record the first smoke run's session ID, restart the service, wait until it is healthy, and verify the same state file:

```bash
npm run smoke:web -- --state-file /tmp/chordpilot-smoke-session.json
docker compose restart chordpilot
docker compose ps
npm run smoke:web -- --verify-existing-session /tmp/chordpilot-smoke-session.json
```

`--verify-existing-session` also accepts the session ID printed by the first smoke run directly. Set `CHORDPILOT_WEB_URL` when testing a non-default port or a remote host, for example `CHORDPILOT_WEB_URL=http://127.0.0.1:2713 npm run smoke:web`.

## Build desktop apps

Install dependencies once with `npm install` or `npm ci`, then build on the operating system you are targeting.

Build an unpacked app for the current operating system:

```text
npm run build
```

Platform-specific commands are also available:

```text
npm run build:win
npm run build:mac
```

Reusable build helpers perform dependency checks, select an architecture, run packaging, and verify the output:

```powershell
# Windows x64 unpacked app
.\scripts\build-windows.ps1

# Windows ARM64 distributable ZIP, installing dependencies first
.\scripts\build-windows.ps1 -Mode distribution -Architecture arm64 -InstallDependencies
```

```bash
# macOS unpacked app for the current Mac architecture
bash scripts/build-macos.sh

# Apple Silicon DMG + ZIP, installing dependencies first
bash scripts/build-macos.sh --distribution --arch=arm64 --install
```

The same helpers can be launched through `npm run build:tool:win` and `npm run build:tool:mac`. Build verification can also be rerun independently with `npm run verify:build` and explicit `--platform`, `--architecture`, and `--mode` arguments.

The Windows build creates `dist/win-unpacked/ChordPilot.exe` and refreshes the repository shortcut as `ChordPilot - Windows.lnk`. The macOS build creates `ChordPilot.app` under `dist/mac*` and refreshes `ChordPilot - macOS.app` as a local symlink to the newest app bundle.

Create distributable archives or installers with:

```text
npm run dist:win
npm run dist:mac
```

Distribution artifacts include a platform suffix, for example `ChordPilot-0.1.0-Windows-x64.zip` or `ChordPilot-0.1.0-macOS-arm64.dmg`.

### macOS requirements

Run macOS builds on a Mac. Install Node.js and Python 3, then install the optional command-line tools used by the full feature set:

```bash
brew install python yt-dlp ffmpeg
python3 -m pip install demucs
```

ChordPilot checks the standard Apple Silicon and Intel Homebrew locations for Python, yt-dlp, and ffmpeg. An unsigned local build may need to be opened once with Finder's **Open** command. Public distribution should use an Apple Developer certificate and notarization.

Repository maintainers can also run the manual **Build macOS** workflow from GitHub Actions and download the generated artifact without owning a Mac. Choose `arm64` for Apple Silicon or `x64` for Intel Macs.

## Unit tests

Run the complete JavaScript and Python unit-test suite:

```text
npm test
```

Use `npm run test:unit` for the Electron/renderer tests or `npm run test:python` for the backend tests. The Python test launcher follows ChordPilot's interpreter rules and supports `CHORDPILOT_PYTHON` plus `CHORDPILOT_PYTHONHOME` when an explicit runtime is needed.

## MIDI import and pickups

Use **Click WAV** on desktop to export the saved pulse times. Import this file at time zero without stretching, then disable the DAW click to hear the guide alone. Choose dotted-quarter grouping only for confirmed 6/8 with two or six saved pulses per bar. The guide leaves MIDI and the DAW ruler unchanged.

In I Love You 3000 the pickup starts at 0.300 s. The first full bar starts at 2.400 s (tick 3280). A regular 4/4 ruler can place it at tick 3840 instead. In REAPER, allow a partial measure and place meter markers at the saved pickup and first full bar. Verify the guide against the imported notes.

See [reviewed melody bends and drum velocities](docs/reviewed-melody-bends.md) for optional desktop and CLI exports.

### Optional lead and backing estimates

**Generate Vocal Pair (Local)** needs a saved session with a registered 44.1 kHz mono or stereo combined-vocals WAV up to eight minutes, NumPy, SciPy, CPU ONNX Runtime and the supported local Karaoke 2 ONNX file. ChordPilot checks the model fingerprint and downloads nothing. Select a new folder and open the resulting session copy. **Import Prepared Vocal Pair** accepts an existing pair folder containing the generated `stems` directory and manifest.

Audition both lanes before choosing **Analyse Lead Estimate**. Backing voices can remain in the lead estimate even when there is no lead singer. **Analyse Melody** continues to use combined vocals.

### Checking the host ruler

In **Edit**, choose the detected or corrected tracks you want, then select **MIDI**. For a first import, use an empty DAW project. Import the tempo map and put the matching audio and MIDI at the same project start. Compare note onsets against the audio and compare the DAW's first full bar and click against the saved chart separately.

A DAW can align notes to the audio but still put a pickup barline or meter change in the wrong place. For instance, REAPER can move a time-signature change to a regular barline on import. Do not drag the audio or MIDI to make the ruler line up. In a copy of the REAPER project, the [tempo/time-signature marker controls](https://dlx.reaper.fm/userguide/) let you set the saved meter at the first full downbeat and allow a partial measure before it. After changing the ruler, recheck the click, note onsets, and audio alignment before using the project. This is a host-side adjustment, not an automatic MIDI export option. A 6/8 click can also need host-side grouping into two dotted-quarter pulses.

## Backend CLI

Analyse audio:

```powershell
python backend/chordpilot.py analyze "song.wav"
```

Export a chart:

```powershell
python backend/chordpilot.py export chart.json musicxml out.musicxml
```

Run a backend smoke test:

```powershell
npm run check:python
```

## Notes

The analysis pipeline is intentionally layered:

- Essentia, when available, is used for BPM/key style descriptors.
- librosa, when available, is used for duration and beat tracking.
- Chordino/NNLS Chroma can be added later as an external command stage.
- A fallback generator returns a useful editable chart when analysis dependencies are absent or audio decoding fails.

## Chart layout and playback

The chart header has a shared **Bars per line: 2 | 4** selector (default **4**)
for chord charts, measure grids, bass score/TAB, drum sheets and ChordPro text.
Section boundaries start a new system. Layout preferences are saved with the
session. The editable table retains its normal row layout.

Use **Auto-follow** beside Source Playback to keep the active system visible.
Manual scrolling pauses following for eight seconds; **Resume following** returns
sooner. The current measure stays highlighted when following is off. Measures
remain clickable for seeking.

The chart header's **PDF** button exports the current renderer and density.
In the web app it opens the browser print dialog; choose Save as PDF. Paper size
adapts between A4 portrait/landscape and A3 for dense notation so notes remain
readable. See [notation layout](docs/notation-layout.md) for details and validation.

## How analysis works

**Fast** analyzes the decoded mix. **High Quality Stems** separates vocals, drums, bass and accompaniment with Demucs, then estimates chord tones primarily from accompaniment and uses Bass as separate root/inversion evidence. The selected chord source, instrument/FX preset, timing grid, stability and spectral controls are available under Analysis Options. The result is an editable estimate; percentages are heuristic ranking scores, not calibrated probabilities.

Choose presets by instrument, arrangement, playing style and effects: mixed instruments, clean guitar arpeggios, sustained keys, rhythmic piano/keys, layered reverb or short articulated changes. Genre examples in the descriptions help identify the sound. Every preset shares the same chord vocabulary, and saved sessions retain the actual analysis values. [Current preset calibration and audio-only session audit](docs/superpowers/validation/2026-10-19-promises-molina-benchmark.md).

Beat timing now follows detected attacks throughout the recording; rounded display BPM does not rebuild the grid. **Reanalyse Chords** updates an older session with the new timing and can reuse existing stems. **Beat Offset (seconds)** shifts timing, while **First Downbeat** selects which tracked beat begins the first full bar and retains earlier beats in a pickup bar. Automatic analysis still assumes 4/4 and does not confidently identify musical downbeats. See the [timing validation](docs/superpowers/validation/2026-10-19-tempo-bar-validation.md) for measured results and remaining limitations.

Reanalyse Chords uses the available decoded audio and stems without rerunning Demucs; Reanalyse All + Stems repeats separation. Local Study analyzes an exact selected interval and saves its input settings and evidence alongside later reruns. Its full-range result may differ from a grouped timeline event at a chord change. See [TODO.md](TODO.md) for current algorithm limitations and [reference run instructions](docs/superpowers/validation/reference-runs.md) for reproducible checks.
