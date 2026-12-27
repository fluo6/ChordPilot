from __future__ import annotations

from chordpilot_common import *
from chordpilot_wav import IncompleteWav, has_iso_media_header, read_complete_wav
from chordpilot_cache import decoded_wav_cache_path, cache_key, verify_source_cache_key, file_fingerprint, verify_file_fingerprint

def audio_duration(path: Path) -> float:
    # A missing legacy input can still be an editable draft. A present
    # recording that fails decoding has no trustworthy source clock.
    source_present = path.exists()
    if path.suffix.lower() == ".wav" and not has_iso_media_header(path):
        try:
            with wave.open(str(path), "rb") as handle:
                frames = handle.getnframes()
                rate = handle.getframerate()
                if rate and frames:
                    handle.setpos(frames - 1)
                    try:
                        last = handle.readframes(1)
                    except (EOFError, RuntimeError) as exc:
                        raise RuntimeError("The WAV recording is truncated; relink a complete recording.") from exc
                    if len(last) != handle.getnchannels() * handle.getsampwidth():
                        raise RuntimeError("The WAV recording is truncated; relink a complete recording.")
                    return frames / float(rate)
        except RuntimeError:
            raise
        except Exception:
            pass
    try:
        audio, sr = load_audio(path)
        if not len(audio) or sr <= 0:
            raise RuntimeError("The recording contains no decoded audio.")
        return len(audio) / float(sr)
    except Exception:
        if source_present:
            raise
        return 180.0

def valid_cached_pcm_wav(path: Path, rate: int, channels: int) -> bool:
    # Both ffmpeg decode paths emit signed 16-bit PCM. The final frame must
    # exist; a truncated WAV header alone does not establish a complete cache.
    try:
        with wave.open(str(path), "rb") as wav:
            frames = wav.getnframes()
            if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (rate, channels, 2) or frames <= 0:
                return False
            wav.setpos(frames - 1)
            return len(wav.readframes(1)) == channels * 2
    except (OSError, EOFError, RuntimeError, wave.Error):
        return False


def decoded_receipt_path(path: Path) -> Path:
    return path.with_suffix(".pcm.json")


def verified_decoded_identity(path: Path, rate: int, channels: int, source_key: str) -> dict[str, Any] | None:
    # A complete header and length do not establish that the samples are the
    # ones decoded for this source. Old unreceipted entries are cache misses.
    try:
        receipt = json.loads(decoded_receipt_path(path).read_text(encoding="utf8"))
        identity = file_fingerprint(path)
        if receipt != {"source_key": source_key, "rate": rate, "channels": channels, **{key: identity[key] for key in ("size", "sha256")}}:
            return None
        return identity if valid_cached_pcm_wav(path, rate, channels) else None
    except (OSError, ValueError, RuntimeError):
        return None


def read_verified_decoded_wav(path: Path, rate: int, channels: int, source_key: str, identity=None):
    expected = identity or verified_decoded_identity(path, rate, channels, source_key)
    if expected is None:
        raise RuntimeError("Decoded audio cache changed; retry decoding.")
    sr, data = read_complete_wav(path)
    verify_file_fingerprint(path, expected)
    return sr, data


def publish_decoded_wav(source: Path, destination: Path, rate: int, channels: int, source_key: str, decode) -> None:
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix=".decode-") as staging:
        pending = Path(staging) / "audio.wav"
        decode(source, pending, rate, channels)
        if not valid_cached_pcm_wav(pending, rate, channels):
            raise RuntimeError("Audio decoder did not produce a complete PCM WAV.")
        identity = file_fingerprint(pending)
        receipt = Path(staging) / "audio.pcm.json"
        receipt.write_text(json.dumps({"source_key": source_key, "rate": rate, "channels": channels, **{key: identity[key] for key in ("size", "sha256")}}, sort_keys=True), encoding="utf8")
        verify_source_cache_key(source, source_key)
        try:
            pending.replace(destination)
            receipt.replace(decoded_receipt_path(destination))
        except OSError:
            # A concurrent successful writer can win while Windows has the
            # destination open. Accept only a verified complete cache.
            if verified_decoded_identity(destination, rate, channels, source_key) is None:
                raise
        if verified_decoded_identity(destination, rate, channels, source_key) is None:
            raise RuntimeError("Decoded audio cache changed during publication; retry decoding.")

def load_audio(path: Path, target_sr: int = 22050) -> tuple[Any, int]:
    scipy_io = __import__("scipy.io.wavfile", fromlist=["read"])
    signal = __import__("scipy.signal", fromlist=["resample_poly"])
    np = __import__("numpy")

    if path.suffix.lower() == ".wav" and not has_iso_media_header(path):
        log(f"audio: loading WAV {path.name}")
        # SciPy can successfully return fewer samples than the WAV header
        # promised. That is not a valid source clock for a chart or a stem.
        try:
            sr, data = read_complete_wav(path)
        except IncompleteWav as exc:
            raise RuntimeError(str(exc)) from exc
        audio = pcm_to_float(data, np)
    else:
        ffmpeg = resolve_ffmpeg()
        if not ffmpeg:
            raise RuntimeError("Non-WAV analysis needs bundled ffmpeg or ffmpeg on PATH.")
        source_key = cache_key(path)
        decoded_path = decoded_wav_cache_path(path, target_sr, source_key=source_key)
        identity = verified_decoded_identity(decoded_path, target_sr, 1, source_key)
        if identity is None:
            log(f"decode: ffmpeg -> temp WAV ({decoded_path.name})")
            def decode(source, output, rate, channels):
                command = [
                    ffmpeg, "-y", "-v", "error", "-xerror", "-abort_on", "empty_output_stream", "-i", str(source),
                    "-ac", str(channels), "-ar", str(rate), "-sample_fmt", "s16", str(output),
                ]
                completed = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace")
                if completed.returncode != 0:
                    message = (completed.stderr or completed.stdout or "ffmpeg decode failed").strip()
                    raise RuntimeError(message)
            publish_decoded_wav(path, decoded_path, target_sr, 1, source_key, decode)
        else:
            log(f"decode: using cached WAV {decoded_path.name}")
        log("audio: loading decoded WAV")
        sr, data = read_verified_decoded_wav(decoded_path, target_sr, 1, source_key, identity)
        verify_source_cache_key(path, source_key)
        audio = pcm_to_float(data, np)
        sr = target_sr

    if audio.ndim > 1:
        audio = audio.mean(axis=1)

    audio = np.asarray(audio, dtype=np.float32)
    if len(audio) and not np.isfinite(audio).all():
        audio = np.nan_to_num(audio, nan=0.0, posinf=1.0, neginf=-1.0)
    if sr != target_sr and len(audio):
        gcd = math.gcd(int(sr), int(target_sr))
        audio = signal.resample_poly(audio, target_sr // gcd, sr // gcd).astype(np.float32)
        if not np.isfinite(audio).all():
            audio = np.nan_to_num(audio, nan=0.0, posinf=1.0, neginf=-1.0)
        sr = target_sr

    if len(audio):
        peak = float(np.max(np.abs(audio)))
        if math.isfinite(peak) and peak > 1.0:
            audio = audio / peak

    return audio, sr

def resolve_ffmpeg() -> str | None:
    configured = os.environ.get("CHORDPILOT_FFMPEG", "").strip()
    if configured and Path(configured).exists():
        return configured
    local_candidates = [
        Path(__file__).resolve().parents[1] / "node_modules" / "ffmpeg-static" / "ffmpeg.exe",
        Path(__file__).resolve().parents[1] / "node_modules" / "ffmpeg-static" / "ffmpeg",
    ]
    for candidate in local_candidates:
        if candidate.exists():
            return str(candidate)
    return shutil.which("ffmpeg")

def waveform_peaks(path: Path, bins: int | None = None) -> list[float]:
    np = __import__("numpy")
    try:
        audio, sr = load_audio(path)
    except Exception as exc:
        log(f"waveform: failed for {path.name}: {exc}")
        return []

    if len(audio) == 0:
        return []

    # 10 ms peaks expose attacks at the timeline's maximum zoom; bound session size.
    if bins is None:
        bins = min(60000, max(320, math.ceil(len(audio) / sr * 100)))

    mono = np.abs(audio)
    chunks = np.array_split(mono, min(bins, len(mono)))
    peaks = [round(float(chunk.max() if len(chunk) else 0.0), 4) for chunk in chunks]
    peak_max = max(peaks) if peaks else 0.0
    if peak_max > 0:
        peaks = [round(value / peak_max, 4) for value in peaks]
    return peaks

def pcm_to_float(data: Any, np: Any) -> Any:
    if np.issubdtype(data.dtype, np.floating):
        return data.astype(np.float32)
    if np.issubdtype(data.dtype, np.unsignedinteger):
        mid = float(1 << (data.dtype.itemsize * 8 - 1))
        return (data.astype(np.float32) - mid) / mid
    if np.issubdtype(data.dtype, np.integer):
        limit = max(abs(np.iinfo(data.dtype).min), np.iinfo(data.dtype).max)
        return data.astype(np.float32) / float(limit)
    return data.astype(np.float32)
