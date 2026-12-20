"""Prepare estimated lead/backing from an explicitly selected combined-vocal WAV."""
import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
from chordpilot_generate_vocal_pair import prepare_pair

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("combined_vocals", type=Path)
    parser.add_argument("local_model", type=Path)
    parser.add_argument("new_directory", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(prepare_pair(args.combined_vocals, args.local_model, args.new_directory), indent=2))
    except (OSError, ValueError, ImportError, RuntimeError) as exc:
        parser.exit(1, str(exc) + "\n")


if __name__ == "__main__":
    main()
