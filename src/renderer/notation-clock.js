// The saved grid may contain only dotted-quarter pulses in explicit compound
// meter. Subdivide only when both bar boundaries and every large pulse agree.
// This is a written-time projection, not a change to the saved pulse stream.
function compoundPulseAnchors(start, end, beats, beatValue, times) {
  if (beatValue !== 8 || ![6, 9, 12].includes(beats) || !(end > start)) return null;
  const pulses = [...new Set((times || []).filter(Number.isFinite))].sort((a,b)=>a-b);
  if (!pulses.some(t=>Math.abs(t-start)<=.04) || !pulses.some(t=>Math.abs(t-end)<=.04)) return null;
  const internal = pulses.filter(t=>t>start+.04 && t<end-.04);
  if (internal.length !== beats/3-1) return null;
  const coarse = [start, ...internal, end], result = [start];
  for (let i=1;i<coarse.length;i++) {
    const left=coarse[i-1],right=coarse[i];
    result.push(left+(right-left)/3, left+2*(right-left)/3, right);
  }
  return result;
}
if (typeof module !== "undefined") module.exports = {compoundPulseAnchors};
