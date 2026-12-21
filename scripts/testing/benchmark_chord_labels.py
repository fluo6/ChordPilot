"""Strict evaluation labels. Never use the recognizer's best-effort suffix fallback."""
import re
from chordpilot_common import CHORD_QUALITIES

# Canonical quality names come from the recognizer. These other spellings are
# exact aliases, not guesses about the sound of an unsupported chord.
ALIASES = {'maj': '', 'maj6': '6', 'mi': 'm', 'ma7': 'maj7', 'dom7': '7', 'dominant7': '7',
           '+': 'aug', 'o': 'dim', 'o7': 'dim7', '°': 'dim', '°7': 'dim7',
           'ø': 'm7b5', 'ø7': 'm7b5', 'sus': 'sus4', '69': '6/9',
           '6add9': '6/9', 'm69': 'm6/9', 'm6add9': 'm6/9'}
PITCH = {'C': 0, 'D': 2, 'E': 4, 'F': 5, 'G': 7, 'A': 9, 'B': 11}


def pitch(note):
    return (PITCH[note[0].upper()] + {'': 0, '#': 1, '##': 2, 'b': -1, 'bb': -2}[note[1:]]) % 12


def signature(symbol):
    """Return root/quality/sounding bass, or None for an unrepresented symbol."""
    if not isinstance(symbol, str):
        return None
    clean = symbol.strip().replace('♭', 'b').replace('♯', '#')
    match = re.fullmatch(r'([A-Ga-g](?:#{1,2}|b{1,2})?)(.*?)(?:/([A-Ga-g](?:#{1,2}|b{1,2})?))?', clean)
    if not match:
        return None
    root, q, bass = match.groups()
    # Preserve case where it distinguishes major from minor.
    if q.startswith('M') and not q.lower().startswith(('major', 'maj', 'minor', 'min')):
        tail = q[1:]
        q = tail if tail in {'', '6', '6/9', '69', '6add9', 'add9'} else 'maj' + tail
    q = q.replace('Δ', 'maj')
    q = re.sub(r'^m(?:M(7|9)|\(maj(7|9)\))$', lambda m: 'mmaj' + (m[1] or m[2]), q)
    q = re.sub(r'\(([#b+]\d+|sus4)\)$', r'\1', q).replace('+5', '#5').lower()
    q = re.sub(r'^(?:minor|min|-)', 'm', q)
    q = re.sub(r'^major', 'maj', q)
    q = ALIASES.get(q, q)
    if q not in CHORD_QUALITIES:
        return None
    return pitch(root), q, pitch(bass or root)


def expected(symbol):
    parsed = signature(symbol)
    if parsed is None:
        raise ValueError(f'Unsupported reference chord: {symbol!r}')
    return parsed
