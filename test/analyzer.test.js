'use strict';

/**
 * Analyzer accuracy against synthetic tracks whose tempo, beat positions,
 * bar lines and key are known exactly.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzePCM, ANALYSIS_VERSION } = require('../server/analyzer');
const { synthesizeTrack, DEMO_TRACKS, encodeWav, decodeWav } = require('../server/demo-generator');

function tempoError(found, truth) {
  // The analyzer may report half or double time for tempos outside 70–180 BPM.
  return Math.min(...[0.5, 1, 2].map((m) => Math.abs(found - truth * m)));
}

function check(spec) {
  const { samples, sampleRate, truth } = synthesizeTrack(spec);
  const a = analyzePCM(samples, sampleRate, { videoId: spec.id });

  assert.ok(tempoError(a.bpm, truth.bpm) < 0.05, `${spec.id}: bpm ${a.bpm} vs ${truth.bpm}`);
  assert.equal(a.grid.mode, 'fixed', `${spec.id}: steady track should get a fixed grid`);
  assert.equal(a.grid.syncable, true);

  // Every true beat has a grid beat within a few milliseconds.
  const errs = truth.beats.map((t) => Math.min(...a.beat_grid.map((g) => Math.abs(g - t))));
  errs.sort((x, y) => x - y);
  const median = errs[errs.length >> 1];
  assert.ok(median < 0.005, `${spec.id}: median beat error ${(median * 1000).toFixed(1)} ms`);

  // The grid starts on a bar line (only checked when the tempo octave matches).
  if (Math.abs(a.bpm - truth.bpm) < 0.05) {
    let nearest = 0;
    truth.beats.forEach((t, i) => { if (Math.abs(t - a.beat_grid[0]) < Math.abs(truth.beats[nearest] - a.beat_grid[0])) nearest = i; });
    assert.equal(nearest % 4, 0, `${spec.id}: grid should start on a downbeat (starts on beat ${nearest % 4 + 1} of the bar)`);
  }

  assert.equal(`${a.key.key} ${a.key.mode}`, `${truth.key} ${truth.mode}`, `${spec.id}: key`);
  assert.ok(Math.abs(a.bpm - 60 / a.beat_interval) < 0.01, 'bpm and beat interval agree');
  return a;
}

test('demo tracks: tempo, beat grid, downbeat and key are recovered', () => {
  const expectCamelot = { demo_track_1: '5A', demo_track_2: '6A', demo_track_3: '10B', demo_track_4: '8A', demo_track_5: '9A' };
  for (const spec of DEMO_TRACKS) {
    const a = check(spec);
    assert.equal(a.key.camelot, expectCamelot[spec.id]);
    assert.equal(a.analysis_version, ANALYSIS_VERSION);
    // Mix points sit on the grid's bar lines, inside the track.
    assert.ok(a.beat_grid.includes(a.transitions.mix_in), 'mix-in is a grid beat');
    assert.ok(a.beat_grid.includes(a.transitions.mix_out), 'mix-out is a grid beat');
    assert.equal(a.beat_grid.indexOf(a.transitions.mix_in) % 4, 0, 'mix-in is a downbeat');
    assert.equal(a.beat_grid.indexOf(a.transitions.mix_out) % 4, 0, 'mix-out is a downbeat');
    assert.ok(a.transitions.mix_out > a.duration * 0.6 && a.transitions.mix_out < a.duration);
    assert.ok(a.energy_sections.length > 5 && a.transitions.segments.length === a.energy_sections.length);
  }
});

test('other tempos, including non-integer and fast ones', () => {
  check({ id: 'bpm87.5', bpm: 87.5, root: 10, mode: 'minor', bars: 20, leadIn: 0.15, seed: 4 });
  check({ id: 'bpm100', bpm: 100, root: 3, mode: 'major', bars: 24, leadIn: 0.5, seed: 5 });
  check({ id: 'bpm123.47', bpm: 123.47, root: 6, mode: 'minor', bars: 48, leadIn: 0.62, seed: 7 });
  const dnb = check({ id: 'bpm174', bpm: 174, root: 0, mode: 'major', bars: 48, leadIn: 0.21, seed: 10 });
  assert.ok(Math.abs(dnb.bpm - 174) < 0.05, 'a 174 BPM track is not read at half speed');
});

test('very slow tracks are read in double time, consistently with the grid', () => {
  const { samples, sampleRate } = synthesizeTrack({ id: 'bpm64', bpm: 64, root: 5, mode: 'major', bars: 16, leadIn: 0.4, seed: 3 });
  const a = analyzePCM(samples, sampleRate);
  assert.ok(Math.abs(a.bpm - 128) < 0.1, `64 BPM should be reported as 128, got ${a.bpm}`);
  const interval = a.beat_grid[5] - a.beat_grid[4];
  assert.ok(Math.abs(interval - 60 / 128) < 0.002, 'grid spacing matches the reported tempo');
});

test('analysis survives a WAV round trip at 44.1 kHz', () => {
  const spec = DEMO_TRACKS[0];
  const { samples, sampleRate } = synthesizeTrack(spec);
  const wav = decodeWav(encodeWav(samples, sampleRate));
  assert.equal(wav.sampleRate, 44100);
  assert.equal(wav.samples.length, samples.length);
  const a = analyzePCM(wav.samples, wav.sampleRate);
  assert.ok(Math.abs(a.bpm - spec.bpm) < 0.05);
});

test('unusable audio is rejected with a clear error', () => {
  assert.throws(() => analyzePCM(new Float32Array(22050 * 3), 22050), /too short/);
  assert.throws(() => analyzePCM(new Float32Array(22050 * 30), 22050), /silent/);
});

test('noise without a beat still produces a usable (non-syncable or nominal) result', () => {
  let seed = 7;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 - 0.5; };
  const x = new Float32Array(22050 * 30);
  for (let i = 0; i < x.length; i++) x[i] = rand() * 0.3;
  const a = analyzePCM(x, 22050);
  assert.ok(Number.isFinite(a.bpm) && a.bpm >= 60 && a.bpm <= 200);
  assert.ok(Number.isFinite(a.transitions.mix_in) && Number.isFinite(a.transitions.mix_out));
  assert.ok(a.transitions.mix_out > a.transitions.mix_in);
});
