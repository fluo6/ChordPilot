function bassPositions(midi, strings = 4) {
  return BassTuning.positions(midi,strings);
}

function bassFingerings(notes, strings) {
  // Plan the phrase together: favour fretted notes near a comfortable position,
  // small hand shifts and nearby strings. Open strings remain useful in low runs.
  const layers=[];
  notes.forEach((note,index)=>{
    const candidates=bassPositions(note.midi,strings);
    const previous=layers[index-1] || [];
    layers.push((candidates.length?candidates:[null]).map(position=>{
      const own=position ? position.fret*.03+(position.fret===0 ? 1.1 : Math.abs(position.fret-4)*.08) : 0;
      const choices=previous.map((entry,i)=>{
        const before=entry.position;
        const distance=position && before ? Math.abs(position.fret-before.fret) : 0;
        const move=position && before ? distance*.1+Math.max(0,distance-3)*1.5+Math.abs(position.string-before.string)*.35 : 0;
        return {cost:entry.cost+move,index:i};
      });
      const best=choices.reduce((a,b)=>b.cost<a.cost?b:a,{cost:previous.length?Infinity:0,index:-1});
      return {position,cost:own+best.cost,previous:best.index};
    }));
  });
  let selected=layers.at(-1)?.reduce((best,entry,i,entries)=>entry.cost<entries[best].cost?i:best,0);
  for(let i=notes.length-1;i>=0;i--) {
    const choice=layers[i][selected];
    notes[i].position=choice.position;
    selected=choice.previous;
  }
  // The ordinary phrase planner is monophonic. A held double-stop must
  // never place two simultaneously sounding pitches on the same string.
  for(let start=0,end=0;start<notes.length;start=end) {
    let stop=notes[start].end;
    end=start+1;
    while(end<notes.length && notes[end].start<stop-1e-6) {
      stop=Math.max(stop,notes[end].end);end++;
    }
    if(end-start>1) repairOverlappingBassPositions(notes.slice(start,end),strings);
  }
  return notes;
}

function repairOverlappingBassPositions(notes,strings) {
  const overlaps=(a,b)=>a.start<b.end-1e-6&&b.start<a.end-1e-6;
  if(!notes.some((note,i)=>note.position && notes.slice(0,i).some(other=>
    other.position && overlaps(note,other) && (other.position.string===note.position.string ||
      (other.position.fret && note.position.fret && Math.abs(other.position.fret-note.position.fret)>4)))))return;
  const choices=notes.map(note=>bassPositions(note.midi,strings));
  const allowed=(position,index,placed)=>!placed.some((prior,j)=>prior?.string===position.string&&overlaps(notes[index],notes[j]));
  const cost=(p,index,placed)=>{
    const preferred=notes[index].position,before=placed.at(-1);
    let own=p.fret*.03+(p.fret===0 ? .6 : Math.abs(p.fret-4)*.08);
    if(preferred)own+=.05*(Math.abs(p.fret-preferred.fret)+Math.abs(p.string-preferred.string));
    if(before)own+=.1*Math.abs(p.fret-before.fret)+.35*Math.abs(p.string-before.string);
    for(let j=0;j<placed.length;j++) {
      const prior=placed[j];
      // Open strings need no fretting finger; penalize wide held fretted
      // spans without inventing a physical finger or maximum hand size.
      if(prior?.fret && p.fret && overlaps(notes[j],notes[index])) {
        const span=Math.abs(p.fret-prior.fret);
        own+=.2*span+3*Math.max(0,span-4);
      }
    }
    return own;
  };
  const options=(index,placed)=>choices[index].filter(p=>allowed(p,index,placed))
    .map(p=>({p,cost:cost(p,index,placed)})).sort((a,b)=>a.cost-b.cost);
  // A safe greedy assignment also bounds the search on pathological detector
  // overlaps. Try alternate strings in small connected phrases to keep more
  // notes and prefer a comfortable fretted span over the original suggestion.
  const hasCollision=notes.some((note,i)=>note.position && notes.slice(0,i).some(other=>
    other.position && overlaps(note,other) && other.position.string===note.position.string));
  let best=[],bestCost=0;
  choices.forEach((_,i)=>{
    const choice=options(i,best)[0];best.push(choice?.p || null);bestCost+=choice?.cost || 0;
  });
  let bestCount=best.filter(Boolean).length,visits=0;
  if(!hasCollision){
    const incoming=notes.map(note=>note.position || null);
    const incomingCount=incoming.filter(Boolean).length;
    const incomingCost=incoming.reduce((sum,p,i)=>sum+(p?cost(p,i,incoming.slice(0,i)):0),0);
    if(incomingCount>bestCount||(incomingCount===bestCount&&incomingCost<bestCost)){
      best=incoming;bestCount=incomingCount;bestCost=incomingCost;
    }
  }
  const placed=[];
  function search(index,count,total) {
    const ceiling=count+notes.length-index;
    if(++visits>10000||ceiling<bestCount||(ceiling===bestCount&&total>=bestCost))return;
    if(index===notes.length){best=[...placed];bestCount=count;bestCost=total;return;}
    for(const choice of options(index,placed)){
      placed.push(choice.p);search(index+1,count+1,total+choice.cost);placed.pop();
    }
    placed.push(null);search(index+1,count,total);placed.pop();
  }
  if(notes.length<=32)search(0,0,0);
  notes.forEach((note,i)=>{note.position=best[i];});
}

function clipBassNote(note,barStart,barEnd) {
  const start=Math.max(barStart,note.start),end=Math.min(barEnd,note.end);
  // A confirmed passing note can vanish when both halves fall below the
  // display threshold. Credit its full length only to the half containing
  // its midpoint, preferring the attack bar on an even split.
  const midpoint=(note.start+note.end)/2;
  const ownsMidpoint=midpoint>barStart+1e-9 && midpoint<=barEnd+1e-9;
  return {...note,start,end,scoreDuration:ownsMidpoint?note.end-note.start:end-start};
}

function bassBarNotes(bar, barEnd, strings = 4, bassEvents = bar?.bass_events) {
  if (!bar || !Number.isFinite(bar.start) || !(barEnd > bar.start)) return [];
  const notes = [];
  const merge=source=>{
    const merged=[],lastByAttack=new Map();
    for(const note of source.sort((a,b)=>a.start-b.start)){
      // Another attack, even of the same pitch, may sound between two
      // clipped fragments of one explicit source attack. Track its identity
      // rather than only its pitch. Keep legacy unmarked cells adjacent-only.
      const identity=Array.isArray(bassEvents)&&Number.isFinite(note.attack_start)
        ? `${note.midi}:${note.attack_start}` : null;
      const previous=identity===null ? merged.at(-1) : lastByAttack.get(identity);
      const joinTolerance=previous?.reviewed_end || note.reviewed_start ? 0 : .005;
      if(previous?.midi===note.midi && note.start<=previous.end+joinTolerance
        && (!Array.isArray(bassEvents) || note.attack_start===previous.attack_start)) {
        if(note.end>previous.end){previous.end=note.end;previous.reviewed_end=note.reviewed_end;}
        else if(note.end===previous.end && note.reviewed_end)previous.reviewed_end=true;
        if(note.manual || previous.manual) {previous.manual=true;delete previous.confidence;}
      } else {
        const copy={...note};merged.push(copy);if(identity!==null)lastByAttack.set(identity,copy);
      }
    }
    return merged;
  };
  if (Array.isArray(bassEvents)) {
    // The detector has a narrower pitch range than imported saved MIDI.
    // Do not hide a valid pitch from notation just because the current
    // tuning has no playable fret; bassFingerings supplies a null position.
    const phrase=merge(bassEvents.filter(note=>Number.isInteger(note?.midi) && note.midi>=0 && note.midi<=127
      && Number.isFinite(note.start) && Number.isFinite(note.end) && note.end>note.start));
    bassFingerings(phrase,strings);
    notes.push(...phrase.filter(note=>note.end>bar.start && note.start<barEnd)
      .map(note=>clipBassNote(note,bar.start,barEnd)).filter(note => note.end > note.start));
  } else {
    const events = Array.isArray(bar.chord_events) && bar.chord_events.length ? bar.chord_events : [bar];
    for (const event of events) {
      const cells = Array.isArray(event.debug?.cells) && event.debug.cells.length ? event.debug.cells : [event];
      for (const cell of cells) {
        // Saved cell times describe the audio, independently of edited chord bounds.
        const start = Math.max(bar.start, cell.start ?? bar.start);
        const end = Math.min(barEnd, cell.end ?? barEnd);
        const reference = cell.bass_reference;
        const pitches = Array.isArray(reference?.detected_pitches) ? reference.detected_pitches.filter(pitch => pitch) : [];
        const midi = measuredBassMidi(reference, pitches);
        if (!(end > start) || !Number.isInteger(midi)) continue;
        notes.push({start, end, midi, position: bassPositions(midi, strings)[0] || null});
      }
    }
  }
  const merged=merge(notes);
  if(Array.isArray(bassEvents)) for(const note of merged) {
    const sameAttack=other=>note.attack_start===other.attack_start;
    if(note.start===bar.start && bassEvents.some(other=>sameAttack(other) && other.midi===note.midi && other.start<bar.start && other.end>=bar.start-(other.reviewed_end || note.reviewed_start ? 0 : .005))) note.continuesFromPrevious=true;
    if(note.end===barEnd && bassEvents.some(other=>sameAttack(other) && other.midi===note.midi && other.end>barEnd && other.start<=barEnd+(note.reviewed_end || other.reviewed_start ? 0 : .005))) note.continuesToNext=true;
  }
  return Array.isArray(bassEvents) ? merged : bassFingerings(merged,strings);
}

function activeBassNote(notes, time) {
  return notes.find(note => time >= note.start && time < note.end) || null;
}

function bassWithLegacyFallback(covered,fallback){
  if(!covered.length)return fallback;
  // Sparse imported sessions can store an entire sustain in its attack bar.
  // Keep that measured tail, using legacy cell evidence only in uncovered time.
  const uncovered=fallback.flatMap(note=>{
    let cursor=note.start;const fragments=[];
    for(const known of covered){
      if(known.end<=cursor)continue;
      if(known.start>=note.end)break;
      if(known.start>cursor)fragments.push({...note,start:cursor,end:known.start});
      cursor=Math.max(cursor,known.end);
    }
    if(cursor<note.end)fragments.push({...note,start:cursor});
    return fragments;
  });
  return [...covered,...uncovered].sort((a,b)=>a.start-b.start);
}

function bassChartNotes(chart, strings = 4) {
  const bars = chart?.bars || [];
  if (!bars.length) return [];
  const end = index => Number(bars[index + 1]?.start ?? chart.duration);
  const semitones = Math.trunc(Number(chart?.key_offset) || 0);
  const transpose = notes => semitones ? bassFingerings(notes.map(note => {
    const midi=note.midi + semitones;
    if(!Number.isInteger(midi)||midi<0||midi>127)throw Error(`Transposed bass MIDI ${midi} is outside the notation range; the original pitch is preserved.`);
    return {...note,midi};
  }), strings) : notes;
  const track = typeof reviewedBassTrack==='function' ? reviewedBassTrack(chart) : bars.flatMap(bar => bar.bass_events || []);
  // Plan the complete phrase once so adjacent measures keep the same fingering.
  const measured = transpose(bassBarNotes({start:bars[0]?.start}, end(bars.length - 1), strings, track));
  // Assign before clipping so a held note stays in its voice after the other
  // voice rests. Further overlaps use the first available voice's diagnostics.
  const busy=[-Infinity,-Infinity];
  for(const note of measured){
    const free=busy.findIndex(until=>until<=note.start+1e-6);
    note.scoreVoice=free>=0 ? free : busy.indexOf(Math.min(...busy));
    busy[note.scoreVoice]=Math.max(busy[note.scoreVoice],note.end);
  }
  return bars.map((bar, index) => {
    const stop=end(index),covered=measured.filter(note=>note.end>bar.start && note.start<stop).map(note=>({
      ...clipBassNote(note,bar.start,stop),
      continuesFromPrevious:Boolean(note.continuesFromPrevious || note.start<bar.start),
      continuesToNext:Boolean(note.continuesToNext || note.end>stop)}));
    if(typeof hasReviewedBassEvents==='function' ? hasReviewedBassEvents(chart,bar,stop) : Array.isArray(bar.bass_events)) return covered;
    const fallback=transpose(bassBarNotes(bar,stop,strings));
    return bassWithLegacyFallback(covered,fallback);
  });
}

function bassPitchLabel(midi) {
  return `${PITCH_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
}

function bassSvgNode(tag, attributes = {}, text = '') {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.entries(attributes).forEach(([key, value]) => node.setAttribute(key, String(value)));
  node.textContent = text;
  return node;
}

function createBassFretboard(notes, strings) {
  return createStringFretboard(notes,BassTuning.configFor(strings).strings,'bass');
}

function createStringFretboard(notes, names, instrument) {
  const strings=names.length,height=strings*24+42;
  const svg = bassSvgNode('svg', {viewBox: `0 0 600 ${height}`, role: 'img',
    'aria-label': `${strings}-string ${instrument} fretboard, suggested positions for measured notes`});
  const nut = 54, right = 584;
  const boundary = fret => nut + (1 - 2 ** (-fret / 12)) / .75 * (right - nut);
  const positionX = fret => fret === 0 ? 30 : (boundary(fret - 1) + boundary(fret)) / 2;
  const bottom = 38 + (strings - 1) * 24;
  svg.append(bassSvgNode('image', {href: './assets/bass-rosewood.png', x: nut, y: 24, width: right - nut,
    height: bottom - 10, preserveAspectRatio: 'none'}));
  svg.append(bassSvgNode('rect', {x: nut - 3, y: 24, width: 6, height: bottom - 10, class: 'bass-nut'}));
  for (let fret = 1; fret <= 24; fret++) {
    svg.append(bassSvgNode('line', {x1: boundary(fret), x2: boundary(fret), y1: 24, y2: bottom + 14, class: 'bass-fret'}),
      bassSvgNode('text', {x: positionX(fret), y: 15, 'text-anchor': 'middle', class: 'bass-fret-number'}, String(fret)));
  }
  for (const fret of [3, 5, 7, 9, 12, 15, 17, 19, 21, 24]) {
    const center = (38 + bottom) / 2;
    const ys = fret % 12 === 0 ? [center - 13, center + 13] : [center];
    ys.forEach(y => svg.append(bassSvgNode('circle', {cx: positionX(fret), cy: y, r: 4, class: 'bass-inlay'})));
  }
  names.forEach((name, index) => {
    const y = 38 + index * 24;
    svg.append(bassSvgNode('line', {x1: 16, x2: right, y1: y + 1.5, y2: y + 1.5, class: 'bass-string-shadow', 'stroke-width': 1.4 + index * .6}),
      bassSvgNode('line', {x1: 16, x2: right, y1: y, y2: y, class: 'bass-string', 'stroke-width': 1.2 + index * .5}),
      bassSvgNode('text', {x: 7, y: y + 4, 'text-anchor': 'middle', class: 'bass-string-name'}, name));
  });
  for (const note of [...new Map(notes.filter(note => note.position).map(note => [`${note.midi}:${note.position.string}:${note.position.fret}`, note])).values()]) {
    const x = positionX(note.position.fret), y = 38 + (note.position.string - 1) * 24;
    const marker = bassSvgNode('g', {'data-fretboard-midi': note.midi, 'data-fretboard-string':note.position.string,
      'data-fretboard-fret':note.position.fret, class: 'bass-note-marker'});
    marker.append(bassSvgNode('title', {}, `${bassPitchLabel(note.midi)} · string ${note.position.string} · fret ${note.position.fret}`),
      bassSvgNode('circle', {cx: x, cy: y, r: 9}),
      bassSvgNode('text', {x, y: y + 3.5, 'text-anchor': 'middle', class: 'bass-marker-fret'}, String(note.position.fret)),
      bassSvgNode('text', {x, y: y - 13, 'text-anchor': 'middle', class: 'bass-marker-name'}, bassPitchLabel(note.midi)));
    svg.append(marker);
  }
  return svg;
}

function bassMeter(bar, chart) {
  const {fullBeats,beatValue}=notationMeter(bar,chart);
  return {fullBeats,beatValue};
}

function bassRhythm(notes, bar, barEnd, chart = {}) {
  if (!bar || !Number.isFinite(bar.start) || !(barEnd > bar.start)) return null;
  const {fullBeats, beatValue} = bassMeter(bar, chart);
  const beats = Number.isInteger(bar.pickup_beats) && bar.pickup_beats > 0 && bar.pickup_beats < fullBeats ? bar.pickup_beats : fullBeats;
  let unitDenominator=16, pulse=16/beatValue, totalUnits=beats*pulse;
  const measured = [...new Set((chart.beat_times || []).filter(Number.isFinite))]
    .filter(time => time > bar.start + .04 && time < barEnd - .04).sort((a,b)=>a-b);
  const coarse = compoundPulseAnchors(bar.start, barEnd, beats, beatValue, chart.beat_times);
  const anchors = coarse || (measured.length === beats - 1 ? [bar.start, ...measured, barEnd]
    : Array.from({length:beats+1},(_,i)=>bar.start+(barEnd-bar.start)*i/beats));
  const quantize = (time, settle = false) => {
    if (time <= bar.start) return 0;
    if (time >= barEnd) return totalUnits;
    const index = anchors.findIndex((end,i)=>i>0 && time<end)-1;
    const beat=index+(time-anchors[index])/(anchors[index+1]-anchors[index]);
    const eighth=Math.round(beat*2)/2;
    return Math.round((settle && Math.abs(beat-eighth)<=1/6 ? eighth : beat)*pulse);
  };
  const held=note=>Math.min(barEnd,note.end)-Math.max(bar.start,note.start)>=(barEnd-bar.start)/beats*.5;
  const confirmedShort=note=>note.manual===true || (note.confidence>=.8 &&
    (note.scoreDuration ?? (Math.min(barEnd,note.end)-Math.max(bar.start,note.start)))>=.039);
  if(notes.some(note=>confirmedShort(note) && quantize(note.end)<=quantize(note.start))) {
    unitDenominator=32; pulse*=2; totalUnits*=2;
  }
  const confirmedCount=notes.filter(confirmedShort).length;
  while(unitDenominator<128 && confirmedCount>totalUnits) {
    unitDenominator*=2; pulse*=2; totalUnits*=2;
  }
  const compound = beatValue === 8 && beats >= 6 && beats % 3 === 0;
  const group = compound ? pulse*3 : pulse;
  const values = [[16,'1',0],[12,'2',1],[8,'2',0],[6,'4',1],[4,'4',0],[3,'8',1],[2,'8',0],[1,'16',0]]
    .map(([units,duration,dots])=>[units*unitDenominator/16,duration,dots]);
  for(let denominator=32;denominator<=unitDenominator;denominator*=2) values.push([unitDenominator/denominator,String(denominator),0]);
  const events = [],diagnostics = [];
  const append = (start,end,sourceIndex) => {
    const first = events.length;
    while(start<end) {
      const limit = start % group ? Math.min(end,Math.ceil(start/group)*group) : end;
      const [units,duration,dots] = values.find(([units,,dots])=>units<=limit-start &&
        (compound || start % (dots ? units/1.5 : units) === 0));
      events.push({offset:start,units,duration,dots,sourceIndex,tieToNext:false,
        ...(sourceIndex === null ? {} : {midi:notes[sourceIndex].midi,position:notes[sourceIndex].position})});
      start+=units;
    }
    if(sourceIndex !== null) for(let i=first;i<events.length-1;i++) events[i].tieToNext=true;
    if(sourceIndex !== null && notes[sourceIndex].continuesFromPrevious && events[first]?.offset===0) events[first].tieFromPrevious=true;
    if(sourceIndex !== null && notes[sourceIndex].continuesToNext && end===totalUnits) events.at(-1).tieToFollowingBar=true;
  };
  let cursor = 0, previousEnd = -Infinity;
  notes.forEach((note,index)=>{
    const remaining=unitDenominator>16 ? Math.min(notes.slice(index+1).filter(confirmedShort).length,Math.max(0,totalUnits-cursor-1)) : 0;
    const measuredStart=quantize(note.start,held(note));
    const start=Math.max(cursor,Math.min(measuredStart,totalUnits-remaining-(confirmedShort(note)?1:0)));
    const displacedOverlap=note.start<previousEnd-1e-6&&start>measuredStart;
    previousEnd=Math.max(previousEnd,note.end);
    let release=quantize(note.end,held(note));
    const next=notes[index+1],gap=next ? next.start-note.end : Infinity;
    // A detector-sized articulation gap inside a held phrase is not a written
    // rest, unless a performer explicitly corrected one of its edges.
    // Short notes retain the finer grid and their separate source IDs.
    if(held(note) && !note.reviewed_end && !next?.reviewed_start
      && gap>=0 && gap<=Math.min(.05,(barEnd-bar.start)/beats*.12)) {
      release=quantize(next.start,held(next));
    }
    const end=Math.max(0,Math.min(totalUnits-remaining,Math.max(release,confirmedShort(note)?start+1:0)));
    if(end<=start){diagnostics.push({sourceIndex:index,midi:note.midi,start:note.start,end:note.end,
      reason:'This bass note portion is shorter than the display grid or overlaps a quantized note. Original evidence is retained.'});return;}
    if(displacedOverlap)diagnostics.push({sourceIndex:index,midi:note.midi,start:note.start,end:note.end,
      reason:'The pitches overlap in the same bass voice. The written onset is displaced. Original audio timing is retained.'});
    if(start>cursor) append(cursor,start,null);
    append(start,end,index); cursor=end;
  });
  if(cursor<totalUnits) append(cursor,totalUnits,null);
  return {beats,fullBeats,beatValue,totalUnits,unitDenominator,events,anchors,diagnostics};
}

function notationSpacing(offsets,total,left,right,startX,endX) {
  const gaps=offsets.slice(1).map((_,i)=>Math.max(24,right[i]+left[i+1]+8));
  const tail=Math.max(24,right.at(-1)+10);
  const minimum=gaps.reduce((a,b)=>a+b,0)+tail;
  const width=Math.max(minimum,endX-startX);
  const weights=offsets.map((offset,i)=>Math.sqrt(Math.max(.001,(offsets[i+1] ?? total)-offset)));
  const weight=weights.reduce((a,b)=>a+b,0);
  const positions=[startX];
  gaps.forEach((gap,i)=>positions.push(positions.at(-1)+gap+(width-minimum)*weights[i]/weight));
  const end=startX+width;
  return {positions,endX:end,xAt(offset){
    if(offset<=offsets[0])return startX;
    if(offset>=total)return end;
    const index=offsets.findIndex((value,i)=>i>0 && value>offset);
    const rightIndex=index<0?offsets.length:index;
    const i=rightIndex-1;
    return positions[i]+(offset-offsets[i])/((offsets[rightIndex] ?? total)-offsets[i])*((positions[rightIndex] ?? end)-positions[i]);
  }};
}

function notationMeasureWidths(minimums,targetWidth) {
  if(!minimums.length) return [];
  const available=Math.max(targetWidth,minimums.reduce((a,b)=>a+b,0));
  // Equal bars whenever possible; only a real engraving minimum can make a
  // measure wider. Water-fill the others without compressing any glyphs.
  let low=0,high=available/minimums.length;
  for(let i=0;i<32;i++) {
    const middle=(low+high)/2;
    if(minimums.reduce((sum,width)=>sum+Math.max(width,middle),0)<=available)low=middle;
    else high=middle;
  }
  const floors=minimums.map(width=>Math.max(width,low));
  const extra=Math.max(0,available-floors.reduce((a,b)=>a+b,0))/minimums.length;
  return floors.map(width=>width+extra);
}

function bassNotationVoices(model, key, strings, chordSymbols = []) {
  const {StaveNote,TabNote,Voice,Dot,Accidental} = Vex.Flow;
  const tabFont=Vex.Flow.TextFormatter.create({family:'Arial',size:'15pt'});
  const names = Vex.Flow.keySignature(key || 'C')[0]?.type === '#'
    ? ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B']
    : ['C','Db','D','Eb','E','F','Gb','G','Ab','A','Bb','B'];
  const scoreNotes=[],tabNotes=[];
  model.events.forEach(item=>{
    const rest=item.sourceIndex === null;
    const duration=item.duration+(rest?'r':'');
    const pitch=rest ? 'd/3' : spellNotationPitch(item.midi+12,chordSymbols[item.sourceIndex] || names[item.midi%12]).key;
    const score=new StaveNote({clef:'bass',keys:[pitch],duration,dots:item.dots});
    const tab=rest ? new StaveNote({clef:'treble',keys:['d/6'],duration,dots:item.dots})
      : new TabNote({positions:[{str:item.position?.string || 1,fret:item.position?.fret ?? 'X'}],duration,dots:item.dots},item.duration!=='1');
    if(!rest) {
      tab.render_options.draw_stem_through_stave=false;
      tab.render_options.font='15pt Arial, sans-serif';
      tab.render_options.scale=1.15;
      tab.updateWidth();
      // TabNote's default numeric widths assume its smaller built-in font.
      // Use the same font metrics for spacing, centres, stems and printed digits.
      tab.glyphPropsArr.forEach(glyph=>{
        if(glyph.code)return;
        const width=tabFont.getWidthForTextInPx(String(glyph.text));
        glyph.getWidth=()=>width;
      });
      tab.width=Math.max(...tab.glyphPropsArr.map(glyph=>glyph.getWidth()));
    }
    if(item.dots) { Dot.buildAndAttach([score],{all:true}); Dot.buildAndAttach([tab],{all:true}); }
    scoreNotes.push(score); tabNotes.push(tab);
  });
  const time={num_beats:model.beats,beat_value:model.beatValue};
  const scoreVoice=new Voice(time).addTickables(scoreNotes),tabVoice=new Voice(time).addTickables(tabNotes);
  Accidental.applyAccidentals([scoreVoice],key || 'C');
  return {scoreNotes,tabNotes,scoreVoice,tabVoice};
}

function layoutBassNotation(model, voices, stave, tab) {
  const {scoreNotes,tabNotes,scoreVoice,tabVoice}=voices;
  [...scoreNotes,...tabNotes].forEach(note=>note.setCenterAlignment(false));
  new Vex.Flow.Formatter().joinVoices([scoreVoice]).joinVoices([tabVoice])
    .formatToStave([scoreVoice,tabVoice],stave);
  // Keep native accidental / flag clearance, then space onsets proportionally
  // to time so both parts communicate the same beat structure.
  const metrics=scoreNotes.map(note=>note.getTickContext().getMetrics());
  const left=metrics.map((metric,i)=>metric.totalLeftPx+scoreNotes[i].getGlyphWidth()/2);
  const right=metrics.map((metric,i)=>metric.notePx+metric.totalRightPx-scoreNotes[i].getGlyphWidth()/2);
  const denominator=model.unitDenominator || 16;
  let unitWidth=18*16/denominator;
  for(let i=1;i<model.events.length;i++) {
    unitWidth=Math.max(unitWidth,(right[i-1]+left[i]+6)/(model.events[i].offset-model.events[i-1].offset));
  }
  const startX=stave.getNoteStartX()+left[0]+14;
  unitWidth=Math.max(unitWidth,(stave.getNoteEndX()-startX-24)/model.totalUnits);
  const endX=startX+model.totalUnits*unitWidth;
  const width=endX+Math.max(24,right.at(-1)+10)-stave.getX();
  stave.setWidth(width); tab.setWidth(width);
  scoreNotes.forEach((note,i)=>{
    const tick=note.getTickContext();
    tick.setX(tick.getX()+(startX+model.events[i].offset*unitWidth)-note.getCenterGlyphX());
    // TAB glyphs are narrower than noteheads. Shift the absolute drawing origin
    // (also used by stems, dots and ties), rather than just the glyph's x_shift.
    const fret=tabNotes[i];
    fret.setCenterAlignment(true).setCenterXShift(0);
    fret.setCenterXShift(note.getCenterGlyphX()-fret.getCenterGlyphX());
  });
  const beatUnits=model.beatValue===8 && model.beats>=6 && model.beats%3===0 ? denominator*3/8 : denominator/model.beatValue;
  const beats=Array.from({length:model.totalUnits/beatUnits},(_,i)=>({number:i+1,x:startX+i*beatUnits*unitWidth}));
  return {startX,endX,unitWidth,beats,left,right};
}

function layoutBassSystem(sources, strings, chart, key, minimumWidth = 400) {
  const {Stave,TabStave,Clef,Beam,Fraction,Stem,Barline}=Vex.Flow;
  const measures=[];
  let scoreBottom=0,stemLength=35,previousSignature=null;
  const signatureText = ({fullBeats, beatValue}) => `${fullBeats}/${beatValue}`;
  sources.forEach(source=>{
    const {bar,barEnd,notes,chords}=source;
    const model=bassRhythm(notes,bar,barEnd,chart);
    if(!model) return;
    const first=measures.length===0;
    const width=Math.max(minimumWidth/sources.length,model.events.length*48+160);
    const stave=new Stave(8,12,width-16);
    const tab=new TabStave(8,0,width-16,{num_lines:strings,spacing_between_lines_px:14});
    if(first) {
      stave.addClef('bass');
      if(key) stave.addKeySignature(key);
      const clef=new Clef('tab');
      // VexFlow's TAB clef baseline assumes six strings; copy before adapting it.
      clef.clef={...clef.clef,line:(strings-1)/2};
      tab.addModifier(clef);
    } else {
      stave.setBegBarType(Barline.type.NONE);
      tab.setBegBarType(Barline.type.NONE);
    }
    // The underlying voice can be shorter in a pickup. Print the full bar
    // meter, including changes that fall on a new system.
    const signature = signatureText(model);
    const prior = previousSignature ?? (source.index > 0
      ? signatureText(bassMeter(chart.bars?.[source.index - 1], chart)) : null);
    if (signature !== prior) {
      stave.addTimeSignature(signature);
      tab.addTimeSignature(signature);
    }
    previousSignature = signature;
    if(bar.repeat_start) {stave.setBegBarType(Barline.type.REPEAT_BEGIN);tab.setBegBarType(Barline.type.REPEAT_BEGIN);}
    if(repeatEndCount(bar.repeat_end)>0) {stave.setEndBarType(Barline.type.REPEAT_END);tab.setEndBarType(Barline.type.REPEAT_END);}
    const symbols=notes.map(note=>chords?.find(event=>note.start>=event.start && note.start<event.end)?.chord);
    const voices=bassNotationVoices(model,key,strings,symbols);
    const {scoreNotes,tabNotes}=voices;
    // Measure without a context so hidden views retain native TAB glyph widths.
    scoreNotes.forEach(note=>note.setStave(stave));
    tabNotes.forEach(note=>note.setStave(tab));
    scoreBottom=Math.max(scoreBottom,stave.getYForLine(4),...scoreNotes.flatMap(note=>note.getYs()));
    const groups=[new Fraction(model.beatValue===8 && model.beats%3===0?3:1,model.beatValue)];
    const scoreBeams=Beam.generateBeams(scoreNotes,{groups});
    scoreBottom=Math.max(scoreBottom,...scoreNotes.filter(note=>note.hasStem())
      .flatMap(note=>Object.values(note.getStemExtents())));
    const tabBeams=Beam.generateBeams(tabNotes,{groups,stem_direction:Stem.UP});
    tabBeams.forEach(beam=>{beam.render_options.flat_beams=true;});
    tabNotes.forEach(note=>{
      if(!note.hasStem()) return;
      const length=Math.max(35,note.getStemMinimumLength());
      note.setStemLength(length);note.getStem().setExtension(length-Stem.HEIGHT);
      stemLength=Math.max(stemLength,length);
    });
    measures.push({...source,model,voices,stave,tab,scoreBeams,tabBeams});
  });
  let x=8;
  measures.forEach(measure=>{
    const {stave,tab,voices,model}=measure;
    stave.setX(x);tab.setX(x);
    const tabTop=scoreBottom+16+stemLength+tab.getSpacingBetweenLines()/2;
    tab.setY(tab.getY()+tabTop-tab.getYForLine(0));
    const start=Math.max(stave.getNoteStartX(),tab.getNoteStartX());
    stave.setNoteStartX(start);tab.setNoteStartX(start);
    voices.scoreNotes.forEach(note=>note.setStave(stave));
    voices.tabNotes.forEach(note=>note.setStave(tab));
    measure.layout=layoutBassNotation(model,voices,stave,tab);
    x=stave.getX()+stave.getWidth();
  });
  const connects=(left,right)=>Boolean(left?.tieToFollowingBar && right?.tieFromPrevious && left.midi===right.midi);
  const ties=[];
  measures.forEach((measure,m)=>measure.model.events.forEach((item,index)=>{
    if(item.tieToNext) ties.push({first:[m,index],last:[m,index+1]});
    if(item.tieFromPrevious && !connects(measures[m-1]?.model.events.at(-1),item)) {
      ties.push({first:null,last:[m,index]});
    }
    if(item.tieToFollowingBar) ties.push({first:[m,index],
      last:connects(item,measures[m+1]?.model.events[0]) ? [m+1,0] : null});
  }));
  const top=Math.min(0,...measures.flatMap(measure=>measure.voices.scoreNotes.flatMap(note=>note.getYs().map(y=>y-38))));
  const height=measures[0]?.tab.getYForLine(strings-1)+22 || 0;
  const system={measures,ties,scoreBottom,width:x+8,height,top};
  return system;
}

function renderBassScore(container, notes, strings, bar, barEnd) {
  const {Renderer,StaveTie,TabTie,StaveConnector}=Vex.Flow;
  const key=notationKeySignature(state.chart,state.notationUseKeySignature !== false);
  const system=layoutBassSystem([{bar,barEnd,notes}],strings,state.chart,key,400);
  if(!system.measures.length) return;
  const {measures,ties,width,scoreBottom}=system;
  const {height,top}=system;
  const renderer=new Renderer(container,Renderer.Backends.SVG);
  renderer.resize(width,height-top);
  const context=renderer.getContext();
  context.setFillStyle('#d8e1ec');
  context.setStrokeStyle('#8d9caf');
  context.setBackgroundFillStyle('#10151c');
  measures.forEach((measure,m)=>{
    const {stave,tab,voices,model,layout,notes,scoreBeams,tabBeams}=measure;
    const className='bass-system-measure';
    const group=context.openGroup(className);group.classList.add(className);
    group.setAttribute('data-index',String(measure.index ?? m));
    stave.setContext(context).draw();
    tab.setContext(context).draw();
    if(m===0) new StaveConnector(stave,tab).setType(StaveConnector.type.SINGLE_LEFT).setContext(context).draw();
    new StaveConnector(stave,tab).setType(StaveConnector.type.SINGLE_RIGHT).setContext(context).draw();
    const beatY=scoreBottom+12;
    layout.beats.forEach(beat=>group.append(bassSvgNode('text',{x:beat.x,y:beatY,
      'text-anchor':'middle',class:'bass-beat-number'},String(beat.number))));
    const draw=(note,index,className)=>{
      const item=model.events[index],noteGroup=context.openGroup(className);noteGroup.classList.add(className);
      if(item.sourceIndex !== null) {
        noteGroup.dataset.bassStart=String(notes[item.sourceIndex].start);noteGroup.dataset.bassEnd=String(notes[item.sourceIndex].end);
        noteGroup.setAttribute('data-bass-segment',String(item.sourceIndex));
        noteGroup.append(bassSvgNode('title',{},`${bassPitchLabel(item.midi)} · ${notes[item.sourceIndex].start.toFixed(2)}–${notes[item.sourceIndex].end.toFixed(2)} s · estimated rhythm`));
      }
      note.setContext(context).draw();context.closeGroup();
    };
    voices.scoreNotes.forEach((note,index)=>draw(note,index,'bass-score-note'));
    voices.tabNotes.forEach((note,index)=>draw(note,index,'bass-tab-note'));
    [...scoreBeams,...tabBeams].forEach(beam=>{
      beam.render_options.min_slope=-.12;beam.render_options.max_slope=.12;
      beam.setContext(context).draw();
    });
    context.closeGroup();
  });
  ties.forEach(({first,last})=>{
    const origin=first || last;
    const group=context.openGroup('bass-rhythm-tie');
    group.setAttribute('data-bass-segment',String(measures[origin[0]].model.events[origin[1]].sourceIndex));
    for(const [Tie,part] of [[StaveTie,'scoreNotes'],[TabTie,'tabNotes']]) {
      new Tie({first_note:first ? measures[first[0]].voices[part][first[1]] : null,
        last_note:last ? measures[last[0]].voices[part][last[1]] : null,
        first_indices:[0],last_indices:[0]}).setContext(context).draw();
    }
    context.closeGroup();
  });
  const svg=container.querySelector('svg'),model=measures[0].model;
  svg.setAttribute('viewBox',`0 ${top} ${width} ${height-top}`);
  svg.style.width=`${width*.65}px`;svg.style.height='auto';
  svg.setAttribute('role','img');
  const pickup = model.beats < model.fullBeats ? `; ${model.beats}-beat pickup` : '';
  svg.setAttribute('aria-label',`Bass rhythmic score and ${strings}-string TAB in ${model.fullBeats}/${model.beatValue}${pickup}; ${measures.length} measures; estimated rhythm; score sounds one octave below written pitch`);
  return {...system,height,top,model,layout:measures[0].layout};
}

function bassNotationDiagnostics(items, extraClass = '') {
  if (!items?.length) return null;
  const details = document.createElement('details');
  details.className = `bass-notation-diagnostic ${extraClass}`.trim();
  const hasDisplaced = items.some(item => /displaced/i.test(item.reason || ''));
  const allDisplaced = hasDisplaced && items.every(item => /displaced/i.test(item.reason || ''));
  const summary = document.createElement('summary');
  summary.textContent = allDisplaced
    ? `${items.length} overlapping bass note${items.length === 1 ? '' : 's'} displaced in notation`
    : hasDisplaced
    ? `${items.length} bass notation adjustment${items.length === 1 ? '' : 's'} or omitted portion${items.length === 1 ? '' : 's'}`
    : `${items.length} bass note portion${items.length === 1 ? '' : 's'} not drawn`;
  const description = document.createElement('p');
  description.textContent = allDisplaced
    ? 'Overlapping notes were shifted to fit the available voices. Original note timing and pitch are unchanged.'
    : 'These portions are shorter than the display grid or overlap within a voice after quantizing. Original note timing and pitch are unchanged.';
  const list = document.createElement('ul');
  items.forEach(item => {
    const row = document.createElement('li');
    const bar = item.bar == null ? '' : `Bar ${item.bar} · `;
    const reason = item.reason ? ` — ${item.reason}` : '';
    row.textContent = `${bar}${BassTuning.pitchName(item.midi)} · ${item.start.toFixed(3)}–${item.end.toFixed(3)} s (${Math.round((item.end - item.start) * 1000)} ms)${reason}`;
    list.append(row);
  });
  details.append(summary, description, list);
  return details;
}

let detailBassPlan = null;
function detailBassNotes(chart, bar, end, strings) {
  const measured = typeof hasReviewedBassEvents === "function" ? hasReviewedBassEvents(chart,bar,end) : Array.isArray(bar?.bass_events);
  if (!chart?.bars) return bassBarNotes(bar,end,strings);
  if (!measured) {
    detailBassPlan=null;
    const fallback=bassBarNotes(bar,end,strings);
    // Most legacy charts have no measured lane at all; avoid planning them.
    const intersects=chart.bars.some(other=>[other.bass_events,other.transcription_review?.bass?.events]
      .some(events=>Array.isArray(events)&&events.some(n=>n?.start<end&&n.end>bar.start)));
    if(!intersects)return fallback;
    const track=typeof reviewedBassTrack==='function'?reviewedBassTrack(chart):chart.bars.flatMap(owner=>owner.bass_events||[]);
    return bassWithLegacyFallback(bassBarNotes(bar,end,strings,track),fallback);
  }
  // The cursor can tick several times within one bar. Planning the entire
  // phrase at every tick repeats the same dynamic programming and copies all
  // the review events. Include every input to review-basis validation, so an
  // edit in another bar (including a tie or fingering) invalidates the plan.
  const signature=JSON.stringify([chart.source_path,chart.duration,chart.beat_times,chart.analysis_engine?.options,
    chart.bars.map(owner=>[owner.start,owner.bass_events,owner.transcription_review?.bass?.basis,owner.transcription_review?.bass?.events])]);
  if (detailBassPlan?.chart===chart && detailBassPlan.bar===bar && detailBassPlan.end===end &&
      detailBassPlan.strings===strings && detailBassPlan.signature===signature) return detailBassPlan.notes;
  const track=typeof reviewedBassTrack === "function" ? reviewedBassTrack(chart) : chart.bars.flatMap(owner=>owner.bass_events||[]);
  const notes=bassBarNotes(bar,end,strings,track);
  detailBassPlan={chart,bar,end,strings,signature,notes};
  return notes;
}

function renderDetailBass(bar, barEnd, time) {
  const container = elements.detailBass;
  if (!container) return;
  const strings = BassTuning.normalizeStringCount(state.bassStrings);
  // Reclip the complete saved track so editing bar starts cannot strand notes
  // in their original bar. Chord edits never alter the measured note times.
  const notes = detailBassNotes(state.chart,bar,barEnd,strings);
  const current = activeBassNote(notes, time);
  const signature = JSON.stringify([bar?.number, bar?.start, bar?.chord, bar?.time_signature, bar?.pickup_beats,
    barEnd, notes, strings, state.chart?.time_signature,
    (state.chart?.beat_times || []).filter(time=>time>=bar?.start && time<=barEnd),
    notationKeySignature(state.chart, state.notationUseKeySignature !== false)]);
  if (container._bassSignature !== signature) {
    container._bassSignature = signature;
    container.replaceChildren();
    const text = (tag, content, className = '') => {
      const node = document.createElement(tag); node.textContent = content; node.className = className; return node;
    };
    const header = text('div', '', 'bass-view-heading');
    header.append(text('h3', 'Bass Notes'));
    const select = document.createElement('select');
    select.setAttribute('aria-label', 'Bass strings');
    [4, 5, 6].forEach(count => { const option = text('option', `${count} strings`); option.value = String(count); select.append(option); });
    select.value = String(strings);
    select.addEventListener('change', () => {
      state.bassStrings = BassTuning.normalizeStringCount(select.value);
      updateDetailPane();
      if (state.chartRenderer === 'bass') renderChartPreview();
    });
    header.append(select);
    const caption = text('div', '', 'bass-view-current');
    const fretboard = text('div', '', 'bass-fretboard-scroll');
    fretboard.append(createBassFretboard(notes, strings));
    container.append(header, caption, fretboard);
    if (notes.length || Array.isArray(bar?.bass_events)) {
      const score = text('div', '', 'bass-score-scroll');
      container.append(score);
      try {
        const rendered = renderBassScore(score, notes, strings, bar, barEnd);
        const diagnostic = bassNotationDiagnostics(rendered?.model?.diagnostics);
        if (diagnostic) container.append(diagnostic);
      }
      catch (error) { score.textContent = notes.map(note => bassPitchLabel(note.midi)).join(' · '); console.warn('Bass score unavailable:', error.message); }
      const unplaced = notes.filter(note => !note.position);
      const outside = [...new Set(unplaced.filter(note => !BassTuning.positions(note.midi, strings).length).map(note => bassPitchLabel(note.midi)))];
      const overlapUnassigned = [...new Set(unplaced.filter(note => BassTuning.positions(note.midi, strings).length).map(note => bassPitchLabel(note.midi)))];
      container.append(text('p', `${BassTuning.configFor(strings).label} · phrase-based fingering · amber: this bar · teal: current. Scroll for higher frets.`, 'study-muted'));
      if (outside.length) container.append(text('p', `${outside.join(', ')} outside this tuning / 24 frets.`, 'bass-range-warning'));
      if (overlapUnassigned.length) container.append(text('p', `${overlapUnassigned.join(', ')} unassigned in TAB because overlapping pitches exceed available strings.`, 'bass-range-warning'));
      container.append(text('p', `Score sounds one octave below written pitch. ${Array.isArray(bar.bass_events) ? 'Fundamentals tracked independently of chord timing; uncertain attacks are left blank.' : 'Pitch preview from analysis cells.'} Estimated rhythm uses finer values for confirmed short notes; rests mark unvoiced gaps. Fingering is suggested.`, 'study-muted'));
    } else container.append(text('p', bar ? 'No confident bass fundamental for this bar. Reanalyse Chords with an existing bass stem to refresh.' : 'Select a bar to see its bass notes.', 'study-muted'));
  }
  container.querySelector('.bass-view-current').textContent = bar
    ? `Bar ${displayedBarNumber(bar, state.selectedIndex)} · ${current ? bassPitchLabel(current.midi) : 'No bass note at cursor'}` : 'No bar selected';
  container.querySelectorAll('[data-fretboard-midi]').forEach(node => node.classList.toggle('bass-current',
    Number(node.getAttribute('data-fretboard-midi')) === current?.midi && Number(node.getAttribute('data-fretboard-string')) === current?.position?.string
      && Number(node.getAttribute('data-fretboard-fret')) === current?.position?.fret));
  const activeIndex = current ? notes.indexOf(current) : -1;
  container.querySelectorAll('[data-bass-segment]').forEach(node => node.classList.toggle('bass-current', Number(node.getAttribute('data-bass-segment')) === activeIndex));
  const activeKey = `${signature}:${activeIndex}:${container.clientWidth}`;
  if (container._bassActiveKey !== activeKey) {
    container._bassActiveKey = activeKey;
    // Follow each new note once; let users pan freely until the next note.
    for (const [viewportClass, markerClass] of [['.bass-fretboard-scroll', '.bass-note-marker.bass-current'],
      ['.bass-score-scroll', '.bass-tab-note.bass-current']]) {
      const viewport = container.querySelector(viewportClass), marker = container.querySelector(markerClass);
      if (!viewport || !marker) continue;
      const area = viewport.getBoundingClientRect(), note = marker.getBoundingClientRect();
      if (note.left < area.left || note.right > area.right) viewport.scrollLeft += (note.left + note.right - area.left - area.right) / 2;
    }
  }
}
