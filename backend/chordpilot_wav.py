"""Read source and prepared WAVs without accepting a short audio block."""
import warnings
from contextlib import nullcontext


class IncompleteWav(ValueError):
    pass


def has_iso_media_header(source):
    """Recognise a typed ISO media container even when its filename says WAV/MP3."""
    try:
        with open(source, "rb") as handle:
            header = handle.read(24)
            if header[:4] in (b"RIFF", b"RIFX", b"RF64", b"BW64") or header[4:8] != b"ftyp":
                return False
            size = int.from_bytes(header[:4], "big")
            offset = 16 if size == 1 else 8
            if size == 1:
                size = int.from_bytes(header[8:16], "big")
            # A file-type box contains a major brand and a minor version,
            # followed by zero or more four-byte compatible brands.
            return (size >= offset + 8 and (size - offset) % 4 == 0
                    and size <= handle.seek(0, 2))
    except OSError:
        return False  # Let the normal reader report missing/inaccessible sources.


def check_wav_data(stream):
    # SciPy can return a short array without an EOF warning when a recorder
    # updated the RIFF length but left the data block's original frame count.
    header = stream.read(12)
    if header[:4] not in (b"RIFF", b"RIFX") or header[8:] != b"WAVE":
        return  # Leave other containers (including RF64) to the decoder.
    order = "little" if header[:4] == b"RIFF" else "big"
    limit = min(stream.seek(0, 2), 8 + int.from_bytes(header[4:8], order))
    stream.seek(12)
    while stream.tell() + 8 <= limit:
        chunk = stream.read(8)
        size = int.from_bytes(chunk[4:], order)
        if chunk[:4] == b"data":
            if stream.tell() + size > limit:
                raise IncompleteWav("The WAV recording is truncated. Choose a complete recording.")
            return
        stream.seek(size + (size & 1), 1)


def read_complete_wav(source):
    from scipy.io import wavfile

    with nullcontext(source) if hasattr(source, "read") else open(source, "rb") as stream:
        check_wav_data(stream)
        stream.seek(0)
        try:
            with warnings.catch_warnings():
                warnings.filterwarnings("error", message="Reached EOF prematurely.*", category=wavfile.WavFileWarning)
                return wavfile.read(stream)
        except wavfile.WavFileWarning as exc:
            raise IncompleteWav("The WAV recording is truncated. Choose a complete recording.") from exc
