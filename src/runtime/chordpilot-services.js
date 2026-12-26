const {validateEngineOptions, validateMusicxmlMode, sanitizeEngineAvailability} = require('./engine-options');
const crypto = require("node:crypto");
const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { withStemManifest, preferredRows, combinedVocalLane, isolatedLeadLane, markLyricSourceReview } = require("../renderer/stem-manifest");
const { StringDecoder } = require("node:string_decoder");

const { usableLeadFile, completePcmWav } = require("./vocal-source");
const { markContradictoryStructureSource, savedSourceHash, audioContentHash, savedStemHash, captureComponentRevisions, assertRequestedStemHashes, verifyStemContent, markChangedStemReviews } = require("./source-identity");
const { approvedOnlineCover } = require("./cover-art");
const { sessionSchemaError } = require("./session-schema");

function pathToFileUrl(filePath) {
  return pathToFileURL(path.resolve(String(filePath || ""))).href;
}

function pathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}

function renameWithWindowsRetry(source, destination) {
  const attempts = process.platform === "win32" ? 4 : 1;
  for (let i = 0; i < attempts; i++) {
    try {
      fs.renameSync(source, destination);
      return;
    } catch (error) {
      if (i + 1 >= attempts || !["EPERM", "EBUSY", "EACCES"].includes(error?.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (i + 1));
    }
  }
}

function safeRemoveSync(target, options = {}) {
  try {
    fs.rmSync(target, { force: true, maxRetries: 5, retryDelay: 50, ...options });
  } catch (_) { /* Best-effort cleanup on Windows transient locks. */ }
}

// Keep desktop saves in invocation order even when an earlier session is much larger.
function writeFileAtomicallySync(destination, data, beforePublish = () => {}) {
  const temporaryPath = path.join(path.dirname(destination), `.chordpilot-${crypto.randomUUID()}.part`);
  const handle = fs.openSync(temporaryPath, "wx");
  try {
    try {
      fs.writeFileSync(handle, data);
    } finally {
      fs.closeSync(handle);
    }
    beforePublish();
    renameWithWindowsRetry(temporaryPath, destination);
  } catch (error) {
    safeRemoveSync(temporaryPath);
    throw error;
  }
}

function sameFilePath(left, right) {
  const normalize = (value) => {
    try { return fs.realpathSync.native(value); } catch { return path.resolve(value); }
  };
  // A different path can still identify the same file through a hard link.
  try {
    const a = fs.statSync(left, { bigint: true }), b = fs.statSync(right, { bigint: true });
    if (a.ino !== 0n && a.ino === b.ino && a.dev === b.dev) return true;
  } catch { /* The destination need not exist yet. */ }
  const a = normalize(left), b = normalize(right);
  return process.platform === "win32" || process.platform === "darwin"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function chartInputPaths(chart) {
  const rows = [chart?.stems?.stems, chart?.stems?.extra_stems]
    .flatMap(value => Array.isArray(value) ? value : []);
  return [chart?.source_path, chart?.lyrics?.source_path, ...rows.map(row => row?.path)]
    .filter(value => typeof value === "string" && value);
}

function assertExportDestination(destination, protectedPaths = []) {
  if (!Array.isArray(protectedPaths)) return;
  if (protectedPaths.some(value => typeof value === "string" && value && sameFilePath(value, destination))) {
    throw new Error("Choose a different destination instead of overwriting a project source or saved session.");
  }
}

const downloadPercentRegex = /\[download\]\s+([0-9]+(?:\.[0-9]+)?)%/;

// Cached paths may become unavailable after a session opens or is relinked.
function readableAudioFile(filePath) {
  if (typeof filePath !== "string" || !filePath) return false;
  try {
    const file = fs.statSync(filePath);
    if (!file.isFile() || file.size === 0) return false;
    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch { return false; }
}

function validateStudyInputs(sources, start, end) {
  if (!Array.isArray(sources) || !sources.length || sources.some((name) => !["full_mix", "bass", "other", "vocals", "drums"].includes(name))) {
    throw new Error("Select at least one available audio source.");
  }
  if (sources.includes("full_mix") && sources.length > 1) throw new Error("Full Mix cannot be combined with individual stems.");
  if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < .05 - 1e-9) {
    throw new Error("Select at least 0.05 seconds with valid start and end times.");
  }
  return [...new Set(sources)];
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, number));
}

function chainAtempo(rate) {
  const parts = [];
  let remaining = Math.max(0.25, Math.min(4, Number(rate) || 1));
  while (remaining > 2) {
    parts.push("atempo=2");
    remaining /= 2;
  }
  while (remaining < 0.5) {
    parts.push("atempo=0.5");
    remaining /= 0.5;
  }
  parts.push(`atempo=${remaining.toFixed(6)}`);
  return parts;
}

function buildAudioPreviewFilter(semitones, tempoRate) {
  const pitchFactor = Math.pow(2, semitones / 12);
  const filters = [];
  if (Math.abs(semitones) > 0.001) {
    filters.push("aresample=48000");
    filters.push(`asetrate=${(48000 * pitchFactor).toFixed(3)}`);
    filters.push("aresample=48000");
    filters.push(...chainAtempo(tempoRate / pitchFactor));
  } else {
    filters.push(...chainAtempo(tempoRate));
  }
  return filters.join(",");
}

function safeFileName(value, fallback = "audio") {
  let clean = String(value || fallback)
    .replace(/[\x00-\x1f<>:"/\\|?*]+/g, "-")
    .trim()
    .replace(/[. ]+$/, "");
  if (!clean || clean === "." || clean === "..") return fallback;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(clean)) clean = `_${clean}`;
  return clean;
}

function normalizeYoutubeUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value) {
    return "";
  }

  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("Only YouTube links are supported.");
    }
    const host = url.hostname.toLowerCase();
    const isYoutubeHost =
      host === "youtube.com" ||
      host.endsWith(".youtube.com") ||
      host === "youtu.be";
    if (!isYoutubeHost) {
      throw new Error("Only YouTube links are supported.");
    }
    if (host === "youtu.be") {
      const id = url.pathname.replace(/^\/+|\/+$/g, "");
      return id
        ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`
        : value;
    }
    const videoId = url.searchParams.get("v");
    return videoId
      ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
      : value;
  } catch (error) {
    if (error.message === "Only YouTube links are supported.") {
      throw error;
    }
    throw new Error("Enter a valid YouTube link.");
  }
}

function shouldShowBackendLog(message) {
  return ![
    "Error in sitecustomize",
    "PermissionError: [WinError 5] Access is denied: 'C:\\Users\\fujial\\AppData\\Local\\Microsoft\\WindowsApps'",
  ].some((noise) => String(message).includes(noise));
}

function audioExportArgsForExtension(extension) {
  if (extension === "mp3") {
    return ["-codec:a", "libmp3lame", "-b:a", "192k"];
  }
  if (extension === "flac") {
    return ["-codec:a", "flac"];
  }
  if (extension === "m4a") {
    return ["-codec:a", "aac", "-b:a", "192k"];
  }
  return ["-codec:a", "pcm_s16le", "-ar", "48000"];
}

function cleanMetadataSearchText(value) {
  return String(value || "")
    .trim()
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function musicBrainzQuery(audio = {}) {
  return [
    cleanMetadataSearchText(audio.title || audio.name),
    cleanMetadataSearchText(audio.artist),
  ]
    .filter(Boolean)
    .join(" ");
}

function decodeFfmetadataValue(value) {
  return String(value || "")
    .replace(/\\n/g, "\n")
    .replace(/\\([\\=;#])/g, "$1")
    .trim();
}

function parseYtDlpProgress(line) {
  const match = downloadPercentRegex.exec(line);
  if (match) {
    return `youtube: downloading ${Number.parseFloat(match[1]).toFixed(1)}%`;
  }
  if (
    line.includes("[ExtractAudio]") ||
    line.includes("[EmbedThumbnail]") ||
    line.includes("[Metadata]") ||
    line.includes("Deleting original file") ||
    line.includes("[download] Destination:")
  ) {
    return `youtube: ${line.trim()}`;
  }
  return "";
}

function firstUsefulLine(...chunks) {
  for (const chunk of chunks) {
    for (const line of String(chunk || "").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) {
        return trimmed;
      }
    }
  }
  return "No details were returned.";
}

function createChordPilotServices({
  appRoot,
  backendScript,
  tempDir,
  coverDir,
  importDir,
  previewDir,
  pythonCandidates,
  ffmpegPath,
  ytDlpPath,
  env,
  toUrl,
  emitLog,
  spawnImpl,
  httpsGet,
  ytDlpFfmpegLocation,
  ensureYoutubeTools,
}) {
  const spawn = spawnImpl || require("node:child_process").spawn;
  const configuredEnv = { ...(env || process.env) };
  let youtubeToolsReady = false;
  const makeUrl = toUrl || pathToFileUrl;
  const log = emitLog || (() => {});
  const get = httpsGet || https.get;
  const previews = new Set();
  const activeChildren = new Set();
  function terminateChild(child) {
    activeChildren.delete(child);
    try {
      if (process.platform === "win32" && Number.isInteger(child?.pid) && child.pid > 0) {
        require("node:child_process").spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 3000 });
      } else {
        child?.kill?.("SIGTERM");
      }
    } catch (_) {}
  }
  function trackSpawn(command, args, options) {
    const child = spawn(command, args, options);
    if (child && typeof child.once === "function") {
      activeChildren.add(child);
      const untrack = () => activeChildren.delete(child);
      child.once("exit", untrack);
      child.once("close", untrack);
      child.once("error", untrack);
    }
    return child;
  }
  const studySourcePaths = new Map();
  const registeredTakeHashes = new WeakMap();
  const studySourceUpdates = new Map();
  let studySourceSequence = 0;
  const relinkableStudySourcePaths = new Map();
  const directories = [tempDir, coverDir, importDir, previewDir].filter(
    Boolean,
  );
  directories.forEach((directory) =>
    fs.mkdirSync(directory, { recursive: true }),
  );

  function httpsJson(url) {
    return new Promise((resolve, reject) => {
      const request = get(
        url,
        {
          headers: {
            Accept: "application/json",
            "User-Agent": "ChordPilot/0.1.0 (manual metadata lookup)",
          },
        },
        (response) => {
          if (
            response.statusCode >= 300 &&
            response.statusCode < 400 &&
            response.headers.location
          ) {
            response.resume();
            httpsJson(new URL(response.headers.location, url).toString())
              .then(resolve)
              .catch(reject);
            return;
          }
          if (response.statusCode < 200 || response.statusCode >= 300) {
            response.resume();
            reject(
              new Error(`Metadata lookup returned HTTP ${response.statusCode}`),
            );
            return;
          }

          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            body += chunk;
          });
          response.on("end", () => {
            try {
              resolve(JSON.parse(body));
            } catch (error) {
              reject(
                new Error(
                  `Metadata lookup returned invalid JSON: ${error.message}`,
                ),
              );
            }
          });
        },
      );
      request.setTimeout(12000, () =>
        request.destroy(new Error("Metadata lookup timed out")),
      );
      request.on("error", reject);
    });
  }

  function readAudioTags(filePath) {
    if (!ffmpegPath || !readableAudioFile(filePath)) {
      return Promise.resolve({});
    }

    return new Promise((resolve) => {
      const child = trackSpawn(
        ffmpegPath,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          filePath,
          "-f",
          "ffmetadata",
          "-",
        ],
        { windowsHide: true },
      );

      const chunks = [];
      child.stdout.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      child.on("error", () => resolve({}));
      child.on("close", () => {
        const stdout = Buffer.concat(chunks).toString("utf8");
        const tags = {};
        stdout.split(/\r?\n/).forEach((line) => {
          if (!line || line.startsWith(";") || line.startsWith("[")) {
            return;
          }
          const index = line.indexOf("=");
          if (index <= 0) {
            return;
          }
          const key = line.slice(0, index).trim().toLowerCase();
          const value = decodeFfmetadataValue(line.slice(index + 1));
          if (value) {
            tags[key] = value;
          }
        });
        resolve(tags);
      });
    });
  }

  function extractAudioCover(filePath, contentHash, verify) {
    if (!ffmpegPath || !readableAudioFile(filePath)) {
      return Promise.resolve(null);
    }

    const coverPath = path.join(coverDir, `${contentHash}.jpg`);
    if (readableAudioFile(coverPath)) return Promise.resolve(coverPath);
    // Never pass a directory placeholder through as an image or remove it.
    try { if (fs.existsSync(coverPath) && !fs.statSync(coverPath).isFile()) return Promise.resolve(null); }
    catch (_) { return Promise.resolve(null); }
    const temporary = path.join(coverDir, `cover-${crypto.randomUUID()}.jpg`);
    return new Promise((resolve) => {
      let settled = false;
      const finish = async (code) => {
        if (settled) return;
        settled = true;
        let result = null;
        try {
          if (code === 0 && readableAudioFile(temporary)) {
            await verify();
            if (!readableAudioFile(coverPath)) { try { fs.renameSync(temporary, coverPath); } catch (_) {} }
            if (readableAudioFile(coverPath)) result = coverPath;
          }
        } catch (_) { /* Artwork is optional; the audio remains usable. */ }
        finally {
          try { fs.rmSync(temporary, { force: true }); } catch (_) {}
          resolve(result);
        }
      };
      try {
        const child = trackSpawn(
          ffmpegPath,
          ["-y", "-hide_banner", "-loglevel", "error", "-i", filePath,
            "-an", "-map", "0:v:0", "-frames:v", "1", temporary],
          { windowsHide: true },
        );
        child.on("error", () => finish(-1));
        child.on("close", finish);
      } catch (_) { finish(-1); }
    });
  }

  async function buildAudioPayload(filePath) {
    if (!readableAudioFile(filePath)) throw new Error("Selected audio is unavailable. Choose a non-empty audio file.");
    const revision = audioRevision(filePath);
    const content_sha256 = await audioContentHash(filePath);
    const verify = async () => {
      if (!readableAudioFile(filePath) || await audioContentHash(filePath) !== content_sha256 ||
          audioRevision(filePath) !== revision) throw new Error("The selected recording changed. Choose the recording again.");
    };
    const tags = await readAudioTags(filePath);
    await verify();
    const coverPath = await extractAudioCover(filePath, content_sha256, verify);
    await verify();
    const stat = fs.statSync(filePath);
    const title = tags.title || path.basename(filePath, path.extname(filePath));
    return {
      path: filePath,
      name: path.basename(filePath),
      extension: path.extname(filePath).slice(1).toUpperCase(),
      size: stat.size,
      content_sha256,
      title,
      artist: tags.artist || tags.album_artist || tags.albumartist || "",
      album: tags.album || "",
      genre: tags.genre || "",
      date: tags.date || tags.year || "",
      track: tags.track || "",
      coverPath: coverPath || "",
      coverUrl: coverPath ? makeUrl(coverPath) : "",
      url: makeUrl(filePath),
    };
  }

  async function lookupAudioMetadata(audio = {}) {
    const query = musicBrainzQuery(audio);
    if (!query) {
      throw new Error(
        "There is not enough file information to search for metadata.",
      );
    }

    const payload = await httpsJson(
      `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(query)}&fmt=json&limit=8`,
    );
    const recordings = Array.isArray(payload.recordings)
      ? payload.recordings
      : [];
    if (!recordings.length) {
      return null;
    }

    const best = recordings
      .map((recording) => ({
        recording,
        release: Array.isArray(recording.releases)
          ? recording.releases.find((release) => release.title) ||
            recording.releases[0]
          : null,
        score: Number(recording.score) || 0,
      }))
      .sort((a, b) => b.score - a.score)[0];

    const artist = Array.isArray(best.recording["artist-credit"])
      ? best.recording["artist-credit"]
          .map((item) => item.name)
          .filter(Boolean)
          .join(", ")
      : "";
    const date =
      best.release?.date || best.recording["first-release-date"] || "";

    const releaseCover = best.release?.id
      ? approvedOnlineCover({ coverUrl: `https://coverartarchive.org/release/${best.release.id}/front-250`, metadataSource: "MusicBrainz" })
      : "";
    const recordingId = typeof best.recording.id === "string" && /^[0-9a-f-]{36}$/i.test(best.recording.id)
      ? best.recording.id : "";
    return {
      title: best.recording.title || "",
      artist,
      album: best.release?.title || "",
      date: date ? String(date).slice(0, 4) : "",
      coverUrl: releaseCover,
      metadataSource: "MusicBrainz",
      metadataUrl: recordingId
        ? `https://musicbrainz.org/recording/${recordingId}`
        : "",
      matchScore: best.score,
    };
  }

  async function downloadYoutubeAudio(rawUrl) {
    const url = normalizeYoutubeUrl(rawUrl);
    if (!url) throw new Error("Paste a YouTube link first.");
    let jsRuntime;
    if (ensureYoutubeTools) {
      const tools = await ensureYoutubeTools();
      if (!tools) return null;
      ({ ytDlpPath, ffmpegPath, ytDlpFfmpegLocation, jsRuntime } = tools);
      configuredEnv.CHORDPILOT_FFMPEG = ffmpegPath;
      youtubeToolsReady = true;
    }
    const outputDir = importDir;
    const args = [
      "--encoding",
      "utf-8",
      "--no-playlist",
      "-x",
      "--audio-format",
      "mp3",
      "--audio-quality",
      "0",
      "--embed-thumbnail",
      "--add-metadata",
      "--print",
      "after_move:filepath",
      "-o",
      path.join(outputDir, "%(title).180B [%(id)s].%(ext)s"),
      url,
    ];

    if (ytDlpFfmpegLocation) {
      args.splice(0, 0, "--ffmpeg-location", ytDlpFfmpegLocation);
    }
    if (jsRuntime) args.splice(0, 0, "--js-runtimes", jsRuntime);

    log(`youtube: starting download with ${ytDlpPath}`);
    return new Promise((resolve, reject) => {
      const child = trackSpawn(ytDlpPath, args, {
        env: {
          ...configuredEnv,
          TEMP: outputDir,
          TMP: outputDir,
          PYINSTALLER_CACHE_DIR: path.join(tempDir, "ToolCache"),
        },
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";
      const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
      const handleChunk = (chunk, stream) => {
        const text = decoders[stream].write(chunk);
        if (stream === "stdout") {
          stdout += text;
        } else {
          stderr += text;
        }
        text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .forEach((line) => {
            const progress = parseYtDlpProgress(line);
            if (progress) {
              log(progress);
            }
          });
      };

      child.stdout.on("data", (chunk) => handleChunk(chunk, "stdout"));
      child.stderr.on("data", (chunk) => handleChunk(chunk, "stderr"));
      child.on("error", (error) =>
        reject(new Error(`Could not start yt-dlp: ${error.message}`)),
      );
      child.on("close", async (code) => {
        stdout += decoders.stdout.end();
        stderr += decoders.stderr.end();
        if (code !== 0) {
          reject(
            new Error(
              `YouTube download failed: ${firstUsefulLine(stderr, stdout)}`,
            ),
          );
          return;
        }

        const downloadedPath = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .reverse()
          .find((line) => fs.existsSync(line));
        if (!downloadedPath) {
          reject(
            new Error(
              "YouTube download completed, but the audio file path was not returned.",
            ),
          );
          return;
        }

        try {
          const audio = await buildAudioPayload(downloadedPath);
          resolve({
            ...audio,
            sourceUrl: url,
            metadataSource: audio.metadataSource || "YouTube",
          });
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  function removePreview(file) {
    try {
      fs.rmSync(file, { force: true });
      previews.delete(file);
    } catch {
      // Windows may still hold the file open. Retry at cleanup without
      // throwing from an encoder event handler or hiding the original error.
      previews.add(file);
    }
  }

  async function processAudioPreview({ audioPath, semitones = 0, tempoRate = 1, expectedSourceHash, expectedTrackHash }) {
    const sourcePath = String(audioPath || "");
    if (!readableAudioFile(sourcePath)) {
      throw new Error("Choose an audio file before applying audio preview.");
    }
    if (!ffmpegPath) {
      throw new Error("ffmpeg is unavailable, so audio preview cannot be rendered.");
    }

    const verify = await guardEncoding(sourcePath, expectedSourceHash, expectedTrackHash);
    const cleanSemitones = clampNumber(semitones, 0, -12, 12);
    const cleanTempoRate = clampNumber(tempoRate, 1, 0.5, 2);
    const outputPath = path.join(
      previewDir,
      `chordpilot-preview-${crypto.randomUUID()}.wav`,
    );
    const filter = buildAudioPreviewFilter(cleanSemitones, cleanTempoRate);

    previews.add(outputPath);
    try {
      await new Promise((resolve, reject) => {
        const child = trackSpawn(ffmpegPath, [
          "-y", "-hide_banner", "-loglevel", "error",
          "-xerror", "-abort_on", "empty_output_stream",
          "-i", sourcePath, "-vn", "-af", filter,
          "-ar", "48000", "-ac", "2", outputPath,
        ], { windowsHide: true });
        let stderr = "";
        child.stderr.on("data", chunk => { stderr += chunk.toString(); });
        child.once("error", reject);
        child.once("close", code => {
          if (code === 0) resolve();
          else reject(new Error((stderr || `ffmpeg exited with code ${code}`).trim()));
        });
      });
      if (!readableAudioFile(outputPath)) throw new Error("Encoder did not produce an audio file.");
      const outputRevision = audioRevision(outputPath);
      if (!await completePcmWav(outputPath)) throw new Error("Encoder produced an incomplete or invalid WAV preview.");
      // Hash the output before the last input check. Neither file may
      // change while the other is being verified.
      const content_sha256 = await audioContentHash(outputPath);
      await verify();
      if (audioRevision(outputPath) !== outputRevision) throw new Error("The preview changed. Render the preview again.");
      previews.add(outputPath);
      return { path: outputPath, url: makeUrl(outputPath), content_sha256, semitones: cleanSemitones, tempoRate: cleanTempoRate };
    } catch (error) {
      removePreview(outputPath);
      throw error;
    }
  }

  async function exportAudioTrack({ sourcePath, outputPath, format, protectedPaths, expectedSourceHash, expectedTrackHash } = {}) {
    const inputPath = String(sourcePath || "");
    const destinationPath = String(outputPath || "");
    if (!readableAudioFile(inputPath)) {
      return Promise.reject(new Error("Audio source is missing for export."));
    }
    if (!destinationPath) {
      return Promise.reject(
        new Error("Choose an export destination before exporting audio."),
      );
    }
    if (sameFilePath(inputPath, destinationPath)) {
      return Promise.reject(
        new Error("Choose a different destination file instead of overwriting the source audio."),
      );
    }
    assertExportDestination(destinationPath, protectedPaths);
    if (!ffmpegPath) {
      return Promise.reject(
        new Error("ffmpeg is unavailable, so audio cannot be exported."),
      );
    }

    const extension = String(
      format || path.extname(destinationPath).slice(1) || "wav",
    ).toLowerCase();
    if (!["wav", "mp3", "flac", "m4a"].includes(extension)) {
      throw new Error("Unsupported audio export format.");
    }
    const verify = await guardEncoding(inputPath, expectedSourceHash, expectedTrackHash);
    // Encode in a private sibling directory, then replace the destination
    // atomically. Neither encoder failure nor cleanup can erase an older export.
    const staging = fs.mkdtempSync(path.join(path.dirname(path.resolve(destinationPath)), ".chordpilot-export-"));
    const stagedPath = path.join(staging, `track.${extension}`);
    try {
      await new Promise((resolve, reject) => {
        const child = trackSpawn(
          ffmpegPath,
          // A damaged input can otherwise exit successfully with only a prefix of the track.
          ["-y", "-hide_banner", "-loglevel", "error", "-xerror", "-abort_on", "empty_output_stream",
            "-i", inputPath, "-vn",
            ...audioExportArgsForExtension(extension), stagedPath],
          { windowsHide: true },
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code !== 0) reject(new Error((stderr || `ffmpeg exited with code ${code}`).trim()));
          else resolve();
        });
      });
      if (!readableAudioFile(stagedPath)) throw new Error("Encoder did not produce an audio file.");
      if (sameFilePath(inputPath, destinationPath)) {
        throw new Error("Choose a different destination file instead of overwriting the source audio.");
      }
      await verify();
      assertExportDestination(destinationPath, [inputPath, ...(Array.isArray(protectedPaths) ? protectedPaths : [])]);
      renameWithWindowsRetry(stagedPath, destinationPath);
      return { path: destinationPath, format: extension };
    } finally {
      safeRemoveSync(staging, { recursive: true });
    }
  }

  async function enrichChartPayload(payload) {
    if (payload && payload.stems) {
      if (Array.isArray(payload.stems.stems)) {
        payload.stems.stems = await Promise.all(payload.stems.stems.map(async (stem) => {
          if (!stem || typeof stem !== "object") return stem;
          const exists = readableAudioFile(stem.path) && await verifyStemContent(stem, stem.path);
          return { ...stem, exists, url: exists ? makeUrl(stem.path) : "" };
        }));
      }
      if (Array.isArray(payload.stems.extra_stems)) {
        const combined = combinedVocalLane(payload.stems)?.path;
        payload.stems.extra_stems = await Promise.all(payload.stems.extra_stems.map(async (stem) => {
          if (!stem || typeof stem !== "object") return stem;
          const isVoicePart = stem.name === "vocals_lead" || stem.name === "vocals_backing";
          const exists = Boolean(stem.path && (isVoicePart ? await usableLeadFile(stem.path, combined) : readableAudioFile(stem.path))
            && await verifyStemContent(stem, stem.path));
          return {
            ...stem,
            exists,
            url: exists ? makeUrl(stem.path) : "",
          };
        }));
      }
      payload.stems = withStemManifest(payload.stems);
      markChangedStemReviews(payload);
    }
    return payload;
  }

  function runBackend(args, input, { signal } = {}) {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error("Request aborted."), { code: "ABORT_ERR" }));
    }
    // Availability checks must not emit interpreter paths or private stderr.
    const backendLog = args[0] === "engine-availability" ? () => {} : log;
    const melodyVenv=path.join(appRoot,'.tool-cache','melody','venv',process.platform==='win32'?'Scripts':'bin',process.platform==='win32'?'python.exe':'python');
    const optionalPython=args[0]==='analyze-melody'?(configuredEnv.CHORDPILOT_MELODY_PYTHON||(fs.existsSync(melodyVenv)?melodyVenv:null)):
      args[0]==='analyze-drums'?configuredEnv.CHORDPILOT_DRUM_PYTHON:null;
    const candidates = optionalPython
      ? [{command:optionalPython, prefix:[backendScript], env:{PYTHONHOME:'',PYTHONPATH:''}}]
      : Array.isArray(pythonCandidates) ? pythonCandidates : [];
    const errors = [];

    function attempt(index) {
      if (signal?.aborted) {
        return Promise.reject(Object.assign(new Error("Request aborted."), { code: "ABORT_ERR" }));
      }
      if (index >= candidates.length) {
        return Promise.reject(
          new Error(errors.join("\n") || "No Python backend could be started."),
        );
      }
      const candidate = candidates[index];
      return new Promise((resolve, reject) => {
        let settled = false;
        backendLog(`backend: trying ${candidate.command}`);
        const child = trackSpawn(
          candidate.command,
          [...(candidate.prefix || [backendScript]), ...args],
          {
            cwd: appRoot,
            env: { ...configuredEnv, ...(candidate.env || {}), ...(youtubeToolsReady ? { CHORDPILOT_FFMPEG: ffmpegPath } : {}) },
            windowsHide: true,
          },
        );
        const onAbort = () => {
          if (settled) return;
          settled = true;
          terminateChild(child);
          reject(Object.assign(new Error("Request aborted."), { code: "ABORT_ERR" }));
        };
        const clearAbort = () => signal?.removeEventListener?.("abort", onAbort);
        if (signal) {
          if (signal.aborted) { onAbort(); return; }
          signal.addEventListener("abort", onAbort, { once: true });
        }
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk.toString();
        });
        function isBenignLibraryWarning(line) {
          if (/libmpg123.*ID3v2/i.test(line)) return true;
          if (/NNPACK\.cpp.*Could not initialize NNPACK/i.test(line))
            return true;
          if (
            /You are sending unauthenticated requests to the HF Hub/i.test(line)
          )
            return true;
          return false;
        }

        child.stderr.on("data", (chunk) => {
          const text = chunk.toString();
          stderr += text;
          text
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .filter((line) => !isBenignLibraryWarning(line))
            .forEach(backendLog);
        });
        child.on("error", (error) => {
          if (settled) return;
          settled = true;
          clearAbort();
          const message = `${candidate.command}: ${error.message}`;
          errors.push(message);
          backendLog(`backend: ${message}`);
          attempt(index + 1)
            .then(resolve)
            .catch(reject);
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          clearAbort();
          if (code !== 0 && args[0] === "export-saved-click") {
            let failure;
            try { failure = JSON.parse(stdout); } catch (_) { /* Fall back on interpreter startup failure. */ }
            if (failure?.ok === false && failure.error) { reject(new Error(failure.error)); return; }
          }
          if (code !== 0) {
            // Structured backend errors are actionable (e.g. optional model missing).
            // Retrying another interpreter would hide the error and repeat expensive work.
            try {
              const failure = JSON.parse(stdout);
              if (failure?.ok === false && args[0] === "analyze" && failure.error_code === "OPTIONAL_ENGINE") {
                // Deliberately allowlist only exact zero-path backend diagnostics.
                // Never expose executable paths, tool stderr, or arbitrary model text.
                const gridMismatch = [
                  "Optional engine: ABC bar count does not match the source downbeats.",
                  "Optional engine: ABC beat count does not match the source grid.",
                  "Optional engine: SheetSage score does not align to the existing source measures.",
                  "Optional engine: non-quarter source grid alignment is unsupported."
                ].includes(failure.error);
                if (gridMismatch) {
                  reject(Object.assign(new Error("SheetSage score and detected grid disagree. Try Beat This! on the full recording, explicitly choose SheetSage Model grid (estimated) for a new project, or select Classic. No chart was replaced."), {code:"OPTIONAL_ENGINE_GRID"})); return;
                }
                const safeUserErrors = [
                  "Optional engine: full-recording analysis only; reset analysis start to zero.",
                  "Optional engine: reset manual beat offset and bar phase before selecting the SheetSage model grid.",
                  "Optional engine: SheetSage model grid requires a fresh unedited analysis.",
                  "Optional engine: SheetSage cannot replace a grid with manual bar edits.",
                  "Optional engine: ABC estimated clock does not match source duration.",
                  "Optional engine: MOSS full-song transcription exceeds the supported 420-second source limit.",
                  "Optional engine: dettato returned no final drum track. Verify source sample rate and wrapper output."
                ];
                if (safeUserErrors.includes(failure.error) || /^Optional engine: (sheetsage2-refined|chordformer|chordmini|dettato|moss-music-8b) runner timed out\.$/.test(failure.error || "")) {
                  reject(Object.assign(new Error(failure.error), {code:"OPTIONAL_ENGINE_USER"})); return;
                }
                reject(Object.assign(new Error("Optional engine failed or is not configured. See docs/optional-engines.md, or select Classic."), {code:"OPTIONAL_ENGINE"})); return;
              }
              if (failure?.ok === false && ["analyze", "prepare-stems"].includes(args[0])) {
                // Deliberately allowlist exact backend diagnostics. Other failures may include
                // private paths or interpreter details and keep normal retry/error handling.
                const beatThis = [
                  "Beat This! is optional. Install its packages/checkpoint as described in docs/beat-tracking.md, or select Onset tracking.",
                  "Beat This! dependencies are unavailable; see docs/beat-tracking.md or select Onset tracking."
                ];
                const demucs = "Demucs is not installed. Install it with `python -m pip install demucs` or set CHORDPILOT_DEMUCS.";
                if (beatThis.includes(failure.error)) {
                  reject(Object.assign(new Error("Beat This! is unavailable. Install its optional dependencies or select Onset tracking."), { code: "BEAT_THIS_UNAVAILABLE" })); return;
                }
                if ([demucs, `Stem separation failed: ${demucs}`].includes(failure.error)) {
                  reject(Object.assign(new Error("Demucs is not installed. Install it before separating stems."), { code: "DEMUCS_UNAVAILABLE" })); return;
                }
              }
              const reviewedContourExport = args[0] === "export" && args[4] === "--reviewed-melody-contour";
              if ((reviewedContourExport || ['analyze-range','analyze-drums','analyze-melody','analyze-structure','prepare-stems','export-reviewed-drum-velocity','prepare-drum-velocity-review','import-vocal-pair','generate-vocal-pair'].includes(args[0])) && failure?.ok === false && failure.error) { reject(new Error(failure.error)); return; }
            } catch (_) { /* Interpreter startup failures still try the next candidate. */ }
            const message = `${candidate.command}: ${stderr || `exited with code ${code}`}`;
            errors.push(message);
            backendLog(`backend: ${candidate.command} failed, trying next option`);
            attempt(index + 1)
              .then(resolve)
              .catch(reject);
            return;
          }
          try {
            const payload = JSON.parse(stdout);
            backendLog("backend: complete");
            resolve(payload);
          } catch (error) {
            reject(
              new Error(`Backend returned invalid JSON: ${error.message}`),
            );
          }
        });
        child.stdin?.on?.("error", () => {});
        if (input) {
          child.stdin.write(input);
        }
        child.stdin?.end?.();
      });
    }

    return attempt(0);
  }

  let availabilityPending = null;
  function engineAvailability() {
    // Share concurrent read-only checks but do not cache across explicit rechecks.
    if (!availabilityPending) {
      availabilityPending = runBackend(["engine-availability"])
        .then(sanitizeEngineAvailability)
        .catch(() => { throw new Error("Optional engine configuration could not be checked."); })
        .finally(() => { availabilityPending = null; });
    }
    return availabilityPending;
  }

  async function analyze({ audioPath, mode = "fast", options = {}, expectedSourceHash, signal } = {}) {
    validateEngineOptions(options);
    if (!readableAudioFile(audioPath)) throw new Error("Original audio is unavailable.");
    const current = beginStudySourceUpdate(audioPath);
    const verify = await guardAudioInputs({original:audioPath, expectedSourceHash});
    const chart = await enrichChartPayload(
      await runBackend([
        "analyze",
        audioPath,
        "--mode",
        mode,
        "--options",
        JSON.stringify(options),
      ], undefined, { signal }),
    );
    await verify();
    if (current()) rememberStudySources(audioPath, chart);
    return chart;
  }

  async function analyzeStructure({audioPath,grid,expectedSourceHash,signal} = {}) {
    if(!readableAudioFile(audioPath))throw Error('Original audio is unavailable.');
    if(!grid || !Number.isFinite(grid.duration) || grid.duration<0 || !Array.isArray(grid.bars) || grid.bars.length>32768
      || grid.bars.some(bar=>!bar || !Number.isFinite(bar.start)))throw Error('Structure grid needs finite duration and bar times.');
    const input=JSON.stringify({duration:grid.duration,bars:grid.bars.map(bar=>({start:bar.start})),
      ...(typeof grid.bar_alignment==='string'?{bar_alignment:grid.bar_alignment.slice(0,160)}:{})});
    if(Buffer.byteLength(input)>2*1024*1024)throw Error('Structure grid is too large.');
    const verify = await guardAudioInputs({original:audioPath, expectedSourceHash});
    const result = await runBackend(['analyze-structure',audioPath,'--grid','-'],input,{signal});
    await verify();
    return result;
  }

  // Newer successful source registrations win even if an earlier process
  // finishes late. Starting a cancelled or failed request must not invalidate
  // the earlier usable take.
  function beginStudySourceUpdate(audioPath) {
    if (typeof audioPath !== "string" || !audioPath) return () => false;
    const key = pathKey(audioPath), request = ++studySourceSequence;
    return () => {
      if (request < (studySourceUpdates.get(key) || 0)) return false;
      studySourceUpdates.set(key, request);
      return true;
    };
  }

  function rememberStudySources(audioPath, chart, { relinkOnly = false } = {}) {
    if (typeof audioPath !== "string" || !audioPath) return;
    const stems = chart?.stems?.ok ? chart.stems.stems || [] : [];
    const paths = Object.fromEntries(preferredRows(stems)
      .filter(stem => stem.path && stem.exists !== false && stem.status !== "missing"
        && stem.name !== "vocals_lead" && stem.name !== "vocals")
      .map(stem => [stem.name, stem.path]));
    const combined = combinedVocalLane({stems});
    if (combined?.path) paths.vocals = combined.path;
    const lead = isolatedLeadLane(chart?.stems);
    if (lead?.path) paths.vocals_lead = lead.path;
    const hashes = {};
    for (const row of [...preferredRows(stems).filter(stem => stem.name !== "vocals" && stem.name !== "vocals_lead"), combined, lead]) {
      if (row?.path && paths[row.name] === row.path && savedStemHash(row)) hashes[row.name] = savedStemHash(row);
    }
    registeredTakeHashes.set(paths, hashes);
    const key = pathKey(audioPath);
    if (relinkOnly) {
      studySourcePaths.delete(key);
      relinkableStudySourcePaths.set(key, paths);
    } else {
      relinkableStudySourcePaths.delete(key);
      studySourcePaths.set(key, paths);
    }
  }

  function registeredRelinkSources(previousPath) {
    const key = typeof previousPath === "string" && previousPath ? pathKey(previousPath) : null;
    return key ? (studySourcePaths.get(key) || relinkableStudySourcePaths.get(key)) : null;
  }
  function commitRelinkSources(target, sources) {
    relinkableStudySourcePaths.delete(target);
    if (sources) studySourcePaths.set(target, sources);
    else studySourcePaths.delete(target);
  }
  function relinkStudySources(previousPath, chosenPath) {
    const target = pathKey(chosenPath);
    beginStudySourceUpdate(chosenPath)();
    commitRelinkSources(target, registeredRelinkSources(previousPath));
  }

  async function verifyRelinkStudySources(previousPath, chosenPath, expectedHash, {shouldCommit = () => true} = {}) {
    const resolved = path.resolve(chosenPath);
    const target = pathKey(chosenPath);
    const sources = registeredRelinkSources(previousPath);
    const current = beginStudySourceUpdate(chosenPath);
    let hash;
    try { hash = await audioContentHash(resolved); } catch (_) { throw sourceUnverified(); }
    if (typeof expectedHash !== "string" || hash !== expectedHash.toLowerCase()) throw sourceUnverified();
    // A newer successful open/preparation or audio chooser wins; the older
    // initiating renderer will not install its unverified source.
    if (!shouldCommit() || !current()) return false;
    commitRelinkSources(target, sources);
    return true;
  }

  // Renderer paths are mismatch vetoes only, never backend input paths.
  function assertExpectedStemPath(name, registeredPath, expectedStemPaths) {
    if (expectedStemPaths === undefined) return;
    const expected = expectedStemPaths?.[name];
    const normalized = value => typeof value === "string" && value ? pathKey(value) : null;
    if (normalized(expected) !== normalized(registeredPath)) {
      throw Error(`The ${name} take has changed. Prepare stems again or choose Full Mix.`);
    }
  }

  function resolveStudySourcePaths(audioPath, sources, expectedStemPaths) {
    if (!audioPath || typeof audioPath !== "string") throw new Error("Original audio is unavailable.");
    validateStudyInputs(sources, 0, 1);
    const available = { ...(studySourcePaths.get(pathKey(audioPath)) || {}), full_mix: audioPath };
    return Object.fromEntries(sources.map((name) => {
      if (!readableAudioFile(available[name])) throw new Error(`Selected source ${name} is unavailable. Run high-quality analysis to prepare stems.`);
      if (name !== "full_mix") assertExpectedStemPath(name, available[name], expectedStemPaths);
      return [name, available[name]];
    }));
  }

  function audioRevision(file) {
    const stat = fs.statSync(file, { bigint: true });
    if (!stat.isFile() || !stat.size) throw Error("Audio is unavailable.");
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  }

  function sourceUnverified() {
    return Object.assign(new Error("The original recording changed or is unavailable. Relink the original recording."), { code: "SOURCE_UNVERIFIED" });
  }

  function takeChanged(name) {
    return Error('The selected ' + name + ' take changed during analysis. Prepare stems again or relink the original recording.');
  }

  // Registered desktop takes can be superseded without modifying the old
  // file. Compare the relevant registration as well as the input bytes.
  function expectedRegisteredHashes(audioPath) {
    const paths = typeof audioPath === "string" && audioPath && studySourcePaths.get(pathKey(audioPath));
    return paths ? registeredTakeHashes.get(paths) || {} : {};
  }

  function assertRegisteredTakes(audioPath, expected, names, hashes) {
    if (typeof audioPath !== "string" || !audioPath) return;
    const current = studySourcePaths.get(pathKey(audioPath)) || {};
    const normalized = value => typeof value === "string" && value ? pathKey(value) : null;
    for (const name of names) {
      if (name !== "full_mix" && (normalized(current[name]) !== normalized(expected[name]) ||
          hashes?.[name] !== expectedRegisteredHashes(audioPath)[name])) throw takeChanged(name);
    }
  }

  // Capture every input before the first asynchronous read. A same-size rewrite
  // can preserve all Windows timestamps. Stream the bytes at both boundaries,
  // then recheck every revision after the slowest stream has finished.
  async function guardAudioInputs({original, expectedSourceHash, takes = {}, expectedTakeHashes = {}, encoding, expectedTrackHash}) {
    if (expectedSourceHash != null && (typeof expectedSourceHash !== "string" || !/^[a-f0-9]{64}$/i.test(expectedSourceHash))) {
      throw new Error("Recording fingerprint is invalid.");
    }
    if (expectedTrackHash != null && (typeof expectedTrackHash !== "string" || !/^[a-f0-9]{64}$/i.test(expectedTrackHash))) throw Error("Track fingerprint is invalid.");
    const inputs = [];
    if (original || expectedSourceHash != null) {
      inputs.push({file:original, hash:expectedSourceHash?.toLowerCase(), error:sourceUnverified});
    } else if (encoding) {
      inputs.push({file:encoding, hash:expectedTrackHash?.toLowerCase(), error:() => Object.assign(Error("The audio track changed during encoding. Choose the current source and try again."),{code:"MEDIA_CHANGED"})});
    }
    for (const [name, file] of Object.entries(takes)) {
      inputs.push({file, hash:expectedTakeHashes[name], error:() => takeChanged(name)});
    }
    for (const input of inputs) {
      try { input.revision = audioRevision(input.file); } catch { throw input.error(); }
    }
    async function verify() {
      const hashes = await Promise.all(inputs.map(({file}) => audioContentHash(file).catch(() => null)));
      for (const [index, input] of inputs.entries()) {
        const hash = hashes[index];
        let revision;
        try { revision = audioRevision(input.file); } catch { throw input.error(); }
        if (!hash || (input.hash && hash !== input.hash) || revision !== input.revision) throw input.error();
        input.hash = hash;
      }
    }
    await verify();
    return verify;
  }

  function guardEncoding(file, expectedSourceHash, expectedTrackHash) {
    return guardAudioInputs(expectedSourceHash == null ? {encoding:file, expectedTrackHash} : {original:file, expectedSourceHash});
  }

  async function analyzeRange({ audioPath, sourcePaths, start, end, options = {}, expectedSourceHash, verifyRegisteredSources = false, requestedTakeHashes, expectedTakeHashes, signal } = {}) {
    validateStudyInputs(Object.keys(sourcePaths || {}), start, end);
    // The backend loads the original even when only stems are selected.
    if (!readableAudioFile(audioPath)) throw new Error("Original audio is unavailable.");
    const selected = [];
    for (const [name, filePath] of Object.entries(sourcePaths)) {
      if (!readableAudioFile(filePath)) throw new Error(`Selected source ${name} is unavailable. Run high-quality analysis to prepare stems.`);
      const duplicate = selected.find(([, previous]) => sameFilePath(previous, filePath));
      if (duplicate) throw new Error(`Selected sources ${duplicate[0]} and ${name} refer to the same audio file. Choose distinct stems.`);
      selected.push([name, filePath]);
    }
    const {full_mix, ...takes} = sourcePaths;
    const hashes = verifyRegisteredSources ? expectedRegisteredHashes(audioPath) : expectedTakeHashes;
    if (verifyRegisteredSources) assertRequestedStemHashes(requestedTakeHashes, hashes, Object.keys(takes));
    const verify = await guardAudioInputs({original:audioPath, expectedSourceHash, takes, expectedTakeHashes:hashes});
    if (verifyRegisteredSources) assertRegisteredTakes(audioPath, takes, Object.keys(takes), hashes);
    const result = await runBackend(["analyze-range", audioPath, "--sources", JSON.stringify(sourcePaths), "--start", String(start), "--end", String(end), "--options", JSON.stringify(options)], undefined, { signal });
    await verify();
    if (verifyRegisteredSources) assertRegisteredTakes(audioPath, takes, Object.keys(takes), hashes);
    return result;
  }

  async function prepareStems({audioPath, options = {}, expectedSourceHash, signal} = {}) {
    if (!readableAudioFile(audioPath)) throw new Error('Original audio is unavailable.');
    const current = beginStudySourceUpdate(audioPath);
    const verify = await guardAudioInputs({original:audioPath, expectedSourceHash});
    const cliArgs = ['prepare-stems', audioPath];
    if (options && typeof options === 'object') {
      if (options.demucs_model) cliArgs.push('--model', String(options.demucs_model));
      if (['auto', 'demucs', 'roformer'].includes(options.vocal_separator)) {
        cliArgs.push('--vocal-separator', options.vocal_separator);
      }
      if (options.dereverb === true) cliArgs.push('--dereverb');
    }
    const stems = (await enrichChartPayload({stems:await runBackend(cliArgs, undefined, {signal})})).stems;
    if (!stems?.ok) throw new Error(stems?.error || 'Stem preparation failed.');
    await verify();
    if (current()) rememberStudySources(audioPath,{stems});
    return stems;
  }

  async function analyzeDrums({audioPath,sourcePaths,force=false,expectedStemPaths,expectedSourceHash,requestedTakeHashes,expectedTakeHashes,signal} = {}) {
    const sources = sourcePaths || resolveStudySourcePaths(audioPath,['drums'],expectedStemPaths);
    if (!readableAudioFile(sources.drums)) throw new Error('Drum stem is unavailable. Prepare stems first.');
    const hashes = sourcePaths ? expectedTakeHashes : expectedRegisteredHashes(audioPath);
    if (!sourcePaths) assertRequestedStemHashes(requestedTakeHashes, hashes, Object.keys(sources));
    const verify = await guardAudioInputs({
      original:expectedSourceHash == null ? undefined : audioPath, expectedSourceHash, takes:{drums:sources.drums}, expectedTakeHashes:hashes
    });
    if (!sourcePaths) assertRegisteredTakes(audioPath, sources, ['drums'], hashes);
    const result = await runBackend(['analyze-drums',sources.drums,...(force ? ['--force'] : [])], undefined, {signal});
    await verify();
    if (!sourcePaths) assertRegisteredTakes(audioPath, sources, ['drums'], hashes);
    if (!result?.ok) throw new Error(result?.error || 'Drum transcription failed.');
    return result;
  }

  async function analyzeMelody({audioPath,sourcePaths,force=false,language='auto',melodySource,expectedStemPaths,expectedSourceHash,requestedTakeHashes,expectedTakeHashes,signal} = {}) {
    const requestLead=melodySource==='vocals_lead';
    const registered=sourcePaths || (requestLead
      ? (typeof audioPath==='string' && studySourcePaths.get(pathKey(audioPath))) || {}
      : resolveStudySourcePaths(audioPath,['vocals'],expectedStemPaths));
    // Lead eligibility depends on both recordings. A changed combined mix
    // could make a copy of the old mix appear to be an isolated voice.
    const candidates = {};
    for (const name of requestLead ? ["vocals", "vocals_lead"] : ["vocals"]) {
      if (readableAudioFile(registered[name])) candidates[name] = registered[name];
    }
    if (!Object.keys(candidates).length) throw new Error('Vocal stem is unavailable. Prepare stems first.');
    const hashes = sourcePaths ? expectedTakeHashes : expectedRegisteredHashes(audioPath);
    if (!sourcePaths) assertRequestedStemHashes(requestedTakeHashes, hashes, requestLead ? ["vocals","vocals_lead"] : ["vocals"]);
    const verify = await guardAudioInputs({
      original:expectedSourceHash == null ? undefined : audioPath, expectedSourceHash, takes:candidates, expectedTakeHashes:hashes
    });
    const lead=requestLead && await usableLeadFile(candidates.vocals_lead,candidates.vocals);
    if (!sourcePaths && requestLead) {
      assertExpectedStemPath('vocals', registered.vocals, expectedStemPaths);
      // The same lead may disappear after the chart is loaded; preserve the
      // documented fallback to the same combined take, not a replacement.
      if (lead || expectedStemPaths?.vocals_lead) assertExpectedStemPath('vocals_lead',registered.vocals_lead,expectedStemPaths);
    }
    const source=lead?'vocals_lead':'vocals';
    const file = candidates[source];
    if (!file) throw new Error('Vocal stem is unavailable. Prepare stems first.');
    if (candidates.vocals_lead && candidates.vocals) await verify();
    const registeredNames = requestLead ? ['vocals', 'vocals_lead'] : ['vocals'];
    if (!sourcePaths) assertRegisteredTakes(audioPath, registered, registeredNames, hashes);
    const selectedLanguage=['en','zh','yue','ja'].includes(language)?language:'auto';
    const result=await runBackend(['analyze-melody',file,'--language',selectedLanguage,...(force?['--force']:[])], undefined, {signal});
    await verify();
    if (!sourcePaths) assertRegisteredTakes(audioPath, registered, registeredNames, hashes);
    if(!result?.ok || !Array.isArray(result.events))throw new Error(result?.error || 'Melody transcription failed.');
    return requestLead?{...result,source,...(!lead?{source_fallback:'vocals_lead'}:{})}:result;
  }

  async function exportChart({ chart, format, outputPath, protectedPaths, musicxmlMode } = {}) {
    validateMusicxmlMode(format, musicxmlMode);
    const modeArgs = musicxmlMode && musicxmlMode !== "chords" ? ["--musicxml-mode",musicxmlMode] : [];
    const inputs = [...chartInputPaths(chart), ...(Array.isArray(protectedPaths) ? protectedPaths : [])];
    assertExportDestination(outputPath, inputs);
    const inputPath = path.join(
      tempDir,
      `chordpilot-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
    );
    fs.writeFileSync(inputPath, JSON.stringify(chart, null, 2), "utf8");
    let staging;
    try {
      if (!inputs.length) return await runBackend(["export", inputPath, format, outputPath, ...modeArgs]);
      staging = fs.mkdtempSync(path.join(path.dirname(path.resolve(outputPath)), ".chordpilot-export-"));
      const stagedPath = path.join(staging, path.basename(outputPath));
      const result = await runBackend(["export", inputPath, format, stagedPath, ...modeArgs]);
      assertExportDestination(outputPath, inputs);
      renameWithWindowsRetry(stagedPath, outputPath);
      return { ...result, path: outputPath };
    } finally {
      safeRemoveSync(inputPath);
      if (staging) safeRemoveSync(staging, { recursive: true });
    }
  }

  async function exportReviewedMelodyMidi({ sessionPath, contourPath, outputPath, track, editedProjection,
    drumReviewPath, generatedAccompaniment, protectedPaths } = {}) {
    if (!["melody", "all"].includes(track)) throw Error("Choose lead melody or all detected tracks.");
    if (![sessionPath, contourPath, outputPath].every(value => typeof value === "string" && path.isAbsolute(value))) {
      throw Error("Choose a saved session, its reviewed contour, and a MIDI output.");
    }
    const paths = Array.isArray(protectedPaths) ? [...new Set(protectedPaths.filter(value=>typeof value === "string" && value))] : [];
    assertExportDestination(outputPath, paths);
    // The backend verifies the exact original session bytes and the matching note edges.
    const args = ["export", sessionPath, "midi", outputPath,
      "--reviewed-melody-contour", contourPath, "--midi-track", track, ...paths.map(value => "--protected-path="+value)];
    if (drumReviewPath != null) {
      if (typeof drumReviewPath !== "string" || !path.isAbsolute(drumReviewPath) || track !== "all") {
        throw Error("Choose all tracks and a drum review from the same saved session.");
      }
      args.push("--reviewed-drum-velocities", drumReviewPath);
      if (generatedAccompaniment === true) args.push("--generated-accompaniment");
    }
    if (!editedProjection) return runBackend(args);
    const staging = fs.mkdtempSync(path.join(tempDir, "chordpilot-edited-midi-"));
    const projectionPath = path.join(staging, "tracks.json");
    try {
      fs.writeFileSync(projectionPath, JSON.stringify(editedProjection), { encoding: "utf8", mode: 0o600 });
      return await runBackend([...args, "--edited-midi-projection", projectionPath]);
    } finally {
      safeRemoveSync(staging, { recursive: true });
    }
  }

  async function exportSavedClick({ sessionPath, outputPath, grouping } = {}) {
    if (!["saved", "dotted-quarter"].includes(grouping)) throw new Error("Select a click grouping.");
    if (!readableAudioFile(sessionPath)) throw new Error("Select an existing saved session.");
    if (typeof outputPath !== "string" || path.extname(outputPath).toLowerCase() !== ".wav" || fs.existsSync(outputPath)) throw new Error("Choose a new WAV file.");
    return runBackend(["export-saved-click", sessionPath, outputPath, "--grouping", grouping]);
  }

  function importVocalPair({ sessionPath, pairDirectory, newDirectory }) {
    return runBackend(["import-vocal-pair", sessionPath, pairDirectory, newDirectory]);
  }

  function generateVocalPair({ sessionPath, checkpointPath, newDirectory, cancelFile }) {
    return runBackend(["generate-vocal-pair", sessionPath, checkpointPath, newDirectory,
      ...(cancelFile ? ["--cancel-file", cancelFile] : [])]);
  }

  function prepareDrumVelocityReview({ sessionPath, outputPath }) {
    return runBackend(["prepare-drum-velocity-review", sessionPath, outputPath]);
  }

  function exportReviewedDrumVelocity({ sessionPath, reviewPath, outputPath }) {
    return runBackend(["export-reviewed-drum-velocity", sessionPath, reviewPath, outputPath]);
  }

  async function writeSessionFile(sessionPath, session) {
    if (!session || typeof session !== "object" || Array.isArray(session)) {
      throw new Error("Session data is invalid.");
    }
    const protectedPaths = [session?.audio?.path, session?.audio?.coverPath, ...chartInputPaths(session?.chart)];
    const checkDestination = () => assertExportDestination(sessionPath, protectedPaths);
    checkDestination();
    const payload = session?.chart?.stems ? {
      ...session, chart: { ...session.chart, stems: withStemManifest(session.chart.stems) },
    } : session;
    writeFileAtomicallySync(sessionPath, JSON.stringify(payload, null, 2), checkDestination);
    return { path: sessionPath };
  }

  async function readSessionFile(sessionPath, { shouldCommit = () => true } = {}) {
    const stat = fs.statSync(sessionPath);
    if (!stat.isFile()) throw new Error("Session file is unavailable.");
    if (stat.size > 96 * 1024 * 1024) throw new Error("Session file exceeds the 96 MiB limit.");
    const session = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
    const validationError = sessionSchemaError(session, {legacy:true});
    if (validationError) throw new Error(validationError);
    const audioPath = typeof session?.audio?.path === "string" ? session.audio.path : "";
    const current = beginStudySourceUpdate(audioPath);
    const verifyComponents = captureComponentRevisions(session.chart, row => row.path, row => { row.url=""; });
    // FAST lyric analysis may retain a generated vocal receipt outside the
    // published stem bundle. Verify an observed detached local file, without
    // treating an absent historical cache as proof of contradictory bytes.
    const lyrics = session.chart?.lyrics;
    const lyricHash = savedStemHash({content_sha256: lyrics?.source_content_sha256});
    const vocalRegistered = Array.isArray(session.chart?.stems?.stems) &&
      session.chart.stems.stems.some(row => row?.name === "vocals");
    let detachedCheck = null;
    if (lyrics?.ok && !lyrics.stale && lyrics.source === "vocals stem" && lyricHash && !vocalRegistered &&
        typeof lyrics.source_path === "string" && path.isAbsolute(lyrics.source_path) && readableAudioFile(lyrics.source_path)) {
      const file = lyrics.source_path;
      const revision = () => {
        try {
          const stat = fs.statSync(file,{bigint:true});
          return stat.isFile() ? [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].map(String).join(":") : null;
        } catch (_) { return null; }
      };
      const before = revision();
      let verified = false;
      try { verified = Boolean(before) && await audioContentHash(file) === lyricHash; }
      catch (_) { /* Observed file became unavailable during verification. */ }
      detachedCheck = () => verified && revision() === before;
    }
    // Comparing vocal files can take time. Verify the source last so there
    // is no asynchronous stem work between hashing and registration.
    if (session?.chart) {
      session.chart = await enrichChartPayload(session.chart);
    }
    const expected = savedSourceHash(session);
    if (audioPath) {
      let exists = readableAudioFile(audioPath), sourceMismatch = false;
      if (exists && expected) {
        try { sourceMismatch = await audioContentHash(audioPath) !== expected; }
        catch (_) { exists = false; }
      }
      exists = exists && !sourceMismatch;
      session.audio = {
        ...session.audio,
        ...(exists && expected ? { content_sha256: expected } : {}),
        name: (typeof session.audio.name === "string" && session.audio.name) || path.basename(audioPath),
        url: exists ? makeUrl(audioPath) : "",
        coverUrl: approvedOnlineCover(session.audio) || (readableAudioFile(session.audio.coverPath)
          ? makeUrl(session.audio.coverPath) : ""),
        exists, sourceMismatch,
      };
      const lyricReceipt = !expected && exists && session.chart?.lyrics?.ok && !session.chart.lyrics.stale
        && session.chart.lyrics.source === "full mix"
        && typeof session.chart.lyrics.source_content_sha256 === "string"
        && /^[a-f0-9]{64}$/i.test(session.chart.lyrics.source_content_sha256)
        ? session.chart.lyrics.source_content_sha256.toLowerCase() : null;
      if (lyricReceipt) {
        let lyricMatches = false;
        try { lyricMatches = await audioContentHash(audioPath) === lyricReceipt; }
        catch (_) {}
        if (!lyricMatches) session.chart.lyrics = { ...session.chart.lyrics, stale: true };
      }
    } else if (session?.audio) {
      // Portable web sessions may carry opaque media IDs/URLs, but native
      // playback requires a verified local path. Retain metadata for relink.
      session.audio = {...session.audio, url: "", coverUrl: approvedOnlineCover(session.audio), exists: false, sourceMismatch: false};
    }
    verifyComponents(session.chart);
    if (detachedCheck && !detachedCheck()) session.chart.lyrics = {...session.chart.lyrics, stale:true};
    markContradictoryStructureSource(session);
    markLyricSourceReview(session.chart, session.audio);
    if (shouldCommit() && current()) rememberStudySources(audioPath, session?.chart, {
      relinkOnly: Boolean(expected && !session?.audio?.exists),
    });
    return { path: sessionPath, session };
  }

  function cleanup() {
    for (const child of [...activeChildren]) {
      terminateChild(child);
    }
    previews.forEach(removePreview);
  }

  return {
    buildAudioPayload,
    exportSavedClick,
    engineAvailability,
    downloadYoutubeAudio,
    lookupAudioMetadata,
    processAudioPreview,
    exportAudioTrack,
    analyze,
    analyzeStructure,
    analyzeRange,
    analyzeDrums,
    analyzeMelody,
    prepareStems,
    resolveStudySourcePaths,
    relinkStudySources,
    verifyRelinkStudySources,
    exportChart,
    exportReviewedMelodyMidi,
    exportReviewedDrumVelocity,
    prepareDrumVelocityReview,
    importVocalPair,
    generateVocalPair,
    readSessionFile,
    writeSessionFile,
    enrichChartPayload,
    cleanup,
  };
}

module.exports = {
  renameWithWindowsRetry,
  safeRemoveSync,
  writeFileAtomicallySync,
  chartInputPaths,
  assertExportDestination,
  validateStudyInputs,
  createChordPilotServices,
  buildAudioPreviewFilter,
  normalizeYoutubeUrl,
  pathToFileUrl,
  safeFileName,
  shouldShowBackendLog,
};
