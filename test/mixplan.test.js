'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateMixPlan, planTransition, orderTracksForMix, keyCompatibility, tempoRelation } = require('../server/mixplan');

/** A minimal analysis object with a constant beat grid. */
function track(id, bpm, camelot, opts = {}) {
  const interval = 60 / bpm;
  const beats = opts.beats || 400;
  const first = opts.first === undefined ? 0.3 : opts.first;
  const grid = Array.from({ length: beats }, (_, i) => Math.round((first + i * interval) * 1000) / 1000);
  const duration = grid[grid.length - 1] + 2;
  const outIdx = Math.floor((beats - 9) / 4) * 4;
  return {
    video_id: id,
    bpm,
    duration,
    beat_grid: opts.noGrid ? [] : grid,
    grid: { mode: 'fixed', syncable: opts.syncable !== false },
    tempo: { bpm_in: bpm, bpm_out: bpm },
    key: { camelot },
    transitions: { mix_in: grid[0], mix_out: grid[outIdx] },
  };
}

test('key compatibility follows the Camelot wheel', () => {
  assert.equal(keyCompatibility('8A', '8A'), 1.0);
  assert.equal(keyCompatibility('8A', '9A'), 0.9);
  assert.equal(keyCompatibility('12B', '1B'), 0.9, 'the wheel wraps from 12 to 1');
  assert.equal(keyCompatibility('8A', '8B'), 0.85, 'relative major/minor');
  assert.equal(keyCompatibility('8A', '10A'), 0.6);
  assert.equal(keyCompatibility('1A', '11A'), 0.6, 'two steps across the wrap');
  assert.equal(keyCompatibility('8A', '2B'), 0.3);
  assert.equal(keyCompatibility(null, '8A'), 0.5);
});

test('tempo relation recognises half and double time', () => {
  assert.deepEqual(tempoRelation(128, 128), { ratio: 1, rate: 1, pct: 0 });
  const half = tempoRelation(140, 70);
  assert.equal(half.ratio, 2);
  assert.ok(Math.abs(half.rate - 1) < 1e-9);
  const dbl = tempoRelation(87, 174);
  assert.equal(dbl.ratio, 0.5);
  const near = tempoRelation(128, 124);
  assert.equal(near.ratio, 1);
  assert.ok(Math.abs(near.rate - 128 / 124) < 1e-9);
});

test('transition type follows the tempo difference', () => {
  const a = track('a', 126, '8A');
  assert.equal(planTransition(a, track('b', 126.5, '8A')).type, 'smooth');
  assert.equal(planTransition(a, track('b', 124, '8A')).type, 'blend');
  assert.equal(planTransition(a, track('b', 63, '8A')).type, 'double-time');
  assert.equal(planTransition(a, track('b', 112, '8A')).type, 'fade', '12% apart: no beat-matching');
  assert.equal(planTransition(a, track('b', 100, '8A')).type, 'cut', '26% apart: cut');
});

test('beat-matched transitions sit on the beat grids', () => {
  const from = track('a', 128, '8A');
  const to = track('b', 124, '9A');
  const t = planTransition(from, to);
  assert.equal(t.sync, true);
  assert.equal(t.transitionBeats, 16);
  assert.ok(Math.abs(t.rate - 128 / 124) < 1e-4, 'incoming rate brings 124 up to 128');
  assert.ok(from.beat_grid.includes(t.fromStartPoint) && from.beat_grid.includes(t.fromOutPoint));
  assert.equal(from.beat_grid.indexOf(t.fromOutPoint) - from.beat_grid.indexOf(t.fromStartPoint), 16);
  assert.equal(t.toInPoint, to.beat_grid[0]);
  assert.ok(Math.abs(t.crossfadeDuration - 16 * (60 / 128)) < 0.01);
});

test('clashing keys and short tracks get shorter blends', () => {
  assert.equal(planTransition(track('a', 126, '8A'), track('b', 126, '2B')).transitionBeats, 8);
  const short = planTransition(track('a', 126, '8A', { beats: 40 }), track('b', 126, '8A'));
  assert.ok(short.transitionBeats <= 8, `short track: ${short.transitionBeats} beats`);
  assert.ok(short.fromStartPoint >= 0 && short.fromStartPoint < short.fromOutPoint);
});

test('tracks without a trustworthy grid are faded, not beat-matched', () => {
  const t = planTransition(track('a', 126, '8A', { syncable: false }), track('b', 126, '8A'));
  assert.equal(t.sync, false);
  assert.equal(t.type, 'fade');
  assert.ok(t.crossfadeDuration >= 2 && t.crossfadeDuration <= 6);
  const none = planTransition(track('a', 126, '8A', { noGrid: true }), track('b', 100, '8A'));
  assert.equal(none.type, 'fade', 'cannot cut on a downbeat without a grid');
});

test('ordering prefers small tempo steps and compatible keys', () => {
  const tracks = [track('t128', 128, '5A'), track('t124', 124, '6A'), track('t132', 132, '10B'), track('t120', 120, '8A'), track('t126', 126, '9A')];
  const order = orderTracksForMix(tracks).map((t) => t.bpm);
  const steps = order.slice(1).map((b, i) => Math.abs(b - order[i]) / order[i]);
  assert.ok(Math.max(...steps) < 0.08, `every step is beat-matchable: ${order.join(' → ')}`);
  const plan = generateMixPlan(tracks);
  assert.equal(plan.order.length, 5);
  assert.equal(plan.transitions.length, 4);
  assert.ok(plan.transitions.every((t) => t.sync));
  assert.deepEqual(generateMixPlan(tracks, { keepOrder: true }).order, tracks.map((t) => t.video_id));
});

test('unusable entries are ignored', () => {
  const plan = generateMixPlan([track('a', 126, '8A'), null, { video_id: 'x' }, track('b', 127, '8A')]);
  assert.deepEqual(plan.order.sort(), ['a', 'b']);
});
