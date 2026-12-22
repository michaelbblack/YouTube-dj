'use strict';

/** Cue points, remembered per track in one small JSON file on the data volume. */

const fs = require('fs');
const path = require('path');
const config = require('./config');

const FILE = path.join(config.DATA_DIR, 'cues.json');
const HOT_CUES = 8;
let cues = null;

function load() {
  if (cues) return cues;
  cues = Object.create(null);
  try {
    Object.assign(cues, JSON.parse(fs.readFileSync(FILE, 'utf8')));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // Keep an unreadable file aside rather than overwriting it.
      console.error(`[cues] could not read ${FILE}: ${err.message}`);
      try { fs.renameSync(FILE, `${FILE}.unreadable-${Date.now()}`); } catch { /* nothing to keep */ }
    }
  }
  return cues;
}

const time = (v) => (typeof v === 'number' && v >= 0 && v < 86400 ? Math.round(v * 1000) / 1000 : null);

/** Store one track's cues ({cue, hot: {1..8}}); empty cues remove the entry. */
function save(id, data) {
  const entry = { hot: {} };
  const cue = time(data && data.cue);
  if (cue !== null) entry.cue = cue;
  for (let n = 1; n <= HOT_CUES; n++) {
    const t = time(data && data.hot && data.hot[n]);
    if (t !== null) entry.hot[n] = t;
  }
  const all = load();
  if (entry.cue === undefined && !Object.keys(entry.hot).length) delete all[id];
  else all[id] = entry;
  const tmp = `${FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(all));
  fs.renameSync(tmp, FILE);
  return entry;
}

module.exports = { load, save };
