// Validate the persisted envelope before hydrating source references or
// replacing the editor. Desktop accepts pre-envelope legacy audio/chart saves.
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function sessionSchemaError(session, { legacy = false } = {}) {
  const legacyEnvelope = legacy && object(session) && session.app === undefined && (session.version === undefined || session.version === 1)
    && (object(session.audio) || object(session.chart));
  if (!object(session) || (!legacyEnvelope && (session.app !== 'ChordPilot' || session.version !== 1))) {
    return 'Session data is invalid.';
  }
  for (const field of ['chart', 'audio', 'analysis', 'ui']) {
    if (session[field] != null && !object(session[field])) return 'Session data is invalid.';
  }
  if (session.chart?.bars !== undefined &&
      (!Array.isArray(session.chart.bars) || session.chart.bars.some(bar => !object(bar)))) {
    return 'Session data is invalid.';
  }
  // Renderer timing/review tools require an array; null remains a legacy
  // missing-grid marker and uses the existing nominal-tempo fallback.
  if (session.chart?.beat_times != null && !Array.isArray(session.chart.beat_times)) return 'Session data is invalid.';
  if (session.studies !== undefined && !Array.isArray(session.studies)) return 'Session study data is invalid.';
  return null;
}

const NATIVE_SESSION_LIMIT_BYTES = 96 * 1024 * 1024;

// Keep ordinary desktop saves readable. A pretty-printed large evidence
// bundle can exceed our own reader limit even when its compact JSON fits.
function encodeNativeSession(session, limit = NATIVE_SESSION_LIMIT_BYTES) {
  const validationError = sessionSchemaError(session, {legacy:true});
  if (validationError) throw new Error(validationError);
  let json = JSON.stringify(session, null, 2);
  if (Buffer.byteLength(json, "utf8") > limit) json = JSON.stringify(session);
  if (Buffer.byteLength(json, "utf8") > limit) {
    throw new Error("Session file exceeds the 96 MiB limit even without formatting.");
  }
  return json;
}

module.exports = {sessionSchemaError, NATIVE_SESSION_LIMIT_BYTES, encodeNativeSession};
