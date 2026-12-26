"""Local ChordFormer wrapper for the reviewed upstream inference entry point.

Requires a trusted, independently installed checkout and pretrained checkpoint(s).
Uses the upstream Conformer and XHMM decoder; never downloads or trains.
"""
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

sys.path.insert(0,str(Path(__file__).resolve().parents[2]/"backend"))
from chordpilot_engines import normalize_chord

PITCHES = ("C","Db","D","Eb","E","F","F#","G","Ab","A","Bb","B")
NATURAL = dict(zip("CDEFGAB",(0,2,4,5,7,9,11)))


def from_harte(label):
    if label in ("X","N"):
        return normalize_chord("N")
    root = re.match(r"^([A-G])([#b]?)",label)
    if not root:
        raise ValueError("Unsupported ChordFormer label.")
    for src, dst in (
        (":sus4(b7,9)", ":9sus4"), (":sus4(b7)", ":7sus4"), (":min(maj7)", ":mmaj7"),
        (":maj(9)", ":add9"), (":min(9)", ":madd9"), (":maj(6)", ":6"), (":min(6)", ":m6"),
    ):
        label = label.replace(src, dst)
    degree=re.search(r"/([b#]?)([1-9]|1[0-3])$",label)
    if degree:
        accidental,number=degree.groups()
        index=(NATURAL[root[1]]+(1 if root[2]=="#" else -1 if root[2]=="b" else 0)
               + (0,2,4,5,7,9,11)[(int(number)-1)%7]
               + (1 if accidental=="#" else -1 if accidental=="b" else 0))%12
        label=label[:degree.start()]+"/"+PITCHES[index]
    label=label.replace(":maj6(9)",":6/9").replace(":min6(9)",":m6/9")
    return normalize_chord(label)


def lab_segments(text, duration):
    rows=[]
    previous=0.0
    for line in text.splitlines():
        if not line.strip():continue
        start,end,label=line.split(maxsplit=2)
        start,end=float(start),float(end)
        if not (math.isfinite(start) and math.isfinite(end) and previous<=start<end):
            raise ValueError("Invalid ChordFormer interval.")
        # XHMM outputs frame boundaries (512/22050 s). The final frame
        # can extend beyond the rounded duration by at most one frame.
        if end>duration:
            if end-duration>512/22050+.001 or start>=duration:
                raise ValueError("ChordFormer result exceeds the recording.")
            end=duration
        rows.append({"start":start,"end":end,"chord":from_harte(label)})
        previous=end
    if not rows:raise ValueError("Missing ChordFormer result.")
    return rows


def infer(source):
    from chordpilot_audio import audio_duration
    repo=Path(os.environ["CHORDPILOT_CHORDFORMER_REPO"])
    interpreter=Path(os.environ.get("CHORDPILOT_CHORDFORMER_PYTHON",sys.executable))
    dictionary=os.environ.get("CHORDPILOT_CHORDFORMER_DICT","submission")
    fold=os.environ.get("CHORDPILOT_CHORDFORMER_FOLD","0")
    if (not repo.is_absolute() or not (repo/"chord_recognition.py").is_file()
        or not interpreter.is_absolute() or not interpreter.is_file()
        or dictionary not in ("submission","full") or fold not in ("0","1","2","3","4","ensemble")):
        raise ValueError("Configure the trusted ChordFormer checkout, Python and checkpoint fold.")
    # The public entry point uses 5 folds by default; Codex's bake-off used fold 0.
    # Select exactly one installed fold unless the host explicitly configures the ensemble.
    code=("import sys; import chord_recognition as c; "
          "c.MODEL_NAMES=c.MODEL_NAMES if sys.argv[4]=='ensemble' else [c.MODEL_NAMES[int(sys.argv[4])]]; "
          "c.chord_recognition(sys.argv[1],sys.argv[2],sys.argv[3])")
    with tempfile.TemporaryDirectory(prefix="chordpilot-chordformer-") as folder:
        output=Path(folder)/"result.lab"
        subprocess.run([str(interpreter),"-c",code,str(Path(source).resolve()),str(output),dictionary,fold],
                       cwd=repo,check=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL,shell=False,timeout=1700)
        if not output.is_file() or output.stat().st_size>64*1024*1024:
            raise ValueError("Missing or oversized ChordFormer result.")
        return {"segments":lab_segments(output.read_text(encoding="utf-8-sig"),round(audio_duration(Path(source)),3))}


if __name__=="__main__":
    if len(sys.argv)!=2:raise SystemExit("Usage: chordformer-runner.py AUDIO")
    print(json.dumps(infer(sys.argv[1]),allow_nan=False))
