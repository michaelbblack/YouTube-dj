'use strict';

/**
 * Track preparation pipeline and job bookkeeping.
 *
 *   queued → downloading → converting → analyzing → done | error
 *
 * Work happens in the background; the HTTP API only starts jobs and reports
 * their state, so no request is ever held open for minutes.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Worker } = require('worker_threads');
const config = require('./config');
const youtube = require('./youtube');
const audio = require('./audio');
const { ANALYSIS_VERSION, SAMPLE_RATE } = require('./analyzer');
const demo = require('./demo-generator');

const DEMO_ID_RE = /^demo_track_\d{1,2}$/;

function isValidId(id) {
  return typeof id === 'string' && (youtube.VIDEO_ID_RE.test(id) || DEMO_ID_RE.test(id));
}
const isDemoId = (id) => DEMO_ID_RE.test(id);

function audioPath(id) {
  return path.join(config.AUDIO_DIR, isDemoId(id) ? `${id}.wav` : `${id}.m4a`);
}
function analysisPath(id) {
  return path.join(config.ANALYSIS_DIR, `${id}.json`);
}

function hasAudio(id) {
  try { return fs.statSync(audioPath(id)).size > 10000; } catch { return false; }
}

/** Read a cached analysis; null when missing, unreadable, or from an older analyzer. */
function readAnalysis(id) {
  try {
    const a = JSON.parse(fs.readFileSync(analysisPath(id), 'utf8'));
    return a && a.analysis_version === ANALYSIS_VERSION && a.video_id === id ? a : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

function analyzeInWorker(samples, sampleRate, videoId) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'analysis-worker.js'), {
      workerData: { buffer: samples.buffer, byteOffset: samples.byteOffset, length: samples.length, sampleRate, videoId },
      transferList: [samples.buffer],
    });
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      worker.terminate();
      reject(new Error('Analysis timed out'));
    }, 5 * 60 * 1000);
    worker.once('message', (msg) => {
      done = true;
      clearTimeout(timer);
      if (msg.ok) resolve(msg.result);
      else reject(new Error(msg.error));
    });
    worker.once('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    worker.once('exit', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error(`Analysis worker exited unexpectedly (code ${code})`));
    });
  });
}

/** Delete the least recently used downloads when the cache grows past its limit. */
function enforceCacheLimit() {
  try {
    const limit = config.MAX_CACHE_MB * 1024 * 1024;
    const files = fs.readdirSync(config.AUDIO_DIR)
      .filter((f) => f.endsWith('.m4a'))
      .map((f) => {
        const st = fs.statSync(path.join(config.AUDIO_DIR, f));
        return { f, size: st.size, used: Math.max(st.atimeMs, st.mtimeMs) };
      });
    let total = files.reduce((s, x) => s + x.size, 0);
    if (total <= limit) return;
    files.sort((a, b) => a.used - b.used);
    for (const x of files) {
      if (total <= limit * 0.8) break;
      try { fs.unlinkSync(path.join(config.AUDIO_DIR, x.f)); total -= x.size; } catch { /* in use */ }
    }
  } catch { /* best effort */ }
}

class AnalysisManager {
  constructor() {
    this.tracks = new Map(); // videoId -> shared track state (while a job references it)
    this.jobs = new Map();
    this.queue = [];
    this.active = 0;
    fs.mkdirSync(config.AUDIO_DIR, { recursive: true });
    fs.mkdirSync(config.ANALYSIS_DIR, { recursive: true });
    this._cleanStaleTemp();
  }

  _cleanStaleTemp() {
    try {
      for (const f of fs.readdirSync(config.AUDIO_DIR)) {
        if (f.startsWith('.work-') || f.includes('.tmp-')) fs.rmSync(path.join(config.AUDIO_DIR, f), { recursive: true, force: true });
      }
    } catch { /* nothing to clean */ }
  }

  /** Start (or join) preparation of the given tracks. */
  start(videoIds) {
    const ids = [...new Set(videoIds.filter(isValidId))];
    const job = { id: crypto.randomBytes(8).toString('hex'), created: Date.now(), ids };
    for (const id of ids) this._ensureTrack(id);
    this.jobs.set(job.id, job);
    this._expireJobs();
    this._pump();
    return this.describe(job.id);
  }

  _ensureTrack(id) {
    let t = this.tracks.get(id);
    if (t && (t.state === 'queued' || t.state === 'downloading' || t.state === 'converting' || t.state === 'analyzing')) return t;
    if (hasAudio(id) && readAnalysis(id)) {
      t = { id, state: 'done', progress: 1, error: null, cached: true, updated: Date.now() };
      this.tracks.set(id, t);
      return t;
    }
    // New, or a retry of something that failed earlier.
    t = { id, state: 'queued', progress: 0, error: null, cached: false, updated: Date.now() };
    this.tracks.set(id, t);
    this.queue.push(id);
    return t;
  }

  _pump() {
    while (this.active < config.ANALYZE_CONCURRENCY && this.queue.length) {
      const id = this.queue.shift();
      const t = this.tracks.get(id);
      if (!t || t.state !== 'queued') continue;
      this.active++;
      this._process(t)
        .catch((err) => {
          t.state = 'error';
          t.error = { code: err.code || 'FAILED', message: err.message || String(err), detail: err.detail || null };
          console.warn(`[analyze] ${t.id} failed: [${t.error.code}] ${t.error.message}${t.error.detail ? ` — ${t.error.detail}` : ''}`);
        })
        .finally(() => {
          t.updated = Date.now();
          this.active--;
          this._pump();
        });
    }
  }

  async _process(t) {
    const id = t.id;
    const set = (state, progress) => { t.state = state; t.progress = progress; t.updated = Date.now(); };
    let samples;
    let sampleRate = SAMPLE_RATE;

    if (isDemoId(id)) {
      set('converting', 0.3);
      demo.ensureDemoAudio(config.AUDIO_DIR, config.ANALYSIS_DIR);
      if (!hasAudio(id)) throw Object.assign(new Error('Unknown demo track'), { code: 'UNKNOWN_TRACK' });
      const wav = demo.decodeWav(fs.readFileSync(audioPath(id)));
      samples = wav.samples;
      sampleRate = wav.sampleRate;
    } else {
      if (!hasAudio(id)) {
        const workDir = path.join(config.AUDIO_DIR, `.work-${id}-${crypto.randomBytes(3).toString('hex')}`);
        try {
          set('downloading', 0.02);
          const dl = await youtube.downloadAudio({
            videoId: id,
            workDir,
            onProgress: (f) => { t.progress = 0.02 + 0.58 * f; t.updated = Date.now(); },
          });
          set('converting', 0.62);
          await audio.toPlaybackFile(dl.file, audioPath(id));
        } finally {
          fs.rmSync(workDir, { recursive: true, force: true });
        }
        enforceCacheLimit();
      }
      const cached = readAnalysis(id);
      if (cached) { set('done', 1); return; }
      set('analyzing', 0.7);
      samples = await audio.decodePCM(audioPath(id));
    }

    set('analyzing', 0.75);
    const started = Date.now();
    const analysis = await analyzeInWorker(samples, sampleRate, id);
    analysis.video_id = id;
    writeJsonAtomic(analysisPath(id), analysis);
    console.log(`[analyze] ${id}: ${analysis.bpm} BPM, ${analysis.key.camelot}, ${analysis.duration.toFixed(0)}s, grid ${analysis.grid.mode} (${Date.now() - started} ms)`);
    set('done', 1);
  }

  describe(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    const tracks = job.ids.map((id) => {
      const t = this.tracks.get(id) || { state: 'error', progress: 0, error: { code: 'LOST', message: 'Track state was lost; analyze again.' } };
      return { id, state: t.state, progress: Math.round(t.progress * 100) / 100, cached: !!t.cached, error: t.error || null };
    });
    const finished = tracks.filter((t) => t.state === 'done' || t.state === 'error').length;
    const done = tracks.filter((t) => t.state === 'done').length;
    const progress = tracks.length ? tracks.reduce((s, t) => s + (t.state === 'error' ? 1 : t.progress), 0) / tracks.length : 1;
    return {
      jobId: job.id,
      status: finished === tracks.length ? 'finished' : 'running',
      progress: Math.round(progress * 100) / 100,
      total: tracks.length,
      done,
      failed: finished - done,
      tracks,
    };
  }

  _expireJobs() {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [id, job] of this.jobs) if (job.created < cutoff) this.jobs.delete(id);
    if (this.jobs.size > 200) {
      const oldest = [...this.jobs.values()].sort((a, b) => a.created - b.created).slice(0, this.jobs.size - 200);
      for (const j of oldest) this.jobs.delete(j.id);
    }
    // Forget settled track states nobody is watching any more.
    const referenced = new Set();
    for (const job of this.jobs.values()) for (const id of job.ids) referenced.add(id);
    for (const [id, t] of this.tracks) {
      if (!referenced.has(id) && (t.state === 'done' || t.state === 'error')) this.tracks.delete(id);
    }
  }

  stats() {
    let files = 0;
    let bytes = 0;
    try {
      for (const f of fs.readdirSync(config.AUDIO_DIR)) {
        if (!/\.(m4a|wav)$/.test(f)) continue;
        files++;
        bytes += fs.statSync(path.join(config.AUDIO_DIR, f)).size;
      }
    } catch { /* empty */ }
    return { cached_tracks: files, cache_mb: Math.round(bytes / 1048576), active: this.active, queued: this.queue.length };
  }
}

module.exports = { AnalysisManager, isValidId, isDemoId, audioPath, analysisPath, readAnalysis, hasAudio };
