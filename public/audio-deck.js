/**
 * AudioDeck — one DJ deck's audio path.
 *
 *   <audio> → MediaElementSource → EQ low → EQ mid → EQ high ─┬→ volume → crossfade → (master)
 *                                                             └→ analyser (pre-fader meter/scope)
 *
 * The <audio> element streams the track from this server and gives us
 * pitch-preserving tempo changes at any rate; the Web Audio nodes give
 * click-free gain changes and sample-accurate scheduled crossfades.
 */

// 50 ms of silence, used to "unlock" the element inside a user gesture (Safari).
const SILENT_WAV = (() => {
  const sampleRate = 8000;
  const n = 400;
  const bytes = new Uint8Array(44 + n);
  const view = new DataView(bytes.buffer);
  const put = (off, s) => { for (let i = 0; i < s.length; i++) bytes[off + i] = s.charCodeAt(i); };
  put(0, 'RIFF'); view.setUint32(4, 36 + n, true); put(8, 'WAVE'); put(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate, true);
  view.setUint16(32, 1, true); view.setUint16(34, 8, true); put(36, 'data'); view.setUint32(40, n, true);
  bytes.fill(128, 44);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return `data:audio/wav;base64,${btoa(bin)}`;
})();

class AudioDeck {
  /**
   * @param {string} deckId 'a' or 'b'
   * @param {AudioContext} audioContext shared context
   * @param {AudioNode} destination node the deck feeds (the mixer's master bus)
   */
  constructor(deckId, audioContext, destination) {
    this.deckId = deckId;
    this.ctx = audioContext;

    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.audio.preservesPitch = true;
    this.audio.mozPreservesPitch = true;
    this.audio.webkitPreservesPitch = true;

    this.sourceNode = this.ctx.createMediaElementSource(this.audio);

    this.eqLow = this.ctx.createBiquadFilter();
    this.eqLow.type = 'lowshelf';
    this.eqLow.frequency.value = 250;

    this.eqMid = this.ctx.createBiquadFilter();
    this.eqMid.type = 'peaking';
    this.eqMid.frequency.value = 1000;
    this.eqMid.Q.value = 0.7;

    this.eqHigh = this.ctx.createBiquadFilter();
    this.eqHigh.type = 'highshelf';
    this.eqHigh.frequency.value = 4000;

    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.8;

    this.volumeGain = this.ctx.createGain();
    this.xfadeGain = this.ctx.createGain();
    // Kept for older callers that read the "deck gain".
    this.gainNode = this.xfadeGain;

    this.sourceNode.connect(this.eqLow);
    this.eqLow.connect(this.eqMid);
    this.eqMid.connect(this.eqHigh);
    this.eqHigh.connect(this.analyser);
    this.eqHigh.connect(this.volumeGain);
    this.volumeGain.connect(this.xfadeGain);
    this.xfadeGain.connect(destination || this.ctx.destination);

    this.videoId = null;
    this.loaded = false;
    this.loading = false;
    this.lastError = null;
    this._loadToken = 0;
    this._unlocked = false;
    this._eq = { low: 1, mid: 1, high: 1 };
    this._volume = 1;
    this._xfade = 1;
    this._scopeBytes = new Uint8Array(this.analyser.frequencyBinCount);
    this._scopeFloats = new Float32Array(this.analyser.fftSize);
  }

  /**
   * Call from inside a click/tap handler. Browsers (Safari in particular) only
   * let an <audio> element start later from script if it was first started by
   * a user gesture.
   */
  unlock() {
    if (this._unlocked || this._unlocking || this.videoId) return;
    this._unlocking = true;
    let p;
    try {
      this.audio.src = SILENT_WAV;
      p = this.audio.play();
    } catch { /* retried on the next gesture */ }
    Promise.resolve(p).then(() => {
      this._unlocked = true;
      if (!this.videoId) this.audio.pause();
    }, () => { /* this event did not count as a gesture: retry on the next one */ })
      .then(() => { this._unlocking = false; });
  }

  /**
   * Load a track from the server. Resolves when it can be played.
   * @param {string} videoId
   */
  load(videoId) {
    const token = ++this._loadToken;
    const audio = this.audio;
    this.videoId = videoId;
    this.loaded = false;
    this.loading = true;
    this.lastError = null;
    try { audio.pause(); } catch { /* nothing playing */ }
    audio.playbackRate = 1.0;

    return new Promise((resolve, reject) => {
      let settled = false;
      let softTimer = null;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        clearTimeout(softTimer);
        audio.removeEventListener('canplay', onReady);
        audio.removeEventListener('loadeddata', onReady);
        audio.removeEventListener('loadedmetadata', onMeta);
        audio.removeEventListener('error', onError);
        if (token !== this._loadToken) return reject(new Error('Load superseded by a newer track'));
        this.loading = false;
        if (err) {
          this.lastError = err;
          reject(err);
        } else {
          this.loaded = true;
          resolve();
        }
      };
      const onReady = () => finish(null);
      // Some browsers hold back "canplay" until playback is requested; metadata is enough to seek and start.
      const onMeta = () => { softTimer = setTimeout(() => finish(null), 2500); };
      const onError = () => {
        const e = audio.error;
        const names = { 1: 'aborted', 2: 'network error', 3: 'decode error', 4: 'not found or unsupported format' };
        finish(new Error(`Audio failed to load (${e ? names[e.code] || `code ${e.code}` : 'unknown error'})`));
      };
      const hardTimer = setTimeout(() => finish(new Error('Timed out loading audio')), 30000);
      audio.addEventListener('canplay', onReady);
      audio.addEventListener('loadeddata', onReady);
      audio.addEventListener('loadedmetadata', onMeta);
      audio.addEventListener('error', onError);
      audio.src = `/api/audio/${encodeURIComponent(videoId)}`;
      audio.load();
    });
  }

  unload() {
    this._loadToken++;
    try { this.audio.pause(); } catch { /* ignore */ }
    this.audio.removeAttribute('src');
    try { this.audio.load(); } catch { /* ignore */ }
    this.videoId = null;
    this.loaded = false;
    this.loading = false;
  }

  /**
   * Start playback, optionally from a given position.
   * @returns {Promise<boolean>} whether playback actually started
   */
  play(startTime) {
    if (!this.loaded) return Promise.resolve(false);
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    if (startTime !== undefined && Number.isFinite(startTime)) this.seekTo(startTime);
    let p;
    try {
      p = this.audio.play();
    } catch (err) {
      this.lastError = err;
      return Promise.resolve(false);
    }
    if (!p || !p.then) return Promise.resolve(true);
    return p.then(() => true, (err) => {
      this.lastError = err;
      console.warn(`AudioDeck ${this.deckId}: play() was rejected: ${err && err.name}: ${err && err.message}`);
      return false;
    });
  }

  pause() {
    try { this.audio.pause(); } catch { /* ignore */ }
  }

  seekTo(time) {
    if (!Number.isFinite(time)) return;
    const dur = this.audio.duration;
    const t = Math.max(0, Number.isFinite(dur) && dur > 0 ? Math.min(time, dur - 0.05) : time);
    try { this.audio.currentTime = t; } catch { /* not seekable yet */ }
  }

  // ---- Gains ----

  /** Channel fader, 0..1. */
  setVolume(value) {
    this._volume = Math.max(0, Math.min(1, value));
    this.volumeGain.gain.setTargetAtTime(this._volume, this.ctx.currentTime, 0.012);
  }

  /** Crossfader contribution, 0..1 (smoothed to avoid zipper noise). */
  setXfade(value) {
    this._xfade = Math.max(0, Math.min(1, value));
    const g = this.xfadeGain.gain;
    const now = this.ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setTargetAtTime(this._xfade, now, 0.012);
  }

  /** Jump the crossfader contribution with no smoothing. */
  setXfadeImmediate(value) {
    this._xfade = Math.max(0, Math.min(1, value));
    const g = this.xfadeGain.gain;
    g.cancelScheduledValues(0);
    g.setValueAtTime(this._xfade, this.ctx.currentTime);
  }

  /**
   * Schedule a crossfade curve on the audio clock (immune to timer jitter).
   * @param {Float32Array} curve gain values over the fade
   * @param {number} startTime AudioContext time
   * @param {number} duration seconds
   */
  scheduleXfadeCurve(curve, startTime, duration) {
    const g = this.xfadeGain.gain;
    const now = this.ctx.currentTime;
    const start = Math.max(startTime, now + 0.005);
    g.cancelScheduledValues(0);
    g.setValueAtTime(curve[0], now);
    try {
      g.setValueCurveAtTime(curve, start, Math.max(0.02, duration));
    } catch (err) {
      // Fallback: a plain ramp is better than no fade.
      g.linearRampToValueAtTime(curve[curve.length - 1], start + Math.max(0.02, duration));
    }
    this._xfade = curve[curve.length - 1];
  }

  /** Legacy alias: sets the crossfade stage. */
  setGain(value) {
    this.setXfade(value);
  }

  getOutputGain() {
    return this.volumeGain.gain.value * this.xfadeGain.gain.value;
  }

  // ---- Tempo ----

  setPlaybackRate(rate) {
    if (!Number.isFinite(rate) || rate <= 0) return;
    const r = Math.max(0.5, Math.min(2, rate));
    if (Math.abs(this.audio.playbackRate - r) > 1e-6) this.audio.playbackRate = r;
  }

  getPlaybackRate() {
    return this.audio.playbackRate;
  }

  /** true: tempo changes keep the pitch (time-stretch). false: pitch follows tempo, like a turntable. */
  setPreservesPitch(on) {
    const v = !!on;
    this.audio.preservesPitch = v;
    this.audio.mozPreservesPitch = v;
    this.audio.webkitPreservesPitch = v;
  }

  // ---- Position ----

  getCurrentTime() {
    return this.audio.currentTime || 0;
  }

  getDuration() {
    const d = this.audio.duration;
    return Number.isFinite(d) ? d : 0;
  }

  isPlaying() {
    return this.loaded && !this.audio.paused && !this.audio.ended;
  }

  hasEnded() {
    return this.loaded && this.audio.ended;
  }

  // ---- Metering ----

  getWaveformData() {
    this.analyser.getByteTimeDomainData(this._scopeBytes);
    return this._scopeBytes;
  }

  getFrequencyData() {
    const data = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteFrequencyData(data);
    return data;
  }

  /** Pre-fader RMS level, 0..1. */
  getRMSLevel() {
    let sum = 0;
    if (this.analyser.getFloatTimeDomainData) {
      const data = this._scopeFloats;
      this.analyser.getFloatTimeDomainData(data);
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      return Math.sqrt(sum / data.length);
    }
    const bytes = this.getWaveformData();
    for (let i = 0; i < bytes.length; i++) {
      const v = (bytes[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / bytes.length);
  }

  // ---- EQ ----

  /**
   * DJ-style 3-band EQ. 1.0 is flat, 0 is a deep cut (-26 dB), 2.0 is +6 dB.
   * @param {'low'|'mid'|'high'} band
   * @param {number} value 0..2
   */
  setEQ(band, value) {
    const v = Math.max(0, Math.min(2, Number(value)));
    if (!Number.isFinite(v)) return;
    const node = band === 'low' ? this.eqLow : band === 'mid' ? this.eqMid : band === 'high' ? this.eqHigh : null;
    if (!node) return;
    this._eq[band] = v;
    const db = v >= 1 ? (v - 1) * 6 : -26 * (1 - v);
    node.gain.setTargetAtTime(db, this.ctx.currentTime, 0.015);
  }

  getEQ() {
    return { ...this._eq };
  }

  destroy() {
    this.unload();
    for (const node of [this.sourceNode, this.eqLow, this.eqMid, this.eqHigh, this.analyser, this.volumeGain, this.xfadeGain]) {
      try { node.disconnect(); } catch { /* already disconnected */ }
    }
  }
}

window.AudioDeck = AudioDeck;
