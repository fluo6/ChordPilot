from __future__ import annotations

from chordpilot_common import *
from chordpilot_audio import audio_duration, load_audio, pcm_to_float, resolve_ffmpeg, waveform_peaks, verified_decoded_identity, read_verified_decoded_wav, publish_decoded_wav
from chordpilot_cache import cache_key, cache_root, stems_cache_dir, verify_source_cache_key, file_fingerprint, verify_file_fingerprint

AUX_STEM_NAMES = ["piano", "guitar"]
STEM_INVENTORY = "stem-inventory.json"
DEFAULT_ROFORMER_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"
DEFAULT_DEREVERB_MODEL = "dereverb_mel_band_roformer_anvuew_sdr_19.1729.ckpt"


def stem_info(name: str, path: Path) -> dict[str, Any]:
    identity = file_fingerprint(path)
    duration = audio_duration(path)
    waveform = waveform_peaks(path)
    verify_file_fingerprint(path, identity)
    return {
        "name": name,
        "content_sha256": identity["sha256"],
        "path": str(path),
        "duration": round(duration, 3),
        "waveform": waveform,
        "status": "ready" if path.exists() else "missing",
    }

def find_existing_stems(stems_dir: Path, include_aux: bool = False) -> dict[str, Path]:
    names = STEM_NAMES + (AUX_STEM_NAMES if include_aux else [])
    bundles: dict[Path, dict[str, Path]] = {}
    for name in names:
        for path in stems_dir.rglob(f"{name}.wav"):
            if path.is_file():
                bundles.setdefault(path.parent, {})[name] = path
    # Never satisfy a cache row by assembling tracks from different attempts.
    # An incomplete result stays incomplete, and the caller can run separation.
    if not bundles:
        return {}
    directory = min(bundles, key=lambda folder: (
        -sum(name in bundles[folder] for name in STEM_NAMES),
        len(folder.relative_to(stems_dir).parts),
        folder.as_posix(),
    ))
    return bundles[directory]


def _split_configured_command(configured: str) -> list[str]:
    configured_path = Path(configured)
    if path_exists_or_denied(configured_path):
        return [str(configured_path)]
    try:
        tokens = shlex.split(configured, posix=(os.name != "nt"))
    except ValueError:
        tokens = configured.split()
    if os.name == "nt":
        tokens = [t[1:-1] if len(t) >= 2 and t[0] == t[-1] and t[0] in {'"', "'"} else t for t in tokens]
    return tokens


def resolve_audio_separator_command() -> list[str] | None:
    configured = os.environ.get("CHORDPILOT_AUDIO_SEPARATOR", "").strip()
    if configured:
        return _split_configured_command(configured)
    repo_root = Path(__file__).resolve().parents[1]
    local_bin = repo_root / ".tool-cache" / "separator" / "venv" / (
        "Scripts/audio-separator.exe" if os.name == "nt" else "bin/audio-separator"
    )
    if path_exists_or_denied(local_bin):
        return [str(local_bin)]
    exe = shutil.which("audio-separator")
    if exe:
        return [exe]
    if importlib.util.find_spec("audio_separator"):
        return [sys.executable, "-m", "audio_separator.utils.cli"]
    return None


def pick_separator_output(paths: Iterable[Path], tokens: tuple[str, ...], exclude: tuple[str, ...] = ()) -> Path | None:
    for candidate in sorted(paths, key=lambda p: p.name.lower()):
        stem_lower = candidate.stem.lower()
        if any(ex in stem_lower for ex in exclude):
            continue
        if any(token in stem_lower for token in tokens):
            return candidate
    return None


def separate_with_audio_separator(input_path: Path, output_dir: Path, model_filename: str) -> list[Path]:
    cmd = resolve_audio_separator_command()
    if not cmd:
        raise RuntimeError(
            "Optional audio-separator tool is not installed. Install `pip install audio-separator[gpu]` "
            "(or set CHORDPILOT_AUDIO_SEPARATOR) for RoFormer separation and De-Reverb."
        )
    output_dir.mkdir(parents=True, exist_ok=True)
    model_dir = Path(
        os.environ.get("CHORDPILOT_SEPARATOR_MODEL_DIR")
        or (Path(__file__).resolve().parents[1] / ".tool-cache" / "separator" / "models")
    )
    model_dir.mkdir(parents=True, exist_ok=True)
    before = {p.resolve() for p in output_dir.glob("*.wav")}
    # Stage through a short temp directory and short filename to avoid Windows MAX_PATH failures
    # when audio-separator appends model names and temporary suffixes to long song titles.
    with tempfile.TemporaryDirectory(prefix="cp_sep_") as staging:
        stage_dir = Path(staging)
        short_input = stage_dir / f"in{input_path.suffix or '.wav'}"
        try:
            os.link(input_path, short_input)
        except OSError:
            shutil.copy2(input_path, short_input)
        stage_out = stage_dir / "out"
        stage_out.mkdir(parents=True, exist_ok=True)
        full_cmd = [
            *cmd,
            str(short_input),
            "--model_filename",
            model_filename,
            "--model_file_dir",
            str(model_dir),
            "--output_dir",
            str(stage_out),
            "--output_format",
            "WAV",
        ]
        completed = subprocess.run(full_cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", env=demucs_env())
        if completed.returncode != 0:
            details = demucs_error_summary(completed.stdout, completed.stderr)
            raise RuntimeError(f"audio-separator ({model_filename}) failed: {details}")
        produced = []
        for out_file in sorted(stage_out.glob("*.wav")):
            dest = output_dir / out_file.name
            shutil.move(str(out_file), str(dest))
            produced.append(dest)
    return produced or [p for p in sorted(output_dir.glob("*.wav")) if p.resolve() not in before]


def dereverb_audio(input_path: Path, output_dir: Path | None = None, model_filename: str | None = None) -> Path:
    """Remove studio reverb tail from an audio file using De-Reverb Mel-Band RoFormer."""
    target_dir = output_dir or (stems_cache_dir(input_path) / "dereverb")
    target_dir.mkdir(parents=True, exist_ok=True)
    dry_target = target_dir / f"{input_path.stem}.dry.wav"
    if dry_target.is_file():
        return dry_target
    model = str(model_filename or os.environ.get("CHORDPILOT_DEREVERB_MODEL") or DEFAULT_DEREVERB_MODEL).strip()
    log(f"stems: removing reverb from {input_path.name} with {model}")
    outputs = separate_with_audio_separator(input_path, target_dir, model)
    chosen = pick_separator_output(outputs, ("noreverb", "no_reverb", "dry"))
    if not chosen or not chosen.is_file():
        raise RuntimeError(f"De-Reverb did not produce a dry output for {input_path.name}.")
    if chosen.resolve() != dry_target.resolve():
        shutil.copy2(chosen, dry_target)
    return dry_target

def resolve_demucs_command() -> list[str] | None:
    configured = os.environ.get("CHORDPILOT_DEMUCS", "").strip()
    if configured:
        return _split_configured_command(configured)

    demucs_exe = shutil.which("demucs")
    if demucs_exe:
        return [demucs_exe]

    user_scripts = Path.home() / "AppData" / "Roaming" / "Python" / f"Python{sys.version_info.major}{sys.version_info.minor}" / "Scripts"
    user_demucs = user_scripts / ("demucs.exe" if os.name == "nt" else "demucs")
    if path_exists_or_denied(user_demucs):
        return [str(user_demucs)]

    if importlib.util.find_spec("demucs"):
        return [sys.executable, "-m", "demucs"]

    return None

def resolve_demucs_device() -> str:
    return resolve_torch_device(probe_mb=128)

def path_exists_or_denied(path: Path) -> bool:
    try:
        return path.exists()
    except PermissionError:
        return True

def install_demucs_for_user() -> list[str] | None:
    if os.environ.get("CHORDPILOT_AUTO_INSTALL_DEMUCS", "1").strip().lower() in {"0", "false", "no"}:
        return None

    log("demucs: not found; installing for current user with pip")
    command = [sys.executable, "-m", "pip", "install", "--user", "demucs", "torchcodec"]
    completed = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace", env=demucs_env())
    for line in (completed.stdout or "").splitlines():
        if line.strip():
            log(f"pip: {line.strip()}")
    for line in (completed.stderr or "").splitlines():
        if line.strip():
            log(f"pip: {line.strip()}")
    if completed.returncode != 0:
        raise RuntimeError("Automatic Demucs install failed. See analysis log for pip output.")

    return resolve_demucs_command()

def _merge_six_stem_accompaniment(written: dict[str, Path]) -> None:
    """Fold htdemucs_6s guitar/piano stems into other.wav so full harmonic accompaniment stays intact."""
    other_path = written.get("other")
    aux_paths = [written[name] for name in AUX_STEM_NAMES if name in written and written[name].is_file()]
    if not other_path or not aux_paths:
        return
    residual = other_path.with_name("other_residual.wav")
    if residual.is_file() and other_path.is_file():
        return  # A previous merge completed.
    source = residual if residual.is_file() else other_path
    np = __import__("numpy")
    scipy_io = __import__("scipy.io.wavfile", fromlist=["read", "write"])
    sr, base_data = scipy_io.read(str(source))
    acc = pcm_to_float(base_data, np)
    for aux_path in aux_paths:
        aux_sr, aux_data = scipy_io.read(str(aux_path))
        if aux_sr != sr or aux_data.shape != base_data.shape:
            raise ValueError(f"incompatible accompaniment stem: {aux_path.name}")
        acc = acc + pcm_to_float(aux_data, np)
    mixed = (np.clip(acc, -1.0, 1.0) * 32767.0).astype(np.int16)
    with tempfile.TemporaryDirectory(dir=other_path.parent, prefix=".accomp-") as staging:
        combined = Path(staging) / "combined.tmp.wav"
        scipy_io.write(str(combined), sr, mixed)
        # Move, don't copy: between the renames there is no public 'other'
        # to mistake for a completed mix. Retry always has the exact source.
        if source == other_path:
            other_path.replace(residual)
        combined.replace(other_path)


def _bundle_complete(found: dict[str, Path]) -> bool:
    return (all(name in found for name in STEM_NAMES)
            and (not any(name in found for name in AUX_STEM_NAMES)
                 or found["other"].with_name("other_residual.wav").is_file()))


def _stem_inventory(directory: Path) -> dict[str, dict[str, Any]]:
    inventory = {}
    for name in (*STEM_NAMES, *AUX_STEM_NAMES, "other_residual"):
        path = directory / f"{name}.wav"
        if path.is_file():
            fingerprint = file_fingerprint(path)
            inventory[name] = {key: fingerprint[key] for key in ("size", "sha256")}
    return inventory


def _find_published_stems(directory: Path) -> dict[str, Path]:
    try:
        expected = json.loads((directory / STEM_INVENTORY).read_text(encoding="utf-8"))
        if not isinstance(expected, dict) or any(
            not isinstance(row, dict) or set(row) != {"size", "sha256"}
            or type(row["size"]) is not int or row["size"] <= 0
            or not isinstance(row["sha256"], str) or re.fullmatch(r"[0-9a-f]{64}", row["sha256"]) is None
            for row in expected.values()
        ):
            return {}
        if (("other_residual" in expected) != any(name in expected for name in AUX_STEM_NAMES)
                or expected != _stem_inventory(directory)):
            return {}
    except (OSError, ValueError, RuntimeError):  # Missing, unreadable, changed or malformed manifest/files.
        return {}
    return {name: directory / f"{name}.wav" for name in expected if name != "other_residual"}


def _published_stem_slot(published: Path, cache_tag: str) -> tuple[Path, dict[str, Path]]:
    primary = published / cache_tag
    repairs = published / ".repairs" / cache_tag
    generations = sorted(
        (path for path in repairs.iterdir() if path.name.isascii() and path.name.isdecimal()),
        key=lambda path: int(path.name),
    ) if repairs.is_dir() else []
    for candidate in (primary, *generations):
        found = _find_published_stems(candidate)
        if _bundle_complete(found):
            return candidate, found

    if not generations and not primary.exists() and not primary.is_symlink():
        return primary, {}
    # Windows (and POSIX with a non-empty target) cannot rename a directory
    # over the damaged bundle. Keep old paths intact and publish to a new slot.
    return repairs / str(int(generations[-1].name) + 1 if generations else 1), {}


def _build_stems_payload(engine: str, stems_dir: Path, found: dict[str, Path], *,
                         model_name: str | None = None, vocal_model: str | None = None) -> dict[str, Any]:
    if not _bundle_complete(found):
        raise RuntimeError("Incomplete stem bundle")
    payload: dict[str, Any] = {
        "ok": True,
        "engine": engine,
        "directory": str(stems_dir),
        "stems": [stem_info(name, found[name]) for name in STEM_NAMES],
    }
    if model_name:
        payload["model"] = model_name
    if vocal_model:
        payload["vocal_model"] = Path(vocal_model).name
    extra = [stem_info(name, found[name]) for name in AUX_STEM_NAMES if name in found]
    residual = found["other"].with_name("other_residual.wav")
    if extra and residual.is_file():
        extra.append(stem_info("other_residual", residual))
        payload["extra_stems"] = extra
    return payload


def run_demucs(path: Path, options: dict[str, Any] | None = None) -> dict[str, Any]:
    opts = options or {}
    model_name = str(opts.get("demucs_model") or os.environ.get("CHORDPILOT_DEMUCS_MODEL") or "htdemucs_6s").strip() or "htdemucs_6s"
    if model_name in {".", ".."} or not re.fullmatch(r"[A-Za-z0-9._-]+", model_name):
        raise ValueError(f"Unsupported Demucs model name: {model_name}")
    requested_sep = str(opts.get("vocal_separator") or os.environ.get("CHORDPILOT_VOCAL_SEPARATOR") or "auto").strip().lower()
    if requested_sep == "auto":
        vocal_separator = "roformer" if resolve_audio_separator_command() else "demucs"
    elif requested_sep in {"demucs", "roformer"}:
        vocal_separator = requested_sep
    else:
        vocal_separator = "demucs"
    dereverb = bool(opts.get("dereverb", False)) or os.environ.get("CHORDPILOT_DEREVERB", "").strip().lower() in {"1", "true", "yes"}

    roformer_model = None
    if vocal_separator == "roformer":
        roformer_model = str(opts.get("roformer_model") or os.environ.get("CHORDPILOT_ROFORMER_MODEL")
                             or DEFAULT_ROFORMER_MODEL).strip() or DEFAULT_ROFORMER_MODEL
    dereverb_model = None
    if dereverb:
        dereverb_model = (os.environ.get("CHORDPILOT_DEREVERB_MODEL") or DEFAULT_DEREVERB_MODEL).strip() or DEFAULT_DEREVERB_MODEL

    cache_tag = model_name + ("-roformer" if roformer_model else "") + ("-dry" if dereverb_model else "")
    source_key = cache_key(path) if path.is_file() else None
    cache_dir = stems_cache_dir(path, source_key=source_key)

    def verified_payload(engine, directory, files, **kwargs):
        # A published bundle is eligible only as the exact set of bytes in
        # its committed inventory, including all optional accompaniments.
        # Read the receipt before waveform extraction and verify all files
        # again before returning: one lane can change while reading another.
        manifest = directory / STEM_INVENTORY
        versioned = directory.is_relative_to(cache_dir / "bundles-v3")
        receipt = manifest.read_bytes() if versioned else None
        leaf = files["other"].parent
        # A complete legacy four-stem cache lacks a published historical
        # inventory. Freeze the observed bytes before reading any lane, then
        # verify the entire set at return; do not rewrite the legacy directory.
        expected = json.loads(receipt) if versioned else _stem_inventory(leaf)
        payload = _build_stems_payload(engine, directory, files, **kwargs)
        rows = payload["stems"] + payload.get("extra_stems", [])
        if ((versioned and manifest.read_bytes() != receipt)
                or expected != _stem_inventory(leaf)
                or {row["name"]: row.get("content_sha256") for row in rows}
                != {name: row["sha256"] for name, row in expected.items()}):
            raise RuntimeError("Published stem bundle changed during preparation; retry.")
        verify_source_cache_key(path, source_key)
        return payload

    if roformer_model or dereverb_model:
        # Old processed cache locations cannot identify the weights used. Keep
        # their audio intact, but never adopt them for another requested model.
        configuration = json.dumps([roformer_model, dereverb_model], separators=(",", ":"))
        digest = hashlib.sha256(configuration.encode("utf-8")).hexdigest()[:16]
        cache_dir = cache_dir / f"processed-v2-{digest}"
    # New separation writes outside the lookup tree. One directory rename
    # publishes all raw and processed tracks only after accompaniment is ready.
    # Earlier versioned caches do not identify the original optional
    # inventory. Leave them intact, but don't mistake them for v3's bundles.
    published = cache_dir / "bundles-v3"
    stems_dir, existing = _published_stem_slot(published, cache_tag)
    if _bundle_complete(existing):
        log(f"stems: using cached {cache_tag} stems")
        return verified_payload("demucs cached", stems_dir, existing, model_name=model_name, vocal_model=roformer_model)

    if stems_dir == published / cache_tag:
        legacy = cache_dir / cache_tag
        existing = find_existing_stems(legacy, include_aux=True)
        if (set(existing) == set(STEM_NAMES)
                and not existing["other"].with_name("other_residual.wav").exists()):
            return verified_payload("demucs cached", legacy, existing, model_name=model_name)
    # Unversioned six-stem bundles may be ambiguous. Don't modify or guess
    # at them, and don't downgrade a damaged published bundle to legacy four.
    published.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=published, prefix=".stems-") as staging:
        pending = Path(staging) / "bundle"
        engine, found = _separate_stems(path, pending, model_name, roformer_model, dereverb_model, cache_tag)
        if not _bundle_complete(found):
            raise RuntimeError("Incomplete stem bundle")
        leaf = found["other"].parent
        inventory = _stem_inventory(leaf)
        expected = set(found)
        if any(name in found for name in AUX_STEM_NAMES):
            expected.add("other_residual")
        if inventory.keys() != expected or any(row["size"] <= 0 for row in inventory.values()):
            raise RuntimeError("Incomplete stem inventory")
        (leaf / STEM_INVENTORY).write_text(json.dumps(inventory, sort_keys=True), encoding="utf-8")
        while True:
            # The source must still be the one used for this unique staging
            # directory before it enters the published cache namespace.
            verify_source_cache_key(path, source_key)
            stems_dir.parent.mkdir(parents=True, exist_ok=True)
            try:
                # Publish only the selected leaf. Incomplete material remains
                # private, and rename cannot replace a nonempty valid winner.
                leaf.rename(stems_dir)
            except OSError:
                next_slot, winner = _published_stem_slot(published, cache_tag)
                if _bundle_complete(winner):
                    return verified_payload("demucs cached", next_slot, winner, model_name=model_name, vocal_model=roformer_model)
                if next_slot == stems_dir:
                    raise  # The destination did not change: this is not a race.
                stems_dir = next_slot
            else:
                found = {name: stems_dir / source.name for name, source in found.items()}
                break

    log("stems: separation complete")
    return verified_payload(engine, stems_dir, found, model_name=model_name, vocal_model=roformer_model)


def _separate_stems(path: Path, stems_dir: Path, model_name: str, roformer_model: str | None,
                    dereverb_model: str | None, cache_tag: str) -> tuple[str, dict[str, Path]]:
    stems_dir.mkdir(parents=True, exist_ok=True)
    ensure_demucs_available()

    demucs_input = path
    roformer_vocals: Path | None = None
    if roformer_model:
        log(f"stems: separating vocals/instrumental with RoFormer ({roformer_model})")
        rf_outputs = separate_with_audio_separator(path, stems_dir / "roformer", roformer_model)
        roformer_vocals = pick_separator_output(rf_outputs, ("vocal",), exclude=("no_vocal", "no vocal", "non_vocal", "inst"))
        roformer_inst = pick_separator_output(rf_outputs, ("instrumental", "no_vocals", "no vocals", "inst"))
        if not roformer_vocals or not roformer_inst:
            raise RuntimeError("RoFormer separation did not produce both vocal and instrumental outputs.")
        demucs_input = roformer_inst

    output_dir = stems_dir
    used_internal = False
    try:
        internal_res = run_demucs_internal(demucs_input, stems_dir, model_name, stem_folder_name="track")
        used_internal = True
    except Exception as internal_error:
        log(f"demucs: internal tensor path failed - {internal_error}")
        log("demucs: trying command-line fallback")

    if not used_internal:
        # Never pick leftover internal stems over the successful CLI output.
        output_dir = stems_dir / "cli"
        demucs_command = resolve_demucs_command()
        if not demucs_command:
            raise RuntimeError("Demucs is not installed. Install it with `python -m pip install demucs` or set CHORDPILOT_DEMUCS.")

        decoded_source_key = cache_key(demucs_input)
        source = demucs_decoded_source(demucs_input, 44100)
        decoded_identity = verified_decoded_identity(source, 44100, 2, decoded_source_key)
        if decoded_identity is None:
            raise RuntimeError("Decoded audio cache changed; retry decoding.")

        device = resolve_demucs_device()
        log(f"stems: running Demucs separation on {device.upper()}")
        # Stage through a short temp directory to avoid Windows MAX_PATH failures
        # when Demucs CLI nests model_name/<64-hex-decoded-stem>/*.wav inside bundles-v3.
        with tempfile.TemporaryDirectory(prefix="cp_dm_") as cli_stage:
            cli_dir = Path(cli_stage)
            cli_in = cli_dir / "in.wav"
            # A hardlink changes the decoded inode's ctime on POSIX (invalidating
            # its receipt even on a read-only run) and lets a misbehaving CLI
            # corrupt verified cached PCM. An isolated copy is cheap insurance.
            shutil.copy2(source, cli_in)
            staged_identity = file_fingerprint(cli_in)
            verify_file_fingerprint(source, decoded_identity)
            if any(staged_identity[key] != decoded_identity[key] for key in ("size", "sha256")):
                raise RuntimeError("Source changed during analysis; reopen the recording and retry.")
            cli_out = cli_dir / "out"
            cli_out.mkdir(parents=True, exist_ok=True)
            def _cli_cmd(run_dev: str) -> list[str]:
                return [
                    *demucs_command,
                    "--name",
                    model_name,
                    "--out",
                    str(cli_out),
                    "--device",
                    run_dev,
                    "--jobs",
                    "1",
                    str(cli_in),
                ]
            completed = subprocess.run(_cli_cmd(device), capture_output=True, text=True, encoding="utf-8", errors="replace", env=demucs_env())
            verify_file_fingerprint(cli_in, staged_identity)
            verify_file_fingerprint(source, decoded_identity)
            verify_source_cache_key(demucs_input, decoded_source_key)
            if completed.returncode != 0 and device == "cuda" and "out of memory" in (completed.stderr or "").lower():
                log("demucs: CUDA OOM in CLI; retrying on CPU")
                completed = subprocess.run(_cli_cmd("cpu"), capture_output=True, text=True, encoding="utf-8", errors="replace", env=demucs_env())
                verify_file_fingerprint(cli_in, staged_identity)
                verify_file_fingerprint(source, decoded_identity)
                verify_source_cache_key(demucs_input, decoded_source_key)
            if completed.stdout:
                for line in completed.stdout.splitlines():
                    if line.strip():
                        log(f"demucs: {line.strip()}")
            if completed.stderr:
                for line in completed.stderr.splitlines():
                    if line.strip():
                        log(f"demucs: {line.strip()}")
            if completed.returncode != 0:
                details = demucs_error_summary(completed.stdout, completed.stderr)
                raise RuntimeError(f"Demucs failed with exit code {completed.returncode}: {details}")
            staged_stems = find_existing_stems(cli_out, include_aux=True)
            target_leaf = output_dir / model_name / "track"
            target_leaf.mkdir(parents=True, exist_ok=True)
            for stem_file in staged_stems.values():
                shutil.move(str(stem_file), str(target_leaf / stem_file.name))

    found = find_existing_stems(output_dir, include_aux=True)
    missing = [name for name in STEM_NAMES if name not in found]
    if missing:
        raise RuntimeError(f"Demucs finished but missing stems: {', '.join(missing)}")

    _merge_six_stem_accompaniment(found)

    if roformer_vocals and roformer_vocals.is_file():
        shutil.copy2(roformer_vocals, found["vocals"])

    if dereverb_model:
        for dry_name in ("other", *AUX_STEM_NAMES):
            if dry_name in found:
                dry_path = dereverb_audio(found[dry_name], stems_dir / "dereverb", dereverb_model)
                if dry_path.resolve() != found[dry_name].resolve() and dry_path.is_file():
                    shutil.copy2(dry_path, found[dry_name])

    engine_label = f"demucs {cache_tag}" + (" internal" if used_internal else "")
    return engine_label, found

def ensure_demucs_available() -> None:
    if resolve_demucs_command():
        return
    if install_demucs_for_user():
        return
    raise RuntimeError("Demucs is not installed. Install it with `python -m pip install demucs` or set CHORDPILOT_DEMUCS.")

def demucs_source_wav_path(path: Path, target_sr: int, *, source_key: str | None = None) -> Path:
    return cache_root() / "decoded" / f"{source_key or cache_key(path)}-{target_sr}-stereo-verified-v1.wav"

def decode_to_wav(path: Path, output: Path, target_sr: int, channels: int) -> None:
    ffmpeg = resolve_ffmpeg()
    if not ffmpeg:
        raise RuntimeError("Demucs mode needs ffmpeg to decode audio.")
    command = [
        ffmpeg,
        "-y",
        "-v",
        "error",
        "-xerror", "-abort_on", "empty_output_stream",
        "-i",
        str(path),
        "-ac",
        str(channels),
        "-ar",
        str(target_sr),
        "-sample_fmt",
        "s16",
        str(output),
    ]
    completed = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if completed.returncode != 0:
        raise RuntimeError((completed.stderr or completed.stdout or "ffmpeg decode failed").strip())

def demucs_decoded_source(path: Path, target_sr: int) -> Path:
    source_key = cache_key(path)
    source = demucs_source_wav_path(path, target_sr, source_key=source_key)
    if verified_decoded_identity(source, target_sr, 2, source_key) is None:
        log(f"demucs: decoding stereo source {source.name}")
        publish_decoded_wav(path, source, target_sr, 2, source_key, decode_to_wav)
    return source


def load_demucs_mix(path: Path, target_sr: int) -> Any:
    scipy_io = __import__("scipy.io.wavfile", fromlist=["read"])
    np = __import__("numpy")
    source_key = cache_key(path)
    source = demucs_decoded_source(path, target_sr)
    sr, data = read_verified_decoded_wav(source, target_sr, 2, source_key)
    verify_source_cache_key(path, source_key)
    if sr != target_sr:
        raise RuntimeError(f"Demucs source decode returned {sr} Hz, expected {target_sr} Hz")
    audio = pcm_to_float(data, np)
    if audio.ndim == 1:
        audio = np.stack([audio, audio], axis=1)
    return audio.T.astype(np.float32)

def run_demucs_internal(path: Path, stems_dir: Path, model_name: str = "htdemucs", stem_folder_name: str | None = None) -> dict[str, Any]:
    np = __import__("numpy")
    scipy_io = __import__("scipy.io.wavfile", fromlist=["write"])
    torch = __import__("torch")
    apply_module = __import__("demucs.apply", fromlist=["apply_model"])
    pretrained = __import__("demucs.pretrained", fromlist=["get_model"])

    device = resolve_demucs_device()
    log(f"demucs: loading {model_name} model")
    model = pretrained.get_model(model_name)
    model.eval()
    sample_rate = int(getattr(model, "samplerate", 44100))
    sources = list(getattr(model, "sources", STEM_NAMES))
    mix_np = load_demucs_mix(path, sample_rate)
    mix = torch.from_numpy(mix_np)
    ref = mix.mean(0)
    ref_mean = ref.mean()
    ref_std = ref.std()
    if float(ref_std) < 1e-8:
        ref_std = torch.tensor(1.0)
    mix = (mix - ref_mean) / ref_std

    def _apply_on(run_device: str):
        model.to(run_device)
        log(f"demucs: separating stems on {run_device.upper()}")
        with torch.no_grad():
            return apply_module.apply_model(
                model,
                mix.unsqueeze(0),
                split=True,
                overlap=0.25,
                device=run_device,
                num_workers=0,
                progress=False,
            )[0]

    try:
        separated = _apply_on(device)
    except Exception as exc:
        if device == "cuda" and is_cuda_oom(exc):
            log("demucs: CUDA OOM during separation; retrying on CPU")
            clear_cuda_cache()
            separated = _apply_on("cpu")
        else:
            raise
    separated = separated * ref_std + ref_mean

    output_dir = stems_dir / model_name / (stem_folder_name or path.stem)
    output_dir.mkdir(parents=True, exist_ok=True)
    written: dict[str, Path] = {}
    for index, name in enumerate(sources):
        audio = separated[index].detach().cpu().numpy().T
        audio = np.clip(audio, -1.0, 1.0)
        output_path = output_dir / f"{name}.wav"
        scipy_io.write(str(output_path), sample_rate, (audio * 32767).astype(np.int16))
        written[name] = output_path
        log(f"demucs: wrote {name}.wav")

    missing = [name for name in STEM_NAMES if name not in written]
    if missing:
        raise RuntimeError(f"Demucs internal path missing stems: {', '.join(missing)}")

    _merge_six_stem_accompaniment(written)
    # _separate_stems publishes and builds the final payload once after staging rename.
    return {
        "ok": True,
        "engine": f"demucs {model_name} internal",
        "directory": str(stems_dir),
        "stems": [{"name": name, "path": str(written[name])} for name in STEM_NAMES],
    }

def demucs_error_summary(stdout: str, stderr: str) -> str:
    lines = []
    for text in [stderr or "", stdout or ""]:
        lines.extend([line.strip() for line in text.splitlines() if line.strip()])
    if not lines:
        return "no error output"
    return " | ".join(lines[-8:])

def demucs_env() -> dict[str, str]:
    env = os.environ.copy()
    env.pop("PYTHONHOME", None)
    env.pop("PYTHONPATH", None)
    env.setdefault("PYTHONUTF8", "1")
    env.setdefault("PYTHONIOENCODING", "utf-8:replace")
    ffmpeg = resolve_ffmpeg()
    if ffmpeg:
        ffmpeg_dir = str(Path(ffmpeg).parent)
        env["PATH"] = ffmpeg_dir + os.pathsep + env.get("PATH", "")
        env["FFMPEG_BINARY"] = ffmpeg
        log(f"demucs: using ffmpeg from {ffmpeg_dir}")
    return env
