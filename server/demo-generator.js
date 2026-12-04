'use strict';

/**
 * Synthetic demo tracks.
 *
 * Each track is a small house-style arrangement (kick, clap, hats, bass, pad,
 * arp) rendered at an exact tempo and key, so it doubles as ground truth for
 * the analyzer tests. The Offline Demo writes these as WAV files and then runs
 * the *real* analyzer on them — nothing about the analysis is faked.
 */

const fs = require('fs');
const path = require('path');

const DEMO_TRACKS = [
  { id: 'demo_track_1', title: 'Neon Pulse', bpm: 128, root: 0, mode: 'minor', bars: 24, leadIn: 0.3, seed: 11 },   // C minor  (5A)
  { id: 'demo_track_2', title: 'Midnight Groove', bpm: 124, root: 7, mode: 'minor', bars: 24, leadIn: 0.45, seed: 23 }, // G minor (6A)
  { id: 'demo_track_3', title: 'Solar Flare', bpm: 132, root: 2, mode: 'major', bars: 24, leadIn: 0.2, seed: 37 },   // D major (10B)
  { id: 'demo_track_4', title: 'Deep Current', bpm: 120, root: 9, mode: 'minor', bars: 24, leadIn: 0.55, seed: 41 },  // A minor (8A)
  { id: 'demo_track_5', title: 'Crystal Rain', bpm: 126, root: 4, mode: 'minor', bars: 24, leadIn: 0.35, seed: 53 },  // E minor (9A)
];

const KEY_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const midiToHz = (m) => 440 * Math.pow(2, (m - 69) / 12);

/**
 * Render one track.
 * @returns {{samples: Float32Array, sampleRate: number, truth: object}}
 */
function synthesizeTrack(spec) {
  const sr = spec.sampleRate || 44100;
  const bpm = spec.bpm;
  const bars = spec.bars || 24;
  const leadIn = spec.leadIn === undefined ? 0.3 : spec.leadIn;
  const beat = 60 / bpm;
  const totalBeats = bars * 4;
  const duration = leadIn + totalBeats * beat + 0.6;
  const n = Math.ceil(duration * sr);
  const out = new Float32Array(n);
  const rand = mulberry32(spec.seed || 1);
  const TWO_PI = 2 * Math.PI;

  const beatTime = (b) => leadIn + b * beat;
  const add = (t, len, fn) => {
    const start = Math.round(t * sr);
    const count = Math.round(len * sr);
    for (let i = 0; i < count; i++) {
      const idx = start + i;
      if (idx < 0 || idx >= n) continue;
      out[idx] += fn(i / sr, i);
    }
  };

  // Arrangement, in bars (scaled to the requested length):
  // intro (drums only) → main A → short breakdown → main B → outro (drums + bass).
  const introEnd = Math.max(2, Math.round(bars / 6));
  const breakStart = Math.max(introEnd + 2, Math.round(bars / 2));
  const breakEnd = breakStart + Math.max(1, Math.round(bars / 12));
  const outroStart = Math.max(breakEnd + 2, bars - Math.max(2, Math.round(bars / 6)));
  const section = (bar) => {
    if (bar < introEnd) return 'intro';
    if (bar >= outroStart) return 'outro';
    if (bar >= breakStart && bar < breakEnd) return 'break';
    return bar < breakStart ? 'mainA' : 'mainB';
  };

  // Harmony: i–iv–i–V in minor, I–IV–I–V in major (unambiguous tonic).
  const minor = spec.mode === 'minor';
  const chordFor = (bar) => {
    const step = bar % 4;
    if (step === 1) return { root: spec.root + 5, third: minor ? 3 : 4 };
    if (step === 3) return { root: spec.root + 7, third: 4 };
    return { root: spec.root, third: minor ? 3 : 4 };
  };

  for (let bar = 0; bar < bars; bar++) {
    const sec = section(bar);
    const chord = chordFor(bar);
    const drums = sec !== 'break';
    const hasBass = sec === 'mainA' || sec === 'mainB' || sec === 'outro';
    const hasPad = sec === 'mainA' || sec === 'mainB' || sec === 'break';
    const hasArp = sec === 'mainB' || sec === 'break';
    const hasClap = sec === 'mainA' || sec === 'mainB';

    // Pad: one chord per bar, changing exactly on the bar line.
    if (hasPad) {
      const base = 48 + (((chord.root % 12) + 12) % 12); // octave 3
      const notes = [base, base + chord.third, base + 7];
      const len = 4 * beat;
      for (const note of notes) {
        const f = midiToHz(note);
        add(beatTime(bar * 4), len, (t) => {
          const env = Math.min(1, t / 0.04) * Math.min(1, (len - t) / 0.06);
          return (Math.sin(TWO_PI * f * t) + 0.3 * Math.sin(TWO_PI * 2 * f * t)) * 0.06 * env;
        });
      }
    }

    for (let b = 0; b < 4; b++) {
      const gb = bar * 4 + b;
      const t0 = beatTime(gb);

      if (drums) {
        // Kick: pitch-swept sine with a short click.
        let phase = 0;
        add(t0, 0.32, (t) => {
          const f = 46 + 120 * Math.exp(-t / 0.028);
          phase += (TWO_PI * f) / sr;
          const env = Math.exp(-t / 0.1);
          const click = t < 0.003 ? (rand() * 2 - 1) * 0.35 * (1 - t / 0.003) : 0;
          return Math.sin(phase) * env * 0.85 + click;
        });
        // Off-beat hat and quieter sixteenths.
        for (const [off, amp, decay] of [[0.5, 0.11, 0.025], [0.25, 0.04, 0.012], [0.75, 0.04, 0.012]]) {
          let prev = 0;
          add(t0 + off * beat, 0.08, (t) => {
            const noise = rand() * 2 - 1;
            const hp = noise - prev; // crude high-pass
            prev = noise;
            return hp * amp * Math.exp(-t / decay);
          });
        }
      }

      if (hasClap && (b === 1 || b === 3)) {
        let lp = 0;
        add(t0, 0.16, (t) => {
          const noise = rand() * 2 - 1;
          lp += 0.35 * (noise - lp); // crude band-limit
          return lp * 0.3 * Math.exp(-t / 0.045);
        });
      }

      if (hasBass) {
        // Off-beat bass on the chord root.
        const f = midiToHz(36 + (((chord.root % 12) + 12) % 12)); // octave 2
        const len = 0.45 * beat;
        add(t0 + 0.5 * beat, len, (t) => {
          const env = Math.min(1, t / 0.006) * Math.max(0, 1 - t / len);
          return (Math.sin(TWO_PI * f * t) + 0.35 * Math.sin(TWO_PI * 2 * f * t) + 0.15 * Math.sin(TWO_PI * 3 * f * t)) * 0.3 * env;
        });
      }

      if (hasArp) {
        const base = 72 + (((chord.root % 12) + 12) % 12); // octave 5
        const tones = [0, chord.third, 7, 12];
        for (let s = 0; s < 4; s++) {
          const f = midiToHz(base + tones[(gb * 4 + s) % 4]);
          add(t0 + (s / 4) * beat, 0.2, (t) => Math.sin(TWO_PI * f * t) * 0.045 * Math.exp(-t / 0.06));
        }
      }
    }
  }

  // Normalise and guard the edges against clicks.
  let peak = 0;
  for (let i = 0; i < n; i++) if (Math.abs(out[i]) > peak) peak = Math.abs(out[i]);
  const norm = peak > 0 ? 0.89 / peak : 1;
  const edge = Math.round(0.01 * sr);
  for (let i = 0; i < n; i++) {
    let g = norm;
    if (i < edge) g *= i / edge;
    if (i > n - edge) g *= (n - i) / edge;
    out[i] *= g;
  }

  const beats = [];
  for (let b = 0; b < totalBeats; b++) beats.push(beatTime(b));
  return {
    samples: out,
    sampleRate: sr,
    truth: {
      bpm,
      beatInterval: beat,
      firstBeat: leadIn,
      beats,
      key: KEY_NAMES[((spec.root % 12) + 12) % 12],
      mode: spec.mode,
      duration: n / sr,
      breakBars: [breakStart, breakEnd],
      introBars: introEnd,
      outroBar: outroStart,
    },
  };
}

// ---- WAV I/O (16-bit PCM) ----

function encodeWav(samples, sampleRate) {
  const dataSize = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buffer.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buffer;
}

/** Decode a PCM WAV buffer (8/16/24/32-bit int or 32-bit float) to mono Float32Array. */
function decodeWav(buffer) {
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a WAV file');
  }
  let pos = 12;
  let fmt = null;
  let data = null;
  while (pos + 8 <= buffer.length) {
    const id = buffer.toString('ascii', pos, pos + 4);
    const size = buffer.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      fmt = {
        format: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bits: buffer.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = buffer.subarray(body, Math.min(buffer.length, body + size));
    }
    pos = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('Malformed WAV file');
  const bytes = fmt.bits / 8;
  const frames = Math.floor(data.length / (bytes * fmt.channels));
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < fmt.channels; c++) {
      const o = (i * fmt.channels + c) * bytes;
      let v;
      if (fmt.format === 3 && fmt.bits === 32) v = data.readFloatLE(o);
      else if (fmt.bits === 16) v = data.readInt16LE(o) / 32768;
      else if (fmt.bits === 24) v = data.readIntLE(o, 3) / 8388608;
      else if (fmt.bits === 32) v = data.readInt32LE(o) / 2147483648;
      else if (fmt.bits === 8) v = (data.readUInt8(o) - 128) / 128;
      else throw new Error(`Unsupported WAV bit depth: ${fmt.bits}`);
      sum += v;
    }
    out[i] = sum / fmt.channels;
  }
  return { samples: out, sampleRate: fmt.sampleRate };
}

// Bump when the synthesis changes so cached demo audio is regenerated.
const DEMO_VERSION = 3;

/**
 * Make sure the demo WAV files exist in `audioDir`.
 * @returns {Array<{id,title,duration,thumbnail,demo}>} playlist entries
 */
function ensureDemoAudio(audioDir, analysisDir) {
  const stamp = path.join(audioDir, '.demo-version');
  let current = null;
  try { current = fs.readFileSync(stamp, 'utf8').trim(); } catch { /* first run */ }
  const stale = current !== String(DEMO_VERSION);

  const playlist = [];
  for (const spec of DEMO_TRACKS) {
    const wavPath = path.join(audioDir, `${spec.id}.wav`);
    let duration;
    if (stale || !fs.existsSync(wavPath) || fs.statSync(wavPath).size < 1000) {
      const { samples, sampleRate } = synthesizeTrack(spec);
      const tmp = `${wavPath}.tmp`;
      fs.writeFileSync(tmp, encodeWav(samples, sampleRate));
      fs.renameSync(tmp, wavPath);
      duration = samples.length / sampleRate;
      // The old analysis no longer describes this audio.
      if (analysisDir) { try { fs.unlinkSync(path.join(analysisDir, `${spec.id}.json`)); } catch { /* none */ } }
    } else {
      duration = (fs.statSync(wavPath).size - 44) / 2 / 44100;
    }
    playlist.push({ id: spec.id, title: spec.title, duration: Math.round(duration), thumbnail: null, demo: true });
  }
  if (stale) fs.writeFileSync(stamp, String(DEMO_VERSION));
  return playlist;
}

module.exports = { DEMO_TRACKS, synthesizeTrack, encodeWav, decodeWav, ensureDemoAudio };
