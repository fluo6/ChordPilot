const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { markContradictoryStructureSource, savedSourceHash, audioContentHash, savedStemHash, captureComponentRevisions, verifyStemContent } = require("../runtime/source-identity");
const { approvedOnlineCover } = require("../runtime/cover-art");
const { sessionSchemaError } = require("../runtime/session-schema");
const { sanitizePublicLogText } = require("./work-queue");
const { renameWithWindowsRetry, safeRemoveSync } = require("../runtime/chordpilot-services");
const { withStemManifest, preferredRows, combinedVocalLane, isolatedLeadLane, markLyricSourceReview } = require("../renderer/stem-manifest");

const UUID_PATTERN = /^[a-f0-9-]{36}$/;
const ANALYSIS_CACHE_DIRECTORIES = ["decoded", "analysis", "stems", "history"];
const MODEL_CACHE_DIRECTORIES = ["torch"];

class StorageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "StorageError";
    this.code = code;
  }
}

function assertContained(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new StorageError("PATH_OUTSIDE_DATA_ROOT", "Stored file is outside the ChordPilot data root.");
  }
}

function assertUuid(id, label = "media") {
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
    throw new StorageError(`INVALID_${label.toUpperCase()}_ID`, `Invalid ${label} ID.`);
  }
  return String(id);
}

function sanitizeName(value, fallback = "media") {
  const leaf = String(value || "").trim().split(/[\\/]/).pop();
  const name = leaf.replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-").trim();
  return !name || name === "." || name === ".." ? fallback : name;
}

function extensionFor(name, fallback = "bin") {
  const extension = path.extname(name).slice(1).toLowerCase().replace(/[^a-z0-9]/g, "");
  return extension || fallback;
}

function normalizeExtension(value, fallback = "bin") {
  const extension = String(value || "").replace(/^\./, "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return extension || fallback;
}

function privatePath(record, filePath) {
  Object.defineProperty(record, "path", {
    value: filePath,
    enumerable: false,
    writable: false,
    configurable: false
  });
  return record;
}

function isLocationMetadataKey(key) {
  const normalized = String(key).replace(/[_-]/g, "").toLowerCase();
  return ["path", "url", "uri", "src", "location", "directory"].includes(normalized)
    || normalized.startsWith("path")
    || normalized.endsWith("path")
    || normalized.endsWith("src")
    || normalized.endsWith("uri")
    || normalized.endsWith("url")
    || normalized.endsWith("location")
    || normalized.endsWith("directory");
}

function isFilesystemLocation(value) {
  if (typeof value !== "string") return false;
  const location = value.trim();
  if (!location) return false;
  return /^file:/i.test(location)
    || path.isAbsolute(location)
    || /^[a-z]:/i.test(location)
    || /^\\\\/.test(location)
    || /^~[\\/]/.test(location)
    || /^\.{1,2}(?:[\\/]|$)/.test(location)
    || location.includes("/")
    || location.includes("\\")
    || Boolean(path.extname(location));
}

function shouldRedactLocationMetadata(key, value) {
  const normalized = String(key).replace(/[_-]/g, "").toLowerCase();
  // Backend select_high_quality_chord_source uses this exact musical label,
  // not a filesystem location. Do not relax redaction for arbitrary strings.
  if (normalized === "source" && value === "other/accompaniment stem") return false;
  return isLocationMetadataKey(key)
    || (["source", "file"].includes(normalized) && isFilesystemLocation(value));
}

function isOpaqueMediaUrl(key, value, record) {
  return String(key).toLowerCase() === "url"
    && UUID_PATTERN.test(String(record?.id || ""))
    && value === `/api/media/${record.id}`;
}

// Review bases and verification receipts are JSON strings, not ordinary
// object properties. A native chart embeds its local source path in the
// first basis slot. Do not publish that path or silently revive stale edits.
const REVIEW_REVALIDATE = "Review requires revalidation after portable redaction.";
function redactReviewBasis(serialized, chartSource, options) {
  let basis;
  try { basis = JSON.parse(serialized); } catch (_) {
    return isFilesystemLocation(serialized) ? REVIEW_REVALIDATE : serialized;
  }
  if (!Array.isArray(basis) || ![6,7].includes(basis.length) ||
      !Number.isFinite(basis[1]) || !Number.isFinite(basis[2])) {
    return isFilesystemLocation(serialized) ? REVIEW_REVALIDATE : serialized;
  }
  if (basis[0] !== chartSource) return REVIEW_REVALIDATE;
  // This is the one deliberate portable identity projection. Everything
  // else must retain its exact basis; redacted nested options need review.
  basis[0] = null;
  const json = JSON.stringify(basis);
  const redacted = JSON.stringify(redactLocationMetadata(basis, options, chartSource));
  return json === redacted ? json : REVIEW_REVALIDATE;
}
function redactVerificationReceipt(value, options, chartSource) {
  const copy = redactLocationMetadata(value, options, chartSource);
  if (typeof value?.events !== "string") return copy;
  try {
    const events = JSON.parse(value.events);
    if (JSON.stringify(events) !== JSON.stringify(redactLocationMetadata(events, options, chartSource))) {
      copy.events = REVIEW_REVALIDATE;
    }
  } catch (_) {
    if (isFilesystemLocation(value.events)) copy.events = REVIEW_REVALIDATE;
  }
  return copy;
}
function redactLocationMetadata(value, { preserveOpaqueMediaUrls = false } = {}, inheritedChartSource = null) {
  const options = { preserveOpaqueMediaUrls };
  if (Array.isArray(value)) {
    return value.map((child) => redactLocationMetadata(child, options, inheritedChartSource));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const chartSource = Array.isArray(value.bars)
    ? (typeof value.source_path === "string" ? value.source_path : null) : inheritedChartSource;
  const isReview = typeof value.basis === "string";
  return Object.fromEntries(Object.entries(value)
    .filter(([key, child]) => !shouldRedactLocationMetadata(key, child)
      || (key === "coverUrl" && approvedOnlineCover(value))
      || (preserveOpaqueMediaUrls && isOpaqueMediaUrl(key, child, value)))
    .map(([key, child]) => {
      if (isReview && key === "basis") return [key, redactReviewBasis(child, chartSource, options)];
      if (isReview && key === "verified" && child && typeof child === "object") {
        return [key, redactVerificationReceipt(child, options, chartSource)];
      }
      return [key, redactLocationMetadata(child, options, chartSource)];
    }));
}

const redactPaths = redactLocationMetadata;

function readableMediaFile(filePath) {
  if (!filePath) return false;
  try {
    const stats = fs.lstatSync(filePath);
    if (!stats.isFile() || stats.size === 0) return false;
    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch { return false; }
}

function referenceFrom(value) {
  if (!value || typeof value !== "object" || !UUID_PATTERN.test(String(value.id || ""))) return null;
  const ref = {id: value.id};
  if (typeof value.name === "string" && value.name.trim()) ref.name = sanitizeName(value.name.split(/[\\/]/).pop(), "media");
  if (typeof value.extension === "string" && /^[a-z0-9]+$/i.test(value.extension)) ref.extension = value.extension;
  if (["source","stem","preview","cover","export","generated"].includes(value.kind)) ref.kind = value.kind;
  return ref;
}

function safeSessionStem(stem) {
  const safe = redactPaths(stem);
  if (safe && typeof safe === "object" && !Array.isArray(safe)) {
    if (!UUID_PATTERN.test(String(safe.id || ""))) delete safe.id;
    if (typeof safe.name === "string") {
      if (safe.name.trim()) safe.name = sanitizeName(safe.name.split(/[\\/]/).pop(), "stem");
      else delete safe.name;
    }
    if ("extension" in safe && !(typeof safe.extension === "string" && /^[a-z0-9]+$/i.test(safe.extension))) delete safe.extension;
    if ("kind" in safe && !["source","stem","preview","cover","export","generated"].includes(safe.kind)) delete safe.kind;
  }
  return safe;
}

function audioSessionMetadata(value) {
  const result = {};
  for (const field of ["name","title","artist","album","genre","date","track","extension","metadataSource"]) {
    const text = value?.[field];
    if (typeof text === "string" && text.trim()) result[field] = field === "name"
      ? sanitizeName(text.split(/[\\/]/).pop(), "audio") : text;
  }
  const coverUrl = approvedOnlineCover(value);
  if (coverUrl) result.coverUrl = coverUrl;
  if (typeof value?.comment === "string") result.comment = value.comment;
  if (Number.isFinite(value?.size) && value.size >= 0) result.size = value.size;
  if (typeof value?.content_sha256 === "string" && /^[a-f0-9]{64}$/i.test(value.content_sha256)) {
    result.content_sha256 = value.content_sha256.toLowerCase();
  }
  return result;
}

function assertSessionSchema(session) {
  const error = sessionSchemaError(session);
  if (error) throw new StorageError("INVALID_SESSION", error);
  return session;
}

function createStorage({ root, cacheRoot: configuredCacheRoot, randomUUID = crypto.randomUUID, now = () => new Date().toISOString() } = {}) {
  if (!root) {
    throw new StorageError("DATA_ROOT_REQUIRED", "A ChordPilot data root is required.");
  }

  const dataRoot = path.resolve(root);
  const directories = {
    media: path.join(dataRoot, "media"),
    generated: path.join(dataRoot, "generated"),
    sessions: path.join(dataRoot, "sessions"),
    cache: path.join(dataRoot, "cache"),
    tmp: path.join(dataRoot, "tmp")
  };
  const cacheRoot = path.resolve(configuredCacheRoot || directories.cache);
  assertContained(dataRoot, cacheRoot);

  function ensureOwnedDirectory(parent, directory) {
    assertContained(parent, directory);
    try {
      const stats = fs.lstatSync(directory);
      if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error("invalid directory");
    } catch (_error) {
      throw new StorageError("INVALID_DATA_DIRECTORY", "Configured ChordPilot storage is invalid.");
    }
    return directory;
  }

  function ensureDirectory(key) {
    const directory = directories[key];
    return ensureOwnedDirectory(dataRoot, directory);
  }

  function directoryKeyForKind(kind) {
    return kind === "source" ? "media" : "generated";
  }

  function directoryForKind(kind) {
    return ensureDirectory(directoryKeyForKind(kind));
  }

  function initialize() {
    for (const directory of Object.values(directories)) {
      fs.mkdirSync(directory, { recursive: true });
    }
    Object.keys(directories).forEach(ensureDirectory);
    fs.mkdirSync(cacheRoot, { recursive: true });
    ensureOwnedDirectory(cacheRoot, cacheRoot);
    for (const child of [...ANALYSIS_CACHE_DIRECTORIES, ...MODEL_CACHE_DIRECTORIES]) {
      fs.mkdirSync(path.join(cacheRoot, child), { recursive: true });
      ensureOwnedDirectory(cacheRoot, path.join(cacheRoot, child));
    }
  }

  function directoryUsage(directory, { include = () => true } = {}) {
    let count = 0;
    let bytes = 0;
    const visit = (current) => {
      if (current === directory) ensureOwnedDirectory(directory, current);
      else {
        try { ensureOwnedDirectory(directory, current); }
        catch (err) { if (err?.code === "ENOENT" || err?.code === "INVALID_DATA_DIRECTORY") return; throw err; }
      }
      let entries;
      try { entries = fs.readdirSync(current, { withFileTypes: true }); }
      catch (err) { if (current !== directory && err?.code === "ENOENT") return; throw err; }
      for (const entry of entries) {
        const candidate = path.join(current, entry.name);
        assertContained(directory, candidate);
        let stats;
        try { stats = fs.lstatSync(candidate); }
        catch (err) { if (err?.code === "ENOENT") continue; throw err; }
        if (stats.isSymbolicLink()) {
          throw new StorageError("INVALID_DATA_DIRECTORY", "Configured ChordPilot storage is invalid.");
        }
        if (stats.isDirectory()) visit(candidate);
        else if (stats.isFile() && include(candidate)) {
          count += 1;
          bytes += stats.size;
        }
      }
    };
    visit(directory);
    return { count, bytes };
  }

  function combinedUsage(names) {
    return names.reduce((total, name) => {
      const directory = path.join(cacheRoot, name);
      ensureOwnedDirectory(cacheRoot, directory);
      const usage = directoryUsage(directory);
      return { count: total.count + usage.count, bytes: total.bytes + usage.bytes };
    }, { count: 0, bytes: 0 });
  }

  function summary() {
    const media = ensureDirectory("media");
    const generated = ensureDirectory("generated");
    const sessions = ensureDirectory("sessions");
    return {
      media: directoryUsage(media, { include: (file) => !file.endsWith(".json") && !file.endsWith(".part") }),
      generated: directoryUsage(generated, { include: (file) => (!file.endsWith(".json") || file.includes(".data.json")) && !file.endsWith(".part") }),
      sessions: directoryUsage(sessions, { include: (file) => file.endsWith(".json") }),
      analysis: combinedUsage(ANALYSIS_CACHE_DIRECTORIES),
      models: combinedUsage(MODEL_CACHE_DIRECTORIES)
    };
  }

  function cacheTargets(scope) {
    if (scope === "analysis") return ANALYSIS_CACHE_DIRECTORIES;
    if (scope === "models") return MODEL_CACHE_DIRECTORIES;
    if (scope === "all") return [...ANALYSIS_CACHE_DIRECTORIES, ...MODEL_CACHE_DIRECTORIES];
    throw new StorageError("INVALID_CACHE_SCOPE", "Invalid cache scope.");
  }

  function clearCache(scope) {
    const targets = cacheTargets(String(scope || ""));
    const directoriesToClear = targets.map((name) => {
      const directory = path.join(cacheRoot, name);
      ensureOwnedDirectory(cacheRoot, directory);
      directoryUsage(directory);
      return directory;
    });
    for (const directory of directoriesToClear) {
      const trash = path.join(cacheRoot, `.clear-${path.basename(directory)}-${crypto.randomUUID()}`);
      assertContained(cacheRoot, trash);
      renameWithWindowsRetry(directory, trash);
      try {
        fs.mkdirSync(directory);
      } catch (error) {
        renameWithWindowsRetry(trash, directory);
        throw error;
      }
      safeRemoveSync(trash, { recursive: true });
    }
    return summary();
  }

  function newId(label) {
    return assertUuid(randomUUID(), label);
  }

  function createTempPath(suffix = ".part") {
    const tmpDirectory = ensureDirectory("tmp");
    const safeSuffix = String(suffix || ".part").replace(/[^a-zA-Z0-9._-]/g, "");
    const tempPath = path.join(tmpDirectory, `${newId("media")}${safeSuffix || ".part"}`);
    assertContained(tmpDirectory, tempPath);
    return tempPath;
  }

  function createGeneratedPath(suffix = ".part") {
    const generatedDirectory = ensureDirectory("generated");
    const safeSuffix = String(suffix || ".part").replace(/[^a-zA-Z0-9._-]/g, "");
    const generatedPath = path.join(generatedDirectory, `${newId("media")}${safeSuffix || ".part"}`);
    assertContained(generatedDirectory, generatedPath);
    return generatedPath;
  }

  function fsyncFile(filePath) {
    let descriptor;
    try {
      descriptor = fs.openSync(filePath, "r+");
      fs.fsyncSync(descriptor);
    } catch (error) {
      if (error.code === "EPERM" || error.code === "EINVAL" || error.code === "EBADF" || error.code === "EROFS") {
        return;
      }
      throw error;
    } finally {
      if (descriptor !== undefined) {
        try { fs.closeSync(descriptor); } catch (_error) {}
      }
    }
  }

  function writeAtomicFile(directoryKey, destination, content) {
    const directory = ensureDirectory(directoryKey);
    const partPath = `${destination}.part`;
    assertContained(directory, destination);
    assertContained(directory, partPath);
    let descriptor;
    try {
      try {
        descriptor = fs.openSync(partPath, "w", 0o600);
        fs.writeFileSync(descriptor, content);
        try {
          fs.fsyncSync(descriptor);
        } catch (error) {
          if (error.code !== "EPERM" && error.code !== "EINVAL" && error.code !== "EBADF") throw error;
        }
      } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
      }
      renameWithWindowsRetry(partPath, destination);
    } catch (error) {
      safeRemoveSync(partPath);
      throw error;
    }
  }

  function writeMetadata(directoryKey, record) {
    const directory = ensureDirectory(directoryKey);
    const metadataPath = path.join(directory, `${record.id}.json`);
    assertContained(directory, metadataPath);
    writeAtomicFile(directoryKey, metadataPath, `${JSON.stringify(record)}\n`);
  }

  function removeOwnedFile(directoryKey, filePath) {
    const directory = ensureDirectory(directoryKey);
    assertContained(directory, filePath);
    fs.rmSync(filePath, { force: true });
  }

  function publicRecord(record) {
    if (!record) return null;
    const { id, kind, name, extension, size, createdAt } = record;
    return { id, kind, name, extension, size, url: `/api/media/${id}`, createdAt };
  }

  function readMedia(id) {
    const mediaId = assertUuid(id, "media");
    let directory;
    let metadataPath;
    for (const [directoryKey, candidate] of [["media", directories.media], ["generated", directories.generated]]) {
      ensureDirectory(directoryKey);
      const possiblePath = path.join(candidate, `${mediaId}.json`);
      assertContained(candidate, possiblePath);
      if (fs.existsSync(possiblePath)) {
        directory = candidate;
        metadataPath = possiblePath;
        break;
      }
    }
    if (!metadataPath) return null;

    ensureDirectory(directory === directories.media ? "media" : "generated");
    const metadataStats = fs.lstatSync(metadataPath);
    if (!metadataStats.isFile() || metadataStats.isSymbolicLink()) {
      throw new StorageError("INVALID_MEDIA_METADATA", "Stored media metadata is invalid.");
    }

    let stored;
    try {
      stored = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
    } catch (_error) {
      throw new StorageError("INVALID_MEDIA_METADATA", "Stored media metadata is invalid.");
    }
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
      throw new StorageError("INVALID_MEDIA_METADATA", "Stored media metadata is invalid.");
    }
    const extension = normalizeExtension(stored.extension);
    const expectedFilename = extension === "json" ? `${mediaId}.data.json` : `${mediaId}.${extension}`;
    if (
      stored.id !== mediaId ||
      typeof stored.filename !== "string" ||
      path.basename(stored.filename) !== stored.filename ||
      stored.filename !== expectedFilename
    ) {
      throw new StorageError("INVALID_MEDIA_METADATA", "Stored media metadata is invalid.");
    }
    ensureDirectory(directory === directories.media ? "media" : "generated");
    const filePath = path.resolve(directory, stored.filename);
    assertContained(directory, filePath);
    if (!fs.existsSync(filePath)) return null;
    const stats = fs.lstatSync(filePath);
    if (stats.isSymbolicLink()) {
      throw new StorageError("INVALID_MEDIA_FILE", "Stored media is unavailable.");
    }
    // Missing, empty, and directory placeholders remain recoverable by the
    // same media ID. Do not let them abort reopening a saved chart.
    if (!stats.isFile() || stats.size === 0) return null;
    try { fs.accessSync(filePath, fs.constants.R_OK); } catch { return null; }
    return privatePath({
      id: mediaId,
      kind: String(stored.kind || "generated"),
      name: sanitizeName(stored.name, "media"),
      extension,
      size: stats.size,
      url: `/api/media/${mediaId}`,
      createdAt: String(stored.createdAt || "")
    }, filePath);
  }

  function resolveMedia(id) {
    return readMedia(id);
  }

  function publicMedia(id) {
    return publicRecord(readMedia(id));
  }

  function associateStudyStems(mediaId, stems, extraStems) {
    const source = readMedia(mediaId);
    if (!source || source.kind !== "source") throw new StorageError("INVALID_STUDY", "Original audio is unavailable.");
    const metadataPath = path.join(ensureDirectory("media"), `${source.id}.json`);
    const record = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
    // Rebuild from the backend manifest so removed lanes lose their associations.
    const associations = {}, hashes = {};
    const remember = (name, stem) => {
      associations[name] = stem.id;
      if (savedStemHash(stem)) hashes[name] = savedStemHash(stem);
    };
    const available = [];
    for (const stem of stems || []) {
      if (!["bass", "other", "vocals", "drums"].includes(stem?.name)) {
        throw new StorageError("INVALID_STUDY", "Selected stem is unavailable.");
      }
      // Never accept paths or a client URL as media. Fail closed on malformed IDs,
      // wrong kinds or registry errors, even if this take would lose a duplicate tie.
      if (!stem.id && (stem.exists === false || stem.status === "missing")) continue;
      const media = readMedia(stem.id);
      if (media && media.kind !== "stem") throw new StorageError("INVALID_STUDY", "Selected stem is unavailable.");
      if (!media || !media.size || stem.exists === false || stem.status === "missing") continue;
      available.push(stem);
    }
    for (const stem of preferredRows(available)) {
      if (stem.name !== "vocals") remember(stem.name, stem);
    }
    const combined = combinedVocalLane({ stems: available });
    if (combined) remember("vocals", combined);
    const lead = isolatedLeadLane({ ok: true, extra_stems: extraStems });
    if (lead?.id) {
      const media = readMedia(lead.id);
      if (media?.kind === 'stem' && media.size > 0 && media.id !== associations.vocals) remember("vocals_lead", lead);
    }
    writeMetadata("media", { ...record, study_stems: associations, study_stem_hashes: hashes });
  }

  function registeredStudyTakeHashes(mediaId, paths) {
    const source = readMedia(mediaId);
    if (!source || source.kind !== "source") throw new StorageError("INVALID_STUDY", "Original audio is unavailable.");
    const record = JSON.parse(fs.readFileSync(path.join(ensureDirectory("media"), `${source.id}.json`), "utf8"));
    const result = {};
    for (const [name, file] of Object.entries(paths)) {
      if (name === "full_mix") continue;
      const registered = record.study_stems?.[name] && readMedia(record.study_stems[name]);
      if (!registered || registered.kind !== "stem" || registered.path !== file) {
        throw new StorageError("INVALID_STUDY", `The ${name} take has changed. Prepare stems again.`);
      }
      const hash = record.study_stem_hashes?.[name];
      if (hash) result[name] = hash;
    }
    return result;
  }

  function resolveMelodySources(mediaId, requested, expectedStemIds) {
    if (requested !== 'vocals_lead') return resolveStudySources(mediaId, ['vocals'], expectedStemIds);
    const source = readMedia(mediaId);
    if (!source || source.kind !== 'source') throw new StorageError('INVALID_STUDY', 'Original audio is unavailable.');
    const metadataPath = path.join(ensureDirectory('media'), `${source.id}.json`);
    const ids = JSON.parse(fs.readFileSync(metadataPath, 'utf8')).study_stems || {};
    // Only inspect server-owned associations; no client file paths or identifiers.
    function readOptional(id) {
      try { return id ? readMedia(id) : null; }
      catch (error) { if (!(error instanceof StorageError)) throw error; return null; }
    }
    const lead = readOptional(ids.vocals_lead);
    if (lead?.kind === 'stem' && lead.size > 0 && lead.id !== ids.vocals) {
      const vocals = readOptional(ids.vocals);
      if (expectedStemIds !== undefined && (expectedStemIds?.vocals_lead !== lead.id ||
          (expectedStemIds?.vocals ?? null) !== (vocals?.kind === 'stem' && vocals.size > 0 ? vocals.id : null))) {
        throw new StorageError('INVALID_STUDY', 'The vocal take has changed. Prepare stems again or choose combined vocals.');
      }
      return { ...(vocals?.kind === 'stem' && vocals.size > 0 ? { vocals: vocals.path } : {}), vocals_lead: lead.path };
    }
    if (expectedStemIds !== undefined && expectedStemIds?.vocals_lead && ids.vocals_lead !== expectedStemIds.vocals_lead) {
      throw new StorageError('INVALID_STUDY', 'The vocal take has changed. Prepare stems again or choose combined vocals.');
    }
    return resolveStudySources(mediaId, ['vocals'], expectedStemIds);
  }

  function resolveStudySources(mediaId, names, expectedStemIds) {
    const { validateStudyInputs } = require("../runtime/chordpilot-services");
    try { validateStudyInputs(names, 0, 1); } catch (error) { throw new StorageError("INVALID_STUDY", error.message); }
    const source = readMedia(mediaId);
    if (!source || source.kind !== "source") throw new StorageError("INVALID_STUDY", "Original audio is unavailable.");
    const metadataPath = path.join(ensureDirectory("media"), `${source.id}.json`);
    const associations = JSON.parse(fs.readFileSync(metadataPath, "utf8")).study_stems || {};
    return Object.fromEntries(names.map((name) => {
      const media = name === "full_mix" ? source : associations[name] ? readMedia(associations[name]) : null;
      if (!media || (name !== "full_mix" && (media.kind !== "stem" || !media.size))) {
        throw new StorageError("INVALID_STUDY", `Selected source ${name} is unavailable. Run high-quality analysis to prepare stems.`);
      }
      // Reopened sessions and other tabs can have older takes. The client
      // can veto a mismatch, but cannot supply a file or change the association.
      if (name !== "full_mix" && expectedStemIds !== undefined && expectedStemIds?.[name] !== media.id) {
        throw new StorageError("INVALID_STUDY", `The ${name} take has changed. Prepare stems again or choose Full Mix.`);
      }
      return [name, media.path];
    }));
  }

  async function commitMedia({ tempPath, originalName, kind = "generated", expectedContentHash = null } = {}) {
    if (!tempPath) {
      throw new StorageError("TEMP_FILE_REQUIRED", "A temporary media file is required.");
    }
    const tmpDirectory = ensureDirectory("tmp");
    assertContained(tmpDirectory, tempPath);
    const sourcePath = path.resolve(tempPath);
    if (!readableMediaFile(sourcePath)) {
      throw new StorageError("TEMP_FILE_MISSING", "The temporary media file is unavailable.");
    }

    const directoryKey = directoryKeyForKind(kind);
    const directory = directoryForKind(kind);
    const id = newId("media");
    const name = sanitizeName(originalName, "media");
    const extension = extensionFor(name, extensionFor(sourcePath.replace(/\.part$/i, "")));
    const filename = extension === "json" ? `${id}.data.json` : `${id}.${extension}`;
    const destination = path.join(directory, filename);
    const destinationPart = `${destination}.part`;
    assertContained(directory, destination);
    assertContained(directory, destinationPart);

    try {
      ensureDirectory(directoryKey);
      const checkAudio = kind === "source" || kind === "stem";
      const changed = () => new StorageError("MEDIA_CHANGED", "Source audio changed while publishing the take. Prepare the current take again.");
      const digest = async file => {
        try { return await audioContentHash(file); } catch (_) { throw changed(); }
      };
      const expected = checkAudio ? expectedContentHash || await digest(sourcePath) : null;
      fs.copyFileSync(sourcePath, destinationPart, fs.constants.COPYFILE_EXCL);
      if (!readableMediaFile(destinationPart)) throw new StorageError("TEMP_FILE_MISSING", "The temporary media file is unavailable.");
      ensureDirectory(directoryKey);
      fsyncFile(destinationPart);
      if (expected && await digest(destinationPart) !== expected) throw changed();
      ensureDirectory(directoryKey);
      renameWithWindowsRetry(destinationPart, destination);
      ensureDirectory(directoryKey);
      const stats = fs.statSync(destination);
      const record = { id, kind: String(kind), name, extension, size: stats.size, filename, createdAt: String(now()) };
      writeMetadata(directoryKey, record);
      removeOwnedFile("tmp", sourcePath);
      return privatePath({ ...publicRecord(record) }, destination);
    } catch (error) {
      console.error("commitMedia error:", error);
      try {
        removeOwnedFile(directoryKey, destinationPart);
        removeOwnedFile(directoryKey, destination);
        removeOwnedFile(directoryKey, path.join(directory, `${id}.json`));
      } catch (_cleanupError) {
        // The original storage error is more useful to the caller.
      }
      if (error instanceof StorageError) throw error;
      throw new StorageError("MEDIA_COMMIT_FAILED", "Could not store media.");
    }
  }

  // Roll back only records created by an upload whose ID was never returned.
  // This is an internal receipt, not a client-facing delete endpoint.
  function discardUnpublishedMedia(media) {
    const id = assertUuid(media.id, "media");
    const directoryKey = directoryKeyForKind(media.kind);
    const directory = ensureDirectory(directoryKey);
    const extension = normalizeExtension(media.extension);
    const filename = extension === "json" ? `${id}.data.json` : `${id}.${extension}`;
    const file = path.join(directory, filename);
    if (media.path && path.resolve(media.path) !== file) throw new StorageError("INVALID_MEDIA_FILE", "Stored media is unavailable.");
    removeOwnedFile(directoryKey, file);
    removeOwnedFile(directoryKey, path.join(directory, `${id}.json`));
  }

  async function registerExisting({ sourcePath, originalName, kind = "generated", copy = true } = {}) {
    if (!readableMediaFile(sourcePath)) {
      throw new StorageError("SOURCE_FILE_MISSING", "The source media file is unavailable.");
    }
    const sourceExtension = extensionFor(sourcePath);
    let name = sanitizeName(originalName || path.basename(sourcePath), "media");
    if (!path.extname(name) && sourceExtension && sourceExtension !== "bin") {
      name = `${name}.${sourceExtension}`;
    }
    const extension = extensionFor(name, sourceExtension);
    const tempPath = createTempPath(`.${extension}.part`);
    let expectedContentHash = null;
    try {
      if (copy) {
        ensureDirectory("tmp");
        // Copying occurs after inference. Check both ends of the copy using
        // bytes rather than timestamps; preserve the original and prior IDs.
        const checkAudio = kind === "source" || kind === "stem";
        const changed = () => new StorageError("MEDIA_CHANGED", "Source audio changed while registering the take. Prepare the current take again.");
        const digest = async file => {
          try { return await audioContentHash(file); } catch (_) { throw changed(); }
        };
        const before = checkAudio ? await digest(sourcePath) : null;
        expectedContentHash = before;
        fs.copyFileSync(sourcePath, tempPath, fs.constants.COPYFILE_EXCL);
        if (checkAudio) {
          const [original, copied] = await Promise.all([digest(sourcePath), digest(tempPath)]);
          if (before !== original || before !== copied) throw changed();
        }
      } else {
        try {
          ensureDirectory("tmp");
          renameWithWindowsRetry(sourcePath, tempPath);
        } catch (error) {
          if (error.code !== "EXDEV") throw error;
          ensureDirectory("tmp");
          fs.copyFileSync(sourcePath, tempPath, fs.constants.COPYFILE_EXCL);
          safeRemoveSync(sourcePath);
        }
      }
      fsyncFile(tempPath);
      return await commitMedia({ tempPath, originalName: name, kind, expectedContentHash });
    } catch (error) {
      try {
        removeOwnedFile("tmp", tempPath);
      } catch (_cleanupError) {
        // The original media registration error is more useful to the caller.
      }
      throw error;
    }
  }

  async function normalizeMedia(value, kind, { copy = true, onRegister = () => {} } = {}) {
    if (!value) return null;
    if (typeof value === "string") {
      const media = await registerExisting({ sourcePath: value, originalName: path.basename(value), kind, copy });
      onRegister(media);
      return publicRecord(media);
    }
    if (value.id) {
      const known = publicMedia(value.id);
      return known || referenceFrom(value);
    }
    if (value.path) {
      const sourceExt = path.extname(value.path);
      const originalName = value.name
        ? (path.extname(value.name) ? value.name : `${value.name}${sourceExt}`)
        : path.basename(value.path);
      const media = await registerExisting({ sourcePath: value.path, originalName, kind: value.kind || kind, copy });
      onRegister(media);
      return publicRecord(media);
    }
    return null;
  }

  async function normalizeStems(stems, options, optional = false) {
    if (!Array.isArray(stems)) return stems;
    const settled = await Promise.allSettled(stems.map(async (stem) => {
      const safeStem = redactPaths(stem);
      // A rejected copy still exists on disk. Registering it would restore
      // its media URL and make it playable again on the next session open.
      if (stem?.exists === false && !stem.id) return safeStem;
      let media;
      try { media = await normalizeMedia(stem, "stem", options); }
      catch (error) {
        if (!optional || error.code !== "SOURCE_FILE_MISSING") throw error;
        return { ...safeStem, exists: false };
      }
      if (!media) return safeStem;
      if (stem?.content_sha256 != null) {
        const stored = sessionMediaRecord(media, "stem");
        if (!stored || !await verifyStemContent(stem, stored.path)) {
          throw new StorageError("MEDIA_CHANGED", "Source stem changed while registering the take. Prepare the current take again.");
        }
      }
      const result = { ...safeStem, ...media, ...(stem?.name ? { name: stem.name } : {}) };
      return Object.hasOwn(media, "path") ? privatePath(result, media.path) : result;
    }));
    // Let all registrations settle before the caller rolls back receipts.
    const failed = settled.find(item => item.status === "rejected");
    if (failed) throw failed.reason;
    return settled.map(item => item.value);
  }

  async function normalizeChart(chart, options) {
    if (!chart || typeof chart !== "object") return chart;
    const normalized = redactPaths(chart);
    if (chart.stems && typeof chart.stems === "object") {
      normalized.stems = withStemManifest({
        ...redactPaths(chart.stems),
        stems: await normalizeStems(chart.stems.stems, options),
        ...(Array.isArray(chart.stems.extra_stems)
          ? { extra_stems: await normalizeStems(chart.stems.extra_stems, options, true) }
          : {})
      });
    }
    for (const section of ["stems", "lyrics", "drums", "melody"]) {
      if (normalized[section] && typeof normalized[section].error === "string") {
        normalized[section] = { ...normalized[section], error: sanitizePublicLogText(normalized[section].error) };
      }
    }
    return normalized;
  }

  function sessionMediaRecord(value, kind) {
    if (!value?.id) return null;
    try {
      const media = resolveMedia(value.id);
      return media && (Array.isArray(kind) ? kind.includes(media.kind) : media.kind === kind) ? media : null;
    } catch (error) {
      // A corrupt registry entry belongs to the missing media, not the saved chart.
      if (!(error instanceof StorageError) && !["ENOENT","EACCES","EPERM"].includes(error.code)) throw error;
      return null;
    }
  }

  async function normalizeSessionMedia(value, kind) {
    if (!value?.id) return null;
    return publicRecord(sessionMediaRecord(value, kind)) || referenceFrom(value);
  }

  async function normalizeSessionStems(stems, kind = "stem") {
    if (!Array.isArray(stems)) return stems;
    const valid = stems.filter(stem => stem && typeof stem === "object" && !Array.isArray(stem));
    return Promise.all(valid.map(async (stem) => {
      const media = await normalizeSessionMedia(stem, kind);
      const safeStem = safeSessionStem(stem);
      const ref = media ? referenceFrom(media) : referenceFrom(stem);
      return ref ? { ...safeStem, ...ref, ...(safeStem?.name ? { name: safeStem.name } : {}) } : safeStem;
    }));
  }

  async function normalizeSessionForStorage(session) {
    const normalized = redactPaths(session || {});
    if (session?.audio) {
      const audio = await normalizeSessionMedia(session.audio, "source");
      const ref = audio ? referenceFrom(audio) : referenceFrom(session.audio);
      const metadata = audioSessionMetadata(session.audio);
      normalized.audio = ref || Object.keys(metadata).length ? { ...metadata, ...ref, ...(!ref ? {exists:false} : {}) } : null;
      const cover = await normalizeSessionMedia(session.audio.cover, "cover");
      if (normalized.audio && cover) normalized.audio.cover = referenceFrom(cover);
    }
    if (session?.audioPreview) {
      const preview = await normalizeSessionMedia(session.audioPreview, "preview");
      const { path: _path, url: _url, id: _id, name: _name, extension: _extension, kind: _kind, size: _size, createdAt: _createdAt, ...previewFields } = redactPaths(session.audioPreview);
      normalized.audioPreview = {
        ...previewFields,
        ...(preview ? referenceFrom(preview) : referenceFrom(session.audioPreview))
      };
      if (session.audioPreview.stems && typeof session.audioPreview.stems === "object") {
        normalized.audioPreview.stems = {
          ...redactPaths(session.audioPreview.stems),
          stems: await normalizeSessionStems(session.audioPreview.stems.stems, ["stem","preview"])
        };
      }
    }
    if (session?.chart) {
      normalized.chart = redactPaths(session.chart);
      if (normalized.chart?.stems && Array.isArray(normalized.chart.stems.stems)) {
        normalized.chart.stems.stems = await normalizeSessionStems(normalized.chart.stems.stems);
      }
      if (normalized.chart?.stems && Array.isArray(normalized.chart.stems.extra_stems)) {
        normalized.chart.stems.extra_stems = await normalizeSessionStems(normalized.chart.stems.extra_stems);
      }
      if (normalized.chart?.stems) normalized.chart.stems = withStemManifest(normalized.chart.stems);
    }
    return normalized;
  }

  function hydrateMedia(value, kind) {
    if (!value) return null;
    if (!value.id) return { ...safeSessionStem(value), exists: false };
    const media = sessionMediaRecord(value, kind);
    if (!media || !media.size) return { ...referenceFrom(value), exists: false };
    return privatePath({ ...publicRecord(media), exists: true }, media.path);
  }

  function hydrateStemList(stems, kind = "stem") {
    if (!Array.isArray(stems)) return stems;
    return stems.filter(stem => stem && typeof stem === "object" && !Array.isArray(stem)).map((stem) => {
      const media = hydrateMedia(stem, kind);
      if (!media) return media;
      const safe = safeSessionStem(stem);
      const hydrated = { ...safe, ...media, ...(safe?.name ? { name: safe.name } : {}) };
      return Object.hasOwn(media, "path") ? privatePath(hydrated, media.path) : hydrated;
    });
  }

  function hydrateSession(session) {
    const hydrated = redactPaths(session || {});
    if (session?.audio) {
      const media = hydrateMedia(session.audio, "source");
      hydrated.audio = { ...audioSessionMetadata(session.audio), ...media };
      if (media && Object.hasOwn(media, "path")) privatePath(hydrated.audio, media.path);
      if (session.audio.cover) {
        const cover = hydrateMedia(session.audio.cover, "cover");
        hydrated.audio.cover = cover;
        if (cover?.url && !hydrated.audio.coverUrl) hydrated.audio.coverUrl = cover.url;
      }
    }
    if (session?.audioPreview) {
      const preview = hydrateMedia(session.audioPreview, "preview");
      hydrated.audioPreview = { ...safeSessionStem(session.audioPreview), ...preview };
      if (preview && Object.hasOwn(preview, "path")) {
        privatePath(hydrated.audioPreview, preview.path);
      }
      if (session.audioPreview.stems && typeof session.audioPreview.stems === "object") {
        hydrated.audioPreview.stems = {
          ...redactPaths(session.audioPreview.stems),
          stems: hydrateStemList(session.audioPreview.stems.stems, ["stem","preview"])
        };
      }
    }
    if (session?.chart) {
      hydrated.chart = { ...redactPaths(session.chart) };
      if (session.chart.stems && typeof session.chart.stems === "object") {
        hydrated.chart.stems = withStemManifest({
          ...redactPaths(session.chart.stems),
          stems: hydrateStemList(session.chart.stems.stems),
          ...(Array.isArray(session.chart.stems.extra_stems)
            ? { extra_stems: hydrateStemList(session.chart.stems.extra_stems) }
            : {})
        });
      }
    }
    return hydrated;
  }

  function publicSession(session) {
    return redactLocationMetadata(hydrateSession(session), { preserveOpaqueMediaUrls: true });
  }

  function readStoredSession(id) {
    const sessionId = assertUuid(id, "session");
    const sessionsDirectory = ensureDirectory("sessions");
    const sessionPath = path.join(sessionsDirectory, `${sessionId}.json`);
    assertContained(sessionsDirectory, sessionPath);
    if (!fs.existsSync(sessionPath)) return null;
    ensureDirectory("sessions");
    const sessionStats = fs.lstatSync(sessionPath);
    if (!sessionStats.isFile() || sessionStats.isSymbolicLink()) {
      throw new StorageError("INVALID_SESSION", "Stored session data is invalid.");
    }
    try {
      const record = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
      if (record.id !== sessionId || sessionSchemaError(record.session)) {
        throw new Error("invalid session");
      }
      return record;
    } catch (_error) {
      throw new StorageError("INVALID_SESSION", "Stored session data is invalid.");
    }
  }

  async function saveSession(session, {shouldCommit = () => true} = {}) {
    assertSessionSchema(session);
    const id = newId("session");
    const record = { id, createdAt: String(now()), session: await normalizeSessionForStorage(session) };
    const publicValue = await verifiedPublicSession(record.session);
    if (!shouldCommit()) throw new StorageError("SESSION_IMPORT_CANCELLED", "Session import cancelled.");
    const sessionsDirectory = ensureDirectory("sessions");
    writeAtomicFile("sessions", path.join(sessionsDirectory, `${id}.json`), `${JSON.stringify(record)}\n`);
    return { id, createdAt: record.createdAt, session: publicValue };
  }

  async function relinkSavedStems(sessionId, mediaId, { verifyOnly = false, shouldCommit = () => true } = {}) {
    const saved = readStoredSession(sessionId);
    if (!saved) throw new StorageError("INVALID_STUDY", "Saved session is unavailable.");
    const expected = savedSourceHash(saved.session);
    const target = sessionMediaRecord({id:mediaId}, "source");
    if (!target || target.kind !== "source") {
      throw new StorageError("INVALID_STUDY", "Original audio is unavailable.");
    }
    // Hashing another saved recording can yield to another request or an
    // external replacement. Recheck the destination identity before writing.
    const identity = file => {
      const stat = fs.statSync(file, {bigint:true});
      return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(":");
    };
    let targetIdentity;
    try { targetIdentity = identity(target.path); }
    catch (_) { throw new StorageError("INVALID_STUDY", "Original audio is unavailable."); }
    if (expected) {
      let targetHash;
      try { targetHash = await audioContentHash(target.path); }
      catch (_) { throw new StorageError("INVALID_STUDY", "Original audio is unavailable."); }
      if (targetHash !== expected) {
        throw new StorageError("INVALID_STUDY", "The chosen audio does not match the saved recording fingerprint.");
      }
    }
    const original = sessionMediaRecord(saved.session.audio, "source");
    if (original && !verifyOnly) {
      let originalMatches = !expected;
      if (expected) {
        try { originalMatches = await audioContentHash(original.path) === expected; }
        catch (_) { originalMatches = false; }
      }
      if (originalMatches) {
        throw new StorageError("INVALID_STUDY", "The saved recording is still available.");
      }
    }
    try {
      const latest = sessionMediaRecord({id:mediaId}, "source");
      if (!latest || latest.path !== target.path || identity(latest.path) !== targetIdentity) throw new Error("changed");
    } catch (_) {
      throw new StorageError("INVALID_STUDY", "The chosen recording changed while verifying. Relink again.");
    }
    const latestSaved = readStoredSession(sessionId);
    if (!latestSaved) throw new StorageError("INVALID_STUDY", "Saved session is unavailable.");
    if (verifyOnly || !shouldCommit()) return;
    const metadata = JSON.parse(fs.readFileSync(path.join(ensureDirectory("media"), `${target.id}.json`), "utf8"));
    if (Object.keys(metadata.study_stems || {}).length) {
      throw new StorageError("STEM_TAKE_EXISTS", "The chosen recording already has a prepared take.");
    }
    // Only references held by the stored session may be associated. A relink
    // may have no local stems (e.g. a desktop import); those stay unavailable.
    const bundle = (await verifySavedComponents(hydrateSession(latestSaved.session))).chart?.stems;
    if (!bundle?.ok) return;
    if (!shouldCommit()) return;
    if (!readStoredSession(sessionId)) throw new StorageError("INVALID_STUDY", "Saved session is unavailable.");
    try {
      const latestTarget = sessionMediaRecord({id:mediaId}, "source");
      if (!latestTarget || latestTarget.path !== target.path || identity(latestTarget.path) !== targetIdentity) throw Error("changed");
    } catch (_) {
      throw new StorageError("INVALID_STUDY", "The chosen recording changed while verifying. Relink again.");
    }
    const currentMetadata = JSON.parse(fs.readFileSync(path.join(ensureDirectory("media"), `${target.id}.json`), "utf8"));
    if (Object.keys(currentMetadata.study_stems || {}).length) throw new StorageError("STEM_TAKE_EXISTS", "The chosen recording already has a prepared take.");
    const bases = (bundle.stems || []).filter(stem =>
      ["bass", "other", "drums", "vocals"].includes(stem?.name) && stem.id && stem.exists === true);
    const extras = (bundle.extra_stems || []).filter(stem => stem?.id && stem.exists === true);
    associateStudyStems(target.id, bases, extras);
  }

  function listSessions() {
    const sessionsDirectory = ensureDirectory("sessions");
    return fs.readdirSync(sessionsDirectory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && UUID_PATTERN.test(path.basename(entry.name, ".json")) && entry.name.endsWith(".json"))
      .map((entry) => {
        const id = path.basename(entry.name, ".json");
        try {
          const record = readStoredSession(id);
          // The chooser displays only a title and filename. Retaining hydrated
          // 50–96 MB charts for every row can exhaust memory before one is opened.
          if (!record) return null;
          const audioName = audioSessionMetadata(record.session.audio).name || "";
          return {id, createdAt: record.createdAt,
            title: record.session.chart?.title || audioName || "Untitled", audioName};
        } catch (error) {
          // Keep the damaged file for recovery, and show the other sessions.
          if (!(error instanceof StorageError)) throw error;
          return {id, createdAt: null, title: "Unreadable saved session", audioName: "", unavailable: true};
        }
      })
      .filter(Boolean)
      .sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
  }

  async function verifySavedComponents(session) {
    const verifyComponents = captureComponentRevisions(session.chart, row => sessionMediaRecord(row, "stem")?.path);
    const bundle = session.chart?.stems;
    for (const rows of [bundle?.stems, bundle?.extra_stems]) {
      if (!Array.isArray(rows)) continue;
      await Promise.all(rows.map(async row => {
        if (!row || row.content_sha256 == null) return;
        const media = sessionMediaRecord(row, "stem");
        if (!media || !await verifyStemContent(row, media.path)) {
          row.exists = false;
          delete row.url;
        }
      }));
    }
    verifyComponents(session.chart);
    return session;
  }

  async function verifiedPublicSession(saved) {
    const session = publicSession(saved);
    const verifyComponents = captureComponentRevisions(session.chart, row => sessionMediaRecord(row, "stem")?.path);
    await verifySavedComponents(session);
    const expected = savedSourceHash(saved);
    if (expected && session.audio?.id && session.audio.exists) {
      let matches = false, sourceMismatch = false;
      try {
        const media = sessionMediaRecord(session.audio, "source");
        if (media) { matches = await audioContentHash(media.path) === expected; sourceMismatch = !matches; }
      } catch (_) { /* Moved or locked while opening. Retain the chart. */ }
      if (matches) {
        // Older sessions pin the original only in structure.analysis.
        // Carry that verified hash into the browser's guarded media URL.
        session.audio.content_sha256 = expected;
      } else {
        session.audio.exists = false;
        session.audio.sourceMismatch = sourceMismatch;
        delete session.audio.url;
      }
    }
    const lyricReceipt = !expected && session.chart?.lyrics?.ok && !session.chart.lyrics.stale
      && session.chart.lyrics.source === "full mix"
      && typeof session.chart.lyrics.source_content_sha256 === "string"
      && /^[a-f0-9]{64}$/i.test(session.chart.lyrics.source_content_sha256)
      ? session.chart.lyrics.source_content_sha256.toLowerCase() : null;
    if (lyricReceipt && session.audio?.id && session.audio.exists) {
      let lyricMatches = false;
      try {
        const media = sessionMediaRecord(session.audio, "source");
        if (media) lyricMatches = await audioContentHash(media.path) === lyricReceipt;
      } catch (_) {}
      if (!lyricMatches) session.chart.lyrics = { ...session.chart.lyrics, stale: true };
    }
    verifyComponents(session.chart);
    markContradictoryStructureSource(session);
    markLyricSourceReview(session.chart, session.audio);
    return session;
  }

  async function openSession(id) {
    const record = readStoredSession(id);
    return record && {id:record.id,createdAt:record.createdAt,session:await verifiedPublicSession(record.session)};
  }

  function portableSession(id) {
    const record = readStoredSession(id);
    return record && redactPaths(record.session);
  }

  function deleteSession(id) {
    const sessionId = assertUuid(id, "session");
    const sessionsDirectory = ensureDirectory("sessions");
    const sessionPath = path.join(sessionsDirectory, `${sessionId}.json`);
    assertContained(sessionsDirectory, sessionPath);
    if (!fs.existsSync(sessionPath)) return false;
    const stats = fs.lstatSync(sessionPath);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new StorageError("INVALID_SESSION", "Stored session data is invalid.");
    }
    fs.rmSync(sessionPath);
    return true;
  }

  async function importSession(tempPath, { sanitize = (session) => session, shouldCommit = () => true } = {}) {
    const tmpDirectory = ensureDirectory("tmp");
    assertContained(tmpDirectory, tempPath);
    try {
      ensureDirectory("tmp");
      const stats = fs.lstatSync(tempPath);
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new StorageError("INVALID_SESSION", "Imported session data is invalid.");
      }
      const imported = JSON.parse(fs.readFileSync(tempPath, "utf8"));
      const session = sanitize(imported?.session && typeof imported.session === "object" ? imported.session : imported);
      assertSessionSchema(session);
      return await saveSession(session,{shouldCommit});
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError("INVALID_SESSION", "Imported session data is invalid.");
    } finally {
      try {
        removeOwnedFile("tmp", tempPath);
      } catch (_cleanupError) {
        // The temporary directory may have been replaced after validation.
      }
    }
  }

  return {
    initialize,
    createTempPath,
    createGeneratedPath,
    commitMedia,
    discardUnpublishedMedia,
    registerExisting,
    resolveMedia,
    publicMedia,
    associateStudyStems,
    relinkSavedStems,
    resolveStudySources,
    resolveMelodySources,
    registeredStudyTakeHashes,
    normalizeMedia,
    normalizeChart,
    normalizeSessionForStorage,
    hydrateSession,
    assertSessionSchema,
    saveSession,
    listSessions,
    openSession,
    portableSession,
    importSession,
    deleteSession,
    summary,
    clearCache
  };
}

module.exports = { StorageError, assertContained, createStorage, redactLocationMetadata };
