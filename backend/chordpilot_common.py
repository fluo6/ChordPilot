#!/usr/bin/env python3
"""ChordPilot analysis and export backend.

The MVP prefers real analysis libraries when available, but always returns a
draft chart so the Electron cleanup workflow remains usable.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import importlib.util
import json
import math
import os
import re
import shlex
import site
import shutil
import subprocess
import sys
import tempfile
import wave
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any, Iterable
from xml.etree import ElementTree as ET

for _stream, _errors in ((sys.stdin, None), (sys.stdout, "replace"), (sys.stderr, "replace")):
    if hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8", **({"errors": _errors} if _errors else {}))
        except Exception:
            pass


VENDOR_DIR = Path(__file__).resolve().parent / "vendor"
if VENDOR_DIR.exists() and str(VENDOR_DIR) not in sys.path:
    sys.path.insert(0, str(VENDOR_DIR))
try:
    USER_SITE_DIR = site.getusersitepackages()
    if USER_SITE_DIR and USER_SITE_DIR not in sys.path:
        sys.path.append(USER_SITE_DIR)
except Exception:
    pass
try:
    __import__("certifi_win32.wrapt_certifi")
    certifi = __import__("certifi")
    os.environ.setdefault("SSL_CERT_FILE", certifi.where())
    os.environ.setdefault("REQUESTS_CA_BUNDLE", certifi.where())
except Exception:
    pass

CHORD_CYCLE = ["C", "G", "Am", "F", "Dm", "Em", "F", "G"]
PITCH_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
MAJOR_TEMPLATE = [1.0, 0.05, 0.2, 0.05, 0.75, 0.25, 0.05, 0.8, 0.05, 0.25, 0.05, 0.25]
MINOR_TEMPLATE = [1.0, 0.05, 0.2, 0.7, 0.05, 0.25, 0.05, 0.8, 0.25, 0.05, 0.25, 0.05]
ENHARMONIC_TO_PITCH = {
    "DB": "C#",
    "D#": "Eb",
    "GB": "F#",
    "G#": "Ab",
    "A#": "Bb",
}
CHORD_QUALITIES = {
    "": {"intervals": [0, 4, 7], "third": 4, "fifth": 7, "complexity": 0.05},
    "m": {"intervals": [0, 3, 7], "third": 3, "fifth": 7, "complexity": 0.05},
    "7": {"intervals": [0, 4, 7, 10], "third": 4, "fifth": 7, "complexity": 0.16},
    "maj7": {"intervals": [0, 4, 7, 11], "third": 4, "fifth": 7, "complexity": 0.18},
    "m7": {"intervals": [0, 3, 7, 10], "third": 3, "fifth": 7, "complexity": 0.16},
    "dim": {"intervals": [0, 3, 6], "third": 3, "fifth": 6, "complexity": 0.28},
    "aug": {"intervals": [0, 4, 8], "third": 4, "fifth": 8, "complexity": 0.3},
    "sus2": {"intervals": [0, 2, 7], "third": None, "fifth": 7, "complexity": 0.24},
    "sus4": {"intervals": [0, 5, 7], "third": None, "fifth": 7, "complexity": 0.24},
    "6": {"intervals": [0, 4, 7, 9], "third": 4, "fifth": 7, "complexity": 0.22},
    "m6": {"intervals": [0, 3, 7, 9], "third": 3, "fifth": 7, "complexity": 0.22},
    "m7b5": {"intervals": [0, 3, 6, 10], "third": 3, "fifth": 6, "complexity": 0.34},
}
# PyChord owns the formulas; limit audio candidates to common extensions.
from pychord.quality import QualityManager

for quality_name in list(CHORD_QUALITIES) + ["add9", "madd9", "9", "m9", "maj9", "11", "m11", "13", "maj13", "7#9", "7sus4", "9sus4",
        "6/9", "m6/9", "dim7", "mmaj7", "7b5", "7#5", "7b9", "7#11", "7b13", "maj7#11",
        "9#11", "13#11", "13b9", "7b9#11", "7#9#11"]:
    library_name = {"6/9": "69", "m6/9": "m69"}.get(quality_name, quality_name)
    intervals = list(QualityManager().get_quality(library_name).components)
    if quality_name not in CHORD_QUALITIES:
        CHORD_QUALITIES[quality_name] = {
            "third": 3 if 3 in intervals else 4 if 4 in intervals else None,
            "fifth": next((n for n in (7, 6, 8) if n in intervals), None),
            "complexity": 0.18 + 0.08 * (len(intervals) - 3),
        }
    CHORD_QUALITIES[quality_name]["intervals"] = intervals
    CHORD_QUALITIES[quality_name]["suspension"] = 5 if "sus4" in quality_name else 2 if quality_name == "sus2" else None
    CHORD_QUALITIES[quality_name]["optional_fifth"] = "sus4" in quality_name and 10 in intervals

# PyChord has the requested dominant formulas, but not minor-major ninth.
CHORD_QUALITIES["mmaj9"] = {"intervals": [0, 3, 7, 11, 14], "third": 3,
    "fifth": 7, "complexity": 0.34, "suspension": None, "optional_fifth": False}

MAJOR_SCALE_INTERVALS = {0, 2, 4, 5, 7, 9, 11}
MINOR_SCALE_INTERVALS = {0, 2, 3, 5, 7, 8, 10}
BACKEND_CACHE_VERSION = "2026-10-13-beat-spectrum-v1"
CHORD_TIMING_ALGORITHM_VERSION = "sub-bar-v25"
STEM_NAMES = ["vocals", "drums", "bass", "other"]
DEFAULT_ANALYSIS_OPTIONS = {
    "known_key": "",
    "min_bpm": 60,
    "max_bpm": 190,
    "rhythm_engine": "onset",
    "beat_offset": 0.0,
    "bar_phase": 0,
    "onset_frame": 2048,
    "onset_hop": 512,
    "chroma_low_hz": 65.0,
    "chroma_high_hz": 1800.0,
    "chord_alternatives": 6,
    "chord_timing": "auto",
    "chord_grid": "beat",
    "chord_stability": "detailed",
    "tail_reduction": 0.0,
    "tail_half_life": 0.5,
    "overtone_weighting": 0.5,
    "simplify_chords": True,
    "chord_source": "auto",
    "demucs_model": "htdemucs_6s",
    "vocal_separator": "auto",
    "dereverb": False,
    "require_stems": False,
    "use_cache": True,
    "structure_enabled": False,
    "lyrics_enabled": False,
    "lyrics_source": "auto",
    "lyrics_model": "tiny",
    "lyrics_language": "",
}


@dataclass
class Bar:
    number: int
    section: str
    chord: str
    start: float
    repeat_start: bool = False
    repeat_end: int = 0
    notes: str = ""
    lyrics: str = ""
    confidence: float | None = None

def export_receipt(raw: bytes) -> tuple[int, str]:
    return len(raw), hashlib.sha256(raw).hexdigest()


def verify_export_receipts(receipts) -> None:
    if not receipts:
        return
    from chordpilot_cache import file_fingerprint
    def revision(source):
        stat = Path(source).stat()
        return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns
    changed = "A saved review input changed during export. Reopen the original review and retry."
    try:
        before = {source: revision(source) for source in receipts}
        for source, expected in receipts.items():
            current = file_fingerprint(Path(source))
            if (current["size"], current["sha256"]) != expected:
                raise ValueError(changed)
        if any(revision(source) != observed for source, observed in before.items()):
            raise ValueError(changed)
        if os.name == "nt":
            # Windows stat().st_ctime_ns is creation time, not POSIX inode change time,
            # so a same-size mtime-restored in-place rewrite leaves revision() unchanged.
            for source, expected in list(receipts.items())[:-1]:
                current = file_fingerprint(Path(source))
                if (current["size"], current["sha256"]) != expected:
                    raise ValueError(changed)
    except (OSError, RuntimeError) as error:
        raise ValueError(changed) from error


def publish_new_export(destination: Path, payload: bytes, before_publish=None) -> None:
    """Publish a complete sibling file without replacing any existing target."""
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix=".chordpilot-export-") as directory:
        staged = Path(directory) / "payload"
        staged.write_bytes(payload)
        if before_publish is not None:
            before_publish()
        # Windows rename is exclusive; POSIX rename replaces an existing name.
        # A same-volume hard link publishes exclusively on POSIX. If the
        # destination filesystem does not support this, fail without publishing
        # a partial file instead of falling back to an unsafe overwrite.
        if os.name == "nt":
            staged.rename(destination)
        else:
            os.link(staged, destination)


def respond(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, indent=2))

def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)

def try_import(name: str) -> Any | None:
    try:
        return __import__(name)
    except Exception:
        return None

def clamp_number(value: Any, fallback: float, minimum: float, maximum: float) -> float:
    if isinstance(value, bool):
        return fallback
    try:
        numeric = float(value)
    except Exception:
        return fallback
    return max(minimum, min(maximum, numeric)) if math.isfinite(numeric) else fallback

def normalize_known_key(value: Any) -> str:
    clean = str(value or "").strip()
    if not clean or clean.lower() in {"auto", "detect", "unknown"}:
        return ""
    if clean.lower().endswith("minor"):
        clean = clean[:-5].strip() + "m"
    elif clean.lower().endswith("major"):
        clean = clean[:-5].strip()
    parsed = re.match(r"^([A-Ga-g])([#b]?)(m?)$", clean)
    if not parsed:
        return ""
    root = f"{parsed.group(1).upper()}{parsed.group(2)}"
    root = ENHARMONIC_TO_PITCH.get(root.upper(), root)
    if root not in PITCH_NAMES:
        return ""
    return f"{root}{parsed.group(3)}"

def normalize_analysis_options(raw: dict[str, Any] | None = None) -> dict[str, Any]:
    raw = raw if isinstance(raw, dict) else {}
    options = dict(DEFAULT_ANALYSIS_OPTIONS)
    options["known_key"] = normalize_known_key(raw.get("known_key", options["known_key"]))
    options["min_bpm"] = int(clamp_number(raw.get("min_bpm"), options["min_bpm"], 30, 240))
    options["max_bpm"] = int(clamp_number(raw.get("max_bpm"), options["max_bpm"], 60, 300))
    if options["max_bpm"] <= options["min_bpm"]:
        options["max_bpm"] = min(300, options["min_bpm"] + 40)
    options["beat_offset"] = round(clamp_number(raw.get("beat_offset"), options["beat_offset"], -2.0, 2.0), 3)
    analysis_start = round(clamp_number(raw.get("analysis_start"), 0, 0, 3600), 3)
    if analysis_start:
        # Leave old zero-start cache keys untouched.
        options["analysis_start"] = analysis_start
    options['bar_phase'] = int(clamp_number(raw.get('bar_phase'), 0, 0, 3))
    rhythm_engine = raw.get('rhythm_engine')
    options['rhythm_engine'] = rhythm_engine if isinstance(rhythm_engine, str) and rhythm_engine in {'beat_this', 'beat_this_steady'} else 'onset'
    options["onset_frame"] = int(clamp_number(raw.get("onset_frame"), options["onset_frame"], 512, 8192))
    options["onset_hop"] = int(clamp_number(raw.get("onset_hop"), options["onset_hop"], 128, 4096))
    options["chroma_low_hz"] = round(clamp_number(raw.get("chroma_low_hz"), options["chroma_low_hz"], 20, 500), 2)
    options["chroma_high_hz"] = round(clamp_number(raw.get("chroma_high_hz"), options["chroma_high_hz"], 500, 5000), 2)
    if options["chroma_high_hz"] <= options["chroma_low_hz"]:
        options["chroma_high_hz"] = options["chroma_low_hz"] + 500
    options["chord_alternatives"] = int(clamp_number(raw.get("chord_alternatives"), options["chord_alternatives"], 1, 12))
    options["chord_timing"] = str(raw.get("chord_timing") or options["chord_timing"]).strip().lower().replace("-", "_")
    if options["chord_timing"] not in {"auto", "fixed", "legacy"}:
        options["chord_timing"] = "auto"
    options["chord_grid"] = str(raw.get("chord_grid") or options["chord_grid"]).strip().lower().replace("-", "_")
    if options["chord_grid"] not in {"half_bar", "beat", "half_beat"}:
        options["chord_grid"] = "beat"
    options["chord_timing_algorithm"] = CHORD_TIMING_ALGORITHM_VERSION
    options['chord_stability'] = str(raw.get('chord_stability') or 'detailed').lower()
    if options['chord_stability'] not in {'detailed', 'balanced', 'sustained'}:
        options['chord_stability'] = 'detailed'
    for name, default, minimum, maximum in [('tail_reduction', 0., 0., 1.), ('tail_half_life', .5, .1, 3.), ('overtone_weighting', .5, 0., 1.)]:
        options[name] = round(clamp_number(raw.get(name, default), default, minimum, maximum), 3)
    options["simplify_chords"] = bool(raw.get("simplify_chords", options["simplify_chords"]))
    chord_source = str(raw.get("chord_source") or options["chord_source"]).strip().lower().replace("-", "_")
    if chord_source not in {"auto", "other", "accompaniment", "bass", "vocals", "drums", "full_mix"}:
        chord_source = "auto"
    options["chord_source"] = chord_source
    demucs_model = str(raw.get("demucs_model") or options["demucs_model"]).strip() or "htdemucs_6s"
    if demucs_model in {".", ".."} or not re.fullmatch(r"[A-Za-z0-9._-]+", demucs_model):
        demucs_model = "htdemucs_6s"
    options["demucs_model"] = demucs_model
    vocal_sep = str(raw.get("vocal_separator") or options["vocal_separator"]).strip().lower()
    options["vocal_separator"] = vocal_sep if vocal_sep in {"auto", "roformer", "demucs"} else "auto"
    options["dereverb"] = bool(raw.get("dereverb", options["dereverb"]))
    options["require_stems"] = bool(raw.get("require_stems", options["require_stems"]))
    options["use_cache"] = bool(raw.get("use_cache", options["use_cache"]))
    options['structure_enabled'] = raw.get('structure_enabled') is True
    options["lyrics_enabled"] = bool(raw.get("lyrics_enabled", options["lyrics_enabled"]))
    lyrics_source = str(raw.get("lyrics_source") or options["lyrics_source"]).strip().lower().replace("-", "_")
    if lyrics_source not in {"auto", "full_mix", "vocals"}:
        lyrics_source = "auto"
    options["lyrics_source"] = lyrics_source
    lyrics_model = str(raw.get("lyrics_model") or options["lyrics_model"]).strip().lower()
    if lyrics_model not in {"tiny", "base", "small"}:
        lyrics_model = "tiny"
    options["lyrics_model"] = lyrics_model
    lyrics_language = str(raw.get("lyrics_language") or options["lyrics_language"]).strip().lower()
    if lyrics_language in {"auto", "detect", "unknown"}:
        lyrics_language = ""
    if not re.match(r"^[a-z]{2,3}(-[a-z0-9]+)?$", lyrics_language):
        lyrics_language = ""
    options["lyrics_language"] = lyrics_language
    from chordpilot_engines import normalize_engine_options
    options.update(normalize_engine_options(raw))
    return options

def options_cache_suffix(options: dict[str, Any]) -> str:
    payload = json.dumps(options, sort_keys=True).encode("utf8")
    return hashlib.sha256(payload).hexdigest()[:10]


def is_cuda_oom(exc: BaseException) -> bool:
    """Return True when an exception indicates a CUDA memory allocation failure."""
    torch = sys.modules.get("torch")
    if torch is not None:
        cuda_oom = getattr(getattr(torch, "cuda", None), "OutOfMemoryError", None)
        if isinstance(cuda_oom, type) and isinstance(exc, cuda_oom):
            return True
    if not isinstance(exc, (RuntimeError, MemoryError)):
        return False
    msg = str(exc).lower()
    return any(
        token in msg
        for token in (
            "out of memory",
            "cublas_status_alloc_failed",
            "cuda error: out of memory",
            "cudnn_status_alloc_failed",
        )
    )


def clear_cuda_cache() -> None:
    """Best-effort release of unused Python objects and PyTorch CUDA allocator blocks."""
    try:
        import gc
        gc.collect()
        torch = sys.modules.get("torch")
        if torch is not None and torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def resolve_torch_device(probe_mb: int = 64) -> str:
    """Pick 'cuda' only when an actual allocation probe succeeds, otherwise 'cpu'."""
    configured = os.environ.get("CHORDPILOT_TORCH_DEVICE", "").strip().lower()
    if configured in {"cuda", "cpu"}:
        return configured
    try:
        torch = __import__("torch")
    except Exception:
        return "cpu"
    if not torch.cuda.is_available():
        return "cpu"
    if probe_mb > 0 and callable(getattr(torch, "empty", None)):
        try:
            elements = max(1, int(probe_mb) * 1024 * 1024 // 4)
            buf = torch.empty((elements,), dtype=torch.float32, device="cuda")
            del buf
        except Exception as exc:
            if is_cuda_oom(exc) or isinstance(exc, (RuntimeError, MemoryError)):
                clear_cuda_cache()
                log(f"torch: CUDA {probe_mb}MB probe failed ({exc}); falling back to CPU")
                return "cpu"
            raise
    return "cuda"


def unavailable_saved_review_component(chart, name):
    """Reject explicit invalid or unavailable receipts; historical legacy
    records may lack a receipt and still export exact saved evidence."""
    bundle = chart.get("stems")
    if not isinstance(bundle, dict):
        return False
    for key in ("stems", "extra_stems"):
        rows = bundle.get(key)
        if not isinstance(rows, list):
            continue
        for row in rows:
            if not isinstance(row, dict) or row.get("name") != name:
                continue
            value = row.get("content_sha256")
            if value is not None and (
                not isinstance(value, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", value)
                or row.get("exists") is False
            ):
                return True
    return False
