/**
 * MIDI controller support (Web MIDI API).
 *
 * - Listens to every connected MIDI input.
 * - Built-in mapping for the Hercules DJControl family (Mix / Mix Ultra /
 *   Inpulse / Starlight share one layout) and a generic fallback.
 * - MIDI Learn for any other controller, or to override single controls.
 *   Learned controls are stored separately from the built-in mapping, so
 *   "Reset" always brings the defaults back.
 *
 * Web MIDI is available in Chrome, Edge and Opera (and Firefox with a
 * permission add-on). Safari and iOS browsers do not implement it.
 */

const MIDI_STORAGE_KEY = 'ytdj-midi-user-v2';
const MIDI_OPTIONS_KEY = 'ytdj-midi-options-v2';

const MIDI_ACTIONS = [
  { action: 'play', label: 'Play/Pause', perDeck: true, kind: 'button' },
  { action: 'cue', label: 'Cue (set / return)', perDeck: true, kind: 'button' },
  { action: 'cue_return', label: 'Return to Cue', perDeck: true, kind: 'button' },
  { action: 'load', label: 'Load Selected Track', perDeck: true, kind: 'button' },
  { action: 'browse', label: 'Browse Playlist (knob)', perDeck: false, kind: 'relative' },
  { action: 'sync', label: 'Sync BPM', perDeck: true, kind: 'button' },
  { action: 'volume', label: 'Volume Fader', perDeck: true, kind: 'fader' },
  { action: 'crossfader', label: 'Crossfader', perDeck: false, kind: 'fader' },
  { action: 'master', label: 'Master Volume', perDeck: false, kind: 'fader' },
  { action: 'eq_high', label: 'EQ High', perDeck: true, kind: 'fader' },
  { action: 'eq_mid', label: 'EQ Mid', perDeck: true, kind: 'fader' },
  { action: 'eq_low', label: 'EQ Low', perDeck: true, kind: 'fader' },
  { action: 'jog', label: 'Jog Wheel', perDeck: true, kind: 'relative' },
  { action: 'seek', label: 'Fast Seek (wheel)', perDeck: true, kind: 'relative' },
  { action: 'pitch', label: 'Pitch/Tempo Fader', perDeck: true, kind: 'fader' },
  { action: 'hotcue1', label: 'Hot Cue 1', perDeck: true, kind: 'button' },
  { action: 'hotcue2', label: 'Hot Cue 2', perDeck: true, kind: 'button' },
  { action: 'hotcue3', label: 'Hot Cue 3', perDeck: true, kind: 'button' },
  { action: 'hotcue4', label: 'Hot Cue 4', perDeck: true, kind: 'button' },
  { action: 'hotcue5', label: 'Hot Cue 5', perDeck: true, kind: 'button' },
  { action: 'hotcue6', label: 'Hot Cue 6', perDeck: true, kind: 'button' },
  { action: 'hotcue7', label: 'Hot Cue 7', perDeck: true, kind: 'button' },
  { action: 'hotcue8', label: 'Hot Cue 8', perDeck: true, kind: 'button' },
  { action: 'automix', label: 'Auto Mix Toggle', perDeck: false, kind: 'button' },
  { action: 'transition', label: 'Trigger Transition', perDeck: false, kind: 'button' },
];
const MIDI_ACTION_KIND = Object.fromEntries(MIDI_ACTIONS.map((a) => [a.action, a.kind]));
for (let n = 1; n <= 8; n++) MIDI_ACTION_KIND[`hotcue_clear${n}`] = 'button';

/**
 * Hercules DJControl layout (0-based MIDI channels), checked against the Mixxx
 * mappings for the DJControl Mix and the DJControl Mix Ultra (USB 06F8:B131):
 *   ch 0  mixer section      CC 0 crossfader, CC 3 master volume
 *   ch 1  deck A             notes 5/6/7 sync/cue/play, CC 0 volume, CC 2/3/4 EQ low/mid/high,
 *                            CC 8 (+40 LSB) pitch fader, CC 9/10 jog wheel (relative, 1 = cw, 127 = ccw)
 *   ch 2  deck B             same as deck A
 *            shift:           the same controls arrive 3 channels higher (ch 4 / 5)
 *   ch 6  deck A pads        notes 0-7 hot cues, 8-15 shift+pad (clear)
 *   ch 7  deck B pads        same
 */
function herculesMapping() {
  const m = {};
  m['0:cc:0'] = { action: 'crossfader' };
  m['0:cc:3'] = { action: 'master' };
  m['0:cc:1'] = { action: 'browse' };
  m['0:note:1'] = { action: 'automix' }; // centre (assistant) button
  for (const [ch, deck] of [[1, 'a'], [2, 'b']]) {
    m[`${ch}:note:7`] = { action: 'play', deck };
    m[`${ch}:note:6`] = { action: 'cue', deck };
    m[`${ch}:note:5`] = { action: 'sync', deck };
    m[`${ch}:cc:0`] = { action: 'volume', deck };
    m[`${ch}:cc:2`] = { action: 'eq_low', deck };
    m[`${ch}:cc:3`] = { action: 'eq_mid', deck };
    m[`${ch}:cc:4`] = { action: 'eq_high', deck };
    m[`${ch}:cc:8`] = { action: 'pitch', deck, hires: true };
    m[`${ch}:cc:9`] = { action: 'jog', deck };
    m[`${ch}:cc:10`] = { action: 'jog', deck };
    m[`${ch}:note:13`] = { action: 'load', deck };
    m[`${ch + 3}:note:6`] = { action: 'cue_return', deck };
    m[`${ch + 3}:cc:10`] = { action: 'seek', deck };
  }
  for (const [ch, deck] of [[6, 'a'], [7, 'b']]) {
    for (let n = 0; n < 8; n++) {
      m[`${ch}:note:${n}`] = { action: `hotcue${n + 1}`, deck };
      m[`${ch}:note:${n + 8}`] = { action: `hotcue_clear${n + 1}`, deck };
    }
  }
  return m;
}

/** Older single-channel Hercules layout (DJControl Compact). */
function herculesCompactMapping() {
  const m = {};
  m['0:cc:54'] = { action: 'crossfader' };
  m['0:note:33'] = { action: 'play', deck: 'a' };
  m['0:note:34'] = { action: 'cue', deck: 'a' };
  m['0:note:35'] = { action: 'sync', deck: 'a' };
  m['0:note:81'] = { action: 'play', deck: 'b' };
  m['0:note:82'] = { action: 'cue', deck: 'b' };
  m['0:note:83'] = { action: 'sync', deck: 'b' };
  m['0:cc:48'] = { action: 'jog', deck: 'a' };
  m['0:cc:49'] = { action: 'jog', deck: 'b' };
  m['0:cc:55'] = { action: 'pitch', deck: 'a' };
  m['0:cc:56'] = { action: 'pitch', deck: 'b' };
  m['0:cc:59'] = { action: 'eq_mid', deck: 'a' };
  m['0:cc:60'] = { action: 'eq_low', deck: 'a' };
  m['0:cc:63'] = { action: 'eq_mid', deck: 'b' };
  m['0:cc:64'] = { action: 'eq_low', deck: 'b' };
  for (let n = 0; n < 4; n++) {
    m[`0:note:${1 + n}`] = { action: `hotcue${n + 1}`, deck: 'a' };
    m[`0:note:${49 + n}`] = { action: `hotcue${n + 1}`, deck: 'b' };
  }
  return m;
}

/** Guess for unknown two-deck controllers; use MIDI Learn to adjust. */
function genericMapping() {
  const m = {};
  m['0:cc:1'] = { action: 'crossfader' };
  for (const [ch, deck] of [[0, 'a'], [1, 'b']]) {
    m[`${ch}:note:36`] = { action: 'play', deck };
    m[`${ch}:note:37`] = { action: 'cue', deck };
    m[`${ch}:cc:7`] = { action: 'volume', deck };
    m[`${ch}:cc:16`] = { action: 'eq_high', deck };
    m[`${ch}:cc:17`] = { action: 'eq_mid', deck };
    m[`${ch}:cc:18`] = { action: 'eq_low', deck };
  }
  return m;
}

class MIDIController {
  constructor(djEngine) {
    this.engine = djEngine;
    this.midiAccess = null;
    this.state = 'idle'; // idle | unsupported | insecure | denied | ready
    this.profileName = null;
    this.learning = false;
    this.learnTarget = null;

    this.onDevicesChanged = null;
    this.onMIDIMessage = null;
    this.onLearnComplete = null;
    this.onLog = null;

    this._defaults = {};
    this._user = {};
    this._options = { invertPitch: false };
    this._msb = {};       // "ch:cc" -> last MSB value (for 14-bit controls)
    this._lsb = {};       // "ch:cc" -> last LSB value
    this._pendingLearn = null;
    this._pickup = {};    // faders waiting to catch up with a value the software changed
    this.onPickup = null; // ({ deck|null, control, direction }) a fader is not in control yet
    this.onAppAction = null; // (action, deck, amount) for things outside the engine
    this._ledState = {};
    this._ledTimer = null;
    this._loadUser();
  }

  static getActions() {
    return MIDI_ACTIONS.map((a) => ({ action: a.action, label: a.label, perDeck: a.perDeck }));
  }

  static isSupported() {
    return typeof navigator !== 'undefined' && typeof navigator.requestMIDIAccess === 'function';
  }

  log(msg) {
    console.log(`[MIDI] ${msg}`);
    if (this.onLog) this.onLog(msg);
  }

  // ---- Connection ----

  async init() {
    if (!MIDIController.isSupported()) {
      this.state = window.isSecureContext === false ? 'insecure' : 'unsupported';
      this.log(this.state === 'insecure' ? 'Web MIDI needs https' : 'Web MIDI is not available in this browser');
      return false;
    }
    try {
      this.midiAccess = await navigator.requestMIDIAccess({ sysex: false });
    } catch (err) {
      this.state = 'denied';
      this.log(`MIDI access was not granted: ${err && err.message ? err.message : err}`);
      return false;
    }
    this.state = 'ready';
    this.midiAccess.onstatechange = (e) => {
      const port = e.port;
      if (port) this.log(`${port.type} ${port.state}: ${port.name}`);
      this._attachInputs();
    };
    this._attachInputs();
    if (!this._ledTimer) this._ledTimer = setInterval(() => this._updateLeds(), 200);
    return true;
  }

  _inputs() {
    return this.midiAccess ? Array.from(this.midiAccess.inputs.values()).filter((p) => p.state !== 'disconnected') : [];
  }

  _outputs() {
    return this.midiAccess ? Array.from(this.midiAccess.outputs.values()).filter((p) => p.state !== 'disconnected') : [];
  }

  getDeviceNames() {
    return [...new Set(this._inputs().map((p) => p.name || 'MIDI device'))];
  }

  _attachInputs() {
    const inputs = this._inputs();
    for (const input of inputs) {
      input.onmidimessage = (e) => this.handleMessage(e.data, input);
    }
    const names = inputs.map((p) => `${p.manufacturer || ''} ${p.name || ''}`.toLowerCase());
    const before = this.profileName;
    if (names.some((n) => /compact/.test(n) && /hercules|djcontrol/.test(n))) {
      this.profileName = 'Hercules DJControl Compact';
      this._defaults = herculesCompactMapping();
    } else if (names.some((n) => /hercules|djcontrol|dj control/.test(n))) {
      this.profileName = 'Hercules DJControl';
      this._defaults = herculesMapping();
    } else if (inputs.length) {
      this.profileName = null;
      this._defaults = genericMapping();
    } else {
      this.profileName = null;
      this._defaults = {};
    }
    if (inputs.length && this.profileName && this.profileName !== before) {
      this.log(`Connected: ${this.getDeviceNames().join(', ')} — using the ${this.profileName} mapping`);
      // Ask the controller to report where its knobs and faders currently are.
      this._sendToController([0xb0, 0x7f, 0x7f]);
      this._sendToController([0x90, 0x7f, 0x00]); // stop the Mix Ultra's Bluetooth light blinking on USB
      this._ledState = {};
    }
    if (this.onDevicesChanged) this.onDevicesChanged(this.getDeviceNames());
  }

  /** Send a message to the DJ controller only (never to unrelated MIDI gear). */
  _sendToController(bytes) {
    if (!this.profileName) return;
    for (const out of this._outputs()) {
      if (!/hercules|djcontrol|dj control/i.test(`${out.manufacturer || ''} ${out.name || ''}`)) continue;
      try { out.send(bytes); } catch { /* port busy or closed */ }
    }
  }

  // ---- Mapping ----

  /** Effective mapping: built-in defaults overlaid with learned controls. */
  getMapping() {
    const merged = {};
    for (const [k, v] of Object.entries(this._defaults)) merged[k] = { ...v };
    for (const [k, v] of Object.entries(this._user)) merged[k] = { ...v, learned: true };
    return merged;
  }

  _lookup(key) {
    return this._user[key] || this._defaults[key] || null;
  }

  _loadUser() {
    try {
      localStorage.removeItem('ytdj-midi-mapping'); // old format with baked-in defaults
      const saved = JSON.parse(localStorage.getItem(MIDI_STORAGE_KEY) || '{}');
      if (saved && typeof saved === 'object') this._user = saved;
      const opts = JSON.parse(localStorage.getItem(MIDI_OPTIONS_KEY) || '{}');
      if (opts && typeof opts === 'object') this._options = { ...this._options, ...opts };
    } catch { /* storage unavailable */ }
  }

  _saveUser() {
    try {
      localStorage.setItem(MIDI_STORAGE_KEY, JSON.stringify(this._user));
      localStorage.setItem(MIDI_OPTIONS_KEY, JSON.stringify(this._options));
    } catch { /* storage unavailable */ }
  }

  /** Forget learned controls; built-in defaults remain. */
  clearMapping() {
    this._user = {};
    this._saveUser();
    this.log('Learned mappings cleared');
  }

  setOption(name, value) {
    this._options[name] = value;
    this._saveUser();
  }

  getOption(name) {
    return this._options[name];
  }

  // ---- Learn ----

  startLearn(target) {
    this.learning = true;
    this.learnTarget = target;
    this._pendingLearn = null;
  }

  cancelLearn() {
    this.learning = false;
    this.learnTarget = null;
    if (this._pendingLearn) clearTimeout(this._pendingLearn.timer);
    this._pendingLearn = null;
  }

  _commitLearn(key, extra) {
    const target = { ...this.learnTarget, ...(extra || {}) };
    this._user[key] = target;
    this._saveUser();
    this.learning = false;
    this.learnTarget = null;
    this._pendingLearn = null;
    this.log(`Learned ${key} → ${target.action}${target.deck ? ` (${target.deck})` : ''}`);
    if (this.onLearnComplete) this.onLearnComplete(key, target);
  }

  _learnFrom(type, channel, data1, data2) {
    const kind = MIDI_ACTION_KIND[this.learnTarget.action] || 'button';
    if (type === 0x90 && data2 > 0) {
      // Faders, knobs and jog wheels are never notes (a jog's touch sensor is — skip it).
      if (kind !== 'button') return;
      this._commitLearn(`${channel}:note:${data1}`);
      return;
    }
    if (type !== 0xb0) return;
    if (kind === 'button' && data2 === 0) return;
    const pending = this._pendingLearn;
    if (data1 >= 32 && data1 < 64 && kind === 'fader') {
      // Possibly the fine (LSB) half of a 14-bit fader: wait briefly for its coarse half.
      if (pending) clearTimeout(pending.timer);
      this._pendingLearn = {
        channel,
        cc: data1,
        timer: setTimeout(() => { if (this.learning) this._commitLearn(`${channel}:cc:${data1}`); }, 120),
      };
      return;
    }
    if (pending && pending.channel === channel && pending.cc === data1 + 32) {
      clearTimeout(pending.timer);
      this._commitLearn(`${channel}:cc:${data1}`, { hires: true });
      return;
    }
    if (pending) clearTimeout(pending.timer);
    this._commitLearn(`${channel}:cc:${data1}`);
  }

  // ---- Incoming messages ----

  /**
   * @param {Uint8Array|number[]} data raw MIDI bytes
   */
  handleMessage(data) {
    if (!data || data.length < 2) return;
    const status = data[0];
    if (status >= 0xf0) return; // clock, sysex, active sensing…
    const type = status & 0xf0;
    const channel = status & 0x0f;
    const data1 = data[1];
    const data2 = data.length > 2 ? data[2] : 0;
    if (type !== 0x90 && type !== 0x80 && type !== 0xb0) return;

    if (this.learning && this.learnTarget) {
      if (this.onMIDIMessage) this.onMIDIMessage({ status, channel, type, data1, data2, action: 'learning…' });
      this._learnFrom(type, channel, data1, data2);
      return;
    }

    let entry = null;
    let value = data2 / 127;
    let raw = data2;
    let pressed = false;

    if (type === 0xb0) {
      const key = `${channel}:cc:${data1}`;
      entry = this._lookup(key);
      if (entry && entry.hires) {
        this._msb[key] = data2;
        const lsb = this._lsb[key];
        if (lsb !== undefined) value = (data2 * 128 + lsb) / 16383;
      } else if (!entry && data1 >= 32 && data1 < 64) {
        // Fine half of a 14-bit control whose coarse half is mapped.
        const msbKey = `${channel}:cc:${data1 - 32}`;
        const msbEntry = this._lookup(msbKey);
        if (msbEntry && msbEntry.hires) {
          this._lsb[msbKey] = data2;
          if (this._msb[msbKey] === undefined) return;
          entry = msbEntry;
          value = (this._msb[msbKey] * 128 + data2) / 16383;
          raw = this._msb[msbKey];
        }
      }
      pressed = data2 > 0;
    } else {
      entry = this._lookup(`${channel}:note:${data1}`);
      pressed = type === 0x90 && data2 > 0;
      value = pressed ? 1 : 0;
    }

    if (this.onMIDIMessage) {
      this.onMIDIMessage({ status, channel, type, data1, data2, action: entry ? `${entry.action}${entry.deck ? ` ${entry.deck.toUpperCase()}` : ''}` : null });
    }
    if (entry) this._execute(entry, { value, raw, pressed, isNote: type !== 0xb0 });
  }

  /** Relative encoders: two's complement (1 = +1, 127 = -1) or offset (65 = +1, 63 = -1). */
  static decodeRelative(v) {
    if (v === 0 || v === 64) return 0;
    if (v >= 56 && v <= 72) return v - 64;
    return v < 64 ? v : v - 128;
  }

  /**
   * Soft takeover: after the software changed a value (SYNC, a new track, an
   * automatic fade) the fader takes over again only once it reaches that
   * value, so touching it never makes the sound jump.
   * @returns {boolean} whether the fader is in control
   */
  _catchUp(control, deck, value, current, tolerance) {
    const key = deck ? `${control}-${deck}` : control;
    const p = this._pickup[key];
    const ok = !p
      || (p.set !== null && Math.abs(p.set - current) < 1e-6)       // nothing changed since our last move
      || Math.abs(value - current) <= tolerance                     // reached it
      || (p.last - current) * (value - current) <= 0;               // moved across it
    this._pickup[key] = { last: value, set: ok ? value : null };
    if (this.onPickup) this.onPickup({ control, deck, inControl: ok, direction: value < current ? 'up' : 'down' });
    return ok;
  }

  _execute(entry, { value, raw, pressed }) {
    const eng = this.engine;
    const deck = entry.deck || 'a';
    const v = entry.invert ? 1 - value : value;
    const kind = MIDI_ACTION_KIND[entry.action];
    if (kind === 'button' && !pressed) return;

    switch (entry.action) {
      case 'play':
        eng.unlockAudio();
        eng.togglePlay(deck);
        break;
      case 'cue':
        eng.pressCue(deck);
        break;
      case 'cue_return':
        eng.cueDeck(deck);
        break;
      case 'load':
        if (this.onAppAction) this.onAppAction('load', deck);
        break;
      case 'browse':
        if (this.onAppAction) this.onAppAction('browse', null, MIDIController.decodeRelative(raw));
        break;
      case 'seek': {
        const at = eng.audioDecks[deck];
        if (at?.loaded) eng.seekDeck(deck, at.getCurrentTime() + MIDIController.decodeRelative(raw) * 0.25);
        break;
      }
      case 'sync':
        eng.syncDeck(deck);
        break;
      case 'volume':
        eng.setDeckVolume(deck, v * 100);
        break;
      case 'crossfader':
        // The auto-mix moves the crossfader itself; do not let the hardware yank it back.
        if (!eng.autoMixing || this._catchUp('crossfader', null, v * 100, eng.crossfadeValue, 3)) eng.setCrossfade(v * 100);
        break;
      case 'master':
        eng.setMasterVolume(v * 100);
        break;
      case 'eq_low':
        eng.setEQ(deck, 'low', v * 2);
        break;
      case 'eq_mid':
        eng.setEQ(deck, 'mid', v * 2);
        break;
      case 'eq_high':
        eng.setEQ(deck, 'high', v * 2);
        break;
      case 'jog':
        eng.jog(deck, MIDIController.decodeRelative(raw));
        break;
      case 'pitch': {
        // Fader centre = original tempo, ends = ±8%.
        let offset = (v - 0.5) * 2;
        if (Math.abs(offset) < 0.015) offset = 0; // centre detent
        if (this._options.invertPitch) offset = -offset;
        const rate = 1 + offset * 0.08;
        const now = Math.max(0.92, Math.min(1.08, eng.baseRate[deck]));
        if (!eng.audioDecks[deck]?.loaded) this._pickup[`pitch-${deck}`] = { last: rate, set: null };
        else if (this._catchUp('pitch', deck, rate, now, 0.002)) {
          eng.setDeckTempo(deck, rate);
          this._pickup[`pitch-${deck}`].set = rate;
        }
        break;
      }
      case 'hotcue1':
      case 'hotcue2':
      case 'hotcue3':
      case 'hotcue4':
      case 'hotcue5':
      case 'hotcue6':
      case 'hotcue7':
      case 'hotcue8':
        eng.hotcue(deck, parseInt(entry.action.slice(-1), 10));
        break;
      case 'hotcue_clear1':
      case 'hotcue_clear2':
      case 'hotcue_clear3':
      case 'hotcue_clear4':
      case 'hotcue_clear5':
      case 'hotcue_clear6':
      case 'hotcue_clear7':
      case 'hotcue_clear8':
        eng.clearHotcue(deck, parseInt(entry.action.slice(-1), 10));
        break;
      case 'automix':
        eng.unlockAudio();
        if (eng.autoMixing) eng.stopAutoMix();
        else eng.startAutoMix();
        break;
      case 'transition':
        eng.triggerTransition();
        break;
      default:
        break;
    }
  }

  // ---- LED feedback (controller buttons light up with deck state) ----

  _updateLeds() {
    if (!this.profileName || !this.midiAccess) return;
    const mapping = this.getMapping();
    for (const [key, entry] of Object.entries(mapping)) {
      const [ch, type, num] = key.split(':');
      if (type !== 'note') continue;
      let on = null;
      const deck = entry.deck || 'a';
      if (entry.action === 'play') on = !!this.engine.audioDecks[deck]?.isPlaying();
      else if (entry.action === 'cue') on = !!this.engine.audioDecks[deck]?.loaded && !this.engine.audioDecks[deck].isPlaying();
      else if (entry.action === 'sync') {
        const a = this.engine.getDeckBpm('a');
        const b = this.engine.getDeckBpm('b');
        on = !!a && !!b && [0.5, 1, 2].some((m) => Math.abs(a * m - b) < 0.05);
      } else if (entry.action === 'automix') on = this.engine.autoMixing;
      else if (/^hotcue\d$/.test(entry.action)) on = this.engine.hotcues[deck][parseInt(entry.action.slice(-1), 10)] !== undefined;
      if (on === null || this._ledState[key] === on) continue;
      this._ledState[key] = on;
      this._sendToController([0x90 | Number(ch), Number(num), on ? 0x7f : 0x00]);
    }
  }
}

window.MIDIController = MIDIController;
