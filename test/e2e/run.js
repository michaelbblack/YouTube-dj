#!/usr/bin/env node
'use strict';

/**
 * Browser end-to-end tests (headless Chromium via Playwright).
 *
 *   node test/e2e/run.js            # all scenarios
 *   node test/e2e/run.js mix midi   # only the named ones
 *
 * Playwright is not a dependency of the app; install it separately
 * (`npm i -D playwright && npx playwright install chromium`) to run these.
 *
 * Two servers are started on spare ports:
 *   - "demo":    real tools, used for the synthetic Offline Demo
 *   - "youtube": YTDLP_PATH points at test/fixtures/fake-yt-dlp.js, which
 *                behaves like yt-dlp against a small fake YouTube
 */

const path = require('path');
const { chromium } = require('playwright');
const {
  ROOT, sleep, startServer, Report, watchErrors, waitForStatus, canvasInk,
  installAudioTaps, tapOnsets, onsetOffsets, median,
} = require('./helpers');

const only = process.argv.slice(2);
const wants = (name) => !only.length || only.includes(name);
const report = new Report();
const SHOTS = process.env.E2E_SCREENSHOTS || null;

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

function engineState(page) {
  return page.evaluate(() => engine.getState());
}

async function openApp(browser, base, opts = {}) {
  const context = await browser.newContext({ viewport: opts.viewport || { width: 1280, height: 900 }, ...opts.context });
  const page = await context.newPage();
  if (opts.init) await page.addInitScript(opts.init);
  const errors = watchErrors(page);
  await page.goto(base, { waitUntil: 'load' });
  await page.waitForFunction(() => typeof engine !== 'undefined' && !!engine.audioDecks.a);
  return { context, page, errors };
}

async function loadOfflineDemo(page) {
  await page.click('#offline-btn');
  return waitForStatus(page, /Offline demo ready|Error|Could not/);
}

// ---------------------------------------------------------------------------
// Scenario: full offline mix with measured beat alignment
// ---------------------------------------------------------------------------

async function scenarioMix(browser, demo) {
  report.start('Offline demo: analysis, auto-mix, beat-matched transitions');
  const { context, page, errors } = await openApp(browser, demo.base);

  const status = await loadOfflineDemo(page);
  report.ok(/Offline demo ready/.test(status), 'offline demo analyzes and plans a mix', status);

  const rows = await page.evaluate(() => [...document.querySelectorAll('.track-item')].map((r) => ({
    title: r.querySelector('.title').textContent,
    bpm: r.querySelector('.bpm').textContent,
    key: r.querySelector('.key').textContent,
    badge: r.querySelector('.status-badge').textContent,
  })));
  report.ok(rows.length === 5 && rows.every((r) => r.badge === 'OK'), 'all 5 tracks show OK', rows.map((r) => r.badge).join(','));
  const truth = { 'Neon Pulse': [128, '5A'], 'Midnight Groove': [124, '6A'], 'Solar Flare': [132, '10B'], 'Deep Current': [120, '8A'], 'Crystal Rain': [126, '9A'] };
  const wrong = rows.filter((r) => Math.abs(parseFloat(r.bpm) - truth[r.title][0]) > 0.05 || r.key !== truth[r.title][1]);
  report.ok(wrong.length === 0, 'detected BPM and key match how each track was synthesized', rows.map((r) => `${r.bpm.replace(' BPM', '')}/${r.key}`).join(' '));

  const plan = await page.evaluate(() => engine.mixPlan);
  report.ok(plan.transitions.every((t) => t.sync), 'every planned transition is a beat-matched blend', plan.transitions.map((t) => t.type).join(','));

  await installAudioTaps(page);
  await page.click('#automix-btn');
  await page.waitForFunction(() => engine.getState().decks.a.playing && engine.nextReady, null, { timeout: 20000 });
  await sleep(1500);
  let st = await engineState(page);
  report.ok(st.audioContext === 'running', 'AudioContext is running after the click');
  report.ok(st.decks.a.playing && st.decks.a.time > 1, 'deck A is playing', `t=${st.decks.a.time.toFixed(2)}s`);
  report.ok(st.decks.a.gain > 0.99 && st.decks.b.gain < 0.01, 'crossfader starts fully on deck A');
  report.ok(await page.evaluate(() => document.querySelector('.track-item.playing-a') !== null && document.querySelector('.track-item.next') !== null),
    'playlist highlights the playing and the next track');

  // Is sound actually reaching the mixer? Sample the level meter for a moment.
  let peak = 0;
  for (let i = 0; i < 30; i++) {
    peak = Math.max(peak, await page.evaluate(() => engine.audioDecks.a.getRMSLevel()));
    await sleep(37);
  }
  report.ok(peak > 0.05, 'audio signal is present on deck A', `peak RMS ${peak.toFixed(3)}`);

  const transitions = plan.transitions.length;
  for (let i = 0; i < transitions; i++) {
    const tr = plan.transitions[i];
    const fromDeck = (await engineState(page)).activeDeck;
    // In real use minutes pass between transitions: let the playing track
    // settle back to its own tempo before skipping ahead.
    await page.waitForFunction((d) => Math.abs(engine.getState().decks[d].playbackRate - 1) < 0.0005, fromDeck, { timeout: 20000 });
    // Skip ahead to shortly before the transition starts.
    await page.evaluate(({ deck, t }) => engine.seekDeck(deck, t), { deck: fromDeck, t: tr.fromStartPoint - 7 });
    await page.waitForFunction(() => engine.getState().transitionPhase === 'fading', null, { timeout: 25000 });
    const fadeStart = await page.evaluate(() => engine.audioContext.currentTime);
    await sleep(600);
    const disabled = await page.evaluate(() => document.getElementById('crossfader').disabled);
    await page.waitForFunction((qi) => engine.getState().queueIndex === qi && !engine.getState().transitioning, i + 1, { timeout: 30000 });
    const fadeEnd = await page.evaluate(() => engine.audioContext.currentTime);
    st = await engineState(page);
    const stats = st.lastTransitionStats;

    // Independent check from the audio: distance between the two decks' kick
    // drums over the audible part of the blend.
    const a = await tapOnsets(page, 'a', fadeStart + 0.2, fadeEnd - 0.3);
    const b = await tapOnsets(page, 'b', fadeStart + 0.2, fadeEnd - 0.3);
    const offs = onsetOffsets(a, b).filter((v) => Math.abs(v) < 200);
    const med = median(offs.map(Math.abs));
    const worst = offs.length ? Math.max(...offs.map(Math.abs)) : NaN;

    report.info(`transition ${i + 1}: ${tr.from} → ${tr.to} (${tr.technique}); engine: start ${stats.initialErrorMs.toFixed(1)} ms, settled max ${stats.settledMaxErrorMs.toFixed(1)} ms, stretch compensation ${stats.stretchCompensationMs.toFixed(1)} ms; ` +
      `measured from audio: ${offs.length} kick pairs, median ${med.toFixed(1)} ms, worst ${worst.toFixed(1)} ms`);
    if (!report.ok(stats && stats.settledMeanErrorMs < 10, `transition ${i + 1}: phase lock settles (mean error under 10 ms)`, `${stats.settledMeanErrorMs.toFixed(1)} ms`) || stats.settledMaxErrorMs > 20) {
      report.info(`phase trace [ms since fade start, error ms]: ${stats.trace.map((x) => x.join(':')).join(' ')}`);
    }
    report.ok(offs.length >= 3 && med < 15, `transition ${i + 1}: kicks of both decks coincide in the audio (median under 15 ms)`, `median ${med.toFixed(1)} ms over ${offs.length} pairs`);
    report.ok(disabled, `transition ${i + 1}: crossfader is locked while the automatic fade runs`);
    report.ok(st.activeDeck !== fromDeck && st.decks[fromDeck].playing === false, `transition ${i + 1}: outgoing deck stopped, other deck is live`);
    const expectCf = st.activeDeck === 'b' ? 100 : 0;
    report.ok(Math.abs(st.crossfade - expectCf) < 0.01 && st.decks[st.activeDeck].gain > 0.99, `transition ${i + 1}: crossfader ends fully on deck ${st.activeDeck.toUpperCase()}`);
    if (i === 0) {
      await shot(page, 'mix-after-first-transition');
      report.ok(Math.abs(st.decks[st.activeDeck].playbackRate - 1) > 0.02, 'incoming track was tempo-matched for the blend', `rate ${st.decks[st.activeDeck].playbackRate.toFixed(4)}`);
      // Tempo returns to the track's own speed after the blend.
      await page.waitForFunction((d) => Math.abs(engine.getState().decks[d].playbackRate - 1) < 0.0005, st.activeDeck, { timeout: 15000 }).then(
        () => report.ok(true, 'incoming track glides back to its own tempo after the blend'),
        () => report.ok(false, 'incoming track glides back to its own tempo after the blend'));
    }
    if (i < transitions - 1) {
      await page.waitForFunction(() => engine.nextReady, null, { timeout: 20000 });
    }
  }

  // Let the final track run out.
  st = await engineState(page);
  await page.evaluate(({ deck }) => engine.seekDeck(deck, engine.audioDecks[deck].getDuration() - 2), { deck: st.activeDeck });
  const endStatus = await waitForStatus(page, /Mix complete/, 20000).catch(() => null);
  st = await engineState(page);
  report.ok(!!endStatus && !st.autoMixing, 'mix finishes cleanly after the last track', endStatus || 'no "Mix complete" status');
  report.ok(await page.evaluate(() => document.getElementById('automix-btn').textContent) === 'AUTO MIX', 'AUTO MIX button resets');
  report.ok(errors.length === 0, 'no JavaScript errors', errors.join(' | ') || 'none');
  await context.close();
}

// ---------------------------------------------------------------------------
// Scenario: the YouTube path (playlist → download → analyze → mix), with a
// stand-in for yt-dlp so it runs anywhere
// ---------------------------------------------------------------------------

async function scenarioYouTube(browser, yt) {
  report.start('YouTube playlist: load, analyze with progress and errors, debug panel, mix');
  const { context, page, errors } = await openApp(browser, yt.base);

  // Nothing analyzed yet: the mix buttons must explain themselves, not fail silently.
  await page.click('#automix-btn');
  report.ok(/Analyze All/.test(await page.textContent('#status-text')), 'AUTO MIX without a plan tells the user what to do', await page.textContent('#status-text'));
  await page.click('#analyze-btn');
  report.ok(/Load a playlist/.test(await page.textContent('#status-text')), 'Analyze without a playlist tells the user what to do');

  await page.fill('#playlist-url', 'https://evil.example.com/playlist?list=1');
  await page.click('#load-btn');
  let status = await waitForStatus(page, /Only YouTube|Error/);
  report.ok(/Only YouTube links/.test(status), 'non-YouTube URLs are rejected with a clear message', status);

  await page.fill('#playlist-url', 'https://www.youtube.com/playlist?list=PLgDd2xTZI2FmrilKzSNJlWBpOKmJUfZCk');
  await page.click('#load-btn');
  status = await waitForStatus(page, /Loaded:|Error/);
  report.ok(/Loaded: Test Playlist — 5 tracks/.test(status), 'playlist loads (private entries are dropped)', status);

  const title = await page.evaluate(() => {
    const row = document.querySelector('.track-item');
    return { text: row.querySelector('.title').textContent, injected: row.querySelectorAll('.title *').length, attr: row.querySelector('.title').title };
  });
  report.ok(title.text === 'First "Quoted" <Track> & Co' && title.injected === 0 && title.attr === title.text,
    'titles with quotes, angle brackets and ampersands render as plain text', title.text);

  // Watch the per-track badges while the job runs.
  const seen = new Set();
  await page.exposeFunction('__noteBadge', (t) => { seen.add(t.replace(/\d+%/, 'N%')); });
  await page.evaluate(() => {
    new MutationObserver(() => {
      document.querySelectorAll('.status-badge').forEach((b) => window.__noteBadge(b.textContent));
    }).observe(document.getElementById('track-list'), { subtree: true, childList: true, characterData: true });
  });
  await page.click('#analyze-btn');
  status = await waitForStatus(page, /Ready to mix|Could not prepare|Error:/, 120000);
  report.ok(/Ready to mix! 4 of 5 tracks analyzed/.test(status), 'analysis completes for the 4 downloadable tracks', status);
  report.ok(/1 failed/.test(status) && /not a bot/.test(status), 'the status line says why a track failed', status.slice(0, 140));
  const intermediate = [...seen].filter((t) => !['OK', 'ERR', '--'].includes(t));
  report.ok(intermediate.length >= 2, 'badges show per-track progress while working', [...seen].join(' '));

  const rows = await page.evaluate(() => [...document.querySelectorAll('.track-item')].map((r) => ({
    title: r.querySelector('.title').textContent,
    bpm: r.querySelector('.bpm').textContent,
    badge: r.querySelector('.status-badge').textContent,
    tip: r.querySelector('.status-badge').title,
    loadEnabled: !r.querySelector('.load-a').disabled,
  })));
  const failed = rows.filter((r) => r.badge === 'ERR');
  report.ok(failed.length === 1 && failed[0].title === 'Blocked Track' && /not a bot/.test(failed[0].tip) && !failed[0].loadEnabled,
    'the blocked track is marked ERR with the reason and cannot be loaded', failed.map((r) => r.title).join(','));
  report.ok(rows.filter((r) => r.badge === 'OK').length === 4 && rows[rows.length - 1].badge === 'ERR', 'analyzed tracks are ordered for the mix, failed track last');
  const bpms = rows.filter((r) => r.badge === 'OK').map((r) => parseFloat(r.bpm)).sort((x, y) => x - y);
  report.ok(JSON.stringify(bpms) === JSON.stringify([122, 124, 125, 127]), 'BPM detected through the m4a/webm → AAC pipeline', bpms.join(', '));
  await page.click('.status-badge.failed');
  report.ok(/Blocked Track: .*not a bot/.test(await page.textContent('#status-text')), 'clicking a red badge shows the full reason');

  // ---- Debug panel ----
  await page.locator('.track-item').first().click();
  await sleep(300);
  report.ok(await page.evaluate(() => !document.getElementById('debug-panel').classList.contains('hidden')), 'clicking a track opens the debug panel');
  report.ok((await canvasInk(page, 'bpm-canvas')) > 0.005, 'BPM analysis chart is drawn on first click');
  report.ok(/Final BPM: \d+/.test(await page.textContent('#bpm-details')), 'BPM details are filled in');
  await page.click('.debug-tab[data-tab="beats"]');
  await sleep(200);
  report.ok((await canvasInk(page, 'beat-canvas')) > 0.005, 'beat grid is drawn when its tab is opened');
  report.ok(/Beats: \d+ tracked/.test(await page.textContent('#beat-details')), 'beat details are filled in');
  await page.click('.debug-tab[data-tab="energy"]');
  await sleep(200);
  report.ok((await canvasInk(page, 'energy-canvas')) > 0.005, 'energy map is drawn when its tab is opened');
  await page.click('.debug-tab[data-tab="transitions"]');
  const cards = await page.evaluate(() => [...document.querySelectorAll('.transition-card h4')].map((h) => h.textContent));
  report.ok(cards.length === 3 && cards.every((c) => /Track/.test(c)), 'transition cards list the plan with track titles', cards[0]);
  await page.click('.debug-tab[data-tab="system"]');
  await page.waitForFunction(() => document.querySelectorAll('#system-info .system-row').length >= 5);
  const sys = await page.textContent('#system-info');
  report.ok(/yt-dlp/.test(sys) && /ffmpeg/.test(sys) && /JavaScript runtime/.test(sys), 'System tab shows the server tools');
  await page.click('#yt-check-btn');
  await page.waitForFunction(() => /OK|FAILED|failed/.test(document.getElementById('system-probe').textContent), null, { timeout: 30000 });
  report.ok(/^OK/.test(await page.textContent('#system-probe')), 'the YouTube access check reports its result', (await page.textContent('#system-probe')).split('\n')[0]);
  await shot(page, 'youtube-debug-system');

  // ---- Mix with AAC audio, manual transition, stop ----
  await page.click('.debug-tab[data-tab="beats"]');
  await page.click('#automix-btn');
  await page.waitForFunction(() => engine.getState().decks.a.playing && engine.nextReady, null, { timeout: 20000 });
  await sleep(2500);
  let st = await engineState(page);
  report.ok(st.decks.a.playing && st.decks.a.time > 1.5 && st.decks.a.duration > 20, 'AAC (.m4a) audio plays through the deck', `t=${st.decks.a.time.toFixed(1)}s of ${st.decks.a.duration.toFixed(1)}s`);
  let peak = 0;
  for (let i = 0; i < 30; i++) { peak = Math.max(peak, await page.evaluate(() => engine.audioDecks.a.getRMSLevel())); await sleep(37); }
  report.ok(peak > 0.05, 'audio signal is present', `peak RMS ${peak.toFixed(3)}`);
  // The beat-grid playhead follows the deck that plays the selected track.
  const selectedOnDeck = await page.evaluate(() => engine.deckTrack.a === selectedTrackId || engine.deckTrack.b === selectedTrackId);
  if (selectedOnDeck) {
    const x1 = await page.evaluate(() => debug._lastPlayheadX);
    await sleep(1500);
    const x2 = await page.evaluate(() => debug._lastPlayheadX);
    report.ok(x1 >= 0 && x2 > x1, 'beat-grid playhead moves with the audio', `${x1} → ${x2}`);
  }

  await page.click('#transition-btn');
  report.ok((await engineState(page)).transitioning, 'TRANSITION NOW starts a transition immediately');
  await page.waitForFunction(() => engine.getState().queueIndex === 1 && !engine.getState().transitioning, null, { timeout: 40000 });
  st = await engineState(page);
  report.ok(st.activeDeck === 'b' && st.decks.b.playing && !st.decks.a.playing, 'manual transition completes on deck B');
  report.ok(st.lastTransitionStats && st.lastTransitionStats.settledMeanErrorMs < 12, 'beats stayed locked during the manual transition', st.lastTransitionStats ? `${st.lastTransitionStats.settledMeanErrorMs.toFixed(1)} ms mean` : 'no stats');

  await page.click('#stop-btn');
  st = await engineState(page);
  report.ok(!st.autoMixing && !st.decks.a.playing && !st.decks.b.playing, 'STOP halts the mix and both decks');
  report.ok(await page.textContent('#automix-btn') === 'AUTO MIX', 'AUTO MIX button resets after STOP');

  // Mix log has content and can be cleared.
  await page.click('.debug-tab[data-tab="mix-log"]');
  const logLines = await page.evaluate(() => document.querySelectorAll('#mix-log .log-entry').length);
  report.ok(logLines > 5, 'mix log records engine events', `${logLines} lines`);
  const download = page.waitForEvent('download', { timeout: 5000 }).catch(() => null);
  await page.click('#debug-mix-log button:nth-of-type(2)');
  report.ok(!!(await download), 'Export Log downloads a file');
  await page.click('#debug-mix-log button:nth-of-type(1)');
  report.ok(await page.evaluate(() => document.querySelectorAll('#mix-log .log-entry').length) === 0, 'Clear Log empties the log');

  report.ok(errors.length === 0, 'no JavaScript errors', errors.join(' | ') || 'none');
  await context.close();

  // ---- A playlist where everything fails must say so ----
  const second = await openApp(browser, yt.base);
  await second.page.evaluate(() => setPlaylist([{ id: 'botcheck001', title: 'Blocked 1' }, { id: 'botcheck002', title: 'Blocked 2' }]));
  await second.page.click('#analyze-btn');
  status = await waitForStatus(second.page, /Could not prepare|Ready to mix|Error:/, 60000);
  report.ok(/Could not prepare a mix — 2 failed: YouTube refused this server/.test(status), 'when every track fails, the reason is shown instead of a generic message', status.slice(0, 120));
  await second.context.close();
}

// ---------------------------------------------------------------------------
// Scenario: manual deck control from the screen
// ---------------------------------------------------------------------------

async function scenarioManual(browser, demo) {
  report.start('Manual decks: load, transport, sync, tempo, EQ, hot cues, mixer');
  const { context, page, errors } = await openApp(browser, demo.base);
  await loadOfflineDemo(page);

  report.ok(await page.evaluate(() => document.getElementById('play-a').disabled), 'play is disabled while the deck is empty');
  const ids = await page.evaluate(() => playlist.map((t) => t.id));
  await page.locator('.track-item').nth(0).locator('.load-a').click();
  await page.locator('.track-item').nth(1).locator('.load-b').click();
  await page.waitForFunction(() => engine.audioDecks.a.loaded && engine.audioDecks.b.loaded, null, { timeout: 20000 });
  let st = await engineState(page);
  report.ok(st.decks.a.videoId === ids[0] && st.decks.b.videoId === ids[1], 'tracks load on the chosen decks');
  report.ok((await page.textContent('#title-a')) !== '-' && /BPM/.test(await page.textContent('#bpm-a')) && /\(\d+[AB]\)/.test(await page.textContent('#key-a')), 'deck shows title, BPM and key');
  report.ok(Math.abs(st.decks.a.time - st.decks.a.cuePoint) < 0.05 && st.decks.a.cuePoint > 0, 'deck is parked on its first downbeat', `${st.decks.a.cuePoint.toFixed(2)}s`);

  await page.click('#play-a');
  await sleep(1200);
  st = await engineState(page);
  report.ok(st.decks.a.playing && st.decks.a.time > st.decks.a.cuePoint + 0.5, 'play button starts deck A');
  report.ok(await page.evaluate(() => document.getElementById('play-a').classList.contains('playing')), 'play button shows the playing state');
  report.ok(await page.evaluate(() => !!document.querySelector('.track-item.playing-a')), 'playlist highlights the track on deck A');

  // Hot cues
  await page.click('#hotcues-a .hotcue-btn[data-n="1"]');
  const cueTime = (await engineState(page)).decks.a.time;
  await sleep(900);
  await page.click('#hotcues-a .hotcue-btn[data-n="1"]');
  await sleep(120);
  st = await engineState(page);
  report.ok(Math.abs(st.decks.a.time - cueTime) < 0.35, 'hot cue stores a position and jumps back to it', `${cueTime.toFixed(2)} → ${st.decks.a.time.toFixed(2)}`);
  report.ok(await page.evaluate(() => document.querySelector('#hotcues-a .hotcue-btn[data-n="1"]').classList.contains('set')), 'hot cue button lights up when set');
  await page.click('#hotcues-a .hotcue-btn[data-n="1"]', { modifiers: ['Shift'] });
  report.ok(await page.evaluate(() => !document.querySelector('#hotcues-a .hotcue-btn[data-n="1"]').classList.contains('set')), 'shift-click clears a hot cue');

  // Tempo slider
  await page.evaluate(() => { const s = document.getElementById('tempo-a'); s.value = 4; s.dispatchEvent(new Event('input', { bubbles: true })); });
  await sleep(200);
  st = await engineState(page);
  report.ok(Math.abs(st.decks.a.playbackRate - 1.04) < 0.001, 'tempo slider changes the playback rate', st.decks.a.playbackRate.toFixed(4));
  report.ok(/\(120\.0\)/.test(await page.textContent('#bpm-a')) || /BPM \(/.test(await page.textContent('#bpm-a')), 'deck shows the effective BPM', await page.textContent('#bpm-a'));

  // Deck B + sync
  await page.click('#play-b');
  await sleep(800);
  await page.click('#sync-b');
  await sleep(2500);
  const sync = await page.evaluate(() => {
    const s = engine.getState();
    const gridA = engine.tracks[engine.deckTrack.a].beat_grid;
    const gridB = engine.tracks[engine.deckTrack.b].beat_grid;
    const frac = (g, t) => { const c = djBeatCoord(g, t); return c - Math.floor(c); };
    let d = frac(gridB, s.decks.b.time) - frac(gridA, s.decks.a.time);
    d -= Math.round(d);
    return { bpmA: s.decks.a.bpm, bpmB: s.decks.b.bpm, phaseBeats: d };
  });
  report.ok(Math.abs(sync.bpmA - sync.bpmB) < 0.05, 'SYNC matches deck B to deck A\'s tempo', `${sync.bpmA.toFixed(2)} vs ${sync.bpmB.toFixed(2)} BPM`);
  report.ok(Math.abs(sync.phaseBeats * 1000 * 60 / sync.bpmA) < 12, 'SYNC lines the beats up (within 12 ms)', `${(sync.phaseBeats * 1000 * 60 / sync.bpmA).toFixed(0)} ms apart`);

  // Mixer: crossfader, volume, EQ, master
  const setSlider = (id, value) => page.evaluate(({ id: i, value: v }) => { const s = document.getElementById(i); s.value = v; s.dispatchEvent(new Event('input', { bubbles: true })); }, { id, value });
  await setSlider('crossfader', 50);
  await sleep(150);
  st = await engineState(page);
  report.ok(Math.abs(st.decks.a.gain - 0.707) < 0.03 && Math.abs(st.decks.b.gain - 0.707) < 0.03, 'crossfader centre gives equal-power gains', `${st.decks.a.gain.toFixed(3)} / ${st.decks.b.gain.toFixed(3)}`);
  await setSlider('crossfader', 100);
  await setSlider('vol-b', 50);
  await sleep(150);
  st = await engineState(page);
  report.ok(st.decks.a.gain < 0.01 && Math.abs(st.decks.b.gain - 0.5) < 0.03, 'crossfader and volume fader combine', `${st.decks.a.gain.toFixed(3)} / ${st.decks.b.gain.toFixed(3)}`);
  await setSlider('eq-low-b', 0);
  await setSlider('eq-high-b', 200);
  await sleep(150);
  const eq = await page.evaluate(() => ({ low: engine.audioDecks.b.eqLow.gain.value, high: engine.audioDecks.b.eqHigh.gain.value }));
  report.ok(eq.low < -20 && Math.abs(eq.high - 6) < 0.5, 'EQ sliders cut and boost the bands', `low ${eq.low.toFixed(1)} dB, high ${eq.high.toFixed(1)} dB`);
  await setSlider('master-vol', 40);
  await sleep(150);
  report.ok(Math.abs(await page.evaluate(() => engine.masterGain.gain.value) - 0.4) < 0.03, 'master volume works');

  // Sound indicator: real output, and an explanation when there is none
  const sound = (want) => page.waitForFunction((w) => document.getElementById('sound-state').dataset.state === w, want, { timeout: 6000 }).then(() => true, () => false);
  await setSlider('vol-b', 100);
  await setSlider('eq-low-b', 100);
  await setSlider('master-vol', 100);
  report.ok(await sound('ok') && await page.evaluate(() => parseFloat(document.getElementById('output-fill').style.width) > 0), 'sound leaves the mixer and the output meter moves');
  await setSlider('vol-b', 0);
  report.ok(await sound('volume-b'), 'a deck fader at 0 is named as the reason for silence');
  await setSlider('vol-b', 100);
  await setSlider('master-vol', 0);
  report.ok(await sound('master'), 'master at 0 is named as the reason for silence');
  await setSlider('master-vol', 100);
  await page.evaluate(() => { const c = engine.audioContext; c.__resume = c.resume; c.resume = () => Promise.reject(new Error('needs a gesture')); return c.suspend(); });
  report.ok(await sound('blocked'), 'a held-back audio engine is reported');
  await page.evaluate(() => { engine.audioContext.resume = engine.audioContext.__resume; });
  await page.click('#sound-state');
  report.ok(await sound('ok'), 'clicking the message turns the sound on');

  // Key lock toggle
  report.ok(await page.evaluate(() => engine.audioDecks.a.audio.preservesPitch === true && document.getElementById('keylock-btn').classList.contains('active')), 'key lock is on by default (pitch is kept when tempo changes)');
  await page.click('#keylock-btn');
  report.ok(await page.evaluate(() => engine.audioDecks.a.audio.preservesPitch === false && engine.audioDecks.b.audio.preservesPitch === false && !document.getElementById('keylock-btn').classList.contains('active')), 'KEY LOCK button switches both decks to turntable-style pitch');
  await page.click('#keylock-btn');
  report.ok(await page.evaluate(() => engine.keyLock && engine.audioDecks.b.audio.preservesPitch === true), 'KEY LOCK button switches back');

  // Cue returns to the cue point and stops
  await page.click('#cue-a');
  await sleep(150);
  st = await engineState(page);
  report.ok(!st.decks.a.playing && Math.abs(st.decks.a.time - st.decks.a.cuePoint) < 0.05, 'CUE stops the deck at its cue point');

  // Manual "TRANSITION NOW" between two hand-loaded decks (B → A)
  await setSlider('vol-b', 100);
  await setSlider('master-vol', 100);
  await page.click('#play-a');
  await sleep(300);
  await page.click('#cue-a');
  await page.click('#transition-btn');
  report.ok((await engineState(page)).transitioning, 'TRANSITION NOW works with hand-loaded decks');
  await page.waitForFunction(() => !engine.getState().transitioning, null, { timeout: 40000 });
  st = await engineState(page);
  report.ok(st.crossfade < 0.01 && st.decks.a.playing && !st.decks.b.playing, 'manual transition moves the mix from deck B to deck A');

  await page.click('#stop-btn');
  st = await engineState(page);
  report.ok(!st.decks.a.playing && !st.decks.b.playing, 'STOP pauses hand-played decks');
  report.ok(errors.length === 0, 'no JavaScript errors', errors.join(' | ') || 'none');
  await context.close();
}

// ---------------------------------------------------------------------------
// Scenario: MIDI controller (simulated Hercules DJControl)
// ---------------------------------------------------------------------------

function fakeMidiInit() {
  // Runs in the page before the app: a minimal Web MIDI implementation with one controller.
  const sent = [];
  const input = { id: 'in1', name: 'DJControl Mix Ultra', manufacturer: 'Hercules', type: 'input', state: 'connected', onmidimessage: null };
  const output = { id: 'out1', name: 'DJControl Mix Ultra', manufacturer: 'Hercules', type: 'output', state: 'connected', send: (bytes) => sent.push(Array.from(bytes)) };
  const synth = { id: 'out2', name: 'Some Synth', manufacturer: 'Other', type: 'output', state: 'connected', send: (bytes) => sent.push(['SYNTH', ...bytes]) };
  const access = { inputs: new Map([['in1', input]]), outputs: new Map([['out1', output], ['out2', synth]]), onstatechange: null };
  window.__midi = {
    sent,
    send: (...bytes) => input.onmidimessage && input.onmidimessage({ data: new Uint8Array(bytes) }),
  };
  navigator.requestMIDIAccess = () => Promise.resolve(access);
}

async function scenarioMidi(browser, demo) {
  report.start('MIDI: simulated Hercules DJControl drives the decks');
  const { context, page, errors } = await openApp(browser, demo.base, { init: fakeMidiInit });
  await loadOfflineDemo(page);
  const midi = (...bytes) => page.evaluate((b) => window.__midi.send(...b), bytes);

  report.ok(await page.evaluate(() => document.getElementById('midi-badge').classList.contains('connected')), 'MIDI badge lights up when a controller is connected');
  await page.click('#midi-badge');
  const support = await page.textContent('#midi-support');
  report.ok(/built-in mapping for Hercules DJControl/.test(support), 'panel says which mapping is in use', support.slice(0, 80));
  report.ok((await page.textContent('#midi-device-name')) === 'DJControl Mix Ultra', 'panel names the controller');
  const mapped = await page.evaluate(() => document.querySelectorAll('.midi-mapping-entry').length);
  report.ok(mapped >= 30, 'default mapping is listed', `${mapped} controls`);
  report.ok(await page.evaluate(() => window.__midi.sent.some((m) => m[0] === 0xb0 && m[1] === 0x7f && m[2] === 0x7f)), 'controller is asked for its fader positions on connect');
  await shot(page, 'midi-panel');

  await page.locator('.track-item').nth(0).locator('.load-a').click();
  await page.locator('.track-item').nth(1).locator('.load-b').click();
  await page.waitForFunction(() => engine.audioDecks.a.loaded && engine.audioDecks.b.loaded, null, { timeout: 20000 });

  // Play (deck A = channel 2 → status 0x91, note 7)
  await midi(0x91, 7, 127);
  await midi(0x91, 7, 0);
  await sleep(900);
  let st = await engineState(page);
  report.ok(st.decks.a.playing && st.decks.a.time > st.decks.a.cuePoint + 0.3, 'PLAY button on the controller starts deck A');
  report.ok(/Note on 7.*play A/.test(await page.textContent('#midi-last-msg')) || /play A/.test(await page.textContent('#midi-last-msg')), 'panel shows the last message and its action', await page.textContent('#midi-last-msg'));
  await sleep(350);
  report.ok(await page.evaluate(() => window.__midi.sent.some((m) => m[0] === 0x91 && m[1] === 7 && m[2] === 0x7f)), 'PLAY LED on the controller is switched on');
  report.ok(await page.evaluate(() => !window.__midi.sent.some((m) => m[0] === 'SYNTH')), 'nothing is sent to unrelated MIDI devices');

  // Faders and knobs
  await midi(0xb1, 0, 64);
  await midi(0xb0, 0, 127);
  await midi(0xb2, 2, 0);
  await midi(0xb2, 4, 127);
  await midi(0xb0, 3, 64);
  await sleep(200);
  st = await engineState(page);
  report.ok(Math.abs(st.decks.a.volume - 50.4) < 1, 'volume fader', `${st.decks.a.volume.toFixed(1)}`);
  report.ok(st.crossfade > 99.9, 'crossfader', `${st.crossfade}`);
  report.ok(st.decks.b.eq.low === 0 && Math.abs(st.decks.b.eq.high - 2) < 0.01, 'EQ knobs', JSON.stringify(st.decks.b.eq));
  report.ok(Math.abs(st.masterVolume - 50.4) < 1, 'master volume knob is the master, not a deck', `${st.masterVolume.toFixed(1)}`);
  const sliders = await page.evaluate(() => ({ vol: +document.getElementById('vol-a').value, cf: +document.getElementById('crossfader').value, low: +document.getElementById('eq-low-b').value, master: +document.getElementById('master-vol').value }));
  report.ok(Math.abs(sliders.vol - 50) <= 1 && sliders.cf === 100 && sliders.low === 0 && Math.abs(sliders.master - 50) <= 1, 'on-screen sliders follow the hardware', JSON.stringify(sliders));
  await midi(0xb0, 0, 0);
  await midi(0xb1, 0, 127);
  await midi(0xb0, 3, 127);

  // Pitch fader: 14-bit (CC 8 coarse + CC 40 fine)
  await midi(0xb1, 8, 96);
  await midi(0xb1, 40, 0);
  await sleep(200);
  st = await engineState(page);
  report.ok(Math.abs(st.decks.a.baseRate - 1.04) < 0.002, 'pitch fader sets tempo (three-quarters up = +4%)', st.decks.a.baseRate.toFixed(4));
  await midi(0xb1, 8, 64);
  await midi(0xb1, 40, 0);
  await sleep(100);
  report.ok(Math.abs((await engineState(page)).decks.a.baseRate - 1) < 0.0005, 'pitch fader centre is the original tempo');

  // Jog wheel: Hercules sends 1 for clockwise, 127 for counter-clockwise
  for (let i = 0; i < 5; i++) await midi(0xb1, 10, 1);
  const bent = (await engineState(page)).decks.a.playbackRate;
  await sleep(700);
  const relaxed = (await engineState(page)).decks.a.playbackRate;
  report.ok(bent > 1.03 && Math.abs(relaxed - 1) < 0.002, 'jog wheel nudges the tempo forward briefly, then releases', `${bent.toFixed(3)} → ${relaxed.toFixed(3)}`);
  for (let i = 0; i < 5; i++) await midi(0xb1, 10, 127);
  report.ok((await engineState(page)).decks.a.playbackRate < 0.97, 'turning the jog wheel back slows the deck');
  await sleep(500);

  // Deck B: play + sync
  await midi(0x92, 7, 127);
  await sleep(700);
  await midi(0x92, 5, 127);
  await sleep(300);
  st = await engineState(page);
  report.ok(st.decks.b.playing && Math.abs(st.decks.a.bpm - st.decks.b.bpm) < 0.05, 'SYNC button matches deck B to deck A', `${st.decks.a.bpm.toFixed(2)} / ${st.decks.b.bpm.toFixed(2)} BPM`);

  // Hot cue pads (deck A pads = channel 7 → status 0x96)
  await midi(0x96, 0, 127);
  const cueT = (await engineState(page)).decks.a.time;
  await sleep(700);
  await midi(0x96, 0, 127);
  await sleep(120);
  st = await engineState(page);
  report.ok(Math.abs(st.decks.a.time - cueT) < 0.35, 'pad sets a hot cue and jumps back to it', `${cueT.toFixed(2)} → ${st.decks.a.time.toFixed(2)}`);
  await sleep(300);
  report.ok(await page.evaluate(() => window.__midi.sent.some((m) => m[0] === 0x96 && m[1] === 0 && m[2] === 0x7f)), 'pad LED lights when the hot cue is set');
  await midi(0x96, 8, 127);
  report.ok(await page.evaluate(() => engine.hotcues.a[1] === undefined), 'shift+pad clears the hot cue');

  // Cue
  await midi(0x91, 6, 127);
  await sleep(150);
  st = await engineState(page);
  report.ok(!st.decks.a.playing && Math.abs(st.decks.a.time - st.decks.a.cuePoint) < 0.05, 'CUE button stops deck A at its cue point');

  // Jog while paused scrubs
  const before = (await engineState(page)).decks.a.time;
  for (let i = 0; i < 10; i++) await midi(0xb1, 10, 1);
  await sleep(150);
  const after = (await engineState(page)).decks.a.time;
  report.ok(after - before > 0.15 && after - before < 0.3, 'jog wheel scrubs a paused deck', `${(after - before).toFixed(3)}s`);

  // ---- MIDI learn ----
  await page.locator('.midi-learn-btn', { hasText: 'Auto Mix Toggle' }).click();
  report.ok(/Now move the control for: Auto Mix Toggle/.test(await page.textContent('#midi-learn-status')), 'learn mode prompts for a control');
  await midi(0x90, 50, 127);
  await sleep(150);
  report.ok(/Mapped Ch 1 Note 50 → automix/.test(await page.textContent('#midi-learn-status')), 'a pressed button is learned', await page.textContent('#midi-learn-status'));
  report.ok(await page.evaluate(() => !!document.querySelector('.midi-mapping-entry.learned')), 'learned control is listed and tagged');

  // Learning a fader must ignore the jog touch note and take the fader's coarse CC
  await page.locator('.midi-learn-btn', { hasText: 'Volume Fader (B)' }).click();
  await midi(0x92, 8, 127);          // a touch sensor note: must be ignored for a fader
  await midi(0xb3, 44, 10);          // fine half of a 14-bit fader arrives first…
  await midi(0xb3, 12, 90);          // …then its coarse half
  await sleep(250);
  report.ok(/Mapped Ch 4 CC 12 → volume/.test(await page.textContent('#midi-learn-status')), 'learning a fader picks its coarse CC and ignores notes', await page.textContent('#midi-learn-status'));
  await midi(0xb3, 12, 127);
  await midi(0xb3, 44, 127);
  await sleep(100);
  report.ok(Math.abs((await engineState(page)).decks.b.volume - 100) < 0.01, 'the learned fader works (full 14-bit range)');

  // Learned mapping survives a reload; Reset removes it and keeps the defaults.
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => typeof midiController !== 'undefined' && midiController && midiController.state === 'ready');
  report.ok(await page.evaluate(() => Object.values(midiController.getMapping()).some((m) => m.learned && m.action === 'automix')), 'learned mapping is remembered after reloading the page');
  await page.click('#midi-badge');
  await page.locator('#midi-learn-section button', { hasText: 'Reset All Mappings' }).click();
  const afterReset = await page.evaluate(() => ({ learned: Object.values(midiController.getMapping()).filter((m) => m.learned).length, total: Object.keys(midiController.getMapping()).length }));
  report.ok(afterReset.learned === 0 && afterReset.total >= 30, 'Reset removes learned controls and keeps the built-in mapping', JSON.stringify(afterReset));

  report.ok(errors.length === 0, 'no JavaScript errors', errors.join(' | ') || 'none');
  await context.close();

  // ---- Browser without Web MIDI (Safari) ----
  const noMidi = await openApp(browser, demo.base, { init: () => { delete Navigator.prototype.requestMIDIAccess; try { delete navigator.requestMIDIAccess; } catch (e) { /* ignore */ } } });
  await noMidi.page.click('#midi-badge');
  const msg = await noMidi.page.textContent('#midi-support');
  report.ok(/does not support Web MIDI/.test(msg) && /Chrome, Edge or Opera/.test(msg), 'a browser without Web MIDI gets a clear explanation', msg.slice(0, 90));
  report.ok(await noMidi.page.evaluate(() => document.querySelectorAll('.midi-learn-btn').length > 20), 'the learn grid is still shown');
  await noMidi.context.close();
}

// ---------------------------------------------------------------------------
// Scenario: YouTube IFrame player (simulated) follows the audio
// ---------------------------------------------------------------------------

function fakeYouTubeInit() {
  // A stand-in for the YouTube IFrame API that records what the app asks of it.
  window.__yt = { players: {}, calls: [] };
  class Player {
    constructor(elementId, opts) {
      this.id = elementId;
      this.opts = opts;
      this.state = -1;
      this.videoId = null;
      this.base = 0;
      this.startedAt = 0;
      this.muted = false;
      window.__yt.players[elementId] = this;
      setTimeout(() => opts.events.onReady({ target: this }), 30);
    }
    _log(name, arg) { window.__yt.calls.push({ p: this.id, name, arg, at: performance.now() }); }
    _set(state) { this.state = state; this.opts.events.onStateChange({ data: state }); }
    mute() { this.muted = true; this._log('mute'); }
    cueVideoById(o) { this.videoId = o.videoId; this.base = o.startSeconds || 0; this._log('cueVideoById', o.videoId); this._set(5); }
    loadVideoById(o) { this._log('loadVideoById', o.videoId); }
    playVideo() { this._log('playVideo'); if (this.state !== 1) { this.startedAt = performance.now(); this._set(1); } }
    pauseVideo() { this._log('pauseVideo'); if (this.state === 1) { this.base = this.getCurrentTime(); this._set(2); } }
    stopVideo() { this._log('stopVideo'); this._set(-1); }
    seekTo(t) { this._log('seekTo', t); this.base = t; this.startedAt = performance.now(); }
    getCurrentTime() { return this.state === 1 ? this.base + (performance.now() - this.startedAt) / 1000 : this.base; }
    getPlayerState() { return this.state; }
    getAvailablePlaybackRates() { return [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]; }
    getPlaybackRate() { return 1; }
    setPlaybackRate() {}
  }
  window.YT = { Player, PlayerState: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 } };
}

async function scenarioVideo(browser, yt) {
  report.start('YouTube video: muted picture follows the audio decks');
  const { context, page, errors } = await openApp(browser, yt.base, { init: fakeYouTubeInit });
  await page.waitForFunction(() => engine.players.a && engine.players.b, null, { timeout: 5000 });
  report.ok(await page.evaluate(() => window.__yt.players['player-a'].muted && window.__yt.players['player-b'].muted), 'both players are muted (sound comes from the decks)');

  await page.evaluate(() => setPlaylist([
    { id: 'okTrack0001', title: 'One' }, { id: 'okTrack0002', title: 'Two' }, { id: 'okTrack0003', title: 'Three' },
  ]));
  await page.click('#analyze-btn');
  await waitForStatus(page, /Ready to mix|Could not|Error:/, 120000);
  await page.evaluate(() => { window.__yt.calls.length = 0; });
  await page.click('#automix-btn');
  await page.waitForFunction(() => engine.getState().decks.a.playing && engine.nextReady, null, { timeout: 20000 });
  await sleep(1500);
  const calls = () => page.evaluate(() => window.__yt.calls.map((c) => `${c.p.slice(-1)}:${c.name}${c.arg !== undefined ? `(${typeof c.arg === 'number' ? c.arg.toFixed(1) : c.arg})` : ''}`));
  let log = await calls();
  const order = await page.evaluate(() => engine.queue);
  report.ok(log.includes(`a:cueVideoById(${order[0]})`) && log.includes(`b:cueVideoById(${order[1]})`), 'videos are cued (not auto-played) when tracks load', log.filter((c) => /cue/.test(c)).join(' '));
  report.ok(log.some((c) => c === 'a:playVideo') && !log.some((c) => c === 'b:playVideo'), 'only the playing deck\'s video runs');
  report.ok(!log.some((c) => /loadVideoById/.test(c)), 'loadVideoById (which auto-plays) is never used');
  report.ok(await page.evaluate(() => document.querySelector('#deck-a .deck-video').classList.contains('video-live')), 'video becomes visible once it plays');

  // Drift: push the video 3 s off; the engine must correct it once, not in a loop.
  await page.evaluate(() => { const p = window.__yt.players['player-a']; p.base += 3; window.__yt.calls.length = 0; });
  await sleep(7000);
  const seeks = (await calls()).filter((c) => c.startsWith('a:seekTo'));
  const drift = await page.evaluate(() => Math.abs(window.__yt.players['player-a'].getCurrentTime() - engine.audioDecks.a.getCurrentTime()));
  report.ok(seeks.length >= 1 && seeks.length <= 2, 'a drifting video is re-synced without a seek loop', `${seeks.length} seek(s) in 7 s`);
  report.ok(drift < 0.4, 'video is back in step with the audio', `${drift.toFixed(2)}s apart`);

  // Stop pauses the video too
  await page.click('#stop-btn');
  await sleep(300);
  report.ok(await page.evaluate(() => window.__yt.players['player-a'].state === 2), 'stopping the mix pauses the video');

  // Embedding disabled → artwork fallback, audio continues
  await page.evaluate(() => window.__yt.players['player-a'].opts.events.onError({ data: 150 }));
  const fallback = await page.evaluate(() => ({ cls: document.querySelector('#deck-a .deck-video').classList.contains('no-video'), art: document.getElementById('art-a').style.backgroundImage, note: document.getElementById('art-a').textContent }));
  report.ok(fallback.cls && /ytimg/.test(fallback.art) && /audio only/.test(fallback.note), 'a video that cannot be embedded falls back to its thumbnail', fallback.note);
  await page.click('#play-a');
  await sleep(600);
  report.ok((await engineState(page)).decks.a.playing, 'audio still plays when the video is unavailable');
  report.ok(errors.length === 0, 'no JavaScript errors', errors.join(' | ') || 'none');
  await context.close();
}

// ---------------------------------------------------------------------------
// Scenario: phone-sized screen
// ---------------------------------------------------------------------------

async function scenarioController(browser, demo) {
  report.start('DJControl Mix Ultra: cue points, tempo matching and volume from the hardware');
  let { context, page, errors } = await openApp(browser, demo.base, { init: fakeMidiInit });
  await loadOfflineDemo(page);
  const midi = (...b) => page.evaluate((x) => window.__midi.send(...x), b);
  const near = (x, y, tol = 0.06) => Math.abs(x - y) < tol;
  const first = await page.evaluate(() => playlist[0].id);

  // Choose and load tracks from the controller
  await midi(0xb0, 1, 1);
  await midi(0x91, 13, 127);
  await midi(0xb0, 1, 1);
  await midi(0x92, 13, 127);
  await page.waitForFunction(() => engine.audioDecks.a.loaded && engine.audioDecks.b.loaded, null, { timeout: 15000 });
  let st = await engineState(page);
  report.ok(st.decks.a.videoId === first && st.decks.b.videoId !== first, 'browse knob and LOAD buttons put tracks on the decks');

  // Cue points
  for (let i = 0; i < 12; i++) await midi(0xb4, 10, 1); // shift + wheel: +3 s
  await sleep(150);
  const spot = (await engineState(page)).decks.a.time;
  await midi(0x91, 6, 127);
  st = await engineState(page);
  report.ok(near(st.decks.a.cuePoint, spot) && spot > 2.5, 'CUE while stopped sets the cue point here', `${spot.toFixed(2)}s`);
  await midi(0x91, 7, 127);
  await sleep(700);
  await midi(0x96, 0, 127);
  const pad1 = await page.evaluate(() => engine.hotcues.a[1]);
  await sleep(500);
  await midi(0x96, 7, 127);
  const pad8 = await page.evaluate(() => engine.hotcues.a[8]);
  await midi(0x91, 6, 127);
  await sleep(100);
  st = await engineState(page);
  report.ok(!st.decks.a.playing && near(st.decks.a.time, spot), 'CUE while playing returns to that cue point');
  report.ok(pad1 > spot && pad8 > pad1, 'pads 1 and 8 store hot cues', `${pad1.toFixed(2)}s, ${pad8.toFixed(2)}s`);
  await sleep(400);
  report.ok(errors.length === 0, 'no JavaScript errors', errors.join(' | ') || 'none');
  await context.close();

  // A different browser session: nothing in local storage
  ({ context, page, errors } = await openApp(browser, demo.base, { init: fakeMidiInit }));
  await loadOfflineDemo(page);
  await midi(0xb0, 1, 1);
  await midi(0x91, 13, 127);
  await midi(0xb0, 1, 1);
  await midi(0x92, 13, 127);
  await page.waitForFunction(() => engine.audioDecks.a.loaded && engine.audioDecks.b.loaded, null, { timeout: 15000 });
  st = await engineState(page);
  const lit = await page.evaluate(() => [...document.querySelectorAll('#hotcues-a .set')].map((b) => b.dataset.n).join());
  report.ok(near(st.decks.a.time, spot) && lit === '1,8', 'cue point and hot cues are back in a fresh browser', `cue ${st.decks.a.time.toFixed(2)}s, pads ${lit}`);
  await sleep(300);
  report.ok(await page.evaluate(() => window.__midi.sent.some((m) => m[0] === 0x96 && m[1] === 7 && m[2] === 127)), 'remembered pads light up on the controller');
  await midi(0x96, 0, 127);
  await sleep(100);
  report.ok(near((await engineState(page)).decks.a.time, pad1), 'pressing a remembered pad jumps to it');
  await midi(0x96, 8, 127);
  await sleep(300);
  const stored = await page.evaluate(async (id) => (await (await fetch('/api/cues')).json()).cues[id], first);
  report.ok(!stored.hot[1] && stored.hot[8] > 0 && stored.cue > 0, 'shift + pad forgets one hot cue and keeps the rest', JSON.stringify(stored));

  // Tempo matching
  await midi(0x91, 7, 127);
  await midi(0x92, 7, 127);
  await sleep(400);
  await midi(0xb2, 8, 64);
  await midi(0xb2, 40, 0);
  await midi(0x92, 5, 127);
  await sleep(2600);
  st = await engineState(page);
  report.ok(near(st.decks.a.bpm, st.decks.b.bpm, 0.05), 'SYNC matches the tempos', `${st.decks.a.bpm.toFixed(2)} / ${st.decks.b.bpm.toFixed(2)} BPM`);
  report.ok(await page.evaluate(() => window.__midi.sent.some((m) => m[0] === 0x92 && m[1] === 5 && m[2] === 127)), 'SYNC light comes on while tempos match');
  const synced = st.decks.b.baseRate;
  await midi(0xb2, 8, 66);
  report.ok(near((await engineState(page)).decks.b.baseRate, synced, 1e-6) && /tempo fader/.test(await page.textContent('#status-text')), 'touching the tempo fader after SYNC does not make the tempo jump', await page.textContent('#status-text'));
  const target = Math.round((((synced - 1) / 0.08) / 2 + 0.5) * 127);
  const step = target < 66 ? -4 : 4;
  for (let v = 66; Math.abs(v - target) > 4; v += step) await midi(0xb2, 8, v);
  await midi(0xb2, 8, target);
  await midi(0xb2, 8, target + step);
  await midi(0xb2, 8, target + 2 * step);
  report.ok(!near((await engineState(page)).decks.b.baseRate, synced, 0.003), 'the fader takes over once it reaches the matched tempo');

  // Volume
  await midi(0xb1, 0, 0);
  await midi(0xb2, 0, 127);
  await midi(0xb0, 0, 127);
  await midi(0xb0, 3, 100);
  st = await engineState(page);
  report.ok(st.decks.a.volume === 0 && st.decks.b.volume === 100 && st.crossfade === 100 && near(st.masterVolume, 78.7, 1), 'volume faders, crossfader and master follow the hardware');
  report.ok(errors.length === 0, 'no JavaScript errors', errors.join(' | ') || 'none');
  await shot(page, 'controller');
  await context.close();
}

function safariGestureInit() {
  // Safari's rule: audio may start only from click/mouseup/touchend/keydown, not pointer/mouse-down;
  // an element started that way may be started again later from script.
  let allowed = false;
  for (const t of ['pointerdown', 'mousedown', 'pointerup']) window.addEventListener(t, () => { allowed = false; }, true);
  for (const t of ['mouseup', 'click', 'touchend', 'keydown']) window.addEventListener(t, () => { allowed = true; setTimeout(() => { allowed = false; }, 0); }, true);
  const blessed = new WeakSet();
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    if (allowed) blessed.add(this);
    return blessed.has(this) ? play.call(this) : Promise.reject(new DOMException('gesture required', 'NotAllowedError'));
  };
  const resume = AudioContext.prototype.resume;
  let ctxOk = false;
  AudioContext.prototype.resume = function () {
    if (allowed) ctxOk = true;
    return ctxOk ? resume.call(this) : Promise.reject(new DOMException('gesture required', 'NotAllowedError'));
  };
}

async function scenarioSafari(browser, demo) {
  report.start('Safari-style sound rules');
  const { context, page, errors } = await openApp(browser, demo.base, { init: safariGestureInit });
  await loadOfflineDemo(page);
  await page.click('#automix-btn');
  const ok = await page.waitForFunction(() => engine.getState().decks.a.playing && document.getElementById('sound-state').dataset.state === 'ok' && parseFloat(document.getElementById('output-fill').style.width) > 5, null, { timeout: 12000 }).then(() => true, () => false);
  report.ok(ok, 'AUTO MIX produces sound when pointer-down does not count as a gesture');
  report.ok(errors.length === 0, 'no JavaScript errors', errors.join(' | ') || 'none');
  await context.close();
}

async function scenarioMobile(browser, demo) {
  report.start('Phone layout');
  const { context, page, errors } = await openApp(browser, demo.base, {
    viewport: { width: 390, height: 844 },
    context: { hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  });
  await page.tap('#offline-btn');
  const status = await waitForStatus(page, /Offline demo ready|Error/);
  report.ok(/Offline demo ready/.test(status), 'offline demo works on a phone-sized screen');
  const layout = await page.evaluate(() => {
    const a = document.getElementById('deck-a').getBoundingClientRect();
    const b = document.getElementById('deck-b').getBoundingClientRect();
    const offenders = [...document.querySelectorAll('body *')].filter((n) => n.getBoundingClientRect().right > window.innerWidth + 1).length;
    return { scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth, stacked: b.top > a.bottom - 1, offenders };
  });
  report.ok(layout.scrollW <= layout.innerW + 1 && layout.offenders === 0, 'nothing overflows sideways', JSON.stringify(layout));
  report.ok(layout.stacked, 'decks stack vertically');
  await page.tap('#automix-btn');
  await page.waitForFunction(() => engine.getState().decks.a.playing, null, { timeout: 20000 });
  report.ok(true, 'AUTO MIX starts from a tap');
  await shot(page, 'mobile');
  await page.tap('#stop-btn');
  report.ok(errors.length === 0, 'no JavaScript errors', errors.join(' | ') || 'none');
  await context.close();
}

// ---------------------------------------------------------------------------

async function main() {
  const servers = [];
  const browser = await chromium.launch();
  try {
    let demo;
    let yt;
    if (['mix', 'manual', 'midi', 'mobile', 'safari', 'controller'].some(wants)) {
      demo = await startServer({ port: Number(process.env.E2E_PORT || 3391), name: 'demo' });
      servers.push(demo);
    }
    if (['youtube', 'video'].some(wants)) {
      yt = await startServer({ port: Number(process.env.E2E_PORT || 3391) + 1, name: 'youtube', env: { YTDLP_PATH: path.join(ROOT, 'test', 'fixtures', 'fake-yt-dlp.js') } });
      servers.push(yt);
    }
    if (wants('mix')) await scenarioMix(browser, demo);
    if (wants('youtube')) await scenarioYouTube(browser, yt);
    if (wants('manual')) await scenarioManual(browser, demo);
    if (wants('midi')) await scenarioMidi(browser, demo);
    if (wants('video')) await scenarioVideo(browser, yt);
    if (wants('controller')) await scenarioController(browser, demo);
    if (wants('safari')) await scenarioSafari(browser, demo);
    if (wants('mobile')) await scenarioMobile(browser, demo);
  } finally {
    await browser.close();
    for (const s of servers) s.stop();
  }
  process.exit(report.finish() ? 0 : 1);
}

main().catch((err) => {
  console.error('E2E run crashed:', err);
  process.exit(2);
});
