"""Offline ChordMini ONNX adapter (pinned, user-installed weights).

Host config: CHORDPILOT_CHORDMINI_RUNNER=<this absolute .py path>,
CHORDPILOT_CHORDMINI_MODEL_DIR=<absolute directory with chordnet.onnx/config.json>.
No network calls, model download or training.
"""
import hashlib
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
from chordpilot_engines import normalize_chord

SR = 22050
HOP = 2048
FILES = {
    "chordnet.onnx": "1faee8e1cf168300afe0f47517e76836ac200c3841b0fb430fad7dfea5ad6394",
    "config.json": "1f26c11ebea51ec08f12e813eb213a729fa0ecc407ac7632dfdc7bad67e65aa4",
}


def segments_from_frames(labels, duration):
    """Use the existing source clock, with no synthetic pickup or extrapolated tail."""
    rows = []
    for index, label in enumerate(labels):
        start = min(duration, round(index * HOP / SR, 3))
        end = min(duration, round((index + 1) * HOP / SR, 3))
        if end <= start:
            break
        chord = normalize_chord("N" if label == "X" else label)
        if rows and rows[-1]["chord"] == chord:
            rows[-1]["end"] = end
        else:
            rows.append({"start": start, "end": end, "chord": chord})
    return rows


def _cpu_session(ort, model_path):
    # This adapter is a local-only analysis path. The installed runtime can
    # enable platform telemetry independently of the model and input files.
    ort.disable_telemetry_events()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 3
    options.inter_op_num_threads = 1
    return ort.InferenceSession(str(model_path), sess_options=options,
                                providers=["CPUExecutionProvider"])


def infer(source):
    import librosa
    import numpy as np
    import onnxruntime as ort
    from scipy.ndimage import uniform_filter1d
    from chordpilot_audio import load_audio

    root = Path(os.environ["CHORDPILOT_CHORDMINI_MODEL_DIR"])
    if not root.is_absolute():
        raise ValueError("Use an absolute model directory.")
    for name, expected in FILES.items():
        with (root / name).open("rb") as handle:
            if hashlib.file_digest(handle, "sha256").hexdigest() != expected:
                raise ValueError("ChordMini model revision differs from the tested files.")
    conf = json.loads((root / "config.json").read_text(encoding="utf-8"))
    y, sr = load_audio(Path(source), target_sr=SR)
    if sr != SR or len(y) < SR:
        raise ValueError("ChordMini requires at least one second of decoded audio.")
    # Same full-mix CQT + model graph normalization used in the frozen bake-off.
    cqt = librosa.cqt(y, sr=SR, hop_length=HOP, fmin=conf["fmin"],
                      n_bins=144, bins_per_octave=24, tuning=0.0)
    features = np.log(np.abs(cqt).T + 1e-6).astype("float32")
    count = len(features)
    windows = np.pad(features, ((0, (-count) % 1728), (0, 0))).reshape(-1, 16, 108, 144)
    model = _cpu_session(ort, root / "chordnet.onnx")
    if model.get_inputs()[0].shape != [16, 108, 144]:
        raise ValueError("Unexpected ChordMini model input.")
    logits = np.concatenate([model.run(["logits"], {"features": window})[0].reshape(-1, 170)
                             for window in windows])[:count]
    if not np.isfinite(logits).all():
        raise ValueError("Non-finite model output.")
    labels = [conf["chordVocab"][index] for index in
              uniform_filter1d(logits, 9, axis=0, mode="nearest").argmax(axis=1)]
    return {"segments": segments_from_frames(labels, round(len(y) / SR, 3))}


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: chordmini-runner.py AUDIO")
    print(json.dumps(infer(sys.argv[1]), ensure_ascii=False, allow_nan=False))
