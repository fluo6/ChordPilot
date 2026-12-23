const crypto = require("node:crypto");
const fs = require("node:fs");

function savedSourceHash(session) {
  const value = [session?.audio?.content_sha256, session?.chart?.structure?.analysis?.source_hash]
    .find(hash => typeof hash === "string" && /^[a-f0-9]{64}$/i.test(hash));
  return value?.toLowerCase() || null;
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

module.exports = { savedSourceHash, audioContentHash };
