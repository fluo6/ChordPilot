"""Attach a validated offline vocal pair to a new desktop session copy."""
import json
from pathlib import Path
import shutil
import re

import numpy as np

from chordpilot_vocal_pair_io import LIMIT, RATE, read_prepared_source, read_complete_wav, sha

ROLES = ("vocals_lead", "vocals_backing")


class VocalGenerationCancelled(Exception):
    """The local generation job stopped before publishing a session."""


def require_new_folder(output):
    if output.exists() or output.is_symlink():
        raise ValueError("Output already exists; choose a new directory.")
    if not output.parent.is_dir():
        raise ValueError("Choose an existing parent folder for the new session copy.")


def vocal_context(session_path):
    if not session_path.name.lower().endswith(".json"):
        raise ValueError("Choose a saved session JSON file.")
    session_bytes = session_path.read_bytes()
    session = json.loads(session_bytes)
    if not isinstance(session, dict) or not isinstance(session.get("chart"), dict):
        raise ValueError("Choose a saved session JSON file.")
    chart = session["chart"]
    bundle = chart.get("stems")
    if not isinstance(bundle, dict) or not isinstance(bundle.get("stems"), list):
        raise ValueError("This session needs exactly one registered combined vocals stem.")
    combined = [stem for stem in bundle["stems"] if isinstance(stem, dict) and stem.get("name") == "vocals"]
    if not bundle.get("ok") or len(combined) != 1 or not isinstance(combined[0].get("path"), str):
        raise ValueError("This session needs exactly one registered combined vocals stem.")
    src = Path(combined[0]["path"])
    if not src.is_absolute():
        raise ValueError("Open and resave the original session with an absolute vocals path first.")
    digest = combined[0].get("content_sha256")
    if digest is not None:
        if not isinstance(digest, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", digest) or sha(src) != digest.lower():
            raise ValueError("The registered combined vocals changed; reopen or prepare the original take.")
    raw_extras = bundle.get("extra_stems")
    extras = raw_extras if isinstance(raw_extras, list) else []
    manifest_obj = bundle.get("manifest")
    raw_lanes = manifest_obj.get("lanes") if isinstance(manifest_obj, dict) else []
    lanes = raw_lanes if isinstance(raw_lanes, list) else []
    if (any(isinstance(stem, dict) and stem.get("name") in ROLES for stem in [*bundle["stems"], *extras])
            or any(isinstance(lane, dict) and lane.get("id") in ROLES for lane in lanes)):
        raise ValueError("This session already contains an isolated vocal role; left unchanged.")
    return session_bytes, session, bundle, src, extras


def import_pair(session_path, pair_root, output, *, expected_session=None, cancel_check=None):
    if cancel_check is not None:
        cancel_check()
    require_new_folder(output)
    session_bytes, session, bundle, src, extras = vocal_context(session_path)
    if expected_session is not None and session_bytes != expected_session:
        raise ValueError("Original session changed during generation; no copy created.")
    pair = pair_root / "stems"
    if not all((pair / name).is_file() for name in ("manifest.json", *(role + ".wav" for role in ROLES))):
        raise ValueError("Select the root of a complete prepared pair.")
    manifest_path = pair / "manifest.json"
    if manifest_path.stat().st_size > 16_384:
        raise ValueError("Unexpected prepared-pair manifest size.")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if (not isinstance(manifest, dict) or type(manifest.get("schema")) is not int or manifest["schema"] != 1
            or manifest.get("estimate") is not True or manifest.get("source_role") != "vocals"
            or not isinstance(manifest.get("stems"), dict) or set(manifest["stems"]) != set(ROLES)
            or not isinstance(manifest.get("source"), dict)):
        raise ValueError("Expected a version 1 prepared vocal pair.")
    spec = manifest["source"]
    source, source_sha = read_prepared_source(src)
    if spec["sha256"] != source_sha:
        raise ValueError("This pair was not prepared from the session's registered combined vocals.")
    channels = 1 if source.ndim == 1 else source.shape[1]
    if (spec["sample_rate"], spec["frames"], spec["channels"]) != (RATE, len(source), channels):
        raise ValueError("The prepared pair does not match the registered vocal sample clock.")
    # Only one new output directory is owned by this invocation. Old sessions and audio are read-only.
    output.mkdir(mode=0o700)
    try:
        stage = output / ".partial"
        stage.mkdir(mode=0o700)
        rows, buffers = [], []
        for role in ROLES:
            if cancel_check is not None:
                cancel_check()
            info = manifest["stems"][role]
            name = role + ".wav"
            if info["file"] != name:
                raise ValueError("Unexpected role filename in prepared pair.")
            original = pair / name
            if original.is_symlink() or original.stat().st_size > LIMIT:
                raise ValueError("Expected a regular bounded WAV in the prepared pair.")
            staged = stage / name
            shutil.copyfile(original, staged)
            if sha(staged) != info["sha256"]:
                raise ValueError(f"Prepared {role} checksum did not match.")
            rate, audio = read_complete_wav(staged)
            if rate != RATE or audio.shape != source.shape or audio.dtype != np.float32:
                raise ValueError(f"Prepared {role} does not match the source clock or float WAV format.")
            buffers.append(audio)
            rows.append({"name": role, "role": "lead_vocal" if role == ROLES[0] else "backing_vocal", "model": "Karaoke 2 estimate",
                         "path": str(output / "stems" / name), "content_sha256": info["sha256"]})
        for start in range(0, len(source), RATE * 2):
            part = slice(start, start + RATE * 2)
            error = buffers[0][part] + buffers[1][part] - source[part]
            if not np.isfinite(error).all() or np.max(np.abs(error)) > 1e-6:
                raise ValueError("Prepared stems do not reconstruct the registered combined vocals.")
        buffers.clear()
        del audio
        if sha(src) != source_sha or session_path.read_bytes() != session_bytes:
            raise ValueError("Original vocals or session changed during import; retry from a stable copy.")
        # Unknown extra roles are solo-only in the shared manifest. No base tracks or old lane states change.
        bundle["extra_stems"] = [*extras, *rows]
        (stage / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        stage.rename(output / "stems")
        # Publish the session only after both audio files are in place.
        saved = output / session_path.name
        partial = output / ".session-incomplete"
        partial.write_text(json.dumps(session, ensure_ascii=False) + "\n", encoding="utf-8")
        # The last cancellation point precedes publication. A request after
        # this point cannot be promised to undo a successfully committed copy.
        if cancel_check is not None:
            cancel_check()
        # Session serialization may be large; protect the final publication
        # boundary, not just the earlier prepared audio validation.
        if sha(src) != source_sha or session_path.read_bytes() != session_bytes:
            raise ValueError("Original vocals or session changed during import; retry from a stable copy.")
        if any(sha(Path(row["path"])) != row["content_sha256"] for row in rows):
            raise ValueError("Prepared vocal component changed before publication; retry.")
        partial.rename(saved)
    except BaseException:
        shutil.rmtree(output)
        raise
    return saved


def generate_pair_for_session(session_path, model, output, *, cancel_file=None):
    """Explicit, offline; leave the selected session and its base vocals unchanged."""
    from tempfile import TemporaryDirectory
    from chordpilot_generate_vocal_pair import prepare_pair

    def cancel_check():
        if cancel_file is not None and cancel_file.exists():
            raise VocalGenerationCancelled("Vocal pair generation cancelled.")

    cancel_check()
    require_new_folder(output)
    original, _, _, combined, _ = vocal_context(session_path)
    with TemporaryDirectory(prefix="chordpilot-vocals-") as temp:
        prepared = Path(temp) / "prepared"
        prepare_pair(combined, model, prepared, cancel_check=cancel_check)
        return import_pair(session_path, prepared, output, expected_session=original, cancel_check=cancel_check)
