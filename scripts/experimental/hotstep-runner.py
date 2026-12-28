"""Trusted-host local HOT-Step-CPP inference wrapper for ChordPilot.

Configure a CHORDPILOT_*_RUNNER to this absolute Python script and set absolute
host-only tool and model paths below. ChordPilot supplies the active engine
from its allowlist, and the approved local audio file as one argument.
No installation, downloads, training or web service. Restricts native
WAV/MP3 decode to avoid depending on upstream shell-based fallback plumbing.

Contracts verified against upstream commands:
https://github.com/scragnog/HOT-Step-CPP/blob/master/engine/tools/ace-train.cpp
https://github.com/scragnog/HOT-Step-CPP/blob/master/engine/src/train/yue2-sheet-run.h
https://github.com/scragnog/HOT-Step-CPP/blob/master/engine/tools/ace-midi.cpp
https://github.com/scragnog/HOT-Step-CPP/blob/master/engine/tools/ace-caption.cpp
Real native GPU execution requires the owner's local model installation.
"""
from pathlib import Path
import importlib.util
import json
import os
import subprocess
import sys
import tempfile

MAX_BYTES=64*1024*1024
_CUDA12_DLLS=("cublas64_12.dll","cudart64_12.dll")


class RunnerError(ValueError):
    pass


def configured(name, *, directory=False, executable=False):
    raw=os.environ.get(name,"")
    path=Path(raw)
    if not raw or not path.is_absolute() or not (path.is_dir() if directory else path.is_file()):
        raise RunnerError(f"Configure {name} to an absolute local path.")
    if executable and (not os.access(path,os.X_OK) or os.name=="nt" and path.suffix.lower() not in (".exe",".com")):
        raise RunnerError(f"Configure {name} to a local executable.")
    return path.resolve()


def _has_cuda12_dlls(directory):
    return all((directory/dll).is_file() for dll in _CUDA12_DLLS)


def _child_env(exe):
    if os.name!="nt":
        return None
    env=os.environ.copy()
    path_entries=[Path(p) for p in env.get("PATH","").split(os.pathsep) if p]
    if any(_has_cuda12_dlls(entry) for entry in path_entries):
        return None
    candidates=[]
    if env.get("CHORDPILOT_HOTSTEP_CUDA_DIR"):
        candidates.append(configured("CHORDPILOT_HOTSTEP_CUDA_DIR",directory=True))
    candidates.append(Path(exe).resolve().parent)
    if env.get("CUDA_PATH"):
        candidates.append(Path(env["CUDA_PATH"])/"bin")
    spec=importlib.util.find_spec("torch")
    if spec and spec.submodule_search_locations:
        for loc in spec.submodule_search_locations:
            candidates.append(Path(loc)/"lib")
    for candidate in candidates:
        if candidate.is_dir() and _has_cuda12_dlls(candidate):
            env["PATH"]=str(candidate)+(os.pathsep+env["PATH"] if env.get("PATH") else "")
            return env
    return None


def _prepare_audio(source, work):
    backend_dir=str(Path(__file__).resolve().parents[2]/"backend")
    if backend_dir not in sys.path:
        sys.path.insert(0,backend_dir)
    from chordpilot_wav import has_iso_media_header
    if source.suffix.lower() in (".wav",".mp3") and not has_iso_media_header(source):
        return source
    from chordpilot_audio import resolve_ffmpeg
    ffmpeg=resolve_ffmpeg()
    if not ffmpeg:
        raise RunnerError("Install ffmpeg or use a WAV/MP3 recording.")
    wav=work/"input.wav"
    result=subprocess.run(
        [ffmpeg,"-y","-v","error","-xerror","-abort_on","empty_output_stream",
         "-i",str(source),"-vn","-c:a","pcm_s16le",str(wav)],
        cwd=work,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
        shell=False,check=False,timeout=600)
    if result.returncode!=0 or not wav.is_file() or wav.stat().st_size==0:
        raise RunnerError("Could not decode recording to WAV for local inference.")
    return wav


def read_output(path):
    if not path.is_file() or path.stat().st_size>MAX_BYTES or path.stat().st_size==0:
        raise RunnerError("Tool returned no usable output.")
    return path.read_bytes()


def execute(argv, directory, stdout):
    # The outer adapter also enforces a timeout and suppresses private logs.
    env=_child_env(argv[0])
    kwargs={"env":env} if env is not None else {}
    result=subprocess.run([str(value) for value in argv],cwd=directory,
                          stdin=subprocess.DEVNULL, stdout=stdout, stderr=subprocess.DEVNULL,
                          shell=False,check=False,timeout=1700,**kwargs)
    if result.returncode!=0:
        raise RunnerError("Local inference tool failed.")


def run(engine, source):
    source=Path(source).resolve()
    if not source.is_file():
        raise RunnerError("Use a readable local audio recording.")
    # Reject bad host settings before decoding a potentially long recording.
    batch=os.environ.get("CHORDPILOT_HOTSTEP_DETTATO_BATCH") if engine=="dettato" else None
    if batch is not None and (len(batch)!=1 or batch not in "12345678"):
        raise RunnerError("CHORDPILOT_HOTSTEP_DETTATO_BATCH must be an integer from 1 to 8.")
    sheet_fast=os.environ.get("CHORDPILOT_HOTSTEP_SHEETSAGE_FAST") if engine=="sheetsage2-refined" else None
    if sheet_fast is not None and sheet_fast not in ("0","1"):
        raise RunnerError("CHORDPILOT_HOTSTEP_SHEETSAGE_FAST must be 0 or 1.")
    with tempfile.TemporaryDirectory(prefix="chordpilot-hotstep-") as tmp:
        work=Path(tmp)
        audio=_prepare_audio(source,work)
        if engine=="sheetsage2-refined":
            exe=configured("CHORDPILOT_HOTSTEP_ACE_TRAIN",executable=True)
            models=configured("CHORDPILOT_HOTSTEP_SHEETSAGE_MODELS",directory=True)
            # The dedicated yue2-sheet subcommand transcribes only; it is not
            # a trainer despite living in ace-train. Do not request key-mode:
            # the canonical v1 import deliberately rejects unsupported modes.
            manifest=work/"manifest.json"
            manifest.write_text(json.dumps({"sources":[{"name":"input","source":str(audio)}]},ensure_ascii=False),encoding="utf8")
            argv=[exe,"yue2-sheet","--manifest",manifest,"--models",models,"--refined"]
            if sheet_fast=="1":
                argv.append("--fast")
            execute(argv,work,subprocess.DEVNULL)
            try:
                record=json.loads(read_output(manifest).decode("utf-8-sig"))["sources"]
                if len(record)!=1 or record[0].get("source")!=str(audio) or record[0].get("abc_error"):
                    raise RunnerError("SheetSage did not produce a complete score.")
                abc=record[0].get("abc")
                if not isinstance(abc,str) or not abc.strip():
                    raise RunnerError("SheetSage did not produce a complete score.")
                return abc.encode("utf8")
            except (ValueError,TypeError,KeyError,AttributeError):
                raise RunnerError("SheetSage did not produce a complete score.") from None
        if engine=="dettato":
            exe=configured("CHORDPILOT_HOTSTEP_ACE_MIDI",executable=True)
            models=configured("CHORDPILOT_HOTSTEP_DETTATO_MODELS",directory=True)
            # The four model subdirectories are read locally by the tool.
            # No MIDI file is published; only final JSONL facts are returned.
            argv=[exe,"--dettato-model",models,"--transcribe",audio,
                  "--out",work/"temporary.mid","--jsonl","--device","auto"]
            if batch:
                argv.extend(["--dettato-batch",batch])
            events=work/"events.jsonl"
            with events.open("wb") as output:
                execute(argv,work,output)
            return read_output(events)
        if engine=="moss-music-8b":
            exe=configured("CHORDPILOT_HOTSTEP_ACE_CAPTION",executable=True)
            models=configured("CHORDPILOT_HOTSTEP_MOSS_MODELS",directory=True)
            output=work/"lyrics.txt"
            argv=[exe,"--models",models,"--src-audio",audio,"--mode","lyrics",
                  "--family","moss","-o",output,"--max-seconds","420"]
            if os.environ.get("CHORDPILOT_HOTSTEP_MOSS_LM"):
                argv += ["--lm",configured("CHORDPILOT_HOTSTEP_MOSS_LM")]
            execute(argv,work,subprocess.DEVNULL)
            return read_output(output)
        raise RunnerError("Unsupported local inference engine.")


def main():
    if len(sys.argv)!=2:
        raise RunnerError("Expected one approved audio path.")
    sys.stdout.buffer.write(run(os.environ.get("CHORDPILOT_ACTIVE_ENGINE",""),sys.argv[1]))


if __name__=="__main__":
    try:
        main()
    except (RunnerError,OSError,subprocess.TimeoutExpired):
        # Do not echo upstream logs, user paths, or transcript contents.
        print("HOT-Step-CPP inference failed; check the configured installation and model directories.",file=sys.stderr)
        sys.exit(1)
