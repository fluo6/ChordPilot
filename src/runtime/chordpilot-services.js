const crypto = require("node:crypto");
const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");
const { withStemManifest, isolatedLeadLane } = require("../renderer/stem-manifest");
const { StringDecoder } = require("node:string_decoder");

async function audioDigest(file, options) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file, options)) hash.update(chunk);
  return hash.digest("hex");
}

// RIFF metadata can change without changing a single audio sample. Compare
// only complete WAV data chunks; do not use a similarity threshold that could
// reject a real but very quiet separate voice.
async function wavSampleDigest(file) {
  const handle = await fs.promises.open(file, "r");
  try {
    const size = (await handle.stat()).size;
    const header = Buffer.alloc(12), chunk = Buffer.alloc(8);
    if ((await handle.read(header, 0, 12, 0)).bytesRead !== 12 ||
        header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8) !== "WAVE") return null;
    const end = header.readUInt32LE(4) + 8;
    if (end !== size) return null;
    let fmt, data;
    for (let offset = 12; offset + 8 <= end;) {
      if ((await handle.read(chunk, 0, 8, offset)).bytesRead !== 8) return null;
      const name = chunk.toString("ascii", 0, 4), bytes = chunk.readUInt32LE(4), start = offset + 8;
      offset = start + bytes + (bytes % 2);
      if (offset > end) return null;
      if (name === "fmt ") {
        if (fmt || bytes < 16 || bytes > 64) return null;
        fmt = Buffer.alloc(bytes);
        if ((await handle.read(fmt, 0, bytes, start)).bytesRead !== bytes) return null;
      } else if (name === "data") {
        if (data || !bytes) return null;
        data = { start, bytes };
      }
    }
    if (!fmt || !data || ![1, 3, 0xfffe].includes(fmt.readUInt16LE(0))) return null;
    const alignment = fmt.readUInt16LE(12);
    if (!alignment || data.bytes % alignment) return null;
    return { fmt, ...data, digest: await audioDigest(file, {start:data.start,end:data.start+data.bytes-1}) };
  } finally { await handle.close(); }
}

// Accept only documented mono/stereo integer or IEEE floating-point PCM.
// Different encodings must decode to exactly identical finite Float64 samples.
// Float64 represents every signed PCM32 and Float32 sample without rounding.
function canonicalPcm(wav) {
  if (!wav) return null;
  const {fmt, bytes} = wav;
  let format = fmt.readUInt16LE(0);
  const channels = fmt.readUInt16LE(2), rate = fmt.readUInt32LE(4);
  const bits = fmt.readUInt16LE(14), width = bits / 8;
  if (![1,2].includes(channels) || !rate || fmt.readUInt16LE(12) !== channels*width ||
      fmt.readUInt32LE(8) !== rate*channels*width || bytes % (channels*width)) return null;
  if (format === 0xfffe) {
    if (fmt.length !== 40 || fmt.readUInt16LE(16) !== 22 || fmt.readUInt16LE(18) !== bits) return null;
    const type = fmt.subarray(24).toString("hex");
    if (type === "0100000000001000800000aa00389b71") format = 1;
    else if (type === "0300000000001000800000aa00389b71") format = 3;
    else return null;
    const mask = fmt.readUInt32LE(20);
    if (mask && mask !== (channels === 1 ? 4 : 3)) return null;
  } else if (fmt.length !== 16 && !(fmt.length === 18 && fmt.readUInt16LE(16) === 0)) return null;
  if (!(format === 1 && [8,16,24,32].includes(bits)) &&
      !(format === 3 && [32,64].includes(bits))) return null;
  return { format, width, shape: [channels,rate,bytes/(width*channels)].join(":") };
}

async function canonicalPcmDigest(file, wav, pcm) {
  const {format,width} = pcm;
  const handle = await fs.promises.open(file,"r");
  try {
    const hash = crypto.createHash("sha256");
    // Divisible by all supported sample widths; bounded memory and exact
    // positional reads, even on clips whose final block is partial.
    const input = Buffer.alloc(96*1024), output = Buffer.alloc(input.length*8);
    for (let pos=0; pos<wav.bytes;) {
      const size=Math.min(input.length,wav.bytes-pos);
      if ((await handle.read(input,0,size,wav.start+pos)).bytesRead !== size) return null;
      for (let i=0,j=0;i<size;i+=width,j+=8) {
        let sample;
        if (format === 1) sample = width === 1 ? (input[i]-128)/128 : input.readIntLE(i,width)/2**(width*8-1);
        else sample = width === 4 ? input.readFloatLE(i) : input.readDoubleLE(i);
        if (!Number.isFinite(sample)) return null;
        output.writeDoubleLE(sample || 0,j);
      }
      hash.update(output.subarray(0,size/width*8));pos+=size;
    }
    return hash.digest("hex");
  } finally { await handle.close(); }
}

// Same-format integer PCM has a unique numerical representation, but IEEE
// signed zero does not. Read bounded blocks and exit at the first nonfinite
// or different numerical sample; no signal similarity or tolerance.
async function sameFloatPcm(leftPath, left, rightPath, right, width) {
  const first = await fs.promises.open(leftPath, "r");
  try {
    const second = await fs.promises.open(rightPath, "r");
    try {
      const a = Buffer.alloc(64 * 1024), b = Buffer.alloc(a.length);
      for (let pos = 0; pos < left.bytes;) {
        const size = Math.min(a.length, left.bytes - pos);
        if ((await first.read(a, 0, size, left.start + pos)).bytesRead !== size ||
            (await second.read(b, 0, size, right.start + pos)).bytesRead !== size) throw new Error("Incomplete PCM read");
        for (let i = 0; i < size; i += width) {
          const x = width === 4 ? a.readFloatLE(i) : a.readDoubleLE(i);
          const y = width === 4 ? b.readFloatLE(i) : b.readDoubleLE(i);
          if (!Number.isFinite(x) || !Number.isFinite(y) || x !== y) return false;
        }
        pos += size;
      }
      return true;
    } finally { await second.close(); }
  } finally { await first.close(); }
}

async function usableLeadFile(lead, vocals) {
  if (typeof lead !== "string" || !lead || (vocals && path.resolve(lead) === path.resolve(vocals))) return false;
  try {
    const file = fs.lstatSync(lead, {bigint:true});
    if (!file.isFile() || file.size === 0n) return false;
    // Distinct paths may be hard links to the very same combined-vocals recording.
    const parent = vocals ? fs.statSync(vocals, {bigint:true, throwIfNoEntry:false}) : undefined;
    if (!parent || !parent.isFile()) return true;
    if (file.ino !== 0n && file.ino === parent.ino && file.dev === parent.dev) return false;
    // A copied mix can have a new inode. Only compare content on explicit lead requests.
    if (file.size === parent.size) {
      const [candidate, mix] = await Promise.all([audioDigest(lead), audioDigest(vocals)]);
      if (candidate === mix) return false;
    }
    const [candidate, mix] = await Promise.all([wavSampleDigest(lead), wavSampleDigest(vocals)]);
    if (!candidate || !mix) return true;
    if (candidate.fmt.equals(mix.fmt)) {
      if (candidate.bytes !== mix.bytes) return true;
      if (candidate.digest === mix.digest) return false;
      const pcm = canonicalPcm(candidate);
      return pcm?.format !== 3 || !(await sameFloatPcm(lead, candidate, vocals, mix, pcm.width));
    }
    const a=canonicalPcm(candidate), b=canonicalPcm(mix);
    if (!a || !b || a.shape !== b.shape) return true;
    const [ca,cb]=await Promise.all([canonicalPcmDigest(lead,candidate,a),canonicalPcmDigest(vocals,mix,b)]);
    return !ca || ca !== cb;
  } catch { return false; }
}

const downloadPercentRegex = /\[download\]\s+([0-9]+(?:\.[0-9]+)?)%/;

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
  return (
    String(value || fallback)
      .replace(/[<>:"/\\|?*]+/g, "-")
      .trim() || fallback
  );
}

function normalizeYoutubeUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value) {
    return "";
  }

  try {
    const url = new URL(value);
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
  const makeUrl =
    toUrl || ((filePath) => `file://${filePath.replace(/\\/g, "/")}`);
  const log = emitLog || (() => {});
  const get = httpsGet || https.get;
  const previews = new Set();
  const studySourcePaths = new Map();
  const directories = [tempDir, coverDir, importDir, previewDir].filter(
    Boolean,
  );
  directories.forEach((directory) =>
    fs.mkdirSync(directory, { recursive: true }),
  );

  function metadataCacheKey(filePath) {
    const stat = fs.statSync(filePath);
    return crypto
      .createHash("sha1")
      .update(`${filePath}:${stat.size}:${stat.mtimeMs}`)
      .digest("hex");
  }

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
    if (!ffmpegPath || !fs.existsSync(filePath)) {
      return Promise.resolve({});
    }

    return new Promise((resolve) => {
      const child = spawn(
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

      let stdout = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
      });
      child.on("error", () => resolve({}));
      child.on("close", () => {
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

  function extractAudioCover(filePath) {
    if (!ffmpegPath || !fs.existsSync(filePath)) {
      return Promise.resolve(null);
    }

    const coverPath = path.join(coverDir, `${metadataCacheKey(filePath)}.jpg`);
    if (fs.existsSync(coverPath)) {
      return Promise.resolve(coverPath);
    }

    return new Promise((resolve) => {
      const child = spawn(
        ffmpegPath,
        [
          "-y",
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          filePath,
          "-an",
          "-map",
          "0:v:0",
          "-frames:v",
          "1",
          coverPath,
        ],
        { windowsHide: true },
      );

      child.on("error", () => resolve(null));
      child.on("close", (code) => {
        if (code !== 0 || !fs.existsSync(coverPath)) {
          fs.rmSync(coverPath, { force: true });
          resolve(null);
          return;
        }
        resolve(coverPath);
      });
    });
  }

  async function buildAudioPayload(filePath) {
    const tags = await readAudioTags(filePath);
    const coverPath = await extractAudioCover(filePath);
    const stat = fs.statSync(filePath);
    const title = tags.title || path.basename(filePath, path.extname(filePath));
    return {
      path: filePath,
      name: path.basename(filePath),
      extension: path.extname(filePath).slice(1).toUpperCase(),
      size: stat.size,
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

    return {
      title: best.recording.title || "",
      artist,
      album: best.release?.title || "",
      date: date ? String(date).slice(0, 4) : "",
      coverUrl: best.release?.id
        ? `https://coverartarchive.org/release/${best.release.id}/front-250`
        : "",
      metadataSource: "MusicBrainz",
      metadataUrl: best.recording.id
        ? `https://musicbrainz.org/recording/${best.recording.id}`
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
      const child = spawn(ytDlpPath, args, {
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

  function processAudioPreview({ audioPath, semitones = 0, tempoRate = 1 }) {
    const sourcePath = String(audioPath || "");
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      return Promise.reject(
        new Error("Choose an audio file before applying audio preview."),
      );
    }
    if (!ffmpegPath) {
      return Promise.reject(
        new Error(
          "ffmpeg is unavailable, so audio preview cannot be rendered.",
        ),
      );
    }

    const cleanSemitones = clampNumber(semitones, 0, -12, 12);
    const cleanTempoRate = clampNumber(tempoRate, 1, 0.5, 2);
    const outputPath = path.join(
      previewDir,
      `chordpilot-preview-${Date.now()}-${Math.random().toString(16).slice(2)}.wav`,
    );
    const filter = buildAudioPreviewFilter(cleanSemitones, cleanTempoRate);

    return new Promise((resolve, reject) => {
      const child = spawn(
        ffmpegPath,
        [
          "-y",
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          sourcePath,
          "-vn",
          "-af",
          filter,
          "-ar",
          "48000",
          "-ac",
          "2",
          outputPath,
        ],
        { windowsHide: true },
      );

      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          fs.rmSync(outputPath, { force: true });
          reject(
            new Error((stderr || `ffmpeg exited with code ${code}`).trim()),
          );
          return;
        }
        previews.add(outputPath);
        resolve({
          path: outputPath,
          url: makeUrl(outputPath),
          semitones: cleanSemitones,
          tempoRate: cleanTempoRate,
        });
      });
    });
  }

  function exportAudioTrack({ sourcePath, outputPath, format } = {}) {
    const inputPath = String(sourcePath || "");
    const destinationPath = String(outputPath || "");
    if (!inputPath || !fs.existsSync(inputPath)) {
      return Promise.reject(new Error("Audio source is missing for export."));
    }
    if (!destinationPath) {
      return Promise.reject(
        new Error("Choose an export destination before exporting audio."),
      );
    }
    if (!ffmpegPath) {
      return Promise.reject(
        new Error("ffmpeg is unavailable, so audio cannot be exported."),
      );
    }

    const extension = String(
      format || path.extname(destinationPath).slice(1) || "wav",
    ).toLowerCase();
    return new Promise((resolve, reject) => {
      const child = spawn(
        ffmpegPath,
        [
          "-y",
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          inputPath,
          "-vn",
          ...audioExportArgsForExtension(extension),
          destinationPath,
        ],
        { windowsHide: true },
      );

      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          fs.rmSync(destinationPath, { force: true });
          reject(
            new Error((stderr || `ffmpeg exited with code ${code}`).trim()),
          );
          return;
        }
        resolve({ path: destinationPath, format: extension });
      });
    });
  }

  async function enrichChartPayload(payload) {
    if (payload && payload.stems) {
      if (Array.isArray(payload.stems.stems)) {
        payload.stems.stems = payload.stems.stems.map((stem) => ({
          ...stem,
          url: stem.path ? makeUrl(stem.path) : "",
        }));
      }
      if (Array.isArray(payload.stems.extra_stems)) {
        const combined = payload.stems.stems?.find(stem => stem.name === "vocals")?.path;
        payload.stems.extra_stems = await Promise.all(payload.stems.extra_stems.map(async (stem) => {
          const isVoicePart = stem.name === "vocals_lead" || stem.name === "vocals_backing";
          const exists = stem.path && (isVoicePart ? await usableLeadFile(stem.path, combined) : fs.existsSync(stem.path));
          return {
            ...stem,
            ...(stem.path ? { exists } : {}),
            url: exists ? makeUrl(stem.path) : "",
          };
        }));
      }
      payload.stems = withStemManifest(payload.stems);
    }
    return payload;
  }

  function runBackend(args, input) {
    const melodyVenv=path.join(appRoot,'.tool-cache','melody','venv',process.platform==='win32'?'Scripts':'bin',process.platform==='win32'?'python.exe':'python');
    const optionalPython=args[0]==='analyze-melody'?(configuredEnv.CHORDPILOT_MELODY_PYTHON||(fs.existsSync(melodyVenv)?melodyVenv:null)):
      args[0]==='analyze-drums'?configuredEnv.CHORDPILOT_DRUM_PYTHON:null;
    const candidates = optionalPython
      ? [{command:optionalPython, prefix:[backendScript], env:{PYTHONHOME:'',PYTHONPATH:''}}]
      : Array.isArray(pythonCandidates) ? pythonCandidates : [];
    const errors = [];

    function attempt(index) {
      if (index >= candidates.length) {
        return Promise.reject(
          new Error(errors.join("\n") || "No Python backend could be started."),
        );
      }
      const candidate = candidates[index];
      return new Promise((resolve, reject) => {
        let settled = false;
        log(`backend: trying ${candidate.command}`);
        const child = spawn(
          candidate.command,
          [...(candidate.prefix || [backendScript]), ...args],
          {
            cwd: appRoot,
            env: { ...configuredEnv, ...(candidate.env || {}), ...(youtubeToolsReady ? { CHORDPILOT_FFMPEG: ffmpegPath } : {}) },
            windowsHide: true,
          },
        );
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
            .forEach(log);
        });
        child.on("error", (error) => {
          if (settled) return;
          settled = true;
          const message = `${candidate.command}: ${error.message}`;
          errors.push(message);
          log(`backend: ${message}`);
          attempt(index + 1)
            .then(resolve)
            .catch(reject);
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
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
              const reviewedContourExport = args[0] === "export" && args[4] === "--reviewed-melody-contour";
              if ((reviewedContourExport || ['analyze-drums','analyze-melody','analyze-structure','prepare-stems','export-reviewed-drum-velocity','prepare-drum-velocity-review','import-vocal-pair','generate-vocal-pair'].includes(args[0])) && failure?.ok === false && failure.error) { reject(new Error(failure.error)); return; }
            } catch (_) { /* Interpreter startup failures still try the next candidate. */ }
            const message = `${candidate.command}: ${stderr || `exited with code ${code}`}`;
            errors.push(message);
            log(`backend: ${candidate.command} failed, trying next option`);
            attempt(index + 1)
              .then(resolve)
              .catch(reject);
            return;
          }
          try {
            const payload = JSON.parse(stdout);
            log("backend: complete");
            resolve(payload);
          } catch (error) {
            reject(
              new Error(`Backend returned invalid JSON: ${error.message}`),
            );
          }
        });
        if (input) {
          child.stdin.write(input);
        }
        child.stdin.end();
      });
    }

    return attempt(0);
  }

  async function analyze({ audioPath, mode = "fast", options = {} } = {}) {
    const chart = await enrichChartPayload(
      await runBackend([
        "analyze",
        audioPath,
        "--mode",
        mode,
        "--options",
        JSON.stringify(options),
      ]),
    );
    rememberStudySources(audioPath, chart);
    return chart;
  }

  async function analyzeStructure({audioPath,grid} = {}) {
    if(typeof audioPath!=='string'||!fs.existsSync(audioPath))throw Error('Original audio is unavailable.');
    if(!grid || !Number.isFinite(grid.duration) || grid.duration<0 || !Array.isArray(grid.bars) || grid.bars.length>32768
      || grid.bars.some(bar=>!bar || !Number.isFinite(bar.start)))throw Error('Structure grid needs finite duration and bar times.');
    const input=JSON.stringify({duration:grid.duration,bars:grid.bars.map(bar=>({start:bar.start})),
      ...(typeof grid.bar_alignment==='string'?{bar_alignment:grid.bar_alignment.slice(0,160)}:{})});
    if(Buffer.byteLength(input)>2*1024*1024)throw Error('Structure grid is too large.');
    return runBackend(['analyze-structure',audioPath,'--grid','-'],input);
  }

  function rememberStudySources(audioPath, chart) {
    if (!audioPath) return;
    const stems = chart?.stems?.ok ? chart.stems.stems || [] : [];
    const paths = Object.fromEntries(stems.filter((stem) => stem?.path && stem.name !== 'vocals_lead').map((stem) => [stem.name, stem.path]));
    const lead = isolatedLeadLane(chart?.stems);
    if (lead?.path) paths.vocals_lead = lead.path;
    studySourcePaths.set(path.resolve(audioPath), paths);
  }

  function resolveStudySourcePaths(audioPath, sources) {
    if (!audioPath || typeof audioPath !== "string") throw new Error("Original audio is unavailable.");
    validateStudyInputs(sources, 0, 1);
    const available = { ...(studySourcePaths.get(path.resolve(audioPath)) || {}), full_mix: audioPath };
    return Object.fromEntries(sources.map((name) => {
      if (!available[name] || !fs.existsSync(available[name])) throw new Error(`Selected source ${name} is unavailable. Run high-quality analysis to prepare stems.`);
      return [name, available[name]];
    }));
  }

  async function analyzeRange({ audioPath, sourcePaths, start, end, options = {} } = {}) {
    validateStudyInputs(Object.keys(sourcePaths || {}), start, end);
    return runBackend(["analyze-range", audioPath, "--sources", JSON.stringify(sourcePaths), "--start", String(start), "--end", String(end), "--options", JSON.stringify(options)]);
  }

  async function prepareStems({audioPath, options = {}} = {}) {
    if (typeof audioPath !== 'string' || !fs.existsSync(audioPath)) throw new Error('Original audio is unavailable.');
    const cliArgs = ['prepare-stems', audioPath];
    if (options && typeof options === 'object') {
      if (options.demucs_model) cliArgs.push('--model', String(options.demucs_model));
      if (['auto', 'demucs', 'roformer'].includes(options.vocal_separator)) {
        cliArgs.push('--vocal-separator', options.vocal_separator);
      }
      if (options.dereverb === true) cliArgs.push('--dereverb');
    }
    const stems = (await enrichChartPayload({stems:await runBackend(cliArgs)})).stems;
    if (!stems?.ok) throw new Error(stems?.error || 'Stem preparation failed.');
    rememberStudySources(audioPath,{stems});
    return stems;
  }

  async function analyzeDrums({audioPath,sourcePaths,force=false} = {}) {
    const sources = sourcePaths || resolveStudySourcePaths(audioPath,['drums']);
    if (!sources.drums || !fs.existsSync(sources.drums)) throw new Error('Drum stem is unavailable. Prepare stems first.');
    const result = await runBackend(['analyze-drums',sources.drums,...(force ? ['--force'] : [])]);
    if (!result?.ok) throw new Error(result?.error || 'Drum transcription failed.');
    return result;
  }

  async function analyzeMelody({audioPath,sourcePaths,force=false,language='auto',melodySource} = {}) {
    const requestLead=melodySource==='vocals_lead';
    const registered=sourcePaths || (requestLead
      ? (typeof audioPath==='string' && studySourcePaths.get(path.resolve(audioPath))) || {}
      : resolveStudySourcePaths(audioPath,['vocals']));
    const lead=requestLead && await usableLeadFile(registered.vocals_lead,registered.vocals);
    const source=lead?'vocals_lead':'vocals';
    const file=lead?registered.vocals_lead:registered.vocals;
    if(!file || !fs.existsSync(file))throw new Error('Vocal stem is unavailable. Prepare stems first.');
    const selectedLanguage=['en','zh','yue','ja'].includes(language)?language:'auto';
    const result=await runBackend(['analyze-melody',file,'--language',selectedLanguage,...(force?['--force']:[])]);
    if(!result?.ok || !Array.isArray(result.events))throw new Error(result?.error || 'Melody transcription failed.');
    return requestLead?{...result,source,...(!lead?{source_fallback:'vocals_lead'}:{})}:result;
  }

  async function exportChart({ chart, format, outputPath } = {}) {
    const inputPath = path.join(
      tempDir,
      `chordpilot-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
    );
    fs.writeFileSync(inputPath, JSON.stringify(chart, null, 2), "utf8");
    try {
      return await runBackend(["export", inputPath, format, outputPath]);
    } finally {
      fs.rmSync(inputPath, { force: true });
    }
  }

  async function exportReviewedMelodyMidi({ sessionPath, contourPath, outputPath, track, editedProjection,
    drumReviewPath, generatedAccompaniment } = {}) {
    if (!["melody", "all"].includes(track)) throw Error("Choose lead melody or all detected tracks.");
    if (![sessionPath, contourPath, outputPath].every(value => typeof value === "string" && path.isAbsolute(value))) {
      throw Error("Choose a saved session, its reviewed contour, and a MIDI output.");
    }
    // The backend verifies the exact original session bytes and the matching note edges.
    const args = ["export", sessionPath, "midi", outputPath,
      "--reviewed-melody-contour", contourPath, "--midi-track", track];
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
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  async function exportSavedClick({ sessionPath, outputPath, grouping } = {}) {
    if (!["saved", "dotted-quarter"].includes(grouping)) throw new Error("Select a click grouping.");
    if (typeof sessionPath !== "string" || !fs.existsSync(sessionPath)) throw new Error("Select an existing saved session.");
    if (typeof outputPath !== "string" || path.extname(outputPath).toLowerCase() !== ".wav") throw new Error("Choose a new WAV file.");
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
    const temporaryPath = `${sessionPath}.${crypto.randomUUID()}.part`;
    try {
      const payload = session?.chart?.stems ? {
        ...session, chart: { ...session.chart, stems: withStemManifest(session.chart.stems) },
      } : session;
      fs.writeFileSync(temporaryPath, JSON.stringify(payload, null, 2), { encoding: "utf8", flag: "wx" });
      fs.renameSync(temporaryPath, sessionPath);
    } finally {
      if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
    }
    return { path: sessionPath };
  }

  async function readSessionFile(sessionPath) {
    const session = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
    if (session?.audio?.path) {
      session.audio = {
        ...session.audio,
        name: session.audio.name || path.basename(session.audio.path),
        url: makeUrl(session.audio.path),
        coverUrl:
          session.audio.coverPath && fs.existsSync(session.audio.coverPath)
            ? makeUrl(session.audio.coverPath)
            : session.audio.coverUrl || "",
        exists: fs.existsSync(session.audio.path),
      };
    }
    if (session?.chart) {
      session.chart = await enrichChartPayload(session.chart);
    }
    rememberStudySources(session?.audio?.path, session?.chart);
    return { path: sessionPath, session };
  }

  function cleanup() {
    previews.forEach((previewPath) => fs.rmSync(previewPath, { force: true }));
    previews.clear();
  }

  return {
    buildAudioPayload,
    exportSavedClick,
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
  validateStudyInputs,
  createChordPilotServices,
  buildAudioPreviewFilter,
  normalizeYoutubeUrl,
  safeFileName,
  shouldShowBackendLog,
};
