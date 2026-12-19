from __future__ import annotations

from chordpilot_common import *
from chordpilot_analysis import analyze
from chordpilot_study import analyze_range
from chordpilot_export import export_chart, render_musicxml, render_txt

def self_test() -> dict[str, Any]:
    chart = analyze("example.wav")
    assert chart["bars"]
    xml = render_musicxml(chart)
    assert "score-partwise" in xml
    assert render_txt(chart)
    return {"ok": True, "bars": len(chart["bars"])}

def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="ChordPilot backend")
    parser.add_argument("--self-test", action="store_true")
    subparsers = parser.add_subparsers(dest="command")

    analyze_parser = subparsers.add_parser("analyze")
    analyze_parser.add_argument("audio_path")
    analyze_parser.add_argument("--mode", choices=["fast", "high-quality"], default="fast")
    analyze_parser.add_argument("--options", default="{}")

    structure_parser = subparsers.add_parser('analyze-structure')
    structure_parser.add_argument('audio_path')
    structure_parser.add_argument('--grid', default='{}')

    study_parser = subparsers.add_parser("analyze-range")
    study_parser.add_argument("audio_path")
    study_parser.add_argument("--sources", required=True)
    study_parser.add_argument("--start", type=float, required=True)
    study_parser.add_argument("--end", type=float, required=True)
    study_parser.add_argument("--options", default="{}")

    export_parser = subparsers.add_parser("export")
    export_parser.add_argument("chart_path")
    export_parser.add_argument("format")
    export_parser.add_argument("output_path")
    export_parser.add_argument('--reviewed-melody-contour',
                               help='Opt in using an independently reviewed sidecar and its original saved session.')
    export_parser.add_argument('--midi-track', choices=['all','melody'], default='all',
                               help='Track selection for reviewed contour export only.')

    drums_parser = subparsers.add_parser("analyze-drums")
    drums_parser.add_argument("stem_path")
    drums_parser.add_argument("--force", action="store_true")
    melody_parser = subparsers.add_parser('analyze-melody')
    melody_parser.add_argument('stem_path')
    melody_parser.add_argument('--force', action='store_true')
    melody_parser.add_argument('--language', default='auto')
    stems_parser = subparsers.add_parser("prepare-stems")
    stems_parser.add_argument("audio_path")
    stems_parser.add_argument("--model", default=None, help="Demucs model name (default: htdemucs_6s)")
    stems_parser.add_argument("--vocal-separator", choices=["auto", "demucs", "roformer"], default="auto",
                              help="Use RoFormer (via audio-separator) when installed before Demucs to minimize vocal bleed")
    stems_parser.add_argument("--dereverb", action="store_true",
                              help="Apply De-Reverb RoFormer to accompaniment stems after separation")

    args = parser.parse_args(argv)

    try:
        if args.self_test:
            respond(self_test())
        elif args.command == "analyze":
            respond(analyze(args.audio_path, args.mode, json.loads(args.options or "{}")))
        elif args.command == 'analyze-structure':
            from chordpilot_structure import analyze_structure
            text = sys.stdin.read(2 * 1024 * 1024 + 1) if args.grid == '-' else args.grid
            if len(text) > 2 * 1024 * 1024:
                raise ValueError('Structure grid is too large.')
            respond(analyze_structure(args.audio_path,json.loads(text)))
        elif args.command == "analyze-range":
            respond(analyze_range(args.audio_path, json.loads(args.sources), args.start, args.end, json.loads(args.options)))
        elif args.command == "export":
            if args.midi_track != 'all' and not args.reviewed_melody_contour:
                raise ValueError('--midi-track here requires --reviewed-melody-contour.')
            respond(export_chart(args.chart_path, args.format, args.output_path,
                                 reviewed_melody_contour=args.reviewed_melody_contour, midi_track=args.midi_track))
        elif args.command == "analyze-drums":
            from chordpilot_drums import analyze_drums
            respond(analyze_drums(args.stem_path, args.force))
        elif args.command == "prepare-stems":
            from chordpilot_stems import run_demucs
            stem_opts = {}
            if args.model:
                stem_opts["demucs_model"] = args.model
            if args.vocal_separator != "auto":
                stem_opts["vocal_separator"] = args.vocal_separator
            if args.dereverb:
                stem_opts["dereverb"] = True
            respond(run_demucs(Path(args.audio_path), stem_opts or None))
        elif args.command == 'analyze-melody':
            from chordpilot_melody import analyze_melody
            respond(analyze_melody(args.stem_path, args.force, args.language))
        else:
            parser.print_help(sys.stderr)
            return 2
    except Exception as exc:
        respond({"ok": False, "error": str(exc)})
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
