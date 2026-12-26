from __future__ import annotations

from chordpilot_common import *
from chordpilot_analysis import analyze
from chordpilot_study import analyze_range
from chordpilot_export import export_chart, render_musicxml, render_txt
from chordpilot_engines import ENGINE_CHOICES, EngineError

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
    subparsers.add_parser("engine-availability", help="Report local runner configuration flags only.")

    analyze_parser = subparsers.add_parser("analyze")
    analyze_parser.add_argument("audio_path")
    analyze_parser.add_argument("--mode", choices=["fast", "high-quality"], default="fast")
    analyze_parser.add_argument("--options", default="{}")
    for slot, choices in ENGINE_CHOICES.items():
        analyze_parser.add_argument("--" + slot.replace("_", "-"), choices=(*choices, "faster-whisper") if slot == "lyrics_engine" else choices)

    analyze_parser.add_argument("--sheetsage-grid", choices=("measured","model"))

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
    export_parser.add_argument("--musicxml-mode", choices=["chords", "lead-sheet", "full-score"], default="chords")
    export_parser.add_argument('--reviewed-melody-contour',
                               help='Opt in using an independently reviewed sidecar and its original saved session.')
    export_parser.add_argument('--edited-midi-projection', help='Edited track payload from the desktop renderer.')
    export_parser.add_argument('--reviewed-drum-velocities', help='Optional reviewed drum JSON for the same saved session in a combined contour MIDI.')
    export_parser.add_argument('--midi-track', choices=['all','melody'], default='all',
                               help='Track selection for reviewed contour export only.')

    export_parser.add_argument('--protected-path', action='append', default=[], help='Additional current project input path never to overwrite.')
    export_parser.add_argument('--generated-accompaniment', action='store_true', help='Add saved chord symbols as generated piano in the combined reviewed MIDI.')

    velocity_parser = subparsers.add_parser("export-reviewed-drum-velocity", help="Apply separately reviewed velocities to a saved session.")
    velocity_parser.add_argument("session_path")
    velocity_parser.add_argument("review_path")
    velocity_parser.add_argument("output_path")

    template_parser = subparsers.add_parser("prepare-drum-velocity-review", help="Prepare a blank review for saved drum attacks.")
    template_parser.add_argument("session_path")
    template_parser.add_argument("output_path")

    pair_parser = subparsers.add_parser("import-vocal-pair", help="Copy a saved session with a verified local vocal pair.")
    for field in ("session_path", "pair_root", "new_directory"):
        pair_parser.add_argument(field)

    generate_pair_parser = subparsers.add_parser("generate-vocal-pair", help="Create an experimental session copy using local Karaoke 2 weights.")
    for field in ("session_path", "checkpoint_path", "new_directory"):
        generate_pair_parser.add_argument(field)
    generate_pair_parser.add_argument("--cancel-file", type=Path, help=argparse.SUPPRESS)

    drums_parser = subparsers.add_parser("analyze-drums")
    drums_parser.add_argument("stem_path")
    drums_parser.add_argument("--force", action="store_true")
    click_parser = subparsers.add_parser("export-saved-click", help="Separate source-time click WAV from a saved session.")
    click_parser.add_argument("session_path")
    click_parser.add_argument("output_path")
    click_parser.add_argument("--grouping", choices=["saved", "dotted-quarter"], required=True)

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
        elif args.command == "engine-availability":
            from chordpilot_engines import engine_availability
            respond({"ok": True, "engines": engine_availability()})
        elif args.command == "analyze":
            options = json.loads(args.options or "{}")
            if not isinstance(options, dict):
                raise ValueError("Analysis settings must be an object.")
            for slot in ENGINE_CHOICES:
                if getattr(args, slot) is not None:
                    options[slot] = getattr(args, slot)
            if args.sheetsage_grid is not None:
                options["sheetsage_grid"]=args.sheetsage_grid
            if args.lyrics_engine == "moss-music-8b":
                options["lyrics_enabled"] = True
            respond(analyze(args.audio_path, args.mode, options))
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
                                 reviewed_melody_contour=args.reviewed_melody_contour, midi_track=args.midi_track,
                                 edited_midi_projection=args.edited_midi_projection,
                                 reviewed_drum_velocities=args.reviewed_drum_velocities,
                                 generated_accompaniment=args.generated_accompaniment, protected_paths=args.protected_path,
                                 musicxml_mode=args.musicxml_mode))
        elif args.command == "import-vocal-pair":
            from chordpilot_vocal_pair import import_pair
            source, pair, output = map(Path, (args.session_path, args.pair_root, args.new_directory))
            saved = import_pair(source.resolve(), pair.resolve(), output.absolute())
            respond({"ok": True, "path": str(saved)})
        elif args.command == "generate-vocal-pair":
            from chordpilot_vocal_pair import VocalGenerationCancelled, generate_pair_for_session
            source, model, output = map(Path, (args.session_path, args.checkpoint_path, args.new_directory))
            try:
                saved = generate_pair_for_session(source.resolve(), model.resolve(), output.absolute(), cancel_file=args.cancel_file)
            except VocalGenerationCancelled:
                respond({"ok": True, "cancelled": True})
            else:
                respond({"ok": True, "path": str(saved)})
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
        elif args.command == "prepare-drum-velocity-review":
            from chordpilot_drum_velocity import make_drum_velocity_template
            session, output = Path(args.session_path), Path(args.output_path)
            if output.suffix.lower() != ".json":
                raise ValueError("Choose a new .json review template file.")
            raw = session.read_bytes()
            template = make_drum_velocity_template(raw)
            receipts = {session: export_receipt(raw)}
            publish_new_export(output, (json.dumps(template, indent=2) + "\n").encode("utf-8"), lambda: verify_export_receipts(receipts))
            respond({"ok": True, "output": str(output), "eligible_attacks": len(template["hits"]),
                     "excluded_ambiguous_attacks": template["excluded_ambiguous_attacks"]})
        elif args.command == "export-reviewed-drum-velocity":
            from chordpilot_drum_velocity import reviewed_drum_midi
            source, evidence, output = map(Path, (args.session_path, args.review_path, args.output_path))
            if output.suffix.lower() != ".mid":
                raise ValueError("Choose a new .mid output file.")
            raw, reviewed = source.read_bytes(), evidence.read_bytes()
            payload, count = reviewed_drum_midi(raw, json.loads(reviewed.decode("utf8")))
            receipts = {source: export_receipt(raw), evidence: export_receipt(reviewed)}
            publish_new_export(output, payload, lambda: verify_export_receipts(receipts))
            respond({"ok": True, "output": str(output), "reviewed_attacks": count})
        elif args.command == "export-saved-click":
            from chordpilot_saved_click import render_saved_click
            source, output = Path(args.session_path), Path(args.output_path)
            if output.suffix.lower() != ".wav":
                raise ValueError("Click guide output must be a new .wav file.")
            raw = source.read_bytes()
            session = json.loads(raw.decode("utf-8-sig"))
            if not isinstance(session, dict) or not isinstance(session.get("chart"), dict):
                raise ValueError("A ChordPilot saved session with a chart is required.")
            payload = render_saved_click(session["chart"], args.grouping)
            publish_new_export(output, payload, lambda: verify_export_receipts({source: export_receipt(raw)}))
            respond({"ok": True, "output": str(output), "grouping": args.grouping})
        else:
            parser.print_help(sys.stderr)
            return 2
    except EngineError as exc:
        respond({"ok": False, "error": str(exc), "error_code": "OPTIONAL_ENGINE"})
        return 1
    except Exception as exc:
        respond({"ok": False, "error": str(exc)})
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
