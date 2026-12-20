const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { createChordPilotServices } = require("../../src/runtime/chordpilot-services");

test("reviewed drum desktop service uses real backend without modifying input or overwriting output", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-drum-review-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appRoot = path.resolve(__dirname, "../..");
  const svc = createChordPilotServices({
    appRoot, tempDir: root, backendScript: path.join(appRoot, "backend/chordpilot.py"),
    pythonCandidates: [{ command: process.env.CHORDPILOT_PYTHON || (process.platform === "win32" ? "python" : "python3") }],
  });
  const sessionPath = path.join(root, "song.chordpilot-session.json");
  const reviewPath = path.join(root, "review.json");
  const outputPath = path.join(root, "review.mid");
  const hit = { time: 0.25, instrument: "snare" };
  const raw = JSON.stringify({ chart: { tempo: 120, bars: [{ start: 0 }], drums: { ok: true, events: [hit] } } });
  fs.writeFileSync(sessionPath, raw);
  const review = { schema: 1, session_sha256: createHash("sha256").update(raw).digest("hex"), hits: [{ ...hit, index: 0, velocity: 123 }] };
  fs.writeFileSync(reviewPath, JSON.stringify({ ...review, session_sha256: "0".repeat(64) }));
  const payload = { sessionPath, reviewPath, outputPath };
  await assert.rejects(() => svc.exportReviewedDrumVelocity(payload), /different saved session/i);
  assert.equal(fs.existsSync(outputPath), false);
  fs.writeFileSync(reviewPath, JSON.stringify(review));
  const actual = await svc.exportReviewedDrumVelocity(payload);
  assert.equal(actual.reviewed_attacks, 1);
  const bytes = fs.readFileSync(outputPath);
  assert.ok(bytes.includes(Buffer.from([0x99, 38, 123])));
  await assert.rejects(() => svc.exportReviewedDrumVelocity(payload), /exist/i);
  assert.deepEqual(fs.readFileSync(outputPath), bytes);
  assert.equal(fs.readFileSync(sessionPath, "utf8"), raw);
});
