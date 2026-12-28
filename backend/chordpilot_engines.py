"""Opt-in pretrained adapter protocol. No weights, downloads or request commands.

Runner environment variables are trusted host configuration. Each executable
receives exactly one argument: absolute source audio path; stdout is the result
format specified by its engine, stderr is private and never returned. A wrapper
may invoke the installed upstream tools with fixed model paths/arguments.
"""
from __future__ import annotations

import bisect
import copy
import hashlib
import json
import math
import os
from collections import defaultdict, deque
from fractions import Fraction
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile

ENGINE_CHOICES = {
    "chord_engine": ("classic", "sheetsage2-refined", "chordformer", "chordmini"),
    "notes_engine": ("classic", "dettato"),
    "drum_engine": ("classic", "dettato"),
    "lyrics_engine": ("whisper", "moss-music-8b"),
}
RUNNERS = {name: "CHORDPILOT_" + name.upper().replace("-", "_") + "_RUNNER"
           for choices in ENGINE_CHOICES.values() for name in choices[1:]}
MAX_OUTPUT = 64 * 1024 * 1024
MAX_BARS = 10000
MAX_EVENTS = 250000


class EngineError(ValueError):
    def __init__(self, message):
        super().__init__("Optional engine: " + message)


def normalize_engine_options(options):
    """Only opt-in values are returned, keeping the classic cache key stable."""
    result = {}
    for slot, choices in ENGINE_CHOICES.items():
        value = options.get(slot, choices[0])
        if slot == "lyrics_engine" and value == "faster-whisper":
            value = "whisper"
        if not isinstance(value, str) or value not in choices:
            raise EngineError("invalid engine selection.")
        if value != choices[0]:
            result[slot] = value
    grid=options.get("sheetsage_grid","measured")
    if not isinstance(grid,str) or grid not in ("measured","model"):
        raise EngineError("invalid SheetSage grid selection.")
    if grid=="model":
        if result.get("chord_engine")!="sheetsage2-refined":
            raise EngineError("model grid requires the SheetSage chord engine.")
        if options.get("beat_offset") or options.get("bar_phase"):
            raise EngineError("reset manual beat offset and bar phase before selecting the SheetSage model grid.")
        result["sheetsage_grid"]="model"
    return result


def selected_engine_ids(options):
    """Normalized options can also contain a grid setting, not a runner ID."""
    return {value for slot,value in options.items() if slot in ENGINE_CHOICES}


def _runner(engine):
    if engine not in RUNNERS:
        raise EngineError("unsupported runner.")
    value = os.environ.get(RUNNERS[engine], "")
    path = Path(value)
    if (not value or not path.is_absolute() or not path.is_file() or
            (os.name == "nt" and path.suffix.lower() not in {".exe", ".com", ".py"}) or
            (path.suffix.lower() != ".py" and not os.access(path, os.X_OK))):
        return None
    return path


def engine_availability():
    return {engine: _runner(engine) is not None for engine in RUNNERS}


def _terminate_timed_out_runner(proc):
    """Stop only the runner we launched and, where supported, its descendants.

    Keep runners in the backend process group so the application's existing
    whole-job cancellation still works. Timeout cleanup happens independently:
    Python's subprocess timeout otherwise kills only the immediate wrapper.
    """
    if proc.poll() is not None:
        return
    try:
        if os.name == "nt":
            # The Popen object retains the launched Windows process handle.
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=5, check=False,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        elif sys.platform.startswith("linux") and hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal"):
            # pidfds identify actual processes even if numeric PIDs are reused.
            # Check parent ownership after opening each handle, and freeze
            # parents before collecting their children (including other threads).
            handles = []
            def collect(pid, parent):
                fd = None
                try:
                    fd = os.pidfd_open(pid)
                    stat = Path(f"/proc/{pid}/stat").read_text()
                    if int(stat[stat.rfind(")") + 2:].split()[1]) != parent:
                        os.close(fd)
                        return
                    handles.append(fd)
                    signal.pidfd_send_signal(fd, signal.SIGSTOP)
                    children = set()
                    for entry in Path("/proc").iterdir():
                        if not entry.name.isdecimal():
                            continue
                        try:
                            raw = (entry / "stat").read_text()
                            if int(raw[raw.rfind(")") + 2:].split()[1]) == pid:
                                children.add(int(entry.name))
                        except (OSError, ValueError, IndexError):
                            continue
                    for child in children:
                        collect(child, pid)
                except (OSError, ValueError, IndexError):
                    if fd is not None and fd not in handles:
                        os.close(fd)
            try:
                collect(proc.pid, os.getpid())
            finally:
                for fd in reversed(handles):
                    try:
                        signal.pidfd_send_signal(fd, signal.SIGKILL)
                    except OSError:
                        pass
                    finally:
                        os.close(fd)
    except (OSError, subprocess.TimeoutExpired):
        pass
    finally:
        # Conservative fallback for unsupported hosts; never signal an
        # inherited process group (which may include the user's shell).
        if proc.poll() is None:
            proc.kill()


def run_local_engine(engine, source_path, *, timeout=1800):
    executable = _runner(engine)
    if not executable:
        raise EngineError(f"{engine} is not configured. Set {RUNNERS[engine]} to an absolute local executable.")
    path = Path(source_path).resolve()
    if not path.is_file():
        raise EngineError("source recording unavailable.")
    try:
        with tempfile.TemporaryDirectory(prefix="chordpilot-engine-") as directory:
            # Temporary stdout avoids retaining potentially large raw event streams
            # in RAM. Child logs and paths are never echoed to clients.
            with tempfile.TemporaryFile() as output:
                argv = [sys.executable, str(executable), str(path)] if executable.suffix.lower() == ".py" else [str(executable), str(path)]
                with subprocess.Popen(argv, stdin=subprocess.DEVNULL,
                    stdout=output, stderr=subprocess.DEVNULL, cwd=directory,
                    env={**os.environ,"CHORDPILOT_ACTIVE_ENGINE":engine},
                    shell=False) as proc:
                    try:
                        proc.wait(timeout=timeout)
                    except subprocess.TimeoutExpired:
                        _terminate_timed_out_runner(proc)
                        raise
                if proc.returncode != 0:
                    raise EngineError(f"{engine} runner failed. Check its local installation.")
                output.seek(0, 2)
                if output.tell() > MAX_OUTPUT:
                    raise EngineError("runner output exceeds the supported size.")
                output.seek(0)
                return output.read()
    except subprocess.TimeoutExpired:
        raise EngineError(f"{engine} runner timed out.") from None
    except OSError:
        raise EngineError(f"{engine} runner could not be started.") from None


def _text(data):
    try:
        if isinstance(data, bytes):
            if len(data) > MAX_OUTPUT:
                raise EngineError("output exceeds the supported size.")
            # PowerShell redirected output may be UTF-16 with a BOM or LE/BE
            # ASCII NUL pattern. Avoid replacement characters and guessed text.
            if data.startswith((b"\xff\xfe", b"\xfe\xff")):
                value = data.decode("utf-16")
            elif len(data) >= 4 and data[1::2][:16].count(0) >= 2:
                value = data.decode("utf-16-le")
            elif len(data) >= 4 and data[::2][:16].count(0) >= 2:
                value = data.decode("utf-16-be")
            else:
                value = data.decode("utf-8-sig")
        elif isinstance(data, str):
            value = data.lstrip("\ufeff")
        else:
            raise EngineError("invalid text output.")
        if len(value) > MAX_OUTPUT or "\x00" in value:
            raise EngineError("invalid text output.")
        return value
    except UnicodeError:
        raise EngineError("output is not valid UTF-8 or UTF-16.") from None


_PITCHES = "C C# D Eb E F F# G Ab A Bb B".split()
_BASE = dict(zip("CDEFGAB", (0, 2, 4, 5, 7, 9, 11)))


def _pc(name):
    return (_BASE[name[0].upper()] + name[1:].count("#") - name[1:].count("b")) % 12


def _pitch_name(name):
    # Preserve conventional single accidentals including slash bass spelling;
    # collapse double accidentals and export-unfriendly enharmonics.
    return _PITCHES[_pc(name)] if len(name) > 2 or name in {"E#", "B#", "Cb", "Fb"} else name


def normalize_chord(value):
    """Exact supported symbols only; never guess unknown chord suffixes."""
    from chordpilot_export_symbols import export_candidate
    if not isinstance(value, str) or len(value) > 100:
        raise EngineError("invalid chord symbol.")
    value = value.strip().replace("♭", "b").replace("♯", "#").replace("Δ", "maj")
    if value in {"N", "NC", "N.C.", "N.C", "no chord"}:
        return "N.C."
    match = re.fullmatch(r"([A-G])([#b]{0,2})(.*?)(?:/([A-G][#b]{0,2}))?", value)
    if not match:
        raise EngineError("unsupported chord symbol.")
    root, accidentals, suffix, bass = match.groups()
    suffix = suffix.lstrip(":")
    # SheetSage parenthesized tension spelling, retaining actual alterations.
    suffix = {"maj7(9)":"maj9","m7(9)":"m9","7(9)":"9","7(13)":"13",
              "maj7(13)":"maj13","9(13)":"13","maj9(13)":"maj13",
              "m(maj7)":"mmaj7","m(maj9)":"mmaj9",
              "7(9,13)":"13","7(11)":"11","m7(11)":"m11",
              "maj7(#11)":"maj7#11","7(b9,#11)":"7b9#11","7(#9,#11)":"7#9#11",
              "7(13,b9)":"13b9","7(b9,13)":"13b9","min":"m","min7":"m7",
              "min9":"m9","hdim7":"m7b5","minmaj7":"mmaj7","maj6":"6","min6":"m6"}.get(suffix,suffix)
    suffix = re.sub(r"\(([#b]\d+)\)$", r"\1", suffix)
    root = _pitch_name(root + accidentals)
    bass = _pitch_name(bass) if bass else None
    candidate = export_candidate(root + suffix + ("/" + bass if bass else ""))
    if not candidate:
        raise EngineError("unsupported chord symbol.")
    return root + candidate["quality"] + ("/" + bass if bass else "")


def _number(value):
    return type(value) in (int, float) and abs(value) <= 1e9 and math.isfinite(value)


def _time(value, duration):
    if not _number(value) or not 0 <= value <= duration:
        raise EngineError("invalid source time.")
    return float(value)


def _release_time(value, duration, tolerance=.001):
    if _number(value) and duration < value <= duration+tolerance:
        return duration
    return _time(value,duration)


def _duration(value):
    if not _number(value) or value <= 0:
        raise EngineError("invalid source duration.")
    return float(value)


def _grid(values, duration):
    if not isinstance(values, list):
        raise EngineError("invalid source grid.")
    result = [_time(v, duration) for v in values]
    if any(a >= b for a,b in zip(result,result[1:])):
        raise EngineError("source grid must be increasing.")
    return result


def _bar_bounds(bars,duration):
    if not isinstance(bars,list) or not bars or len(bars)>MAX_BARS or not all(isinstance(b,dict) for b in bars):
        raise EngineError("invalid measure grid.")
    starts = _grid([b.get("start") for b in bars],duration)
    if starts[-1] >= duration:
        raise EngineError("empty final measure.")
    return list(zip(starts, starts[1:]+[duration]))


def _json(data):
    try:
        return json.loads(data, parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
    except (ValueError, RecursionError):
        raise EngineError("malformed JSON output.") from None


def _chord_overlay(segments,bars,duration):
    """Replace only chord-specific evidence; preserve unrelated measured tracks."""
    result = copy.deepcopy(bars)
    bounds = _bar_bounds(result,duration)
    ends=[item["end"] for item in segments]
    for bar,(start,end) in zip(result,bounds):
        events = []
        cursor = start
        for index in range(bisect.bisect_right(ends,start),len(segments)):
            item=segments[index]
            if item["start"]>=end:break
            left,right = max(start,item["start"]),min(end,item["end"])
            if right <= left:
                continue
            if left > cursor:
                events.append({"start":cursor,"end":left,"chord":"N.C.","confidence":None})
            events.append({**item,"start":left,"end":right})
            cursor=right
        if cursor < end:
            events.append({"start":cursor,"end":end,"chord":"N.C.","confidence":None})
        for key in ("alternatives","evidence","debug","chord_confidence","pitch_confidence",
                    "detected_chord","chord_review","transcription_review"):
            # Existing analysis is not evidence for the imported chord.
            # The caller passes a newly analyzed baseline, not a saved edit.
            if key == "transcription_review":
                continue
            bar.pop(key,None)
        bar["chord_events"] = events
        bar["chord"] = max(events,key=lambda item:item["end"]-item["start"])["chord"]
        bar["confidence"] = None
    return result


def parse_chord_segments(data, *, bars, duration):
    """Runner interchange: JSON array (or {'segments': array}) in source seconds."""
    duration = _duration(duration)
    raw = _json(_text(data))
    if isinstance(raw,dict):
        raw=raw.get("segments")
    if not isinstance(raw,list) or not raw or len(raw)>250000:
        raise EngineError("missing timed chord segments.")
    segments=[]
    previous=0.
    for row in raw:
        if not isinstance(row,dict):
            raise EngineError("invalid timed chord segment.")
        start,end=_time(row.get("start"),duration),_release_time(row.get("end"),duration)
        if start<previous or end<=start:
            raise EngineError("overlapping or reversed chord segments.")
        previous=end
        segments.append({"start":start,"end":end,"chord":normalize_chord(row.get("chord")),"confidence":None})
    return _chord_overlay(segments,bars,duration)


def _ratio(value):
    if not re.fullmatch(r"[1-9]\d{0,2}/[1-9]\d{0,2}",value):
        raise EngineError("unsupported ABC meter or note unit.")
    return Fraction(value)


def _abc_midi(token,key,accidentals,*,tied=None):
    match=re.fullmatch(r"(\^\^|__|\^|_|=)?([A-Ga-g])([,']*)",token)
    accidental,letter,octave=match.groups()
    base=60+_BASE[letter.upper()]+(12 if letter.islower() else 0)+12*(octave.count("'")-octave.count(","))
    if accidental:
        alteration=accidental.count("^")-accidental.count("_")
        accidentals[base]=alteration
        midi=base+alteration
    elif tied is not None and tied[1]==base:
        # Per ABC 2.1, an accidental carries onto the tied note across a barline
        # without restatement and without altering later un-tied notes in the bar.
        midi=tied[0]
    else:
        midi=base+accidentals.get(base,key.get(letter.upper(),0))
    if not 0<=midi<=127:
        raise EngineError("ABC note is outside MIDI range.")
    return midi,base


def _key_signature(value):
    key=re.fullmatch(r"([A-G][#b]?)\s*(m|min|minor|maj|major)?",value.strip())
    if not key:
        raise EngineError("unsupported ABC key.")
    root=key[1]; minor=key[2] in ("m","min","minor")
    if minor:
        major_pc=(_pc(root)+3)%12
        # Select the conventional relative written key where possible.
        relatives={"Am":"C","Em":"G","Bm":"D","F#m":"A","C#m":"E","G#m":"B","D#m":"F#","A#m":"C#","Dm":"F","Gm":"Bb","Cm":"Eb","Fm":"Ab","Bbm":"Db","Ebm":"Gb","Abm":"Cb"}
        major=relatives.get(root+"m",_PITCHES[major_pc])
    else: major=root
    keys="Cb Gb Db Ab Eb Bb F C G D A E B F# C#".split()
    if major not in keys:
        raise EngineError("unsupported ABC key.")
    fifths=keys.index(major)-7
    return root+("m" if minor else ""), {letter:1 for letter in "FCGDAEB"[:fifths]} if fifths>=0 else {letter:-1 for letter in "BEADGCF"[:-fifths]}


def _note_length(value):
    if not value: return Fraction(1)
    m=re.fullmatch(r"(\d{0,4})(?:(/{1,8})(\d{0,4}))?",value)
    if not m: raise EngineError("unsupported ABC note length.")
    n=int(m[1] or 1)
    denominator=int(m[3]) if m[3] else 2**len(m[2] or "")
    if n<=0 or denominator<=0 or len(m[2] or "")>8:
        raise EngineError("invalid ABC note length.")
    return Fraction(n,denominator)


# Restricted SheetSage score grammar. Fail explicitly on unsupported ABC
# constructs (rather than silently changing the source clock).
_BODY = re.compile(r'\s+|"[^"\n]*"|\[([MLKQ]):([^\]]+)\]|\[V:([^\]]+)\]|\|\]|\[\||\|\||\|:|:\||\||Z\d{0,4}|(?:\^\^|__|\^|_|=)?[A-Ga-gzxy][,\']*\d{0,4}/{0,8}\d{0,4}-?')


def _abc_voice():
    return {"position":Fraction(0),"bar_start":Fraction(0),"bars":[],"notes":[],"chords":[],
            "section":"","accidentals":{},"tie":None,"started":False}


def parse_sheetsage_abc(data, *, beat_times=None, downbeat_times=None, duration=None):
    """SheetSage2 two-voice ABC subset -> canonical source-clock chart.

    Real-grid alignment accepts an exact bar-count mapping and a beat per
    quarter-clock anchor within each measure. No ambiguous auto-rescaling.
    """
    text=_text(data)
    meter="4/4"; unit=Fraction(1,8); tempo=None
    initial_meter=meter; initial_unit=unit; initial_section=""; initial_key=None; initial_signature={}
    voices={}; names={}; current="1"; section=""
    body_started=False

    def get_voice():
        if current not in voices:
            if len(voices)>=8: raise EngineError("too many ABC voices.")
            voices[current]=_abc_voice()
            voices[current]["section"]=initial_section if body_started else section
            voices[current]["meter"]=initial_meter
            voices[current]["unit"]=initial_unit
            voices[current]["signature"]=initial_signature
        return voices[current]

    def finish(v):
        if v["position"]==v["bar_start"]: return
        nominal=4*_ratio(v["meter"])
        length=v["position"]-v["bar_start"]
        if length>nominal or (v["bars"] and length!=nominal):
            raise EngineError("ABC measure length does not match its meter.")
        if len(v["bars"])>=MAX_BARS: raise EngineError("too many ABC measures.")
        v["bars"].append((v["bar_start"],v["position"],v["meter"],v["section"]))
        v["bar_start"]=v["position"];v["accidentals"]={}

    def field(kind,value):
        nonlocal meter,unit,tempo,initial_meter,initial_unit,initial_key,initial_signature
        value=value.strip()
        if kind=="M":
            if value in ("C","C|"): value="4/4" if value=="C" else "2/2"
            parsed=_ratio(value)
            if parsed>16 or int(value.split("/")[1]) not in (1,2,4,8,16,32,64):
                raise EngineError("unsupported ABC meter.")
            meter=value
            if not body_started:
                initial_meter=meter
                for voice in voices.values():
                    if not voice["started"]: voice["meter"]=meter
            else:
                v=get_voice()
                if v["bar_start"]!=v["position"]: raise EngineError("ABC meter change inside a measure.")
                v["meter"]=meter
        elif kind=="L":
            unit=_ratio(value)
            if not body_started:
                initial_unit=unit
                for voice in voices.values():
                    if not voice["started"]: voice["unit"]=unit
            else:
                get_voice()["unit"]=unit
        elif kind=="K":
            key_name,signature=_key_signature(value)
            # A leading inline key may follow a voice selector. A later
            # modulation cannot supply the missing key for earlier music.
            if initial_key is None and any(v["position"] for v in voices.values()):
                raise EngineError("ABC opening key is required before the first note or rest.")
            if not body_started or initial_key is None:
                initial_key=key_name; initial_signature=signature
                for voice in voices.values():
                    voice["signature"]=initial_signature
            else:
                v=get_voice(); v["signature"]=signature; v["accidentals"]={}
        elif kind=="Q":
            match=re.fullmatch(r"(?:(\d+/\d+)\s*=\s*)?(\d+(?:\.\d+)?)",value)
            if not match: raise EngineError("unsupported ABC tempo.")
            bpm=float(match[2])*float(4*_ratio(match[1])) if match[1] else float(match[2])
            if not 1<=bpm<=600 or (tempo is not None and bpm!=tempo):
                raise EngineError("unsupported ABC tempo change.")
            tempo=bpm

    for rawline in text.splitlines():
        line=rawline.strip()
        if not line or line.startswith("%%"):continue
        if line in ("ABC_START","ABC_END"):continue
        if line.startswith("%"):
            label=line.lstrip("%").strip()
            if re.fullmatch(r"(?:intro|verse|pre[- ]chorus|chorus|bridge|outro|interlude|instrumental|solo|refrain|post[- ]chorus|breakdown)(?:[ -]?\d+)?",label,re.I):
                section=label
                if not body_started and not (initial_key and current in voices):
                    initial_section=section
                    for voice in voices.values():
                        if voice["position"]==voice["bar_start"]:voice["section"]=section
                else:
                    # Update only voices already aligned at the same bar boundary
                    # (SheetSage interleaves voices bar-block by bar-block with % section headers).
                    target_pos=voices[current]["position"] if current in voices else None
                    for voice in voices.values():
                        if voice["position"]==voice["bar_start"] and (target_pos is None or voice["position"]==target_pos):
                            voice["section"]=section
            continue
        head=re.match(r"^([A-Za-z]):(.*)$",line)
        if head:
            kind,value=head.groups()
            if kind=="V":
                m=re.match(r"([^\s]+)(.*)",value.strip())
                if not m: raise EngineError("invalid ABC voice.")
                current=m[1]
                nm=re.search(r'\bname="([^"]+)"',m[2],re.I)
                if nm:names[current]=nm[1].lower()
                get_voice()
            elif kind in "MLKQ":field(kind,value)
            elif kind not in "XTCRNOASPZFWw": raise EngineError("unsupported ABC field.")
            continue
        body_started=True
        # Comments after music are not section declarations.
        line=line.split("%",1)[0]
        pos=0
        while pos<len(line):
            match=_BODY.match(line,pos)
            if not match:raise EngineError("unsupported ABC notation.")
            token=match[0];pos=match.end()
            if token.isspace():continue
            if match[3] is not None:
                current=match[3].strip();get_voice();continue
            if match[1] is not None:field(match[1], match[2]);continue
            v=get_voice();v["started"]=True
            if token.startswith('"'):
                if len(v["chords"])>=MAX_EVENTS:raise EngineError("too many ABC chord events.")
                v["chords"].append((v["position"],normalize_chord(token[1:-1])))
            elif token.startswith("|") or token in (":|","[|"):
                if token in ("|:",":|"):raise EngineError("ABC repeats require an unfolded source score.")
                finish(v)
            elif token.startswith("Z"):
                if v["position"]!=v["bar_start"]:raise EngineError("ABC multi-bar rest must start at a bar.")
                count=int(token[1:] or 1)
                if not 1<=count<=MAX_BARS:raise EngineError("invalid ABC multi-bar rest.")
                explicit=bool(v["chords"] and v["chords"][-1][0]==v["position"])
                for _ in range(count):
                    if not explicit:
                        v["chords"].append((v["position"],"N.C."))
                    v["position"]+=4*_ratio(v["meter"]);finish(v)
            else:
                m=re.fullmatch(r"((?:\^\^|__|\^|_|=)?[A-Ga-gzxy][,']*)(\d{0,4}/{0,8}\d{0,4})(-?)",token)
                note,length,tie=m.groups()
                length=4*v["unit"]*_note_length(length)
                start=v["position"];end=start+length
                if note[0] not in "zxy":
                    pitch,base=_abc_midi(note,v["signature"],v["accidentals"],tied=v["tie"])
                    if v["tie"] is not None:
                        prior=v["notes"][-1]
                        if prior["midi"]!=pitch or prior["end"]!=start:raise EngineError("invalid ABC tie.")
                        prior["end"]=end
                    else:
                        if len(v["notes"])>=MAX_EVENTS:raise EngineError("too many ABC note events.")
                        v["notes"].append({"start":start,"end":end,"midi":pitch})
                    v["tie"]=(pitch,base) if tie else None
                elif tie or v["tie"] is not None:raise EngineError("invalid ABC rest or tie.")
                v["position"]=end
    if tempo is None or initial_key is None:raise EngineError("ABC tempo and key are required.")
    active=[(name,v) for name,v in voices.items() if v["started"]]
    if not active:raise EngineError("ABC contains no score.")
    for _,v in active:
        finish(v)
        if v["tie"] is not None:raise EngineError("unterminated ABC tie.")
    vocal=next((v for name,v in active if names.get(name) in ("vocal","voice","vocals")),active[0][1])
    primary=next((v for _,v in active if any(c!="N.C." for _,c in v["chords"])),vocal)
    bars=primary["bars"]
    if not bars or any([b[:3] for b in v["bars"]] != [b[:3] for b in bars] for _,v in active):
        raise EngineError("ABC voices have incompatible measure grids.")
    nominal_duration=float(bars[-1][1])*60/tempo
    duration=_duration(duration if duration is not None else nominal_duration)
    beats=_grid(beat_times,duration) if beat_times is not None else []
    db=_grid(downbeat_times,duration) if downbeat_times is not None else []
    # A literal opening 3/4 before regular 4/4 is normally SheetSage's
    # 3-beat pickup encoding. An explicit source downbeat at the opening
    # pulse and one downbeat per complete measure instead disambiguate a
    # real full 3/4 measure; strict anchor validation below still applies.
    if len(bars)>1 and bars[0][2]=="3/4" and bars[1][2]=="4/4":
        source_downbeats=[time for time in db if time<duration]
        full_opening=(bars[0][1]-bars[0][0]==3 and beats and source_downbeats and
                      len(source_downbeats)==len(bars) and abs(source_downbeats[0]-beats[0])<=1e-6)
        if not full_opening:initial_meter="4/4"
    pickup=(bars[0][1]-bars[0][0]<4*_ratio(initial_meter))
    anchors=[]
    if db:
        # Downbeat at exact end is an endpoint, not a new measure.
        db=[x for x in db if x<duration]
        starts=([beats[0] if beats else 0.]+db) if pickup else db
        if len(starts)!=len(bars) or any(a>=b for a,b in zip(starts,starts[1:])):
            raise EngineError("ABC bar count does not match the source downbeats.")
        bounds=starts[1:]+[duration]
        for (qs,qe,_,_),left,right in zip(bars,starts,bounds):
            n=qe-qs
            if n.denominator!=1:raise EngineError("non-quarter source grid alignment is unsupported.")
            inside=[x for x in beats if left+1e-6<x<right-1e-6]
            if len(inside)!=n-1:
                raise EngineError("ABC beat count does not match the source grid.")
            anchors.extend((qs+j,t) for j,t in enumerate([left]+inside))
        anchors.append((bars[-1][1],duration))
    elif beats:
        beats=[beat for beat in beats if beat<duration]
        # Without source downbeats the complete pulse grid is only usable
        # if its absolute sequence covers the complete score.
        if bars[-1][1].denominator!=1 or len(beats)!=bars[-1][1]:
            raise EngineError("ABC beat count does not match the source grid.")
        anchors=[(Fraction(i),t) for i,t in enumerate(beats)]+[(bars[-1][1],duration)]
    else:
        # ABC Q:1/4 uses integer BPM, so +/-0.5 BPM rounding over a full song
        # plus one beat of intro/tail silence is normal; larger mismatches fail.
        tolerance=max(.1,60/tempo+duration*.5/tempo)
        if abs(nominal_duration-duration)>tolerance or float(bars[-1][0])*60/tempo>=duration:
            raise EngineError("ABC estimated clock does not match source duration.")
        # No measured grid: retain the model's actual tempo, not a stretched
        # song-wide grid. A small terminal mismatch is clipped/left as unknown.
        anchors=[(Fraction(i),i*60/tempo) for i in range(math.ceil(bars[-1][1]))]
        anchors.append((bars[-1][1],nominal_duration))
    if any(a[0]>=b[0] or a[1]>=b[1] for a,b in zip(anchors,anchors[1:])):
        raise EngineError("invalid ABC clock alignment.")
    clock=[p[0] for p in anchors]
    def seconds(q):
        i=max(0,min(len(anchors)-2,bisect.bisect_right(clock,q)-1))
        (a,x),(b,y)=anchors[i:i+2]
        return round(min(duration,x+float((q-a)/(b-a))*(y-x)),9)
    # Chord quotes apply until next quote (including explicit multi-bar rests).
    positions={}
    for q,chord in primary["chords"]:
        if q<bars[-1][1]:positions[q]=chord
    changes=sorted(positions.items())
    segments=[{"start":seconds(q),"end":seconds(changes[i+1][0] if i+1<len(changes) else bars[-1][1]),"chord":c,"confidence":None}
              for i,(q,c) in enumerate(changes)]
    segments=[item for item in segments if item["start"]<item["end"]]
    result_bars=[]
    for i,(qs,qe,local,section_name) in enumerate(bars):
        resolved_section=section_name or next((v["bars"][i][3] for _,v in active if v["bars"][i][3]),"")
        bar={"number":i+1,"start":seconds(qs),"section":resolved_section,"time_signature":initial_meter if i==0 and pickup else local}
        if i==0 and pickup:
            length=(qe-qs)*int(bar["time_signature"].split("/")[1])/4
            if length.denominator!=1:raise EngineError("unsupported ABC pickup length.")
            bar["pickup_beats"]=int(length)
        result_bars.append(bar)
    result_bars=_chord_overlay(segments,result_bars,duration)
    tracks={name:[{**note,"start":seconds(note["start"]),"end":seconds(note["end"])} for note in v["notes"]
                  if seconds(note["start"])<seconds(note["end"])] for name,v in active}
    vocal_name=next((name for name,v in active if v is vocal),active[0][0])
    return {"bars":result_bars,"duration":duration,"tempo":round(tempo,3),"tempo_exact":tempo,
            "key":initial_key,"time_signature":initial_meter,"beat_times":beats or [t for _,t in anchors[:-1] if t<duration],
            "downbeat_times":[bar["start"] for bar in result_bars if not bar.get("pickup_beats")],
            "melody":{"ok":True,"source":"sheetsage2 vocal","engine":"sheetsage2-refined","events":tracks[vocal_name]},
            "tracks":[{"name":names.get(name,"voice "+name),"events":track} for name,track in tracks.items()],
            "analysis_engine":{"chord_engine":"sheetsage2-refined","rhythm_engine":"aligned source grid" if beats else "sheetsage2 estimated clock",
                               "melody_engine":"sheetsage2-refined",
                               **({"sheetsage_clock":{"model_end":round(nominal_duration,9),"recording_end":duration}} if not beats and not db else {})}}

def _drum_class(pitch):
    if pitch in (35,36):return "kick"
    if pitch in (37,38,40):return "snare"
    if pitch in (41,43,45,47,48,50):return "tom"
    if pitch in (42,44,46):return "hihat"
    if pitch in (49,51,52,53,55,57,59):return "cymbal"
    return None


def parse_dettato_jsonl(data, *, bars, duration):
    """Final note_start/end records on native audio clock, never provisional.

    A final done marker and balanced note pairs are required. Unknown
    instrument tracks remain optional, never synthesized into bass or melody.
    """
    duration=_duration(duration)
    bounds=_bar_bounds(bars,duration)
    active=defaultdict(deque)
    note_count=0
    indexed={}
    seen_indices=set()
    notes=defaultdict(list)
    done=False
    drums_available=False
    for line in _text(data).splitlines():
        if not line.strip():continue
        row=_json(line)
        if not isinstance(row,dict):raise EngineError("invalid dettato record.")
        kind=row.get("type")
        if done:raise EngineError("dettato record follows completion.")
        if kind=="done":
            count=row.get("notes")
            if count is not None and (type(count) is not int or count != sum(map(len,notes.values()))):
                raise EngineError("incomplete dettato transcription.")
            drums_available=row.get("drums_available") is True
            done=True;continue
        if kind in ("progress","provisional","tuning","abc","beats","info"):continue
        if kind not in ("note_start","note_end"):
            raise EngineError("unsupported dettato record.")
        index=row.get("index")
        if index is not None and (type(index) is not int or not 0<=index<=10000000):
            raise EngineError("invalid dettato note index.")
        # Upstream enforces a minimum final note duration (30ms); the
        # physical source can end during that release. Permit at most a
        # bounded 50ms tail overshoot, not arbitrary alternate clock units.
        time=_release_time(row.get("time"),duration,.05) if kind=="note_end" else _time(row.get("time"),duration)
        if kind=="note_end" and index is not None:
            if index not in indexed:raise EngineError("unmatched dettato note ending.")
            name,pitch,start,velocity=indexed.pop(index)
            if ((row.get("pitch") is not None and row["pitch"]!=pitch) or
                    (row.get("instrument") is not None and row["instrument"]!=name) or time<=start):
                raise EngineError("invalid dettato ending.")
            notes[name].append({"start":start,"end":time,"midi":pitch,"velocity":velocity,"attack_start":start})
            continue
        pitch=row.get("pitch")
        if type(pitch) is not int or not 0<=pitch<=127:raise EngineError("invalid dettato pitch.")
        name=row.get("instrument")
        if kind=="note_end" and name is None:
            matches=[key for key,q in active.items() if key[1]==pitch and q]
            if len(matches)!=1:raise EngineError("ambiguous dettato note ending.")
            name=matches[0][0]
        if not isinstance(name,str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}",name):
            raise EngineError("invalid dettato instrument.")
        key=(name,pitch)
        if kind=="note_start":
            note_count+=1
            if note_count>MAX_EVENTS:raise EngineError("too many dettato note events.")
            velocity=row.get("velocity")
            if type(velocity) is not int or not 1<=velocity<=127 or time>=duration:
                raise EngineError("invalid dettato note onset or velocity.")
            if index is not None:
                if index in seen_indices:raise EngineError("duplicate dettato note index.")
                seen_indices.add(index)
                indexed[index]=(name,pitch,time,velocity)
            else:active[key].append((time,velocity))
        else:
            if not active[key]:raise EngineError("unmatched dettato note ending.")
            start,velocity=active[key].popleft()
            if time<=start:raise EngineError("invalid dettato note duration.")
            notes[name].append({"start":start,"end":time,"midi":pitch,"velocity":velocity,"attack_start":start})
    if not done or indexed or any(active.values()):
        raise EngineError("incomplete dettato transcription.")
    for values in notes.values():
        values.sort(key=lambda x:(x["start"],x["end"],x["midi"]))
    bass=sorted((note for name,values in notes.items() if name in ("electric_bass","acoustic_bass","fretless_bass","slap_bass","bass","synth_bass") or name.startswith(("electric_bass_","acoustic_bass_","synth_bass_","slap_bass_")) for note in values),key=lambda x:x["start"])
    vocal=sorted((note for name,values in notes.items() if name in ("voice","vocal","vocals","singing_voice") for note in values),key=lambda x:x["start"])
    drums=[]
    for note in notes.get("drums",[]):
        instrument=_drum_class(note["midi"])
        if instrument:
            drums.append({"time":note["start"],"instrument":instrument,"midi":note["midi"],"velocity":note["velocity"]})
    result=copy.deepcopy(bars)
    ends=[right for _,right in bounds]
    for bar in result:bar["bass_events"]=[]
    projected=0
    for note in bass:
        for index in range(bisect.bisect_right(ends,note["start"]),len(bounds)):
            left,right=bounds[index]
            if left>=note["end"]:break
            result[index]["bass_events"].append({**note,"start":max(left,note["start"]),"end":min(right,note["end"])})
            projected+=1
            if projected>500000:raise EngineError("transcription projection is too large.")
    drum_status={"ok":bool(notes.get("drums")) or drums_available,"engine":"dettato","source":"full mix","events":drums}
    if not drum_status["ok"]:
        drum_status["error"]="No final drum track; source-rate support or empty transcription is unverified."
    return {"bars":result,"drums":drum_status,
            "melody":{"ok":True,"engine":"dettato","source":"full mix","events":vocal},
            "tracks":[{"name":name,"events":values} for name,values in sorted(notes.items())]}


def parse_moss_lyrics(data):
    """Untimed local transcript is reference text only, not invented timing."""
    value=_text(data).strip()
    if not value or len(value)>1000000:raise EngineError("missing lyrics transcript.")
    return {"ok":True,"engine":"moss-music-8b","source":"full mix","text":value,"timing":"untimed","lines":[]}


def _grid_has_manual_edits(chart):
    """A model clock may be used only for a fresh, unedited analysis."""
    structure=chart.get("structure") or {}
    if structure.get("manual_segments") is not None:
        return True
    for bar in chart["bars"]:
        if (bar.get("lyrics_source")=="manual" or bar.get("lyrics") and bar.get("lyrics_source")!="auto"
                or any(bar.get(field) for field in ("manual","transcription_review","chord_review",
                    "evidence_history","evidence_stale","repeat_start","repeat_end","notes"))):
            return True
        # A manually corrected *non-dominant* chord need not have its flag
        # copied to the bar summary. Likewise a split grid may mark only
        # the event's source evidence stale.
        if any(isinstance(event,dict) and any(event.get(field) for field in
                ("manual","evidence_history","evidence_stale","chord_review"))
                for event in bar.get("chord_events") or []):
            return True
    return False


def _reproject_classic_bass(old_bars, new_bars, duration):
    """Preserve only complete, source-clock validated detected fragments.

    New measure boundaries split existing intervals but do not invent attacks,
    merge pitches or rebuild evidence. Return False if authority is incomplete.
    """
    if not all(isinstance(bar.get("bass_events"),list) for bar in old_bars):
        return False
    old_bounds=_bar_bounds(old_bars,duration)
    new_bounds=_bar_bounds(new_bars,duration)
    new_ends=[right for _,right in new_bounds]
    projected=[[] for _ in new_bars]
    count=0
    seen_ends={}
    for bar,(left,right) in zip(old_bars,old_bounds):
        for note in bar["bass_events"]:
            if not isinstance(note,dict):
                return False
            start,end,attack,midi=(note.get(key) for key in ("start","end","attack_start","midi"))
            if (not all(_number(value) for value in (start,end,attack)) or type(midi) is not int
                    or not 0<=midi<=127 or not 0<=attack<=start<end<=duration+.001
                    or start<left or end>right+(0.001 if right==duration else 0)):
                return False
            # Classic persists duration to millisecond precision; permit
            # only a rounded terminal release, never a shifted onset.
            end=min(end,right,duration)
            if end<=start:return False
            identity=(midi,attack)
            if start<seen_ends.get(identity,-1):
                return False
            seen_ends[identity]=end
            for index in range(bisect.bisect_right(new_ends,start),len(new_bounds)):
                lo,hi=new_bounds[index]
                if lo>=end:break
                projected[index].append({**note,"start":max(lo,start),"end":min(hi,end)})
                count+=1
                if count>500000:raise EngineError("bass grid projection is too large.")
    for bar,notes in zip(new_bars,projected):
        bar["bass_events"]=sorted(notes,key=lambda note:(note["start"],note["end"],note["midi"]))
    return True


def apply_external_engines(chart, source_path, options):
    """Return a fresh canonical analysis overlay, never mutate the input.

    Existing measured source-clock bars remain authoritative for external
    notes/drums or timed chord segments. SheetSage must agree with their
    measure boundaries; incompatible grids fail instead of silently relabeling.
    """
    selected=normalize_engine_options(options)
    if not selected:return chart
    for engine in selected_engine_ids(selected):
        if not _runner(engine):
            raise EngineError(f"{engine} is not configured. Set {RUNNERS[engine]} to an absolute local executable.")
    result=copy.deepcopy(chart)
    duration=_duration(result.get("duration"))
    _bar_bounds(result.get("bars"),duration)
    provenance=result.setdefault("analysis_engine",{})
    provenance.update(chord_engine="classic",rhythm_engine=provenance.get("tempo_beats","classic"),
                      bass_engine="classic",drum_engine="classic",melody_engine="classic",
                      lyrics_engine=provenance.get("lyrics","whisper"))
    outputs={}
    source_hash=None
    def receipt():
        nonlocal source_hash
        if source_hash is None:
            from chordpilot_cache import file_fingerprint
            try:source_hash=file_fingerprint(Path(source_path))["sha256"]
            except (OSError,RuntimeError,ValueError):
                raise EngineError("source recording unavailable for provenance.") from None
        return source_hash
    def bind_track(track,engine):
        # Source is the approved full recording, not a separable stem. A stable
        # receipt binds the exact parsed events for later audit/review only.
        track.update(source="full mix",source_content_sha256=receipt(),model=engine,
                     schema_version=1,duration=duration)
        track["fingerprint"]=hashlib.sha256(json.dumps({"engine":engine,"source":receipt(),
            "events":track.get("events",[])},sort_keys=True,separators=(",",":"),allow_nan=False).encode()).hexdigest()
    def run(engine):
        if engine not in outputs:outputs[engine]=run_local_engine(engine,source_path)
        return outputs[engine]
    chords=selected.get("chord_engine")
    if chords=="sheetsage2-refined":
        model_grid=selected.get("sheetsage_grid")=="model"
        if model_grid and _grid_has_manual_edits(result):
            raise EngineError("SheetSage model grid requires a fresh unedited analysis.")
        parsed=parse_sheetsage_abc(run(chords),beat_times=None if model_grid else result.get("beat_times") or None,
                                   downbeat_times=None if model_grid else result.get("downbeat_times") or None,duration=duration)
        old=result["bars"]
        # If source beat/downbeat timings are present, parsed clock may not
        # redefine bar ownership. Alignment must match all current starts.
        if not model_grid and (result.get("beat_times") or result.get("downbeat_times")):
            if len(old)!=len(parsed["bars"]) or any(abs(a["start"]-b["start"])>0.05 for a,b in zip(old,parsed["bars"])):
                raise EngineError("SheetSage score does not align to the existing source measures.")
            segments=[event for bar in parsed["bars"] for event in bar["chord_events"]]
            result["bars"]=_chord_overlay(segments,old,duration)
            for bar,source in zip(result["bars"],parsed["bars"]):
                bar["section"]=source["section"]
                bar["time_signature"]=source["time_signature"]
                bar.pop("pickup_beats",None)
                if "pickup_beats" in source:bar["pickup_beats"]=source["pickup_beats"]
            result["time_signature"]=parsed["time_signature"]
        else:
            # No real grid: allow the explicitly selected model's estimated
            # meter/clock. Do not remap manually entered bar cues by guessing.
            if any(bar.get("lyrics_source")=="manual" or bar.get("transcription_review") for bar in old):
                raise EngineError("SheetSage cannot replace a grid with manual bar edits.")
            for field in ("bars","tempo","tempo_exact","beat_times","downbeat_times","time_signature"):
                result[field]=parsed[field]
            provenance["rhythm_engine"]="sheetsage2 estimated clock"
            if "sheetsage_clock" in parsed["analysis_engine"]:
                provenance["sheetsage_clock"]=parsed["analysis_engine"]["sheetsage_clock"]
            if model_grid:
                provenance.update(sheetsage_grid="model",tempo_beats="sheetsage2 estimated clock",
                    bar_alignment="SheetSage model clock (estimated; not measured downbeats)",
                    rhythm_source="full mix",rhythm_selection="explicit model grid",rhythm_model="sheetsage2-refined")
                result["timing_diagnostics"]=[]
                # A classic note's source time is independent of measure
                # ownership; project validated fragments, not old bar evidence.
                if selected.get("notes_engine")!="dettato":
                    if _reproject_classic_bass(old,result["bars"],duration):
                        provenance["bass_engine"]="classic (source-time fragments reprojected onto model grid)"
                    else:
                        provenance["bass_engine"]="classic bass omitted: source-time fragment identity unavailable"
                # Old bar-based bass receipts/metadata cannot describe a
                # new grid. Notes, drums and lyric source clocks remain intact.
                result.pop("bass_transcription",None)
                provenance.pop("bass_notes",None)
            if (result.get("lyrics",{}).get("ok") and isinstance(result["lyrics"].get("lines"),list)
                    and not (model_grid and result["lyrics"].get("stale"))):
                from chordpilot_lyrics import apply_lyrics_to_bars
                apply_lyrics_to_bars(result["bars"],result["lyrics"]["lines"],duration)
        if options.get("known_key"):
            result["estimated_key"]=parsed["key"]
            if not result.get("key"):result["key"]=options["known_key"]
        else:result["key"]=parsed["key"]
        # Project named ABC sections as estimated structure, never as human
        # labels. Keep explicitly saved manual structure separate if present.
        if any(bar.get("section") for bar in result["bars"]):
            prior=result.get("structure") or {}
            if prior.get("manual_segments") is None:
                from chordpilot_structure import project_sections
                segments=[]
                for bar,(left,right) in zip(result["bars"],_bar_bounds(result["bars"],duration)):
                    label=bar.get("section") or None
                    if segments and segments[-1]["label"]==label:
                        segments[-1]["end"]=right
                    else:
                        segments.append({"id":f"sheet-{len(segments)+1}","start":left if segments else 0.,"end":right,
                                         "label":label,"role":None,"group":None,"origin":"estimated"})
                identity={k:v for k,v in (prior.get("analysis") or {}).items() if k in ("source_hash","source_fingerprint")}
                identity.setdefault("source_hash",receipt())
                result["structure"]={"version":1,"analysis":{**identity,"engine":"sheetsage2-refined","status":"estimated",
                     "diagnostics":["Section labels are pretrained model estimates."],"segments":segments},
                     "manual_segments":None,"display_mode":"mixed","stale":False}
                project_sections(result)
            else:
                from chordpilot_structure import project_sections
                project_sections(result)
        result["melody"]=parsed["melody"]
        result["melody"]["part_role"]="estimated vocal"
        bind_track(result["melody"],chords)
        result["tracks"]=parsed["tracks"]
        for track in result["tracks"]:bind_track(track,chords)
        provenance.update(chord_engine=chords,chords=chords,melody_engine=chords,key="user preset" if options.get("known_key") else "sheetsage2-refined",
                          confidence="External model estimate; no calibrated confidence. N.C. may mean no supported estimate.")
    elif chords:
        result["bars"]=parse_chord_segments(run(chords),bars=result["bars"],duration=duration)
        provenance.update(chord_engine=chords,chords=chords,
                          confidence="External model estimate; no calibrated confidence. N.C. may mean no supported estimate.")

    if selected.get("notes_engine")=="dettato" or selected.get("drum_engine")=="dettato":
        parsed=parse_dettato_jsonl(run("dettato"),bars=result["bars"],duration=duration)
        if selected.get("notes_engine")=="dettato":
            result["bars"]=parsed["bars"]
            for bar in result["bars"]:
                for key in ("bass_reference","bass_root","bass_notes"):bar.pop(key,None)
            result["melody"]=parsed["melody"]
            result["melody"]["part_role"]="estimated vocal"
            bind_track(result["melody"],"dettato")
            result["tracks"]=parsed["tracks"]
            for track in result["tracks"]:bind_track(track,"dettato")
            result["bass_transcription"]={"engine":"dettato","source":"full mix","source_content_sha256":receipt()}
            provenance.update(bass_engine="dettato",melody_engine="dettato")
        if selected.get("drum_engine")=="dettato":
            if not parsed["drums"]["ok"]:
                raise EngineError("dettato returned no final drum track. Verify source sample rate and wrapper output.")
            result["drums"]=parsed["drums"]
            bind_track(result["drums"],"dettato")
            provenance["drum_engine"]="dettato"
    if selected.get("lyrics_engine")=="moss-music-8b":
        if duration>420:raise EngineError("MOSS full-song transcription exceeds the supported 420-second source limit.")
        parsed=parse_moss_lyrics(run("moss-music-8b"))
        parsed["source_content_sha256"]=receipt()
        parsed["source_path"]=str(Path(source_path).resolve())
        result["lyrics"]=parsed
        # No old timed estimate may masquerade as untimed MOSS output.
        for bar in result["bars"]:
            if bar.get("lyrics_source")=="auto":
                for name in ("lyrics","lyrics_source","lyric_confidence"):bar.pop(name,None)
        provenance.update(lyrics_engine="moss-music-8b",lyrics="moss-music-8b")
    return result
