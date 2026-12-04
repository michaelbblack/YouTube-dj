'use strict';

/**
 * Shared helpers for the browser end-to-end tests.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
      });
    }).on('error', reject);
  });
}

/** Start the app server on `port` with its own data directory. */
async function startServer({ port, env = {}, name = 'server' }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `ytdj-${name}-`));
  const log = [];
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => log.push(d.toString()));
  child.stderr.on('data', (d) => log.push(d.toString()));
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const h = await getJson(`${base}/api/health`);
      if (h.ok && (h.ytdlp.state !== 'starting')) break;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  return {
    base,
    dataDir,
    log,
    stop() {
      child.kill('SIGKILL');
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

class Report {
  constructor() {
    this.failures = [];
    this.count = 0;
    this.section = '';
  }
  start(section) {
    this.section = section;
    console.log(`\n== ${section} ==`);
  }
  ok(cond, label, detail) {
    this.count++;
    if (cond) {
      console.log(`  ok    ${label}${detail !== undefined ? `  (${detail})` : ''}`);
    } else {
      console.log(`  FAIL  ${label}${detail !== undefined ? `  (${detail})` : ''}`);
      this.failures.push(`${this.section}: ${label}${detail !== undefined ? ` (${detail})` : ''}`);
    }
    return !!cond;
  }
  info(text) {
    console.log(`        ${text}`);
  }
  finish() {
    console.log(`\n${this.count - this.failures.length}/${this.count} checks passed`);
    if (this.failures.length) {
      console.log('\nFailures:');
      for (const f of this.failures) console.log(`  - ${f}`);
    }
    return this.failures.length === 0;
  }
}

/** Collect page errors, ignoring the YouTube script that may be unreachable in CI sandboxes. */
function watchErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    if (/ERR_TUNNEL_CONNECTION_FAILED|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_CONNECTION|Failed to load resource/.test(text)) return;
    errors.push(`console: ${text.slice(0, 300)}`);
  });
  return errors;
}

async function waitForStatus(page, regex, timeout = 90000) {
  await page.waitForFunction((src) => new RegExp(src, 'i').test(document.getElementById('status-text').textContent), regex.source, { timeout });
  return page.textContent('#status-text');
}

/** Fraction of pixels in a canvas that are not the dark background. */
function canvasInk(page, id) {
  return page.evaluate((canvasId) => {
    const c = document.getElementById(canvasId);
    if (!c || !c.width || !c.height) return 0;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 60 || d[i + 1] > 60 || d[i + 2] > 80) n++;
    return n / (d.length / 4);
  }, id);
}

/**
 * Install pre-fader taps on both decks that record a low-band energy envelope
 * with audio-clock timestamps. Used to measure, from the sound itself, how far
 * apart the two decks' kick drums are during a blend.
 */
async function installAudioTaps(page) {
  await page.evaluate(() => {
    const ctx = engine.audioContext;
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    window.__taps = { a: [], b: [], sampleRate: ctx.sampleRate };
    for (const deck of ['a', 'b']) {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 160;
      const proc = ctx.createScriptProcessor(1024, 1, 1);
      const store = window.__taps[deck];
      proc.onaudioprocess = (e) => {
        const x = e.inputBuffer.getChannelData(0);
        const t0 = e.playbackTime;
        const sub = 128;
        for (let i = 0; i < x.length; i += sub) {
          let s = 0;
          for (let j = i; j < i + sub; j++) s += x[j] * x[j];
          store.push(t0 + i / ctx.sampleRate, Math.sqrt(s / sub));
        }
        if (store.length > 400000) store.splice(0, 200000);
      };
      engine.audioDecks[deck].eqHigh.connect(lp);
      lp.connect(proc);
      proc.connect(sink);
    }
  });
}

/**
 * Kick onset times (audio clock) for one deck between t0 and t1.
 * @returns {Promise<number[]>}
 */
function tapOnsets(page, deck, t0, t1) {
  return page.evaluate(({ deck: d, t0: a, t1: b }) => {
    const raw = window.__taps[d];
    const times = [];
    const env = [];
    for (let i = 0; i < raw.length; i += 2) {
      if (raw[i] >= a && raw[i] <= b) { times.push(raw[i]); env.push(raw[i + 1]); }
    }
    if (env.length < 10) return [];
    const max = Math.max(...env);
    const thr = max * 0.35;
    const onsets = [];
    let last = -1;
    for (let i = 1; i < env.length; i++) {
      // Rising edge through the threshold, at most one per 200 ms.
      if (env[i - 1] < thr && env[i] >= thr && times[i] - last > 0.2) {
        const f = (thr - env[i - 1]) / (env[i] - env[i - 1] || 1);
        onsets.push(times[i - 1] + f * (times[i] - times[i - 1]));
        last = times[i];
      }
    }
    return onsets;
  }, { deck, t0, t1 });
}

/** For each onset in `b`, signed distance (ms) to the nearest onset in `a`. */
function onsetOffsets(a, b) {
  const out = [];
  for (const t of b) {
    let best = Infinity;
    for (const u of a) if (Math.abs(t - u) < Math.abs(best)) best = t - u;
    if (Number.isFinite(best)) out.push(best * 1000);
  }
  return out;
}

function median(values) {
  if (!values.length) return NaN;
  const s = [...values].sort((x, y) => x - y);
  return s.length % 2 ? s[s.length >> 1] : 0.5 * (s[s.length / 2 - 1] + s[s.length / 2]);
}

module.exports = {
  ROOT, sleep, getJson, startServer, Report, watchErrors, waitForStatus, canvasInk,
  installAudioTaps, tapOnsets, onsetOffsets, median,
};
