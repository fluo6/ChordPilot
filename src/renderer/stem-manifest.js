// The manifest carries metadata only. Audio references remain where older
// sessions expect them: stems / extra_stems, bound by stable lane name.
const StemManifest = (() => {
  const cleanId = value => typeof value === "string" && /^[a-z0-9_-]{1,64}$/i.test(value) ? value : "";
  const cleanModel = value => typeof value === "string" && /^[a-z0-9_. -]{1,100}$/i.test(value) ? value : "";
  const rows = value => Array.isArray(value) ? value : [];
  const inferredRoles = new Map([
    ["other", "accompaniment"], ["other_residual", "residual_accompaniment"],
    ["vocals", "vocals"], ["vocals_lead", "lead_vocal"], ["vocals_backing", "backing_vocal"], ["drums", "drums"], ["bass", "bass"], ["piano", "keys"], ["guitar", "guitar"]
  ]);
  const parts = new Set(["piano", "guitar", "other_residual"]);
  const usable = stem => stem && stem.exists !== false && stem.status !== "missing" && (stem.id || stem.path || stem.url);

  // Resolve duplicates before matching a transformed file. A later take must
  // never win just because it still has a cached preview.
  const playbackRank = stem => !usable(stem) ? 0 : stem.url ? 2 : 1;
  function preferredRows(stems) {
    const selected = new Map();
    for (const stem of rows(stems)) {
      if (!stem?.name) continue;
      const first = selected.get(stem.name);
      if (!first || playbackRank(stem) > playbackRank(first)) selected.set(stem.name, stem);
    }
    return [...selected.values()];
  }

  function drumLane(bundle) {
    return preferredRows(bundle?.stems).find(stem => stem.name === "drums" && usable(stem));
  }

  function takeIdentity(stem) {
    return usable(stem) ? JSON.stringify([stem.id, stem.path, stem.url, stem.content_sha256]) : null;
  }

  const contentHash = stem => usable(stem) && typeof stem.content_sha256 === "string" &&
    /^[a-f0-9]{64}$/i.test(stem.content_sha256) ? stem.content_sha256.toLowerCase() : null;

  // Analysis can survive a cache relocation if its audio bytes are identical;
  // transport ownership still uses the path/id-sensitive takeIdentity.
  function sameAnalysisTake(before, after, requireDigest = false) {
    if (!usable(before) || !usable(after)) return false;
    const left = contentHash(before), right = contentHash(after);
    if (left || right || requireDigest) return Boolean(left && left === right);
    return takeIdentity(before) === takeIdentity(after);
  }

  // Keep generated text as historical evidence, but never present a known
  // contradictory take receipt as a current transcription. A FAST run can
  // have a detached vocal source (no bundle row), so absence alone is not
  // proof that that historical result is stale.
  function markLyricSourceReview(chart, audio, previousBundle) {
    const lyric = chart?.lyrics;
    if (!lyric?.ok || lyric.source_content_sha256 == null || lyric.stale) return;
    const expected = typeof lyric.source_content_sha256 === "string" &&
      /^[a-f0-9]{64}$/i.test(lyric.source_content_sha256) ? lyric.source_content_sha256.toLowerCase() : null;
    let changed = !expected;
    if (lyric.source === "vocals stem") {
      const known = bundle => rows(bundle?.stems).some(row => row?.name === "vocals");
      if (known(chart.stems) || known(previousBundle)) {
        changed ||= contentHash(combinedVocalLane(chart.stems)) !== expected;
      }
    } else if (lyric.source === "full mix") {
      const actual = audio?.content_sha256;
      changed ||= audio?.sourceMismatch === true ||
        (typeof actual === "string" && /^[a-f0-9]{64}$/i.test(actual) && actual.toLowerCase() !== expected);
    }
    if (changed) chart.lyrics = {...lyric, stale:true};
  }

  // These opt-in transcriptions used the recording, not a generated stem.
  // null means a classic/legacy stem analysis; false means missing/changed receipt.
  function fullMixTrackMatches(track, chart, audioHash) {
    if (track?.source !== "full mix" || !["dettato","sheetsage2-refined"].includes(track.model)) return null;
    const expected = track.source_content_sha256;
    const actual = audioHash ?? chart?.structure?.analysis?.source_hash;
    return typeof expected === "string" && /^[a-f0-9]{64}$/i.test(expected)
      && typeof actual === "string" && actual.toLowerCase() === expected.toLowerCase();
  }

  function updatePreparedTrackReviews(chart, before, after, audio) {
    const vocal = chart.melody?.source === "vocals_lead" ? isolatedLeadLane : combinedVocalLane;
    for (const [kind, lane] of [["drums", drumLane], ["melody", vocal]]) {
      if (chart[kind]) chart[kind] = {...chart[kind],
        stale: Boolean(chart[kind].stale || !(fullMixTrackMatches(chart[kind],chart,audio?.sourceMismatch || audio?.exists===false ? "" : audio?.content_sha256) ?? sameAnalysisTake(lane(before), lane(after), true)))};
    }
    markLyricSourceReview(chart, audio, before);
  }

  function combinedVocalLane(bundle) {
    return preferredRows(bundle?.stems).find(stem => stem.name === "vocals" && usable(stem));
  }

  function isolatedLeadLane(bundle) {
    if (!bundle?.ok) return undefined;
    return preferredRows(bundle.extra_stems).find(stem => stem.name === 'vocals_lead' && usable(stem));
  }

  function withStemManifest(bundle) {
    if (!bundle?.ok || (!Array.isArray(bundle.stems) && !Array.isArray(bundle.extra_stems))) return bundle;
    const inferredModel = typeof bundle.engine === "string" ? bundle.engine.match(/^demucs ([\w.-]+)(?: |$)/i)?.[1] : "";
    const model = cleanModel(bundle.model) || (inferredModel !== "cached" ? cleanModel(inferredModel) : "") || "unknown";
    const candidates = new Map();
    for (const [stemRows, isExtra] of [[rows(bundle.stems), false], [rows(bundle.extra_stems), true]]) {
      for (const stem of stemRows) {
        const id = cleanId(stem?.name);
        if (id && (!candidates.has(id) || playbackRank(stem) > playbackRank(candidates.get(id).stem))) {
          candidates.set(id, { isExtra, stem });
        }
      }
    }
    const overrides = new Map();
    if (bundle.manifest?.version === 1) {
      for (const lane of rows(bundle.manifest.lanes)) {
        const id = cleanId(lane?.id);
        if (id && !overrides.has(id)) {
          overrides.set(id, lane);
          if (!candidates.has(id)) candidates.set(id, { isExtra: true });
        }
      }
    }
    const lanes = [...candidates].map(([id, { isExtra, stem }]) => {
      const old = overrides.get(id);
      const role = cleanId(stem?.role) || cleanId(old?.role) || inferredRoles.get(id) || "other_instrument";
      const laneModel = cleanModel(stem?.model) || cleanModel(old?.model)
        || (id === "vocals" ? cleanModel(bundle.vocal_model) : "") || model;
      const knownPart = isExtra && parts.has(id);
      const parent = cleanId(old?.parent) || (knownPart ? "other" : "");
      return { id, role, model: laneModel,
        mode: old?.mode === "solo" || old?.mode === "component" ? old.mode : isExtra ? (knownPart ? "component" : "solo") : "base",
        ...(parent && parent !== id ? { parent } : {})
      };
    });
    // Components describe a disjoint decomposition of a base lane. Unknown,
    // chained or malformed derivatives stay solo-only instead of double summing.
    const bases = new Set(lanes.filter(lane => lane.mode === "base" && !lane.parent).map(lane => lane.id));
    for (const lane of lanes) {
      if (!bases.has(lane.id) && !(lane.mode === "component" && bases.has(lane.parent))) lane.mode = "solo";
    }
    return { ...bundle, manifest: { version: 1, lanes } };
  }

  function mixStemPlayers(players, solo) {
    const available = players.filter(p => usable(p.stem));
    if (solo) {
      const player = available.find(p => p.stem.name === solo);
      // Solo is an audition, not a change to the stored mute in the normal mix.
      return player ? [player] : [];
    }
    // Relinking can leave one row sharing an ID with one take and a URL with
    // another. Group overlapping locators before choosing audible lanes.
    const groups = [];
    for (const player of available) {
      const keys = ["path","id","url"].filter(k => player.stem[k]).map(k => k + ":" + player.stem[k]);
      const group = { players: [player], keys: new Set(keys) };
      for (let i = groups.length - 1; i >= 0; --i) {
        if (!keys.some(k => groups[i].keys.has(k))) continue;
        group.players.push(...groups[i].players);
        for (const k of groups[i].keys) group.keys.add(k);
        groups.splice(i, 1);
      }
      groups.push(group);
    }
    const winners = new Set();
    for (const group of groups) {
      // A base file aliased as a component is not isolated, even when that
      // base is muted. Do not let it replace a different combined parent.
      const baseOnly = group.players.some(p => (p.lane?.mode || "base") === "base");
      const winner = available.find(p => group.players.includes(p) && !p.muted &&
        p.lane?.mode !== "solo" && (!baseOnly || p.lane?.mode !== "component"));
      if (winner) winners.add(winner);
    }
    const decomposed = new Set([...winners].filter(p => p.lane?.mode === "component").map(p => p.lane.parent));
    return available.filter(p => winners.has(p) && !decomposed.has(p.lane?.id));
  }

  return { withStemManifest, mixStemPlayers, usable, preferredRows, combinedVocalLane, isolatedLeadLane, drumLane, takeIdentity, sameAnalysisTake, fullMixTrackMatches, updatePreparedTrackReviews, markLyricSourceReview };
})();
if (typeof module !== "undefined" && module.exports) module.exports = StemManifest;
