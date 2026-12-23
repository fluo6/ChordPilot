function hasVocalStem(chart=state.chart) {
  return Boolean(chart?.stems?.ok && StemManifest.combinedVocalLane(chart.stems));
}

async function runMelodyJob(prepare=false,force=false,source='vocals') {
  if(state.melodyBusy||state.drumBusy||state.isAnalyzing||state.study?.busy||!state.audio?.path||state.audio.exists===false||!hasChart())return;
  const chart=state.chart,audio=state.audio,audioPath=audio.path,bundle=chart.stems;
  const takes=value=>[StemManifest.takeIdentity(StemManifest.combinedVocalLane(value)),
    ...(source==='vocals_lead'?[StemManifest.takeIdentity(StemManifest.isolatedLeadLane(value))]:[])];
  const identity=JSON.stringify(takes(bundle));
  const current=()=>state.chart===chart&&state.audio===audio&&audio.exists!==false&&(prepare?chart.stems===bundle:JSON.stringify(takes(chart.stems))===identity);
  const label=prepare?'Preparing vocal stem':'Analysing vocal melody';
  state.melodyBusy=true;state.melodyError=null;setAnalysisActive(true,`${label}…`);updateButtons();renderBars();const job=addJob(label,'running');
  try {
    if(prepare){const opts=typeof collectAnalysisOptions==='function'?collectAnalysisOptions():undefined;const stems=await window.chordPilot.prepareStems(audioPath,opts,savedAudioFingerprint(audio,chart));
      if(!stems?.ok)throw Error(stems?.error || 'Stem preparation failed.');if(!current()){finishJob(job,`${label} finished for the previous session`);return;}
      chart.stems=stems;if(chart.melody)chart.melody={...chart.melody,stale:true};if(chart.drums)chart.drums={...chart.drums,stale:true};
      renderStems(stems);setStatus('Vocal stem ready. Select Analyse Melody to create the lead sheet.');
    }else{
      const request={audioPath,force,language:chart.lyrics?.language || chart.analysis_engine?.options?.lyrics_language || chart.melody?.language || 'auto',...(source==='vocals_lead'?{melodySource:source}:{})};
      const expectedSourceHash=savedAudioFingerprint(audio, chart);
      if(expectedSourceHash)request.expectedSourceHash=expectedSourceHash;
      const key = window.chordPilot.isWebRuntime ? "id" : "path";
      const expected = {vocals:StemManifest.combinedVocalLane(chart.stems)?.[key] ?? null};
      if(source==='vocals_lead')expected.vocals_lead=StemManifest.isolatedLeadLane(chart.stems)?.[key] ?? null;
      request[key === "id" ? "expectedStemIds" : "expectedStemPaths"] = expected;
      const result=await window.chordPilot.analyzeMelody(request);
      if(!result?.ok||!Array.isArray(result.events))throw Error(result?.error || 'Melody analysis returned no result.');
      if(!current()){finishJob(job,`${label} finished for the previous session`);return;}
      if(chart.melody?.previous_reviews)result.previous_reviews=chart.melody.previous_reviews;
      if(result.fingerprint && chart.melody?.voice_review?.melody_fingerprint===result.fingerprint &&
          (chart.melody.source || 'vocals')===(result.source || 'vocals') &&
          JSON.stringify(chart.melody.events)===JSON.stringify(result.events))
        result.voice_review=chart.melody.voice_review;
      const estimate=result.source==='vocals_lead' && StemManifest.isolatedLeadLane(chart.stems)?.model==='Karaoke 2 estimate';
      chart.melody=result;setStatus(`Lead sheet ready: ${result.events.length} estimated vocal notes${result.cached?' · cached':''}${result.source_fallback?' · isolated lead unavailable; used combined vocals':estimate?' · lead estimate (may include backing voices)':result.source==='vocals_lead'?' · isolated lead':''}`);
    }
    finishJob(job,`${label} complete`);
  }catch(error){appendLog(`melody: ${error.message}`);finishJob(job,`${label} failed: ${error.message}`,'error');
    if(current()){if(isOriginalSourceUnverified(error))markOriginalSourceUnverified();state.melodyError={chart,message:error.message};setStatus(error.message);showErrorDialog('Melody Analysis',error.message);}
  }finally{state.melodyBusy=false;setAnalysisActive(false);updateButtons();renderBars();renderHome();}
}
async function analyzeMelody(force=false,source='vocals'){return runMelodyJob(false,force,source);}
async function prepareMelodyStems(){return runMelodyJob(true);}

function preserveMelodyAnalysis(chart,previousChart) {
  if(!previousChart?.melody?.ok)return;
  const isolated=previousChart.melody.source==='vocals_lead';
  const vocal = value => isolated ? StemManifest.isolatedLeadLane(value?.stems) : StemManifest.combinedVocalLane(value?.stems);
  const before=vocal(previousChart),after=vocal(chart);
  const same=before&&after&&StemManifest.takeIdentity(before)===StemManifest.takeIdentity(after);
  chart.melody={...previousChart.melody,stale:Boolean(previousChart.melody.stale||!same)};
  preserveTrackReviews(chart, previousChart, "melody");
}
