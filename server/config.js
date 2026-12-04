'use strict';

const path = require('path');

const ROOT = path.join(__dirname, '..');
// Set DATA_DIR to a mounted volume to keep downloads across deploys.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : ROOT;

function int(name, fallback) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

module.exports = {
  ROOT,
  DATA_DIR,
  PUBLIC_DIR: path.join(ROOT, 'public'),
  AUDIO_DIR: path.join(DATA_DIR, 'audio_cache'),
  ANALYSIS_DIR: path.join(DATA_DIR, 'analysis_cache'),
  BIN_DIR: path.join(DATA_DIR, 'bin'),
  PORT: int('PORT', 3000),

  MAX_PLAYLIST_ITEMS: int('MAX_PLAYLIST_ITEMS', 100),
  MAX_TRACK_SECONDS: int('MAX_TRACK_MINUTES', 20) * 60,
  ANALYZE_CONCURRENCY: int('ANALYZE_CONCURRENCY', 2),
  MAX_CACHE_MB: int('MAX_CACHE_MB', 2000),
  YTDLP_UPDATE_HOURS: int('YTDLP_UPDATE_HOURS', 12),

  // Build identification (Railway sets these at runtime).
  COMMIT: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.SOURCE_COMMIT || null,
  BRANCH: process.env.RAILWAY_GIT_BRANCH || null,
};
