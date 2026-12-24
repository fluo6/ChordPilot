"""Strict sample clock and source identity for optional offline vocal estimators."""
import hashlib
import io
import warnings

import numpy as np
from scipy.io import wavfile

RATE = 44100
LIMIT = 180_000_000


def sha(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def read_complete_wav(source):
    try:
        with warnings.catch_warnings():
            warnings.filterwarnings("error", message="Reached EOF prematurely.*", category=wavfile.WavFileWarning)
            return wavfile.read(source)
    except wavfile.WavFileWarning as exc:
        raise ValueError("Prepared vocal WAV is truncated; choose a complete source.") from exc


def read_prepared_source(source):
    if not source.is_file() or source.suffix.lower() != ".wav" or source.stat().st_size > LIMIT:
        raise ValueError("Choose a locally prepared combined-vocal WAV, up to eight minutes.")
    raw = source.read_bytes()
    rate, pcm = read_complete_wav(io.BytesIO(raw))
    if rate != RATE:
        raise ValueError("Prepared vocals must be 44.1 kHz; no resampling in this experimental command.")
    if pcm.ndim not in (1, 2) or (pcm.ndim == 2 and pcm.shape[1] != 2):
        raise ValueError("Prepared vocals must be mono or stereo.")
    if pcm.dtype in (np.int16, np.int32):
        audio = pcm.astype("float32") / np.float32(2 ** (8 * pcm.dtype.itemsize - 1))
    elif pcm.dtype == np.float32:
        audio = pcm
    else:
        raise ValueError("Prepared vocals must be signed 16/24/32-bit PCM or float32 WAV.")
    if (len(audio) < RATE // 10 or len(audio) > 8 * 60 * RATE or not np.isfinite(audio).all()
            or not 1e-7 <= float(np.max(np.abs(audio))) <= 1):
        raise ValueError("Prepared WAV must be finite, non-silent, within full scale and .1 seconds to eight minutes.")
    return audio, hashlib.sha256(raw).hexdigest()
