#!/usr/bin/env node
'use strict';

/**
 * Analyze a local audio file with the same analyzer the server uses.
 *
 *   node scripts/analyze-file.js path/to/track.mp3 [--json]
 *
 * Needs ffmpeg (system install, FFMPEG_PATH, or the bundled npm binary).
 */

const { spawnSync } = require('child_process');
const { analyzePCM, SAMPLE_RATE } = require('../server/analyzer');

function findFfmpeg() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  if (spawnSync('ffmpeg', ['-version']).status === 0) return 'ffmpeg';
  try { return require('@ffmpeg-installer/ffmpeg').path; } catch { return null; }
}

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/analyze-file.js <audio file> [--json]');
  process.exit(2);
}
const ffmpeg = findFfmpeg();
if (!ffmpeg) {
  console.error('ffmpeg not found');
  process.exit(1);
}
const dec = spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', '-'], {
  maxBuffer: 1024 * 1024 * 1024,
});
if (dec.status !== 0) {
  console.error('ffmpeg failed:', dec.stderr.toString().slice(0, 500));
  process.exit(1);
}
const buf = dec.stdout;
const samples = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
const a = analyzePCM(samples, SAMPLE_RATE, { videoId: file });

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(a, null, 2));
} else {
  console.log(`file        ${file}`);
  console.log(`duration    ${a.duration.toFixed(1)}s`);
  console.log(`bpm         ${a.bpm}  (grid: ${a.grid.mode}, syncable ${a.grid.syncable}, agreement ${a.grid.agreement}, contrast ${a.grid.contrast}, beat salience ${a.grid.beat_salience}, interval spread ${a.grid.interval_cv})`);
  console.log(`strategies  ${JSON.stringify(a.debug.bpm_strategies)}`);
  console.log(`candidates  ${JSON.stringify(a.debug.tempo_candidates)}`);
  console.log(`key         ${a.key.key} ${a.key.mode} (${a.key.camelot}) confidence ${a.key.confidence}`);
  console.log(`beats       ${a.beats.length} tracked, ${a.beat_grid.length} in grid, first downbeat at ${a.grid.first_beat}s`);
  console.log(`mix points  in ${a.transitions.mix_in}s  out ${a.transitions.mix_out}s  (music ${a.transitions.music_start}–${a.transitions.music_end}s)`);
  console.log(`genre hint  ${a.genre.genre_hint}`);
  console.log(`time        ${a.debug.analysis_ms} ms`);
}
