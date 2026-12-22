/**
 * YouTube DJ Engine — hybrid audio mode.
 *
 * Sound comes from two AudioDecks (Web Audio); the YouTube players are muted
 * and only follow along for the picture.
 *
 * What the engine does:
 *   - manual deck control (load, play, cue, sync, tempo, jog, hot cues, EQ)
 *   - auto-mix: plays the planned order and performs each transition
 *   - beat-matched transitions: tempo match, then a phase lock that keeps the
 *     two beat grids aligned for the whole blend
 *   - crossfades scheduled on the audio clock (smooth even if timers stutter)
 */

const DJ_TICK_MS = 40;
const ARM_LEAD_SECONDS = 0.6;     // how early a transition is armed before its start beat
const START_LATENCY_MS = 25;      // typical delay between play() and sound
const GLIDE_SECONDS = 8;          // time to drift back to a track's own tempo after a blend
const MAX_SYNC_CORRECTION = 0.04; // phase lock may bend the incoming tempo by ±4%
const VIDEO_SYNC_MS = 750;
const PREROLL_BEATS = 8;          // silent run-up of the incoming deck before a planned blend
const PREROLL_BEATS_MANUAL = 4;   // shorter run-up for TRANSITION NOW

function djClamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function djSmoothstep(p) {
  const t = djClamp(p, 0, 1);
  return t * t * (3 - 2 * t);
}

/** Index of the last grid entry <= time (-1 if none). */
function djLowerIndex(grid, time) {
  let lo = 0;
  let hi = grid.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (grid[mid] <= time) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/** Continuous beat coordinate of `time` on a beat grid (extrapolates past both ends). */
function djBeatCoord(grid, time) {
  const n = grid.length;
  if (n < 2) return 0;
  let i = djLowerIndex(grid, time);
  if (i < 0) i = 0;
  if (i > n - 2) i = n - 2;
  return i + (time - grid[i]) / (grid[i + 1] - grid[i]);
}

/** Inverse of djBeatCoord. */
function djBeatTime(grid, coord) {
  const n = grid.length;
  if (n < 2) return 0;
  let i = Math.floor(coord);
  if (i < 0) i = 0;
  if (i > n - 2) i = n - 2;
  return grid[i] + (coord - i) * (grid[i + 1] - grid[i]);
}

/** Tempo relation between an outgoing and incoming BPM (same rules as the server's planner). */
function djTempoRelation(fromBpm, toBpm) {
  let best = null;
  for (const ratio of [1, 2, 0.5]) {
    const rate = fromBpm / (toBpm * ratio);
    const dist = Math.abs(Math.log2(rate));
    if (!best || dist < best.dist - 1e-9) best = { ratio, rate, dist };
  }
  return { ratio: best.ratio, rate: best.rate, pct: Math.abs(best.rate - 1) };
}

class DJEngine {
  constructor() {
    this.players = { a: null, b: null };       // YouTube players (picture only)
    this.audioDecks = { a: null, b: null };
    this.audioContext = null;
    this.masterGain = null;

    this.tracks = {};                          // analysis by video id
    this.queue = [];
    this.queueIndex = 0;
    this.mixPlan = null;

    this.activeDeck = 'a';
    this.autoMixing = false;
    this.transitioning = false;
    this.transition = null;
    this.nextReady = false;

    this.crossfadeValue = 0;                   // 0 = deck A, 100 = deck B
    this.deckVolumes = { a: 100, b: 100 };
    this.masterVolume = 100;

    this.deckTrack = { a: null, b: null };
    this._deckVideoIds = this.deckTrack;       // legacy name
    this.cuePoint = { a: 0, b: 0 };
    this.hotcues = { a: {}, b: {} };
    this.savedCues = {};                       // video id -> { cue, hot: {1..8} }, survives reloads

    this.baseRate = { a: 1, b: 1 };            // tempo set by sync / pitch fader / beat-match
    this.playbackRate = this.baseRate;         // legacy name
    this._nudge = { a: 0, b: 0 };              // jog-wheel bend
    this._nudgeAt = { a: 0, b: 0 };
    this._lockCorr = { a: 0, b: 0 };           // phase-lock correction
    this._glide = { a: null, b: null };

    this.onUpdate = null;
    this.onLog = null;
    // Key lock: keep each track's pitch when its tempo changes (time-stretch).
    // Off = turntable behaviour: pitch follows tempo, and beats line up exactly.
    this.keyLock = true;

    this._tickTimer = null;
    this._armTimer = null;
    this._autoGen = 0;
    this._transGen = 0;
    this._loadGen = { a: 0, b: 0 };
    this._lastBeat = { a: -1, b: -1 };
    this._lastVideoSync = 0;
    this._lastLock = 0;
    this._video = { a: this._newVideoState(), b: this._newVideoState() };
    this.lastTransitionStats = null;
  }

  _newVideoState() {
    return { id: null, error: null, lastSeek: 0, wantPlaying: false };
  }

  // ---------------------------------------------------------------------
  // Setup
  // ---------------------------------------------------------------------

  init() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    this.audioContext = new Ctx({ latencyHint: 'interactive' });

    this.masterGain = this.audioContext.createGain();
    // Safety limiter: two full-level tracks overlap during a blend.
    this.limiter = this.audioContext.createDynamicsCompressor();
    this.limiter.threshold.value = -3;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.003;
    this.limiter.release.value = 0.25;
    this.masterGain.connect(this.limiter);
    this.limiter.connect(this.audioContext.destination);
    // Watches what really leaves the mixer (see _checkSound).
    this.outputMeter = this.audioContext.createAnalyser();
    this.outputMeter.fftSize = 2048;
    this.limiter.connect(this.outputMeter);
    this._outputData = new Uint8Array(this.outputMeter.fftSize);
    // iPhone/iPad: play as media, so the ring/silent switch does not mute it.
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* optional API */ }

    this.audioDecks.a = new AudioDeck('a', this.audioContext, this.masterGain);
    this.audioDecks.b = new AudioDeck('b', this.audioContext, this.masterGain);
    this._applyMix(true);

    const ua = navigator.userAgent || '';
    const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
    this._isChromium = brands.some((b) => /Chromium/i.test(b.brand)) || (/Chrome\//.test(ua) && !/Edge\//.test(ua));
    this.setKeyLock(this.keyLock);

    this._tickTimer = setInterval(() => this._tick(), DJ_TICK_MS);
    this._log('info', 'Hybrid audio mode ready (Web Audio for sound, YouTube for video)');
  }

  destroy() {
    clearInterval(this._tickTimer);
    clearTimeout(this._armTimer);
    this.audioDecks.a?.destroy();
    this.audioDecks.b?.destroy();
    this.audioContext?.close();
  }

  /** Call inside a click/tap/key handler so the browser allows audio. */
  unlockAudio() {
    if (!this.audioContext) return;
    // Safari also uses the state "interrupted" (a call, another app, a locked screen).
    if (this.audioContext.state !== 'running') this.audioContext.resume().catch(() => {});
    this.audioDecks.a?.unlock();
    this.audioDecks.b?.unlock();
  }

  setTrackData(videoId, data) {
    this.tracks[videoId] = data;
  }

  setMixPlan(plan) {
    this.mixPlan = plan;
    this.queue = plan ? plan.order.slice() : [];
    this.queueIndex = 0;
    if (plan) this._log('info', `Mix plan loaded: ${plan.order.length} tracks, ${plan.transitions.length} transitions`);
  }

  // ---------------------------------------------------------------------
  // YouTube picture
  // ---------------------------------------------------------------------

  setPlayer(deck, player) {
    this.players[deck] = player;
    this._yt(deck, (p) => p.mute());
    // A track may already be on the deck (audio loads faster than the YouTube API).
    const id = this.deckTrack[deck];
    if (id) this._cueVideo(deck, id, this.audioDecks[deck].getCurrentTime());
  }

  onPlayerError(deck, code) {
    const v = this._video[deck];
    v.error = code;
    const reasons = { 2: 'invalid video id', 5: 'playback error', 100: 'video not found', 101: 'embedding disabled by the owner', 150: 'embedding disabled by the owner' };
    this._log('warn', `Deck ${deck.toUpperCase()}: YouTube video unavailable (${reasons[code] || `error ${code}`}) — audio is unaffected`);
    this._emit('video', { deck, videoId: v.id, available: false, code });
  }

  _yt(deck, fn) {
    const p = this.players[deck];
    if (!p) return undefined;
    try { return fn(p); } catch { return undefined; }
  }

  _hasVideo(videoId) {
    return !!videoId && !videoId.startsWith('demo_');
  }

  _cueVideo(deck, videoId, time) {
    const v = this._video[deck];
    v.id = videoId;
    v.error = null;
    v.lastSeek = performance.now();
    v.wantPlaying = false;
    if (!this._hasVideo(videoId)) {
      this._yt(deck, (p) => p.stopVideo && p.stopVideo());
      this._emit('video', { deck, videoId, available: false, code: 'none' });
      return;
    }
    this._emit('video', { deck, videoId, available: true });
    this._yt(deck, (p) => {
      p.mute();
      p.cueVideoById({ videoId, startSeconds: Math.max(0, time || 0) });
    });
  }

  _playVideo(deck) {
    const v = this._video[deck];
    v.wantPlaying = true;
    if (!this._hasVideo(v.id) || v.error) return;
    const t = this.audioDecks[deck].getCurrentTime();
    v.lastSeek = performance.now();
    this._yt(deck, (p) => { p.mute(); p.seekTo(t, true); p.playVideo(); });
  }

  _pauseVideo(deck) {
    const v = this._video[deck];
    v.wantPlaying = false;
    if (!this._hasVideo(v.id) || v.error) return;
    this._yt(deck, (p) => p.pauseVideo());
  }

  /** Keep each muted video roughly in step with its deck's audio. */
  _syncVideos(now) {
    for (const deck of ['a', 'b']) {
      const v = this._video[deck];
      const ad = this.audioDecks[deck];
      if (!this.players[deck] || !this._hasVideo(v.id) || v.error) continue;
      const state = this._yt(deck, (p) => (p.getPlayerState ? p.getPlayerState() : undefined));
      if (state === undefined) continue;
      const audioPlaying = ad.isPlaying();
      if (!audioPlaying) {
        if (state === 1) this._yt(deck, (p) => p.pauseVideo());
        continue;
      }
      if (state === 3) continue; // buffering: leave it alone
      if (state !== 1) {
        // Not playing yet (cued, paused, unstarted, ended): start it where the audio is.
        if (now - v.lastSeek > 1500) {
          v.lastSeek = now;
          const t = ad.getCurrentTime();
          this._yt(deck, (p) => { p.mute(); p.seekTo(t, true); p.playVideo(); });
        }
        continue;
      }
      const videoTime = this._yt(deck, (p) => p.getCurrentTime());
      if (typeof videoTime !== 'number') continue;
      const drift = ad.getCurrentTime() - videoTime;
      // Re-seek only for clear drift, and never in a tight loop (each seek rebuffers).
      if (Math.abs(drift) > 0.4 && now - v.lastSeek > 3000) {
        v.lastSeek = now;
        const t = ad.getCurrentTime() + 0.15;
        this._yt(deck, (p) => p.seekTo(t, true));
      }
    }
  }

  // ---------------------------------------------------------------------
  // Decks
  // ---------------------------------------------------------------------

  _other(deck) {
    return deck === 'a' ? 'b' : 'a';
  }

  _grid(deck) {
    const t = this.tracks[this.deckTrack[deck]];
    return t && Array.isArray(t.beat_grid) && t.beat_grid.length >= 8 ? t.beat_grid : null;
  }

  /**
   * Load a track onto a deck (audio + cued video) and park it at its cue point.
   * @returns {Promise<boolean>} whether the audio is ready
   */
  async loadDeck(deck, videoId, opts = {}) {
    const ad = this.audioDecks[deck];
    const gen = ++this._loadGen[deck];
    const track = this.tracks[videoId];

    this.pauseDeck(deck, true);
    this.deckTrack[deck] = videoId;
    this.baseRate[deck] = 1;
    this._nudge[deck] = 0;
    this._lockCorr[deck] = 0;
    this._glide[deck] = null;
    this._lastBeat[deck] = -1;
    const saved = this.savedCues[videoId];
    this.hotcues[deck] = { ...(saved?.hot || {}) };
    // The auto-mix picks its own starting point; otherwise the remembered cue wins.
    const cue = Number.isFinite(opts.cueAt) ? opts.cueAt : (saved?.cue ?? (track?.transitions?.mix_in || 0));
    this.cuePoint[deck] = cue;

    this._emit('load', { deck, videoId, track });
    for (const [n, time] of Object.entries(this.hotcues[deck])) this._emit('hotcue', { deck, num: Number(n), time });
    this._cueVideo(deck, videoId, cue);

    try {
      await ad.load(videoId);
    } catch (err) {
      if (gen !== this._loadGen[deck]) return false;
      this._log('error', `Deck ${deck.toUpperCase()}: could not load audio for ${videoId}: ${err.message}`);
      this._emit('error', { deck, videoId, message: `Could not load audio for this track (${err.message}). Run "Analyze All" again.` });
      return false;
    }
    if (gen !== this._loadGen[deck]) return false;
    ad.seekTo(cue);
    this._applyRate(deck);
    this._log('info', `Deck ${deck.toUpperCase()}: loaded ${videoId} (${track?.bpm ?? '?'} BPM${track?.key ? `, ${track.key.camelot}` : ''})`);
    this._emit('loaded', { deck, videoId, track });
    return true;
  }

  /** @returns {Promise<boolean>} */
  async playDeck(deck, startTime) {
    const ad = this.audioDecks[deck];
    if (!ad || !ad.loaded) return false;
    if (this.audioContext.state !== 'running') this.audioContext.resume().catch(() => {});
    const ok = await ad.play(startTime);
    if (ok) {
      this._playVideo(deck);
      this._log('info', `Deck ${deck.toUpperCase()}: playing from ${this._formatTime(ad.getCurrentTime())}`);
      this._emit('play', { deck });
    } else {
      this._log('error', `Deck ${deck.toUpperCase()}: the browser blocked playback (${ad.lastError?.name || 'unknown'})`);
      this._emit('error', { deck, message: 'The browser blocked audio playback. Click anywhere on the page and try again.' });
    }
    return ok;
  }

  pauseDeck(deck, quiet) {
    const ad = this.audioDecks[deck];
    if (!ad) return;
    const was = ad.isPlaying();
    ad.pause();
    this._pauseVideo(deck);
    if (was && !quiet) this._emit('pause', { deck });
  }

  togglePlay(deck) {
    const ad = this.audioDecks[deck];
    if (!ad?.loaded) return Promise.resolve(false);
    if (ad.isPlaying()) {
      this.pauseDeck(deck);
      return Promise.resolve(true);
    }
    if (ad.hasEnded()) ad.seekTo(this.cuePoint[deck]);
    return this.playDeck(deck);
  }

  /**
   * CUE button, as on DJ players: while playing, stop and return to the cue
   * point; while stopped somewhere else, make this spot the cue point.
   */
  pressCue(deck) {
    const ad = this.audioDecks[deck];
    if (!ad?.loaded) return;
    const time = ad.getCurrentTime();
    if (ad.isPlaying() || ad.hasEnded() || Math.abs(time - this.cuePoint[deck]) < 0.03) {
      this.cueDeck(deck);
      return;
    }
    this.cuePoint[deck] = time;
    this._rememberCues(deck, { cue: time });
    this._log('info', `Deck ${deck.toUpperCase()}: cue point set at ${this._formatTime(time)}`);
    this._emit('cue-set', { deck, time });
  }

  _rememberCues(deck, change) {
    const id = this.deckTrack[deck];
    if (!id) return;
    const entry = { ...(this.savedCues[id] || {}), hot: { ...this.hotcues[deck] }, ...change };
    this.savedCues[id] = entry;
    this._emit('cues-changed', { videoId: id, cues: entry });
  }

  /** Stop and return to the cue point. */
  cueDeck(deck) {
    const ad = this.audioDecks[deck];
    if (!ad?.loaded) return;
    this.pauseDeck(deck);
    ad.seekTo(this.cuePoint[deck]);
    this._lastBeat[deck] = -1;
    this._yt(deck, (p) => p.seekTo(this.cuePoint[deck], true));
    this._emit('cue', { deck, time: this.cuePoint[deck] });
  }

  seekDeck(deck, time) {
    const ad = this.audioDecks[deck];
    if (!ad?.loaded) return;
    ad.seekTo(time);
    this._lastBeat[deck] = -1;
    this._video[deck].lastSeek = 0; // let the picture follow right away
  }

  /** Effective tempo of a deck in BPM (analysis tempo × current rate), or null. */
  getDeckBpm(deck) {
    const t = this.tracks[this.deckTrack[deck]];
    return t && t.bpm ? t.bpm * this.baseRate[deck] : null;
  }

  /**
   * Sync: match this deck's tempo to the other deck and, if both are playing,
   * snap its beats onto the other deck's beats.
   */
  syncDeck(deck) {
    const other = this._other(deck);
    const mine = this.tracks[this.deckTrack[deck]];
    const theirs = this.tracks[this.deckTrack[other]];
    if (!mine?.bpm || !theirs?.bpm) {
      this._log('warn', `Sync needs an analyzed track on both decks`);
      return false;
    }
    const rel = djTempoRelation(theirs.bpm * this.baseRate[other], mine.bpm);
    if (rel.pct > 0.5) return false;
    this._glide[deck] = null;
    this.baseRate[deck] = djClamp(rel.rate, 0.5, 2);
    this._applyRate(deck);

    const gridMine = this._grid(deck);
    const gridTheirs = this._grid(other);
    const adMine = this.audioDecks[deck];
    const adTheirs = this.audioDecks[other];
    if (gridMine && gridTheirs && adMine.isPlaying() && adTheirs.isPlaying()) {
      const unit = rel.ratio < 1 ? rel.ratio : 1;
      const bTheirs = djBeatCoord(gridTheirs, adTheirs.getCurrentTime());
      const tMine = adMine.getCurrentTime();
      const bMine = djBeatCoord(gridMine, tMine) * rel.ratio;
      let e = (bMine - bTheirs) % unit;
      if (e > unit / 2) e -= unit;
      if (e < -unit / 2) e += unit;
      // Move this deck by the phase error (expressed in its own beats)…
      const target = djBeatTime(gridMine, djBeatCoord(gridMine, tMine) - e / rel.ratio);
      adMine.seekTo(target);
      // …then fine-tune for a few seconds: a seek never lands exactly on the beat.
      this._syncLock = { deck, other, ratio: rel.ratio, until: performance.now() + 5000, good: 0 };
    }
    this._log('beat', `Sync: deck ${deck.toUpperCase()} → ${(mine.bpm * this.baseRate[deck]).toFixed(2)} BPM (rate ${this.baseRate[deck].toFixed(4)})`);
    this._emit('rate', { deck, rate: this.baseRate[deck] });
    return true;
  }

  /** Pitch fader: set the deck's tempo as a playback rate (1.0 = original). */
  setDeckTempo(deck, rate) {
    if (!Number.isFinite(rate)) return;
    this._glide[deck] = null;
    this.baseRate[deck] = djClamp(rate, 0.5, 2);
    this._applyRate(deck);
    this._emit('rate', { deck, rate: this.baseRate[deck] });
  }

  /**
   * Jog wheel. While playing it bends the tempo briefly (to nudge beats into
   * line); while paused it scrubs through the track.
   * @param {number} ticks signed wheel movement
   */
  jog(deck, ticks) {
    const ad = this.audioDecks[deck];
    if (!ad?.loaded || !ticks) return;
    if (ad.isPlaying()) {
      this._nudge[deck] = djClamp(this._nudge[deck] + ticks * 0.012, -0.12, 0.12);
      this._nudgeAt[deck] = performance.now();
      this._applyRate(deck);
    } else {
      this.seekDeck(deck, Math.max(0, ad.getCurrentTime() + ticks * 0.02));
    }
  }

  /** Hot cue: first press stores the current position, later presses jump to it. */
  hotcue(deck, num) {
    const ad = this.audioDecks[deck];
    if (!ad?.loaded) return;
    const store = this.hotcues[deck];
    if (store[num] === undefined) {
      store[num] = ad.getCurrentTime();
      this._rememberCues(deck);
      this._log('info', `Deck ${deck.toUpperCase()}: hot cue ${num} set at ${this._formatTime(store[num])}`);
    } else {
      this.seekDeck(deck, store[num]);
    }
    this._emit('hotcue', { deck, num, time: store[num] });
  }

  clearHotcue(deck, num) {
    if (this.hotcues[deck][num] === undefined) return;
    delete this.hotcues[deck][num];
    this._rememberCues(deck);
    this._emit('hotcue', { deck, num, time: undefined });
  }

  _effectiveRate(deck) {
    return this.baseRate[deck] * (1 + this._nudge[deck] + this._lockCorr[deck]);
  }

  _applyRate(deck) {
    this.audioDecks[deck]?.setPlaybackRate(this._effectiveRate(deck));
  }

  // ---------------------------------------------------------------------
  // Mixer
  // ---------------------------------------------------------------------

  setDeckVolume(deck, vol) {
    this.deckVolumes[deck] = djClamp(Number(vol) || 0, 0, 100);
    this.audioDecks[deck]?.setVolume(this.deckVolumes[deck] / 100);
    this._emit('volume', { deck, volume: this.deckVolumes[deck] });
  }

  setMasterVolume(vol) {
    this.masterVolume = djClamp(Number(vol) || 0, 0, 100);
    if (this.masterGain) this.masterGain.gain.setTargetAtTime(this.masterVolume / 100, this.audioContext.currentTime, 0.015);
    this._emit('master', { volume: this.masterVolume });
  }

  /** Crossfader, 0 (deck A) … 100 (deck B). Ignored while an automatic fade is running. */
  setCrossfade(value) {
    if (this.transition && this.transition.phase === 'fading') return;
    this.crossfadeValue = djClamp(Number(value) || 0, 0, 100);
    this._applyMix(false);
    if (!this.autoMixing) this.activeDeck = this.crossfadeValue > 50 ? 'b' : 'a';
    this._emit('crossfade', { crossfade: this.crossfadeValue, manual: true });
  }

  setEQ(deck, band, value) {
    this.audioDecks[deck]?.setEQ(band, value);
    this._emit('eq', { deck, band, value });
  }

  /** Turn key lock (pitch-preserving tempo change) on or off for both decks. */
  setKeyLock(on) {
    this.keyLock = !!on;
    for (const deck of ['a', 'b']) this.audioDecks[deck]?.setPreservesPitch(this.keyLock);
    this._emit('keylock', { on: this.keyLock });
  }

  /**
   * How much earlier (negative) or later a time-stretched deck is heard,
   * compared with a deck playing at its own tempo, in seconds.
   *
   * With key lock on, the browser's time-stretcher shifts the sound relative
   * to the position it reports, and the shift depends on the rate. Measured in
   * Chromium (Chrome, Edge, Opera) on drum loops and on real recordings:
   * slowing a track down makes it arrive early — about 9 ms at -1.5%, and
   * about 22 ms from -3% on; speeding it up shifts it by only a few
   * milliseconds either way. Without key lock there is no shift at all.
   * Other browsers are left uncompensated (not measured).
   */
  _stretchBias(deck) {
    if (!this.keyLock || !this._isChromium) return 0;
    const rate = this.baseRate[deck];
    return rate < 1 ? -0.022 * Math.min(1, (1 - rate) / 0.03) : 0;
  }

  /** Equal-power crossfade gains for a crossfader position. */
  _xfadeGains(value) {
    const x = djClamp(value, 0, 100) / 100;
    return { a: Math.cos((x * Math.PI) / 2), b: Math.sin((x * Math.PI) / 2) };
  }

  _applyMix(immediate) {
    const g = this._xfadeGains(this.crossfadeValue);
    for (const deck of ['a', 'b']) {
      const ad = this.audioDecks[deck];
      if (!ad) continue;
      if (immediate) ad.setXfadeImmediate(g[deck]);
      else ad.setXfade(g[deck]);
      ad.setVolume(this.deckVolumes[deck] / 100);
    }
  }

  // ---------------------------------------------------------------------
  // Auto-mix
  // ---------------------------------------------------------------------

  async startAutoMix() {
    if (this.autoMixing) return false;
    if (!this.mixPlan || this.queue.length < 2) {
      this._log('error', 'Need a mix plan with at least 2 analyzed tracks');
      this._emit('error', { message: 'Analyze at least 2 tracks before starting the mix.' });
      return false;
    }
    const gen = ++this._autoGen;
    this._cancelTransition();
    this.autoMixing = true;
    this.queueIndex = 0;
    this.nextReady = false;
    this.activeDeck = 'a';
    this.crossfadeValue = 0;
    this._applyMix(true);
    this.pauseDeck('b', true);
    this._emit('automix-start', { queue: this.queue });
    this._emit('crossfade', { crossfade: 0 });

    const firstId = this.queue[0];
    const loaded = await this.loadDeck('a', firstId);
    if (gen !== this._autoGen) return false;
    if (!loaded) {
      this.stopAutoMix('error');
      return false;
    }
    const ok = await this.playDeck('a', this.cuePoint.a);
    if (gen !== this._autoGen) return false;
    if (!ok) {
      this.stopAutoMix('blocked');
      return false;
    }
    this._log('info', `Auto-mix started with ${this.queue.length} tracks`);
    this._emit('queue', { queueIndex: 0, activeDeck: 'a' });
    this._prepareNext();
    return true;
  }

  stopAutoMix(reason) {
    const was = this.autoMixing;
    this.autoMixing = false;
    this._autoGen++;
    const T = this.transition;
    this._cancelTransition();
    if (T && T.phase === 'fading') {
      // Leave the crossfader on whichever side was louder.
      this.crossfadeValue = this.crossfadeValue >= 50 ? 100 : 0;
      this.activeDeck = this.crossfadeValue >= 50 ? 'b' : 'a';
    }
    this._applyMix(true);
    for (const deck of ['a', 'b']) {
      this._lockCorr[deck] = 0;
      this._glide[deck] = null;
      this.pauseDeck(deck, true);
      this._applyRate(deck);
    }
    this.nextReady = false;
    if (was) this._log('info', reason === 'complete' ? 'Mix complete' : 'Auto-mix stopped');
    this._emit('crossfade', { crossfade: this.crossfadeValue });
    this._emit('automix-stop', { reason: reason || 'stopped' });
  }

  _currentPlanTransition() {
    if (!this.mixPlan) return null;
    const tr = this.mixPlan.transitions[this.queueIndex];
    if (!tr) return null;
    if (this._substitute && this._substitute.index === this.queueIndex) return this._substitute.tr;
    return tr;
  }

  /** Load the next queued track on the idle deck, cued at its mix-in point. */
  _prepareNext() {
    this.nextReady = false;
    const nextIdx = this.queueIndex + 1;
    if (!this.autoMixing || nextIdx >= this.queue.length) return;
    const tr = this._currentPlanTransition();
    const deck = this._other(this.activeDeck);
    const gen = this._autoGen;
    const nextId = this.queue[nextIdx];
    this.loadDeck(deck, nextId, { cueAt: tr ? tr.toInPoint : undefined }).then((ok) => {
      if (gen !== this._autoGen || this.queue[this.queueIndex + 1] !== nextId) return;
      if (ok) {
        this.nextReady = true;
        this._emit('queue', { queueIndex: this.queueIndex, activeDeck: this.activeDeck });
        return;
      }
      // The next track cannot be played: drop it and fade to the one after.
      this._log('warn', `Skipping ${nextId}: its audio could not be loaded`);
      this.queue.splice(nextIdx, 1);
      if (this.mixPlan) this.mixPlan.transitions.splice(this.queueIndex, 1);
      const after = this.queue[nextIdx];
      if (after) {
        this._substitute = { index: this.queueIndex, tr: this._adhocTransition(this.queue[this.queueIndex], after, false) };
        this._prepareNext();
      }
    });
  }

  /** A transition built on the spot (manual trigger, or a skipped track). */
  _adhocTransition(fromId, toId, allowSync) {
    const from = this.tracks[fromId] || {};
    const to = this.tracks[toId] || {};
    const fromBpm = from.tempo?.bpm_out || from.bpm;
    const toBpm = to.tempo?.bpm_in || to.bpm;
    const rel = fromBpm && toBpm ? djTempoRelation(fromBpm, toBpm) : { ratio: 1, rate: 1, pct: 1 };
    const gridsOk = Array.isArray(from.beat_grid) && from.beat_grid.length >= 16 && Array.isArray(to.beat_grid) && to.beat_grid.length >= 16 &&
      from.grid?.syncable !== false && to.grid?.syncable !== false;
    const sync = !!allowSync && gridsOk && rel.pct <= 0.08;
    const out = from.transitions?.mix_out ?? Math.max(0, (from.duration || 0) - 1);
    const beats = sync ? 16 : 0;
    const start = sync && from.beat_grid
      ? from.beat_grid[Math.max(0, djLowerIndex(from.beat_grid, out) - beats)]
      : Math.max(0, out - 6);
    return {
      from: fromId,
      to: toId,
      type: sync ? (rel.ratio === 1 ? 'blend' : 'double-time') : 'fade',
      technique: sync ? 'beat-matched crossfade' : 'crossfade',
      sync,
      ratio: rel.ratio,
      rate: sync ? rel.rate : 1,
      transitionBeats: beats,
      fromStartPoint: start,
      fromOutPoint: out,
      toInPoint: to.transitions?.mix_in || 0,
      crossfadeDuration: Math.max(0.05, out - start),
      fromBpm: fromBpm || 0,
      toBpm: toBpm || 0,
      bpmDiff: fromBpm && toBpm ? Math.abs(fromBpm - toBpm * rel.ratio) : 0,
      keyCompat: 0.5,
    };
  }

  /**
   * Start the next transition right away (on the next downbeat).
   * In auto-mix this brings the planned transition forward; otherwise it
   * mixes from the audible deck to the other one.
   */
  triggerTransition() {
    if (this.transition) return false;
    if (this.autoMixing) {
      const tr = this._currentPlanTransition();
      if (!tr || !this.nextReady) {
        this._log('warn', 'Next track is not ready yet');
        return false;
      }
      this._beginTransition(tr, { immediate: true });
      return true;
    }
    const from = this.crossfadeValue > 50 ? 'b' : 'a';
    const to = this._other(from);
    if (!this.audioDecks[to].loaded || !this.audioDecks[from].loaded) {
      this._log('warn', 'Load a track on both decks first');
      return false;
    }
    this.activeDeck = from;
    const tr = this._adhocTransition(this.deckTrack[from], this.deckTrack[to], true);
    tr.toInPoint = this.audioDecks[to].getCurrentTime();
    this._beginTransition(tr, { immediate: true, adhoc: true });
    return true;
  }

  /** First beat at/after `time` whose index is a multiple of `modulo`. */
  _nextBeatTime(grid, time, modulo) {
    if (!grid) return time;
    let i = djLowerIndex(grid, time) + 1;
    if (i >= grid.length) return time;
    const first = grid[i];
    while (i < grid.length && i % modulo !== 0) i++;
    if (i < grid.length && grid[i] - time <= 2.6) return grid[i];
    return first;
  }

  _beginTransition(tr, opts = {}) {
    const from = this.activeDeck;
    const to = this._other(from);
    const deckF = this.audioDecks[from];
    const deckT = this.audioDecks[to];
    const gridF = this._grid(from);
    const gridT = this._grid(to);
    const trackF = this.tracks[this.deckTrack[from]];
    const trackT = this.tracks[this.deckTrack[to]];

    this._glide[from] = null;
    this._lockCorr[from] = 0;
    this._applyRate(from);
    const rateF = this._effectiveRate(from);
    const playing = deckF.isPlaying();
    const tNow = deckF.getCurrentTime();
    const sync = !!tr.sync && !!gridF && !!gridT && playing;
    const ratio = tr.ratio || 1;
    const dur = deckF.getDuration();

    // A beat-matched blend starts the incoming deck a couple of bars early,
    // silently (the crossfader is still on the other side), so its beats are
    // already locked to the outgoing track when the fade becomes audible —
    // the way a DJ lines a record up in the headphones first.
    let pre = sync ? (opts.immediate ? PREROLL_BEATS_MANUAL : PREROLL_BEATS) : 0;

    let anchor = tr.fromStartPoint;                    // where the audible fade starts (outgoing track time)
    let fadeLen = Math.max(0, tr.fromOutPoint - tr.fromStartPoint);
    let start = sync ? djBeatTime(gridF, djBeatCoord(gridF, anchor) - pre) : anchor; // where the incoming deck starts

    if (opts.immediate || !playing || tNow > start + 0.03) {
      // Manual trigger, or too late for the planned point: go from the next downbeat.
      start = playing ? this._nextBeatTime(gridF, tNow + 0.12, sync ? 4 : 1) : tNow;
      if (sync) {
        const c = djBeatCoord(gridF, start);
        anchor = djBeatTime(gridF, c + pre);
        fadeLen = djBeatTime(gridF, c + pre + (tr.transitionBeats || 16)) - anchor;
      } else {
        anchor = start;
        fadeLen = tr.crossfadeDuration || 0;
      }
    }
    if (tr.type === 'cut' || opts.cut) fadeLen = 0.05;
    if (dur > 0 && sync && anchor + 2 > dur - 0.25) {
      // Not enough track left for a silent run-up: start the fade right away.
      pre = 0;
      anchor = start;
    }
    if (dur > 0) fadeLen = Math.min(fadeLen, Math.max(0.05, dur - 0.25 - anchor));
    fadeLen = Math.max(0.05, fadeLen);

    // Tempo match: bring the incoming track to the outgoing track's current tempo.
    let matchRate = 1;
    if (sync) {
      const bpmF = (trackF.tempo?.bpm_out || trackF.bpm) * rateF;
      const bpmT = (trackT.tempo?.bpm_in || trackT.bpm) * ratio;
      matchRate = djClamp(bpmF / bpmT, 0.8, 1.25);
    }

    // Where the incoming track starts so that its mix-in point is what the
    // audience hears first. If there is no room before the mix-in point, it
    // starts there and the audience joins a couple of bars in.
    let toStart = tr.toInPoint;
    if (sync && pre > 0) {
      const cStart = djBeatCoord(gridT, tr.toInPoint) - pre / ratio;
      if (cStart >= 0) toStart = djBeatTime(gridT, cStart);
    }

    this._glide[to] = null;
    this.baseRate[to] = matchRate;
    this._nudge[to] = 0;
    this._lockCorr[to] = 0;
    this._applyRate(to);
    deckT.seekTo(toStart);
    this._lastBeat[to] = -1;

    const gen = ++this._transGen;
    this.transition = {
      gen, tr, from, to, sync, ratio, pre, start, anchor, fadeLen, toStart,
      refFrom: sync ? djBeatCoord(gridF, start) : 0,
      refTo: sync ? djBeatCoord(gridT, toStart) : 0,
      phase: 'arming',
      armedAt: performance.now(),
      adhoc: !!opts.adhoc,
      lockErrors: [],
    };
    this.transitioning = true;

    this._log('event', `Transition: ${tr.type} | ${tr.from} → ${tr.to}`);
    this._log('info', `  ${tr.technique}${sync ? ` | incoming rate ${matchRate.toFixed(4)}` : ''}`);
    this._emit('transition-start', { transition: tr, fromDeck: from, toDeck: to });

    const delayMs = playing ? Math.max(0, ((start - tNow) / rateF) * 1000 - START_LATENCY_MS) : 0;
    clearTimeout(this._armTimer);
    this._armTimer = setTimeout(() => this._startIncoming(gen), delayMs);
  }

  async _startIncoming(gen) {
    let T = this.transition;
    if (!T || T.gen !== gen) return;
    const ok = await this.playDeck(T.to, T.toStart);
    T = this.transition;
    if (!T || T.gen !== gen) return;
    if (!ok) {
      this._log('error', 'Transition aborted: the incoming deck did not start');
      this._cancelTransition();
      if (this.autoMixing) setTimeout(() => this._prepareNext(), 3000);
      return;
    }
    T.incomingStartedAt = performance.now();
    if (T.pre > 0) T.phase = 'preroll';
    else this._startFade(T);
  }

  /** Schedule the audible crossfade on the audio clock. */
  _startFade(T) {
    const ctx = this.audioContext;
    const deckF = this.audioDecks[T.from];
    const rateF = this._effectiveRate(T.from);
    const tF = deckF.getCurrentTime();
    const playing = deckF.isPlaying();
    const lead = playing ? Math.max(0, (T.anchor - tF) / rateF) : 0;
    const remaining = playing
      ? Math.max(0.04, (T.anchor + T.fadeLen - Math.max(tF, T.anchor)) / rateF)
      : Math.max(0.04, T.fadeLen);

    T.cfStart = this.crossfadeValue;
    T.cfEnd = T.to === 'b' ? 100 : 0;
    T.fadeStartCtx = ctx.currentTime + 0.01 + lead;
    T.fadeDuration = remaining;

    const N = 129;
    const curves = { a: new Float32Array(N), b: new Float32Array(N) };
    for (let i = 0; i < N; i++) {
      const cf = T.cfStart + (T.cfEnd - T.cfStart) * djSmoothstep(i / (N - 1));
      const g = this._xfadeGains(cf);
      curves.a[i] = g.a;
      curves.b[i] = g.b;
    }
    this.audioDecks.a.scheduleXfadeCurve(curves.a, T.fadeStartCtx, remaining);
    this.audioDecks.b.scheduleXfadeCurve(curves.b, T.fadeStartCtx, remaining);
    T.phase = 'fading';
    T.fadeStartedAt = performance.now() + lead * 1000;
    this._emit('fade-start', { fromDeck: T.from, toDeck: T.to });
  }

  _tickTransition(now) {
    const T = this.transition;
    if (T.phase === 'arming') {
      if (now - T.armedAt > 20000) {
        this._log('error', 'Transition aborted: timed out waiting to start');
        this._cancelTransition();
        if (this.autoMixing) this._prepareNext();
      }
      return;
    }

    if (T.sync && now - this._lastLock >= 90) {
      this._lastLock = now;
      this._phaseLock(T, now);
    }

    if (T.phase === 'preroll') {
      const deckF = this.audioDecks[T.from];
      const untilFade = (T.anchor - deckF.getCurrentTime()) / this._effectiveRate(T.from);
      // Hand over to the audio clock a little before the fade point.
      if (untilFade <= 0.12 || !deckF.isPlaying() || now - T.incomingStartedAt > 30000) this._startFade(T);
      return;
    }

    const p = djClamp((this.audioContext.currentTime - T.fadeStartCtx) / T.fadeDuration, 0, 1);
    this.crossfadeValue = T.cfStart + (T.cfEnd - T.cfStart) * djSmoothstep(p);
    this._emit('crossfade', { crossfade: this.crossfadeValue, progress: p, fromDeck: T.from, toDeck: T.to });

    // Safety net in case the audio clock stalls (e.g. a suspended context).
    const stalled = now - T.fadeStartedAt > (T.fadeDuration + 5) * 1000;
    if (p >= 1 || stalled) this._finishTransition();
  }

  /**
   * Keep the incoming deck's beats on the outgoing deck's beats by bending
   * its tempo a little (never more than ±4%, and not at all once aligned).
   */
  _phaseLock(T, now) {
    const deckF = this.audioDecks[T.from];
    const deckT = this.audioDecks[T.to];
    const gridF = this._grid(T.from);
    const gridT = this._grid(T.to);
    if (!gridF || !gridT || !deckF.isPlaying() || !deckT.isPlaying()) return;

    const bF = djBeatCoord(gridF, deckF.getCurrentTime()) - T.refFrom;
    const bT = (djBeatCoord(gridT, deckT.getCurrentTime()) - T.refTo) * T.ratio;
    const unit = T.ratio < 1 ? T.ratio : 1;
    let e = bT - bF; // > 0: incoming deck is ahead
    e -= Math.round(e / unit) * unit;

    const trackF = this.tracks[this.deckTrack[T.from]];
    const beatsPerSecond = ((trackF.tempo?.bpm_out || trackF.bpm) * this._effectiveRate(T.from)) / 60;
    T.gridErrorMs = (e / beatsPerSecond) * 1000;

    // Correct for what is actually heard. With key lock on, the stretched
    // deck's sound is shifted relative to its reported position.
    T.lagDiff = this._stretchBias(T.to) - this._stretchBias(T.from);
    e -= T.lagDiff * beatsPerSecond;

    T.phaseErrorMs = (e / beatsPerSecond) * 1000;
    // t < 0 while the incoming deck is still silent (run-up), t >= 0 during the audible fade.
    T.lockErrors.push({ t: T.phase === 'fading' ? now - T.fadeStartedAt : -1, ms: T.phaseErrorMs });

    // Act on the median of the last three readings: a deck's reported
    // position glitches by several milliseconds now and then, and chasing a
    // single bad reading would make the tempo wobble.
    const recent = (T.recentErr = T.recentErr || []);
    recent.push(e);
    if (recent.length > 3) recent.shift();
    const eMed = recent.length < 3 ? e : recent.slice().sort((x, y) => x - y)[1];
    const medMs = (eMed / beatsPerSecond) * 1000;

    let corr = 0;
    // Hysteresis: start correcting beyond 5 ms, stop once back within 2 ms.
    const correcting = this._lockCorr[T.to] !== 0;
    if (Math.abs(medMs) > (correcting ? 2 : 5)) {
      corr = djClamp(-eMed / (0.8 * beatsPerSecond), -MAX_SYNC_CORRECTION, MAX_SYNC_CORRECTION);
      corr = Math.round(corr * 500) / 500;
    }
    if (corr !== this._lockCorr[T.to]) {
      this._lockCorr[T.to] = corr;
      this._applyRate(T.to);
    }
  }

  _finishTransition() {
    const T = this.transition;
    if (!T) return;
    clearTimeout(this._armTimer);
    this.transition = null;
    this.transitioning = false;

    this.crossfadeValue = T.cfEnd;
    this._applyMix(true);
    this.pauseDeck(T.from, true);
    this.baseRate[T.from] = 1;
    this._lockCorr[T.from] = 0;
    this._nudge[T.from] = 0;
    this._applyRate(T.from);
    this._lockCorr[T.to] = 0;
    this._applyRate(T.to);

    this.activeDeck = T.to;
    if (T.sync && T.lockErrors.length) {
      const audible = T.pre > 0 ? 0 : 2000; // without a run-up the first seconds are still settling
      const settled = T.lockErrors.filter((x) => x.t >= audible).map((x) => Math.abs(x.ms));
      this.lastTransitionStats = {
        from: T.tr.from,
        to: T.tr.to,
        prerollBeats: T.pre,
        samples: T.lockErrors.length,
        initialErrorMs: T.lockErrors[0].ms,
        settledMaxErrorMs: settled.length ? Math.max(...settled) : null,
        settledMeanErrorMs: settled.length ? settled.reduce((a, b) => a + b, 0) / settled.length : null,
        stretchCompensationMs: T.lagDiff !== undefined ? T.lagDiff * 1000 : 0,
        keyLock: this.keyLock,
        trace: T.lockErrors.map((x) => [Math.round(x.t), Math.round(x.ms * 10) / 10]),
      };
      if (settled.length) {
        this._log('beat', `Beat sync held within ${this.lastTransitionStats.settledMaxErrorMs.toFixed(0)} ms during the blend`);
      }
    }
    // Let the new track drift back to its own tempo.
    if (Math.abs(this.baseRate[T.to] - 1) > 0.002) {
      this._glide[T.to] = { from: this.baseRate[T.to], to: 1, t0: performance.now(), dur: GLIDE_SECONDS * 1000 };
    } else {
      this.baseRate[T.to] = 1;
      this._applyRate(T.to);
    }

    this._log('event', `Transition complete. Now playing deck ${T.to.toUpperCase()}`);
    if (this.autoMixing && !T.adhoc) {
      this.queueIndex++;
      this._substitute = null;
    }
    this._emit('crossfade', { crossfade: this.crossfadeValue });
    this._emit('transition-complete', { activeDeck: this.activeDeck, queueIndex: this.queueIndex });
    if (this.autoMixing) this._prepareNext();
  }

  _cancelTransition() {
    clearTimeout(this._armTimer);
    const T = this.transition;
    this.transition = null;
    this.transitioning = false;
    this._transGen++;
    if (!T) return;
    this._lockCorr[T.to] = 0;
    if (T.phase !== 'fading') {
      // Nothing audible happened yet (arming or silent run-up): put the incoming deck back at its cue.
      this.pauseDeck(T.to, true);
      this.baseRate[T.to] = 1;
      this._applyRate(T.to);
      this._applyMix(true);
    } else {
      this._applyMix(true);
    }
    this._emit('transition-cancel', {});
  }

  _tickAutoMix() {
    const from = this.activeDeck;
    const deckF = this.audioDecks[from];
    if (!deckF.loaded) return;
    const tr = this._currentPlanTransition();
    const time = deckF.getCurrentTime();
    const dur = deckF.getDuration();
    const ended = deckF.hasEnded() || (dur > 0 && time >= dur - 0.12);

    if (ended) {
      if (tr && this.nextReady) {
        this._beginTransition(tr, { immediate: true, cut: true });
      } else if (this.queueIndex + 1 >= this.queue.length) {
        this.stopAutoMix('complete');
      }
      return;
    }
    if (!tr || !this.nextReady || !deckF.isPlaying()) return;
    const gridF = this._grid(from);
    const runUp = tr.sync && gridF
      ? tr.fromStartPoint - djBeatTime(gridF, djBeatCoord(gridF, tr.fromStartPoint) - PREROLL_BEATS)
      : 0;
    const lead = (tr.fromStartPoint - runUp - time) / this._effectiveRate(from);
    if (lead <= ARM_LEAD_SECONDS) this._beginTransition(tr, {});
  }

  // ---------------------------------------------------------------------
  // Main loop
  // ---------------------------------------------------------------------

  _tick() {
    const now = performance.now();

    for (const deck of ['a', 'b']) {
      const ad = this.audioDecks[deck];
      if (!ad) continue;

      // Jog bend decays as soon as the wheel stops.
      if (this._nudge[deck] !== 0 && now - this._nudgeAt[deck] > 110) {
        this._nudge[deck] = Math.abs(this._nudge[deck]) < 0.004 ? 0 : this._nudge[deck] * 0.5;
        this._applyRate(deck);
      }

      // Tempo glide back to 1.0 after a blend.
      const g = this._glide[deck];
      if (g) {
        const p = djClamp((now - g.t0) / g.dur, 0, 1);
        const rate = g.from + (g.to - g.from) * p;
        if (Math.abs(rate - this.baseRate[deck]) >= 0.0008 || p >= 1) {
          this.baseRate[deck] = p >= 1 ? g.to : rate;
          this._applyRate(deck);
        }
        if (p >= 1) {
          this._glide[deck] = null;
          this._emit('rate', { deck, rate: this.baseRate[deck] });
        }
      }

      // Beat events for the UI.
      if (ad.isPlaying()) {
        const grid = this._grid(deck);
        if (grid) {
          const time = ad.getCurrentTime();
          const idx = djLowerIndex(grid, time);
          if (idx !== this._lastBeat[deck]) {
            if (idx >= 0 && time - grid[idx] < 0.15) {
              this._emit('beat', { deck, time, isDownbeat: idx % 4 === 0, beatNum: idx });
            }
            this._lastBeat[deck] = idx;
          }
        }
      }
    }

    if (this.transition) this._tickTransition(now);
    else if (this.autoMixing) this._tickAutoMix();

    if (this._syncLock) this._tickSyncLock(now);

    if (now - (this._lastSoundCheck || 0) >= 250) {
      this._lastSoundCheck = now;
      this._checkSound(now);
    }

    if (now - this._lastVideoSync >= VIDEO_SYNC_MS) {
      this._lastVideoSync = now;
      this._syncVideos(now);
    }
  }

  /**
   * Is sound really leaving the mixer? If a deck is playing in silence, work
   * out why, so the page can say so instead of just staying quiet.
   */
  _checkSound(now) {
    let peak = 0;
    this.outputMeter.getByteTimeDomainData(this._outputData);
    for (const v of this._outputData) peak = Math.max(peak, Math.abs(v - 128) / 128);
    const playing = ['a', 'b'].filter((d) => this.audioDecks[d].isPlaying());
    const running = this.audioContext.state === 'running';
    if (!playing.length || (running && peak > 0.012)) this._silentSince = null;
    else if (!this._silentSince) this._silentSince = now;

    let state = 'idle';
    if (playing.length) {
      const silentFor = this._silentSince ? now - this._silentSince : 0;
      state = silentFor < 1500 ? 'ok' : this._silenceReason(playing, running, silentFor);
      if (!running) this.audioContext.resume().catch(() => {});
    }
    this._emit('sound', { peak: running ? peak : 0, state });
  }

  _silenceReason(playing, running, silentFor) {
    if (!running) return 'blocked';
    if (this.masterVolume < 2) return 'master';
    const x = this._xfadeGains(this.crossfadeValue);
    if (playing.every((d) => x[d] < 0.02)) return 'crossfader';
    const down = playing.find((d) => x[d] >= 0.02 && this.deckVolumes[d] < 2);
    if (down) return `volume-${down}`;
    return silentFor > 6000 ? 'source' : 'ok'; // a few quiet seconds are normal in music
  }

  /** After SYNC: nudge the synced deck until its beats sit on the other deck's beats. */
  _tickSyncLock(now) {
    const L = this._syncLock;
    const adMine = this.audioDecks[L.deck];
    const adOther = this.audioDecks[L.other];
    const gridMine = this._grid(L.deck);
    const gridOther = this._grid(L.other);
    const done = () => {
      this._lockCorr[L.deck] = 0;
      this._applyRate(L.deck);
      this._syncLock = null;
    };
    if (this.transition || now > L.until || !gridMine || !gridOther || !adMine.isPlaying() || !adOther.isPlaying()) return done();
    if (now - (L.last || 0) < 90) return undefined;
    L.last = now;

    const unit = L.ratio < 1 ? L.ratio : 1;
    const other = this.tracks[this.deckTrack[L.other]];
    const beatsPerSecond = (other.bpm * this._effectiveRate(L.other)) / 60;
    let e = djBeatCoord(gridMine, adMine.getCurrentTime()) * L.ratio - djBeatCoord(gridOther, adOther.getCurrentTime());
    e -= (this._stretchBias(L.deck) - this._stretchBias(L.other)) * beatsPerSecond;
    e -= Math.round(e / unit) * unit;
    const ms = (e / beatsPerSecond) * 1000;
    if (Math.abs(ms) <= 4) {
      if (++L.good >= 6) return done();
      if (this._lockCorr[L.deck] !== 0) {
        this._lockCorr[L.deck] = 0;
        this._applyRate(L.deck);
      }
      return undefined;
    }
    L.good = 0;
    const corr = Math.round(djClamp(-e / (0.7 * beatsPerSecond), -MAX_SYNC_CORRECTION, MAX_SYNC_CORRECTION) * 500) / 500;
    if (corr !== this._lockCorr[L.deck]) {
      this._lockCorr[L.deck] = corr;
      this._applyRate(L.deck);
    }
    return undefined;
  }

  // ---------------------------------------------------------------------
  // Misc
  // ---------------------------------------------------------------------

  _emit(event, data) {
    if (!this.onUpdate) return;
    try {
      this.onUpdate(event, data || {});
    } catch (err) {
      console.error(`[DJ] UI handler for "${event}" threw`, err);
    }
  }

  _log(type, message) {
    const entry = { time: new Date().toISOString(), type, message };
    if (this.onLog) {
      try { this.onLog(entry); } catch { /* logging must never break the mix */ }
    }
    if (type === 'error') console.error(`[DJ] ${message}`);
    else console.log(`[DJ ${type}] ${message}`);
  }

  _formatTime(seconds) {
    const s = Math.max(0, seconds || 0);
    return `${Math.floor(s / 60)}:${Math.floor(s % 60).toString().padStart(2, '0')}`;
  }

  /** Snapshot for the UI and for tests. */
  getState() {
    const T = this.transition;
    const state = {
      activeDeck: this.activeDeck,
      crossfade: this.crossfadeValue,
      autoMixing: this.autoMixing,
      transitioning: !!T,
      transitionPhase: T ? T.phase : null,
      phaseErrorMs: T && Number.isFinite(T.phaseErrorMs) ? T.phaseErrorMs : null,
      nextReady: this.nextReady,
      queueIndex: this.queueIndex,
      queueLength: this.queue.length,
      playbackRates: { ...this.baseRate },
      masterVolume: this.masterVolume,
      keyLock: this.keyLock,
      audioContext: this.audioContext ? this.audioContext.state : 'none',
      hybridMode: true,
      lastTransitionStats: this.lastTransitionStats,
      decks: {},
    };
    for (const deck of ['a', 'b']) {
      const ad = this.audioDecks[deck];
      if (!ad) continue;
      const playing = ad.isPlaying();
      state.decks[deck] = {
        videoId: this.deckTrack[deck],
        loaded: ad.loaded,
        time: ad.getCurrentTime(),
        duration: ad.getDuration(),
        playing,
        gain: ad.getOutputGain(),
        volume: this.deckVolumes[deck],
        rmsLevel: playing ? ad.getRMSLevel() : 0,
        playbackRate: ad.getPlaybackRate(),
        baseRate: this.baseRate[deck],
        bpm: this.getDeckBpm(deck),
        eq: ad.getEQ(),
        cuePoint: this.cuePoint[deck],
        video: { id: this._video[deck].id, error: this._video[deck].error },
      };
    }
    return state;
  }
}

window.DJEngine = DJEngine;
