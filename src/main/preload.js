const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("chordPilot", {
  engineAvailability: () => ipcRenderer.invoke("engine:availability"),
  exportSavedClick: (grouping) => ipcRenderer.invoke("chart:exportSavedClick", grouping),
  chooseAudio: () => ipcRenderer.invoke("audio:choose"),
  relinkStudySources: (previousPath, chosenPath) => ipcRenderer.invoke("audio:relinkStudySources", previousPath, chosenPath),
  downloadYoutubeAudio: (url) => ipcRenderer.invoke("audio:downloadYoutube", url),
  lookupMetadata: (audio) => ipcRenderer.invoke("audio:lookupMetadata", audio),
  processAudio: (payload) => ipcRenderer.invoke("audio:process", payload),
  exportAudioTrack: (payload) => ipcRenderer.invoke("audio:exportTrack", payload),
  showMessage: (payload) => ipcRenderer.invoke("app:message", payload),
  analyze: (audioPath, mode = "fast", options = {}, expectedSourceHash) => ipcRenderer.invoke("chart:analyze", { audioPath, mode, options, expectedSourceHash }),
  analyzeRange: (payload) => ipcRenderer.invoke("study:analyzeRange", payload),
  analyzeStructure: (payload) => ipcRenderer.invoke('structure:analyze', payload),
  analyzeDrums: (payload) => ipcRenderer.invoke("drums:analyze", payload),
  analyzeMelody: (payload) => ipcRenderer.invoke("melody:analyze", payload),
  prepareStems: (audioPath, options, expectedSourceHash) => ipcRenderer.invoke("audio:prepareStems", options || expectedSourceHash ? { audioPath, options, expectedSourceHash } : audioPath),
  copySpreadsheetChart: (payload) => ipcRenderer.invoke("clipboard:spreadsheetChart", payload),
  exportReviewedDrumVelocity: () => ipcRenderer.invoke("chart:exportReviewedDrumVelocity"),
  prepareDrumVelocityReview: () => ipcRenderer.invoke("chart:exportReviewedDrumVelocity", true),
  exportChart: (chart, format, printRequest, protectedPaths, musicxmlMode) => ipcRenderer.invoke("chart:export", { chart, format, printRequest, protectedPaths, ...(musicxmlMode !== undefined ? {musicxmlMode} : {}) }),
  exportReviewedMelodyMidi: (track, editedProjection, combinedMode, protectedPaths) => ipcRenderer.invoke("chart:exportReviewedMelodyMidi", track, editedProjection, combinedMode, protectedPaths),
  importVocalPair: () => ipcRenderer.invoke("session:importVocalPair"),
  generateVocalPair: () => ipcRenderer.invoke("session:importVocalPair", true),
  cancelVocalGeneration: () => ipcRenderer.invoke("session:cancelVocalGeneration"),
  saveSession: (session, options) => ipcRenderer.invoke("session:save", session, options),
  openSession: () => ipcRenderer.invoke("session:open"),
  openSessionPath: (sessionPath) => ipcRenderer.invoke("session:openPath", sessionPath),
  onBackendLog: (callback) => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on("backend:log", listener);
    return () => ipcRenderer.removeListener("backend:log", listener);
  }
});
