/**
 * YouTube DJ — main application.
 * Wires the DJ engine, the YouTube players, the MIDI controller and the UI together.
 */

let engine;
let debug;
let midiController = null;
let playlist = [];
let analysisData = {};
let trackStatus = {};       // video id -> { state, progress, error }
let analysisRunning = false;
let pendingPlan = null;     // a plan computed while a mix was playing
let ytReady = false;
let selectedTrackId = null;
const trackRows = new Map(); // video id -> row elements
const waveformCtx = { a: null, b: null };
const sliderHeld = new Set(); // sliders the user is currently dragging

const ICON_PLAY = '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3 1.5v11l9-5.5z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M2.5 1.5h3.2v11H2.5zM8.3 1.5h3.2v11H8.3z"/></svg>';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

// ---------------------------------------------------------------------------
// Server API
// ---------------------------------------------------------------------------

async function api(path, body) {
  let res;
  try {
    res = await fetch(path, body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new Error('Cannot reach the server. Check your connection and try again.');
  }
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON error page */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Server error (HTTP ${res.status})`);
    err.status = res.status;
    err.code = data && data.code;
    throw err;
  }
  return data;
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

engine = new DJEngine();
debug = new DebugTools(engine);
engine.onLog = (entry) => debug.log(entry);
engine.onUpdate = handleEngineEvent;
engine.init();
debug.init();

// Browsers only allow audio after a user gesture: unlock on every interaction (it is idempotent).
// Safari accepts mouse-up/click/touch-end but not pointer-down, so listen to all of them.
for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchend', 'click', 'keydown']) {
  document.addEventListener(type, () => engine.unlockAudio(), { capture: true, passive: true });
}

function trackTitle(id) {
  const t = playlist.find((p) => p.id === id);
  return (t && t.title) || id || '-';
}

function handleEngineEvent(event, data) {
  switch (event) {
    case 'load':
      updateDeckUI(data.deck, data.videoId, data.track);
      updateTrackListHighlights();
      break;
    case 'video':
      setDeckVideo(data.deck, data.videoId, data.available);
      break;
    case 'beat':
      flashBeat(data.deck, data.isDownbeat);
      break;
    case 'crossfade':
      if (!sliderHeld.has('crossfader')) $('crossfader').value = data.crossfade;
      break;
    case 'volume':
      if (!sliderHeld.has(`vol-${data.deck}`)) $(`vol-${data.deck}`).value = data.volume;
      break;
    case 'master':
      if (!sliderHeld.has('master-vol')) $('master-vol').value = data.volume;
      break;
    case 'eq': {
      const id = `eq-${data.band}-${data.deck}`;
      if (!sliderHeld.has(id) && $(id)) $(id).value = Math.round(data.value * 100);
      break;
    }
    case 'rate':
      syncTempoSlider(data.deck);
      break;
    case 'sound':
      showSoundState(data);
      break;
    case 'keylock': {
      const btn = $('keylock-btn');
      if (btn) {
        btn.classList.toggle('active', data.on);
        btn.setAttribute('aria-pressed', String(data.on));
      }
      break;
    }
    case 'hotcue': {
      const btn = document.querySelector(`#hotcues-${data.deck} .hotcue-btn[data-n="${data.num}"]`);
      if (btn) btn.classList.toggle('set', data.time !== undefined);
      break;
    }
    case 'cues-changed':
      saveCues(data.videoId, data.cues);
      break;
    case 'cue-set':
      setStatus(`Deck ${data.deck.toUpperCase()}: cue point set at ${formatTime(data.time)} and remembered for this track.`);
      break;
    case 'play':
    case 'pause':
    case 'cue':
    case 'loaded':
    case 'queue':
      updateTrackListHighlights();
      break;
    case 'transition-start':
      $('transition-type').textContent = `${data.transition.type}: ${data.transition.technique}`;
      break;
    case 'fade-start':
      $('crossfader').disabled = true;
      break;
    case 'transition-complete':
      $('transition-type').textContent = 'Ready';
      $('crossfader').disabled = false;
      updateTrackListHighlights();
      break;
    case 'transition-cancel':
      $('crossfader').disabled = false;
      break;
    case 'automix-start':
      $('automix-btn').classList.add('active');
      $('automix-btn').textContent = 'MIXING...';
      setStatus('Mixing…');
      break;
    case 'automix-stop':
      $('automix-btn').classList.remove('active');
      $('automix-btn').textContent = 'AUTO MIX';
      $('transition-countdown').textContent = '';
      $('transition-type').textContent = data.reason === 'complete' ? 'Mix complete' : '-';
      $('crossfader').disabled = false;
      if (data.reason === 'complete') setStatus('Mix complete. Press AUTO MIX to play it again.');
      else if (data.reason === 'blocked') setStatus('The browser blocked audio. Click AUTO MIX again.');
      updateTrackListHighlights();
      if (pendingPlan) {
        applyPlan(pendingPlan);
        pendingPlan = null;
      }
      break;
    case 'error':
      if (data.message) setStatus(data.message);
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// YouTube players (picture only)
// ---------------------------------------------------------------------------

function loadYouTubeApi() {
  if (window.YT && window.YT.Player) {
    ytReady = true;
    initPlayers();
    return;
  }
  const s = document.createElement('script');
  s.src = 'https://www.youtube.com/iframe_api';
  s.async = true;
  s.onerror = () => {
    debug.log({ time: new Date().toISOString(), type: 'warn', message: 'The YouTube player could not be loaded (blocked or offline). Decks will show artwork instead of video; audio is unaffected.' });
  };
  document.head.appendChild(s);
}

window.onYouTubeIframeAPIReady = function () {
  ytReady = true;
  initPlayers();
};

function initPlayers() {
  if (!ytReady || initPlayers.done) return;
  initPlayers.done = true;
  for (const deck of ['a', 'b']) {
    let player;
    try {
      player = new YT.Player(`player-${deck}`, {
        height: '100%',
        width: '100%',
        playerVars: {
          autoplay: 0,
          controls: 0,
          disablekb: 1,
          fs: 0,
          iv_load_policy: 3,
          modestbranding: 1,
          mute: 1,
          playsinline: 1,
          rel: 0,
          origin: window.location.origin,
        },
        events: {
          onReady: () => engine.setPlayer(deck, player),
          onStateChange: (e) => onPlayerStateChange(deck, e),
          onError: (e) => engine.onPlayerError(deck, e.data),
        },
      });
    } catch (err) {
      console.warn('YouTube player init failed', err);
    }
  }
}

function onPlayerStateChange(deck, event) {
  const states = { '-1': 'unstarted', 0: 'ended', 1: 'playing', 2: 'paused', 3: 'buffering', 5: 'cued' };
  if (event.data === 1) $(`deck-${deck}`).querySelector('.deck-video').classList.add('video-live');
  debug.log({ time: new Date().toISOString(), type: 'beat', message: `Deck ${deck.toUpperCase()} video: ${states[event.data] || event.data}` });
}

/** Show artwork behind/instead of the video. */
function setDeckVideo(deck, videoId, available) {
  const wrap = $(`deck-${deck}`).querySelector('.deck-video');
  const art = $(`art-${deck}`);
  wrap.classList.toggle('no-video', !available);
  wrap.classList.remove('video-live');
  art.textContent = '';
  art.style.backgroundImage = '';
  if (!videoId) return;
  const entry = playlist.find((p) => p.id === videoId);
  if (videoId.startsWith('demo_')) {
    art.classList.add('demo-art');
    art.appendChild(el('span', 'demo-art-title', (entry && entry.title) || 'Demo track'));
    art.appendChild(el('span', 'demo-art-sub', 'synthetic demo track · audio only'));
  } else {
    art.classList.remove('demo-art');
    art.style.backgroundImage = `url("https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg")`;
    if (!available) art.appendChild(el('span', 'demo-art-sub', 'video cannot be embedded · audio only'));
  }
}

// ---------------------------------------------------------------------------
// Waveform / meters / clock
// ---------------------------------------------------------------------------

function initWaveformCanvases() {
  for (const deck of ['a', 'b']) {
    const canvas = $(`waveform-${deck}`);
    if (canvas) waveformCtx[deck] = canvas.getContext('2d');
  }
}

function renderWaveform(deck) {
  const ctx = waveformCtx[deck];
  if (!ctx) return;
  const canvas = ctx.canvas;
  const audioDeck = engine.audioDecks[deck];
  ctx.fillStyle = '#0d1117';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = 'rgba(255,255,255,0.1)';
  ctx.lineWidth = 0.5;
  ctx.beginPath();
  ctx.moveTo(0, canvas.height / 2);
  ctx.lineTo(canvas.width, canvas.height / 2);
  ctx.stroke();
  if (!audioDeck || !audioDeck.isPlaying()) return;

  const data = audioDeck.getWaveformData();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = deck === 'a' ? '#58a6ff' : '#e94560';
  ctx.beginPath();
  const slice = canvas.width / data.length;
  for (let i = 0; i < data.length; i++) {
    const y = ((data[i] / 128.0) * canvas.height) / 2;
    if (i === 0) ctx.moveTo(0, y);
    else ctx.lineTo(i * slice, y);
  }
  ctx.stroke();
}

function updateLevelMeter(deck) {
  const audioDeck = engine.audioDecks[deck];
  const meter = $(`level-${deck}`);
  if (!meter || !audioDeck) return;
  meter.style.height = audioDeck.isPlaying() ? `${Math.min(100, audioDeck.getRMSLevel() * 300)}%` : '0%';
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  return `${Math.floor(seconds / 60)}:${Math.floor(seconds % 60).toString().padStart(2, '0')}`;
}

function uiTick() {
  for (const deck of ['a', 'b']) {
    const audioDeck = engine.audioDecks[deck];
    if (!audioDeck) continue;
    $(`time-${deck}`).textContent = formatTime(audioDeck.getCurrentTime());
    $(`duration-${deck}`).textContent = formatTime(audioDeck.getDuration());

    const rate = audioDeck.getPlaybackRate();
    const rateEl = $(`rate-${deck}`);
    rateEl.textContent = `${rate.toFixed(3)}x`;
    rateEl.classList.toggle('shifted', Math.abs(rate - 1.0) > 0.001);

    const track = engine.tracks[engine.deckTrack[deck]];
    if (track && track.bpm) {
      const eff = track.bpm * engine.baseRate[deck];
      $(`bpm-${deck}`).textContent = Math.abs(engine.baseRate[deck] - 1) > 0.001
        ? `${eff.toFixed(1)} BPM (${track.bpm.toFixed(1)})`
        : `${track.bpm.toFixed(1)} BPM`;
    }
    const playBtn = $(`play-${deck}`);
    const playing = audioDeck.isPlaying();
    if (playBtn.dataset.state !== String(playing)) {
      // Inline SVG so the icon does not depend on which fonts the device has.
      playBtn.dataset.state = String(playing);
      playBtn.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
      playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    }
    playBtn.classList.toggle('playing', playing);
    playBtn.disabled = !audioDeck.loaded;
    $(`cue-${deck}`).disabled = !audioDeck.loaded;
    $(`sync-${deck}`).disabled = !audioDeck.loaded;
    if (engine._glide[deck] || engine.transition) syncTempoSlider(deck);

    renderWaveform(deck);
    updateLevelMeter(deck);
  }

  const countdown = $('transition-countdown');
  if (engine.autoMixing && engine.mixPlan) {
    const trans = engine.mixPlan.transitions[engine.queueIndex];
    const audioDeck = engine.audioDecks[engine.activeDeck];
    if (engine.transition) {
      const err = engine.transition.phaseErrorMs;
      const what = engine.transition.phase === 'fading' ? 'Blending' : 'Lining up beats';
      countdown.textContent = Number.isFinite(err) ? `${what}… beat offset ${Math.abs(err).toFixed(0)} ms` : `${what}…`;
    } else if (trans && audioDeck) {
      const remaining = (trans.fromStartPoint - audioDeck.getCurrentTime()) / (audioDeck.getPlaybackRate() || 1);
      countdown.textContent = remaining > 0 ? `Next transition in ${Math.ceil(remaining)}s` : 'Starting transition…';
    } else {
      countdown.textContent = 'Last track';
    }
  }
}
setInterval(uiTick, 50);

// ---------------------------------------------------------------------------
// Deck UI
// ---------------------------------------------------------------------------

function updateDeckUI(deck, videoId, track) {
  $(`title-${deck}`).textContent = trackTitle(videoId);
  $(`bpm-${deck}`).textContent = track && track.bpm ? `${track.bpm.toFixed(1)} BPM` : '-- BPM';
  const k = track && track.key;
  $(`key-${deck}`).textContent = k ? `${k.key}${k.mode === 'minor' ? 'm' : ''} (${k.camelot})` : '--';
  document.querySelectorAll(`#hotcues-${deck} .hotcue-btn`).forEach((b) => b.classList.remove('set'));
  syncTempoSlider(deck);
}

function syncTempoSlider(deck) {
  const id = `tempo-${deck}`;
  if (sliderHeld.has(id)) return;
  $(id).value = Math.max(-8, Math.min(8, (engine.baseRate[deck] - 1) * 100));
}

function flashBeat(deck, isDownbeat) {
  const node = $(`deck-${deck}`);
  if (!node) return;
  const cls = isDownbeat ? 'downbeat-flash' : 'beat-flash';
  node.classList.remove('beat-flash', 'downbeat-flash');
  // Force a reflow so the animation restarts on consecutive beats.
  void node.offsetWidth;
  node.classList.add(cls);
}

function deckPlay(deck) {
  engine.unlockAudio();
  engine.togglePlay(deck);
}

// Cue points live on the server, so they follow you to any browser. Saves of one track go out in order.
const cueSaves = {};
function saveCues(videoId, cues) {
  cueSaves[videoId] = (cueSaves[videoId] || Promise.resolve())
    .then(() => api(`/api/cues/${encodeURIComponent(videoId)}`, cues))
    .catch((err) => setStatus(`The cue point works now but could not be saved: ${err.message}`));
}

async function loadCues() {
  try {
    engine.savedCues = { ...(await api('/api/cues')).cues, ...engine.savedCues };
  } catch (err) {
    setStatus(`Saved cue points could not be loaded: ${err.message}`);
  }
}

/** Playlist cursor, moved with the controller's browse knob. */
let cursorId = null;
function moveCursor(steps) {
  if (!playlist.length || !steps) return;
  const at = playlist.findIndex((t) => t.id === cursorId);
  const next = Math.max(0, Math.min(playlist.length - 1, at < 0 ? 0 : at + steps));
  cursorId = playlist[next].id;
  for (const [id, r] of trackRows) r.row.classList.toggle('cursor', id === cursorId);
  trackRows.get(cursorId).row.scrollIntoView({ block: 'nearest' });
}

function handleMidiAppAction(action, deck, amount) {
  if (action === 'browse') moveCursor(amount);
  else if (action === 'load') {
    if (cursorId && trackRows.has(cursorId)) loadToDeck(deck, cursorId);
    else setStatus('Turn the browse knob to choose a track in the playlist, then press LOAD.');
  }
}

function deckCue(deck, event) {
  if (event && event.shiftKey) engine.cueDeck(deck);
  else engine.pressCue(deck);
}

function deckSync(deck) {
  if (!engine.syncDeck(deck)) setStatus('Sync needs an analyzed track on both decks.');
}

function deckHotcue(deck, num, event) {
  if (event && (event.shiftKey || event.altKey)) engine.clearHotcue(deck, num);
  else engine.hotcue(deck, num);
}

function setTempo(deck, percent) {
  const pct = parseFloat(percent) || 0;
  engine.setDeckTempo(deck, 1 + pct / 100);
  if (pct === 0) $(`tempo-${deck}`).value = 0;
}

async function loadToDeck(deck, videoId) {
  engine.unlockAudio();
  if (engine.autoMixing) {
    setStatus('Stop the auto-mix before loading decks by hand.');
    return;
  }
  if (!analysisData[videoId]) {
    setStatus('Analyze the track first.');
    return;
  }
  setStatus(`Loading "${trackTitle(videoId)}" on deck ${deck.toUpperCase()}…`);
  const ok = await engine.loadDeck(deck, videoId);
  if (ok) setStatus(`Deck ${deck.toUpperCase()} ready: ${trackTitle(videoId)}`);
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

function setStatus(text) {
  $('status-text').textContent = text;
}

function setProgress(pct) {
  $('progress-fill').style.width = `${Math.max(0, Math.min(100, pct))}%`;
}

// ---------------------------------------------------------------------------
// Playlist
// ---------------------------------------------------------------------------

function setPlaylist(videos) {
  playlist = videos.slice();
  trackStatus = {};
  for (const t of playlist) if (analysisData[t.id]) trackStatus[t.id] = { state: 'done', progress: 1, error: null };
  renderTrackList();
}

async function loadPlaylist() {
  const url = $('playlist-url').value.trim();
  if (!url) {
    setStatus('Paste a YouTube playlist URL first.');
    return;
  }
  setStatus('Loading playlist from YouTube…');
  $('load-btn').disabled = true;
  try {
    const data = await api('/api/playlist', { url });
    setPlaylist(data.videos);
    const more = data.truncated ? ' (first 100 shown)' : '';
    setStatus(`Loaded: ${data.title} — ${playlist.length} track${playlist.length === 1 ? '' : 's'}${more}. Click "Analyze All".`);
  } catch (err) {
    setStatus(`Error: ${err.message}`);
  } finally {
    $('load-btn').disabled = false;
  }
}

function loadDemo() {
  setPlaylist([
    { id: 'dQw4w9WgXcQ', title: 'Rick Astley - Never Gonna Give You Up', duration: 213 },
    { id: 'fJ9rUzIMcZQ', title: 'Queen - Bohemian Rhapsody', duration: 354 },
    { id: 'kJQP7kiw5Fk', title: 'Luis Fonsi - Despacito', duration: 282 },
    { id: 'JGwWNGJdvx8', title: 'Ed Sheeran - Shape of You', duration: 263 },
    { id: '09R8_2nJtjg', title: 'Maroon 5 - Sugar', duration: 235 },
  ]);
  setStatus('Demo playlist loaded (5 YouTube tracks). Click "Analyze All" to download and analyze them.');
}

async function loadOfflineDemo() {
  $('offline-btn').disabled = true;
  setStatus('Preparing synthetic demo tracks…');
  try {
    const data = await api('/api/demo', {});
    setPlaylist(data.playlist);
    const ok = await analyzeAll();
    if (ok) setStatus(`Offline demo ready! ${playlist.length} synthetic tracks analyzed. Hit AUTO MIX!`);
  } catch (err) {
    setStatus(`Error: ${err.message}`);
  } finally {
    $('offline-btn').disabled = false;
  }
}

function badgeFor(status, analyzed) {
  if (!status) return analyzed ? { cls: 'analyzed', text: 'OK' } : { cls: 'pending', text: '--' };
  switch (status.state) {
    case 'queued': return { cls: 'analyzing', text: 'queued' };
    case 'downloading': return { cls: 'analyzing', text: `↓ ${Math.round(Math.max(0, (status.progress - 0.02) / 0.58) * 100)}%` };
    case 'converting': return { cls: 'analyzing', text: 'convert' };
    case 'analyzing': return { cls: 'analyzing', text: 'analyze' };
    case 'done': return { cls: 'analyzed', text: 'OK' };
    case 'error': return { cls: 'failed', text: 'ERR', title: status.error ? status.error.message : 'Failed' };
    default: return { cls: 'pending', text: '--' };
  }
}

function renderTrackList() {
  const container = $('track-list');
  container.textContent = '';
  trackRows.clear();

  if (!playlist.length) {
    container.appendChild(el('div', 'track-empty', 'No playlist loaded. Paste a YouTube playlist URL above, or try the demos.'));
    return;
  }

  playlist.forEach((track, i) => {
    const row = el('div', 'track-item');
    row.dataset.id = track.id;
    row.onclick = () => selectTrackInList(track.id);

    const order = el('span', 'order', String(i + 1));
    let thumb;
    const isDemo = String(track.id).startsWith('demo_');
    if (isDemo) {
      thumb = el('div', 'demo-thumb', (track.title || '?')[0]);
    } else {
      thumb = document.createElement('img');
      thumb.alt = '';
      thumb.loading = 'lazy';
      thumb.src = track.thumbnail || `https://i.ytimg.com/vi/${encodeURIComponent(track.id)}/mqdefault.jpg`;
      thumb.onerror = () => { thumb.style.visibility = 'hidden'; };
    }
    const title = el('span', 'title', track.title || track.id);
    title.title = track.title || track.id;
    const bpm = el('span', 'bpm');
    const key = el('span', 'key');
    const genre = el('span', 'genre');
    const status = el('span', 'status');
    const badge = el('span', 'status-badge');
    status.appendChild(badge);

    const load = el('span', 'load-btns');
    const btnA = el('button', 'load-btn load-a', 'A');
    const btnB = el('button', 'load-btn load-b', 'B');
    btnA.type = 'button';
    btnB.type = 'button';
    btnA.title = 'Load on deck A';
    btnB.title = 'Load on deck B';
    btnA.onclick = (e) => { e.stopPropagation(); loadToDeck('a', track.id); };
    btnB.onclick = (e) => { e.stopPropagation(); loadToDeck('b', track.id); };
    load.append(btnA, btnB);

    row.append(order, thumb, title, bpm, key, genre, status, load);
    container.appendChild(row);
    trackRows.set(track.id, { row, bpm, key, genre, badge, btnA, btnB });
    updateTrackRow(track.id);
  });
  updateTrackListHighlights();
}

function updateTrackRow(id) {
  const r = trackRows.get(id);
  if (!r) return;
  const analysis = analysisData[id];
  r.bpm.textContent = analysis ? `${analysis.bpm.toFixed(1)} BPM` : '-- BPM';
  r.key.textContent = analysis && analysis.key ? analysis.key.camelot : '--';
  r.genre.textContent = (analysis && analysis.genre && analysis.genre.genre_hint) || '--';
  const b = badgeFor(trackStatus[id], !!analysis);
  r.badge.className = `status-badge ${b.cls}`;
  r.badge.textContent = b.text;
  r.badge.title = b.title || '';
  r.badge.onclick = b.title ? (e) => { e.stopPropagation(); setStatus(`${trackTitle(id)}: ${b.title}`); } : null;
  r.btnA.disabled = !analysis;
  r.btnB.disabled = !analysis;
  r.row.classList.toggle('failed', !!trackStatus[id] && trackStatus[id].state === 'error');
  r.row.classList.toggle('selected', id === selectedTrackId);
  r.row.classList.toggle('cursor', id === cursorId);
}

function updateTrackListHighlights() {
  for (const { row } of trackRows.values()) row.classList.remove('playing-a', 'playing-b', 'next');
  for (const deck of ['a', 'b']) {
    const id = engine.deckTrack[deck];
    const r = id && trackRows.get(id);
    if (!r) continue;
    const audible = engine.audioDecks[deck].isPlaying() || (engine.autoMixing && deck === engine.activeDeck);
    if (audible) r.row.classList.add(deck === 'a' ? 'playing-a' : 'playing-b');
  }
  if (engine.autoMixing) {
    const nextId = engine.queue[engine.queueIndex + 1];
    const r = nextId && trackRows.get(nextId);
    if (r && !r.row.classList.contains('playing-a') && !r.row.classList.contains('playing-b')) r.row.classList.add('next');
  }
}

function selectTrackInList(videoId) {
  if (!analysisData[videoId]) {
    const st = trackStatus[videoId];
    if (st && st.error) setStatus(`${trackTitle(videoId)}: ${st.error.message}`);
    return;
  }
  selectedTrackId = videoId;
  for (const [id] of trackRows) updateTrackRow(id);
  // Show the panel first: canvases cannot be measured while hidden.
  const panel = $('debug-panel');
  const wasHidden = panel.classList.contains('hidden');
  panel.classList.remove('hidden');
  $('debug-track-name').textContent = `— ${trackTitle(videoId)}`;
  debug.selectTrack(videoId);
  if (wasHidden) revealPanel(panel);
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

function applyJobState(job) {
  for (const t of job.tracks) {
    trackStatus[t.id] = { state: t.state, progress: t.progress, error: t.error };
    updateTrackRow(t.id);
  }
  setProgress(Math.max(3, job.progress * 100));
  const active = job.tracks.filter((t) => ['downloading', 'converting', 'analyzing'].includes(t.state)).length;
  setStatus(`Analyzing… ${job.done} of ${job.total} ready${job.failed ? `, ${job.failed} failed` : ''}${active ? ` (${active} in progress)` : ''}`);
}

async function fetchAnalyses(ids) {
  for (let i = 0; i < ids.length; i += 25) {
    const data = await api('/api/analyses', { ids: ids.slice(i, i + 25) });
    for (const track of data.tracks) {
      analysisData[track.video_id] = track;
      engine.setTrackData(track.video_id, track);
      updateTrackRow(track.video_id);
    }
  }
}

function describeFailures() {
  const failed = playlist.filter((t) => trackStatus[t.id] && trackStatus[t.id].state === 'error');
  if (!failed.length) return '';
  const first = trackStatus[failed[0].id].error;
  const sameReason = failed.every((t) => trackStatus[t.id].error && trackStatus[t.id].error.code === (first && first.code));
  const reason = first ? first.message : 'unknown error';
  return sameReason ? `${failed.length} failed: ${reason}` : `${failed.length} failed (click a red badge for the reason; first: ${reason})`;
}

/** @returns {Promise<boolean>} true when a mix plan is ready */
async function analyzeAll() {
  if (!playlist.length) {
    setStatus('Load a playlist first.');
    return false;
  }
  if (analysisRunning) return false;
  analysisRunning = true;
  $('analyze-btn').disabled = true;
  setProgress(3);
  setStatus(`Analyzing ${playlist.length} tracks…`);

  try {
    let job = await api('/api/analyze', { videoIds: playlist.map((t) => t.id) });
    const jobId = job.jobId;
    for (;;) {
      applyJobState(job);
      const ready = job.tracks.filter((t) => t.state === 'done' && !analysisData[t.id]).map((t) => t.id);
      if (ready.length) await fetchAnalyses(ready);
      if (job.status === 'finished') break;
      await sleep(1000);
      job = await api(`/api/analyze/${jobId}`);
    }

    const ok = await buildMixPlan();
    setProgress(100);
    setTimeout(() => setProgress(0), 1500);
    return ok;
  } catch (err) {
    setStatus(`Error: ${err.message}`);
    setProgress(0);
    return false;
  } finally {
    analysisRunning = false;
    $('analyze-btn').disabled = false;
  }
}

function applyPlan(plan) {
  engine.setMixPlan(plan);
  // Planned order first, anything that could not be analyzed after it.
  const byId = new Map(playlist.map((t) => [t.id, t]));
  const ordered = plan.order.map((id) => byId.get(id)).filter(Boolean);
  const rest = playlist.filter((t) => !plan.order.includes(t.id));
  playlist = [...ordered, ...rest];
  renderTrackList();
  debug.renderTransitions(plan, analysisData, trackTitle);
}

async function buildMixPlan() {
  const ids = playlist.map((t) => t.id).filter((id) => analysisData[id]);
  const failures = describeFailures();
  if (ids.length < 2) {
    setStatus(failures
      ? `Could not prepare a mix — ${failures}`
      : 'Need at least 2 analyzed tracks to create a mix plan.');
    return false;
  }
  const plan = await api('/api/mixplan', { videoIds: ids });
  if (engine.autoMixing) {
    pendingPlan = plan;
    setStatus(`New mix plan ready (${ids.length} tracks). It will be used when the current mix stops.`);
    return true;
  }
  applyPlan(plan);
  setStatus(`Ready to mix! ${ids.length} of ${playlist.length} tracks analyzed.${failures ? ` ${failures}` : ''} Hit AUTO MIX.`);
  return true;
}

// ---------------------------------------------------------------------------
// Mixer controls
// ---------------------------------------------------------------------------

function setVolume(deck, value) {
  engine.setDeckVolume(deck, parseFloat(value));
}

function setCrossfade(value) {
  engine.setCrossfade(parseFloat(value));
}

function setMaster(value) {
  engine.setMasterVolume(parseFloat(value));
}

const SOUND_TEXT = {
  idle: 'Sound: nothing playing',
  ok: 'Sound: playing. If you hear nothing, check this device\u2019s volume, output and tab mute.',
  blocked: 'Your browser is holding the sound back. Click here to turn it on.',
  master: 'Silent: the Master volume is at 0.',
  crossfader: 'Silent: the crossfader is fully on the other deck.',
  'volume-a': 'Silent: deck A\u2019s volume is at 0.',
  'volume-b': 'Silent: deck B\u2019s volume is at 0.',
  source: 'The track is playing but this browser delivers no sound from it. Try Chrome or Edge, and tell the developer which browser this is.',
};

function showSoundState({ peak, state }) {
  $('output-fill').style.width = `${Math.min(100, peak * 100)}%`;
  const btn = $('sound-state');
  if (btn.dataset.state === state) return;
  btn.dataset.state = state;
  btn.textContent = SOUND_TEXT[state];
  if (state !== 'ok' && state !== 'idle') {
    debug.log({ time: new Date().toISOString(), type: 'warn', message: `No sound: ${state} (audio engine ${engine.audioContext.state}, ${navigator.userAgent})` });
  }
}

function toggleKeyLock() {
  engine.setKeyLock(!engine.keyLock);
  try { localStorage.setItem('ytdj-keylock', engine.keyLock ? '1' : '0'); } catch { /* storage unavailable */ }
  setStatus(engine.keyLock
    ? 'Key lock on: tracks keep their pitch while their tempo is matched.'
    : 'Key lock off: pitch follows tempo (like a turntable) and beats line up most tightly.');
}

function setEQ(deck, band, value) {
  const v = parseFloat(value);
  engine.setEQ(deck, band, v / 100); // slider 0-200 → 0.0-2.0
  if (v === 100) $(`eq-${band}-${deck}`).value = 100;
}

async function startAutoMix() {
  engine.unlockAudio();
  if (engine.autoMixing) {
    engine.stopAutoMix();
    return;
  }
  if (!engine.mixPlan || engine.queue.length < 2) {
    setStatus('Load a playlist and click "Analyze All" first (at least 2 analyzed tracks are needed).');
    return;
  }
  await engine.startAutoMix();
}

function triggerTransition() {
  engine.unlockAudio();
  if (!engine.triggerTransition()) {
    setStatus(engine.autoMixing
      ? 'The next track is still loading — try again in a moment.'
      : 'Start AUTO MIX, or load a track on both decks, to use TRANSITION NOW.');
  }
}

function stopMix() {
  if (engine.autoMixing) {
    engine.stopAutoMix();
    setStatus('Mix stopped.');
  } else {
    engine.pauseDeck('a');
    engine.pauseDeck('b');
  }
}

// Track which sliders are being dragged so engine events don't fight the user's hand.
document.addEventListener('pointerdown', (e) => {
  if (e.target && e.target.matches && e.target.matches('input[type="range"]')) sliderHeld.add(e.target.id);
}, true);
for (const type of ['pointerup', 'pointercancel', 'blur']) {
  window.addEventListener(type, () => sliderHeld.clear(), true);
}

// ---------------------------------------------------------------------------
// Debug panel
// ---------------------------------------------------------------------------

/** Bring a panel that was just opened into view (it may be off-screen). */
function revealPanel(panel) {
  if (panel.scrollIntoView) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function toggleDebug() {
  const panel = $('debug-panel');
  panel.classList.toggle('hidden');
  if (!panel.classList.contains('hidden')) {
    debug.refresh();
    if (!$('debug-system').classList.contains('hidden')) refreshSystemInfo();
    revealPanel(panel);
  }
}

function showDebugTab(tab, button) {
  document.querySelectorAll('.debug-section').forEach((s) => s.classList.add('hidden'));
  document.querySelectorAll('.debug-tab').forEach((b) => b.classList.remove('active'));
  const section = $(`debug-${tab}`);
  if (section) section.classList.remove('hidden');
  const btn = button || document.querySelector(`.debug-tab[data-tab="${tab}"]`);
  if (btn) btn.classList.add('active');
  debug.refresh(); // canvases can only be drawn while visible
  if (tab === 'system') refreshSystemInfo();
}

function clearMixLog() {
  debug.clearLog();
}

function exportMixLog() {
  debug.exportLog();
}

async function refreshSystemInfo() {
  const box = $('system-info');
  try {
    const h = await api('/api/health');
    box.textContent = '';
    const row = (label, value, ok) => {
      const line = el('div', `system-row ${ok === true ? 'ok' : ok === false ? 'bad' : ''}`);
      line.append(el('span', 'system-label', label), el('span', 'system-value', value));
      box.appendChild(line);
    };
    row('yt-dlp', h.ytdlp.state === 'ready' ? `${h.ytdlp.version} (${h.ytdlp.source})` : (h.ytdlp.error || h.ytdlp.state), h.ytdlp.state === 'ready');
    row('JavaScript runtime for yt-dlp', h.ytdlp.js_runtime, true);
    row('ffmpeg', h.ffmpeg.available ? `${h.ffmpeg.version} (${h.ffmpeg.source})` : (h.ffmpeg.error || 'missing'), h.ffmpeg.available);
    row('YouTube cookies', h.ytdlp.cookies ? 'configured' : 'not configured');
    row('Proxy', h.ytdlp.proxy ? 'configured' : 'not configured');
    row('Server', `${h.platform}, Node ${h.node}, up ${Math.round(h.uptime_s / 60)} min${h.commit ? `, build ${h.commit.slice(0, 7)}` : ''}${h.branch ? ` (${h.branch})` : ''}`);
    row('Cache', `${h.cache.cached_tracks} tracks, ${h.cache.cache_mb} MB`);
    row('Limits', `${h.limits.max_playlist_items} tracks per playlist, ${h.limits.max_track_minutes} min per track`);
    return h;
  } catch (err) {
    box.textContent = `Could not read server status: ${err.message}`;
    return null;
  }
}

async function runYouTubeCheck() {
  const out = $('system-probe');
  const btn = $('yt-check-btn');
  btn.disabled = true;
  out.textContent = 'Asking the server to fetch a public YouTube video (no download)…';
  try {
    const r = await api('/api/diagnostics/youtube?force=1');
    const lines = [r.ok ? `OK — ${r.message}` : `FAILED [${r.code}] — ${r.message}`];
    if (r.detail) lines.push('', `yt-dlp said: ${r.detail}`);
    if (r.log && r.log.length) lines.push('', ...r.log);
    lines.push('', `(${r.ms} ms)`);
    out.textContent = lines.join('\n');
    out.className = r.ok ? 'ok' : 'bad';
  } catch (err) {
    out.textContent = `Check failed: ${err.message}`;
    out.className = 'bad';
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// MIDI
// ---------------------------------------------------------------------------

function describeMidiState() {
  const support = $('midi-support');
  const badge = $('midi-badge');
  const mc = midiController;
  const names = mc ? mc.getDeviceNames() : [];
  badge.classList.toggle('connected', names.length > 0);
  badge.title = names.length ? `MIDI controller: ${names.join(', ')}` : 'MIDI controller: not connected';
  $('midi-device-name').textContent = names.length ? names.join(', ') : 'Not connected';
  if (!mc) return;
  if (mc.state === 'unsupported') {
    support.textContent = 'This browser does not support Web MIDI (Safari and all iPhone/iPad browsers do not). Open this page in Chrome, Edge or Opera on a computer to use a controller.';
  } else if (mc.state === 'denied') {
    support.textContent = 'MIDI access was blocked. Allow MIDI for this site in the browser\'s site settings, then press "Connect MIDI".';
  } else if (mc.state === 'insecure') {
    support.textContent = 'Web MIDI only works on https:// pages (or localhost).';
  } else if (!names.length) {
    support.textContent = 'No MIDI device detected. Plug the controller in with its USB cable, close other DJ software that may be using it, then press "Connect MIDI". (The Hercules DJControl Mix Ultra must be connected by USB — browsers cannot use its Bluetooth mode directly.)';
  } else {
    support.textContent = `Connected. ${mc.profileName ? `Using the built-in mapping for ${mc.profileName}; ` : ''}use MIDI Learn to change any control.`;
  }
}

async function initMIDI() {
  midiController = new MIDIController(engine);
  midiController.onDevicesChanged = () => {
    describeMidiState();
    updateMidiMappingDisplay();
  };
  midiController.onMIDIMessage = (msg) => {
    const node = $('midi-last-msg');
    if (!node || $('midi-panel').classList.contains('hidden')) return;
    const kind = msg.type === 0xb0 ? 'CC' : msg.type === 0x90 ? 'Note on' : msg.type === 0x80 ? 'Note off' : `0x${msg.type.toString(16)}`;
    node.textContent = `Last message: channel ${msg.channel + 1}, ${kind} ${msg.data1}, value ${msg.data2}${msg.action ? ` → ${msg.action}` : ' (not mapped)'}`;
  };
  midiController.onAppAction = handleMidiAppAction;
  let waiting = false;
  midiController.onPickup = ({ control, deck, inControl, direction }) => {
    if (!inControl) {
      const what = control === 'pitch' ? `deck ${deck.toUpperCase()}'s tempo fader` : 'the crossfader';
      const where = control === 'pitch' ? `towards ${((engine.baseRate[deck] - 1) * 100).toFixed(1)}%` : `towards deck ${engine.crossfadeValue > 50 ? 'B' : 'A'}`;
      setStatus(`Move ${what} ${where} to take control. The software changed it, and this avoids a jump.`);
    } else if (waiting) setStatus('Fader is in control again.');
    waiting = !inControl;
  };
  midiController.onLearnComplete = (key, target) => {
    $('midi-learn-status').textContent = `Mapped ${formatMidiKey(key)} → ${target.action}${target.deck ? ` (deck ${target.deck.toUpperCase()})` : ''}`;
    document.querySelectorAll('.midi-learn-btn.learning').forEach((b) => b.classList.remove('learning'));
    updateMidiMappingDisplay();
  };
  midiController.onLog = (message) => debug.log({ time: new Date().toISOString(), type: 'info', message: `MIDI: ${message}` });
  buildMidiLearnGrid();
  $('midi-invert-pitch').checked = !!midiController.getOption('invertPitch');
  await midiController.init();
  describeMidiState();
  updateMidiMappingDisplay();
}

async function connectMidi() {
  if (!midiController) return;
  await midiController.init();
  describeMidiState();
  updateMidiMappingDisplay();
}

function toggleMidiPanel() {
  const panel = $('midi-panel');
  panel.classList.toggle('hidden');
  describeMidiState();
  if (!panel.classList.contains('hidden')) revealPanel(panel);
}

function setMidiOption(name, value) {
  if (midiController) midiController.setOption(name, value);
}

function buildMidiLearnGrid() {
  const grid = $('midi-learn-grid');
  if (!grid) return;
  grid.textContent = '';
  const add = (label, target) => {
    const btn = el('button', 'midi-learn-btn', label);
    btn.type = 'button';
    btn.onclick = () => {
      const already = btn.classList.contains('learning');
      document.querySelectorAll('.midi-learn-btn.learning').forEach((b) => b.classList.remove('learning'));
      if (already) {
        midiController.cancelLearn();
        $('midi-learn-status').textContent = '';
        return;
      }
      btn.classList.add('learning');
      midiController.startLearn(target);
      $('midi-learn-status').textContent = `Now move the control for: ${label}`;
    };
    grid.appendChild(btn);
  };
  for (const a of MIDIController.getActions()) {
    if (a.perDeck) {
      add(`${a.label} (A)`, { action: a.action, deck: 'a' });
      add(`${a.label} (B)`, { action: a.action, deck: 'b' });
    } else {
      add(a.label, { action: a.action });
    }
  }
}

function formatMidiKey(key) {
  const [ch, type, num] = key.split(':');
  return `Ch ${Number(ch) + 1} ${type === 'cc' ? 'CC' : 'Note'} ${num}`;
}

function updateMidiMappingDisplay() {
  const list = $('midi-mapping-list');
  if (!list || !midiController) return;
  list.textContent = '';
  const entries = Object.entries(midiController.getMapping());
  if (!entries.length) {
    list.appendChild(el('p', null, 'No controls are mapped yet. Connect a controller or use MIDI Learn above.'));
    return;
  }
  const labels = new Map(MIDIController.getActions().map((a) => [a.action, a.label]));
  for (let n = 1; n <= 8; n++) labels.set(`hotcue_clear${n}`, `Clear Hot Cue ${n}`);
  for (const [key, val] of entries) {
    const row = el('div', `midi-mapping-entry${val.learned ? ' learned' : ''}`);
    row.append(
      el('code', null, formatMidiKey(key)),
      el('strong', null, `${labels.get(val.action) || val.action}${val.deck ? ` (Deck ${val.deck.toUpperCase()})` : ''}`),
    );
    if (val.learned) row.appendChild(el('span', 'midi-learned-tag', 'learned'));
    list.appendChild(row);
  }
}

function clearMidiMapping() {
  if (!midiController) return;
  midiController.clearMapping();
  $('midi-learn-status').textContent = 'Learned mappings cleared; built-in defaults restored.';
  updateMidiMappingDisplay();
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

function startApp() {
  if (startApp.done) return;
  startApp.done = true;
  initWaveformCanvases();
  renderTrackList();
  try {
    if (localStorage.getItem('ytdj-keylock') === '0') engine.setKeyLock(false);
  } catch { /* storage unavailable */ }
  $('keylock-btn').classList.toggle('active', engine.keyLock);
  loadYouTubeApi();
  loadCues();
  initMIDI();
  refreshSystemInfo().then((h) => {
    if (!h) return;
    if (!h.ffmpeg.available) setStatus(`Server problem: ffmpeg is missing (${h.ffmpeg.error}). Tracks cannot be prepared.`);
    else if (h.ytdlp.state === 'missing') setStatus(`Server problem: ${h.ytdlp.error}. Only the Offline Demo will work.`);
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startApp);
else startApp();
