'use strict';

/**
 * Mix planning: track order and how to get from each track to the next.
 * Pure functions over analysis objects — no I/O.
 */

/** Harmonic compatibility of two Camelot keys, 0..1. */
function keyCompatibility(camelot1, camelot2) {
  if (!camelot1 || !camelot2) return 0.5;
  const num1 = parseInt(camelot1, 10);
  const num2 = parseInt(camelot2, 10);
  if (!Number.isFinite(num1) || !Number.isFinite(num2)) return 0.5;
  const letter1 = camelot1.slice(-1);
  const letter2 = camelot2.slice(-1);
  const d = Math.min(Math.abs(num1 - num2), 12 - Math.abs(num1 - num2));

  if (d === 0 && letter1 === letter2) return 1.0;        // same key
  if (d === 1 && letter1 === letter2) return 0.9;        // neighbour on the wheel
  if (d === 0 && letter1 !== letter2) return 0.85;       // relative major/minor
  if (d <= 2) return 0.6;
  return 0.3;
}

const outTempo = (t) => (t.tempo && t.tempo.bpm_out) || t.bpm;
const inTempo = (t) => (t.tempo && t.tempo.bpm_in) || t.bpm;

/**
 * How the incoming tempo relates to the outgoing one.
 * `ratio` is 1 for a straight match, 2 when one incoming beat spans two
 * outgoing beats (incoming is "half time"), 0.5 for the reverse.
 * `rate` is the playback rate that makes the incoming track line up.
 */
function tempoRelation(fromBpm, toBpm) {
  let best = null;
  for (const ratio of [1, 2, 0.5]) {
    const rate = fromBpm / (toBpm * ratio);
    const dist = Math.abs(Math.log2(rate));
    if (!best || dist < best.dist - 1e-9) best = { ratio, rate, dist };
  }
  return { ratio: best.ratio, rate: best.rate, pct: Math.abs(best.rate - 1) };
}

function hasGrid(t) {
  return Array.isArray(t.beat_grid) && t.beat_grid.length >= 16;
}
function isSyncable(t) {
  return hasGrid(t) && !(t.grid && t.grid.syncable === false);
}

function nearestBeatIndex(grid, time) {
  let lo = 0;
  let hi = grid.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (grid[mid] <= time) lo = mid; else hi = mid;
  }
  return Math.abs(grid[lo] - time) <= Math.abs(grid[hi] - time) ? lo : hi;
}

const SMOOTH_PCT = 0.015; // tempos this close need (almost) no adjustment
const MATCH_PCT = 0.08;   // beyond this, time-stretching sounds wrong: don't beat-match
const FADE_PCT = 0.16;    // beyond this, a blend of any kind is a train wreck: cut

/** Cost of playing `b` right after `a` (lower is a smoother transition). */
function pairCost(a, b) {
  const rel = tempoRelation(outTempo(a), inTempo(b));
  // 4% apart in tempo costs about as much as a full key clash; beyond the
  // beat-matchable range the transition cannot be a blend at all.
  const tempoCost = rel.pct * 250 + (rel.ratio === 1 ? 0 : 3) + (rel.pct > MATCH_PCT ? 15 : 0);
  const keyCost = (1 - keyCompatibility(a.key && a.key.camelot, b.key && b.key.camelot)) * 10;
  return tempoCost + keyCost;
}

/**
 * Order tracks so neighbours are close in tempo and key.
 * Nearest-neighbour chains are built from every possible opening track and
 * the smoothest overall chain wins (ties keep the playlist's own first track).
 */
function orderTracksForMix(tracks) {
  if (tracks.length <= 2) return tracks.slice();
  const n = tracks.length;
  const cost = tracks.map((a) => tracks.map((b) => (a === b ? 0 : pairCost(a, b))));
  let best = null;
  for (let start = 0; start < n; start++) {
    const used = new Uint8Array(n);
    const order = [start];
    used[start] = 1;
    let total = 0;
    while (order.length < n) {
      const last = order[order.length - 1];
      let bi = -1;
      let bs = Infinity;
      for (let i = 0; i < n; i++) {
        if (!used[i] && cost[last][i] < bs) { bs = cost[last][i]; bi = i; }
      }
      used[bi] = 1;
      order.push(bi);
      total += bs;
    }
    if (!best || total < best.total - 1e-9) best = { total, order };
  }
  return best.order.map((i) => tracks[i]);
}

function planTransition(from, to) {
  const fromBpm = outTempo(from);
  const toBpm = inTempo(to);
  const rel = tempoRelation(fromBpm, toBpm);
  const keyCompat = keyCompatibility(from.key && from.key.camelot, to.key && to.key.camelot);
  const syncable = isSyncable(from) && isSyncable(to);

  let type;
  let beats;
  let technique;
  let sync = false;

  if (syncable && rel.pct <= MATCH_PCT) {
    sync = true;
    const pctText = `${rel.rate >= 1 ? '+' : ''}${((rel.rate - 1) * 100).toFixed(1)}%`;
    if (rel.ratio !== 1) {
      type = 'double-time';
      beats = 8;
      technique = `half/double-time blend, incoming tempo ${pctText}`;
    } else if (rel.pct <= SMOOTH_PCT) {
      type = 'smooth';
      beats = 16;
      technique = rel.pct < 0.002 ? 'beat-synced crossfade' : `beat-synced crossfade, incoming tempo ${pctText}`;
    } else {
      type = 'blend';
      beats = rel.pct > 0.05 ? 8 : 16;
      technique = `beat-matched crossfade, incoming tempo ${pctText}`;
    }
    // Clashing keys sound bad for long: keep the overlap short.
    if (keyCompat < 0.6) beats = Math.min(beats, 8);
  } else if (rel.pct > FADE_PCT && hasGrid(from)) {
    type = 'cut';
    beats = 0;
    technique = 'cut on the downbeat (tempos too far apart to blend)';
  } else {
    type = 'fade';
    beats = 0;
    technique = syncable ? 'quick crossfade (tempos too far apart to beat-match)' : 'crossfade (no steady beat to match)';
  }

  const fromEnd = Math.max(0, (from.duration || 0) - 0.5);
  let fromOutPoint = (from.transitions && Number.isFinite(from.transitions.mix_out)) ? from.transitions.mix_out : fromEnd * 0.95;
  let fromStartPoint;
  let fromInPoint = (from.transitions && Number.isFinite(from.transitions.mix_in)) ? from.transitions.mix_in : 0;
  let toInPoint = (to.transitions && Number.isFinite(to.transitions.mix_in)) ? to.transitions.mix_in : 0;

  if (sync) {
    const grid = from.beat_grid;
    const outIdx = nearestBeatIndex(grid, fromOutPoint);
    const inIdx = nearestBeatIndex(grid, fromInPoint);
    // On short tracks, never let the blend eat more than a third of what is played.
    const room = outIdx - inIdx;
    while (beats > 4 && beats > room / 3) beats /= 2;
    beats = Math.max(4, Math.min(beats, Math.max(4, outIdx)));
    const startIdx = Math.max(0, outIdx - beats);
    fromOutPoint = grid[outIdx];
    fromStartPoint = grid[startIdx];
    beats = outIdx - startIdx;
    if (hasGrid(to)) toInPoint = to.beat_grid[nearestBeatIndex(to.beat_grid, toInPoint)];
  } else if (type === 'cut') {
    const grid = from.beat_grid;
    const outIdx = nearestBeatIndex(grid, fromOutPoint);
    fromOutPoint = grid[outIdx];
    fromStartPoint = fromOutPoint;
    if (hasGrid(to)) toInPoint = to.beat_grid[nearestBeatIndex(to.beat_grid, toInPoint)];
  } else {
    const seconds = Math.min(6, Math.max(2, (fromOutPoint - fromInPoint) / 4));
    fromStartPoint = Math.max(fromInPoint, fromOutPoint - seconds);
  }

  const round3 = (v) => Math.round(v * 1000) / 1000;
  return {
    from: from.video_id,
    to: to.video_id,
    type,
    technique,
    sync,
    ratio: rel.ratio,
    rate: sync ? Math.round(rel.rate * 1e5) / 1e5 : 1,
    transitionBeats: beats,
    fromStartPoint: round3(fromStartPoint),
    fromOutPoint: round3(fromOutPoint),
    toInPoint: round3(toInPoint),
    crossfadeDuration: round3(fromOutPoint - fromStartPoint),
    fromBpm: Math.round(fromBpm * 100) / 100,
    toBpm: Math.round(toBpm * 100) / 100,
    bpmDiff: Math.round(Math.abs(fromBpm - toBpm * rel.ratio) * 100) / 100,
    tempoDiffPct: Math.round(rel.pct * 1000) / 10,
    keyCompat,
  };
}

function generateMixPlan(tracks, opts = {}) {
  const usable = tracks.filter((t) => t && t.video_id && Number.isFinite(t.bpm));
  const ordered = opts.keepOrder ? usable.slice() : orderTracksForMix(usable);
  const transitions = [];
  for (let i = 0; i < ordered.length - 1; i++) transitions.push(planTransition(ordered[i], ordered[i + 1]));
  return { order: ordered.map((t) => t.video_id), transitions };
}

module.exports = { generateMixPlan, planTransition, orderTracksForMix, keyCompatibility, tempoRelation };
