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
import json
import os
import subprocess
import sys
import tempfile

MAX_BYTES=64*1024*1024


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


def read_output(path):
    if not path.is_file() or path.stat().st_size>MAX_BYTES or path.stat().st_size==0:
        raise RunnerError("Tool returned no usable output.")
    return path.read_bytes()


def execute(argv, directory, stdout):
    # The outer adapter also enforces a timeout and suppresses private logs.
    result=subprocess.run([str(value) for value in argv],cwd=directory,
                          stdin=subprocess.DEVNULL, stdout=stdout, stderr=subprocess.DEVNULL,
                          shell=False,check=False,timeout=1700)
    if result.returncode!=0:
        raise RunnerError("Local inference tool failed.")


def run(engine, source):
    source=Path(source).resolve()
    if not source.is_file() or source.suffix.lower() not in (".wav",".mp3"):
        raise RunnerError("Use a local WAV or MP3 recording.")
    with tempfile.TemporaryDirectory(prefix="chordpilot-hotstep-") as tmp:
        work=Path(tmp)
        if engine=="sheetsage2-refined":
            exe=configured("CHORDPILOT_HOTSTEP_ACE_TRAIN",executable=True)
            models=configured("CHORDPILOT_HOTSTEP_SHEETSAGE_MODELS",directory=True)
            # The dedicated yue2-sheet subcommand transcribes only; it is not
            # a trainer despite living in ace-train. Do not request key-mode:
            # the canonical v1 import deliberately rejects unsupported modes.
            manifest=work/"manifest.json"
            manifest.write_text(json.dumps({"sources":[{"name":"input","source":str(source)}]},ensure_ascii=False),encoding="utf8")
            execute([exe,"yue2-sheet","--manifest",manifest,"--models",models,"--refined"],work,subprocess.DEVNULL)
            try:
                record=json.loads(read_output(manifest).decode("utf-8-sig"))["sources"]
                if len(record)!=1 or record[0].get("source")!=str(source) or record[0].get("abc_error"):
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
            events=work/"events.jsonl"
            with events.open("wb") as output:
                execute([exe,"--dettato-model",models,"--transcribe",source,
                         "--out",work/"temporary.mid","--jsonl","--device","auto"],work,output)
            return read_output(events)
        if engine=="moss-music-8b":
            exe=configured("CHORDPILOT_HOTSTEP_ACE_CAPTION",executable=True)
            models=configured("CHORDPILOT_HOTSTEP_MOSS_MODELS",directory=True)
            output=work/"lyrics.txt"
            argv=[exe,"--models",models,"--src-audio",source,"--mode","lyrics",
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
