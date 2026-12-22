#!/usr/bin/env node
'use strict';

/**
 * Stand-in for yt-dlp used by the tests (point YTDLP_PATH at this file).
 * It understands just enough of the real command line to exercise the server:
 * playlist listing, audio download with progress output, and YouTube's most
 * common failure messages. Behaviour is chosen by the video id:
 *
 *   okTrack00NN  → DASH-style .m4a (AAC)        (NN picks tempo/key)
 *   webmTrack0N  → .webm (Opus)
 *   botcheck001  → "Sign in to confirm you're not a bot"
 *   private0001  → "Private video"
 *   toolong0001  → skipped by --match-filters (exit 0, no file)
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { synthesizeTrack, encodeWav } = require('../../server/demo-generator');

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  console.log('2099.01.01');
  process.exit(0);
}

const has = (flag) => argv.includes(flag);
const valueOf = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : null;
};
const url = argv[argv.length - 1];
const idMatch = /[?&]v=([A-Za-z0-9_-]{11})/.exec(url) || /youtu\.be\/([A-Za-z0-9_-]{11})/.exec(url);
const id = idMatch ? idMatch[1] : null;

// The real server always enables a JS runtime; fail loudly if that regresses.
if (!has('--js-runtimes')) {
  console.error('ERROR: fake-yt-dlp: --js-runtimes was not passed');
  process.exit(2);
}

const TRACKS = {
  okTrack0001: { bpm: 122, root: 9, mode: 'minor', bars: 16, leadIn: 0.4, seed: 101 },
  okTrack0002: { bpm: 125, root: 4, mode: 'minor', bars: 16, leadIn: 0.25, seed: 102 },
  okTrack0003: { bpm: 127, root: 11, mode: 'minor', bars: 16, leadIn: 0.5, seed: 103 },
  embedOnly01: { bpm: 126, root: 0, mode: 'minor', bars: 16, leadIn: 0.3, seed: 105 },
  embedOnly02: { bpm: 128, root: 5, mode: 'minor', bars: 16, leadIn: 0.3, seed: 106 },
  webmTrack01: { bpm: 124, root: 2, mode: 'major', bars: 16, leadIn: 0.3, seed: 104 },
};

if (has('--flat-playlist')) {
  if (/list=PLempty/.test(url)) {
    console.log(JSON.stringify({ _type: 'playlist', title: 'Empty', entries: [] }));
    process.exit(0);
  }
  if (/list=PLprivate/.test(url)) {
    console.error('ERROR: [youtube:tab] PLprivate: The playlist does not exist.');
    process.exit(1);
  }
  const entries = [
    { id: 'okTrack0001', title: 'First "Quoted" <Track> & Co', duration: 31 },
    { id: 'okTrack0002', title: 'Second Track', duration: 31 },
    { id: 'webmTrack01', title: 'Opus Track', duration: 31 },
    { id: 'botcheck001', title: 'Blocked Track', duration: 200 },
    { id: 'private0001', title: '[Private video]', duration: null },
    { id: 'okTrack0003', title: 'Third Track', duration: 31 },
  ];
  console.log(JSON.stringify({ _type: 'playlist', id: 'PLtest', title: 'Test Playlist', entries }));
  process.exit(0);
}

if (!id) {
  console.error(`ERROR: Unsupported URL: ${url}`);
  process.exit(1);
}
if (id.startsWith('botcheck')) {
  console.error(`ERROR: [youtube] ${id}: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies for the authentication. See  https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp  for how to manually pass cookies.`);
  process.exit(1);
}
if (id.startsWith('private')) {
  console.error(`ERROR: [youtube] ${id}: Private video. Sign in if you've been granted access to this video`);
  process.exit(1);
}
if (id.startsWith('toolong')) {
  console.log(`[download] ${id} does not pass filter (!is_live & duration<=?1200), skipping ..`);
  process.exit(0);
}
if (has('--simulate')) {
  // The server's "can I reach YouTube?" probe: metadata only, any public id.
  console.error('[debug] yt-dlp version stable@2099.01.01 (fake)');
  console.log(`RESULT=${id}|140|m4a|mp4a.40.2|129.5|31|Fake title`);
  process.exit(0);
}

// Only the embedded client can fetch these, as seen on blocked cloud addresses.
if (id.startsWith('embedOnly')) {
  const client = (/player_client=(\w+)/.exec(argv.join(' ')) || [])[1] || 'default';
  if (client !== 'web_embedded') {
    console.error(id === 'embedOnly01'
      ? 'ERROR: unable to download video data: HTTP Error 403: Forbidden'
      : `ERROR: [youtube] ${id}: Sign in to confirm you\u2019re not a bot.`);
    process.exit(1);
  }
}
const spec = TRACKS[id];
if (!spec) {
  console.error(`ERROR: [youtube] ${id}: Video unavailable. This video is not available`);
  process.exit(1);
}

const template = valueOf('-o');
if (!template) {
  console.error('ERROR: fake-yt-dlp: no -o template');
  process.exit(2);
}
const webm = id.startsWith('webm');
const ext = webm ? 'webm' : 'm4a';
const outFile = template.replace('%(ext)s', ext);
fs.mkdirSync(path.dirname(outFile), { recursive: true });

const { samples, sampleRate } = synthesizeTrack(spec);
const wav = `${outFile}.wav`;
fs.writeFileSync(wav, encodeWav(samples, sampleRate));
const ffmpeg = process.env.FAKE_FFMPEG || 'ffmpeg';
const codecArgs = webm
  ? ['-c:a', 'libopus', '-b:a', '96k', '-f', 'webm']
  // Fragmented MP4, like the DASH audio YouTube serves.
  : ['-c:a', 'aac', '-b:a', '128k', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4'];
const enc = spawnSync(ffmpeg, ['-v', 'error', '-y', '-i', wav, ...codecArgs, outFile]);
fs.unlinkSync(wav);
if (enc.status !== 0) {
  console.error(`ERROR: fake-yt-dlp: ffmpeg failed: ${enc.stderr}`);
  process.exit(1);
}
for (const pct of [0, 25.3, 61.0, 100]) {
  console.log(`[download] ${String(pct.toFixed(1)).padStart(5)}% of    1.20MiB at    2.00MiB/s ETA 00:00`);
}
const print = valueOf('--print');
if (print && print.startsWith('after_move:')) console.log(print.slice('after_move:'.length).replace('%(filepath)s', outFile));
process.exit(0);
