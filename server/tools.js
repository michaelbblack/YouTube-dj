'use strict';

/**
 * External tools: yt-dlp and ffmpeg.
 *
 * yt-dlp   — a standalone release binary kept in ./bin and refreshed
 *            automatically (YouTube changes often; stale builds stop working).
 *            Downloaded straight from the release URL, no GitHub API call.
 * ffmpeg   — system install if present, otherwise the binary bundled with the
 *            @ffmpeg-installer/ffmpeg npm package. No system packages needed.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('./proc');
const config = require('./config');

// ---------------------------------------------------------------------------
// yt-dlp
// ---------------------------------------------------------------------------

const ytdlp = {
  path: null,
  version: null,
  source: null, // 'env' | 'managed' | 'system'
  state: 'starting', // 'starting' | 'ready' | 'missing'
  error: null,
  lastUpdateCheck: 0,
  updating: null,
};

function ytDlpAssetName() {
  const arch = os.arch();
  switch (process.platform) {
    case 'win32':
      return arch === 'arm64' ? 'yt-dlp_arm64.exe' : arch === 'ia32' ? 'yt-dlp_x86.exe' : 'yt-dlp.exe';
    case 'darwin':
      return 'yt-dlp_macos';
    case 'linux':
      if (arch === 'arm64') return 'yt-dlp_linux_aarch64';
      if (arch === 'arm') return 'yt-dlp_linux_armv7l';
      return 'yt-dlp_linux';
    default:
      return 'yt-dlp'; // Python zipapp; needs python3
  }
}

function managedYtDlpPath() {
  return path.join(config.BIN_DIR, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
}

async function probeVersion(bin) {
  // The standalone build unpacks itself on start, which can take several
  // seconds on a small or cold container — be generous.
  const r = await run(bin, ['--version'], { timeout: 90000 });
  if (r.error || r.code !== 0) return null;
  const v = r.stdout.trim().split(/\s+/)[0];
  return v || null;
}

async function downloadYtDlp() {
  const url = process.env.YTDLP_DOWNLOAD_URL || `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${ytDlpAssetName()}`;
  const dest = managedYtDlpPath();
  const tmp = `${dest}.download-${process.pid}`;
  fs.mkdirSync(config.BIN_DIR, { recursive: true });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180000);
  try {
    const res = await fetch(url, { redirect: 'follow', signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1024 * 1024) throw new Error(`download too small (${buf.length} bytes)`);
    fs.writeFileSync(tmp, buf, { mode: 0o755 });
    const version = await probeVersion(tmp);
    if (!version) throw new Error('downloaded binary does not run on this system');
    fs.renameSync(tmp, dest);
    return { path: dest, version };
  } finally {
    clearTimeout(timer);
    try { fs.unlinkSync(tmp); } catch { /* renamed or never written */ }
  }
}

function setReady(binPath, version, source) {
  ytdlp.path = binPath;
  ytdlp.version = version;
  ytdlp.source = source;
  ytdlp.state = 'ready';
  ytdlp.error = null;
}

/**
 * Find or install yt-dlp. Safe to call repeatedly; concurrent calls share work.
 */
function ensureYtDlp() {
  if (ytdlp.updating) return ytdlp.updating;
  ytdlp.updating = (async () => {
    try {
      // 1. Explicit override
      if (process.env.YTDLP_PATH) {
        const v = await probeVersion(process.env.YTDLP_PATH);
        if (v) return setReady(process.env.YTDLP_PATH, v, 'env');
        console.warn(`[tools] YTDLP_PATH=${process.env.YTDLP_PATH} does not run; ignoring it`);
      }

      // 2. Managed copy in ./bin
      const managed = managedYtDlpPath();
      if (fs.existsSync(managed)) {
        const v = await probeVersion(managed);
        if (v) {
          setReady(managed, v, 'managed');
          const ageHours = (Date.now() - fs.statSync(managed).mtimeMs) / 3600000;
          if (ageHours < config.YTDLP_UPDATE_HOURS) return;
          // Stale: keep serving with it and refresh below.
        }
      }

      // 3. A yt-dlp already on PATH (developer machines)
      if (ytdlp.state !== 'ready' && !process.env.YTDLP_DOWNLOAD_URL) {
        const v = await probeVersion('yt-dlp');
        if (v) return setReady('yt-dlp', v, 'system');
      }

      // 4. Download the current release
      try {
        const dl = await downloadYtDlp();
        setReady(dl.path, dl.version, 'managed');
        console.log(`[tools] yt-dlp ${dl.version} installed at ${dl.path}`);
      } catch (err) {
        if (ytdlp.state === 'ready') {
          console.warn(`[tools] yt-dlp update failed (${err.message}); keeping ${ytdlp.version}`);
        } else {
          ytdlp.state = 'missing';
          ytdlp.error = `Could not download yt-dlp: ${err.message}`;
          console.error(`[tools] ${ytdlp.error}`);
        }
      }
    } finally {
      ytdlp.lastUpdateCheck = Date.now();
      ytdlp.updating = null;
    }
  })();
  return ytdlp.updating;
}

/** Resolve to the yt-dlp path, waiting for startup/installation if needed. */
async function requireYtDlp() {
  if (ytdlp.state !== 'ready') await ensureYtDlp();
  if (ytdlp.state !== 'ready') {
    const err = new Error(ytdlp.error || 'yt-dlp is not available on the server');
    err.code = 'NO_YTDLP';
    throw err;
  }
  return ytdlp.path;
}

/** Force a refresh of the managed binary (used after errors that suggest a stale build). */
async function refreshYtDlp() {
  if (ytdlp.source !== 'managed' && ytdlp.state === 'ready') return false;
  if (Date.now() - ytdlp.lastUpdateCheck < 10 * 60 * 1000) return false;
  const before = ytdlp.version;
  try {
    const dl = await downloadYtDlp();
    setReady(dl.path, dl.version, 'managed');
    ytdlp.lastUpdateCheck = Date.now();
    return dl.version !== before;
  } catch {
    ytdlp.lastUpdateCheck = Date.now();
    return false;
  }
}

// ---- yt-dlp arguments shared by every call ----

let cookiesFile;
function resolveCookiesFile() {
  if (cookiesFile !== undefined) return cookiesFile;
  cookiesFile = null;
  try {
    if (process.env.YTDLP_COOKIES_FILE && fs.existsSync(process.env.YTDLP_COOKIES_FILE)) {
      cookiesFile = process.env.YTDLP_COOKIES_FILE;
    } else {
      let text = null;
      if (process.env.YTDLP_COOKIES_B64) text = Buffer.from(process.env.YTDLP_COOKIES_B64, 'base64').toString('utf8');
      else if (process.env.YTDLP_COOKIES) text = process.env.YTDLP_COOKIES.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
      if (text && text.trim()) {
        if (!/^# (Netscape )?HTTP Cookie File/m.test(text)) text = `# Netscape HTTP Cookie File\n${text}`;
        fs.mkdirSync(config.BIN_DIR, { recursive: true });
        const file = path.join(config.BIN_DIR, 'cookies.txt');
        fs.writeFileSync(file, text.endsWith('\n') ? text : `${text}\n`, { mode: 0o600 });
        cookiesFile = file;
      }
    }
  } catch (err) {
    console.warn(`[tools] could not prepare cookies file: ${err.message}`);
  }
  return cookiesFile;
}

function splitArgs(str) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(str))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] !== undefined ? m[2] : m[3]);
  return out;
}

function ytDlpBaseArgs() {
  const args = [
    '--ignore-config',
    '--color', 'never',
    // YouTube extraction needs a JavaScript runtime. yt-dlp only enables Deno
    // by default; this server always has Node, so enable that explicitly.
    '--js-runtimes', `node:${process.execPath}`,
    '--socket-timeout', '20',
    '--retries', '3',
    '--extractor-retries', '2',
  ];
  // YouTube distrusts cloud IPv6 addresses even more than IPv4 ones, and a
  // download fails if its two halves use different addresses.
  if (!/--force-ipv|(^|\s)-[46](\s|$)|--source-address/.test(process.env.YTDLP_EXTRA_ARGS || '')) args.push('--force-ipv4');
  const cookies = resolveCookiesFile();
  if (cookies) args.push('--cookies', cookies);
  if (process.env.YTDLP_PROXY) args.push('--proxy', process.env.YTDLP_PROXY);
  if (process.env.YTDLP_EXTRA_ARGS) args.push(...splitArgs(process.env.YTDLP_EXTRA_ARGS));
  return args;
}

// ---------------------------------------------------------------------------
// ffmpeg
// ---------------------------------------------------------------------------

const ffmpeg = { path: null, version: null, source: null, checked: false, error: null };

async function probeFfmpeg(bin) {
  const r = await run(bin, ['-version'], { timeout: 30000 });
  if (r.error || r.code !== 0) return null;
  const m = /ffmpeg version (\S+)/.exec(r.stdout);
  return m ? m[1] : 'unknown';
}

let ffmpegPromise = null;
function ensureFfmpeg() {
  if (ffmpeg.checked) return Promise.resolve(ffmpeg);
  if (ffmpegPromise) return ffmpegPromise;
  ffmpegPromise = (async () => {
    const candidates = [];
    if (process.env.FFMPEG_PATH) candidates.push([process.env.FFMPEG_PATH, 'env']);
    candidates.push(['ffmpeg', 'system']);
    try {
      const bundled = require('@ffmpeg-installer/ffmpeg').path;
      if (bundled) candidates.push([bundled, 'npm']);
    } catch (err) {
      ffmpeg.error = `bundled ffmpeg unavailable: ${err.message.split('\n')[0]}`;
    }
    for (const [bin, source] of candidates) {
      // The npm tarball occasionally loses the executable bit.
      if (source === 'npm') { try { fs.chmodSync(bin, 0o755); } catch { /* read-only fs */ } }
      const v = await probeFfmpeg(bin);
      if (v) {
        ffmpeg.path = bin;
        ffmpeg.version = v;
        ffmpeg.source = source;
        ffmpeg.error = null;
        break;
      }
    }
    if (!ffmpeg.path && !ffmpeg.error) ffmpeg.error = 'ffmpeg was not found';
    ffmpeg.checked = true;
    ffmpegPromise = null;
    return ffmpeg;
  })();
  return ffmpegPromise;
}

async function requireFfmpeg() {
  const f = await ensureFfmpeg();
  if (!f.path) {
    const err = new Error(`ffmpeg is not available on the server (${f.error}). Run "npm install" or install ffmpeg.`);
    err.code = 'NO_FFMPEG';
    throw err;
  }
  return f.path;
}

function status() {
  return {
    ytdlp: {
      state: ytdlp.state,
      version: ytdlp.version,
      source: ytdlp.source,
      error: ytdlp.error,
      js_runtime: `node ${process.version}`,
      cookies: !!resolveCookiesFile(),
      proxy: !!process.env.YTDLP_PROXY,
    },
    ffmpeg: {
      available: !!ffmpeg.path,
      version: ffmpeg.version,
      source: ffmpeg.source,
      error: ffmpeg.path ? null : ffmpeg.error,
    },
  };
}

/** Kick off tool discovery and keep yt-dlp fresh while the server runs. */
function init() {
  ensureFfmpeg().then((f) => {
    if (f.path) console.log(`[tools] ffmpeg ${f.version} (${f.source})`);
    else console.error(`[tools] ${f.error}`);
  });
  ensureYtDlp().then(() => {
    if (ytdlp.state === 'ready') console.log(`[tools] yt-dlp ${ytdlp.version} (${ytdlp.source})`);
  });
  const every = config.YTDLP_UPDATE_HOURS * 3600000;
  setInterval(() => { ensureYtDlp().catch(() => {}); }, every).unref();
}

module.exports = {
  init,
  status,
  ensureYtDlp,
  requireYtDlp,
  refreshYtDlp,
  ytDlpBaseArgs,
  ensureFfmpeg,
  requireFfmpeg,
  _splitArgs: splitArgs,
};
