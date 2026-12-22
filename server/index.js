'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');

const config = require('./config');
const tools = require('./tools');
const youtube = require('./youtube');
const demo = require('./demo-generator');
const cues = require('./cues');
const { generateMixPlan } = require('./mixplan');
const { ANALYSIS_VERSION } = require('./analyzer');
const {
  AnalysisManager, isValidId, isDemoId, audioPath, readAnalysis, hasAudio,
} = require('./jobs');

for (const dir of [config.AUDIO_DIR, config.ANALYSIS_DIR, config.BIN_DIR]) fs.mkdirSync(dir, { recursive: true });

const app = express();
const manager = new AnalysisManager();
const startedAt = Date.now();

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(express.static(config.PUBLIC_DIR, {
  setHeaders(res, filePath) {
    // Always revalidate app code so a new deploy is picked up without a hard refresh.
    if (/\.(html|js|css)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  },
}));

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function sendError(res, status, code, message, detail) {
  res.status(status).json({ error: message, code, detail: detail || undefined });
}

// ---- Health & diagnostics ----

app.get('/api/health', (req, res) => {
  const t = tools.status();
  res.json({
    ok: true,
    ready: t.ytdlp.state === 'ready' && t.ffmpeg.available,
    commit: config.COMMIT,
    branch: config.BRANCH,
    analysis_version: ANALYSIS_VERSION,
    uptime_s: Math.round((Date.now() - startedAt) / 1000),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    limits: {
      max_playlist_items: config.MAX_PLAYLIST_ITEMS,
      max_track_minutes: Math.round(config.MAX_TRACK_SECONDS / 60),
      concurrency: config.ANALYZE_CONCURRENCY,
    },
    ...t,
    cache: manager.stats(),
  });
});

let probeCache = null;
let probeRunning = null;
app.get('/api/diagnostics/youtube', asyncRoute(async (req, res) => {
  const fresh = probeCache && Date.now() - probeCache.at < 60000 && !('force' in req.query);
  if (!fresh) {
    if (!probeRunning) {
      probeRunning = youtube.probe().then((result) => {
        probeCache = { at: Date.now(), result };
        probeRunning = null;
        return result;
      }, (err) => {
        probeRunning = null;
        throw err;
      });
    }
    await probeRunning;
  }
  res.json({ ...probeCache.result, checked_at: new Date(probeCache.at).toISOString(), tools: tools.status() });
}));

// ---- Playlist ----

app.post('/api/playlist', asyncRoute(async (req, res) => {
  const url = req.body && req.body.url;
  if (!url || typeof url !== 'string') return sendError(res, 400, 'BAD_URL', 'Paste a YouTube playlist URL.');
  try {
    const playlist = await youtube.fetchPlaylist(url);
    res.json(playlist);
  } catch (err) {
    console.warn(`[playlist] ${err.code || 'ERROR'}: ${err.message}${err.detail ? ` — ${err.detail}` : ''}`);
    const status = err.code === 'BAD_URL' || err.code === 'EMPTY' ? 400 : err.code === 'NO_YTDLP' ? 503 : 502;
    sendError(res, status, err.code || 'FAILED', err.message, err.detail);
  }
}));

// Synthetic demo tracks: real audio files, analyzed by the real pipeline.
app.post('/api/demo', asyncRoute(async (req, res) => {
  const playlist = demo.ensureDemoAudio(config.AUDIO_DIR, config.ANALYSIS_DIR);
  res.json({ title: 'Offline demo', playlist });
}));

// ---- Analysis jobs ----

app.post('/api/analyze', (req, res) => {
  const ids = req.body && req.body.videoIds;
  if (!Array.isArray(ids) || !ids.length) return sendError(res, 400, 'BAD_REQUEST', 'videoIds required');
  const valid = ids.filter(isValidId);
  if (!valid.length) return sendError(res, 400, 'BAD_REQUEST', 'No valid video IDs were given.');
  if (valid.length > config.MAX_PLAYLIST_ITEMS) {
    return sendError(res, 400, 'TOO_MANY', `At most ${config.MAX_PLAYLIST_ITEMS} tracks can be analyzed at once.`);
  }
  res.json(manager.start(valid));
});

app.get('/api/analyze/:jobId', (req, res) => {
  const job = manager.describe(String(req.params.jobId));
  if (!job) return sendError(res, 404, 'NO_JOB', 'That analysis job no longer exists (the server restarted). Click Analyze again.');
  res.json(job);
});

app.post('/api/analyses', (req, res) => {
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.filter(isValidId).slice(0, 50) : [];
  const tracks = [];
  for (const id of ids) {
    const a = readAnalysis(id);
    if (a && hasAudio(id)) tracks.push(a);
  }
  res.json({ tracks });
});

app.get('/api/analysis/:videoId', (req, res) => {
  const id = String(req.params.videoId);
  if (!isValidId(id)) return sendError(res, 400, 'BAD_ID', 'Invalid video id');
  const a = readAnalysis(id);
  if (!a) return sendError(res, 404, 'NOT_ANALYZED', 'Not analyzed yet');
  res.json(a);
});

// ---- Cue points ----

app.get('/api/cues', (req, res) => res.json({ cues: cues.load() }));

app.post('/api/cues/:videoId', (req, res) => {
  const id = String(req.params.videoId);
  if (!isValidId(id)) return sendError(res, 400, 'BAD_ID', 'Invalid video id');
  res.json(cues.save(id, req.body));
});

// ---- Audio for the decks ----

app.get('/api/audio/:videoId', (req, res) => {
  const id = String(req.params.videoId);
  if (!isValidId(id)) return sendError(res, 400, 'BAD_ID', 'Invalid video id');
  if (!hasAudio(id)) return sendError(res, 404, 'NO_AUDIO', 'Audio not found. Analyze the track first.');
  const file = audioPath(id);
  res.sendFile(file, {
    headers: { 'Content-Type': isDemoId(id) ? 'audio/wav' : 'audio/mp4' },
    maxAge: '1h',
    acceptRanges: true,
  }, (err) => {
    if (err && !res.headersSent) sendError(res, err.status || 500, 'AUDIO_ERROR', 'Could not read the audio file.');
  });
});

// ---- Mix plan ----

app.post('/api/mixplan', (req, res) => {
  const body = req.body || {};
  let ids = Array.isArray(body.videoIds) ? body.videoIds : null;
  // Older clients posted whole analysis objects; only their ids are needed.
  if (!ids && Array.isArray(body.tracks)) ids = body.tracks.map((t) => t && t.video_id);
  ids = (ids || []).filter(isValidId);
  const tracks = [];
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const a = readAnalysis(id);
    if (a && hasAudio(id)) tracks.push(a);
  }
  if (tracks.length < 2) return sendError(res, 400, 'NOT_ENOUGH', 'Need at least 2 analyzed tracks to plan a mix.');
  res.json(generateMixPlan(tracks, { keepOrder: !!body.keepOrder }));
});

// ---- Errors ----

app.use('/api', (req, res) => sendError(res, 404, 'NOT_FOUND', 'Unknown API endpoint'));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return sendError(res, 413, 'TOO_LARGE', 'Request too large');
  if (err && err.type === 'entity.parse.failed') return sendError(res, 400, 'BAD_JSON', 'Malformed JSON');
  console.error('[server] unhandled error:', err);
  if (res.headersSent) return;
  sendError(res, 500, 'SERVER_ERROR', 'Internal server error');
});

process.on('unhandledRejection', (reason) => {
  console.error('[server] unhandled rejection:', reason);
});

// ---- Startup ----

function start() {
  tools.init(); // discovers ffmpeg and installs/updates yt-dlp in the background
  const server = app.listen(config.PORT, () => {
    console.log(`YouTube DJ listening on http://localhost:${config.PORT}` + (config.COMMIT ? ` (commit ${config.COMMIT.slice(0, 7)})` : ''));
  });
  // Hosts stop containers with SIGTERM; exit cleanly so it is not reported as a crash.
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, () => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000).unref();
    });
  }
  return server;
}

if (require.main === module) start();

module.exports = { app, start, manager };
