"""Strict chart-export chord syntax, separate from the permissive recognition parser."""
import re
from chordpilot_chords import parse_candidate_symbol, CHORD_QUALITIES

def export_candidate(symbol):
    if not isinstance(symbol, str):
        return None
    clean = re.sub(r"\s+", "", symbol).replace("♭", "b").replace("♯", "#").replace("Δ", "maj").replace("−", "-").replace("–", "-")
    parts = re.fullmatch(r"([A-Ga-g][#b]?)(.*?)(?:/([A-Ga-g][#b]?))?", clean)
    if not parts:
        return None
    _, suffix, _ = parts.groups()
    # The recognition parser intentionally simplifies some unknown qualities.
    # Gate it on named formulas and exact aliases, never a guess.
    suffix = re.sub(r"\(([#b+]\d+)\)$", r"\1", suffix)
    suffix = re.sub(r"^(?:minor|min|mi|-)(?=$|\d|add|maj|M|\()", "m", suffix, flags=re.IGNORECASE)
    if suffix.startswith("M") and not re.match(r"^M(?:aj|a7)", suffix, flags=re.IGNORECASE):
        suffix = {"M": "", "M6": "6", "M6/9": "6/9", "M69": "6/9", "M6add9": "6/9", "Madd9": "add9",
                  "M7": "maj7", "M9": "maj9", "M13": "maj13", "M7#11": "maj7#11"}.get(suffix)
        if suffix is None:
            return None
    else:
        suffix = {"mM7": "mmaj7", "mM9": "mmaj9"}.get(suffix, suffix.lower())
    suffix = {"maj": "", "major": "", "sus": "sus4",
              "69": "6/9", "m69": "m6/9", "6add9": "6/9", "m6add9": "m6/9",
              "dom7": "7", "dominant7": "7", "ma7": "maj7",
              "o": "dim", "o7": "dim7", "°": "dim", "°7": "dim7", "ø": "m7b5", "ø7": "m7b5",
              "+": "aug", "7+5": "7#5", "7(sus4)": "7sus4", "9(sus4)": "9sus4",
              "m(maj7)": "mmaj7",
              "m(maj9)": "mmaj9"}.get(suffix, suffix)
    if suffix not in CHORD_QUALITIES:
        return None
    base, _, slash = parts.groups()
    # Resolve written enharmonics for pitch generation only. The MusicXML
    # exporter keeps the original root/bass spelling; detector defaults stay unchanged.
    aliases = {"E#": "F", "B#": "C", "CB": "B", "FB": "E"}
    base = aliases.get(base.upper(), base)
    slash = aliases.get(slash.upper(), slash) if slash else ""
    candidate = parse_candidate_symbol(base + suffix + (f"/{slash}" if slash else ""))
    return candidate if candidate and candidate["quality"] == suffix else None
