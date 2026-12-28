// Convert ChordPilot's existing bass/drum engraving models to alphaTab's
// public score model. This module never reads audio or changes chart data.
(function(root){
  const bassTuning=typeof module!=='undefined'?require('./bass-tuning.js'):root.BassTuning;
  const displayedBarNumber=typeof module!=='undefined'?require('./notation-clock.js').displayedBarNumber:root.displayedBarNumber;
  const drumMap={kick:36,snare:38,hihat:42,tom:47,cymbal:49};
  // Split an already quantized bar, never the detector stream. Both lanes keep
  // exactly the same written onset for a simultaneous attack or triplet.
  function drumLanes(model,split){
    const events=model.events;
    if(!split)return [events];
    return [false,true].map(foot=>{
      const result=[];
      for(const event of events){
        const keep=instrument=>(instrument==='kick')===foot;
        const item={...event,instruments:event.instruments.filter(keep),hits:(event.hits||[]).filter(hit=>keep(hit.instrument))};
        const previous=result.at(-1);
        // A subdivision needed only by the other voice need not produce a
        // printed rest. Extend a straight figure within its pulse only when
        // its new length has an exact simple or dotted spelling.
        if(previous&&!item.instruments.length&&!item.triplet&&!previous.triplet&&previous.beat===item.beat){
          const beats=previous.beats+item.beats;
          const plain=model.beatValue/beats;
          const dots=Number.isInteger(Math.log2(plain))?0:1;
          const duration=plain*(dots?1.5:1);
          if(duration>=1&&duration<=128&&Number.isInteger(Math.log2(duration))){
            Object.assign(previous,{beats,duration:String(duration),dots});continue;
          }
        }
        result.push(item);
      }
      return result;
    });
  }
  function bassVoices(notes,bar,end,chart){
    // Quantize each voice independently. Keep original note indices for
    // seeking, diagnostics and TAB, and normalize offsets to one bar grid.
    const voices=[0,1].map(voice=>{
      const indices=notes.flatMap((note,i)=>(note.scoreVoice||0)===voice?[i]:[]);
      return {indices,model:bassRhythm(indices.map(i=>notes[i]),bar,end,chart)};
    });
    const unitDenominator=Math.max(...voices.map(v=>v.model.unitDenominator));
    const events=[],diagnostics=[];
    voices.forEach(({indices,model},voice)=>{
      const scale=unitDenominator/model.unitDenominator;
      for(const event of model.events)events.push({...event,voice,offset:event.offset*scale,units:event.units*scale,
        sourceIndex:event.sourceIndex===null?null:indices[event.sourceIndex]});
      for(const item of model.diagnostics)diagnostics.push({...item,sourceIndex:indices[item.sourceIndex]});
    });
    const first=voices[0].model;
    return {...first,unitDenominator,totalUnits:first.totalUnits*unitDenominator/first.unitDenominator,
      events,diagnostics,splitBass:true};
  }
  function createScore(alpha,fixture,{barsPerLine=4}={}){
    const m=alpha.model,score=new m.Score(),track=new m.Track(),staff=new m.Staff();
    const unsupported=fixture.kind==='bass'?fixture.measures.flatMap((measure,bar)=>measure.model.events
      .filter(event=>event.sourceIndex!==null&&!event.position)
      .map(event=>({bar,source:event,transcription:measure.notes?.[event.sourceIndex]}))):[];
    // alphaTab's combined notation+TAB renderer requires every note to have a
    // valid string/fret. Keep the exact pitch in the score, but use its stable
    // notation-only layout for the whole passage when any note is out of range.
    // This avoids a worker-side engraving exception without changing source
    // pitches, durations, ties, or the existing ChordPilot renderer's TAB view.
    const effectiveMode=fixture.kind==='bass'&&fixture.mode!=='notation'&&unsupported.length?'notation':fixture.mode;
    const pitched=fixture.kind!=='drums';
    // alphaTab links adjacent voices by index while finishing the score.
    // Never drop a voice mid-song, even when that instrument rests for a bar.
    const drumClasses=pitched?[]:fixture.measures.flatMap(s=>s.model.events.flatMap(e=>e.instruments));
    const splitDrums=drumClasses.includes('kick')&&drumClasses.some(key=>key!=='kick');
    score.title='';track.name=fixture.kind==='bass'?'Bass':fixture.kind==='melody'?'Lead vocal':'Drums';track.shortName='';
    score.addTrack(track);track.addStaff(staff);
    track.playbackInfo.program=fixture.kind==='bass'?33:0;
    track.defaultSystemsLayout=barsPerLine;score.defaultSystemsLayout=barsPerLine;
    staff.isPercussion=fixture.kind==='drums';
    staff.showTablature=fixture.kind==='bass'&&effectiveMode!=='notation';
    staff.showStandardNotation=staff.isPercussion||effectiveMode!=='tab';
    if(fixture.kind==='bass'){
      staff.stringTuning=new m.Tuning('Bass',bassTuning.configFor(fixture.strings).midi,false);
      staff.displayTranspositionPitch=-12;
    }
    const audit=[],annotations=[],diagnostics=[];
    let previousSection='';
    const previous=[];
    const keyFifths={C:0,G:1,D:2,A:3,E:4,B:5,'F#':6,'C#':7,F:-1,Bb:-2,Eb:-3,Ab:-4,Db:-5,Gb:-6,Cb:-7,
      Am:0,Em:1,Bm:2,'F#m':3,'C#m':4,'G#m':5,'D#m':6,'A#m':7,Dm:-1,Gm:-2,Cm:-3,Fm:-4,Bbm:-5,Ebm:-6,Abm:-7};
    fixture.measures.forEach((source,index)=>{
      const master=new m.MasterBar(),bar=new m.Bar();
      const model=source.model;
      master.timeSignatureNumerator=model.beats;master.timeSignatureDenominator=model.beatValue;
      if(source.bar?.pickup_beats){
        const clock=typeof module!=='undefined'?require('./notation-clock.js').notationMeter:root.notationMeter;
        const {fullBeats,beatValue,beats}=clock(source.bar,fixture.chart);
        if(beats===model.beats && beats<fullBeats){
          master.timeSignatureNumerator=fullBeats;master.timeSignatureDenominator=beatValue;master.isAnacrusis=true;
        }
      }
      master.isRepeatStart=Boolean(source.bar?.repeat_start);
      const rawRepeat=source.bar?.repeat_end;
      const repeat=typeof rawRepeat==="number" || (typeof rawRepeat==="string" && /^\d+$/.test(rawRepeat.trim())) ? Number(rawRepeat) : 0;
      master.repeatCount=Number.isSafeInteger(repeat)&&repeat>0?repeat:0;
      const sectionKey=source.sectionId || source.bar?.section_id || source.section;
      if(source.section && sectionKey!==previousSection){
        // Section names are drawn in ChordPilot's overlay above each system so
        // alphaTab does not place marker text inside the music staff.
        if(index)track.addLineBreaks(index);previousSection=sectionKey;
      }
      score.addMasterBar(master);staff.addBar(bar);
      bar.clef=staff.isPercussion?m.Clef.Neutral:fixture.kind==='melody'?m.Clef.G2:m.Clef.F4;
      bar.keySignature=staff.isPercussion?0:keyFifths[fixture.key] ?? 0;
      if(!staff.isPercussion && Object.hasOwn(keyFifths,fixture.key) && fixture.key.endsWith('m')){
        bar.keySignatureType=m.KeySignatureType.Minor;
      }
      const lanes=model.splitBass?[0,1].map(v=>model.events.filter(e=>e.voice===v)):
        pitched?[model.events]:drumLanes(model,splitDrums);
      const voices=lanes.map(()=>{const voice=new m.Voice();bar.addVoice(voice);return voice;});
      // Keep overlay anchors time-ordered even for bars with independent rhythms.
      const ordered=lanes.flatMap((lane,v)=>lane.map((event,i)=>({event,i,v})))
        .sort((a,b)=>a.event.offset-b.event.offset||a.v-b.v);
      ordered.forEach(({event,i:eventIndex,v})=>{
        const voice=voices[v];
        const beat=new m.Beat();voice.addBeat(beat);beat.duration=Number(event.duration);beat.dots=event.dots;
        if(event.triplet){beat.tupletNumerator=3;beat.tupletDenominator=2;}
        const next=lanes[v][eventIndex+1];
        const pulse=pitched?model.unitDenominator/model.beatValue:1;
        const silent=e=>pitched?e.sourceIndex===null:!e.instruments.length;
        if(!next || silent(event) || silent(next) || Math.floor(event.offset/pulse)!==Math.floor(next.offset/pulse))beat.beamingMode=m.BeatBeamingMode.ForceSplitToNext;
        if(pitched && event.sourceIndex!==null){
          const note=new m.Note();
          if(event.position){note.string=fixture.strings+1-event.position.string;note.fret=event.position.fret;}
          else{
            // Keep the exact MIDI pitch in standard notation. alphaTab's public
            // pitch-only Note fields let the rest of the score keep its TAB.
            note.string=-1;note.fret=-1;note.tone=((event.midi%12)+12)%12;note.octave=Math.floor(event.midi/12);
            const transcription=fixture.measures[index].notes?.[event.sourceIndex];
            if(fixture.kind==='bass')
            diagnostics.push({kind:'unplayable-tab-note',bar:displayedBarNumber(source, index),midi:event.midi,
              pitch:bassTuning.pitchName(event.midi),sourceIndex:event.sourceIndex,
              start:transcription?.start,end:transcription?.end,frequencyHz:transcription?.frequency_hz,
              attackStart:transcription?.attack_start,confidence:transcription?.confidence,
              strings:fixture.strings,tuning:bassTuning.configFor(fixture.strings).label,
              reason:bassTuning.positions(event.midi,fixture.strings).length ? "Overlapping pitches cannot all be assigned to distinct strings." : bassTuning.unavailableReason(event.midi,fixture.strings)});
          }
          beat.addNote(note);
          const prior=previous[v],attack=source.notes?.[event.sourceIndex]?.attack_start;
          const connect=prior && prior.event.midi===event.midi &&
            (prior.event.tieToNext || prior.event.tieToFollowingBar && event.tieFromPrevious && prior.attack===attack);
          if(connect){note.isTieDestination=true;note.tieOrigin=prior.note;prior.note.tieDestination=note;}
          previous[v]={event,note,attack};
        } else if(fixture.kind==='drums'){
          for(const instrument of event.instruments){
            const articulation=drumMap[instrument];
            if(!articulation)throw Error(`Unsupported drum class: ${instrument}`);
            const note=new m.Note();note.percussionArticulation=articulation;beat.addNote(note);
          }
        } else {previous[v]=null;}
        const quarters=pitched?event.units*4/model.unitDenominator:
          event.beats*4/model.beatValue;
        audit.push({bar:index,event:eventIndex,beat,source:event,quarters});
      });
      annotations.push(...source.chords.map(chord=>({bar:index,...chord})));
    });
    score.finish(new alpha.Settings());
    // Fail visibly if the engraving library normalizes a musical value.
    for(const entry of audit){
      const {beat,source:event,quarters}=entry;
      if(Math.abs(beat.playbackDuration/960-quarters)>1e-8)throw Error(`Duration changed in bar ${entry.bar+1}: ${beat.playbackDuration/960} != ${quarters}`);
      if(pitched && event.sourceIndex!==null){
        const note=beat.notes[0];
        if(note.realValue!==event.midi || note.displayValue!==event.midi+(fixture.kind==='bass'?12:0))throw Error(`Pitch/octave changed in bar ${entry.bar+1}`);
        if(event.position){
          if(note.string!==fixture.strings+1-event.position.string || note.fret!==event.position.fret)throw Error('Bass fingering changed');
        }else if(!note.isPiano||note.string!==-1||note.fret!==-1)throw Error('Pitch-only note was not retained in standard notation');
      }
      if(fixture.kind==='drums' && beat.notes.map(note=>note.percussionArticulation).join(',')!==event.instruments.map(key=>drumMap[key]).join(','))
        throw Error(`Drum articulation changed in bar ${entry.bar+1}`);
    }
    return {score,audit,annotations,diagnostics,effectiveMode};
  }
  function buildFixture(kind){
    const chart=state.chart,bars=chart?.bars || [];
    if(!bars.length)throw Error('Analyze a song before rendering notation.');
    const ends=bars.map((_,index)=>barEndTime(index));
    const bassChart=kind==='bass'?{...chart,duration:ends.at(-1)}:null;
    const detectedNotesByBar=kind==='bass'?bassChartNotes(bassChart,4):null;
    let strings=kind==='bass'?bassTuning.recommendedStringCount(detectedNotesByBar.flat()):bassTuning.normalizeStringCount(state.bassStrings);
    // The full score uses inferred tuning; keep the manual detail-inspector preference.
    let bass=kind==='bass'?(strings===4?detectedNotesByBar:bassChartNotes(bassChart,strings)):null;
    // Range alone is insufficient: two overlapping low notes can both need
    // the same string. Promote only if an actual whole-phrase assignment
    // succeeds, not merely because a larger instrument exists.
    if(bass && strings<6 && bass.some(row=>row.some(n=>!n.position)) &&
        bass.every(row=>row.every(n=>n.position || bassTuning.positions(n.midi,6).length))){
      for(let candidate=strings+1;candidate<=6;candidate++){
        const planned=bassChartNotes(bassChart,candidate);
        if(planned.every(row=>row.every(n=>n.position))){strings=candidate;bass=planned;break;}
      }
    }
    const splitBass=bass?.some(row=>row.some(n=>n.scoreVoice===1));
    const melodySettings=kind==='melody'?melodyNotationSettings(state.melodyNotation):null;
    const melodyTrack=kind==='melody'&&typeof reviewedMelodyTrack==='function'?reviewedMelodyTrack(chart):undefined;
    const voiceReview=chart.melody?.voice_review?.melody_fingerprint===chart.melody?.fingerprint?chart.melody?.voice_review:null;
    const measures=bars.map((bar,index)=>{
      const end=ends[index];
      const notes=kind==='melody'?melodyBarNotes(chart,bar,end,melodyTrack):kind==='bass'?bass[index]:undefined;
      const model=kind==='melody'?melodyRhythm(notes,bar,end,chart,melodySettings,melodyTrack):
        splitBass?bassVoices(notes,bar,end,chart):kind==='bass'?bassRhythm(notes,bar,end,chart):
        drumRhythm(drumBarEvents(chart,bar,end),bar,end,chart);
      if(!model)throw Error(`Could not prepare bar ${displayedBarNumber(bar, index)} for notation.`);
      return {number:displayedBarNumber(bar, index),start:Number(bar.start),end,section:String(bar.section || '').trim(),sectionId:bar.section_id || bar.section,bar,
        notes,model,reviewIssues:kind==='melody'?melodyQualityDiagnostics(model,notes,voiceReview):[],
        chords:kind==='melody'?melodyChordEvents(chordEventsForBar(index),melodySettings.cleanChords):chordEventsForBar(index).map(event=>({chord:event.chord,start:event.start,end:event.end}))};
    });
    const key=typeof notationKeySignature==='function'?notationKeySignature(chart,state.notationUseKeySignature!==false,true):'';
    return {kind,strings,key,keyLabel:chartKeyText(chart)||chart.key||chart.detected_key||'C',
      mode:kind==='melody'?'notation':state.bassNotationMode||'both',melodySettings,tempo:chart.tempo||0,title:chart.title||'',chart,measures};
  }
  function timeToTick(fixture,time){
    let ticks=0;
    for(const source of fixture.measures){
      const {model}=source,total=model.beats*4/model.beatValue*960;
      if(time>=source.end){ticks+=total;continue;}
      if(time<=source.start)return ticks;
      const anchors=model.anchors,index=anchors.findIndex((end,i)=>i>0&&time<end)-1;
      return ticks+(index+(time-anchors[index])/(anchors[index+1]-anchors[index]))*4/model.beatValue*960;
    }
    return ticks;
  }
  function tickToTime(fixture,tick){
    let offset=0;
    for(const source of fixture.measures){
      const {model}=source,total=model.beats*4/model.beatValue*960;
      if(tick>=offset+total){offset+=total;continue;}
      const position=Math.max(0,tick-offset)/(4/model.beatValue*960),index=Math.min(model.beats-1,Math.floor(position));
      return model.anchors[index]+(position-index)*(model.anchors[index+1]-model.anchors[index]);
    }
    return fixture.measures.at(-1)?.end || 0;
  }
  function activeEntryAtTick(audit,tick){
    // A long kick and a subdivided hands part can both span this tick. Use
    // the latest written onset rather than jumping back to the longer note.
    let lo=0,hi=audit.length;
    while(lo<hi){const mid=(lo+hi)>>>1;if(audit[mid].beat.absolutePlaybackStart<=tick)lo=mid+1;else hi=mid;}
    const entry=audit[lo-1];
    return entry&&tick<entry.beat.absolutePlaybackStart+entry.beat.playbackDuration?entry:null;
  }
  const api={createScore,buildFixture,timeToTick,tickToTime,drumMap,activeEntryAtTick};
  if(typeof module!=='undefined')module.exports=api;else root.AlphaTabScore=api;
})(globalThis);
