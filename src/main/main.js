const {validateMusicxmlMode, sanitizeEngineAvailability} = require('../runtime/engine-options');
const { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, clipboard, shell } = require("electron");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createChordPilotServices, pathToFileUrl, safeFileName, shouldShowBackendLog, writeFileAtomicallySync, chartInputPaths, assertExportDestination } = require("../runtime/chordpilot-services");
const { createYoutubeSetup } = require("./youtube-setup");
const { createSessionFiles } = require("./session-files");

const isDev = !app.isPackaged;
const appRoot = app.isPackaged ? path.join(process.resourcesPath, "app") : path.join(__dirname, "..", "..");
const backendScript = path.join(appRoot, "backend", "chordpilot.py");
const appIconPath = path.join(appRoot, "src", "assets", "icon.png");

let mainWindow;
let services;
const activeWindow = () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined);

ipcMain.handle("chart:exportSavedClick", async (_event, grouping) => {
  if (!["saved", "dotted-quarter"].includes(grouping)) throw new Error("Select a click grouping.");
  const input = await dialog.showOpenDialog(activeWindow(), {
    title: "Choose the saved ChordPilot session for this click guide",
    filters: [{ name: "ChordPilot sessions", extensions: ["json"] }],
    properties: ["openFile"]
  });
  if (input.canceled || !input.filePaths?.[0]) return null;
  const sessionPath = input.filePaths[0];
  const output = await dialog.showSaveDialog(activeWindow(), {
    title: "Save click guide alongside your MIDI",
    defaultPath: path.join(path.dirname(sessionPath), path.basename(sessionPath).replace(/(?:\.chordpilot-session)?\.json$/i, "") + " - Click.wav"),
    filters: [{ name: "WAV", extensions: ["wav"] }]
  });
  if (output.canceled || !output.filePath) return null;
  return services.exportSavedClick({ sessionPath, outputPath: output.filePath, grouping });
});

function createWindow() {
  nativeTheme.themeSource = "dark";
  Menu.setApplicationMenu(null);
  const indexPath = path.join(appRoot, "src", "renderer", "index.html");
  const appIndexUrl = pathToFileUrl(indexPath);
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 680,
    autoHideMenuBar: true,
    backgroundColor: "#0e1014",
    darkTheme: true,
    icon: appIconPath,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWindow.webContents?.setWindowOpenHandler?.(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell?.openExternal?.(url)?.catch?.(() => {});
    return { action: "deny" };
  });
  mainWindow.webContents?.on?.("will-navigate", (event, url) => {
    if (url !== appIndexUrl) event.preventDefault();
  });
  mainWindow.on?.("closed", () => {
    mainWindow = null;
  });
  mainWindow.loadFile(indexPath);
  if (isDev) mainWindow.webContents.openDevTools({ mode: "detach" });
}

function getBackendCandidates() {
  const bundledExe = process.platform === "win32"
    ? path.join(process.resourcesPath || appRoot, "backend", "chordpilot.exe")
    : path.join(process.resourcesPath || appRoot, "backend", "chordpilot");
  const candidates = [];
  if (process.env.CHORDPILOT_PYTHON) {
    candidates.push({
      command: process.env.CHORDPILOT_PYTHON,
      prefix: [backendScript],
      env: process.env.CHORDPILOT_PYTHONHOME ? pythonEnv(process.env.CHORDPILOT_PYTHONHOME) : backendEnv(process.env)
    });
  }
  if (fs.existsSync(bundledExe)) candidates.push({ command: bundledExe, prefix: [] });
  if (process.platform === "win32") {
    const qgisRoot = path.join(process.env.ProgramFiles || "C:\\Program Files", "QGIS 3.42.1");
    const qgisPython = path.join(qgisRoot, "bin", "python.exe");
    const qgisPythonHome = path.join(qgisRoot, "apps", "Python312");
    if (fs.existsSync(qgisPython) && fs.existsSync(qgisPythonHome)) {
      candidates.push({ command: qgisPython, prefix: [backendScript], env: pythonEnv(qgisPythonHome) });
    }
    candidates.push({ command: "py", prefix: ["-3", backendScript] });
    candidates.push({ command: "python", prefix: [backendScript] });
    candidates.push({ command: "python3", prefix: [backendScript] });
  } else {
    if (process.platform === "darwin") {
      candidates.push({ command: "/opt/homebrew/bin/python3", prefix: [backendScript] });
      candidates.push({ command: "/usr/local/bin/python3", prefix: [backendScript] });
    }
    candidates.push({ command: "python3", prefix: [backendScript] });
    candidates.push({ command: "python", prefix: [backendScript] });
  }
  return candidates;
}

function getBundledFfmpegPath() {
  const packageBinary = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const candidates = [
    path.join(appRoot, "node_modules", "ffmpeg-static", packageBinary),
    path.join(appRoot, "node_modules", "ffmpeg-static", "ffmpeg.exe"),
    path.join(appRoot, "node_modules", "ffmpeg-static", "ffmpeg"),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"] : [])
  ];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  try {
    const requiredPath = require("ffmpeg-static");
    if (requiredPath && fs.existsSync(requiredPath)) return requiredPath;
  } catch (_error) {
    // The packaged app can still run if ffmpeg is on PATH.
  }
  return "";
}

function getYtDlpPath() {
  const binaryName = process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
  const candidates = [
    path.join(appRoot, "Tools", binaryName),
    path.join(process.resourcesPath || appRoot, "Tools", binaryName),
    path.join(process.cwd(), "Tools", binaryName),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin/yt-dlp", "/usr/local/bin/yt-dlp"] : []),
    binaryName
  ];
  return candidates.find((candidate) => candidate === binaryName || fs.existsSync(candidate)) || binaryName;
}

function getYtDlpFfmpegLocation() {
  const localTools = [
    path.join(appRoot, "Tools"),
    path.join(process.resourcesPath || appRoot, "Tools"),
    path.join(process.cwd(), "Tools")
  ];
  const ffmpegName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  for (const toolsDir of localTools) if (fs.existsSync(path.join(toolsDir, ffmpegName))) return toolsDir;
  const ffmpegPath = getBundledFfmpegPath();
  return ffmpegPath && fs.existsSync(ffmpegPath) ? path.dirname(ffmpegPath) : "";
}

function pythonEnv(pythonHome) {
  return {
    ...process.env,
    PYTHONHOME: pythonHome,
    PYTHONPATH: "",
    CHORDPILOT_FFMPEG: getBundledFfmpegPath() || process.env.CHORDPILOT_FFMPEG || ""
  };
}

function backendEnv(baseEnv) {
  return {
    ...baseEnv,
    CHORDPILOT_FFMPEG: getBundledFfmpegPath() || baseEnv.CHORDPILOT_FFMPEG || ""
  };
}

function emitBackendLog(message) {
  if (!shouldShowBackendLog(message)) return;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("backend:log", message);
}

const chosenAudio = new WeakMap();
ipcMain.handle("audio:choose", async (event) => {
  // The chooser and metadata extraction can both finish out of order. A
  // later invocation (including cancellation) supersedes the earlier one.
  // Starting another project selection supersedes a pending session read,
  // even if this chooser is subsequently cancelled.
  sessionFiles.supersedeOpen();
  const selection = {};
  chosenAudio.set(event.sender, selection);
  const result = await dialog.showOpenDialog(activeWindow(), {
    title: "Choose an audio file",
    properties: ["openFile"],
    filters: [
      { name: "Audio", extensions: ["mp3", "wav", "aif", "aiff", "flac", "m4a"] },
      { name: "All Files", extensions: ["*"] }
    ]
  });
  if (chosenAudio.get(event.sender) !== selection) return null;
  if (result.canceled || !result.filePaths.length) {
    chosenAudio.delete(event.sender);
    return null;
  }
  let audio;
  try {
    audio = await services.buildAudioPayload(result.filePaths[0]);
  } catch (error) {
    if (chosenAudio.get(event.sender) !== selection) return null;
    chosenAudio.delete(event.sender);
    throw error;
  }
  if (chosenAudio.get(event.sender) !== selection) return null;
  selection.path = audio.path;
  selection.hash = audio.content_sha256;
  return audio;
});

ipcMain.handle("audio:relinkStudySources", async (event, previousPath, chosenPath) => {
  const selection = chosenAudio.get(event.sender);
  if (!chosenPath || selection?.path !== chosenPath || selection.pending) return false;
  selection.pending = true;
  const current = () => chosenAudio.get(event.sender) === selection;
  try {
    return await services.verifyRelinkStudySources(previousPath, chosenPath, selection.hash, {shouldCommit: current});
  } finally {
    if (current()) chosenAudio.delete(event.sender);
  }
});

ipcMain.handle("audio:downloadYoutube", async (event, url) => {
  chosenAudio.delete(event?.sender);
  sessionFiles.supersedeOpen();
  return services.downloadYoutubeAudio(url);
});
ipcMain.handle("audio:process", async (_event, payload) => services.processAudioPreview(payload || {}));

ipcMain.handle("app:message", async (_event, payload) => dialog.showMessageBox(activeWindow(), {
  type: payload?.type || "error",
  title: String(payload?.title || "ChordPilot"),
  message: String(payload?.message || "An error occurred."),
  detail: String(payload?.detail || ""),
  buttons: ["OK"],
  defaultId: 0,
  cancelId: 0
}));

ipcMain.handle("audio:exportTrack", async (_event, payload) => {
  const safePayload = payload && typeof payload === "object" ? payload : {};
  const sourcePath = String(safePayload.sourcePath || safePayload.path || "");
  const label = safeFileName(safePayload.label || path.basename(sourcePath, path.extname(sourcePath)), "audio-track");
  const result = await dialog.showSaveDialog(activeWindow(), {
    title: `Export ${label}`,
    defaultPath: path.join(os.homedir(), "Desktop", `${label}.wav`),
    filters: [
      { name: "WAV audio", extensions: ["wav"] },
      { name: "MP3 audio", extensions: ["mp3"] },
      { name: "FLAC audio", extensions: ["flac"] },
      { name: "M4A audio", extensions: ["m4a"] }
    ]
  });
  if (result.canceled || !result.filePath) return null;
  const format = path.extname(result.filePath).slice(1).toLowerCase() || "wav";
  assertExportDestination(result.filePath, safePayload.protectedPaths);
  return services.exportAudioTrack({ sourcePath, outputPath: result.filePath, format, expectedSourceHash:safePayload.expectedSourceHash, expectedTrackHash:safePayload.expectedTrackHash,
    ...(Array.isArray(safePayload.protectedPaths) ? { protectedPaths: safePayload.protectedPaths } : {}) });
});

ipcMain.handle("audio:lookupMetadata", async (_event, audio) => services.lookupAudioMetadata(audio || {}));

ipcMain.handle("engine:availability", async () => {
  try { return sanitizeEngineAvailability(await services.engineAvailability()); }
  catch (_) { throw new Error("Optional engine configuration could not be checked."); }
});

ipcMain.handle("chart:analyze", async (_event, payload) => {
  const safePayload = payload && typeof payload === "object" ? payload : {};
  const audioPath = typeof payload === "string" ? payload : safePayload.audioPath;
  const mode = typeof payload === "string" ? "fast" : safePayload.mode || "fast";
  const options = typeof payload === "string" ? {} : safePayload.options || {};
  return services.analyze({ audioPath, mode, options, expectedSourceHash: safePayload.expectedSourceHash });
});

ipcMain.handle("study:analyzeRange", async (_event, payload) => {
  const { audioPath, sources, start, end, options, expectedStemPaths, expectedSourceHash, requestedTakeHashes } = payload || {};
  const sourcePaths = services.resolveStudySourcePaths(audioPath, sources, expectedStemPaths);
  return services.analyzeRange({ audioPath, sourcePaths, start, end, options, expectedSourceHash, requestedTakeHashes, verifyRegisteredSources: true });
});

ipcMain.handle('drums:analyze', async (_event, payload) => services.analyzeDrums({audioPath:payload?.audioPath,force:payload?.force === true,expectedStemPaths:payload?.expectedStemPaths,requestedTakeHashes:payload?.requestedTakeHashes,expectedSourceHash:payload?.expectedSourceHash}));
ipcMain.handle('melody:analyze', async (_event,payload)=>services.analyzeMelody({audioPath:payload?.audioPath,force:payload?.force===true,language:payload?.language,melodySource:payload?.melodySource,expectedStemPaths:payload?.expectedStemPaths,requestedTakeHashes:payload?.requestedTakeHashes,expectedSourceHash:payload?.expectedSourceHash}));
ipcMain.handle('structure:analyze',async(_event,payload)=>services.analyzeStructure({audioPath:payload?.audioPath,grid:payload?.grid,expectedSourceHash:payload?.expectedSourceHash}));
ipcMain.handle('audio:prepareStems', async (_event, payload) => {
  if (typeof payload === 'string') return services.prepareStems({audioPath: payload});
  return services.prepareStems({audioPath: payload?.audioPath, options: payload?.options || {}, expectedSourceHash:payload?.expectedSourceHash});
});

ipcMain.handle('clipboard:spreadsheetChart', (_event, payload) => {
  if (typeof payload?.text !== 'string' || typeof payload?.html !== 'string' ||
      Buffer.byteLength(payload.text, 'utf8') + Buffer.byteLength(payload.html, 'utf8') > 20 * 1024 * 1024)
    throw Error('The spreadsheet clipboard payload is invalid or too large.');
  if (payload.html) clipboard.write({text:payload.text,html:payload.html});
  else clipboard.writeText(payload.text);
  return true;
});

ipcMain.handle("chart:export", async (_event, payload) => {
  const { chart, format } = payload || {};
  const extensions = { txt: "txt", csv: "csv", json: "json", musicxml: "musicxml", midi: "mid", irealpro: "html", pdf: "pdf" };
  if (!chart || typeof chart !== "object" || !Object.hasOwn(extensions, format)) throw new Error("Unsupported chart export format.");
  validateMusicxmlMode(format, payload.musicxmlMode);
  const extension = extensions[format];
  const track = format === "midi" && ["bass", "drums", "melody"].includes(chart.midi_track)
    ? ` - ${chart.midi_track}` : format === "irealpro" ? " - iReal Pro" : "";
  const label = format === "irealpro" ? "iReal Pro HTML" : format.toUpperCase();
  const result = await dialog.showSaveDialog(activeWindow(), {
    title: `Export ${label}`,
    defaultPath: path.join(os.homedir(), "Desktop", `${safeFileName(chart.title, "chord-chart")}${track}.${extension}`),
    filters: [{ name: label, extensions: [extension] }]
  });
  if (result.canceled || !result.filePath) return null;
  const protectedPaths = [...chartInputPaths(chart), ...(Array.isArray(payload.protectedPaths) ? payload.protectedPaths : [])];
  assertExportDestination(result.filePath, protectedPaths);
  if (format === 'pdf') {
    // The PDF is a render of the live window, rather than serialized chart data.
    // The save dialog and print operation are both asynchronous.
    const token = payload.printRequest;
    const stillCurrent = async () => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      if (typeof token !== 'string' || !token || token.length > 100) return false;
      try {
        return await mainWindow.webContents.executeJavaScript(
          `Boolean(window.chordPilotPrintScope?.(${JSON.stringify(token)}))`) === true;
      } catch (_) { return false; }
    };
    if (!await stillCurrent()) return null;
    const pdf = await mainWindow.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true });
    if (!await stillCurrent()) return null;
    assertExportDestination(result.filePath, protectedPaths);
    writeFileAtomicallySync(result.filePath, pdf, () => assertExportDestination(result.filePath, protectedPaths));
    return { ok: true, path: result.filePath, format };
  }
  return services.exportChart({ chart, format, outputPath: result.filePath, ...(payload.musicxmlMode !== undefined ? {musicxmlMode:payload.musicxmlMode} : {}), ...(protectedPaths.length ? { protectedPaths } : {}) });
});

async function chooseVocalPairInputs(generate) {
  const source = await dialog.showOpenDialog(activeWindow(), {
    title: "Choose the original saved session with the prepared vocals",
    properties: ["openFile"],
    filters: [{ name: "JSON", extensions: ["json"] }],
  });
  if (source.canceled || !source.filePaths?.length) return null;
  const pair = await dialog.showOpenDialog(activeWindow(), generate ? {
    title: "Choose the existing local Karaoke 2 ONNX file (no download)",
    properties: ["openFile"],
    filters: [{ name: "ONNX", extensions: ["onnx"] }],
  } : {
    title: "Choose the prepared vocal pair folder (the parent of stems)",
    properties: ["openDirectory"],
  });
  if (pair.canceled || !pair.filePaths?.length) return null;
  const sessionPath = source.filePaths[0];
  const safe = path.basename(sessionPath).replace(/(?:\.chordpilot-session)?\.json$/i, "");
  const folder = await dialog.showSaveDialog(activeWindow(), {
    title: "Name a new folder for the session copy",
    buttonLabel: "Create copy",
    defaultPath: path.join(path.dirname(sessionPath), safe + " - Isolated Vocals"),
  });
  if (folder.canceled || !folder.filePath) return null;
  return { sessionPath, pairPath: pair.filePaths[0], newDirectory: folder.filePath };
}

let vocalGeneration;
ipcMain.handle("session:importVocalPair", async (event, localGeneration) => {
  if (localGeneration !== true) {
    const input = await chooseVocalPairInputs(false);
    return input ? services.importVocalPair({ sessionPath: input.sessionPath,
      pairDirectory: input.pairPath, newDirectory: input.newDirectory }) : null;
  }
  if (vocalGeneration) throw new Error("A vocal pair generation is already running.");
  const job = { sender: event.sender, cancelled: false };
  vocalGeneration = job;
  let directory;
  try {
    const input = await chooseVocalPairInputs(true);
    if (!input || job.cancelled) return null;
    directory = await fs.promises.mkdtemp(path.join(app.getPath("temp"), "chordpilot-vocal-job-"));
    if (job.cancelled) return null;
    job.cancelFile = path.join(directory, "cancel");
    const result = await services.generateVocalPair({ sessionPath: input.sessionPath,
      checkpointPath: input.pairPath, newDirectory: input.newDirectory, cancelFile: job.cancelFile });
    return result?.cancelled ? null : result;
  } finally {
    vocalGeneration = null;
    if (directory) await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
});

ipcMain.handle("session:cancelVocalGeneration", (event) => {
  const job = vocalGeneration;
  if (!job || (job.sender !== event.sender && !job.sender?.isDestroyed?.())) return false;
  // The marker belongs to this job, not the renderer or the output folder.
  if (job.cancelFile) { try { fs.writeFileSync(job.cancelFile, ""); } catch (_) {} }
  job.cancelled = true;
  return true;
});

ipcMain.handle("chart:exportReviewedDrumVelocity", async (_event, prepareTemplate) => {
  async function chooseJson(title) {
    const selection = await dialog.showOpenDialog(activeWindow(), {
      title,
      properties: ["openFile"],
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    return selection.canceled ? null : selection.filePaths[0];
  }
  const sessionPath = await chooseJson("Choose the original saved ChordPilot session");
  if (!sessionPath) return null;
  const title = path.basename(sessionPath).replace(/(?:\.chordpilot-session)?\.json$/i, "");
  if (prepareTemplate === true) {
    const output = await dialog.showSaveDialog(activeWindow(), {
      title: "Save a new drum velocity review template",
      defaultPath: path.join(path.dirname(sessionPath), title + " - Drum Velocity Review.json"),
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (output.canceled || !output.filePath) return null;
    return services.prepareDrumVelocityReview({ sessionPath, outputPath: output.filePath });
  }
  const reviewPath = await chooseJson("Choose the matching drum velocity review JSON");
  if (!reviewPath) return null;
  const output = await dialog.showSaveDialog(activeWindow(), {
    title: "Save a new MIDI with reviewed drum velocities",
    defaultPath: path.join(path.dirname(sessionPath), title + " - Reviewed Drum Velocity.mid"),
    filters: [{ name: "MIDI", extensions: ["mid"] }],
  });
  if (output.canceled || !output.filePath) return null;
  return services.exportReviewedDrumVelocity({ sessionPath, reviewPath, outputPath: output.filePath });
});

ipcMain.handle("chart:exportReviewedMelodyMidi", async (_event, track, editedProjection, combinedMode, protectedPaths) => {
  if (!["melody", "all"].includes(track)) throw Error("Choose lead melody or all detected tracks.");
  if (combinedMode != null && (!["tracks", "with-accompaniment"].includes(combinedMode) || track !== "all")) {
    throw Error("Combined review needs all tracks from the matching saved session.");
  }
  const chooseJson = async (title) => {
    const result = await dialog.showOpenDialog(activeWindow(), {
      title, properties: ["openFile"], filters: [{ name: "JSON", extensions: ["json"] }]
    });
    return result.canceled ? undefined : result.filePaths[0];
  };
  const sessionPath = await chooseJson(editedProjection ? "Choose the saved session that the contour was reviewed against" : "Choose the original saved ChordPilot session");
  if (!sessionPath) return null;
  const contourPath = await chooseJson("Choose the reviewed pitch-bend contour for that session");
  if (!contourPath) return null;
  const drumReviewPath = combinedMode ? await chooseJson("Choose the reviewed drum velocities for that same session") : undefined;
  if (combinedMode && !drumReviewPath) return null;
  const base = path.basename(sessionPath).replace(/(?:\.chordpilot-session)?\.json$/i, "");
  const result = await dialog.showSaveDialog(activeWindow(), {
    title: combinedMode ? "Export MIDI with reviewed bends and drum velocities" : "Export MIDI with reviewed pitch bends",
    defaultPath: path.join(path.dirname(sessionPath), base + (combinedMode ? " - combined reviews.mid" : " - reviewed bends.mid")),
    filters: [{ name: "MIDI", extensions: combinedMode ? ["mid"] : ["mid", "midi"] }]
  });
  if (result.canceled || !result.filePath) return null;
  return services.exportReviewedMelodyMidi({ sessionPath, contourPath, outputPath: result.filePath, track, editedProjection, protectedPaths,
    ...(combinedMode ? { drumReviewPath, generatedAccompaniment: combinedMode === "with-accompaniment" } : {}) });
});

const sessionFiles = createSessionFiles({
  dialog,
  getWindow: activeWindow,
  getServices: () => services,
  preferencesPath: path.join(app.getPath("userData"), "session-preferences.json"),
  fallbackFolder: path.join(os.homedir(), "Desktop")
});
ipcMain.handle("session:save", (_event, session, options) => sessionFiles.save(session, options));
ipcMain.handle("session:open", (event) => {
  chosenAudio.delete(event?.sender);
  return sessionFiles.open();
});
ipcMain.handle("session:openPath", (event, sessionPath) => {
  chosenAudio.delete(event?.sender);
  return sessionFiles.openPath(sessionPath);
});

app.whenReady().then(() => {
  const userData = app.getPath("userData");
  const youtubeSetup = createYoutubeSetup({
    toolsDir: path.join(userData, "Tools"),
    candidates: {
      ytDlp: [process.env.CHORDPILOT_YTDLP, getYtDlpPath()].filter(Boolean),
      ffmpeg: [process.env.CHORDPILOT_FFMPEG, path.join(appRoot, "Tools", "ffmpeg.exe"), path.join(process.resourcesPath || appRoot, "Tools", "ffmpeg.exe"), getBundledFfmpegPath(), "ffmpeg"].filter(Boolean),
      deno: process.platform === "darwin" ? ["/opt/homebrew/bin/deno", "/usr/local/bin/deno"] : [],
      node: process.platform === "darwin" ? ["/opt/homebrew/bin/node", "/usr/local/bin/node"] : []
    },
    emitLog: emitBackendLog
  });
  services = createChordPilotServices({
    appRoot,
    backendScript,
    tempDir: app.getPath("temp"),
    coverDir: path.join(userData, "covers"),
    importDir: path.join(userData, "youtube-audio"),
    previewDir: app.getPath("temp"),
    pythonCandidates: getBackendCandidates(),
    ffmpegPath: getBundledFfmpegPath() || "ffmpeg",
    ytDlpPath: getYtDlpPath(),
    ytDlpFfmpegLocation: getYtDlpFfmpegLocation(),
    ensureYoutubeTools: () => youtubeSetup.ensureReady(async (missing) => {
      const win = activeWindow();
      if (!win) return false;
      const result = await dialog.showMessageBox(win, {
        type: "question",
        title: "Set up YouTube downloads",
        message: "Download and install the required YouTube tools?",
        detail: `${missing.map((name) => `• ${name}`).join("\n")}\n\nChordPilot will download these tools from their official GitHub releases into your ChordPilot user folder. No administrator access is needed. Once setup finishes, your YouTube link will continue automatically.`,
        buttons: ["Download & Install", "Cancel"],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      });
      return result.response === 0;
    }),
    env: backendEnv(process.env),
    toUrl: pathToFileUrl,
    emitLog: emitBackendLog
  });
  createWindow();
});

app.on("before-quit", () => {
  if (vocalGeneration?.cancelFile) {
    try { fs.writeFileSync(vocalGeneration.cancelFile, ""); } catch (_) {}
  }
  if (vocalGeneration) vocalGeneration.cancelled = true;
  services?.cleanup();
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
