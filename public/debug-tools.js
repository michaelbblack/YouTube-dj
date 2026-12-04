/**
 * Debug tools for YouTube DJ.
 * Visualises tempo analysis, beat grids, energy profiles and the planned transitions.
 */

class DebugTools {
  constructor(engine) {
    this.engine = engine;
    this.mixLog = [];
    this.selectedTrack = null;
    this.bpmCanvas = null;
    this.beatCanvas = null;
    this.energyCanvas = null;
    this._beatImage = null;   // static beat grid, re-used while the playhead moves
    this._animFrame = null;
    this._lastPlayheadX = -1;
  }

  init() {
    this.bpmCanvas = document.getElementById('bpm-canvas');
    this.beatCanvas = document.getElementById('beat-canvas');
    this.energyCanvas = document.getElementById('energy-canvas');
    window.addEventListener('resize', () => this.refresh());
    this._animate();
  }

  destroy() {
    cancelAnimationFrame(this._animFrame);
  }

  // ---- Log ----

  log(entry) {
    this.mixLog.push(entry);
    if (this.mixLog.length > 1000) this.mixLog = this.mixLog.slice(-500);
    this._renderLogEntry(entry);
  }

  clearLog() {
    this.mixLog = [];
    const logEl = document.getElementById('mix-log');
    if (logEl) logEl.textContent = '';
  }

  exportLog() {
    const text = this.mixLog.map((e) => `[${e.time}] [${e.type}] ${e.message}`).join('\n');
    const blob = new Blob([text], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dj-mix-log-${Date.now()}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  _renderLogEntry(entry) {
    const logEl = document.getElementById('mix-log');
    if (!logEl) return;
    const typeClass = { info: 'log-event', event: 'log-event', warn: 'log-warn', error: 'log-error', beat: 'log-beat' }[entry.type] || 'log-event';
    const row = document.createElement('div');
    row.className = 'log-entry';
    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = (entry.time.split('T')[1] || '').split('.')[0];
    const type = document.createElement('span');
    type.className = typeClass;
    type.textContent = ` [${entry.type}] `;
    row.append(time, type, document.createTextNode(entry.message));
    logEl.appendChild(row);
    while (logEl.childElementCount > 500) logEl.removeChild(logEl.firstChild);
    logEl.scrollTop = logEl.scrollHeight;
  }

  // ---- Track selection ----

  selectTrack(videoId) {
    this.selectedTrack = videoId;
    this.refresh();
  }

  /** Redraw whatever is currently visible (canvases cannot be drawn while hidden). */
  refresh() {
    this._beatImage = null;
    const track = this.selectedTrack ? this.engine.tracks[this.selectedTrack] : null;
    if (!track) return;
    this.renderBPMAnalysis(track);
    this.renderBeatGrid(track);
    this.renderEnergyProfile(track);
  }

  /**
   * Size a canvas to its on-screen box and return a context scaled for the
   * display density, or null if the canvas is not visible.
   */
  _prepare(canvas, height) {
    if (!canvas) return null;
    const width = canvas.clientWidth;
    if (!width) return null;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, width, height);
    return { ctx, W: width, H: height, dpr };
  }

  // ---- BPM ----

  renderBPMAnalysis(track) {
    const dbg = track.debug || {};
    const strategies = Object.entries(dbg.bpm_strategies || {}).filter(([, v]) => Number.isFinite(v));

    const detailsEl = document.getElementById('bpm-details');
    if (detailsEl) {
      const lines = [
        `Final BPM: ${track.bpm}`,
        `Chosen estimate: ${dbg.chosen_strategy || '-'}`,
        `Beat interval: ${track.beat_interval}s`,
        `Beat grid: ${track.grid ? track.grid.mode : '-'} (${track.beat_grid?.length || 0} beats, tracker agreement ${track.grid ? Math.round(track.grid.agreement * 100) : '-'}%)`,
        `Tracked beats: ${track.beats?.length || 0}`,
        `Key: ${track.key?.key} ${track.key?.mode} (${track.key?.camelot}), confidence ${track.key?.confidence?.toFixed(3)}`,
        `Genre hint: ${track.genre?.genre_hint}`,
        '',
        'Tempo estimates:',
        ...strategies.map(([k, v]) => `  ${k}: ${v.toFixed(2)} BPM`),
      ];
      if (Array.isArray(dbg.tempo_candidates) && dbg.tempo_candidates.length) {
        lines.push('', 'Autocorrelation peaks:', ...dbg.tempo_candidates.map((c) => `  ${c.bpm} BPM (strength ${c.acf})`));
      }
      detailsEl.textContent = lines.join('\n');
    }

    const p = this._prepare(this.bpmCanvas, 200);
    if (!p || !strategies.length) return;
    const { ctx, W, H } = p;
    const barWidth = (W - 40) / strategies.length;
    const maxBpm = Math.max(200, ...strategies.map(([, v]) => v));
    ctx.font = '11px monospace';
    strategies.forEach(([name, bpm], i) => {
      const x = 20 + i * barWidth;
      const barH = (bpm / maxBpm) * (H - 60);
      const chosen = name === dbg.chosen_strategy;
      ctx.fillStyle = chosen ? '#e94560' : '#30363d';
      ctx.fillRect(x + 5, H - 30 - barH, Math.max(4, barWidth - 10), barH);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#8b949e';
      ctx.fillText(name, x + barWidth / 2, H - 10);
      ctx.fillStyle = chosen ? '#e94560' : '#58a6ff';
      ctx.fillText(bpm.toFixed(2), x + barWidth / 2, H - 30 - barH - 5);
    });
    ctx.fillStyle = '#e0e0e0';
    ctx.font = 'bold 13px monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`BPM analysis: ${track.bpm} BPM (${dbg.chosen_strategy || '-'})`, 10, 20);
  }

  // ---- Beat grid ----

  renderBeatGrid(track) {
    const p = this._prepare(this.beatCanvas, 300);
    const beats = track.beats || [];
    const grid = track.beat_grid || [];
    const mixIn = track.transitions?.mix_in;
    const mixOut = track.transitions?.mix_out;

    const detailsEl = document.getElementById('beat-details');
    if (detailsEl) {
      const intervals = [];
      for (let i = 1; i < beats.length; i++) intervals.push(beats[i] - beats[i - 1]);
      const avg = intervals.length ? intervals.reduce((a, b) => a + b, 0) / intervals.length : 0;
      const sd = intervals.length ? Math.sqrt(intervals.reduce((a, v) => a + (v - avg) ** 2, 0) / intervals.length) : 0;
      detailsEl.textContent = [
        `Beats: ${beats.length} tracked, ${grid.length} in the grid (grid starts on a downbeat)`,
        `Average tracked interval: ${avg.toFixed(4)}s (grid: ${Number(track.beat_interval).toFixed(4)}s)`,
        `Interval spread: ${sd.toFixed(4)}s (lower = steadier)`,
        `Steadiness: ${avg ? (1 - Math.min(sd / avg, 1)).toFixed(3) : '-'} (1.0 = metronomic)`,
        `Mix in: ${Number.isFinite(mixIn) ? `${mixIn.toFixed(2)}s` : '-'}   Mix out: ${Number.isFinite(mixOut) ? `${mixOut.toFixed(2)}s` : '-'}`,
        '',
        'First 16 tracked beat intervals:',
        ...intervals.slice(0, 16).map((v, i) => `  beat ${i + 1}→${i + 2}: ${v.toFixed(4)}s (${(60 / v).toFixed(1)} BPM)${Math.abs(v - track.beat_interval) > 0.05 ? '  ⚠ off-grid' : ''}`),
      ].join('\n');
    }

    if (!p) return;
    const { ctx, W, H } = p;
    if (!grid.length) {
      ctx.fillStyle = '#8b949e';
      ctx.font = '14px monospace';
      ctx.fillText('No beat data available', 20, H / 2);
      return;
    }
    const duration = track.duration || 1;
    const margin = 20;
    const plotW = W - margin * 2;
    const xOf = (t) => margin + (t / duration) * plotW;

    ctx.strokeStyle = '#30363d';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(margin, H / 2);
    ctx.lineTo(W - margin, H / 2);
    ctx.stroke();

    // Time ticks: aim for roughly 10 labels.
    const step = [5, 10, 15, 30, 60, 120, 300].find((s) => duration / s <= 12) || 600;
    ctx.fillStyle = '#484f58';
    ctx.font = '10px monospace';
    ctx.textAlign = 'center';
    for (let t = 0; t <= duration; t += step) {
      const x = xOf(t);
      ctx.beginPath();
      ctx.moveTo(x, H / 2 - 5);
      ctx.lineTo(x, H / 2 + 5);
      ctx.stroke();
      ctx.fillText(`${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`, x, H / 2 + 18);
    }
    ctx.textAlign = 'left';

    ctx.font = '11px monospace';
    ctx.fillStyle = '#e94560';
    ctx.fillText('Tracked beats', margin, 15);
    for (let i = 0; i < beats.length; i++) {
      ctx.fillStyle = '#58a6ff';
      ctx.fillRect(xOf(beats[i]), H / 2 - 28, 1, 20);
    }

    ctx.fillStyle = '#7ee787';
    ctx.fillText('Beat grid (tall = downbeat)', margin, H / 2 + 40);
    for (let i = 0; i < grid.length; i++) {
      const downbeat = i % 4 === 0;
      ctx.fillStyle = downbeat ? '#7ee787' : '#2f6f3e';
      ctx.fillRect(xOf(grid[i]), H / 2 + 46, downbeat ? 1.5 : 1, downbeat ? 40 : 20);
    }

    const marker = (t, label) => {
      if (!Number.isFinite(t)) return;
      const x = xOf(t);
      ctx.strokeStyle = '#f0883e';
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x, 22);
      ctx.lineTo(x, H);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#f0883e';
      ctx.textAlign = x > W - 70 ? 'right' : 'left';
      ctx.fillText(label, x + (x > W - 70 ? -4 : 4), 32);
      ctx.textAlign = 'left';
    };
    marker(mixIn, 'MIX IN');
    marker(mixOut, 'MIX OUT');

    // Keep a copy so the playhead can be drawn without redoing all of the above.
    try {
      const copy = document.createElement('canvas');
      copy.width = this.beatCanvas.width;
      copy.height = this.beatCanvas.height;
      copy.getContext('2d').drawImage(this.beatCanvas, 0, 0);
      this._beatImage = { canvas: copy, W, H, duration, margin, plotW, dpr: p.dpr, trackId: this.selectedTrack };
    } catch {
      this._beatImage = null;
    }
    this._lastPlayheadX = -1;
  }

  // ---- Energy ----

  renderEnergyProfile(track) {
    const p = this._prepare(this.energyCanvas, 200);
    if (!p) return;
    const { ctx, W, H } = p;
    const sections = track.energy_sections;
    if (!sections || !sections.length) return;

    const duration = track.duration || 1;
    const margin = 20;
    const plotW = W - margin * 2;
    const plotH = H - 45;
    const colors = { peak: '#e94560', buildup: '#f0883e', drop: '#6e40c9', breakdown: '#1f6feb', mid: '#30363d' };
    const barW = Math.max(1, plotW / sections.length - 1);

    sections.forEach((sec, i) => {
      const x = margin + (sec.time / duration) * plotW;
      const h = Math.max(1, sec.energy_norm * plotH);
      ctx.fillStyle = colors[track.transitions?.segments?.[i]?.type] || '#30363d';
      ctx.fillRect(x, H - 20 - h, barW, h);
    });

    const maxBright = Math.max(1, ...sections.map((s) => s.brightness || 0));
    ctx.strokeStyle = '#58a6ff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    sections.forEach((sec, i) => {
      const x = margin + (sec.time / duration) * plotW + barW / 2;
      const y = H - 20 - ((sec.brightness || 0) / maxBright) * plotH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    ctx.fillStyle = '#e0e0e0';
    ctx.font = 'bold 11px monospace';
    ctx.textAlign = 'left';
    ctx.fillText('Energy (bars) + brightness (line)', margin, 15);

    const legend = Object.entries(colors);
    const itemW = 78;
    const startX = Math.max(margin, W - margin - legend.length * itemW);
    const legendY = W < 640 ? 22 : 5;
    legend.forEach(([name, color], i) => {
      const lx = startX + i * itemW;
      ctx.fillStyle = color;
      ctx.fillRect(lx, legendY, 10, 10);
      ctx.fillStyle = '#8b949e';
      ctx.font = '9px monospace';
      ctx.fillText(name, lx + 13, legendY + 9);
    });
  }

  // ---- Transitions ----

  renderTransitions(mixPlan, tracks, titleOf) {
    const container = document.getElementById('transition-list');
    if (!container || !mixPlan) return;
    container.textContent = '';
    const name = (id) => (titleOf ? titleOf(id) : id);

    mixPlan.transitions.forEach((trans, i) => {
      const fromTrack = tracks[trans.from];
      const toTrack = tracks[trans.to];
      const card = document.createElement('div');
      card.className = 'transition-card';

      const h = document.createElement('h4');
      h.textContent = `Transition ${i + 1}: ${name(trans.from)} → ${name(trans.to)}`;
      card.appendChild(h);

      const detail = document.createElement('div');
      detail.className = 'detail';
      const line = (label, value, cls) => {
        const row = document.createElement('div');
        const strong = document.createElement('strong');
        strong.textContent = `${label}: `;
        const span = document.createElement('span');
        if (cls) span.className = cls;
        span.textContent = value;
        row.append(strong, span);
        detail.appendChild(row);
      };
      const compatClass = trans.keyCompat > 0.8 ? 'compat-good' : trans.keyCompat > 0.5 ? 'compat-ok' : 'compat-bad';
      line('Type', `${trans.type} (${trans.technique})`);
      line('BPM', `${trans.fromBpm} → ${trans.toBpm}${trans.ratio && trans.ratio !== 1 ? ' (half/double time)' : ''}, ${Number.isFinite(trans.tempoDiffPct) ? `${trans.tempoDiffPct}% apart` : `diff ${Number(trans.bpmDiff).toFixed(1)}`}`);
      line('Key', `${fromTrack?.key?.camelot || '?'} → ${toTrack?.key?.camelot || '?'} (compatibility ${(trans.keyCompat * 100).toFixed(0)}%)`, compatClass);
      line('Length', trans.transitionBeats ? `${trans.transitionBeats} beats (${trans.crossfadeDuration.toFixed(1)}s)` : `${trans.crossfadeDuration.toFixed(1)}s`);
      line('Points', `starts ${this._formatTime(trans.fromStartPoint)}, out by ${this._formatTime(trans.fromOutPoint)} · incoming from ${this._formatTime(trans.toInPoint)}`);
      line('Tempo change on incoming', trans.sync && Math.abs(trans.rate - 1) > 0.001 ? `${trans.rate.toFixed(3)}x during the blend, then back to 1.000x` : 'none');
      card.appendChild(detail);
      container.appendChild(card);
    });
  }

  // ---- Live playhead on the beat grid ----

  _animate() {
    this._animFrame = requestAnimationFrame(() => this._animate());
    const img = this._beatImage;
    if (!img || !this.beatCanvas || !this.beatCanvas.clientWidth) return;
    if (img.trackId !== this.selectedTrack) return;

    let time = null;
    for (const deck of ['a', 'b']) {
      if (this.engine.deckTrack[deck] === this.selectedTrack && this.engine.audioDecks[deck]?.loaded) {
        time = this.engine.audioDecks[deck].getCurrentTime();
        if (this.engine.audioDecks[deck].isPlaying()) break;
      }
    }
    const x = time === null ? -1 : Math.round((img.margin + (time / img.duration) * img.plotW) * 2) / 2;
    if (x === this._lastPlayheadX) return;
    this._lastPlayheadX = x;

    const ctx = this.beatCanvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(img.canvas, 0, 0);
    if (x >= 0) {
      ctx.setTransform(img.dpr, 0, 0, img.dpr, 0, 0);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, img.H);
      ctx.stroke();
    }
  }

  _formatTime(seconds) {
    if (!Number.isFinite(seconds)) return '?';
    return `${Math.floor(seconds / 60)}:${Math.floor(seconds % 60).toString().padStart(2, '0')}`;
  }
}

window.DebugTools = DebugTools;
