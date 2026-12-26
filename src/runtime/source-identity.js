const crypto = require("node:crypto");
const fs = require("node:fs");
const { markLyricSourceReview, fullMixTrackMatches } = require("../renderer/stem-manifest");

function savedSourceHash(session) {
  const value = [session?.audio?.content_sha256, session?.chart?.structure?.analysis?.source_hash]
    .find(hash => typeof hash === "string" && /^[a-f0-9]{64}$/i.test(hash));
  return value?.toLowerCase() || null;
}

// Saved sections are evidence about a recording, not authority for a
// different recording that has its own explicit content receipt.
function markContradictoryStructureSource(session) {
  const structure = session?.chart?.structure;
  const source = savedSourceHash(session), evidence = structure?.analysis?.source_hash;
  if (typeof source !== "string" || !/^[a-f0-9]{64}$/i.test(source)) return;
  for (const kind of ["drums","melody"]) {
    if (fullMixTrackMatches(session.chart?.[kind],session.chart,source) === false)
      session.chart[kind] = {...session.chart[kind],stale:true};
  }
  if (evidence == null) return;
  if (typeof evidence !== "string" || !/^[a-f0-9]{64}$/i.test(evidence) || evidence.toLowerCase() !== source.toLowerCase()) {
    structure.stale = true;
    structure.stale_reason = "source identity changed";
  }
}

async function audioContentHash(file) {
  const before = fs.statSync(file, { bigint: true });
  if (!before.isFile() || before.size === 0n) throw new Error("Original audio is unavailable.");
  const digest = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  const after = fs.statSync(file, { bigint: true });
  if (!after.isFile() || before.size !== after.size || before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      before.ino !== after.ino || before.dev !== after.dev) {
    throw new Error("The audio changed while being read. Choose the recording again.");
  }
  return digest.digest("hex");
}

function savedStemHash(stem) {
  return typeof stem?.content_sha256 === "string" && /^[a-f0-9]{64}$/i.test(stem.content_sha256)
    ? stem.content_sha256.toLowerCase() : null;
}

async function verifyStemContent(stem, file) {
  const expected = savedStemHash(stem);
  if (!expected) return stem?.content_sha256 == null;
  try { return await audioContentHash(file) === expected; }
  catch (_) { return false; }
}

function markChangedStemReviews(chart) {
  const rows = [...(Array.isArray(chart?.stems?.stems) ? chart.stems.stems : []),
    ...(Array.isArray(chart?.stems?.extra_stems) ? chart.stems.extra_stems : [])];
  const unavailable = name => rows.some(row => row?.name === name && row.content_sha256 != null && row.exists === false);
  // Full-mix model notes are independent of stem cache revisions. Their
  // source receipt is checked separately, after resolving the saved recording.
  if (chart?.drums?.ok && fullMixTrackMatches(chart.drums,chart) === null && unavailable("drums")) chart.drums = {...chart.drums, stale:true};
  markLyricSourceReview(chart);
  if (chart?.melody?.ok && fullMixTrackMatches(chart.melody,chart) === null && unavailable(chart.melody.source === "vocals_lead" ? "vocals_lead" : "vocals")) {
    chart.melody = {...chart.melody, stale:true};
  }
}

// A hash verifies a single read, not other lanes that finished sooner.
// Snapshot known components before asynchronous verification, then compare
// their revisions synchronously at the publication boundary.
function captureComponentRevisions(chart, resolvePath, clearUrl = row => { delete row.url; }) {
  const stemRows = value => ["stems", "extra_stems"].flatMap(key =>
    (Array.isArray(value?.stems?.[key]) ? value.stems[key] : []).map((row,index) => [key,index,row]));
  const revision = row => {
    try {
      const file = resolvePath(row);
      if (!file) return null;
      const stat = fs.statSync(file,{bigint:true});
      return stat.isFile() ? JSON.stringify([file,...[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].map(String)]) : null;
    } catch (_) { return null; }
  };
  const snapshots = new Map(stemRows(chart).filter(([, ,row]) => row?.content_sha256 != null)
    .map(([key,index,row]) => [key+":"+index,revision(row)]));
  return current => {
    for(const [key,index,row] of stemRows(current)) {
      const id=key+":"+index;
      if (snapshots.has(id) && row?.exists === true && (!snapshots.get(id) || snapshots.get(id) !== revision(row))) {
        row.exists=false;
        clearUrl(row);
      }
    }
    markChangedStemReviews(current);
  };
}

// Renderer receipt is solely a mismatch veto, not a source path or hash authority.
function assertRequestedStemHashes(requested, registered, names) {
  for (const name of names) {
    if (requested?.[name] == null) continue; // legacy records have no receipt
    if (typeof requested[name] !== "string" || !/^[a-f0-9]{64}$/i.test(requested[name]) ||
        requested[name].toLowerCase() !== registered?.[name]) {
      throw Error(`The selected ${name} take changed. Prepare stems again or choose Full Mix.`);
    }
  }
}
module.exports = { markContradictoryStructureSource, captureComponentRevisions, assertRequestedStemHashes, savedSourceHash, audioContentHash, savedStemHash, verifyStemContent, markChangedStemReviews };
