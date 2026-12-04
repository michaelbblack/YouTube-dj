'use strict';

/**
 * Audio analysis for YouTube DJ — pure JavaScript DSP, no native deps.
 *
 * Input:  mono PCM (Float32Array) at 22050 Hz.
 * Output: tempo, beat grid (starting on a downbeat), key, energy profile and
 *         mix-in / mix-out points.
 *
 * Pipeline
 *   1. Onset envelope   — log-compressed mel spectral flux (full band + low band)
 *   2. Tempo            — autocorrelation with a tempo prior, refined on
 *                         multiples of the beat period for sub-0.05 BPM accuracy
 *   3. Beat tracking    — dynamic programming (Ellis 2007)
 *   4. Grid fit         — epoch folding finds the constant-tempo grid that best
 *                         explains the onsets; used when the track is steady,
 *                         otherwise the tracked beats are used as-is
 *   5. Downbeats        — bar phase from bass onsets, harmonic change and
 *                         energy change
 *   6. Key              — chroma + Krumhansl-Kessler profiles → Camelot
 *   7. Energy / mix points
 */

const ANALYSIS_VERSION = 4;

const SR = 22050;
const NFFT = 1024;
const HOP = 256;
const FRAME_RATE = SR / HOP; // 86.13 onset frames per second
const CH_NFFT = 4096;
const CH_HOP = 1024;
const CH_RATE = SR / CH_HOP; // 21.5 chroma frames per second

// Spectral flux peaks slightly before the transient reaches the window centre;
// this constant (seconds) moves reported beat times onto the audible attack.
// Calibrated with test/analyzer.test.js against synthetic clicks and kicks.
const ONSET_LATENCY = 0.0;

// Tempo is always reported inside this range. A beat level outside it is
// read at half / double speed, like DJ software does; the mix planner treats
// half- and double-time as compatible, so the choice of octave is not critical.
const MIN_BPM = 70;
const MAX_BPM = 180;

// ---------------------------------------------------------------------------
// FFT
// ---------------------------------------------------------------------------

class FFT {
  constructor(n) {
    if (n & (n - 1)) throw new Error('FFT size must be a power of two');
    this.n = n;
    const bits = Math.round(Math.log2(n));
    this.rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      const a = (-2 * Math.PI * i) / n;
      this.cos[i] = Math.cos(a);
      this.sin[i] = Math.sin(a);
    }
  }

  /** In-place forward transform. */
  transform(re, im) {
    const n = this.n;
    const rev = this.rev;
    const cos = this.cos;
    const sin = this.sin;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const wr = cos[k];
          const wi = sin[k];
          const a = i + j;
          const b = a + half;
          const tr = wr * re[b] - wi * im[b];
          const ti = wr * im[b] + wi * re[b];
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
  }
}

function hann(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return w;
}

function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

// ---------------------------------------------------------------------------
// Small numeric helpers
// ---------------------------------------------------------------------------

function mean(a) {
  if (!a.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i];
  return s / a.length;
}

function std(a) {
  if (!a.length) return 0;
  const m = mean(a);
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - m) * (a[i] - m);
  return Math.sqrt(s / a.length);
}

function median(a) {
  if (!a.length) return 0;
  const s = Array.from(a).sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function percentile(a, p) {
  if (!a.length) return 0;
  const s = Array.from(a).sort((x, y) => x - y);
  const idx = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))));
  return s[idx];
}

function round(v, digits) {
  const f = Math.pow(10, digits);
  return Math.round(v * f) / f;
}

/** Linear interpolation into an array at a fractional index (clamped). */
function sampleAt(arr, idx) {
  if (idx <= 0) return arr[0] || 0;
  if (idx >= arr.length - 1) return arr[arr.length - 1] || 0;
  const i = Math.floor(idx);
  const f = idx - i;
  return arr[i] * (1 - f) + arr[i + 1] * f;
}

/** Parabolic peak interpolation around integer index i. Returns fractional offset. */
function parabolicOffset(arr, i) {
  if (i <= 0 || i >= arr.length - 1) return 0;
  const a = arr[i - 1];
  const b = arr[i];
  const c = arr[i + 1];
  const den = a - 2 * b + c;
  if (den >= 0) return 0;
  const off = (0.5 * (a - c)) / den;
  return Math.max(-0.5, Math.min(0.5, off));
}

function gaussianSmooth(arr, sigma) {
  if (sigma <= 0) return Float32Array.from(arr);
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const kernel = new Float64Array(2 * radius + 1);
  let ksum = 0;
  for (let i = -radius; i <= radius; i++) {
    kernel[i + radius] = Math.exp(-0.5 * (i / sigma) * (i / sigma));
    ksum += kernel[i + radius];
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= ksum;
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    let s = 0;
    const lo = Math.max(0, i - radius);
    const hi = Math.min(arr.length - 1, i + radius);
    for (let j = lo; j <= hi; j++) s += arr[j] * kernel[j - i + radius];
    out[i] = s;
  }
  return out;
}

/** Index of the last element <= value in a sorted array (-1 if none). */
function lowerIndex(sorted, value) {
  let lo = 0;
  let hi = sorted.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= value) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function nearestIndex(sorted, value) {
  if (!sorted.length) return -1;
  const i = lowerIndex(sorted, value);
  if (i < 0) return 0;
  if (i >= sorted.length - 1) return sorted.length - 1;
  return value - sorted[i] <= sorted[i + 1] - value ? i : i + 1;
}

// ---------------------------------------------------------------------------
// Resampling (only needed for audio that did not come through ffmpeg)
// ---------------------------------------------------------------------------

function resampleTo22050(x, sr) {
  if (sr === SR) return x;
  const ratio = sr / SR;
  // Windowed-sinc low-pass at the new Nyquist, evaluated at each output sample.
  const cutoff = Math.min(1, 1 / ratio) * 0.92;
  const half = 16;
  const outLen = Math.floor(x.length / ratio);
  const out = new Float32Array(outLen);
  for (let n = 0; n < outLen; n++) {
    const pos = n * ratio;
    const base = Math.floor(pos);
    let acc = 0;
    let wsum = 0;
    for (let k = base - half + 1; k <= base + half; k++) {
      if (k < 0 || k >= x.length) continue;
      const d = k - pos;
      const sincArg = Math.PI * d * cutoff;
      const sinc = Math.abs(d) < 1e-9 ? 1 : Math.sin(sincArg) / sincArg;
      const w = 0.5 + 0.5 * Math.cos((Math.PI * d) / half);
      const c = sinc * w;
      acc += x[k] * c;
      wsum += c;
    }
    out[n] = wsum ? acc / wsum : 0;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Onset envelopes
// ---------------------------------------------------------------------------

function melFilterbank(nMels, nfft, sr, fmin, fmax) {
  const hzToMel = (f) => 2595 * Math.log10(1 + f / 700);
  const melToHz = (m) => 700 * (Math.pow(10, m / 2595) - 1);
  const mMin = hzToMel(fmin);
  const mMax = hzToMel(fmax);
  const centers = [];
  for (let i = 0; i < nMels + 2; i++) centers.push(melToHz(mMin + ((mMax - mMin) * i) / (nMels + 1)));
  const binHz = sr / nfft;
  const filters = [];
  for (let m = 0; m < nMels; m++) {
    const lo = centers[m];
    const mid = centers[m + 1];
    const hi = centers[m + 2];
    const start = Math.max(1, Math.floor(lo / binHz));
    const end = Math.min(nfft / 2, Math.ceil(hi / binHz));
    const weights = [];
    let any = false;
    for (let k = start; k <= end; k++) {
      const f = k * binHz;
      let w = 0;
      if (f > lo && f <= mid) w = (f - lo) / (mid - lo);
      else if (f > mid && f < hi) w = (hi - f) / (hi - mid);
      weights.push(w);
      if (w > 0) any = true;
    }
    if (!any) {
      // Band narrower than one FFT bin: give it the nearest bin.
      const k = Math.max(1, Math.round(mid / binHz));
      filters.push({ start: k, weights: [1], center: mid });
    } else {
      filters.push({ start, weights, center: mid });
    }
  }
  return filters;
}

/**
 * Log-compressed mel spectral flux. Frame t is centred on sample t*HOP.
 * Returns { full, low } onset strength envelopes.
 */
function computeOnsetEnvelopes(x, gain) {
  const nFrames = Math.floor(x.length / HOP) + 1;
  const fft = new FFT(NFFT);
  const win = hann(NFFT);
  const nMels = 40;
  const filters = melFilterbank(nMels, NFFT, SR, 30, 9000);
  const isLow = filters.map((f) => f.center < 180);
  const lag = 2;
  const hist = [];
  for (let i = 0; i <= lag; i++) hist.push(new Float32Array(nMels));

  const full = new Float32Array(nFrames);
  const low = new Float32Array(nFrames);
  const re = new Float64Array(NFFT);
  const im = new Float64Array(NFFT);
  const mag = new Float64Array(NFFT / 2 + 1);
  const scale = (gain * 2) / NFFT;
  const GAMMA = 200;
  const half = NFFT / 2;

  for (let t = 0; t < nFrames; t++) {
    const start = t * HOP - half;
    for (let i = 0; i < NFFT; i++) {
      const idx = start + i;
      re[i] = idx >= 0 && idx < x.length ? x[idx] * win[i] : 0;
      im[i] = 0;
    }
    fft.transform(re, im);
    for (let k = 0; k <= half; k++) mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * scale;

    const cur = hist[t % (lag + 1)];
    const prev = hist[(t + 1) % (lag + 1)]; // the frame `lag` steps back
    let f = 0;
    let l = 0;
    for (let m = 0; m < nMels; m++) {
      const flt = filters[m];
      let e = 0;
      const w = flt.weights;
      for (let i = 0; i < w.length; i++) e += w[i] * mag[flt.start + i];
      const y = Math.log1p(GAMMA * e);
      cur[m] = y;
      if (t >= lag) {
        const d = y - prev[m];
        if (d > 0) {
          f += d;
          if (isLow[m]) l += d;
        }
      }
    }
    full[t] = f;
    low[t] = l;
  }
  return { full, low };
}

// ---------------------------------------------------------------------------
// 2. Tempo
// ---------------------------------------------------------------------------

/** Unbiased, normalised autocorrelation via FFT. */
function autocorrelation(env) {
  const n = env.length;
  const m = mean(env);
  const size = nextPow2(2 * n);
  const fft = new FFT(size);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let i = 0; i < n; i++) re[i] = env[i] - m;
  fft.transform(re, im);
  for (let i = 0; i < size; i++) {
    re[i] = re[i] * re[i] + im[i] * im[i];
    im[i] = 0;
  }
  fft.transform(re, im); // power spectrum is real+even, so forward == inverse (unscaled)
  const maxLag = Math.floor(n / 2);
  const acf = new Float64Array(maxLag + 1);
  const r0 = re[0] / n || 1;
  for (let lag = 0; lag <= maxLag; lag++) acf[lag] = re[lag] / (n - lag) / r0;
  return acf;
}

function tempoPrior(bpm) {
  const z = Math.log2(bpm / 120) / 0.9;
  return Math.exp(-0.5 * z * z);
}

/**
 * Sharpen a period estimate using autocorrelation peaks at multiples of it:
 * a peak at k beats pins the period k times more precisely. Stops as soon as
 * the long-lag peak fades (tempo drift).
 */
function refinePeriod(acf, period0, baseStrength) {
  let period = period0;
  let refinedMultiple = 1;
  for (const k of [2, 4, 8, 16, 32, 64]) {
    const target = k * period;
    if (target + 4 >= acf.length) break;
    const centre = Math.round(target);
    let bi = -1;
    let bv = -Infinity;
    for (let lag = centre - 2; lag <= centre + 2; lag++) {
      if (acf[lag] > bv) { bv = acf[lag]; bi = lag; }
    }
    const isPeak = acf[bi] >= acf[bi - 1] && acf[bi] >= acf[bi + 1];
    if (!isPeak || bv < 0.3 * baseStrength || bv <= 0) break;
    period = (bi + parabolicOffset(acf, bi)) / k;
    refinedMultiple = k;
  }
  return { period, refinedMultiple };
}

/**
 * Estimate the beat period in onset frames.
 * `foldEnv` is the smoothed onset envelope used to check candidates against
 * the actual onsets.
 * Returns { period, bpm, coarseBpm, strength, refinedMultiple, candidates }.
 */
function estimateTempo(env, foldEnv) {
  const acf = autocorrelation(env);
  const lagFor = (bpm) => (FRAME_RATE * 60) / bpm;
  const minLag = Math.max(2, Math.ceil(lagFor(MAX_BPM) + 1e-9));
  const maxLag = Math.min(acf.length - 2, Math.floor(lagFor(MIN_BPM)));

  // Peak height with sub-lag interpolation (fast tempos have peaks between lags).
  const peakValue = (lag) => {
    const off = parabolicOffset(acf, lag);
    return acf[lag] - 0.25 * (acf[lag - 1] - acf[lag + 1]) * off;
  };

  const candidates = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (acf[lag] > acf[lag - 1] && acf[lag] >= acf[lag + 1] && acf[lag] > 0) {
      const exact = lag + parabolicOffset(acf, lag);
      const bpm = (FRAME_RATE * 60) / exact;
      const v = peakValue(lag);
      candidates.push({ lag, exact, acf: v, score: v * tempoPrior(bpm), bpm });
    }
  }
  if (!candidates.length) {
    const period = lagFor(120);
    return { period, bpm: 120, strength: 0, refinedMultiple: 1, candidates: [], coarseBpm: 120 };
  }
  candidates.sort((a, b) => b.score - a.score);
  let best = candidates[0];

  // Syncopated and swung music has autocorrelation peaks of similar height at
  // 2:3 or 4:5 of the real tempo. Check the leading candidates against the
  // onsets themselves: a grid at the real tempo collects far more onset
  // energy than one at a related-but-wrong tempo.
  if (foldEnv) {
    const shortlist = candidates.filter((c) => c.score >= 0.7 * best.score).slice(0, 4);
    if (shortlist.length > 1) {
      for (const c of shortlist) {
        const r = refinePeriod(acf, c.exact, c.acf);
        c.contrast = fitGrid(foldEnv, r.period, 0, foldEnv.length, 0.004).contrast;
      }
      for (const c of shortlist) {
        if (c !== best && c.contrast > 1.15 * best.contrast) best = c;
      }
    }
  }

  // Octave check. The prior alone cannot tell 87 from 174 BPM, so look at how
  // periodic the neighbouring metrical levels are:
  //  - if twice the tempo is just as periodic, the faster level is the beat;
  //  - if half the tempo is clearly more periodic, the slower level is the beat.
  const peakNear = (lag) => {
    let found = null;
    for (const c of candidates) {
      if (Math.abs(c.exact - lag) <= Math.max(1, lag * 0.04) && (!found || c.acf > found.acf)) found = c;
    }
    return found;
  };
  const faster = peakNear(best.exact / 2);
  const slower = peakNear(best.exact * 2);
  if (faster && faster.acf >= 0.9 * best.acf) best = faster;
  else if (slower && slower.acf >= 1.2 * best.acf) best = slower;

  const coarseBpm = (FRAME_RATE * 60) / best.exact;
  const refined = refinePeriod(acf, best.exact, best.acf);

  return {
    period: refined.period,
    bpm: (FRAME_RATE * 60) / refined.period,
    coarseBpm,
    strength: best.acf,
    refinedMultiple: refined.refinedMultiple,
    candidates: candidates.slice(0, 5).map((c) => ({ bpm: round(c.bpm, 2), acf: round(c.acf, 3), ...(c.contrast ? { contrast: round(c.contrast, 2) } : {}) })),
  };
}

// ---------------------------------------------------------------------------
// 3. Beat tracking (dynamic programming)
// ---------------------------------------------------------------------------

function trackBeats(localScore, period, tightness = 100) {
  const n = localScore.length;
  const cum = new Float64Array(n);
  const back = new Int32Array(n).fill(-1);
  const lo = Math.round(2 * period);
  const hi = Math.max(1, Math.round(period / 2));
  const penalty = new Float64Array(lo + 1);
  for (let d = hi; d <= lo; d++) {
    const lg = Math.log(d / period);
    penalty[d] = -tightness * lg * lg;
  }
  let maxScore = 0;
  for (let i = 0; i < n; i++) if (localScore[i] > maxScore) maxScore = localScore[i];
  const startThreshold = 0.01 * maxScore;
  let firstBeat = true;

  for (let i = 0; i < n; i++) {
    let best = -Infinity;
    let bestJ = -1;
    for (let d = hi; d <= lo; d++) {
      const j = i - d;
      if (j < 0) break;
      const v = cum[j] + penalty[d];
      if (v > best) { best = v; bestJ = j; }
    }
    if (bestJ < 0) best = 0;
    cum[i] = localScore[i] + best;
    if (firstBeat && localScore[i] < startThreshold) {
      back[i] = -1;
    } else {
      back[i] = bestJ;
      firstBeat = false;
    }
  }

  // Last beat: the last local maximum of the cumulative score that is not weak.
  const peaks = [];
  for (let i = 1; i < n - 1; i++) if (cum[i] > cum[i - 1] && cum[i] >= cum[i + 1]) peaks.push(i);
  if (!peaks.length) return [];
  const med = median(peaks.map((i) => cum[i]));
  let last = peaks[peaks.length - 1];
  for (let p = peaks.length - 1; p >= 0; p--) {
    if (cum[peaks[p]] * 2 > med) { last = peaks[p]; break; }
  }

  const beats = [];
  for (let i = last; i >= 0; i = back[i]) {
    beats.push(i);
    if (back[i] < 0) break;
  }
  beats.reverse();

  // Trim weak beats at both ends (silence, fades).
  if (beats.length > 4) {
    const vals = beats.map((b) => localScore[b]);
    const smooth = vals.map((_, i) => {
      let s = 0;
      let w = 0;
      for (let k = -2; k <= 2; k++) {
        const j = i + k;
        if (j < 0 || j >= vals.length) continue;
        const ww = 3 - Math.abs(k);
        s += vals[j] * ww;
        w += ww;
      }
      return s / w;
    });
    let rms = 0;
    for (const v of smooth) rms += v * v;
    rms = Math.sqrt(rms / smooth.length);
    const thr = 0.5 * rms;
    let a = 0;
    let b = beats.length - 1;
    while (a < b && smooth[a] <= thr) a++;
    while (b > a && smooth[b] <= thr) b--;
    return beats.slice(a, b + 1);
  }
  return beats;
}

// ---------------------------------------------------------------------------
// 4. Constant-tempo grid fit (epoch folding)
// ---------------------------------------------------------------------------

const FOLD_BINS = 64;

function foldScore(env, period, from, to, bins, hist) {
  hist.fill(0);
  const inv = 1 / period;
  for (let i = from; i < to; i++) {
    const ph = i * inv;
    const b = ((ph - Math.floor(ph)) * bins) | 0;
    hist[b] += env[i];
  }
  let best = -Infinity;
  let bestBin = 0;
  for (let b = 0; b < bins; b++) {
    const v = 0.25 * hist[(b + bins - 1) % bins] + 0.5 * hist[b] + 0.25 * hist[(b + 1) % bins];
    if (v > best) { best = v; bestBin = b; }
  }
  return { score: best, bin: bestBin };
}

/**
 * Search around `period0` for the period/phase whose comb collects the most
 * onset energy between frames [from, to). `relRange` is the half-width of the
 * search as a fraction of the period.
 */
function fitGrid(env, period0, from, to, relRange) {
  const span = Math.max(1, to - from);
  const hist = new Float64Array(FOLD_BINS);
  let best = { score: -Infinity, period: period0, bin: 0 };

  // Coarse pass: steps that drift at most ~1 frame across the span.
  const coarseStep = (period0 * 1.0) / span;
  const nCoarse = Math.min(4000, Math.ceil((period0 * relRange) / coarseStep));
  for (let s = -nCoarse; s <= nCoarse; s++) {
    const p = period0 + s * coarseStep;
    const r = foldScore(env, p, from, to, FOLD_BINS, hist);
    if (r.score > best.score) best = { score: r.score, period: p, bin: r.bin };
  }
  // Fine pass around the coarse winner.
  const fineStep = coarseStep / 8;
  const centre = best.period;
  for (let s = -10; s <= 10; s++) {
    const p = centre + s * fineStep;
    const r = foldScore(env, p, from, to, FOLD_BINS, hist);
    if (r.score > best.score) best = { score: r.score, period: p, bin: r.bin };
  }

  // Phase with sub-bin precision.
  foldScore(env, best.period, from, to, FOLD_BINS, hist);
  const sm = new Float64Array(FOLD_BINS + 2);
  for (let b = -1; b <= FOLD_BINS; b++) {
    const i = (b + FOLD_BINS) % FOLD_BINS;
    sm[b + 1] = 0.25 * hist[(i + FOLD_BINS - 1) % FOLD_BINS] + 0.5 * hist[i] + 0.25 * hist[(i + 1) % FOLD_BINS];
  }
  const off = parabolicOffset(sm, best.bin + 1);
  // Bin b covers phases [b, b+1)/bins, so its centre is b + 0.5.
  let phase = ((best.bin + 0.5 + off) / FOLD_BINS) * best.period;
  phase = ((phase % best.period) + best.period) % best.period;

  let total = 0;
  for (let b = 0; b < FOLD_BINS; b++) total += hist[b];
  const contrast = total > 0 ? (best.score * FOLD_BINS) / total : 0;

  return { period: best.period, phase, contrast };
}

/**
 * Polish a constant-tempo grid by regressing the actual onset peaks nearest to
 * each grid beat against the beat index. Folding gets the grid to within a few
 * milliseconds; this removes the remaining drift.
 */
function polishGrid(env, period, phase, from, to) {
  const tol = Math.max(2, Math.round(period * 0.07));
  const ks = [];
  const ts = [];
  const vals = [];
  const kStart = Math.ceil((from - phase) / period);
  for (let k = kStart; ; k++) {
    const g = phase + k * period;
    if (g >= to - 1) break;
    const c = Math.round(g);
    if (c - tol < 1 || c + tol >= env.length - 1) continue;
    let bi = c;
    for (let i = c - tol; i <= c + tol; i++) if (env[i] > env[bi]) bi = i;
    if (!(env[bi] >= env[bi - 1] && env[bi] >= env[bi + 1])) continue; // not a real peak
    ks.push(k);
    ts.push(bi + parabolicOffset(env, bi));
    vals.push(env[bi]);
  }
  if (ks.length < 12) return { period, phase, used: 0 };
  // Ignore faint peaks (noise between hits).
  const floor = 0.35 * median(vals);
  let idx = [];
  for (let i = 0; i < ks.length; i++) if (vals[i] >= floor) idx.push(i);

  let p = period;
  let ph = phase;
  for (let iter = 0; iter < 4; iter++) {
    if (idx.length < 12) break;
    let sx = 0, sy = 0, sxy = 0, sxx = 0;
    const n = idx.length;
    for (const i of idx) { sx += ks[i]; sy += ts[i]; sxy += ks[i] * ts[i]; sxx += ks[i] * ks[i]; }
    const den = n * sxx - sx * sx;
    if (den === 0) break;
    const slope = (n * sxy - sx * sy) / den;
    const icpt = (sy - slope * sx) / n;
    if (!(slope > 0) || Math.abs(slope - period) / period > 0.01) break;
    p = slope;
    ph = icpt;
    const res = idx.map((i) => ts[i] - (ph + ks[i] * p));
    const sd = Math.sqrt(res.reduce((a, r) => a + r * r, 0) / res.length);
    const cut = Math.max(0.75, 2.5 * sd);
    const next = idx.filter((_, j) => Math.abs(res[j]) <= cut);
    if (next.length === idx.length) break;
    idx = next;
  }
  ph = ((ph % p) + p) % p;
  return { period: p, phase: ph, used: idx.length };
}

// ---------------------------------------------------------------------------
// Chroma / spectral features
// ---------------------------------------------------------------------------

/**
 * One pass over the signal with a 4096-point STFT.
 * Returns per-frame chroma (12 bins), spectral centroid and frame energy.
 */
function computeChromaFeatures(x, gain) {
  const nFrames = Math.floor(x.length / CH_HOP) + 1;
  const fft = new FFT(CH_NFFT);
  const win = hann(CH_NFFT);
  const half = CH_NFFT / 2;
  const binHz = SR / CH_NFFT;

  // Chroma from spectral peaks between 100 Hz and 2 kHz. Using only the peaks
  // (with interpolated frequency) keeps window leakage from smearing a note
  // into its neighbouring semitones. Below ~100 Hz the bins are wider than a
  // semitone; bass notes are still represented through their harmonics.
  const kLo = Math.ceil(100 / binHz);
  const kHi = Math.floor(2000 / binHz);
  const mags = new Float64Array(half + 1);

  const chroma = new Float32Array(nFrames * 12);
  const centroid = new Float32Array(nFrames);
  const energy = new Float32Array(nFrames);
  const re = new Float64Array(CH_NFFT);
  const im = new Float64Array(CH_NFFT);
  const scale = (gain * 2) / CH_NFFT;

  for (let t = 0; t < nFrames; t++) {
    const start = t * CH_HOP - half;
    for (let i = 0; i < CH_NFFT; i++) {
      const idx = start + i;
      re[i] = idx >= 0 && idx < x.length ? x[idx] * win[i] : 0;
      im[i] = 0;
    }
    fft.transform(re, im);
    let wsum = 0;
    let msum = 0;
    let e = 0;
    let bandMax = 0;
    const base = t * 12;
    for (let k = 1; k < half; k++) {
      const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * scale;
      mags[k] = m;
      wsum += k * binHz * m;
      msum += m;
      e += m * m;
      if (k >= kLo && k <= kHi && m > bandMax) bandMax = m;
    }
    const floor = bandMax * 0.02;
    for (let k = kLo; k <= kHi; k++) {
      const m = mags[k];
      if (m <= floor || m < mags[k - 1] || m < mags[k + 1]) continue;
      // Parabolic interpolation on log magnitude gives the true peak frequency.
      const la = Math.log(mags[k - 1] + 1e-12);
      const lb = Math.log(m + 1e-12);
      const lc = Math.log(mags[k + 1] + 1e-12);
      const den = la - 2 * lb + lc;
      const off = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (la - lc)) / den)) : 0;
      const pitch = 69 + 12 * Math.log2(((k + off) * binHz) / 440);
      const nearest = Math.round(pitch);
      const dist = Math.abs(pitch - nearest); // 0 .. 0.5 semitone
      const w = Math.cos(dist * Math.PI); // 1 on pitch, 0 half-way between notes
      chroma[base + (((nearest % 12) + 12) % 12)] += Math.sqrt(m) * w * w;
    }
    centroid[t] = msum > 1e-9 ? wsum / msum : 0;
    energy[t] = e;
  }
  return { chroma, centroid, energy, nFrames };
}

// ---------------------------------------------------------------------------
// 6. Key
// ---------------------------------------------------------------------------

const KEY_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const CAMELOT_MAJOR = { B: '1B', 'F#': '2B', 'C#': '3B', 'G#': '4B', 'D#': '5B', 'A#': '6B', F: '7B', C: '8B', G: '9B', D: '10B', A: '11B', E: '12B' };
const CAMELOT_MINOR = { 'G#': '1A', 'D#': '2A', 'A#': '3A', F: '4A', C: '5A', G: '6A', D: '7A', A: '8A', E: '9A', B: '10A', 'F#': '11A', 'C#': '12A' };

function pearson(x, y) {
  const n = x.length;
  let sx = 0, sy = 0, sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    sx += x[i]; sy += y[i]; sxy += x[i] * y[i]; sxx += x[i] * x[i]; syy += y[i] * y[i];
  }
  const den = Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
  return den === 0 ? 0 : (n * sxy - sx * sy) / den;
}

function detectKey(features, fromFrame, toFrame) {
  const { chroma, energy } = features;
  const total = new Float64Array(12);
  const eVals = [];
  for (let t = fromFrame; t < toFrame; t++) eVals.push(energy[t]);
  const gate = 0.05 * percentile(eVals, 90);
  let used = 0;
  for (let t = fromFrame; t < toFrame; t++) {
    if (energy[t] < gate) continue;
    let mx = 0;
    for (let c = 0; c < 12; c++) if (chroma[t * 12 + c] > mx) mx = chroma[t * 12 + c];
    if (mx <= 0) continue;
    for (let c = 0; c < 12; c++) total[c] += chroma[t * 12 + c] / mx;
    used++;
  }
  if (!used) return { key: 'C', mode: 'major', camelot: '8B', confidence: 0, chroma: Array(12).fill(0) };

  const scores = [];
  for (let k = 0; k < 12; k++) {
    const rotated = new Float64Array(12);
    for (let j = 0; j < 12; j++) rotated[j] = total[(j + k) % 12];
    scores.push({ key: KEY_NAMES[k], mode: 'major', r: pearson(rotated, KK_MAJOR) });
    scores.push({ key: KEY_NAMES[k], mode: 'minor', r: pearson(rotated, KK_MINOR) });
  }
  scores.sort((a, b) => b.r - a.r);
  const best = scores[0];
  const camelot = (best.mode === 'major' ? CAMELOT_MAJOR : CAMELOT_MINOR)[best.key] || '?';
  const mx = Math.max(...total);
  return {
    key: best.key,
    mode: best.mode,
    camelot,
    confidence: round(best.r, 3),
    margin: round(best.r - scores[1].r, 3),
    chroma: Array.from(total, (v) => round(v / mx, 3)),
  };
}

// ---------------------------------------------------------------------------
// 5. Downbeats
// ---------------------------------------------------------------------------

function zscores(a) {
  const m = mean(a);
  const s = std(a) || 1;
  return a.map((v) => (v - m) / s);
}

/**
 * Pick which of the four beat positions is "the one".
 * Evidence: bass onsets, chord/harmony changes and energy changes all tend
 * to land on bar lines.
 */
function estimateBarPhase(beatTimes, lowEnv, features) {
  const n = beatTimes.length;
  if (n < 16) return { phase: 0, confidence: 0, scores: [0, 0, 0, 0] };

  const low = new Array(n);
  for (let k = 0; k < n; k++) {
    const f = beatTimes[k] * FRAME_RATE;
    let mx = 0;
    for (let d = -2; d <= 2; d++) {
      const v = sampleAt(lowEnv, f + d);
      if (v > mx) mx = v;
    }
    low[k] = mx;
  }

  // Beat-synchronous chroma and energy.
  const beatChroma = [];
  const beatEnergy = new Array(n).fill(0);
  for (let k = 0; k < n; k++) {
    const t0 = beatTimes[k];
    const t1 = k + 1 < n ? beatTimes[k + 1] : t0 + (beatTimes[k] - beatTimes[k - 1]);
    const f0 = Math.max(0, Math.round(t0 * CH_RATE));
    const f1 = Math.min(features.nFrames, Math.max(f0 + 1, Math.round(t1 * CH_RATE)));
    const c = new Float64Array(12);
    let e = 0;
    for (let f = f0; f < f1; f++) {
      for (let p = 0; p < 12; p++) c[p] += features.chroma[f * 12 + p];
      e += features.energy[f];
    }
    let norm = 0;
    for (let p = 0; p < 12; p++) norm += c[p] * c[p];
    norm = Math.sqrt(norm) || 1;
    for (let p = 0; p < 12; p++) c[p] /= norm;
    beatChroma.push(c);
    beatEnergy[k] = Math.log10(1e-9 + e / Math.max(1, f1 - f0));
  }

  const harm = new Array(n).fill(0);
  const enr = new Array(n).fill(0);
  for (let k = 2; k < n - 2; k++) {
    // Harmony before vs. after this beat (two beats each side).
    let dot = 0;
    for (let p = 0; p < 12; p++) {
      const before = beatChroma[k - 1][p] + beatChroma[k - 2][p];
      const after = beatChroma[k][p] + beatChroma[k + 1][p];
      dot += before * after;
    }
    harm[k] = 1 - dot / 4;
    enr[k] = Math.abs(beatEnergy[k] + beatEnergy[k + 1] - beatEnergy[k - 1] - beatEnergy[k - 2]);
  }

  const zl = zscores(low);
  const zh = zscores(harm);
  const ze = zscores(enr);
  const scores = [0, 0, 0, 0];
  const counts = [0, 0, 0, 0];
  for (let k = 2; k < n - 2; k++) {
    const b = k % 4;
    scores[b] += 0.6 * zl[k] + 1.0 * zh[k] + 0.6 * ze[k];
    counts[b]++;
  }
  for (let b = 0; b < 4; b++) scores[b] = counts[b] ? scores[b] / counts[b] : 0;
  let phase = 0;
  for (let b = 1; b < 4; b++) if (scores[b] > scores[phase]) phase = b;
  const sorted = [...scores].sort((a, b) => b - a);
  return { phase, confidence: round(sorted[0] - sorted[1], 3), scores: scores.map((s) => round(s, 3)) };
}

// ---------------------------------------------------------------------------
// 7. Energy profile & mix points
// ---------------------------------------------------------------------------

function computeRmsCurve(x, windowSeconds) {
  const w = Math.round(windowSeconds * SR);
  const n = Math.ceil(x.length / w);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = i * w;
    const b = Math.min(x.length, a + w);
    let s = 0;
    for (let j = a; j < b; j++) s += x[j] * x[j];
    out[i] = Math.sqrt(s / Math.max(1, b - a));
  }
  return out;
}

function computeEnergySections(x, features, duration) {
  const sectionSeconds = 4;
  const rms = computeRmsCurve(x, sectionSeconds);
  const sections = [];
  for (let i = 0; i < rms.length; i++) {
    const t0 = i * sectionSeconds;
    if (t0 >= duration) break;
    const f0 = Math.round(t0 * CH_RATE);
    const f1 = Math.min(features.nFrames, Math.round((t0 + sectionSeconds) * CH_RATE));
    let c = 0;
    let n = 0;
    for (let f = f0; f < f1; f++) {
      if (features.centroid[f] > 0) { c += features.centroid[f]; n++; }
    }
    sections.push({ time: t0, energy: rms[i], brightness: n ? c / n : 0 });
  }
  const ref = Math.max(percentile(sections.map((s) => s.energy), 97), 1e-6);
  for (const s of sections) {
    s.energy_norm = round(Math.min(1, s.energy / ref), 3);
    s.energy = round(s.energy, 5);
    s.brightness = round(s.brightness, 1);
  }
  return sections;
}

function classifySegments(sections) {
  return sections.map((sec, i) => {
    const prev = i > 0 ? sections[i - 1].energy_norm : sec.energy_norm;
    let type;
    if (sec.energy_norm < 0.3) type = 'breakdown';
    else if (sec.energy_norm > 0.8) type = 'peak';
    else if (sec.energy_norm - prev > 0.25) type = 'buildup';
    else if (prev - sec.energy_norm > 0.25) type = 'drop';
    else type = 'mid';
    return { time: sec.time, type, energy: sec.energy_norm };
  });
}

/**
 * Where the music (as opposed to silence, intros, fade tails) starts and ends.
 */
function findMusicBounds(x, duration) {
  const rms = computeRmsCurve(x, 0.5);
  const loud = Array.from(rms).filter((v) => v > 1e-4);
  if (!loud.length) return { start: 0, end: duration };
  const ref = median(loud);
  const thr = 0.25 * ref;
  let start = 0;
  for (let i = 0; i < rms.length; i++) {
    // Sustained level for the next 2 seconds, not a one-off click.
    let ok = rms[i] >= thr;
    if (ok) {
      let s = 0;
      let n = 0;
      for (let j = i; j < Math.min(rms.length, i + 4); j++) { s += rms[j]; n++; }
      ok = s / n >= thr;
    }
    if (ok) { start = i * 0.5; break; }
  }
  let end = duration;
  for (let i = rms.length - 1; i >= 0; i--) {
    let ok = rms[i] >= thr;
    if (ok) {
      let s = 0;
      let n = 0;
      for (let j = i; j > Math.max(-1, i - 4); j--) { s += rms[j]; n++; }
      ok = s / n >= thr;
    }
    if (ok) { end = Math.min(duration, (i + 1) * 0.5); break; }
  }
  if (end <= start) return { start: 0, end: duration };
  return { start, end };
}

function findMixPoints(grid, bounds, duration) {
  const n = grid.length;
  if (n < 8) {
    return { mix_in: round(Math.max(0, bounds.start), 3), mix_out: round(Math.max(0, Math.min(duration - 0.5, bounds.end)), 3) };
  }
  // First downbeat at/after the music starts.
  let inIdx = 0;
  for (let i = 0; i < n; i += 4) {
    if (grid[i] >= bounds.start - 0.08) { inIdx = i; break; }
  }
  // Last downbeat before the music ends (leave a little tail so the outgoing
  // track is still sounding when the fade completes).
  const limit = Math.min(bounds.end, duration - 0.75);
  let outIdx = Math.floor((n - 1) / 4) * 4;
  for (let i = outIdx; i >= 0; i -= 4) {
    if (grid[i] <= limit) { outIdx = i; break; }
  }
  if (outIdx - inIdx < 16) {
    // Degenerate bounds (very short or oddly shaped track): use the whole grid.
    inIdx = 0;
    outIdx = Math.floor((n - 1) / 4) * 4;
  }
  return { mix_in: grid[inIdx], mix_out: grid[outIdx] };
}

// ---------------------------------------------------------------------------
// Tempo helpers
// ---------------------------------------------------------------------------

/** Bring a tempo into the reporting range by octaves (used by the planner). */
function foldBpm(bpm) {
  if (!isFinite(bpm) || bpm <= 0) return 120;
  let b = bpm;
  while (b < MIN_BPM) b *= 2;
  while (b >= MAX_BPM) b /= 2;
  return b;
}

/** Least-squares tempo (BPM) of the beats inside [t0, t1]. */
function localTempo(grid, t0, t1, fallback) {
  const a = lowerIndex(grid, t0 - 1e-6) + 1; // first beat >= t0
  const b = lowerIndex(grid, t1 + 1e-6);     // last beat <= t1
  const n = b - a + 1;
  if (n < 6) return fallback;
  let sx = 0, sy = 0, sxy = 0, sxx = 0;
  for (let i = 0; i < n; i++) {
    sx += i; sy += grid[a + i]; sxy += i * grid[a + i]; sxx += i * i;
  }
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  if (!(slope > 0)) return fallback;
  return 60 / slope;
}

function estimateGenre(bpm, sections, beatContrast) {
  const active = sections.filter((s) => s.energy_norm > 0.3);
  const src = active.length ? active : sections;
  const brightness = mean(src.map((s) => s.brightness));
  const energy = mean(src.map((s) => s.energy));
  let hint;
  if (beatContrast < 1.6) hint = 'ambient/acoustic';
  else if (bpm >= 160) hint = 'drum & bass';
  else if (bpm >= 136) hint = brightness > 1900 ? 'trance/hard dance' : 'trap/dubstep';
  else if (bpm >= 118) hint = beatContrast > 3 ? 'house/edm' : 'pop/dance';
  else if (bpm >= 100) hint = brightness > 1900 ? 'pop/rock' : 'funk/disco';
  else hint = brightness < 1700 ? 'hip-hop/r&b' : 'pop/downtempo';
  return { genre_hint: hint, spectral_centroid: round(brightness, 1), rms_energy: round(energy, 5) };
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

/**
 * @param {Float32Array} samples mono PCM
 * @param {number} sampleRate
 * @param {{videoId?: string}} [opts]
 */
function analyzePCM(samples, sampleRate, opts = {}) {
  const t0 = Date.now();
  const x = sampleRate === SR ? samples : resampleTo22050(samples, sampleRate);
  const duration = x.length / SR;
  if (duration < 10) throw new Error(`Audio is too short to analyze (${duration.toFixed(1)}s)`);

  // Loudness normalisation so thresholds behave the same for quiet and loud masters.
  let sq = 0;
  let peak = 0;
  for (let i = 0; i < x.length; i++) {
    sq += x[i] * x[i];
    const a = Math.abs(x[i]);
    if (a > peak) peak = a;
  }
  const rms = Math.sqrt(sq / x.length);
  if (rms < 1e-5) throw new Error('Audio is silent');
  const gain = Math.min(100, 0.1 / rms);

  // 1. Onsets
  const { full, low } = computeOnsetEnvelopes(x, gain);
  const sFull = std(full) || 1;
  const sLow = std(low) || 1;
  const nFrames = full.length;
  const combined = new Float32Array(nFrames);
  for (let i = 0; i < nFrames; i++) combined[i] = full[i] / sFull + 0.75 * (low[i] / sLow);

  // 2. Tempo
  const foldEnv = gaussianSmooth(combined, 1.5);
  const tempo = estimateTempo(combined, foldEnv);
  const period = tempo.period;

  // 3. Beat tracking
  const localScore = gaussianSmooth(combined, Math.max(0.8, period / 32));
  const dpFrames = trackBeats(localScore, period);
  const refine = (f) => f + parabolicOffset(localScore, f);
  const dpBeats = dpFrames.map((f) => refine(f) / FRAME_RATE + ONSET_LATENCY).filter((t) => t >= 0 && t < duration);

  // Tempo implied by the tracked beats (median interval).
  const intervals = [];
  for (let i = 1; i < dpBeats.length; i++) intervals.push(dpBeats[i] - dpBeats[i - 1]);
  const trackerBpm = intervals.length ? 60 / median(intervals) : tempo.bpm;

  // 4. Constant-tempo grid over the region that actually has beats.
  const regionFrom = dpFrames.length ? Math.max(0, dpFrames[0] - Math.round(period)) : 0;
  const regionTo = dpFrames.length ? Math.min(nFrames, dpFrames[dpFrames.length - 1] + Math.round(period)) : nFrames;
  const relRange = Math.max(0.002, Math.min(0.03, 2 / (tempo.refinedMultiple * period)));
  const fit = fitGrid(foldEnv, period, regionFrom, regionTo, relRange);
  const polished = polishGrid(foldEnv, fit.period, fit.phase, regionFrom, regionTo);
  fit.period = polished.period;
  fit.phase = polished.phase;

  const fixedPeriodSec = fit.period / FRAME_RATE;
  const fixedPhaseSec = fit.phase / FRAME_RATE + ONSET_LATENCY;
  const fixedGrid = [];
  {
    let k0 = Math.ceil((0.02 - fixedPhaseSec) / fixedPeriodSec);
    for (let k = k0; ; k++) {
      const t = fixedPhaseSec + k * fixedPeriodSec;
      if (t >= duration - 0.02) break;
      fixedGrid.push(t);
    }
  }

  // How well does the fixed grid agree with the tracked beats?
  let agree = 0;
  for (const b of dpBeats) {
    const i = nearestIndex(fixedGrid, b);
    if (i >= 0 && Math.abs(fixedGrid[i] - b) <= 0.04) agree++;
  }
  const agreement = dpBeats.length ? agree / dpBeats.length : 0;
  const steady = dpBeats.length >= 16 && agreement >= 0.8 && fit.contrast >= 1.3;

  // How much onset energy sits on the tracked beats compared with elsewhere.
  let onBeats = 0;
  for (const f of dpFrames) onBeats += localScore[f];
  const beatSalience = dpFrames.length ? (onBeats / dpFrames.length) / (mean(localScore) || 1) : 0;

  // Robust spread of the tracked beat intervals (0 = metronomic).
  const medInterval = intervals.length ? median(intervals) : fixedPeriodSec;
  const intervalCv = intervals.length
    ? (1.4826 * median(intervals.map((v) => Math.abs(v - medInterval)))) / medInterval
    : 1;

  let gridMode;
  let grid;
  if (steady) {
    gridMode = 'fixed';
    grid = fixedGrid;
  } else if (dpBeats.length >= 16) {
    // Tempo drifts (live drummer, rubato): keep the tracked beats and extend
    // them to the ends of the file so mix points always sit on the grid.
    gridMode = 'dynamic';
    grid = dpBeats.slice();
    const head = median(intervals.slice(0, 8));
    const tail = median(intervals.slice(-8));
    while (grid[0] - head > 0.02) grid.unshift(grid[0] - head);
    while (grid[grid.length - 1] + tail < duration - 0.02) grid.push(grid[grid.length - 1] + tail);
  } else {
    // Nothing clearly rhythmic: nominal grid so the track is still playable.
    gridMode = 'nominal';
    grid = fixedGrid;
  }
  // Beat-matching is only attempted when the grid is trustworthy.
  const syncable = gridMode === 'fixed' || (gridMode === 'dynamic' && intervalCv <= 0.06 && beatSalience >= 2.5);

  // 5. Downbeats — drop leading beats so the grid starts on a "one".
  const features = computeChromaFeatures(x, gain);
  const bar = estimateBarPhase(grid, low, features);
  if (bar.phase > 0) grid = grid.slice(bar.phase);

  // Tempo (always consistent with the grid: bpm = 60 / beat interval)
  const beatInterval = gridMode === 'dynamic' ? medInterval : fixedPeriodSec;
  const bpm = 60 / beatInterval;

  // 6. Key (ignore silence at either end)
  const bounds = findMusicBounds(x, duration);
  const key = detectKey(features, Math.floor(bounds.start * CH_RATE), Math.min(features.nFrames, Math.ceil(bounds.end * CH_RATE)));

  // 7. Energy and mix points
  const sections = computeEnergySections(x, features, duration);
  const segments = classifySegments(sections);
  const mix = findMixPoints(grid, bounds, duration);

  const dynamic = gridMode === 'dynamic';
  const tempoIn = dynamic ? localTempo(grid, mix.mix_in, mix.mix_in + 40 * beatInterval, bpm) : bpm;
  const tempoOut = dynamic ? localTempo(grid, mix.mix_out - 48 * beatInterval, mix.mix_out, bpm) : bpm;

  const genre = estimateGenre(bpm, sections, fit.contrast);

  const r3 = (v) => round(v, 3);
  return {
    analysis_version: ANALYSIS_VERSION,
    video_id: opts.videoId || null,
    duration: r3(duration),
    bpm: round(bpm, 2),
    beat_interval: round(beatInterval, 6),
    beats: dpBeats.map(r3),
    beat_grid: grid.map(r3),
    grid: {
      mode: gridMode,
      syncable,
      agreement: r3(agreement),
      contrast: r3(fit.contrast),
      interval_cv: r3(intervalCv),
      beat_salience: r3(beatSalience),
      first_beat: grid.length ? r3(grid[0]) : 0,
      bar_phase_confidence: bar.confidence,
    },
    tempo: {
      bpm: round(bpm, 3),
      bpm_in: round(tempoIn, 3),
      bpm_out: round(tempoOut, 3),
      steady,
    },
    key: { key: key.key, mode: key.mode, camelot: key.camelot, confidence: key.confidence },
    energy_sections: sections,
    transitions: {
      mix_in: r3(mix.mix_in),
      mix_out: r3(mix.mix_out),
      music_start: r3(bounds.start),
      music_end: r3(bounds.end),
      segments,
    },
    genre,
    debug: {
      bpm_strategies: {
        autocorrelation: round(tempo.coarseBpm, 2),
        refined_acf: round(tempo.bpm, 2),
        beat_tracker: round(trackerBpm, 2),
        grid_fit: round(60 / fixedPeriodSec, 2),
      },
      chosen_strategy: gridMode === 'dynamic' ? 'beat_tracker' : 'grid_fit',
      tempo_candidates: tempo.candidates,
      acf_refined_multiple: tempo.refinedMultiple,
      bar_phase: bar.phase,
      bar_phase_scores: bar.scores,
      key_margin: key.margin,
      chroma: key.chroma,
      peak: r3(peak),
      rms: round(rms, 4),
      analysis_ms: Date.now() - t0,
    },
  };
}

module.exports = {
  ANALYSIS_VERSION,
  SAMPLE_RATE: SR,
  analyzePCM,
  resampleTo22050,
  foldBpm,
  // exported for tests
  _internals: { FFT, estimateTempo, refinePeriod, computeOnsetEnvelopes, trackBeats, fitGrid, autocorrelation, FRAME_RATE },
};
