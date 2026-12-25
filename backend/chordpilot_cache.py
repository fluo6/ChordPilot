from __future__ import annotations

from chordpilot_common import *

def cache_root() -> Path:
    configured = os.environ.get("CHORDPILOT_CACHE_DIR", "").strip()
    root = Path(configured).expanduser() if configured else Path(tempfile.gettempdir()) / "ChordPilot"
    root.mkdir(parents=True, exist_ok=True)
    for child in ("decoded", "analysis", "stems"):
        (root / child).mkdir(parents=True, exist_ok=True)
    try:
        (root / "history").mkdir(parents=True, exist_ok=True)
    except OSError:
        # Optional diagnostic history cannot prevent source cache operation.
        # append_history reports the unavailable path when a write is attempted.
        pass
    return root

def file_fingerprint(path: Path) -> dict[str, Any]:
    # A recording can be replaced in-place while preserving size and mtime
    # (notably on Windows). Metadata alone must never select cached audio,
    # analysis, or stems from different bytes.
    def identity(stat):
        return (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns)

    def revision(stat):
        return (*identity(stat), stat.st_ctime_ns)
    before = path.stat()
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        opened = os.fstat(handle.fileno())
        # On Windows, stat and fstat can give st_ctime different meanings.
        # Compare change times within each API across the entire read.
        if identity(opened) != identity(before) or (os.name != "nt" and opened.st_ctime_ns != before.st_ctime_ns):
            raise RuntimeError("Source changed while reading its cache identity.")
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
        if revision(os.fstat(handle.fileno())) != revision(opened):
            raise RuntimeError("Source changed while reading its cache identity.")
    stat = path.stat()
    if revision(stat) != revision(before):
        raise RuntimeError("Source changed while reading its cache identity.")
    return {
        "path": str(path.resolve()),
        "size": stat.st_size,
        "mtime_ns": stat.st_mtime_ns,
        "ctime_ns": stat.st_ctime_ns,
        "sha256": digest.hexdigest(),
        "version": BACKEND_CACHE_VERSION,
    }

def cache_key(path: Path) -> str:
    payload = json.dumps(file_fingerprint(path), sort_keys=True).encode("utf8")
    return hashlib.sha256(payload).hexdigest()

def decoded_wav_cache_path(path: Path, target_sr: int, *, source_key: str | None = None) -> Path:
    return cache_root() / "decoded" / f"{source_key or cache_key(path)}-{target_sr}-verified-v1.wav"

def analysis_cache_path(path: Path, mode: str = "fast", *, source_key: str | None = None) -> Path:
    revision = hashlib.sha256(mode.encode('utf8')).hexdigest()[:20]
    return cache_root() / "analysis" / f"{source_key or cache_key(path)}-{revision}.json"

def _analysis_receipt(payload: dict[str, Any], source_key: str, mode: str) -> dict[str, Any]:
    # Use one atomic JSON file. The compact encoding preserves dict insertion
    # order across a JSON round-trip and avoids a second large formatted copy.
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf8")
    return {"version": 1, "source_key": source_key, "mode": mode,
            "payload_sha256": hashlib.sha256(encoded).hexdigest()}


def transcription_cache_payload(payload, kind, fingerprint):
    """Bind current model output bytes to the specific input fingerprint."""
    encoded = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode("utf8")
    receipt = {"version": 1, "kind": kind, "fingerprint": fingerprint,
               "payload_sha256": hashlib.sha256(encoded).hexdigest()}
    return {**payload, "_cache_receipt": receipt}


def verified_transcription_cache_payload(payload, kind, fingerprint):
    if not isinstance(payload, dict):
        return None
    if "_cache_receipt" not in payload:
        # Legacy caches still pass the caller's input and schema validation.
        return payload
    body = {key: value for key, value in payload.items() if key != "_cache_receipt"}
    try:
        return body if payload["_cache_receipt"] == transcription_cache_payload(body, kind, fingerprint)["_cache_receipt"] else None
    except (TypeError, ValueError, OverflowError):
        return None


def read_analysis_cache(path: Path, mode: str = "fast", *, source_key: str | None = None) -> dict[str, Any] | None:
    source_key = source_key or cache_key(path)
    cache_path = analysis_cache_path(path, mode, source_key=source_key)
    if not cache_path.exists():
        log("cache: analysis miss")
        return None
    try:
        payload = json.loads(cache_path.read_text(encoding="utf8"))
        if "_cache_receipt" in payload:
            if payload.pop("_cache_receipt") != _analysis_receipt(payload, source_key, mode):
                log("cache: analysis receipt mismatch; recomputing")
                return None
        # Keep unreceipted legacy entries compatible; known chart and stem
        # source metadata are checked by callers before return.
        payload["analysis_engine"]["cache"] = "analysis cache hit"
        log(f"cache: analysis hit {cache_path.name}")
        return payload
    except Exception:
        log("cache: analysis read failed; recomputing")
        return None

def verify_file_fingerprint(path: Path, expected: dict[str, Any]) -> None:
    try:
        unchanged = file_fingerprint(path) == expected
    except OSError:
        unchanged = False
    if not unchanged:
        raise RuntimeError("Source changed during analysis; reopen the recording and retry.")


def verify_source_cache_key(path: Path, expected: str | None) -> None:
    if expected is None:
        return
    try:
        unchanged = cache_key(path) == expected
    except OSError:
        unchanged = False
    if not unchanged:
        raise RuntimeError("Source changed during analysis; reopen the recording and retry.")


def write_analysis_cache(path: Path, payload: dict[str, Any], mode: str = "fast", *, source_key: str | None = None, verify_inputs=None) -> None:
    # Freeze the destination before serialization, never publish under a key
    # derived from a different revision. A failed replace leaves the old cache.
    source_key = source_key or cache_key(path)
    cache_path = analysis_cache_path(path, mode, source_key=source_key)
    stored = {**payload, "_cache_receipt": _analysis_receipt(payload, source_key, mode)}
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf8", dir=cache_path.parent, suffix=".tmp", delete=False) as output:
        temporary = Path(output.name)
        try:
            json.dump(stored, output, indent=2)
        except Exception:
            output.close()
            temporary.unlink(missing_ok=True)
            raise
    try:
        # The chart can be tens of MB; source/components may change while
        # its JSON is serialized. Check at the actual publication boundary.
        if verify_inputs is not None:
            verify_inputs()
        verify_source_cache_key(path, source_key)
        temporary.replace(cache_path)
    finally:
        temporary.unlink(missing_ok=True)
    log(f"cache: wrote analysis {cache_path.name}")

def append_history(payload: dict[str, Any]) -> None:
    row = {
        "title": payload.get("title"),
        "source_path": payload.get("source_path"),
        "duration": payload.get("duration"),
        "tempo": payload.get("tempo"),
        "key": payload.get("key"),
        "bars": len(payload.get("bars", [])),
        "engine": payload.get("analysis_engine", {}),
    }
    try:
        history_path = cache_root() / "history" / "analysis-history.jsonl"
        with history_path.open("a", encoding="utf8") as handle:
            handle.write(json.dumps(row) + "\n")
    except OSError as exc:
        # This is a diagnostic summary, not the user's session history.
        # An occupied/locked log must not suppress a valid analysis response.
        log(f"history: unable to append diagnostic record: {exc}")
        return
    log("history: appended analysis record")

def stems_cache_dir(path: Path, *, source_key: str | None = None) -> Path:
    target = cache_root() / "stems" / (source_key or cache_key(path))
    target.mkdir(parents=True, exist_ok=True)
    return target
