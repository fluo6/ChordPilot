const fs = require("node:fs");
const path = require("node:path");

// RIFF metadata can change without changing a single audio sample. Compare
// only complete WAV data chunks; do not use a similarity threshold that could
// reject a real but very quiet separate voice.
async function wavLayout(file) {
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
      offset = start + bytes;
      if (offset < end) offset += bytes % 2;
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
    return { fmt, ...data };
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

function sample(buffer, offset, {format, width}) {
  if (format === 3) return width === 4 ? buffer.readFloatLE(offset) : buffer.readDoubleLE(offset);
  if (width === 1) return (buffer[offset] - 128) / 128;
  return buffer.readIntLE(offset, width) / 2 ** (width * 8 - 1);
}

// Compare bounded blocks and stop at the first difference. Most real stems
// differ immediately. Compare signed zeros numerically, without any epsilon.
async function sameSamples(left, right, count, a, b) {
  const block = 16384;
  const x = Buffer.alloc(block * a.width), y = Buffer.alloc(block * b.width);
  const sameEncoding = a.format === b.format && a.width === b.width;
  async function read(file, buffer, size, offset) {
    const result = await file.read(buffer, 0, size, offset);
    if (result.bytesRead !== size) throw new Error("Incomplete vocal stem read");
    return buffer.subarray(0, size);
  }
  for (let pos = 0; pos < count; pos += block) {
    const n = Math.min(block, count - pos);
    const [first, second] = await Promise.all([
      read(left, x, n * a.width, a.start + pos * a.width),
      read(right, y, n * b.width, b.start + pos * b.width)
    ]);
    if (sameEncoding && first.equals(second)) continue;
    if (sameEncoding && a.format !== 3) return false;
    for (let i = 0; i < n; i++) {
      const value = sample(first, i * a.width, a);
      if (!Number.isFinite(value) || value !== sample(second, i * b.width, b)) return false;
    }
  }
  return true;
}

async function identicalAudio(lead, vocals, size, mixSize) {
  const [candidate, mix] = await Promise.all([wavLayout(lead), wavLayout(vocals)]);
  const a = canonicalPcm(candidate), b = canonicalPcm(mix);
  let left, right;
  try {
    left = await fs.promises.open(lead, "r");
    right = await fs.promises.open(vocals, "r");
    if (a && b) {
      return a.shape === b.shape && await sameSamples(left, right, candidate.bytes / a.width,
        {...a, start:candidate.start}, {...b, start:mix.start});
    }
    // Unknown encodings can only be compared byte for byte.
    const raw = {width:1, start:0};
    if (candidate && mix && candidate.fmt.equals(mix.fmt)) {
      return candidate.bytes === mix.bytes && await sameSamples(left, right, candidate.bytes,
        {...raw, start:candidate.start}, {...raw, start:mix.start});
    }
    return size === mixSize && await sameSamples(left, right, Number(size), raw, raw);
  } finally {
    await Promise.all([left?.close(), right?.close()]);
  }
}

async function usableLeadFile(lead, vocals) {
  const fold = value => {
    const resolved = path.resolve(value);
    return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
  };
  if (typeof lead !== "string" || !lead || (vocals && fold(lead) === fold(vocals))) return false;
  try {
    const file = fs.lstatSync(lead, {bigint:true});
    if (!file.isFile() || file.size === 0n) return false;
    // Distinct paths may be hard links to the very same combined-vocals recording.
    const parent = vocals ? fs.statSync(vocals, {bigint:true, throwIfNoEntry:false}) : undefined;
    if (!parent || !parent.isFile()) return true;
    if (file.ino !== 0n && file.ino === parent.ino && file.dev === parent.dev) return false;
    return !(await identicalAudio(lead, vocals, file.size, parent.size));
  } catch { return false; }
}

// Check the RIFF lengths and PCM frame alignment without loading the samples.
async function completePcmWav(file) {
  return Boolean(canonicalPcm(await wavLayout(file)));
}

module.exports = { usableLeadFile, completePcmWav };
