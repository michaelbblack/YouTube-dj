'use strict';

/**
 * Everything that talks to YouTube through yt-dlp.
 */

const fs = require('fs');
const path = require('path');
const { run } = require('./proc');
const tools = require('./tools');
const config = require('./config');

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID_RE = /^(PL|UU|LL|FL|OL|RD|UL|VL)[A-Za-z0-9_-]{8,}$/;
const YOUTUBE_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'www.youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com',
]);

class YouTubeError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'YouTubeError';
    this.code = code;
    this.detail = detail || null;
  }
}

/**
 * Turn whatever the user pasted into something safe to hand to yt-dlp.
 * Only YouTube is accepted — this server must not fetch arbitrary URLs.
 * @returns {{kind: 'playlist'|'video', url: string, videoId?: string}}
 */
function parseInput(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new YouTubeError('BAD_URL', 'Paste a YouTube playlist URL.');
  if (VIDEO_ID_RE.test(raw)) return { kind: 'video', videoId: raw, url: `https://www.youtube.com/watch?v=${raw}` };
  if (PLAYLIST_ID_RE.test(raw)) return { kind: 'playlist', url: `https://www.youtube.com/playlist?list=${raw}` };

  let u;
  try {
    u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new YouTubeError('BAD_URL', 'That does not look like a URL. Paste a YouTube playlist link (https://www.youtube.com/playlist?list=...).');
  }
  if (!YOUTUBE_HOSTS.has(u.hostname.toLowerCase())) {
    throw new YouTubeError('BAD_URL', 'Only YouTube links are supported. Paste a YouTube playlist link (https://www.youtube.com/playlist?list=...).');
  }
  const list = u.searchParams.get('list');
  if (list && /^[A-Za-z0-9_-]+$/.test(list)) {
    // Keep the video id for "mix" lists, which are generated from a seed video.
    const v = u.searchParams.get('v');
    const url = list.startsWith('RD') && v && VIDEO_ID_RE.test(v)
      ? `https://www.youtube.com/watch?v=${v}&list=${list}`
      : `https://www.youtube.com/playlist?list=${list}`;
    return { kind: 'playlist', url };
  }
  let videoId = null;
  if (u.hostname.toLowerCase().endsWith('youtu.be')) videoId = u.pathname.split('/')[1];
  else if (u.pathname === '/watch') videoId = u.searchParams.get('v');
  else {
    const m = /^\/(shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/.exec(u.pathname);
    if (m) videoId = m[2];
  }
  if (videoId && VIDEO_ID_RE.test(videoId)) {
    return { kind: 'video', videoId, url: `https://www.youtube.com/watch?v=${videoId}` };
  }
  if (/^\/(@|channel\/|c\/|user\/)/.test(u.pathname)) {
    // Channel pages are playlists as far as yt-dlp is concerned.
    return { kind: 'playlist', url: `https://www.youtube.com${u.pathname}` };
  }
  throw new YouTubeError('BAD_URL', 'Could not find a playlist or video in that link. Use a link that contains "list=" or "watch?v=".');
}

/** Map yt-dlp's stderr to a stable error code and a message a person can act on. */
function classifyError(stderr, fallback) {
  const text = String(stderr || '');
  const errLine = (text.match(/^ERROR:.*$/gm) || []).pop() || '';
  const detail = (errLine || text.trim().split('\n').slice(-3).join(' ')).replace(/^ERROR:\s*/, '').slice(0, 400);
  const has = (re) => re.test(text);

  if (has(/confirm you.{0,3}re not a bot/i) || has(/Sign in to confirm (that )?you/i) && !has(/confirm your age/i)) {
    return new YouTubeError('BOT_CHECK',
      'YouTube refused this server ("Sign in to confirm you\'re not a bot"). YouTube does this to many cloud-hosting IP addresses. ' +
      'The address decides it: on Railway, run the app in a sandbox instead of a service (see the README). YouTube cookies (YTDLP_COOKIES) or a proxy (YTDLP_PROXY) are the alternatives.', detail);
  }
  if (has(/confirm your age|age[- ]restricted|inappropriate for some users/i)) {
    return new YouTubeError('AGE_RESTRICTED', 'This video is age-restricted, so YouTube will not serve it without a signed-in account.', detail);
  }
  if (has(/members[- ]only|Join this channel to get access/i)) {
    return new YouTubeError('MEMBERS_ONLY', 'This video is for channel members only.', detail);
  }
  if (has(/Private video|This video is private|playlist is private/i)) {
    return new YouTubeError('PRIVATE', 'This video or playlist is private.', detail);
  }
  if (has(/not available in your country|not made this video available in your country|blocked it in your country|geo.?restrict/i)) {
    return new YouTubeError('GEO_BLOCKED', 'This video is not available in the server\'s region.', detail);
  }
  if (has(/playlist does not exist|playlist type is unviewable/i)) {
    return new YouTubeError('NO_PLAYLIST', 'That playlist does not exist or cannot be viewed. Check that it is Public or Unlisted.', detail);
  }
  if (has(/Video unavailable|This video is (not|no longer) available|has been removed|account associated with this video has been terminated|This video is unavailable/i)) {
    return new YouTubeError('UNAVAILABLE', 'This video is unavailable (removed, blocked or restricted).', detail);
  }
  if (has(/live event will begin|Premieres in|This live event|is_live/i)) {
    return new YouTubeError('LIVE', 'Live streams and upcoming premieres cannot be mixed.', detail);
  }
  if (has(/HTTP Error 429|Too Many Requests|rate.?limit|try again later/i)) {
    return new YouTubeError('RATE_LIMITED', 'YouTube is rate-limiting this server. Wait a few minutes and try again.', detail);
  }
  if (has(/No supported JavaScript runtime|JS runtime|challenge solving failed|[Ss]ignature (extraction|solving) failed|nsig extraction failed/i)) {
    return new YouTubeError('JS_RUNTIME', 'yt-dlp could not run YouTube\'s player script. The server is updating yt-dlp; try again in a minute.', detail);
  }
  if (has(/Requested format is not available|No video formats found|Only images are available/i)) {
    return new YouTubeError('NO_FORMAT', 'YouTube did not offer a downloadable audio stream for this video.', detail);
  }
  if (has(/HTTP Error 403/i)) {
    return new YouTubeError('FORBIDDEN', 'YouTube refused the download (HTTP 403). This is usually temporary or caused by the server\'s IP address.', detail);
  }
  if (has(/Unsupported URL|is not a valid URL/i)) {
    return new YouTubeError('BAD_URL', 'That link is not a YouTube playlist or video.', detail);
  }
  if (has(/Temporary failure in name resolution|getaddrinfo|timed out|Connection (reset|refused)|Tunnel connection failed|Unable to connect to proxy|Network is unreachable|SSL|CERTIFICATE/i)) {
    return new YouTubeError('NETWORK', 'The server could not reach YouTube (network error).', detail);
  }
  return new YouTubeError('YTDLP_FAILED', fallback || `yt-dlp failed: ${detail || 'unknown error'}`, detail);
}

async function fetchVideoTitle(videoId) {
  // oEmbed is light and does not go through the player API.
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`, { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      const j = await res.json();
      if (j && j.title) return { title: j.title, uploader: j.author_name || null };
    }
  } catch { /* fall through */ }
  return { title: `YouTube video ${videoId}`, uploader: null };
}

function thumbnailFor(id) {
  return `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
}

/**
 * Resolve a playlist (or single video) link to a list of tracks.
 */
async function fetchPlaylist(input) {
  const parsed = parseInput(input);

  if (parsed.kind === 'video') {
    const meta = await fetchVideoTitle(parsed.videoId);
    return {
      title: meta.title,
      videos: [{ id: parsed.videoId, title: meta.title, duration: 0, uploader: meta.uploader, thumbnail: thumbnailFor(parsed.videoId) }],
    };
  }

  const bin = await tools.requireYtDlp();
  const args = [
    ...tools.ytDlpBaseArgs(),
    '--flat-playlist',
    '--dump-single-json',
    '--playlist-end', String(config.MAX_PLAYLIST_ITEMS),
    '--', parsed.url,
  ];
  const r = await run(bin, args, { timeout: 120000 });
  if (r.error) throw new YouTubeError('NO_YTDLP', `Could not start yt-dlp: ${r.error.message}`);
  if (r.timedOut) throw new YouTubeError('NETWORK', 'Timed out while loading the playlist from YouTube.');
  if (r.code !== 0) throw classifyError(r.stderr, null);

  let data;
  try {
    data = JSON.parse(r.stdout);
  } catch {
    throw new YouTubeError('YTDLP_FAILED', 'yt-dlp returned an unreadable playlist.', r.stdout.slice(0, 200));
  }

  const entries = Array.isArray(data.entries) ? data.entries : (data.id && VIDEO_ID_RE.test(data.id) ? [data] : []);
  const seen = new Set();
  const videos = [];
  for (const e of entries) {
    if (!e) continue;
    const id = VIDEO_ID_RE.test(e.id || '') ? e.id : null;
    if (!id || seen.has(id)) continue;
    const title = e.title || '';
    if (/^\[(Private|Deleted) video\]$/i.test(title)) continue;
    if (e.live_status === 'is_live' || e.live_status === 'is_upcoming') continue;
    seen.add(id);
    videos.push({
      id,
      title: title || `YouTube video ${id}`,
      duration: Number.isFinite(e.duration) ? Math.round(e.duration) : 0,
      uploader: e.channel || e.uploader || null,
      thumbnail: thumbnailFor(id),
    });
  }
  if (!videos.length) {
    throw new YouTubeError('EMPTY', 'No playable videos were found in that playlist. Make sure it is Public or Unlisted.');
  }
  return { title: data.title || 'Playlist', videos, truncated: entries.length >= config.MAX_PLAYLIST_ITEMS };
}

const AUDIO_FORMAT = 'bestaudio[ext=m4a]/bestaudio/best[height<=480]/best';

// YouTube's "confirm you're not a bot" check depends on the server's IP address
// and on which player client asks. When the default client is refused, the
// others are tried and whichever gets through is remembered for later tracks.
// web_embedded first: on Railway it got through on addresses where every other
// client was refused or answered with HTTP 403.
const ALT_CLIENTS = ['web_embedded', 'android_vr', 'tv_simply', 'mweb', 'web_music', 'web_safari'];
// Failures that depend on the client or the server's address, not on the video.
const CLIENT_ERRORS = new Set(['BOT_CHECK', 'FORBIDDEN', 'NO_FORMAT', 'JS_RUNTIME', 'YTDLP_FAILED']);
let preferredClients = null; // null = yt-dlp's own default
let blockedStreak = 0;       // tracks in a row refused with every client
let blockedUntil = 0;        // while set, skip the alternatives and fail fast

const userPinnedClients = () => /player_client/.test(process.env.YTDLP_EXTRA_ARGS || '');
const clientArgs = (clients) => (clients ? ['--extractor-args', `youtube:player_client=${clients}`] : []);
const succeeded = (r) => !r.error && !r.timedOut && r.code === 0;

/**
 * Download the audio of one video into `workDir`.
 *
 * @param {object} p
 * @param {string} p.videoId       used for the file name
 * @param {string} [p.url]         defaults to the YouTube watch URL
 * @param {string} p.workDir       an empty scratch directory
 * @param {(fraction: number) => void} [p.onProgress]
 * @returns {Promise<{file: string, ext: string}>}
 */
async function downloadAudio({ videoId, url, workDir, onProgress }) {
  const bin = await tools.requireYtDlp();
  fs.mkdirSync(workDir, { recursive: true });
  const target = url || `https://www.youtube.com/watch?v=${videoId}`;

  const attempt = async (clients) => {
    // Never resume another client's partial file: it may be a different format.
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.mkdirSync(workDir, { recursive: true });
    const args = [
      ...tools.ytDlpBaseArgs(),
      ...clientArgs(clients),
      '--no-playlist',
      '--no-simulate',
      '--progress', '--newline',
      '--no-mtime',
      '--fixup', 'never',
      '-f', AUDIO_FORMAT,
      '--match-filters', `!is_live & duration<=?${config.MAX_TRACK_SECONDS}`,
      '-o', path.join(workDir, `${videoId}.src.%(ext)s`),
      '--print', 'after_move:FILE=%(filepath)s',
      '--', target,
    ];
    let file = null;
    const r = await run(bin, args, {
      timeout: 15 * 60 * 1000,
      idleTimeout: 150 * 1000,
      onStdoutLine: (line) => {
        if (line.startsWith('FILE=')) { file = line.slice(5).trim(); return; }
        const m = /\[download\]\s+([\d.]+)%/.exec(line);
        if (m && onProgress) onProgress(Math.min(1, parseFloat(m[1]) / 100));
      },
    });
    return { r, file };
  };

  const pinned = userPinnedClients();
  const first = pinned ? null : preferredClients;
  let { r, file } = await attempt(first);
  if (!r.error && !r.timedOut && r.code !== 0) {
    // A stale yt-dlp is the most common cause of extraction failures: refresh once and retry.
    const err = classifyError(r.stderr);
    if (['JS_RUNTIME', 'NO_FORMAT', 'YTDLP_FAILED', 'FORBIDDEN'].includes(err.code) && (await tools.refreshYtDlp())) {
      ({ r, file } = await attempt(first));
    }
  }

  // Refused, or served something unusable: try the other player clients.
  const errorCode = (res) => (res.error || res.timedOut || res.code === 0 ? null : classifyError(res.stderr).code);
  const firstCode = errorCode(r);
  if (CLIENT_ERRORS.has(firstCode) && !pinned) {
    const failFast = firstCode === 'BOT_CHECK' && Date.now() < blockedUntil;
    if (!failFast) {
      for (const clients of [...ALT_CLIENTS, null].filter((c) => c !== first)) {
        const next = await attempt(clients);
        if (succeeded(next.r)) {
          ({ r, file } = next);
          if (firstCode === 'BOT_CHECK' && preferredClients !== clients) {
            console.log(`[youtube] player client "${clients || 'default'}" gets past the bot check; using it from now on`);
            preferredClients = clients;
          }
          break;
        }
        const code = errorCode(next.r);
        // An answer about the video itself (private, removed, ...) is final.
        if (code && !CLIENT_ERRORS.has(code)) { ({ r, file } = next); break; }
      }
    }
    if (errorCode(r) === 'BOT_CHECK' && ++blockedStreak >= 3 && Date.now() >= blockedUntil) {
      // Refused with every client for several tracks: fail fast for a while.
      blockedUntil = Date.now() + 15 * 60 * 1000;
      console.warn('[youtube] every player client is refused by the bot check; failing fast for 15 minutes');
    }
  }
  if (succeeded(r)) blockedStreak = 0;

  if (r.error) throw new YouTubeError('NO_YTDLP', `Could not start yt-dlp: ${r.error.message}`);
  if (r.timedOut) throw new YouTubeError('NETWORK', 'The download from YouTube stalled and was cancelled.', r.stderr.slice(-300));
  if (r.code !== 0) throw classifyError(r.stderr);

  if (!file || !fs.existsSync(file)) {
    // yt-dlp exits 0 when the match filter skips a video.
    const found = fs.readdirSync(workDir).filter((f) => f.startsWith(`${videoId}.src.`) && !/\.(part|ytdl)$/.test(f));
    if (!found.length) {
      const minutes = Math.round(config.MAX_TRACK_SECONDS / 60);
      throw new YouTubeError('SKIPPED', `Skipped: live streams and videos longer than ${minutes} minutes are not downloaded.`, (r.stdout + r.stderr).slice(-300));
    }
    file = path.join(workDir, found[0]);
  }
  if (fs.statSync(file).size < 10000) {
    throw new YouTubeError('YTDLP_FAILED', 'The downloaded audio file is empty.', r.stderr.slice(-300));
  }
  return { file, ext: path.extname(file).slice(1).toLowerCase() };
}

/**
 * Check whether this server can extract a video right now, without downloading
 * anything. Powers the "System" tab so production problems are visible.
 */
async function probeVideo(videoId) {
  const started = Date.now();
  let bin;
  try {
    bin = await tools.requireYtDlp();
  } catch (err) {
    return { ok: false, code: err.code || 'NO_YTDLP', message: err.message, ms: Date.now() - started };
  }
  const args = [
    ...tools.ytDlpBaseArgs(),
    '--verbose',
    '--no-playlist',
    '--simulate',
    '-f', AUDIO_FORMAT,
    '--print', 'RESULT=%(id)s|%(format_id)s|%(ext)s|%(acodec)s|%(abr)s|%(duration)s|%(title)s',
    '--', `https://www.youtube.com/watch?v=${videoId}`,
  ];
  const r = await run(bin, args, { timeout: 120000 });
  const interesting = r.stderr.split('\n').filter((l) =>
    /^(ERROR|WARNING)/.test(l) || /^\[debug\] (yt-dlp version|JS runtimes|exe versions|Proxy map|\[youtube\])/.test(l)
  ).map((l) => l.slice(0, 300)).slice(-14);
  const ms = Date.now() - started;

  if (r.error) return { ok: false, code: 'NO_YTDLP', message: `Could not start yt-dlp: ${r.error.message}`, ms, log: interesting };
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT='));
  if (r.code === 0 && line) {
    const [id, formatId, ext, acodec, abr, duration, ...title] = line.slice(7).split('|');
    return {
      ok: true,
      message: `YouTube extraction works from this server (format ${formatId}, ${ext}/${acodec}${abr && abr !== 'NA' ? `, ${abr} kbps` : ''}).`,
      video: { id, title: title.join('|'), duration: Number(duration) || 0, format: formatId, ext, acodec },
      ms,
      log: interesting,
    };
  }
  const err = r.timedOut ? new YouTubeError('NETWORK', 'Timed out talking to YouTube.') : classifyError(r.stderr);

  // Bot check: find out whether any other player client gets through from this server.
  if (err.code === 'BOT_CHECK' && !userPinnedClients()) {
    const tried = ['default: refused (bot check)'];
    for (const clients of ALT_CLIENTS) {
      const alt = await run(bin, [
        ...tools.ytDlpBaseArgs(), ...clientArgs(clients), '--no-playlist', '--simulate', '-f', AUDIO_FORMAT,
        '--print', 'RESULT=%(id)s|%(format_id)s', '--', `https://www.youtube.com/watch?v=${videoId}`,
      ], { timeout: 90000 });
      if (succeeded(alt) && /^RESULT=/m.test(alt.stdout)) {
        preferredClients = clients;
        blockedStreak = 0;
        blockedUntil = 0;
        return {
          ok: true,
          message: `YouTube refuses this server's default request, but the "${clients}" player client gets through. Downloads will use it.`,
          ms: Date.now() - started,
          log: [...interesting, ...tried, `${clients}: OK`],
        };
      }
      tried.push(`${clients}: ${alt.timedOut ? 'timed out' : `refused (${classifyError(alt.stderr).code})`}`);
    }
    return {
      ok: false, code: err.code, detail: err.detail, ms: Date.now() - started,
      message: `${err.message} Every player client was refused.`,
      log: [...interesting, ...tried],
    };
  }
  return { ok: false, code: err.code, message: err.message, detail: err.detail, ms, log: interesting };
}

// A blocked server is still served very popular videos, so one famous video
// proves nothing: ordinary tracks are checked first.
const PROBE_VIDEOS = ['OvW5y3lZ7rc', 'LQkrsm9xVxg', 'dQw4w9WgXcQ'];

async function probe(videoIds = PROBE_VIDEOS) {
  const started = Date.now();
  const results = [];
  for (const id of videoIds) {
    const r = await probeVideo(id);
    results.push({ id, ...r });
    if (r.code === 'NO_YTDLP') break;
  }
  const passed = results.filter((r) => r.ok).length;
  const summary = results.map((r) => `${r.id}: ${r.ok ? 'OK' : `refused (${r.code})`}`);
  const main = results.find((r) => !r.ok) || results[0];
  return {
    ...main,
    ok: passed === results.length,
    message: passed === results.length ? `${main.message} All ${passed} test videos passed.` : `${passed} of ${results.length} test videos passed. ${main.message}`,
    ms: Date.now() - started,
    log: [...summary, ...(main.log || [])],
  };
}

module.exports = {
  YouTubeError,
  VIDEO_ID_RE,
  parseInput,
  classifyError,
  fetchPlaylist,
  downloadAudio,
  probe,
  thumbnailFor,
};
