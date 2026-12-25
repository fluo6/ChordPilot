const fs = require("node:fs");
const path = require("node:path");
const { safeFileName } = require("../runtime/chordpilot-services");

function createSessionFiles({ dialog, getWindow, getServices, preferencesPath, fallbackFolder }) {
  const filters = [
    { name: "ChordPilot Session", extensions: ["chordpilot-session.json", "json"] },
    { name: "JSON", extensions: ["json"] }
  ];
  let lastFolder;
  let openRequest = 0;
  const approvedPaths = new Set();
  const pathKey = value => {
    const resolved = path.resolve(value);
    return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
  };
  try {
    const prefs = JSON.parse(fs.readFileSync(preferencesPath, "utf8"));
    lastFolder = prefs.lastSessionFolder;
    if (Array.isArray(prefs.approvedSessionPaths)) {
      for (const entry of prefs.approvedSessionPaths) {
        if (typeof entry === "string" && entry) approvedPaths.add(pathKey(entry));
      }
    }
  } catch (_) {}

  function folder() {
    try { if (lastFolder && fs.statSync(lastFolder).isDirectory()) return lastFolder; } catch (_) {}
    return fallbackFolder;
  }

  function persistPreferences() {
    try {
      fs.mkdirSync(path.dirname(preferencesPath), { recursive: true });
      fs.writeFileSync(preferencesPath, JSON.stringify({
        lastSessionFolder: lastFolder,
        approvedSessionPaths: [...approvedPaths].slice(-100)
      }), "utf8");
    } catch (error) {
      console.warn("Could not remember the session folder:", error.message);
    }
  }

  function rememberFolder(file) {
    lastFolder = path.dirname(file);
    approvedPaths.add(pathKey(file));
    persistPreferences();
  }

  async function save(session, rawOptions) {
    const options = rawOptions && typeof rawOptions === "object" ? rawOptions : {};
    const requestedPath = !options.saveAs && typeof options.path === "string" && options.path ? options.path : null;
    let file = requestedPath && approvedPaths.has(pathKey(requestedPath)) ? requestedPath : null;
    if (!file) {
      const title = session?.chart?.title || session?.audio?.name || "chordpilot-session";
      const result = await dialog.showSaveDialog(getWindow(), {
        title: options.saveAs ? "Save ChordPilot Session As" : "Save ChordPilot Session",
        defaultPath: path.join(folder(), `${safeFileName(title, "chordpilot-session")}.chordpilot-session.json`),
        filters
      });
      if (result.canceled || !result.filePath) return null;
      file = result.filePath;
    }
    const saved = await getServices().writeSessionFile(file, session);
    rememberFolder(file);
    return saved;
  }

  async function open() {
    const request = ++openRequest;
    const result = await dialog.showOpenDialog(getWindow(), {
      title: "Open ChordPilot Session",
      defaultPath: folder(),
      properties: ["openFile"],
      filters: [...filters, { name: "All Files", extensions: ["*"] }]
    });
    return result.canceled || !result.filePaths?.length || request !== openRequest
      ? null : readCurrent(result.filePaths[0], request);
  }

  async function readCurrent(file, request) {
    if (typeof file !== "string" || !file.trim()) return null;
    const current = () => request === openRequest;
    const result = await getServices().readSessionFile(file, { shouldCommit: current });
    if (result && current()) {
      approvedPaths.add(pathKey(file));
      return result;
    }
    return null;
  }

  function openPath(file) {
    return readCurrent(file, ++openRequest);
  }

  return { save, open, openPath, supersedeOpen: () => { openRequest += 1; } };
}

module.exports = { createSessionFiles };
