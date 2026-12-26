// Only names cross IPC/HTTP. Runners and checkpoints are configured by the host.
const ENGINE_CHOICES = Object.freeze({
  chord_engine: ['classic', 'sheetsage2-refined', 'chordformer', 'chordmini'],
  notes_engine: ['classic', 'dettato'],
  drum_engine: ['classic', 'dettato'],
  lyrics_engine: ['whisper', 'faster-whisper', 'moss-music-8b']
});
function validateEngineOptions(options) {
  for (const [slot, choices] of Object.entries(ENGINE_CHOICES)) {
    if (options && Object.hasOwn(options, slot) && !choices.includes(options[slot])) {
      throw new Error('Choose a supported optional engine.');
    }
  }
}
function validateMusicxmlMode(format, mode) {
  if (mode === undefined) return;
  if (format !== 'musicxml' || !['chords','lead-sheet','full-score'].includes(mode)) {
    throw new Error('Choose a supported MusicXML mode.');
  }
}
module.exports = {validateEngineOptions, validateMusicxmlMode};
