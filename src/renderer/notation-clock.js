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
// A malformed per-bar override must fall back to the stored song meter.
function notationMeter(bar, chart, denominators=[2,4,8,16]) {
  const parse=value=>{
    const m=/^(\d+)\/(\d+)$/.exec(String(value??'').trim());
    return m && +m[1]>=1 && +m[1]<=32 && denominators.includes(+m[2]) ? {fullBeats:+m[1],beatValue:+m[2]} : null;
  };
  const meter=parse(bar?.time_signature)||parse(chart?.time_signature)||{fullBeats:4,beatValue:4};
  const p=bar?.pickup_beats;
  return {...meter,beats:Number.isInteger(p)&&p>0&&p<meter.fullBeats?p:meter.fullBeats};
}
// Imported scores can explicitly number an anacrusis 0. Missing labels keep
// the old positional fallback; this does not renumber or edit the saved bar.
function displayedBarNumber(bar, index) {
  return bar?.number === 0 ? 0 : (bar?.number || index + 1);
}
if (typeof module !== "undefined") module.exports = {compoundPulseAnchors,notationMeter,displayedBarNumber};
