'use strict';

/**
 * ffmpeg helpers: make a browser-friendly playback file and decode PCM for analysis.
 */

const fs = require('fs');
const path = require('path');
const { run } = require('./proc');
const tools = require('./tools');
const config = require('./config');
const { SAMPLE_RATE } = require('./analyzer');

class AudioError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'AudioError';
    this.code = code;
    this.detail = detail || null;
  }
}

/**
 * Produce `<dest>` (AAC in an MP4 container, playable in every browser).
 * AAC sources are remuxed without re-encoding; anything else is encoded once.
 */
async function toPlaybackFile(src, dest) {
  const ffmpeg = await tools.requireFfmpeg();
  const tmp = `${dest}.tmp-${process.pid}.m4a`;
  const ext = path.extname(src).slice(1).toLowerCase();
  const common = ['-v', 'error', '-nostdin', '-y', '-i', src, '-vn', '-map', '0:a:0', '-t', String(config.MAX_TRACK_SECONDS)];
  const tail = ['-movflags', '+faststart', '-f', 'mp4', tmp];

  const attempts = [];
  if (ext === 'm4a' || ext === 'mp4' || ext === 'aac') attempts.push([...common, '-c:a', 'copy', ...tail]);
  attempts.push([...common, '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2', ...tail]);

  let lastErr = '';
  try {
    for (const args of attempts) {
      const r = await run(ffmpeg, args, { timeout: 10 * 60 * 1000 });
      if (!r.error && r.code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 10000) {
        fs.renameSync(tmp, dest);
        return dest;
      }
      lastErr = r.error ? r.error.message : (r.stderr || `exit ${r.code}`).trim().slice(-300);
      try { fs.unlinkSync(tmp); } catch { /* not created */ }
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* renamed or never written */ }
  }
  throw new AudioError('CONVERT_FAILED', 'ffmpeg could not convert the downloaded audio.', lastErr);
}

/**
 * Decode any audio file to mono float PCM at the analyzer's sample rate.
 * @returns {Promise<Float32Array>}
 */
async function decodePCM(file) {
  const ffmpeg = await tools.requireFfmpeg();
  const chunks = [];
  let bytes = 0;
  const r = await run(ffmpeg, [
    '-v', 'error', '-nostdin', '-i', file, '-vn', '-map', '0:a:0',
    '-t', String(config.MAX_TRACK_SECONDS),
    '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', '-',
  ], {
    timeout: 5 * 60 * 1000,
    collectStdout: false,
    onStdoutData: (chunk) => { chunks.push(chunk); bytes += chunk.length; },
  });
  if (r.error || r.code !== 0 || bytes < 4) {
    throw new AudioError('DECODE_FAILED', 'ffmpeg could not decode the audio for analysis.',
      r.error ? r.error.message : (r.stderr || `exit ${r.code}`).trim().slice(-300));
  }
  // Copy into one aligned buffer (Float32Array needs 4-byte alignment).
  const n = Math.floor(bytes / 4);
  const out = new Float32Array(n);
  const view = Buffer.from(out.buffer);
  let off = 0;
  for (const c of chunks) {
    const len = Math.min(c.length, n * 4 - off);
    if (len <= 0) break;
    c.copy(view, off, 0, len);
    off += len;
  }
  return out;
}

module.exports = { AudioError, toPlaybackFile, decodePCM };
