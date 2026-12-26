(function installWebBridge(browserWindow) {
  if (!browserWindow || browserWindow.chordPilot) return;

  const requestJson = async (url, init = {}) => {
    const response = await fetch(url, init);
    let payload = {};
    try {
      payload = await response.json();
    } catch (_error) {
      // A malformed response is still surfaced as a normal renderer Error.
    }
    if (!response.ok) {
      throw Object.assign(new Error(payload?.error?.message || `Request failed (${response.status})`), { code: payload?.error?.code });
    }
    return payload;
  };

  const postJson = (url, payload, options = {}) => requestJson(url, {
    ...(options.signal ? {signal:options.signal}:{}),
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  function mediaId(value) {
    if (value && typeof value === "object") return value.id || value.path || "";
    return String(value || "");
  }

  function browserMedia(value) {
    if (!value || typeof value !== "object") return value;
    const id = mediaId(value);
    const cover = value.cover && typeof value.cover === "object" ? browserMedia(value.cover) : value.cover;
    const result = id ? { ...value, id, path: id } : { ...value };
    // Keep the opaque ID for API calls. The separate playback URL pins a
    // known displayed receipt, so another tab cannot silently stream a new
    // in-place replacement. Legacy media without a receipt is unchanged.
    if (result.url === `/api/media/${id}` && typeof result.content_sha256 === "string" &&
        /^[a-f0-9]{64}$/i.test(result.content_sha256)) {
      result.url += `?sha256=${result.content_sha256.toLowerCase()}`;
    }
    if (cover) {
      result.cover = cover;
      result.coverUrl = result.coverUrl || cover.url || "";
    }
    if (value.stems && typeof value.stems === "object") {
      result.stems = {
        ...value.stems,
        stems: Array.isArray(value.stems.stems) ? value.stems.stems.map(browserMedia) : value.stems.stems,
        ...(Array.isArray(value.stems.extra_stems) ? { extra_stems: value.stems.extra_stems.map(browserMedia) } : {})
      };
    }
    return result;
  }

  function browserChart(chart) {
    if (!chart || typeof chart !== "object") return chart;
    const result = { ...chart };
    if (chart.stems && typeof chart.stems === "object") {
      result.stems = {
        ...chart.stems,
        stems: Array.isArray(chart.stems.stems) ? chart.stems.stems.map(browserMedia) : chart.stems.stems,
        ...(Array.isArray(chart.stems.extra_stems) ? { extra_stems: chart.stems.extra_stems.map(browserMedia) } : {})
      };
    }
    return result;
  }

  function browserSession(result) {
    if (!result || typeof result !== "object") return result;
    const session = result.session && typeof result.session === "object" ? { ...result.session } : result.session;
    if (session?.audio) session.audio = browserMedia(session.audio);
    if (session?.audioPreview) session.audioPreview = browserMedia(session.audioPreview);
    if (session?.chart) session.chart = browserChart(session.chart);
    return { ...result, path: result.id || result.path, session };
  }

  function pickFile(accept) {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = accept;
      input.style.display = "none";
      document.body.appendChild(input);
      let settled = false;
      const finish = (file) => {
        if (settled) return;
        settled = true;
        input.remove();
        resolve(file || null);
      };
      input.addEventListener("change", () => finish(input.files?.[0]));
      input.addEventListener("cancel", () => finish(null));
      input.click();
    });
  }

  async function uploadFile(endpoint, field, file, {signal} = {}) {
    if (!file) return null;
    const body = new FormData();
    body.append(field, file, file.name || "upload");
    return requestJson(endpoint, { method: "POST", body, ...(signal ? {signal} : {}) });
  }

  async function importSessionFile(file, {signal} = {}) {
    // Compact large pretty-printed desktop saves, but let the server
    // enforce its configured upload limit rather than the old 32 MiB cap.
    const limit = 128 * 1024 * 1024;
    if (signal?.aborted) return null;
    if (file?.size >= 32 * 1024 * 1024) {
      if (file.size > limit) throw new Error("Session file is too large to import in the browser.");
      let session;
      try { session = JSON.parse(await file.text()); }
      catch (_error) { throw new Error("Session data is invalid."); }
      const root = session && typeof session === "object" && !Array.isArray(session) && session.session && typeof session.session === "object" && !Array.isArray(session.session) ? session.session : session;
      if (!root || typeof root !== "object" || Array.isArray(root) || root.app !== "ChordPilot" || root.version !== 1) {
        throw new Error("Session data is invalid.");
      }
      file = new Blob([JSON.stringify(session)], { type: "application/json" });
      session = null;
      if (file.size > limit) throw new Error("Session is too large even without formatting. Use the desktop app.");
    }
    if (signal?.aborted) return null;
    return browserSession(await uploadFile("/api/sessions/import", "session", file,{signal}));
  }

  async function downloadFrom(url, filename, current = () => true) {
    if (!current()) return false;
    const response = await fetch(url);
    if (!response.ok) {
      let payload = {};
      try { payload = await response.json(); } catch (_error) {}
      throw new Error(payload?.error?.message || `Download failed (${response.status})`);
    }
    const blob = await response.blob();
    if (!current()) return false;
    if(!filename){
      const header=response.headers?.get?.("content-disposition")||"";
      const utf=/filename\*=UTF-8''([^;]+)/i.exec(header),ascii=/filename="([^"]+)"/i.exec(header);
      try{filename=utf?decodeURIComponent(utf[1]):ascii?.[1];}catch(_){filename=ascii?.[1];}
    }
    const objectUrl = browserWindow.URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = String(filename || "chordpilot-download");
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
      browserWindow.setTimeout(() => browserWindow.URL.revokeObjectURL(objectUrl), 0);
    }
    return true;
    return true;
  }

  let eventSource;
  const logListeners = new Set();

  function closeLogSource() {
    if (!eventSource || logListeners.size) return;
    eventSource.close();
    eventSource = undefined;
  }

  function ensureLogSource() {
    if (eventSource) return eventSource;
    eventSource = new browserWindow.EventSource("/api/events");
    const deliver = (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch (_error) { return; }
      logListeners.forEach((listener) => listener(message));
    };
    eventSource.addEventListener?.("log", deliver);
    eventSource.onmessage = deliver;
    return eventSource;
  }

  browserWindow.chordPilot = {
    isWebRuntime: true,
    async engineAvailability() {
      // Filter at the public bridge as well; never retain unexpected fields.
      try {
        const response = await requestJson("/api/engine-availability", {cache:"no-store"});
        const names = ["sheetsage2-refined","chordformer","chordmini","dettato","moss-music-8b"];
        if (response?.ok !== true || !response.engines ||
            names.some(name=>!Object.hasOwn(response.engines,name)||typeof response.engines[name]!=="boolean")) throw Error();
        return {ok:true,engines:Object.fromEntries(names.map(name=>[name,response.engines[name]]))};
      } catch (_) { throw new Error("Optional engine configuration could not be checked."); }
    },
    async analyzeStructure(payload = {}, options = {}) {
      const {result}=await postJson('/api/analyze-structure',{mediaId:mediaId(payload.audioPath),grid:payload.grid,expectedSourceHash:payload.expectedSourceHash},options);
      return result;
    },

    async analyzeDrums(payload = {}, options = {}) {
      const result = await postJson('/api/analyze-drums',{mediaId:mediaId(payload.audioPath),force:payload.force === true,expectedStemIds:payload.expectedStemIds,requestedTakeHashes:payload.requestedTakeHashes,expectedSourceHash:payload.expectedSourceHash},options);
      return result.result;
    },

    async analyzeMelody(payload = {}, options = {}) {
      const {result}=await postJson('/api/analyze-melody',{mediaId:mediaId(payload.audioPath),force:payload.force===true,expectedStemIds:payload.expectedStemIds,requestedTakeHashes:payload.requestedTakeHashes,expectedSourceHash:payload.expectedSourceHash,...(payload.language?{language:payload.language}:{}),...(payload.melodySource==='vocals_lead'?{melodySource:payload.melodySource}:{})},options);
      return result;
    },
    async prepareStems(audioPath, options, expectedSourceHash, request = {}) {
      const result = await postJson('/api/prepare-stems', {
        mediaId: mediaId(audioPath),
        expectedSourceHash,
        ...(options ? { options } : {})
      },request);
      return browserChart({stems:result.stems}).stems;
    },

    async relinkSavedStems(sessionId, chosenPath, { verifyOnly = false } = {}) {
      return postJson(`/api/sessions/${encodeURIComponent(sessionId)}/relink-stems`, { mediaId: mediaId(chosenPath), ...(verifyOnly ? { verifyOnly: true } : {}) });
    },

    async analyzeRange(payload = {}, options = {}) {
      const result = await postJson("/api/analyze-range", {
        mediaId: mediaId(payload.audioPath), sources: payload.sources,
        expectedStemIds: payload.expectedStemIds, requestedTakeHashes: payload.requestedTakeHashes, expectedSourceHash: payload.expectedSourceHash,
        start: payload.start, end: payload.end, options: payload.options || {}
      }, options);
      return result.result;
    },

    async storageSummary() {
      return requestJson("/api/storage");
    },

    async deleteSession(sessionId) {
      return requestJson(`/api/sessions/${encodeURIComponent(mediaId(sessionId))}`, { method: "DELETE" });
    },

    async clearCache(scope) {
      return requestJson(`/api/storage/cache/${encodeURIComponent(String(scope || ""))}`, { method: "DELETE" });
    },

    async chooseAudio() {
      const file = await pickFile(".mp3,.wav,.aif,.aiff,.flac,.m4a");
      if (!file) return null;
      const payload = await uploadFile("/api/media/upload", "audio", file);
      return browserMedia(payload.audio);
    },

    async downloadYoutubeAudio(url) {
      const payload = await postJson("/api/youtube", { url });
      return browserMedia(payload.audio);
    },

    async lookupMetadata(audio) {
      const payload = await postJson("/api/metadata", { audio: { ...audio, id: mediaId(audio) } });
      return payload.metadata;
    },

    async processAudio(payload = {}, options = {}) {
      const result = await postJson("/api/preview", {
        mediaId: mediaId(payload.audioPath),
        semitones: payload.semitones,
        tempoRate: payload.tempoRate,
        expectedSourceHash: payload.expectedSourceHash, expectedTrackHash:payload.expectedTrackHash
      }, options);
      return browserMedia(result.preview);
    },

    async exportAudioTrack(payload = {}, current = () => true) {
      const result = await postJson("/api/exports/audio", {
        mediaId: mediaId(payload.sourcePath || payload.path),
        filename: payload.label,
        format: payload.format || "wav",
        expectedSourceHash: payload.expectedSourceHash, expectedTrackHash:payload.expectedTrackHash
      });
      if (!await downloadFrom(result.downloadUrl, result.filename, current)) return null;
      return { path: mediaIdFromUrl(result.downloadUrl), format: result.format };
    },

    async showMessage(payload = {}) {
      const text = [payload.title || "ChordPilot", payload.message || "An error occurred.", payload.detail || ""].filter(Boolean).join("\n\n");
      browserWindow.alert(text);
      return { response: 0, checkboxChecked: false };
    },

    async analyze(audioPath, mode = "fast", options = {}, expectedSourceHash, request = {}) {
      const result = await postJson("/api/analyze", { mediaId: mediaId(audioPath), mode, options, expectedSourceHash },request);
      return browserChart(result.chart);
    },

    async exportChart(chart, format, current = () => true, musicxmlMode) {
      const json = JSON.stringify({ chart, format, ...(musicxmlMode !== undefined ? {musicxmlMode} : {}) });
      const file = new Blob([json], {type: "application/json"});
      const result = file.size > 10 * 1024 * 1024
        ? await uploadFile("/api/exports/chart", "chart", file)
        : await requestJson("/api/exports/chart", {method:"POST",headers:{"Content-Type":"application/json"},body:json});
      if (!await downloadFrom(result.downloadUrl, result.filename, current)) return null;
      return { path: mediaIdFromUrl(result.downloadUrl), format: result.format };
    },

    async saveSession(session) {
      const json = JSON.stringify(session);
      const file = new Blob([json], { type: "application/json" });
      // Larger sessions use the existing bounded, disk-backed import path.
      const result = file.size > 10 * 1024 * 1024
        ? await uploadFile("/api/sessions/import", "session", file)
        : await requestJson("/api/sessions", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: json
        });
      // The server save is already committed. A browser file-transfer
      // failure must not discard the receipt or force duplicate sessions.
      try { await downloadFrom(result.downloadUrl, result.filename || "chordpilot-session.chordpilot-session.json"); }
      catch(error) { return {path:result.id,downloadError:String(error.message||"Download failed")}; }
      return { path: result.id };
    },

    async downloadSavedSession(sessionId, current = () => true) {
      return downloadFrom(`/api/sessions/${encodeURIComponent(mediaId(sessionId))}/download`, undefined, current);
    },

    async openSession() {
      const loadState = async () => {
        const [listed, storageState] = await Promise.all([
          requestJson("/api/sessions"),
          browserWindow.chordPilot.storageSummary()
        ]);
        return { sessions: listed.sessions || [], ...storageState };
      };
      const initial = await loadState();
      const selected = await browserWindow.chordPilotSessionDialog?.choose({
        ...initial,
        onRefresh: loadState,
        onImport: importSessionFile,
        onDownload: (id,current) => browserWindow.chordPilot.downloadSavedSession(id,current),
        onDelete: async (id) => {
          await browserWindow.chordPilot.deleteSession(id);
          return loadState();
        },
        onClearCache: async (scope) => {
          await browserWindow.chordPilot.clearCache(scope);
          return loadState();
        }
      });
      if (!selected) return null;
      if (typeof selected === "object") return browserSession(selected);
      return browserSession(await requestJson(`/api/sessions/${encodeURIComponent(selected)}`));
    },

    async openSessionPath(sessionPath) {
      return browserSession(await requestJson(`/api/sessions/${encodeURIComponent(mediaId(sessionPath))}`));
    },

    onBackendLog(callback) {
      if (typeof callback !== "function") return () => {};
      ensureLogSource();
      logListeners.add(callback);
      return () => {
        logListeners.delete(callback);
        closeLogSource();
      };
    }
  };

  function mediaIdFromUrl(url) {
    const match = String(url || "").match(/\/api\/media\/([^/?#]+)/);
    return match ? decodeURIComponent(match[1]) : "";
  }
})(window);
