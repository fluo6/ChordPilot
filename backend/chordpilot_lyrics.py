from __future__ import annotations

from chordpilot_common import *
from chordpilot_cache import file_fingerprint, verify_file_fingerprint


def generate_lyrics_reference(
    source_path: Path,
    stems_result: dict[str, Any] | None,
    options: dict[str, Any],
    duration: float,
) -> dict[str, Any]:
    lyrics_path, source_label, expected = _select_lyrics_take(source_path, stems_result, options)
    try:
        identity = file_fingerprint(lyrics_path)
        if identity["size"] <= 0 or (expected is not None and (not isinstance(expected,str) or expected.lower() != identity["sha256"])):
            return lyrics_unavailable(f"{source_label} changed or is unavailable; prepare the current take again")
    except (OSError, RuntimeError, ValueError):
        return lyrics_unavailable(f"{source_label} changed or is unavailable; prepare the current take again")

    def still_verified():
        try:
            verify_file_fingerprint(lyrics_path, identity)
            return True
        except (OSError, RuntimeError, ValueError):
            return False

    model_name = str(options.get("lyrics_model", "tiny") or "tiny")
    language = str(options.get("lyrics_language") or "").strip().lower()
    language_label = language or "auto"
    log(f"lyrics: transcribing {source_label} with model {model_name}, language {language_label}")

    errors: list[str] = []
    for engine_name, transcriber in [
        ("faster-whisper", transcribe_with_faster_whisper),
        ("openai-whisper", transcribe_with_openai_whisper),
    ]:
        if not importlib.util.find_spec("faster_whisper" if engine_name == "faster-whisper" else "whisper"):
            errors.append(f"{engine_name} not installed")
            continue
        if not still_verified():
            return lyrics_unavailable(f"{source_label} changed during transcription")
        try:
            lines, detected_language = transcriber(lyrics_path, model_name, duration, language)
            if not still_verified():
                return lyrics_unavailable(f"{source_label} changed during transcription")
            log(f"lyrics: {len(lines)} reference lines")
            return {
                "ok": True,
                "engine": engine_name,
                "source": source_label,
                "source_path": str(lyrics_path),
                "source_content_sha256": identity["sha256"],
                "model": model_name,
                "language": detected_language or language,
                "language_mode": "specified" if language else "detected",
                "lines": lines,
            }
        except Exception as exc:
            if not still_verified():
                return lyrics_unavailable(f"{source_label} changed during transcription")
            errors.append(f"{engine_name}: {exc}")
            log(f"lyrics: {engine_name} unavailable - {exc}")

    return lyrics_unavailable("; ".join(errors) or "no lyric transcription backend available")


def select_lyrics_source(
    source_path: Path,
    stems_result: dict[str, Any] | None,
    options: dict[str, Any],
) -> tuple[Path, str]:
    path, label, _ = _select_lyrics_take(source_path, stems_result, options)
    return path, label


def _select_lyrics_take(source_path: Path, stems_result: dict[str, Any] | None, options: dict[str, Any]):
    requested = str(options.get("lyrics_source", "auto")).replace("-", "_")
    stems = {
        stem.get("name"): stem
        for stem in (stems_result or {}).get("stems", [])
        if stem.get("name") and stem.get("path")
    }

    if requested in {"auto", "vocals"} and stems.get("vocals"):
        return Path(stems["vocals"]["path"]), "vocals stem", stems["vocals"].get("content_sha256")

    if requested == "vocals":
        try:
            from chordpilot_stems import run_demucs

            log("lyrics: preparing vocals stem")
            generated = run_demucs(source_path, options)
            for stem in generated.get("stems", []):
                if stem.get("name") == "vocals" and stem.get("path"):
                    return Path(stem["path"]), "vocals stem", stem.get("content_sha256")
        except Exception as exc:
            log(f"lyrics: vocals stem unavailable - {exc}")

    return source_path, "full mix", None


def verified_lyrics_source(result):
    if not isinstance(result, dict) or not result.get("ok") or result.get("source_content_sha256") is None:
        return True
    expected = result["source_content_sha256"]
    if not isinstance(expected, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", expected):
        return False
    try:
        return file_fingerprint(Path(result["source_path"]))["sha256"] == expected.lower()
    except (OSError, RuntimeError, ValueError, KeyError, TypeError):
        return False


def resolve_lyrics_device() -> str:
    return resolve_torch_device(probe_mb=128)


def _is_cuda_or_fp16_error(exc: BaseException) -> bool:
    if is_cuda_oom(exc):
        return True
    msg = str(exc).lower()
    return any(tok in msg for tok in ("cuda", "cublas", "cudnn", "float16", "compute type"))


def load_lyrics_audio(audio_path: Path) -> Any:
    """Decode mono 16 kHz float32 samples with ChordPilot's audio loader to avoid PyAV/PATH ffmpeg drift."""
    try:
        from chordpilot_audio import load_audio

        audio, _sr = load_audio(audio_path, target_sr=16000)
        return audio
    except Exception as exc:
        log(f"lyrics: falling back to engine audio loader ({exc})")
        return str(audio_path)


def transcribe_with_faster_whisper(
    audio_path: Path,
    model_name: str,
    duration: float,
    language: str = "",
) -> tuple[list[dict[str, Any]], str]:
    module = __import__("faster_whisper", fromlist=["WhisperModel"])
    device = resolve_lyrics_device()
    audio = load_lyrics_audio(audio_path)
    if not isinstance(audio, str) and len(audio) == 0:
        return [], language

    def _run_on(run_device: str):
        compute_type = "float16" if run_device == "cuda" else "int8"
        try:
            model = module.WhisperModel(model_name, device=run_device, compute_type=compute_type, local_files_only=True)
            log(f"lyrics: using cached faster-whisper {model_name} model on {run_device.upper()}")
        except Exception as exc:
            if run_device == "cuda" and _is_cuda_or_fp16_error(exc):
                raise
            log(f"lyrics: cached faster-whisper {model_name} model missing; trying online download on {run_device.upper()}")
            model = module.WhisperModel(model_name, device=run_device, compute_type=compute_type)
        segs, info = model.transcribe(
            audio,
            beam_size=1,
            vad_filter=True,
            word_timestamps=True,
            language=language or None,
        )
        return list(segs), info

    try:
        segments, info = _run_on(device)
    except Exception as exc:
        if device == "cuda" and _is_cuda_or_fp16_error(exc):
            log(f"lyrics: faster-whisper CUDA failed ({exc}); retrying on CPU")
            clear_cuda_cache()
            segments, info = _run_on("cpu")
        else:
            raise
    detected_language = getattr(info, "language", None) or language or ""
    lines = []
    for segment in segments:
        text = clean_lyric_text(getattr(segment, "text", ""))
        if not text:
            continue
        raw_start = getattr(segment, "start", 0.0)
        bounds = _lyric_interval(raw_start, getattr(segment, "end", clamp_time(raw_start, duration) + 1.0), duration)
        if bounds is None:
            continue
        start, end = bounds
        entry: dict[str, Any] = {
            "start": start,
            "end": end,
            "text": text,
            "confidence": lyric_confidence(
                getattr(segment, "no_speech_prob", None),
                getattr(segment, "avg_logprob", None),
            ),
            "language": detected_language,
        }
        words = _extract_segment_words(getattr(segment, "words", None), duration)
        if words:
            entry["words"] = words
        lines.append(entry)
    return lines, detected_language


def transcribe_with_openai_whisper(
    audio_path: Path,
    model_name: str,
    duration: float,
    language: str = "",
) -> tuple[list[dict[str, Any]], str]:
    whisper = __import__("whisper")
    device = resolve_lyrics_device()
    audio = load_lyrics_audio(audio_path)
    if not isinstance(audio, str) and len(audio) == 0:
        return [], language

    def _run_openai(run_device: str):
        model = whisper.load_model(model_name, device=run_device)
        return model.transcribe(
            audio,
            fp16=(run_device == "cuda"),
            verbose=False,
            word_timestamps=True,
            language=language or None,
        )

    try:
        result = _run_openai(device)
    except Exception as exc:
        if device == "cuda" and _is_cuda_or_fp16_error(exc):
            log(f"lyrics: openai-whisper CUDA failed ({exc}); retrying on CPU")
            clear_cuda_cache()
            result = _run_openai("cpu")
        else:
            raise
    detected_language = str(result.get("language") or language or "")
    lines = []
    for segment in result.get("segments", []):
        text = clean_lyric_text(segment.get("text", ""))
        if not text:
            continue
        raw_start = segment.get("start", 0.0)
        bounds = _lyric_interval(raw_start, segment.get("end", clamp_time(raw_start, duration) + 1.0), duration)
        if bounds is None:
            continue
        start, end = bounds
        entry: dict[str, Any] = {
            "start": start,
            "end": end,
            "text": text,
            "confidence": lyric_confidence(segment.get("no_speech_prob"), segment.get("avg_logprob")),
            "language": detected_language,
        }
        words = _extract_segment_words(segment.get("words"), duration)
        if words:
            entry["words"] = words
        lines.append(entry)
    return lines, detected_language


def _extract_segment_words(raw_words: Any, duration: float) -> list[dict[str, Any]]:
    """Normalize ASR word timestamps, merging contiguous Latin subword tokens within a segment."""
    if not isinstance(raw_words, (list, tuple)):
        return []
    words: list[dict[str, Any]] = []
    for item in raw_words:
        raw_text = item.get("word") if isinstance(item, dict) else getattr(item, "word", None)
        if not isinstance(raw_text, str):
            continue
        cleaned = raw_text.strip(" ,，。！？!?")
        if not cleaned:
            continue
        raw_start = item.get("start") if isinstance(item, dict) else getattr(item, "start", None)
        raw_end = item.get("end") if isinstance(item, dict) else getattr(item, "end", None)
        bounds = _lyric_interval(raw_start, raw_end, duration)
        if bounds is None:
            continue
        start, end = bounds
        is_latin_cont = (
            bool(words)
            and not raw_text[0].isspace()
            and bool(re.fullmatch(r"[A-Za-z']+", cleaned))
            and bool(re.fullmatch(r"[A-Za-z']+", words[-1]["text"]))
        )
        if is_latin_cont:
            words[-1]["text"] += cleaned
            words[-1]["end"] = max(words[-1]["end"], end)
        else:
            words.append({"start": start, "end": end, "text": cleaned})
    return words


def _join_lyric_tokens(tokens: list[str]) -> str:
    out = ""
    for tok in tokens:
        if not tok:
            continue
        if not out:
            out = tok
        elif re.search(r"[A-Za-z0-9]$", out) or re.match(r"^[A-Za-z0-9]", tok):
            out += " " + tok
        else:
            out += tok
    return out


def _effective_word_onset(start: float, end: float, text: str) -> float:
    """Clamp Whisper's silent lead-in when a short token spans preceding silence."""
    span = end - start
    n_syl = len(text) if any(ord(ch) > 127 for ch in text) else max(1, len(text) // 3)
    max_syl_dur = 0.30 * max(1, n_syl)
    return round(max(start, end - max_syl_dur), 3) if span > max_syl_dur + 0.16 else start


def apply_lyrics_to_bars(bars: list[dict[str, Any]], lines: list[dict[str, Any]], duration: float) -> None:
    if not bars or not isinstance(lines, list):
        return

    bar_bounds = [
        (
            float(bar.get("start", 0.0) or 0.0),
            float(bars[i + 1].get("start", duration) or duration) if i + 1 < len(bars) else duration,
        )
        for i, bar in enumerate(bars)
    ]
    groups: list[list[str]] = [[] for _bar in bars]
    word_events: list[list[dict[str, Any]]] = [[] for _bar in bars]
    placed_words: list[list[Any]] = []

    for line in lines:
        if not isinstance(line, dict):
            continue
        if not isinstance(line.get("text"), str):
            continue
        text = clean_lyric_text(line["text"])
        start, end = line.get("start"), line.get("end")
        if (not text or not all(isinstance(value, (int, float)) and not isinstance(value, bool)
                                for value in (start, end))
                or not (0 <= start < duration and start <= end <= duration)):
            continue
        raw_words = line.get("words")
        valid_words = [
            w for w in raw_words
            if isinstance(w, dict)
            and isinstance(w.get("text"), str) and w["text"].strip()
            and all(isinstance(w.get(k), (int, float)) and not isinstance(w.get(k), bool) for k in ("start", "end"))
            and 0 <= w["start"] < duration and w["start"] <= w["end"] <= duration
        ] if isinstance(raw_words, list) else []

        if valid_words:
            for w_idx, word in enumerate(valid_words):
                w_text = word["text"].strip()
                onset = _effective_word_onset(float(word["start"]), float(word["end"]), w_text)
                w_end = max(onset, float(word["end"]))
                idx = bar_index_at_time(bars, onset, duration)
                if idx is None:
                    continue
                bs, be = bar_bounds[idx]
                beat = max(0.0, (onset - bs) / max(0.05, be - bs) * 4.0)
                placed_words.append([idx, beat, onset, w_end, w_text, w_idx == 0])
            continue

        midpoint = start + (end - start) / 2.0
        if midpoint >= duration:
            continue
        index = bar_index_at_time(bars, midpoint, duration)
        if index is not None:
            groups[index].append(text)

    # Pull a single phrase-opening pickup syllable at the tail of bar k into Beat 1 of bar k+1
    # when the very next token of the phrase lands early in bar k+1.
    for pos in range(len(placed_words) - 1):
        bi, beat, onset, w_end, w_text, is_seg_first = placed_words[pos]
        nbi, nbeat, _nonset, _nend, _ntext, _ = placed_words[pos + 1]
        is_phrase_start = is_seg_first or (pos > 0 and (onset - placed_words[pos - 1][3]) >= 0.35)
        if is_phrase_start and nbi == bi + 1 and beat >= 3.10 and nbeat < 2.1 and len(w_text) <= 2:
            placed_words[pos][0] = nbi
            placed_words[pos][1] = 0.0
            placed_words[pos][2] = round(bar_bounds[nbi][0], 3)
            placed_words[pos][3] = max(placed_words[pos][2], w_end)

    for bi, _beat, onset, w_end, w_text, _ in placed_words:
        word_events[bi].append({"start": round(onset, 3), "end": round(w_end, 3), "text": w_text})

    for index, bar in enumerate(bars):
        if word_events[index]:
            bar["lyric_events"] = word_events[index]
            word_text = _join_lyric_tokens([ev["text"] for ev in word_events[index]])
            bar["lyrics"] = " / ".join([word_text, *groups[index]]) if groups[index] else word_text
            bar["lyrics_source"] = "auto"
        elif groups[index]:
            bar["lyrics"] = " / ".join(groups[index])
            bar["lyrics_source"] = "auto"
        elif "lyrics" not in bar:
            bar["lyrics"] = ""


def bar_index_at_time(bars: list[dict[str, Any]], seconds: float, duration: float) -> int | None:
    for index, bar in enumerate(bars):
        start = float(bar.get("start", 0.0) or 0.0)
        end = float(bars[index + 1].get("start", duration) or duration) if index + 1 < len(bars) else duration
        if seconds >= start and seconds < max(start, end):
            return index
    # The exact recording endpoint belongs to the last measure; a line
    # outside the analyzed chart must not be forced into an unrelated bar.
    return len(bars) - 1 if bars and seconds == duration and seconds >= float(bars[-1].get("start", 0.0) or 0.0) else None


def lyrics_unavailable(error: str) -> dict[str, Any]:
    log(f"lyrics: unavailable - {error}")
    return {
        "ok": False,
        "engine": "lyrics unavailable",
        "error": error,
        "lines": [],
    }


def clean_lyric_text(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def clamp_time(value: Any, duration: float) -> float:
    try:
        numeric = float(value)
    except Exception:
        numeric = 0.0
    if not math.isfinite(numeric):
        numeric = 0.0
    return round(max(0.0, min(max(0.0, duration), numeric)), 3)


def _lyric_interval(raw_start, raw_end, duration):
    # Keep the normal minimum 50 ms hint where possible, not by extending
    # beyond the actual recording. Ignore starts at/after its physical end;
    # ms rounding alone could otherwise create a fictitious last fragment.
    limit = max(0., duration)
    try:
        numeric_start = float(raw_start)
        if math.isnan(numeric_start) or numeric_start >= limit:
            return None
    except OverflowError:
        if isinstance(raw_start, int) and raw_start > 0:
            return None
    except (TypeError, ValueError):
        pass  # Retain existing clamp_time fallback for malformed start values.
    start = min(limit, clamp_time(raw_start, limit))
    end = min(limit, max(round(start + .05, 3), clamp_time(raw_end, limit)))
    return (start, end) if end > start else None


def lyric_confidence(no_speech_prob: Any, avg_logprob: Any) -> float:
    try:
        speech_score = 1.0 - float(no_speech_prob)
    except Exception:
        speech_score = 0.55
    try:
        log_score = (float(avg_logprob) + 1.2) / 1.2
    except Exception:
        log_score = 0.55
    score = (max(0.0, min(1.0, speech_score)) * 0.7) + (max(0.0, min(1.0, log_score)) * 0.3)
    return round(max(0.0, min(0.98, score)), 3)
