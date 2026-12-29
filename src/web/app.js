const {validateEngineOptions, validateMusicxmlMode, sanitizeEngineAvailability} = require('../runtime/engine-options');
const {assertRequestedStemHashes} = require("../runtime/source-identity");
const express = require("express");
const multer = require("multer");
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const { pipeline } = require("node:stream");

const { HttpError, asyncRoute } = require("./http-errors");
const { validateStudyInputs, normalizeYoutubeUrl } = require("../runtime/chordpilot-services");
const { sanitizePublicLogText } = require("./work-queue");
const { approvedOnlineCover } = require("../runtime/cover-art");
const { audioContentHash } = require("../runtime/source-identity");
const { redactLocationMetadata } = require("./storage");
const { getBuildInfo } = require("../runtime/build-info");

const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "aif", "aiff", "flac", "m4a"]);
const AUDIO_FORMAT_MESSAGE = "Upload an MP3, WAV, AIF, AIFF, FLAC, or M4A audio file.";
const CHART_EXPORT_FORMATS = new Set(["txt", "csv", "json", "musicxml", "midi", "irealpro"]);
const AUDIO_EXPORT_FORMATS = new Set(["wav", "mp3", "flac", "m4a"]);
// The disk-backed session path can handle larger charts without raising the generic JSON limit.
const DEFAULT_SESSION_UPLOAD_LIMIT_BYTES = 96 * 1024 * 1024;

function inlineFilename(name) {
  const leaf = String(name || "media").trim().split(/[\\/]/).pop();
  const clean = leaf
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-")
    .replace(/[^\x20-\x7e]+/g, "-")
    .replace(/"/g, "-");
  return !clean || clean === "." || clean === ".." ? "media" : clean;
}

// Keep guarded audio on the file descriptor that supplied its digest.
// sendFile would reopen the pathname after verification, allowing a replaced
// file to satisfy an old range URL. Unguarded media still uses Express.
async function sendVerifiedMedia(req, res, media, expected) {
  let handle, body;
  const revision = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(":");
  const changed = () => new HttpError(409, "MEDIA_CHANGED", "The selected audio track changed. Choose the current source and try again.");
  try {
    let before;
    try {
      handle = await fs.promises.open(media.path, "r");
      before = await handle.stat({bigint:true});
      if (!before.isFile() || before.size === 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER)) throw changed();
      const digest = crypto.createHash("sha256");
      for await (const chunk of handle.createReadStream({start:0, autoClose:false})) {
        if (req.aborted || res.destroyed) return;
        digest.update(chunk);
      }
      const after = await handle.stat({bigint:true});
      if (revision(before) !== revision(after) || digest.digest("hex") !== expected.toLowerCase()) throw changed();
    } catch (_) { throw changed(); }
    if (req.aborted || res.destroyed) return;

    const size = Number(before.size);
    const tag = '"sha256-' + expected.toLowerCase() + '"';
    const modified = new Date(Number(before.mtimeNs / 1000000n));
    const modifiedSeconds = Math.floor(modified.getTime() / 1000) * 1000;
    const time = value => Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
    res.set({
      "Cache-Control":"no-store", "ETag":tag,
      "Last-Modified":modified.toUTCString()
    });
    const clearVerifiedHeaders = () => {
      for (const h of ["ETag","Last-Modified","Accept-Ranges","Content-Disposition"]) res.removeHeader(h);
    };
    const match = req.get("If-Match");
    if (match && match !== "*" && !match.split(",").map(x=>x.trim()).includes(tag)) {
      return res.status(412).end();
    }
    const unmodified = time(req.get("If-Unmodified-Since"));
    if (!match && unmodified !== null && modifiedSeconds > unmodified) return res.status(412).end();
    if (req.fresh) return res.status(304).end();

    let start=0, end=size-1, partial=false;
    const ifRange=req.get("If-Range");
    const rangeTime=time(ifRange);
    const rangeAllowed=!ifRange || ifRange === tag || (rangeTime !== null && rangeTime >= modifiedSeconds);
    if (rangeAllowed && req.get("Range")?.startsWith("bytes=")) {
      const ranges=req.range(size,{combine:true});
      if (ranges === -1) {
        clearVerifiedHeaders();
        res.set("Content-Range",`bytes */${size}`);
        throw new HttpError(416,"UNSATISFIABLE_MEDIA_RANGE","Requested media range is outside the file.");
      }
      // Match Express' single-range behavior: malformed or multiple disjoint
      // byte ranges fall back to a normal response, not a multipart encoder.
      if (Array.isArray(ranges) && ranges.type === "bytes" && ranges.length === 1) {
        ({start,end}=ranges[0]);
        partial=true;
      }
    }
    try {
      if (revision(await handle.stat({bigint:true})) !== revision(before)) throw changed();
    } catch (_) {
      clearVerifiedHeaders();
      throw changed();
    }
    res.set({
      "Accept-Ranges":"bytes",
      "Content-Disposition":`inline; filename="${inlineFilename(media.name)}"`
    });
    if (partial) res.status(206).set("Content-Range",`bytes ${start}-${end}/${size}`);
    res.set("Content-Length",String(end-start+1));
    if (req.method === "HEAD") return res.end();
    body = handle.createReadStream({start,end,autoClose:false});
    const checkRevision = async () => {
      try {
        if (revision(await handle.stat({bigint:true})) !== revision(before)) throw changed();
      } catch (_) { throw changed(); }
    };
    // The same descriptor can still be overwritten in place after digest
    // verification. Check once more before sending any headers, then after
    // every read and before yielding that chunk. If a revision changes during
    // the body, abort the transfer instead of returning mixed source bytes.
    try { await checkRevision(); }
    catch (error) {
      clearVerifiedHeaders();
      res.removeHeader("Content-Length");
      res.removeHeader("Content-Range");
      throw error;
    }
    await new Promise((resolve,reject)=>{
      pipeline(body,async function* (source) {
        for await (const chunk of source) {
          if (req.aborted || res.destroyed) return;
          await checkRevision();
          yield chunk;
        }
      },res,error=>error?reject(error):resolve());
    });
  } finally {
    body?.destroy();
    if (handle && handle.fd !== -1) await handle.close().catch(()=>{});
  }
}

function fixOriginalName(name) {
  if (!name) return name;
  try {
    const fixed = Buffer.from(name, "latin1").toString("utf8");
    if (!fixed.includes("\uFFFD")) return fixed;
  } catch (_error) {}
  return name;
}

function apiError(error) {
  if (error instanceof HttpError) return error;
  if (error.code === "MEDIA_CHANGED") return new HttpError(409, error.code, error.message);
  if (error.code === "STEM_TAKE_EXISTS") return new HttpError(409, error.code, error.message);
  if (error.code === "INVALID_STUDY") return new HttpError(400, "INVALID_STUDY", error.message);
  if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
    return new HttpError(413, "FILE_TOO_LARGE", "Uploaded file is too large.");
  }
  if (error instanceof multer.MulterError) {
    return new HttpError(400, "INVALID_UPLOAD", "Upload exactly one audio file in the audio field.");
  }
  if (error.type === "entity.parse.failed") {
    return new HttpError(400, "INVALID_JSON", "Request body must be valid JSON.");
  }
  if (error.type === "entity.too.large") {
    return new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body is too large.");
  }
  if (error.code === "INVALID_MEDIA_ID") {
    return new HttpError(400, "INVALID_MEDIA_ID", "Invalid media ID.");
  }
  if (error.code === "INVALID_SESSION_ID") {
    return new HttpError(400, "INVALID_SESSION_ID", "Invalid session ID.");
  }
  if (error.code === "SESSION_IMPORT_CANCELLED") {
    return new HttpError(400, "SESSION_IMPORT_CANCELLED", "Session import cancelled.");
  }
  if (error.code === "INVALID_SESSION") {
    return new HttpError(400, "INVALID_SESSION", "Session data is invalid.");
  }
  if (error.code === "BEAT_THIS_UNAVAILABLE") {
    return new HttpError(422, error.code, "Beat This! is unavailable. Install its optional dependencies or select Onset tracking.");
  }
  if (error.code === "DEMUCS_UNAVAILABLE") {
    return new HttpError(422, error.code, "Demucs is not installed. Install it before separating stems.");
  }
  if (error.code === "INVALID_CACHE_SCOPE") {
    return new HttpError(400, "INVALID_CACHE_SCOPE", "Invalid cache scope.");
  }
  return new HttpError(500, "INTERNAL_ERROR", "An unexpected server error occurred.");
}

function removeTempFile(filePath) {
  if (!filePath) return;
  try {
    fs.rmSync(filePath, { force: true });
  } catch (_error) {
    // The request must still receive the original stable API error.
  }
}

// Multer's disk storage can leave a partial file open if the connection is
// aborted before Busboy reaches the terminating boundary. Own the writestream
// so all three upload routes have the same cancellation and cleanup behavior.
function abortableDiskStorage(makePath) {
  return {
    _handleFile(req, file, callback) {
      if (req.aborted) { callback(new Error("Upload cancelled.")); return; }
      let destination;
      try { destination = makePath(file); }
      catch (error) { callback(error); return; }
      const output = fs.createWriteStream(destination, { flags: "wx" });
      const abort = () => output.destroy(new Error("Upload cancelled."));
      req.once("aborted", abort);
      pipeline(file.stream, output, error => {
        req.removeListener("aborted", abort);
        if (error) {
          if (error.code !== "EEXIST") removeTempFile(destination);
          callback(error);
        } else callback(null, { path: destination, size: output.bytesWritten });
      });
      if (req.aborted) abort();
    },
    _removeFile(_req, file, callback) {
      if (!file.path) { callback(null);return; }
      fs.rm(file.path, { force: true }, callback);
    }
  };
}

function audioExtension(name) {
  return path.extname(String(name || "")).slice(1).toLowerCase();
}

// Browser download names are Unicode strings, unlike the ASCII-only inline
// header fallback above. Preserve song-title dots and accidentals.
function downloadTitle(value, fallback = "chordpilot-export") {
  const raw = typeof value === "string" ? value.toWellFormed() : "";
  return (raw || fallback).replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-")
    .trim().replace(/[. ]+$/, "") || fallback;
}

function exportFilename(name, format, isChartTitle = false) {
  const clean = downloadTitle(name);
  const stem = !isChartTitle && AUDIO_EXTENSIONS.has(audioExtension(clean))
    ? clean.slice(0, -path.extname(clean).length) : clean;
  return `${stem || "chordpilot-export"}.${format}`;
}

function sessionFilename(session) {
  return session?.chart?.title
    ? exportFilename(session.chart.title, "chordpilot-session.json", true)
    : exportFilename(session?.audio?.name || "chordpilot-session", "chordpilot-session.json");
}

function withoutMediaPaths(value) {
  if (Array.isArray(value)) return value.map(withoutMediaPaths);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !["path", "coverPath", "url", "coverUrl"].includes(key))
    .map(([key, child]) => [key, withoutMediaPaths(child)]));
}

function sanitizeSessionPaths(value) {
  return redactLocationMetadata(value);
}

function createWebApp({
  rendererRoot,
  storage,
  services,
  queue,
  logBroker,
  uploadLimitBytes,
  sessionUploadLimitBytes = DEFAULT_SESSION_UPLOAD_LIMIT_BYTES,
  analysisProgressIntervalMs = 30_000,
  buildInfo = getBuildInfo()
}) {
  const app = express();
  const indexPath = path.join(rendererRoot, "index.html");
  const upload = multer({
    storage: abortableDiskStorage(file=>storage.createTempPath("."+(audioExtension(file.originalname)||"part"))),
    limits: {
      // Busboy reports the limit at EOF as well; accept the exact byte cap.
      fileSize: Math.min(Number.MAX_SAFE_INTEGER, uploadLimitBytes + 1),
      files: 1, fields: 0, parts: 2
    },
    fileFilter: (_req, file, callback) => {
      const extension = audioExtension(file.originalname);
      if (!AUDIO_EXTENSIONS.has(extension)) {
        callback(new HttpError(400, "UNSUPPORTED_AUDIO_FORMAT", AUDIO_FORMAT_MESSAGE));
        return;
      }
      callback(null, true);
    }
  });

  async function downloadAudioStream(sourceStream, filename, format) {
    const media = await storage.registerStream(sourceStream, {
      name: filename,
      type: "generated",
      copy: false
    });
    return { downloadUrl: media.url, filename, format };
  }

  const sessionUpload = multer({
    storage: abortableDiskStorage(()=>storage.createTempPath(".json.part")),
    // Busboy signals truncation upon reaching fileSize, including at EOF.
    limits: { fileSize: sessionUploadLimitBytes + 1, files: 1, fields: 0, parts: 2 }
  });

  async function resolveMedia(id) {
    const media = await storage.resolveMedia(id);
    if (!media) {
      throw new HttpError(404, "MEDIA_NOT_FOUND", "Media not found.");
    }
    return media;
  }

  async function normalizeAudio(payload, media, { copy = false, kind = "source" } = {}) {
    const created = [];
    const track = { copy, onRegister: row => created.push(row) };
    try {
      const safePayload = withoutMediaPaths(payload || {});
      const source = media || payload;
      const publicMedia = await storage.normalizeMedia(source, kind, track);
      const coverSource = payload?.cover || (payload?.coverPath ? {
        path: payload.coverPath,
        name: path.basename(payload.coverPath),
        kind: "cover"
      } : null);
      const cachedCover = Boolean(coverSource?.path && /^[a-f0-9]{64}\.jpg$/i.test(path.basename(coverSource.path)));
      const cover = await storage.normalizeMedia(coverSource, "cover", cachedCover ? { ...track, copy: true } : track);
      // The metadata receipt belongs to the recording originally inspected,
      // not a later replacement while media/cover registration was pending.
      if (payload?.content_sha256 != null) {
        let matches = false;
        try {
          const stored = await storage.resolveMedia(publicMedia.id);
          matches = stored?.kind === "source" &&
            typeof payload.content_sha256 === "string" && /^[a-f0-9]{64}$/i.test(payload.content_sha256) &&
            await audioContentHash(stored.path) === payload.content_sha256.toLowerCase();
        } catch (_) { /* Do not expose a mismatched recording receipt. */ }
        if (!matches) throw new HttpError(409, "MEDIA_CHANGED", "The selected recording changed before publication. Upload or select it again.");
      }
      return {
        ...safePayload,
        ...publicMedia,
        ...(cover ? { cover } : {})
      };
    } catch (error) {
      for (const row of created) {
        try { storage.discardUnpublishedMedia(row); } catch (_) { /* Preserve the original error. */ }
      }
      throw error;
    }
  }

  async function normalizePreview(payload) {
    let created;
    try {
      const media = await storage.normalizeMedia(payload, "preview", { copy: false, onRegister: row => { created = row; } });
      if (payload?.content_sha256 != null) {
        let matches = false;
        try {
          const stored = await storage.resolveMedia(media.id);
          matches = stored?.kind === "preview" &&
            typeof payload.content_sha256 === "string" && /^[a-f0-9]{64}$/i.test(payload.content_sha256) &&
            await audioContentHash(stored.path) === payload.content_sha256.toLowerCase();
        } catch (_) { /* Do not publish a mismatched receipt. */ }
        if (!matches) throw new HttpError(409, "MEDIA_CHANGED", "The generated preview changed before publication. Render the preview again.");
      }
      return { ...withoutMediaPaths(payload || {}), ...media };
    } catch (error) {
      if (created) { try { storage.discardUnpublishedMedia(created); } catch (_) { /* Keep the actual error. */ } }
      throw error;
    }
  }

  function sessionResponse(saved) {
    return {
      id: saved.id,
      path: saved.id,
      session: saved.session,
      filename: sessionFilename(saved.session),
      downloadUrl: `/api/sessions/${saved.id}/download`
    };
  }

  async function registerExport({ outputPath, filename, format }) {
    const media = await storage.registerExisting({
      sourcePath: outputPath,
      originalName: filename,
      kind: "export",
      copy: false
    });
    return { media, response: { downloadUrl: media.url, filename, format } };
  }

  function discardUnpublished(media, res) {
    if (media && !res.headersSent) {
      try { storage.discardUnpublishedMedia(media); } catch (_) { /* preserve the response/error */ }
    }
  }

  async function beginPublicationGuard(media, expected, expectedTrackHash) {
    if (expected != null && (typeof expected !== "string" || !/^[a-f0-9]{64}$/i.test(expected))) {
      throw new HttpError(400, "INVALID_MEDIA_FINGERPRINT", "Recording fingerprint is invalid.");
    }
    const sourceError = () => media.kind === "source"
      ? new HttpError(409, "SOURCE_UNVERIFIED", "The original recording changed or is unavailable. Relink the original recording.")
      : new HttpError(409, "MEDIA_CHANGED", "The selected audio track changed. Choose the current source and try again.");
    const sameRecord = record => record?.id === media.id && record.kind === media.kind && record.path === media.path;
    const sourceHash = async () => {
      try {
        if (!sameRecord(await storage.resolveMedia(media.id))) throw sourceError();
        const hash = await audioContentHash(media.path);
        if (!sameRecord(await storage.resolveMedia(media.id))) throw sourceError();
        return hash;
      } catch (_) { throw sourceError(); }
    };
    const before = await sourceHash();
    if (expectedTrackHash != null && (typeof expectedTrackHash !== "string" || before !== expectedTrackHash.toLowerCase())) throw new HttpError(409,"MEDIA_CHANGED","The selected audio track changed. Choose the current source and try again.");
    // Pass explicit expectations through to the runtime's input guard. For
    // legacy sources, bind that guard to the same bytes as web publication.
    // Derived tracks must not be labelled as the original recording.
    return {
      expectedSourceHash: expected ?? (media.kind === "source" ? before : undefined),
      ...(expectedTrackHash == null ? {} : {expectedTrackHash:before}),
      async verify() {
        if ((expected != null && before !== String(expected).toLowerCase()) || await sourceHash() !== before) throw sourceError();
      }
    };
  }

  async function publishAnalysisChart(req, res, media, result, verify) {
    if (req.aborted || res.destroyed) return;
    const created = [];
    let committed = false;
    try {
      if (req.aborted || res.destroyed) return;
      const chart = await storage.normalizeChart(result, { copy: true, onRegister: media => created.push(media) });
      if (req.aborted || res.destroyed) return;
      await verify();
      if (req.aborted || res.destroyed) return;
      if (chart?.stems?.ok) storage.associateStudyStems(media.id, chart.stems.stems, chart.stems.extra_stems);
      committed = true;
      return chart;
    } finally {
      if (!committed) for (const media of created) discardUnpublished(media, res);
    }
  }

  app.use("/api", express.json({ limit: "10mb" }));

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, queue: queue.state() });
  });

  app.get("/api/engine-availability", asyncRoute(async (_req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json(sanitizeEngineAvailability(await services.engineAvailability()));
    } catch (_) {
      res.status(503).json({error:{code:"ENGINE_AVAILABILITY_UNAVAILABLE", message:"Optional engine configuration could not be checked."}});
    }
  }));

  app.get("/api/version", (_req, res) => {
    res.json(buildInfo);
  });

  app.get("/api/storage", asyncRoute(async (_req, res) => {
    res.json({ storage: storage.summary(), queue: queue.state() });
  }));

  app.delete("/api/storage/cache/:scope", asyncRoute(async (req, res) => {
    const state = queue.state();
    if (state.active > 0 || state.queued > 0 || state.closing) {
      throw new HttpError(409, "WORK_IN_PROGRESS", "Wait for current work to finish before clearing caches.");
    }
    const storageSummary = storage.clearCache(req.params.scope);
    res.json({ cleared: req.params.scope, storage: storageSummary, queue: queue.state() });
  }));

  app.get("/api/events", (req, res) => {
    res.status(200);
    res.set({
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream"
    });
    if (req.method === "HEAD") { res.end(); return; }

    const unsubscribe = logBroker.subscribe((message) => {
      res.write(`event: log\ndata: ${JSON.stringify(message)}\n\n`);
    });
    const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 20_000);
    heartbeat.unref?.();
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.once("close", cleanup);
    res.once("close", cleanup);
    res.flushHeaders();
  });

  app.get("/api/media/:id", asyncRoute(async (req, res) => {
    const media = await resolveMedia(req.params.id);
    const expected = req.query.sha256;
    if (expected !== undefined) {
      if (typeof expected !== "string" || !/^[a-f0-9]{64}$/i.test(expected) ||
          !["source", "stem", "preview"].includes(media.kind)) {
        throw new HttpError(400, "INVALID_MEDIA_FINGERPRINT", "Track fingerprint is invalid.");
      }
      if (media.extension && media.extension !== "bin") res.type(media.extension);
      return sendVerifiedMedia(req,res,media,expected);
    }
    if (media.extension && media.extension !== "bin") {
      res.type(media.extension);
    }
    const isHtmlExport = media.kind === "export" && media.extension === "html";
    const disposition = isHtmlExport ? "attachment" : "inline";
    await new Promise((resolve, reject) => {
      res.sendFile(media.path, {
        acceptRanges: true,
        dotfiles: "allow",
        headers: {
          "Content-Disposition": `${disposition}; filename="${inlineFilename(media.name)}"`,
          ...(isHtmlExport ? { "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox" } : {})
        }
      }, (error) => {
        if (error?.status === 416) {
          res.set("Content-Range", error.headers?.["Content-Range"] || `bytes */${media.size}`);
          reject(new HttpError(416, "UNSATISFIABLE_MEDIA_RANGE", "Requested media range is outside the file."));
        } else if (error?.status === 404 || error?.code === "ENOENT") {
          reject(new HttpError(404, "MEDIA_NOT_FOUND", "Media not found."));
        } else if (error) reject(error);
        else resolve();
      });
    });
  }));

  app.post("/api/media/upload", (req, res, next) => {
    upload.single("audio")(req, res, (error) => {
      if (error) {
        removeTempFile(req.file?.path);
        const known = error instanceof HttpError || error instanceof multer.MulterError || error?.code === "INVALID_STUDY"
          || typeof error?.code === "string";
        next(known || req.aborted ? error
          : new HttpError(400, "INVALID_UPLOAD", "Upload exactly one audio file in the audio field."));
        return;
      }
      next();
    });
  }, asyncRoute(async (req, res) => {
    if (!req.file) {
      throw new HttpError(400, "AUDIO_REQUIRED", "Upload one audio file in the audio field.");
    }
    let media, payload, normalized;
    try {
      if (req.aborted || res.destroyed) return;
      if (!req.file.size) throw new HttpError(400, "INVALID_UPLOAD", "Choose a non-empty audio file.");
      if (req.file.size > uploadLimitBytes) throw new HttpError(413, "FILE_TOO_LARGE", "Uploaded file is too large.");
      media = await storage.commitMedia({
        tempPath: req.file.path,
        originalName: fixOriginalName(req.file.originalname),
        kind: "source"
      });
      payload = typeof services.buildAudioPayload === "function"
        ? await services.buildAudioPayload(media.path)
        : {};
      if (req.aborted || res.destroyed) return;
      normalized = await normalizeAudio(payload, media, { kind: "source" });
      if (req.aborted || res.destroyed) return;
      res.json({ audio: normalized });
    } finally {
      removeTempFile(req.file.path);
      if (media && !res.headersSent) {
        try {
          storage.discardUnpublishedMedia(media);
          if (normalized?.cover && !payload?.cover?.id) storage.discardUnpublishedMedia(normalized.cover);
        } catch (_) { /* Preserve the original response or failure. */ }
      }
    }
  }));

  app.post("/api/metadata", asyncRoute(async (req, res) => {
    const id = req.body?.audio?.id;
    const media = await resolveMedia(id);
    const audio = { ...req.body.audio, ...media };
    Object.defineProperty(audio, "path", { value: media.path, enumerable: false });
    const metadata = await services.lookupAudioMetadata(audio);
    const coverUrl = approvedOnlineCover(metadata);
    res.json({ metadata: coverUrl ? {...withoutMediaPaths(metadata), coverUrl} : withoutMediaPaths(metadata) });
  }));

  app.post("/api/youtube", asyncRoute(async (req, res) => {
    let url;
    try { url = normalizeYoutubeUrl(req.body?.url); }
    catch (error) { throw new HttpError(400, "INVALID_YOUTUBE_URL", error.message); }
    if (!url) throw new HttpError(400, "INVALID_YOUTUBE_URL", "Paste a YouTube link first.");
    let downloaded, audio;
    try {
      audio = await queue.enqueue("youtube", async () => {
        if (req.aborted || res.destroyed) return null;
        downloaded = await services.downloadYoutubeAudio(url);
        if (req.aborted || res.destroyed || !downloaded) return null;
        return normalizeAudio(downloaded, null, { copy: false, kind: "source" });
      });
      if (req.aborted || res.destroyed) return;
      res.json({ audio });
    } finally {
      removeTempFile(downloaded?.path);
      if (audio && !res.headersSent) {
        discardUnpublished(audio, res);
        if (audio.cover) discardUnpublished(audio.cover, res);
      }
    }
  }));

  app.post("/api/preview", asyncRoute(async (req, res) => {
    const media = await resolveMedia(req.body?.mediaId);
    let generated, preview;
    try {
      preview = await queue.enqueue("preview", async () => {
        if (req.aborted || res.destroyed) return;
        const current = await resolveMedia(media.id);
        const guard = await beginPublicationGuard(current, req.body?.expectedSourceHash, req.body?.expectedTrackHash);
        if (req.aborted || res.destroyed) return;
        try {
          generated = await services.processAudioPreview({
            audioPath: current.path,
            semitones: req.body?.semitones,
            tempoRate: req.body?.tempoRate,
            expectedSourceHash: guard.expectedSourceHash, ...(guard.expectedTrackHash ? {expectedTrackHash:guard.expectedTrackHash} : {})
        });
      } catch (error) {
        if (error.code === "SOURCE_UNVERIFIED") throw new HttpError(409, "SOURCE_UNVERIFIED", "The original recording changed or is unavailable. Relink the original recording.");
        if (error.code === "MEDIA_CHANGED") throw error;
        // A file can disappear after dispatch. Only a missing source should
        // trigger relink. Never send local decoder paths to the browser.
        await resolveMedia(media.id);
        throw new HttpError(422, "AUDIO_PREVIEW_FAILED",
          "Could not render the audio preview. Check the recording and audio decoder, then try again.");
      }
      if (req.aborted || res.destroyed) return;
      preview = await normalizePreview(generated);
      if (!req.aborted && !res.destroyed) await guard.verify();
      return preview;
      });
      if (preview && !req.aborted && !res.destroyed) res.json({ preview });
    } finally {
      if (!generated?.id && !res.headersSent) {
        discardUnpublished(preview, res);
        if (generated?.path !== media.path) removeTempFile(generated?.path);
      }
    }
  }));

  // Capture server-owned component receipts alongside resolved paths. Verify
  // the association again after the async backend returns.
  function studyTakeRequest(mediaId, resolve, requestedTakeHashes) {
    const sourcePaths = resolve();
    const expectedTakeHashes = storage.registeredStudyTakeHashes(mediaId, sourcePaths);
    try { assertRequestedStemHashes(requestedTakeHashes, expectedTakeHashes, Object.keys(sourcePaths).filter(name => name !== "full_mix")); }
    catch (error) { throw new HttpError(409,"STALE_TAKE",error.message); }
    const verify = () => {
      const current = resolve();
      const hashes = storage.registeredStudyTakeHashes(mediaId, current);
      if (JSON.stringify([sourcePaths, expectedTakeHashes]) !== JSON.stringify([current, hashes])) {
        throw Error("The selected take changed during analysis. Prepare stems again.");
      }
    };
    return {sourcePaths, ...(Object.keys(expectedTakeHashes).length ? {expectedTakeHashes} : {}), verify};
  }

  function requestSignal(req, res) {
    const controller = new AbortController();
    const abort = () => { if (!res.writableEnded) controller.abort(); };
    if (req.aborted || res.destroyed) abort();
    else res.once("close", abort);
    return { signal: controller.signal, cleanup: () => res.off?.("close", abort) };
  }

  app.post("/api/analyze-range", asyncRoute(async (req, res) => {
    const { mediaId, sources, expectedStemIds, expectedSourceHash, start, end, options = {} } = req.body || {};
    try { validateStudyInputs(sources, start, end); } catch (error) { throw new HttpError(400, "INVALID_STUDY", error.message); }
    if (!options || typeof options !== "object" || Array.isArray(options)) throw new HttpError(400, "INVALID_STUDY", "Study settings must be an object.");
    await resolveMedia(mediaId);
    storage.resolveStudySources(mediaId, sources, expectedStemIds);
    logBroker.publish("study: queued");
    const abortState = requestSignal(req, res);
    let result;
    try {
      result = await queue.enqueue("Local Study", async () => {
        if (req.aborted || res.destroyed || abortState.signal.aborted) return;
        const media = await resolveMedia(mediaId);
        const {verify, ...take} = studyTakeRequest(mediaId, () => storage.resolveStudySources(mediaId, sources, expectedStemIds), req.body?.requestedTakeHashes);
        logBroker.publish("study: started");
        try {
          const result = await services.analyzeRange({ audioPath: media.path, ...take, start, end, options, ...(expectedSourceHash === undefined ? {} : { expectedSourceHash }), signal: abortState.signal });
          verify(); return result;
        } catch (error) {
          if (error?.code === "ABORT_ERR" && (req.aborted || res.destroyed)) return;
          if (error.code === "SOURCE_UNVERIFIED") throw new HttpError(409, "SOURCE_UNVERIFIED", "The original recording changed or is unavailable. Relink the original recording.");
          if (error.code === "MEDIA_CHANGED") throw error;
          throw new HttpError(422, "STUDY_ANALYSIS_FAILED", sanitizePublicLogText(error.message || "Selection analysis failed."));
        }
      });
    } finally { abortState.cleanup(); }
    if (!req.aborted && !res.destroyed) {
      res.json({ result: redactLocationMetadata(result) });
      logBroker.publish("study: complete");
    }
  }));

  app.post('/api/prepare-stems', asyncRoute(async (req,res) => {
    const media = await resolveMedia(req.body?.mediaId);
    if (media.kind !== "source") throw new HttpError(400, "INVALID_STUDY", "Original audio is unavailable.");
    const abortState = requestSignal(req, res);
    let stems;
    try {
      stems = await queue.enqueue('Prepare stems', async () => {
        if (req.aborted || res.destroyed || abortState.signal.aborted) return;
        const current = await resolveMedia(media.id);
        const guard = await beginPublicationGuard(current, req.body?.expectedSourceHash);
        if (req.aborted || res.destroyed || abortState.signal.aborted) return;
        let result;
        try {
          result = await services.prepareStems({audioPath:current.path, options:req.body?.options || {},expectedSourceHash:guard.expectedSourceHash, signal:abortState.signal});
        } catch (error) {
          if (error?.code === "ABORT_ERR" && (req.aborted || res.destroyed)) return;
          if (error?.code === "SOURCE_UNVERIFIED") throw new HttpError(409, "SOURCE_UNVERIFIED", "The original recording changed or is unavailable. Relink the original recording.");
          if (error instanceof HttpError || error?.code === "DEMUCS_UNAVAILABLE") throw error;
          throw new HttpError(422, "STEM_PREPARATION_FAILED", sanitizePublicLogText(error.message || "Stem preparation failed."));
        }
        const chart = await publishAnalysisChart(req, res, current, {stems:result}, guard.verify);
        return chart?.stems;
      });
    } finally { abortState.cleanup(); }
    if (!req.aborted && !res.destroyed) res.json({stems});
  }));

  app.post('/api/analyze-structure',asyncRoute(async(req,res)=>{
    const media=await resolveMedia(req.body?.mediaId);
    const abortState = requestSignal(req, res);
    let result;
    try {
      result=await queue.enqueue('Song structure',async()=>{
        if (req.aborted || res.destroyed || abortState.signal.aborted) return;
        const current = await resolveMedia(media.id);
        try{return await services.analyzeStructure({audioPath:current.path,grid:req.body?.grid,...(req.body?.expectedSourceHash === undefined ? {} : {expectedSourceHash:req.body.expectedSourceHash}), signal:abortState.signal});}
        catch(error){if (error?.code === "ABORT_ERR" && (req.aborted || res.destroyed)) return; if (error?.code === "SOURCE_UNVERIFIED") throw new HttpError(409, "SOURCE_UNVERIFIED", "The original recording changed or is unavailable. Relink the original recording."); throw new HttpError(422,'STRUCTURE_ANALYSIS_FAILED',sanitizePublicLogText(error.message || 'Structure analysis failed.'));}
      });
    } finally { abortState.cleanup(); }
    if (!req.aborted && !res.destroyed) res.json({result:redactLocationMetadata(result)});
  }));

  app.post('/api/analyze-drums', asyncRoute(async (req,res) => {
    const media = await resolveMedia(req.body?.mediaId);
    storage.resolveStudySources(media.id,['drums'],req.body?.expectedStemIds);
    const abortState = requestSignal(req, res);
    let result;
    try {
      result = await queue.enqueue('Drum transcription', async () => {
        if (req.aborted || res.destroyed || abortState.signal.aborted) return;
        const current = await resolveMedia(media.id);
        const {verify, ...take} = studyTakeRequest(media.id, () => storage.resolveStudySources(media.id,['drums'],req.body?.expectedStemIds),req.body?.requestedTakeHashes);
        try {
          const result = await services.analyzeDrums({audioPath:current.path,...take,force:req.body?.force === true,...(req.body?.expectedSourceHash === undefined ? {} : {expectedSourceHash:req.body.expectedSourceHash}), signal:abortState.signal});
          verify(); return result;
        } catch (error) {
          if (error?.code === "ABORT_ERR" && (req.aborted || res.destroyed)) return;
          if (error?.code === "SOURCE_UNVERIFIED") throw new HttpError(409, "SOURCE_UNVERIFIED", "The original recording changed or is unavailable. Relink the original recording.");
          throw new HttpError(422,'DRUM_ANALYSIS_FAILED',sanitizePublicLogText(error.message || 'Drum transcription failed.'));
        }
      });
    } finally { abortState.cleanup(); }
    if (!req.aborted && !res.destroyed) res.json({result:redactLocationMetadata(result)});
  }));

  app.post('/api/analyze-melody',asyncRoute(async(req,res)=>{
    const media=await resolveMedia(req.body?.mediaId);
    const melodySource=req.body?.melodySource==='vocals_lead'?'vocals_lead':undefined;
    storage.resolveMelodySources(media.id,melodySource,req.body?.expectedStemIds);
    const abortState = requestSignal(req, res);
    let result;
    try {
      result=await queue.enqueue('Vocal melody transcription',async()=>{
        if (req.aborted || res.destroyed || abortState.signal.aborted) return;
        const current = await resolveMedia(media.id);
        const {verify, ...take} = studyTakeRequest(media.id, () => storage.resolveMelodySources(media.id,melodySource,req.body?.expectedStemIds),req.body?.requestedTakeHashes);
        try{const result=await services.analyzeMelody({audioPath:current.path,...take,force:req.body?.force===true,language:req.body?.language,melodySource,...(req.body?.expectedSourceHash === undefined ? {} : {expectedSourceHash:req.body.expectedSourceHash}), signal:abortState.signal});verify();return result;}
        catch(error){if (error?.code === "ABORT_ERR" && (req.aborted || res.destroyed)) return; if (error?.code === "SOURCE_UNVERIFIED") throw new HttpError(409, "SOURCE_UNVERIFIED", "The original recording changed or is unavailable. Relink the original recording."); throw new HttpError(422,'MELODY_ANALYSIS_FAILED',sanitizePublicLogText(error.message || 'Melody transcription failed.'));}
      });
    } finally { abortState.cleanup(); }
    if (!req.aborted && !res.destroyed) res.json({result:redactLocationMetadata(result)});
  }));

  app.post("/api/analyze", asyncRoute(async (req, res) => {
    const mode = req.body?.mode === undefined ? "fast" : req.body.mode;
    if (mode !== "fast" && mode !== "high-quality") throw new HttpError(400, "INVALID_STUDY", "Analysis mode must be fast or high-quality.");
    const options = req.body?.options === undefined ? {} : req.body.options;
    if (!options || typeof options !== "object" || Array.isArray(options)) throw new HttpError(400, "INVALID_STUDY", "Analysis settings must be an object.");
    try { validateEngineOptions(options); } catch (error) { throw new HttpError(400,"INVALID_ENGINE",error.message); }
    const media = await resolveMedia(req.body?.mediaId);
    if (media.kind !== "source") throw new HttpError(400, "INVALID_STUDY", "Original audio is unavailable.");
    const queuedAt = Date.now();
    let startedAt;
    logBroker.publish("analysis: queued");
    const abortState = requestSignal(req, res);
    try {
      const chart = await queue.enqueue(`analysis: ${media.name}`, async () => {
        if (req.aborted || res.destroyed || abortState.signal.aborted) return;
        const current = await resolveMedia(media.id);
        const guard = await beginPublicationGuard(current, req.body?.expectedSourceHash);
        if (req.aborted || res.destroyed || abortState.signal.aborted) return;
        startedAt = Date.now();
        logBroker.publish("analysis: started");
        const progressTimer = setInterval(() => {
          const elapsedSeconds = (Date.now() - startedAt) / 1000;
          logBroker.publish(`analysis: still running (${elapsedSeconds.toFixed(1)}s elapsed)`);
        }, analysisProgressIntervalMs);
        progressTimer.unref?.();
        try {
          const result = await services.analyze({
            audioPath: current.path,
            mode,
            options,
            expectedSourceHash: guard.expectedSourceHash,
            signal: abortState.signal
          });
          // The backend derives a title from its input filename. Uploaded
          // media use private UUID filenames; restore only that fallback title.
          if (result?.title === path.parse(media.path).name) result.title = path.parse(media.name).name || "Untitled";
          return await publishAnalysisChart(req, res, current, result, guard.verify);
        } finally {
          clearInterval(progressTimer);
        }
      });
      const elapsedSeconds = (Date.now() - (startedAt || queuedAt)) / 1000;
      if (req.aborted || res.destroyed) return;
      res.json({ chart });
      logBroker.publish(`analysis: complete (${elapsedSeconds.toFixed(1)}s)`);
    } catch (error) {
      if (error?.code === "ABORT_ERR" && (req.aborted || res.destroyed)) return;
      const elapsedSeconds = (Date.now() - (startedAt || queuedAt)) / 1000;
      logBroker.publish(`analysis: failed (${elapsedSeconds.toFixed(1)}s): Analysis could not be completed.`);
      if (error?.code === "SOURCE_UNVERIFIED") throw new HttpError(409, "SOURCE_UNVERIFIED", "The original recording changed or is unavailable. Relink the original recording.");
      if (error?.code === "OPTIONAL_ENGINE_GRID") throw new HttpError(422,"OPTIONAL_ENGINE_GRID","SheetSage score and detected grid disagree. Try Beat This! on the full recording, explicitly choose SheetSage Model grid (estimated) for a new project, or select Classic.");
      if (error?.code === "OPTIONAL_ENGINE_USER") throw new HttpError(422,"OPTIONAL_ENGINE",error.message);
      if (error?.code === "OPTIONAL_ENGINE") throw new HttpError(422,"OPTIONAL_ENGINE","Optional engine failed or is not configured on the server. Select Classic or configure the local engine.");
      throw error;
    } finally {
      abortState.cleanup();
    }
  }));

  app.post("/api/sessions", asyncRoute(async (req, res) => {
    const session = sanitizeSessionPaths(req.body);
    storage.assertSessionSchema(session);
    const saved = await storage.saveSession(session, { shouldCommit: () => !req.aborted && !res.destroyed });
    if (!res.destroyed) res.json(sessionResponse(saved));
  }));

  app.get("/api/sessions", asyncRoute(async (_req, res) => {
    const sessions = storage.listSessions().map((stored) => ({
      id: stored.id,
      title: stored.title,
      audioName: stored.audioName,
      savedAt: stored.createdAt
    }));
    res.json({ sessions });
  }));

  app.get("/api/sessions/:id", asyncRoute(async (req, res) => {
    const opened = await storage.openSession(req.params.id);
    if (!opened) {
      throw new HttpError(404, "SESSION_NOT_FOUND", "Session not found.");
    }
    res.json(sessionResponse(opened));
  }));

  app.post("/api/sessions/:id/relink-stems", asyncRoute(async (req, res) => {
    await storage.relinkSavedStems(req.params.id, req.body?.mediaId, { verifyOnly: req.body?.verifyOnly === true,
      shouldCommit: () => !req.aborted && !res.destroyed });
    if (!req.aborted && !res.destroyed) res.json({ linked: true });
  }));

  app.delete("/api/sessions/:id", asyncRoute(async (req, res) => {
    if (!storage.deleteSession(req.params.id)) {
      throw new HttpError(404, "SESSION_NOT_FOUND", "Session not found.");
    }
    res.json({ deleted: true, storage: storage.summary() });
  }));

  app.get("/api/sessions/:id/download", asyncRoute(async (req, res) => {
    const session = storage.portableSession(req.params.id);
    if (!session) {
      throw new HttpError(404, "SESSION_NOT_FOUND", "Session not found.");
    }
    res.attachment(sessionFilename(session));
    res.json(session);
  }));

  app.post("/api/sessions/import", (req, res, next) => {
    sessionUpload.single("session")(req, res, (error) => {
      if (error) {
        removeTempFile(req.file?.path);
        next(new HttpError(
          error.code === "LIMIT_FILE_SIZE" ? 413 : 400,
          "INVALID_SESSION_UPLOAD",
          error.code === "LIMIT_FILE_SIZE"
            ? `Session file exceeds the ${sessionUploadLimitBytes.toLocaleString("en-US")} byte limit.`
            : "Upload exactly one session file in the session field."
        ));
        return;
      }
      next();
    });
  }, asyncRoute(async (req, res) => {
    if (!req.file) {
      throw new HttpError(400, "SESSION_REQUIRED", "Upload one session file in the session field.");
    }
    const imported = await storage.importSession(req.file.path, { sanitize: sanitizeSessionPaths,
      shouldCommit: () => !req.aborted && !res.destroyed });
    if (!res.destroyed) res.json(sessionResponse(imported));
  }));

  app.post("/api/exports/chart", (req, res, next) => {
    // A complete dense HQ chart can exceed the generic JSON limit. Reuse
    // the bounded disk-backed upload for one chart payload, not arbitrary fields.
    if (!req.is("multipart/form-data")) return next();
    sessionUpload.single("chart")(req, res, (error) => {
      if (error) {
        removeTempFile(req.file?.path);
        return next(new HttpError(error.code === "LIMIT_FILE_SIZE" ? 413 : 400,
          "INVALID_CHART_UPLOAD", error.code === "LIMIT_FILE_SIZE"
            ? "Chart file exceeds the configured session upload limit." : "Upload exactly one chart file."));
      }
      if (!req.file) return next(new HttpError(400, "CHART_REQUIRED", "Upload one chart file."));
      try {
        const payload = JSON.parse(fs.readFileSync(req.file.path, "utf8"));
        if (!payload || typeof payload !== "object" || Array.isArray(payload)
          || !payload.chart || typeof payload.chart !== "object" || Array.isArray(payload.chart)) {
          throw new Error("Invalid chart payload.");
        }
        req.body = payload;
      } catch (_error) {
        return next(new HttpError(400, "INVALID_CHART_UPLOAD", "Chart data is invalid."));
      } finally { removeTempFile(req.file.path); }
      next();
    });
  }, asyncRoute(async (req, res) => {
    if (req.aborted || res.destroyed) return;
    const format = (typeof req.body?.format === "string" ? req.body.format : "").toLowerCase();
    if (!CHART_EXPORT_FORMATS.has(format)) {
      throw new HttpError(400, "UNSUPPORTED_CHART_FORMAT", "Unsupported chart export format.");
    }
    const musicxmlMode = req.body?.musicxmlMode;
    try { validateMusicxmlMode(format, musicxmlMode); } catch (error) { throw new HttpError(400,"INVALID_SCORE_MODE",error.message); }
    const chart = req.body?.chart;
    if (!chart || typeof chart !== "object" || Array.isArray(chart)) {
      throw new HttpError(400, "INVALID_CHART_UPLOAD", "Chart data is invalid.");
    }
    const track = format === "midi" && ["bass", "drums", "melody"].includes(req.body?.chart?.midi_track)
      ? ` - ${req.body.chart.midi_track}` : "";
    const ext = format === "midi" ? "mid" : format === "irealpro" ? "html" : format;
    const filename = exportFilename(req.body?.chart?.title || "chord-chart", ext, true)
      .replace(/\.mid$/, `${track}.mid`)
      .replace(/\.html$/, format === "irealpro" ? " - iReal Pro.html" : ".html");
    const outputPath = storage.createGeneratedPath(`.part.${format}`);
    let exported;
    try {
      exported = await queue.enqueue("chart-export", async () => {
        if (req.aborted || res.destroyed) return;
        try {
          await services.exportChart({ chart: redactLocationMetadata(chart), format, outputPath, ...(musicxmlMode !== undefined ? {musicxmlMode} : {}) });
          if (req.aborted || res.destroyed) return;
          return await registerExport({ outputPath, filename, format });
        } catch (error) {
          removeTempFile(outputPath);
          throw error;
        }
      });
      if (exported && !req.aborted && !res.destroyed) res.json(exported.response);
    } finally {
      removeTempFile(outputPath);
      discardUnpublished(exported?.media, res);
    }
  }));

  app.post("/api/exports/audio", asyncRoute(async (req, res) => {
    const format = (typeof req.body?.format === "string" ? req.body.format : "").toLowerCase();
    if (!AUDIO_EXPORT_FORMATS.has(format)) {
      throw new HttpError(400, "UNSUPPORTED_AUDIO_FORMAT", "Unsupported audio export format.");
    }
    const source = await resolveMedia(req.body?.mediaId);
    const filename = exportFilename(req.body?.filename || source.name, format);
    const outputPath = storage.createGeneratedPath(`.part.${format}`);
    let exported;
    try {
      exported = await queue.enqueue("audio-export", async () => {
        if (req.aborted || res.destroyed) return;
        try {
          const current = await resolveMedia(source.id);
          const guard = await beginPublicationGuard(current, req.body?.expectedSourceHash, req.body?.expectedTrackHash);
          if (req.aborted || res.destroyed) return;
          await services.exportAudioTrack({ sourcePath: current.path, outputPath, format,
            ...(guard.expectedSourceHash === undefined ? {} : {expectedSourceHash:guard.expectedSourceHash}), ...(guard.expectedTrackHash ? {expectedTrackHash:guard.expectedTrackHash} : {}) });
          if (req.aborted || res.destroyed) return;
          exported = await registerExport({ outputPath, filename, format });
          if (!req.aborted && !res.destroyed) await guard.verify();
          return exported;
        } catch (error) {
          removeTempFile(outputPath);
          if (error?.code === "SOURCE_UNVERIFIED") throw new HttpError(409, "SOURCE_UNVERIFIED", "The original recording changed or is unavailable. Relink the original recording.");
          if (error instanceof HttpError) throw error;
          await resolveMedia(source.id);
          throw error;
        }
      });
      if (exported && !req.aborted && !res.destroyed) res.json(exported.response);
    } finally {
      removeTempFile(outputPath);
      discardUnpublished(exported?.media, res);
    }
  }));

  app.use("/api", (_req, _res, next) => {
    next(new HttpError(404, "NOT_FOUND", "API route not found."));
  });

  app.use(express.static(rendererRoot));
  app.use((_req, res, next) => {
    res.sendFile(indexPath, (error) => {
      if (error) next(error);
    });
  });

  app.use((error, _req, res, next) => {
    if (_req.aborted || res.destroyed) return;
    if (res.headersSent) return next(error);
    const stable = apiError(error);
    if (stable.status >= 500) {
      console.error("Server error:", error);
    }
    res.removeHeader("Content-Disposition");
    res.type("application/json");
    res.status(stable.status).json({ error: { code: stable.code, message: stable.message } });
  });

  return app;
}

module.exports = { createWebApp };
