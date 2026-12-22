'use strict';

/**
 * Server API, end to end, with a stand-in for yt-dlp (test/fixtures/fake-yt-dlp.js)
 * and the real ffmpeg + analyzer.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = 3400 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findFfmpeg() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  if (spawnSync('ffmpeg', ['-version']).status === 0) return 'ffmpeg';
  return require('@ffmpeg-installer/ffmpeg').path;
}

let server;
let dataDir;
let serverLog = '';

async function api(pathname, body) {
  const res = await fetch(`${BASE}${pathname}`, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* not json */ }
  return { status: res.status, json, headers: res.headers };
}

async function runJob(videoIds) {
  const started = await api('/api/analyze', { videoIds });
  assert.equal(started.status, 200);
  const seen = new Set();
  for (let i = 0; i < 240; i++) {
    const { json } = await api(`/api/analyze/${started.json.jobId}`);
    for (const t of json.tracks) seen.add(t.state);
    if (json.status === 'finished') return { job: json, seen };
    await sleep(250);
  }
  throw new Error(`analysis job did not finish\n${serverLog}`);
}

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdj-test-'));
  server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: dataDir,
      YTDLP_PATH: path.join(__dirname, 'fixtures', 'fake-yt-dlp.js'),
      FAKE_FFMPEG: findFfmpeg(),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });
  for (let i = 0; i < 100; i++) {
    try {
      const h = await api('/api/health');
      if (h.json && h.json.ready) return;
    } catch { /* not listening yet */ }
    await sleep(150);
  }
  throw new Error(`server did not become ready\n${serverLog}`);
});

test.after(() => {
  if (server) server.kill('SIGKILL');
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

test('health reports the tools the pipeline needs', async () => {
  const { status, json } = await api('/api/health');
  assert.equal(status, 200);
  assert.equal(json.ytdlp.state, 'ready');
  assert.equal(json.ffmpeg.available, true);
  assert.match(json.ytdlp.js_runtime, /^node v\d+/);
  assert.equal(typeof json.analysis_version, 'number');
});

test('playlist loading and input validation', async () => {
  const ok = await api('/api/playlist', { url: 'https://www.youtube.com/playlist?list=PLgDd2xTZI2FmrilKzSNJlWBpOKmJUfZCk' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.title, 'Test Playlist');
  assert.deepEqual(ok.json.videos.map((v) => v.id), ['okTrack0001', 'okTrack0002', 'webmTrack01', 'botcheck001', 'okTrack0003']);
  assert.ok(ok.json.videos.every((v) => v.thumbnail.includes(v.id)));

  assert.equal((await api('/api/playlist', { url: 'https://example.com/x' })).status, 400);
  assert.equal((await api('/api/playlist', {})).status, 400);
  const empty = await api('/api/playlist', { url: 'https://www.youtube.com/playlist?list=PLempty1234567' });
  assert.equal(empty.status, 400);
  assert.equal(empty.json.code, 'EMPTY');
  const missing = await api('/api/playlist', { url: 'https://www.youtube.com/playlist?list=PLprivate12345' });
  assert.equal(missing.json.code, 'NO_PLAYLIST');
  assert.equal((await api('/api/playlist', '{not json')).status, 400);
});

test('analysis job: progress states, results, and per-track errors', async () => {
  const ids = ['okTrack0001', 'okTrack0002', 'webmTrack01', 'botcheck001', 'private0001', 'toolong0001', '../../etc/passwd'];
  const { job, seen } = await runJob(ids);
  assert.equal(job.total, 6, 'the invalid id is dropped');
  const by = Object.fromEntries(job.tracks.map((t) => [t.id, t]));
  assert.equal(by.okTrack0001.state, 'done');
  assert.equal(by.okTrack0002.state, 'done');
  assert.equal(by.webmTrack01.state, 'done');
  assert.equal(by.botcheck001.error.code, 'BOT_CHECK');
  assert.equal(by.private0001.error.code, 'PRIVATE');
  assert.equal(by.toolong0001.error.code, 'SKIPPED');
  assert.equal(job.done, 3);
  assert.equal(job.failed, 3);
  assert.ok(seen.has('done') && seen.has('error'));

  const { json } = await api('/api/analyses', { ids });
  const got = Object.fromEntries(json.tracks.map((t) => [t.video_id, t]));
  assert.deepEqual(Object.keys(got).sort(), ['okTrack0001', 'okTrack0002', 'webmTrack01']);
  assert.ok(Math.abs(got.okTrack0001.bpm - 122) < 0.1, `bpm ${got.okTrack0001.bpm}`);
  assert.ok(Math.abs(got.okTrack0002.bpm - 125) < 0.1);
  assert.ok(Math.abs(got.webmTrack01.bpm - 124) < 0.1, 'Opus/WebM source goes through the same pipeline');
  assert.equal(got.okTrack0001.key.camelot, '8A');
  assert.ok(got.okTrack0001.beat_grid.length > 40);

  // A second run is served from the cache.
  const again = await runJob(['okTrack0001', 'okTrack0002']);
  assert.ok(again.job.tracks.every((t) => t.state === 'done' && t.cached));
});

test('tracks refused with one player client are fetched with another', async () => {
  const { job } = await runJob(['embedOnly01', 'embedOnly02']);
  assert.deepEqual(job.tracks.map((t) => [t.state, t.error && t.error.code]), [['done', null], ['done', null]]);
});

test('audio is served as browser-playable AAC with range support', async () => {
  const full = await fetch(`${BASE}/api/audio/okTrack0001`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'audio/mp4');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  const bytes = Buffer.from(await full.arrayBuffer());
  assert.equal(bytes.toString('ascii', 4, 8), 'ftyp', 'an MP4 container');
  assert.ok(bytes.indexOf('moov') < bytes.indexOf('mdat'), 'index is at the front (fast start), not fragmented');

  const part = await fetch(`${BASE}/api/audio/okTrack0001`, { headers: { Range: 'bytes=0-99' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 0-99/${bytes.length}`);
  const beyond = await fetch(`${BASE}/api/audio/okTrack0001`, { headers: { Range: `bytes=${bytes.length + 10}-` } });
  assert.equal(beyond.status, 416);

  assert.equal((await fetch(`${BASE}/api/audio/botcheck001`)).status, 404);
  assert.equal((await fetch(`${BASE}/api/audio/..%2F..%2Fpackage`)).status, 400);
  assert.equal((await fetch(`${BASE}/api/analysis/..%2Fpackage`)).status, 400);
});

test('mix plan is built from ids, so large playlists cannot exceed the request limit', async () => {
  const plan = await api('/api/mixplan', { videoIds: ['okTrack0001', 'okTrack0002', 'webmTrack01', 'botcheck001'] });
  assert.equal(plan.status, 200);
  assert.equal(plan.json.order.length, 3, 'only analyzed tracks are planned');
  assert.equal(plan.json.transitions.length, 2);
  for (const t of plan.json.transitions) {
    assert.equal(t.sync, true);
    assert.ok(t.fromStartPoint < t.fromOutPoint);
  }
  assert.equal((await api('/api/mixplan', { videoIds: ['okTrack0001'] })).status, 400);

  // Older clients posted full analysis objects; a few hundred KB of them must still work.
  const { json } = await api('/api/analyses', { ids: ['okTrack0001', 'okTrack0002'] });
  const padded = json.tracks.map((t) => ({ ...t, padding: 'x'.repeat(150000) }));
  const legacy = await api('/api/mixplan', { tracks: padded });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.json.order.length, 2);
});

test('offline demo tracks are analyzed by the real pipeline', async () => {
  const demo = await api('/api/demo', {});
  assert.equal(demo.status, 200);
  assert.equal(demo.json.playlist.length, 5);
  const ids = demo.json.playlist.map((t) => t.id);
  const { job } = await runJob(ids);
  assert.equal(job.done, 5);
  const { json } = await api('/api/analyses', { ids });
  const bpms = json.tracks.map((t) => Math.round(t.bpm * 10) / 10).sort((a, b) => a - b);
  assert.deepEqual(bpms, [120, 124, 126, 128, 132]);
  const wav = await fetch(`${BASE}/api/audio/${ids[0]}`);
  assert.equal(wav.headers.get('content-type'), 'audio/wav');
  const plan = await api('/api/mixplan', { videoIds: ids });
  assert.ok(plan.json.transitions.every((t) => t.sync), 'every demo transition is beat-matched');
});

test('cue points are stored per track, validated, and removable', async () => {
  const save = await api('/api/cues/okTrack0001', { cue: 12.3456, hot: { 1: 3, 8: 40.5, 9: 1, 2: 'x', 3: -4 } });
  assert.deepEqual(save.json, { hot: { 1: 3, 8: 40.5 }, cue: 12.346 });
  assert.deepEqual((await api('/api/cues')).json.cues.okTrack0001, save.json);
  assert.ok(fs.existsSync(path.join(dataDir, 'cues.json')));
  await api('/api/cues/okTrack0001', { hot: {} });
  assert.equal((await api('/api/cues')).json.cues.okTrack0001, undefined);
  assert.equal((await api('/api/cues/..%2Fx', { cue: 1 })).status, 400);
});

test('YouTube probe and unknown routes', async () => {
  const probe = await api('/api/diagnostics/youtube?force=1');
  assert.equal(probe.status, 200);
  assert.equal(probe.json.ok, true);
  assert.equal((await api('/api/nope')).status, 404);
  assert.equal((await api('/api/analyze', { videoIds: [] })).status, 400);
  assert.equal((await api('/api/analyze/doesnotexist')).status, 404);
});

test('the server stays responsive while tracks are being analyzed', async () => {
  const started = await api('/api/analyze', { videoIds: ['okTrack0003'] });
  let slowest = 0;
  let state = 'queued';
  for (let i = 0; i < 200 && state !== 'done' && state !== 'error'; i++) {
    const t0 = Date.now();
    const { json } = await api(`/api/analyze/${started.json.jobId}`);
    slowest = Math.max(slowest, Date.now() - t0);
    state = json.tracks[0].state;
    await sleep(50);
  }
  assert.equal(state, 'done');
  assert.ok(slowest < 1000, `status requests answered quickly during analysis (slowest ${slowest} ms)`);
});
