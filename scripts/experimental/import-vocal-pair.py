"""Attach a validated offline vocal pair to a new desktop session copy."""
import argparse
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
from chordpilot_vocal_pair import import_pair


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session", type=Path)
    parser.add_argument("prepared_pair_directory", type=Path)
    parser.add_argument("new_output_directory", type=Path)
    args = parser.parse_args()
    try:
        saved = import_pair(args.session.resolve(), args.prepared_pair_directory.resolve(),
                            args.new_output_directory.absolute())
    except (OSError, KeyError, AttributeError, TypeError, ValueError) as error:
        parser.exit(1, f"Vocal pair not imported: {error}\n")
    print(saved)


if __name__ == "__main__":
    main()
