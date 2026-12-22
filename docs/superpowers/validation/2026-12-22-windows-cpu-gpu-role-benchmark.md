# Clean Windows CPU and Matched CUDA GPU Role-Detection Benchmark (`#50`)

## Scope and Decision

This report completes [issue #50](https://github.com/fluo6/ChordPilot/issues/50) (child of [#7](https://github.com/fluo6/ChordPilot/issues/7)) by benchmarking the pinned 8-fold `all-in-one-infer` (`harmonix-all`) + `htdemucs` functional-structure pipeline on native Windows 11 in two matched configurations:

1. **Clean Windows CPU-only installation** (`Python 3.12.10`, `torch 2.5.1+cpu`, `CUDA=False`), freshly created with no C++ compiler and no pre-populated caches.
2. **Matched Windows CUDA GPU environment** (`NVIDIA GeForce RTX 2080 Super 8 GiB`, driver `610.91`, `torch 2.5.1+cu121`) using the exact same non-torch package pins, verified offline model weights, and source audio.

**Opt-in status unchanged:** No production dependencies, built-in structure defaults, or saved sessions were modified. The neural role detector remains strictly opt-in and unintegrated pending independent whole-song accuracy validation in [#7](https://github.com/fluo6/ChordPilot/issues/7).

---

## Hardware and Verified Inputs

| Item | Value |
| --- | --- |
| OS | Microsoft Windows 11 Home (`10.0.26300`, build `26300`) |
| CPU | Intel Core i7-10750H @ 2.60 GHz (6 physical cores / 12 logical processors) |
| Host RAM | `34,190,737,408` bytes (`34.19 GB` / `31.84 GiB`) |
| GPU (matched CUDA runs) | NVIDIA GeForce RTX 2080 Super (`8,192 MiB` VRAM, driver `610.91`, CUDA `12.1`) |
| Python | `3.12.10` (`MSC v.1943 64 bit (AMD64)`) |
| FFmpeg | Bundled `ffmpeg-static` (`44.1 kHz` stereo `pcm_s16le` decode) |

### Immutable Source Audio (Verified Before and After All Runs)

| Song | Bytes | Decoded Duration (`44.1 kHz` stereo) | Input Spectrogram Shape | SHA-256 |
| --- | ---: | ---: | --- | --- |
| `浪費時間 Waste Of Time [w_jtUvdBjFo].mp3` | `7,718,671` | `252.253 s` (`11,124,372` frames) | `[1, 4, 25226, 81]` | `2416ea8e05ea879c968ebf64b3d57dfc6917c82d2d7ed0e21467f0e1a98ddeac` |
| `Overjoyed [678STgx-Esw].mp3` | `7,580,972` | `222.467 s` (`9,810,780` frames) | `[1, 4, 22247, 81]` | `fa4413b7a82f785027b6f87c83c2d340aa11e3480f813c8377a3680fe0c12ed6` |

### Verified Offline Model Checkpoints (`HF_HUB_OFFLINE=1`, `weights_only=True`)

- **HTDemucs separator (`955717e8-8726e21a.th`):** SHA-256 `8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4` (`overlap=0.25`, `fp16=False`).
- **`harmonix-all` 8-fold ensemble** (`taejunkim/allinone`, revision `379e5fd010b3fdd0ee8381ff8cbcfa51d70b5c19`), all 8 folds SHA-256 verified offline (`harmonix-fold0-0fbd3815.pth` through `harmonix-fold7-0b097723.pth`).

---

## Clean Windows CPU-Only Installation Steps and Dependencies

A brand-new virtual environment was created from system `Python 3.12.10` with no prior wheels in the venv and installed directly from PyPI + the official PyTorch CPU wheel index:

```powershell
python -m venv venv-cpu
venv-cpu\Scripts\python.exe -m pip install --upgrade pip
venv-cpu\Scripts\python.exe -m pip install `
  --index-url https://download.pytorch.org/whl/cpu `
  --extra-index-url https://pypi.org/simple `
  torch==2.5.1+cpu torchaudio==2.5.1+cpu `
  all-in-one-infer==3.1.0 madmom-infer==0.2.0 demucs-infer==4.4.0 `
  librosa==0.11.0 numpy==1.26.4 scipy==1.13.1 numba==0.60.0 llvmlite==0.43.0 `
  hydra-core==1.3.2 omegaconf==2.3.0 antlr4-python3-runtime==4.9.3 `
  huggingface-hub==0.36.0 psutil==7.2.2 soundfile==0.14.0
```

- **Install wall time:** `180.74 s` (including `pip` upgrade and wheel download/unpack).
- **Compiler requirement:** **None.** Every native dependency resolved from prebuilt Windows `win_amd64` wheels; only `antlr4-python3-runtime==4.9.3` built a pure-Python wheel (`sdist`).
- **CUDA check in clean CPU venv:** `torch.cuda.is_available() == False`.
- **Resolved core package versions (identical in both CPU and matched GPU runs except `torch`/`torchaudio`):**
  `all-in-one-infer==3.1.0`, `madmom-infer==0.2.0`, `demucs-infer==4.4.0`, `librosa==0.11.0`, `numpy==1.26.4`, `scipy==1.13.1`, `numba==0.60.0`, `llvmlite==0.43.0`, `hydra-core==1.3.2`, `omegaconf==2.3.0`, `antlr4-python3-runtime==4.9.3`, `huggingface-hub==0.36.0`, `psutil==7.2.2`, `soundfile==0.14.0`, `matplotlib==3.11.2`, `scikit-learn==1.10.0`, `soxr==1.2.0`.
  - Clean CPU venv: `torch==2.5.1+cpu`, `torchaudio==2.5.1+cpu`.
  - Matched GPU overlay (`PYTHONPATH` overlay over `.tool-cache\separator\venv`, leaving the host venv unmodified): `torch==2.5.1+cu121`, `torchaudio==2.5.1+cu121`.

---

## Measurement Protocol

- **Cold vs warm cache isolation:** Each song used a fresh private `XDG_CACHE_HOME`, `MPLCONFIGDIR`, and `NUMBA_CACHE_DIR` for the **cold** run, then reused those populated directories for the **warm** run. Every run used a brand-new working directory; **no stems or spectrograms were reused between runs**. OS page caches were not manually dropped (no reboot claim).
- **Deterministic seeding:** `random.seed(0)`, `torch.manual_seed(0)`, and (on CUDA) `torch.cuda.manual_seed_all(0)` were set before `htdemucs` separation.
- **CPU threading:** Protocol baseline runs set `OMP_NUM_THREADS=2`, `MKL_NUM_THREADS=2`, `OPENBLAS_NUM_THREADS=1`, `torch.set_num_threads(2)`, `torch.set_num_interop_threads(1)` to match the Linux CPU protocol. A supplemental 6-thread probe (`threads=6`) was also measured on the same spectrograms.
- **Process-tree memory & CPU guard:** Every run executed under a `psutil` 25 ms sampler (`measure_tree_guard.py`) recording simultaneous process-tree aggregate RSS, cumulative user+system CPU seconds across all observed PIDs, and minimum host available RAM (reserve `1.5 GiB`). A `6 GiB` RSS ceiling (CPU) / `8 GiB` ceiling (GPU) was used so true Windows peaks could be observed without premature termination.

---

## End-to-End Resource Results (Clean Windows CPU vs Matched RTX 2080 Super GPU)

Each benchmark run executes one complete end-to-end single pass (`imports` → `decode_pcm` → `htdemucs` → `spectrogram` → `ensemble_load` → `ensemble_forward` → `functional_decode`) **plus** a second diagnostic `+2.0 s` padded forward pass and trimmed decode (`padded_ensemble_forward` + `padded_functional_decode` + `trim_logits_then_decode`). Both the **single-pass** time (actual production inference cost) and the **full-script** wall/CPU totals are reported below.

### Summary Table

| Run | 1-Pass Wall (s) | Full-Script Wall (s) | Process-Tree CPU (s) | Peak Aggregate RSS (GB / GiB) | Min Host Avail (GiB) | Peak CUDA Alloc: HTDemucs / Ensemble (MiB) | Peak CUDA Reserved: HTDemucs / Ensemble (MiB) | Exit |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: |
| **Win CPU** `Waste of Time` cold | `297.80` | `377.19` | `717.73` | `3.188 GB` / `2.969 GiB` | `15.32` | — | — | `0` |
| **Win CPU** `Waste of Time` warm | `293.14` | `373.19` | `714.50` | `3.243 GB` / `3.020 GiB` | `15.61` | — | — | `0` |
| **Win CPU** `Overjoyed` cold | `264.05` | `328.47` | `625.77` | `3.303 GB` / `3.076 GiB` | `15.71` | — | — | `0` |
| **Win CPU** `Overjoyed` warm | `266.02` | `331.69` | `631.92` | `3.377 GB` / `3.145 GiB` | `15.46` | — | — | `0` |
| **Win GPU** `Waste of Time` cold | `45.91` | `49.45` | `40.42` | `3.486 GB` / `3.247 GiB` | `15.13` | `1,102.4` / `872.2` | `1,666.0` / `1,002.0` | `0` |
| **Win GPU** `Waste of Time` warm | `28.27` | `31.62` | `39.94` | `3.439 GB` / `3.203 GiB` | `15.13` | `1,102.4` / `872.2` | `1,666.0` / `1,002.0` | `0` |
| **Win GPU** `Overjoyed` cold | `26.91` | `30.08` | `37.64` | `3.150 GB` / `2.933 GiB` | `15.37` | `1,037.9` / `771.6` | `1,560.0` / `906.0` | `0` |
| **Win GPU** `Overjoyed` warm | `26.56` | `29.81` | `37.14` | `3.199 GB` / `2.979 GiB` | `15.37` | `1,037.9` / `771.6` | `1,560.0` / `906.0` | `0` |

> **Resource-guard finding (critical for Windows):** On Windows 11, clean CPU-only runs peaked at **`3.188–3.377 GB` (`2.969–3.145 GiB`)** sampled aggregate RSS across `3` simultaneous processes (`python` + child/guard/ffmpeg), which is ~`50–55%` higher than Linux CPU (`~2.0–2.1 GiB` / `~2.15–2.28 GB`). **Both** the earlier `2.5 GiB` guard and the raised `3.0 GiB` guard (`3,221,225,472` bytes) would abort `3` of `4` valid Windows CPU runs (`3.020`, `3.076`, and `3.145 GiB`). Any Windows resource guard must allow at least **`3.5–4.0 GiB` (`~3.76–4.29 GB`)** aggregate host RSS.

### Per-Stage Wall Times (Seconds)

| Stage | CPU `Waste` cold | CPU `Waste` warm | CPU `Overj` cold | CPU `Overj` warm | GPU `Waste` cold | GPU `Waste` warm | GPU `Overj` cold | GPU `Overj` warm | Warm Speedup (GPU vs 2-thr CPU) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `imports` | `4.031` | `3.313` | `4.187` | `3.469` | `4.313` | `3.656` | `4.360` | `3.609` | `~0.9–1.0×` |
| `decode_pcm` | `0.703` | `0.625` | `0.641` | `0.578` | `0.594` | `0.625` | `0.609` | `0.688` | `~1.0×` |
| `htdemucs` | `208.125` | `205.000` | `191.297` | `192.000` | `29.843` | `13.438` | `12.172` | `12.375` | **`15.3–15.5×`** |
| `spectrogram` | `6.438` | `6.203` | `5.375` | `6.047` | `6.328` | `6.062` | `5.422` | `5.312` | `~1.0–1.1×` |
| `ensemble_load` | `0.906` | `1.000` | `0.797` | `1.063` | `2.125` | `2.047` | `2.000` | `2.109` | `0.5×` (PCIe upload) |
| `ensemble_forward` | `77.282` | `76.718` | `61.469` | `62.578` | `2.422` | `2.141` | `2.063` | `2.204` | **`28.4–35.8×`** |
| `functional_decode` | `0.312` | `0.282` | `0.281` | `0.281` | `0.281` | `0.297` | `0.281` | `0.265` | `~1.0×` |
| **1-Pass Total** | **`297.80`** | **`293.14`** | **`264.05`** | **`266.02`** | **`45.91`** | **`28.27`** | **`26.91`** | **`26.56`** | **`10.0–10.4×`** |
| `padded_ensemble_forward` | `77.969` | `78.609` | `63.078` | `64.281` | `1.968` | `2.000` | `1.797` | `1.797` | `35.8–39.3×` |
| `padded_functional_decode` | `0.015` | `0.031` | `0.016` | `0.031` | `0.031` | `0.016` | `0.016` | `0.031` | `~1.0×` |
| `trim_logits_then_decode` | `0.031` | `0.031` | `0.016` | `0.031` | `0.032` | `0.032` | `0.015` | `0.031` | `~1.0×` |

- **Cold vs warm behavior:** On CPU, cold and warm times are nearly identical (`377.19` vs `373.19 s` on `Waste of Time`; `328.47` vs `331.69 s` on `Overjoyed`) because compute is dominated by `htdemucs` (`~70–72%` of 1-pass time) and `ensemble_forward` (`~23–26%`). On GPU, the first cold CUDA run pays a `~16.4 s` one-time CUDA/cuDNN kernel initialization penalty inside `htdemucs` (`29.84 s` cold vs `13.44 s` warm on `Waste of Time`).
- **Supplemental 6-thread CPU scaling (all 6 physical cores on i7-10750H):** Increasing `OMP_NUM_THREADS` / `torch.set_num_threads` from `2` to `6` reduced `ensemble_forward` wall time from `76.72–77.28 s` to **`39.05 s`** (`232.13 s` CPU, `1.97×` faster) on `Waste of Time` and from `61.47–62.58 s` to **`34.55 s`** (`203.92 s` CPU, `1.79×` faster) on `Overjoyed` — consistent with the `31–43 s` 6-thread range observed earlier in `#50`, while still `16–18×` slower than RTX 2080 Super CUDA (`2.06–2.42 s`).

---

## Comparison Against Historical GPU Probe and Linux CPU Runs

| Reference | Platform / Config | `Waste of Time` | `Overjoyed` | Notes |
| --- | --- | --- | --- | --- |
| **This benchmark (Win CPU)** | Win 11, i7-10750H (`2` thr), `torch 2.5.1+cpu`, HTDemucs | `293.1–297.8 s` 1-pass (`373.2–377.2 s` full), `3.188–3.243 GB` (`2.969–3.020 GiB`) RSS, `14` segs | `264.1–266.0 s` 1-pass (`328.5–331.7 s` full), `3.303–3.377 GB` (`3.076–3.145 GiB`) RSS, `11` segs | Clean isolated install; `0 / 47,473` frame diffs vs Win GPU |
| **This benchmark (Win GPU)** | Win 11, RTX 2080 Super (`8 GiB`), `torch 2.5.1+cu121`, HTDemucs | `28.3–45.9 s` 1-pass (`31.6–49.5 s` full), `872.2 MiB` ens / `1,102.4 MiB` HTDemucs alloc VRAM, `14` segs | `26.6–26.9 s` 1-pass (`29.8–30.1 s` full), `771.6 MiB` ens / `1,037.9 MiB` HTDemucs alloc VRAM, `11` segs | Exact match to Win CPU on all `14` + `11` decoded segments |
| **Oct 25 Win GPU probe** ([doc](./2026-10-25-semantic-structure-experiment.md)) | Win 11, shared GPU contention, `torch 2.5.1+cu121` | `200.07 s` (HTDemucs, contended), **`872 MiB`** functional CUDA alloc, `14` segs | `99.45 s` (**MDX-extra cached stems — unmatched separator**), `869 MiB` functional CUDA alloc, `11` segs | `Waste of Time` HTDemucs functional VRAM (`872` vs `872.2 MiB`) and all `14` boundaries/labels match **exactly**; uncontended GPU is `4.4–7.1×` faster. `Overjoyed` Oct 25 probe used MDX-extra stems, so this benchmark provides the first matched HTDemucs GPU run for `Overjoyed`. |
| **Linux CPU (`#50` after `#59`)** | Linux x86_64, `2` thr, pinned `torch 2.5.1+cpu`, HTDemucs | `414.88 s` cold / `349.11 s` warm (full script), `~2.0–2.1 GiB` RSS, `14` segs | `318.85 s` cold / `310.32 s` warm (full script), `~2.0–2.1 GiB` RSS, `11` segs | Comparable full-script CPU wall time; Windows RSS is `~1.0 GiB` higher (`2.97–3.15 GiB` vs `~2.0–2.1 GiB`). |

---

## Cross-Device Output Parity, Padding, and Granularity Findings

### 1. Exact CPU vs GPU Parity (Seeded Deterministic Runs)

Across all 4 Windows CPU runs and all 4 Windows GPU runs:
- **`Waste of Time` (`14` segments, `25,226` frames at `100 Hz`):** `0 / 25,226` raw argmax frame disagreements between CPU and GPU; all `14` decoded intervals (`0.00–0.30 start`, `0.30–18.50 intro`, `18.50–42.64 verse`, `42.64–58.50 verse`, `58.50–77.91 chorus`, `77.91–98.48 chorus`, `98.48–122.62 verse`, `122.62–141.46 inst`, `141.46–160.29 verse`, `160.29–179.11 chorus`, `179.11–199.68 chorus`, `199.68–223.84 chorus`, `223.84–245.62 chorus`, `245.62–252.26 end`) match identically across CPU cold/warm, GPU cold/warm, and the Oct 25 HTDemucs probe.
- **`Overjoyed` (`11` segments, `22,247` frames at `100 Hz`):** `0 / 22,247` raw argmax frame disagreements between CPU and GPU; all `11` decoded intervals (`0.00–0.17 start`, `0.17–34.84 verse`, `34.84–56.50 verse`, `56.50–69.51 verse`, `69.51–104.19 chorus`, `104.19–138.32 verse`, `138.32–153.30 verse`, `153.30–178.58 chorus`, `178.58–190.88 chorus`, `190.88–213.97 chorus`, `213.97–222.47 outro`) match identically across CPU cold/warm and GPU cold/warm.
- Raw float32 logit hashes differ slightly between CPU and GPU due to BLAS/cuDNN floating-point reduction order, without changing a single argmax frame across `47,473` frames.

### 2. Padding Effects (`+1.0 s`, `+2.0 s`, `+5.0 s` Zero-Frame Tail Padding)

Appending exact zero-value feature frames (`log(1) = 0` at `100 Hz`) to the end of the spectrogram propagates backwards across **`44–76 s`** of the track due to All-In-One's dilated temporal convolutions and long-range attention:

| Song & Condition | Frames Added | Flipped Prefix Argmax Frames | Earliest Flip Before End | Prefix Max Abs Logit Diff (`sec` / `fn`) | Untrimmed Decoded Effect | Trimmed-Before-Decode Parity |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| `Waste of Time` (seeded, `+2.0 s`, CPU & GPU) | `200` | `30 / 25,226` | `43.77 s` (`208.49 s`) | `0.9996` / `0.7339` | Final `end` extended `+2.00 s` (`252.26 → 254.26 s`) | **Exact match** (`14/14`) |
| `Overjoyed` (seeded, `+2.0 s`, CPU & GPU) | `200` | `207 / 22,247` | `76.20 s` (`146.27 s`) | `1.5346` / `0.9871` | Final `8.50 s` segment (`213.97–222.47 s`) **flips `outro → end`** AND extends to `224.47 s` | **Exact match** (`11/11`, restores `outro`) |
| `Overjoyed` (probe, `+1.0 s` / `+2.0 s` / `+5.0 s`) | `100` / `200` / `500` | `151` / `211` / `221` | `76.19 s` (`146.28 s`) | `1.46–1.56` / `0.97–1.06` | `+1 s`: `outro` leaks `+1.00 s`; `+2 s` & `+5 s`: **flips `outro → end`** and leaks `+2.00` / `+5.00 s` | **Exact match** (`11/11`) at all 3 lengths |
| `Waste of Time` (unseeded `shifts=1` probe, `+1 s` / `+2 s` / `+5 s`) | `100` / `200` / `500` | `15` / `34` / `90` | `55.14 s` (`197.12 s`) | `1.00–1.10` / `0.63–0.89` | Final `end` leaks `+1/+2/+5 s`; at `+2 s` & `+5 s`, internal segment `[11]` (`199.68–222.67 s`) flips `bridge → chorus` | `+1 s`: exact; **`+2 s` & `+5 s`: fails parity** (`[11]` stays flipped `bridge → chorus` even after logit trimming!) |

**Takeaways for future opt-in integration:**
1. **Never pad full-song spectrograms with trailing silence** at inference time, and never allow padded time into decoded song intervals. Even trimming logits back to exact valid frames cannot guarantee invariance when an internal section sits near a decision boundary (`Waste of Time` unseeded `[11]`, `30–52 s` before song end).
2. **Pin PRNG seeds before `demix` (or control `shifts`):** `allin1_infer.stems._run_demucs_separation` calls `demucs_infer.apply.apply_model` with default `shifts=1` (random time shift). Seeding `random` + `torch` makes CPU and GPU `100%` reproducible (`0/47,473` frame diffs); omitting seeding allowed a single random HTDemucs shift to move boundary `[11]` on `Waste of Time` by `1.17 s` (`223.84 → 222.67 s`) and flip its `23 s` role label (`chorus → bridge`).

### 3. Granularity and Frame-Rounding Effects

- **100 Hz frame overrun:** Because features run at `100 Hz` (`10 ms` hops), the final decoded boundary slightly exceeds exact PCM duration (`+6.667 ms` on `Waste of Time`: `252.26 s` vs `252.253 s`; `+3.333 ms` on `Overjoyed`: `222.47 s` vs `222.467 s`). Any future session adapter must clamp only the final endpoint to exact source duration without altering internal boundaries.
- **Raw argmax chatter vs functional decoding:** Raw framewise argmax exhibits heavy boundary chatter (`201` runs on `Waste of Time`, `102` runs on `Overjoyed`), which `postprocess_functional_structure` smooths into `14` and `11` contiguous intervals.
- **Consecutive same-role phrase splits:** The model frequently emits adjacent intervals with identical role labels (`2` consecutive `verse` + `2` and `4` consecutive `chorus` blocks on `Waste of Time`; `3` consecutive `verse`, `2` consecutive `verse`, and `3` consecutive `chorus` blocks on `Overjoyed`). These represent sub-section/phrase granularity and must remain preserved as raw model intervals rather than silently merged or renamed into unsupported roles (`pre-chorus` / `post-chorus`).
