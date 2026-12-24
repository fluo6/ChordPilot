"""Prepare estimated lead/backing from an explicitly selected combined-vocal WAV."""
import hashlib
import json
import shutil
import sys

import numpy as np
from scipy import fft
from scipy.io import wavfile

from chordpilot_vocal_pair_io import RATE, read_prepared_source, read_complete_wav, sha
FFT_SIZE, HOP, FRAMES, BINS = 5120, 1024, 256, 2048
TRIM = FFT_SIZE // 2
CHUNK = HOP * (FRAMES - 1)
STRIDE = round(CHUNK * .75)
GENERATION = CHUNK - 2 * TRIM
WINDOW = np.hanning(FFT_SIZE + 1)[:-1].astype("float32")
MODEL_SHA256 = "bf32e15105a09c0f7dddd2b67346146334d6f3ecb399ed7638eba2ab07cbf5f4"
MODEL_BYTES = 52_786_726


def verified_model(path):
    if not path.is_file() or path.stat().st_size != MODEL_BYTES:
        raise ValueError("Expected existing local Karaoke 2 ONNX weights; no download is attempted.")
    blob = path.read_bytes()
    if hashlib.sha256(blob).hexdigest() != MODEL_SHA256:
        raise ValueError("Local Karaoke 2 weights did not match the expected SHA-256.")
    try:
        import onnxruntime as ort
    except ImportError as exc:
        raise RuntimeError("Install CPU onnxruntime in the configured ChordPilot Python environment to use this optional tool.") from exc
    ort.disable_telemetry_events()
    opts = ort.SessionOptions()
    opts.intra_op_num_threads, opts.inter_op_num_threads = 3, 1
    model = ort.InferenceSession(blob, sess_options=opts, providers=["CPUExecutionProvider"])
    [source] = model.get_inputs()
    [result] = model.get_outputs()
    if (source.type != "tensor(float)" or result.type != source.type or source.name != "input"
            or source.shape[1:] != [4, BINS, FRAMES] or result.shape[1:] != [4, BINS, FRAMES]):
        raise ValueError("Unexpected Karaoke 2 model tensor format.")
    return model, ort.__version__


def stft(x):
    x = np.pad(x, ((0, 0), (TRIM, TRIM)), mode="reflect")
    frames = np.lib.stride_tricks.sliding_window_view(x, FFT_SIZE, axis=1)[:, ::HOP, :]
    return fft.rfft(frames * WINDOW, axis=2).transpose(0, 2, 1)


def inverse_stft(spec):
    frames = fft.irfft(spec.transpose(0, 2, 1), n=FFT_SIZE, axis=2) * WINDOW
    out = np.zeros((2, CHUNK + FFT_SIZE), dtype="float32")
    weight = np.zeros(CHUNK + FFT_SIZE, dtype="float32")
    window_square = WINDOW * WINDOW
    for i in range(FRAMES):
        loc = slice(i * HOP, i * HOP + FFT_SIZE)
        out[:, loc] += frames[:, i]
        weight[loc] += window_square
    region = slice(TRIM, CHUNK + TRIM)
    return out[:, region] / weight[region]


def separate_backing(vocals, weights, *, cancel_check=None):
    """Pinned local Karaoke 2 primary output is backing only for preprepared vocals."""
    if cancel_check is not None:
        cancel_check()
    model, runtime = verified_model(weights)
    one = vocals.ndim == 1
    inputs = np.broadcast_to(vocals, (2, len(vocals))) if one else vocals.T
    signal = np.pad(inputs, ((0, 0), (TRIM, TRIM + GENERATION - len(vocals) % GENERATION)))
    out = np.zeros_like(signal)
    scales = np.zeros(signal.shape[-1], dtype="float32")
    for start in range(0, signal.shape[-1], STRIDE):
        if cancel_check is not None:
            cancel_check()
        end = min(start + CHUNK, signal.shape[-1])
        count = end - start
        spec = stft(np.pad(signal[:, start:end], ((0, 0), (0, CHUNK - count))))[:, :BINS]
        tensor = np.stack((spec.real, spec.imag), axis=1).reshape(1, 4, BINS, FRAMES)
        tensor[:, :, :3, :] = 0
        [result] = model.run(None, {"input": tensor})
        if result.shape != tensor.shape or not np.isfinite(result).all():
            raise ValueError("Unexpected or nonfinite Karaoke 2 prediction.")
        p = result[0].reshape(2, 2, BINS, FRAMES)
        spectrum = np.pad(p[:, 0] + 1j * p[:, 1], ((0, 0), (0, FFT_SIZE // 2 + 1 - BINS), (0, 0)))
        window = np.hanning(count).astype("float32")
        out[:, start:end] += inverse_stft(spectrum)[:, :count] * window
        scales[start:end] += window
        if start == 0 and cancel_check is not None:
            print("vocals: processed first local inference window", file=sys.stderr, flush=True)
    if cancel_check is not None:
        cancel_check()
    region = slice(TRIM, TRIM + len(vocals))
    backing = (out[:, region] / np.maximum(scales[region], 1e-8)).T * 1.065
    return (backing.mean(axis=1) if one else backing), runtime


def write_wave(path, rate, audio):
    wavfile.write(path, rate, audio)


def prepare_pair(source, model, out, *, cancel_check=None):
    if cancel_check is not None:
        cancel_check()
    if out.exists() or out.is_symlink():
        raise FileExistsError("Choose a new output directory; existing files are not overwritten.")
    audio, orig_digest = read_prepared_source(source)
    backing, runtime = separate_backing(audio, model, cancel_check=cancel_check)
    if backing.shape != audio.shape or not np.isfinite(backing).all():
        raise ValueError("The estimated pair did not preserve a finite source sample clock.")
    backing = np.asarray(backing, dtype="float32")
    lead = audio - backing
    if max(float(np.max(np.abs(lead))), float(np.max(np.abs(backing)))) > 1:
        raise ValueError("Estimated stem exceeds full scale; no clipping or gain change is applied.")
    if sha(source) != orig_digest:
        raise ValueError("The vocal source changed during estimation; no stems published.")
    out.mkdir(mode=0o700)
    stage = out / ".partial"
    try:
        stage.mkdir(mode=0o700)
        assets = {}
        for name, signal in (("vocals_lead", lead), ("vocals_backing", backing)):
            if cancel_check is not None:
                cancel_check()
            file = stage / f"{name}.wav"
            write_wave(file, RATE, signal)
            rate, reopened = read_complete_wav(file)
            if rate != RATE or reopened.dtype != np.float32 or not np.array_equal(reopened, signal):
                raise ValueError("Staged WAV failed exact read-back.")
            assets[name] = {"file": file.name, "sha256": sha(file)}
        residual = float(np.max(np.abs(lead + backing - audio)))
        if residual > 1e-6 or sha(source) != orig_digest:
            raise ValueError("Pair failed reconstruction or source-identity check.")
        metadata = {"schema": 1, "estimate": True, "source_role": "vocals",
                    "source": {"sha256": orig_digest, "frames": len(audio), "sample_rate": RATE,
                               "channels": 1 if audio.ndim == 1 else 2},
                    "model_sha256": MODEL_SHA256, "onnxruntime": runtime,
                    "max_reconstruction_error": residual, "stems": assets}
        (stage / "manifest.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
        if cancel_check is not None:
            cancel_check()
        if sha(source) != orig_digest:
            raise ValueError("The vocal source changed during estimation; no stems published.")
        stage.rename(out / "stems")
    except BaseException:
        shutil.rmtree(out)
        raise
    return metadata
