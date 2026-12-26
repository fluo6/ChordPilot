// Only names cross IPC/HTTP. Runners and checkpoints are configured by the host.
const ENGINE_CHOICES = Object.freeze({
  chord_engine: ['classic', 'sheetsage2-refined', 'chordformer', 'chordmini'],
  notes_engine: ['classic', 'dettato'],
  drum_engine: ['classic', 'dettato'],
  lyrics_engine: ['whisper', 'faster-whisper', 'moss-music-8b']
});
const OPTIONAL_ENGINES = Object.freeze(["sheetsage2-refined","chordformer","chordmini","dettato","moss-music-8b"]);
function validateEngineOptions(options) {
  for (const [slot, choices] of Object.entries(ENGINE_CHOICES)) {
    if (options && Object.hasOwn(options, slot) && !choices.includes(options[slot])) {
      throw new Error('Choose a supported optional engine.');
    }
  }
  if (options && Object.hasOwn(options, "sheetsage_grid") &&
      (!["measured", "model"].includes(options.sheetsage_grid) ||
       (options.sheetsage_grid === "model" && options.chord_engine !== "sheetsage2-refined"))) {
    throw new Error("Choose a supported SheetSage grid; model clock requires SheetSage.");
  }
}
function validateMusicxmlMode(format, mode) {
  if (mode === undefined) return;
  if (format !== 'musicxml' || !['chords','lead-sheet','full-score'].includes(mode)) {
    throw new Error('Choose a supported MusicXML mode.');
  }
}
function sanitizeEngineAvailability(payload) {
  const flags = payload?.engines;
  if (payload?.ok !== true || !flags || typeof flags !== "object" || Array.isArray(flags) ||
      OPTIONAL_ENGINES.some(engine => !Object.hasOwn(flags, engine) || typeof flags[engine] !== "boolean")) {
    throw new Error("Optional engine configuration could not be checked.");
  }
  return {ok:true, engines:Object.fromEntries(OPTIONAL_ENGINES.map(engine=>[engine,flags[engine]]))};
}
module.exports = {validateEngineOptions, validateMusicxmlMode, sanitizeEngineAvailability};
