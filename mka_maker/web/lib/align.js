// Places a chart's bars in a recording, on the device. A port of
// align/place.py, whose comments explain the method; what differs is the front
// end, because there is no librosa here:
//   - The constant-Q transform is computed directly, on audio decimated to a
//     few kHz. At bass pitches that is cheap enough to need no FFT.
//   - Attacks are the positive difference of band energies.
// Runs in a worker (align-worker.js): a few seconds of arithmetic.
import { tempoMap } from "./chart.js";

export const INPUT_RATE = 12000; // what the engine hands over, mono
const FPS = INPUT_RATE / 512;    // 23.4 frames a second
const STEP_PENALTY = 0.5, JUMP_PENALTY = 18, SKIP = 0.5, COVER = 0.1, TRANSPOSE_MARGIN = 0.03, TRUSTED = 0.08;
const SCALES = Array.from({ length: 46 }, (_, i) => 0.8 * (1.25 / 0.8) ** (i / 45));

// --- features ----------------------------------------------------------------

export function decimate(x, by) {
  if (by === 1) return x;
  const half = by * 4, taps = new Float32Array(2 * half + 1);
  let sum = 0;
  for (let k = -half; k <= half; k++) {
    const s = k ? Math.sin((Math.PI * k) / by) / ((Math.PI * k) / by) : 1;
    sum += taps[k + half] = s * (0.5 + 0.5 * Math.cos((Math.PI * k) / (half + 1)));
  }
  const out = new Float32Array(Math.floor(x.length / by));
  for (let i = 0; i < out.length; i++) {
    let v = 0;
    const at = i * by - half;
    for (let k = Math.max(0, -at), n = Math.min(taps.length, x.length - at); k < n; k++) v += x[at + k] * taps[k];
    out[i] = v / sum;
  }
  return out;
}

/** 12 x frames, unit columns. Three bins a semitone, tuned to the record. */
function chroma(x, rate, frames, lowest, octaves) {
  const bins = octaves * 36, hop = rate / FPS, mags = new Float32Array(bins * frames);
  for (let b = 0; b < bins; b++) {
    const hz = 440 * 2 ** ((lowest - 69 + (b - 1) / 3) / 12);
    const n = Math.min(Math.round((25 * rate) / hz), rate); // 25 cycles
    const re = new Float32Array(n), im = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      const w = (0.5 - 0.5 * Math.cos((2 * Math.PI * (k + 0.5)) / n)) / n, a = (2 * Math.PI * hz * k) / rate;
      re[k] = w * Math.cos(a); im[k] = w * Math.sin(a);
    }
    for (let f = 0; f < frames; f++) {
      const at = Math.round(f * hop - n / 2);
      let r = 0, i = 0;
      for (let k = Math.max(0, -at), e = Math.min(n, x.length - at); k < e; k++) { const v = x[at + k]; r += v * re[k]; i += v * im[k]; }
      mags[b * frames + f] = Math.hypot(r, i);
    }
  }
  // Which of the three sits on the notes says how sharp the record is.
  const total = [0, 0, 0];
  for (let b = 0; b < bins; b++) for (let f = 0; f < frames; f++) total[b % 3] += mags[b * frames + f] ** 2;
  const tune = total.indexOf(Math.max(...total));
  const out = new Float32Array(12 * frames);
  for (let b = 0; b < bins; b++) {
    const off = b % 3 - tune, weight = off === 0 ? 1 : 0.4;
    const pc = (((lowest + Math.floor(b / 3) + (off === 2 ? 1 : off === -2 ? -1 : 0)) % 12) + 12) % 12;
    for (let f = 0; f < frames; f++) out[pc * frames + f] += weight * mags[b * frames + f];
  }
  unit(out, frames);
  return out;
}

function unit(m, frames) {
  for (let f = 0; f < frames; f++) {
    let s = 0;
    for (let p = 0; p < 12; p++) s += m[p * frames + f] ** 2;
    s = 1 / (Math.sqrt(s) + 1e-6);
    for (let p = 0; p < 12; p++) m[p * frames + f] *= s;
  }
}

function percentile(x, q) { const s = Float32Array.from(x).sort(); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; }

function level(x, rate, frames) {
  const out = new Float32Array(frames), n = Math.round(rate * 0.09);
  for (let f = 0; f < frames; f++) {
    const at = Math.round((f * rate) / FPS - n / 2);
    let s = 0;
    for (let k = Math.max(0, at); k < Math.min(x.length, at + n); k++) s += x[k] * x[k];
    out[f] = Math.sqrt(s / n);
  }
  const top = percentile(out, 0.9) + 1e-6;
  return out.map((v) => Math.min(1, (v / top) * 2));
}

/** Attack strength 200 times a second, 0 to 1. */
const ENV_FPS = 200;
const LEAD = 0.027; // the window sees an attack coming; measured against pYIN onsets
function attacks(x, rate) {
  const hop = rate / ENV_FPS, n = 256, frames = Math.floor(x.length / hop);
  const edges = [50, 90, 140, 200, 280, 380, 520, 700, 950, 1300, 1700];
  const env = new Float32Array(frames);
  for (let b = 0; b + 1 < edges.length; b++) {
    const hz = (edges[b] + edges[b + 1]) / 2, re = new Float32Array(n), im = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * (k + 0.5)) / n), a = (2 * Math.PI * hz * k) / rate;
      re[k] = w * Math.cos(a); im[k] = w * Math.sin(a);
    }
    const p = new Float32Array(frames);
    for (let f = 0; f < frames; f++) {
      const at = Math.round(f * hop - n / 2);
      let r = 0, i = 0;
      for (let k = Math.max(0, -at), e = Math.min(n, x.length - at); k < e; k++) { r += x[at + k] * re[k]; i += x[at + k] * im[k]; }
      p[f] = r * r + i * i;
    }
    const floor = percentile(p, 0.95) * 1e-3 + 1e-9;
    for (let f = 0; f < frames; f++) p[f] = Math.log(p[f] + floor);
    // Over 15 ms: long enough to see the rise, centred on where it happens.
    for (let f = 2; f + 1 < frames; f++) env[f] += Math.max(0, p[f + 1] - p[f - 2]);
  }
  const top = percentile(env, 0.98) + 1e-6;
  return env.map((v) => Math.min(1, v / top));
}

// --- the chart ---------------------------------------------------------------

function layout(chart) {
  const at = tempoMap(chart), groups = [new Map(), new Map()];
  for (const p of chart.parts) {
    if (p.drums) continue;
    const to = groups[p === chart.bass ? 0 : 1];
    for (const n of p.notes) (to.get(n.bar) ?? to.set(n.bar, []).get(n.bar)).push(n);
  }
  const starts = [0], rows = [[], []];
  for (const number of chart.order) {
    const bar = chart.bars[number - 1], base = at(bar.start), from = starts.at(-1);
    groups.forEach((g, k) => {
      for (const n of g.get(number) ?? []) rows[k].push([from + at(n.start) - base, from + at(n.start + Math.max(1, n.duration)) - base, ((n.midi % 12) + 12) % 12]);
    });
    starts.push(from + Math.max(1e-3, at(bar.start + bar.length) - base));
  }
  return { starts, bass: rows[0], rest: rows[1] };
}

function template(notes, frames, scale, fps, transpose) {
  const out = new Float32Array(12 * frames);
  for (const [start, end, pitch] of notes) {
    const a = Math.round(start * scale * fps), b = Math.min(frames, Math.max(a + 1, Math.round(end * scale * fps)));
    const p = (pitch + transpose) % 12, fifth = (p + 7) % 12;
    for (let f = a; f < b; f++) {
      const v = Math.exp(-(f - a) / (0.6 * fps)) * 0.7 + 0.3;
      out[p * frames + f] += v;
      out[fifth * frames + f] += 0.15 * v;
    }
  }
  return out;
}

function costs(lay, audio, scale, every, transpose) {
  const fps = FPS / every, n = Math.max(4, Math.ceil(lay.starts.at(-1) * scale * fps)), m = Math.ceil(audio.frames / every);
  const total = new Float32Array(n * m);
  let weight = 0;
  for (const [notes, c, l, w] of [[lay.bass, audio.bassChroma, audio.bassLevel, 0.65], [lay.rest, audio.restChroma, audio.restLevel, 0.35]]) {
    if (!notes.length) continue;
    weight += w;
    const t = template(notes, n, scale, fps, transpose), on = new Float32Array(n);
    for (let i = 0; i < n; i++) { let v = 0; for (let p = 0; p < 12; p++) v = Math.max(v, t[p * n + i]); on[i] = Math.min(1, v); }
    unit(t, n);
    const col = new Float32Array(12 * m);
    for (let j = 0; j < m; j++) for (let p = 0; p < 12; p++) col[j * 12 + p] = c[p * audio.frames + j * every];
    const row = new Float32Array(12);
    for (let i = 0; i < n; i++) {
      for (let p = 0; p < 12; p++) row[p] = t[p * n + i];
      const o = on[i];
      for (let j = 0, q = 0, at = i * m; j < m; j++, at++) {
        let dot = 0;
        for (let p = 0; p < 12; p++) dot += row[p] * col[q++];
        const s = l[j * every];
        total[at] += w * (o * s * (1 - dot) + (o * (1 - s) + (1 - o) * s) * 0.7);
      }
    }
  }
  for (let i = 0; i < total.length; i++) total[i] /= weight || 1;
  return { cost: total, n, m, fps };
}

// --- the path ----------------------------------------------------------------

export function solve(cost, n, m, isBar, jump, skip, cover, step = STEP_PENALTY) {
  const INF = 1e9, D = new Float32Array(n * m).fill(INF), move = new Int8Array(n * m);
  const jumped = new Int32Array(n * m).fill(-1), dropped = new Int32Array(n * m).fill(-1);
  const bestRow = new Float32Array(m).fill(INF), bestFrom = new Int32Array(m).fill(-1);
  for (let i = 0; i < n; i++) {
    const at = i * m;
    for (let j = 0; j < m; j++) {
      const c = cost[at + j];
      if (i === 0) { D[j] = c; continue; }
      let v = INF, k = 0;
      if (j >= 1) { v = D[at - m + j - 1] - cover; k = 1; }
      if (j >= 2) {
        const w = D[at - m + j - 2] + 0.75 * cost[at + j - 1] - 0.25 * c + step - 2 * cover;
        if (w < v) { v = w; k = 2; }
      }
      if (i >= 2 && j >= 1) {
        const w = D[at - 2 * m + j - 1] + 0.75 * cost[at - m + j] - 0.25 * c + step - cover;
        if (w < v) { v = w; k = 3; }
      }
      D[at + j] = v + c;
      move[at + j] = k;
    }
    if (!isBar[i]) continue;
    if (i > 0) {
      for (let j = 0; j < m; j++) {
        const c = cost[at + j], drop = bestRow[j] + skip * i + jump + c;
        if (bestFrom[j] >= 0 && drop < D[at + j]) { D[at + j] = drop; dropped[at + j] = bestFrom[j]; }
        const lead = skip * i + jump * 0.5 + c;
        if (lead < D[at + j]) { D[at + j] = lead; dropped[at + j] = -1; move[at + j] = 0; }
      }
      let low = INF, src = -1;
      for (let j = 0; j < m; j++) {
        const base = D[at + j] - cost[at + j];
        if (src >= 0 && low + jump < base) { D[at + j] = low + jump + cost[at + j]; jumped[at + j] = src; }
        if (base < low) { low = base; src = j; }
      }
    }
    for (let j = 0; j < m; j++) {
      const v = D[at + j] - cost[at + j] - skip * i;
      if (v < bestRow[j]) { bestRow[j] = v; bestFrom[j] = i; }
    }
  }
  let best = INF, i = n - 1, j = 0;
  for (let r = 0; r < n; r++) {
    if (r !== n - 1 && !isBar[r]) continue;
    const tail = skip * (n - 1 - r) + (r === n - 1 ? 0 : jump * 0.5);
    for (let q = 0; q < m; q++) if (D[r * m + q] + tail < best) { best = D[r * m + q] + tail; i = r; j = q; }
  }
  // Walk back, as runs of continuous [chart frame, recording frame].
  const segments = [];
  let seg = [];
  const cut = () => { if (seg.length) segments.push(seg.reverse()); seg = []; };
  for (;;) {
    const at = i * m + j;
    seg.push([i, j]);
    if (jumped[at] >= 0) {
      j = jumped[at];
      cut();
      if (move[i * m + j] === 0 && dropped[i * m + j] < 0) break;
    }
    if (dropped[i * m + j] >= 0) {
      cut();
      i = dropped[i * m + j];
      const now = i * m + j;
      if (jumped[now] >= 0 || dropped[now] >= 0) continue;
      if (move[now] === 0) break;
    }
    const k = move[i * m + j];
    if (k === 0) break;
    if (k === 1) { i--; j--; } else if (k === 2) { i--; j -= 2; } else { i -= 2; j--; }
  }
  cut();
  return { best, segments: segments.reverse() };
}

function slope(segments) {
  const rates = [];
  for (const s of segments) for (let k = 60; k < s.length; k++) rates.push((s[k][1] - s[k - 60][1]) / (s[k][0] - s[k - 60][0]));
  return rates.length ? rates.sort((a, b) => a - b)[rates.length >> 1] : 1;
}

function smoother(path) {
  const x = path.map((p) => p[0]), raw = path.map((p) => p[1] - p[0]);
  const half = Math.floor(1.5 * FPS);
  let dev = raw;
  if (raw.length > half) {
    const w = Array.from({ length: 2 * half + 1 }, (_, k) => 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / (2 * half)));
    const sum = w.reduce((a, b) => a + b), last = raw.length - 1;
    dev = raw.map((_, i) => {
      let v = 0;
      for (let k = -half; k <= half; k++) { let q = Math.abs(i + k); if (q > last) q = 2 * last - q; v += w[k + half] * raw[q]; }
      return v / sum;
    });
  }
  return (row) => {
    if (row <= x[0]) return row + dev[0];
    if (row >= x.at(-1)) return row + dev.at(-1);
    let lo = 0, hi = x.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (x[mid] <= row) lo = mid; else hi = mid; }
    return row + dev[lo] + ((dev[hi] - dev[lo]) * (row - x[lo])) / (x[hi] - x[lo] || 1);
  };
}

/** Too much of the chart had to be thrown away for this to be its song.
    Measured on eight songs: right charts keep 0.88 or more, wrong ones 0.57
    or less with next to no confidence. */
export const wrongSong = (chart, placed) => !placed || (placed.bars.length < 0.7 * chart.order.length && placed.confidence < TRUSTED);

/**
 * `bass` and `rest` are mono at INPUT_RATE. For an unseparated song pass the
 * mix as both: the bass is then listened for in its own octaves.
 * Returns {bars: [{index, start, end}], trusted, transpose, confidence, ...}
 * with a bar left out where the recording never plays it, or null.
 */
export function place(chart, bass, rest, { mixed = false, progress = () => {} } = {}) {
  const lay = layout(chart), length = bass.length / INPUT_RATE, chartLength = lay.starts.at(-1);
  if (!lay.bass.length && !lay.rest.length) return null;
  if (length < 5 || chartLength < 5) return null;
  const frames = Math.floor(length * FPS);
  const low = decimate(bass, 4), high = decimate(rest, 2);
  const audio = {
    frames,
    bassChroma: chroma(low, INPUT_RATE / 4, frames, 28, mixed ? 2 : 4), bassLevel: level(low, INPUT_RATE / 4, frames),
    restChroma: chroma(high, INPUT_RATE / 2, frames, mixed ? 48 : 36, mixed ? 4 : 5), restLevel: level(high, INPUT_RATE / 2, frames),
  };
  progress(0.4);

  const run = (scale, every, transpose) => {
    const { cost, n, m, fps } = costs(lay, audio, scale, every, transpose);
    const isBar = new Uint8Array(n);
    for (const s of lay.starts.slice(0, -1)) { const r = Math.round(s * scale * fps); if (r < n) isBar[r] = 1; }
    const { best, segments } = solve(cost, n, m, isBar, (JUMP_PENALTY * FPS) / every / 10, SKIP, COVER);
    const covered = segments.reduce((a, s) => a + s.at(-1)[1] - s[0][1], 0);
    return { segments, fps, value: (best + COVER * covered) / n + COVER * (1 - covered / m) };
  };
  const rank = (transpose, scales) => scales.map((s) => ({ s, transpose, value: run(s, 6, transpose).value })).sort((a, b) => a.value - b.value);
  let ranked = rank(0, SCALES);
  progress(0.6);
  const near = ranked.slice(0, 3).map((r) => r.s);
  const other = Array.from({ length: 11 }, (_, t) => rank(t + 1, near)[0]).sort((a, b) => a.value - b.value)[0];
  if (other.value < ranked[0].value - TRANSPOSE_MARGIN) ranked = rank(other.transpose, SCALES);
  const { transpose } = ranked[0];
  progress(0.75);
  let settled = null;
  for (let { s } of ranked.slice(0, 3)) {
    let r;
    for (let k = 0; k < 3; k++) {
      r = run(s, 3, transpose);
      const rate = slope(r.segments);
      if (Math.abs(rate - 1) < 0.002) break;
      s = Math.min(SCALES.at(-1), Math.max(SCALES[0], s * rate));
    }
    if (!settled || r.value < settled.value) settled = { s, value: r.value };
  }
  const scale = settled.s, { segments, value } = run(scale, 1, transpose);
  progress(0.95);

  const placed = new Map();
  for (const seg of segments) {
    if (seg.length < 3) continue;
    const at = smoother(seg), lo = seg[0][0], hi = seg.at(-1)[0];
    for (let b = 0; b + 1 < lay.starts.length; b++) {
      const r0 = lay.starts[b] * scale * FPS, r1 = lay.starts[b + 1] * scale * FPS;
      if (r0 >= lo - 1 && r1 <= hi + 1.5) placed.set(b, { index: b, start: Math.max(0, at(r0) / FPS), end: Math.min(length, at(r1) / FPS) });
    }
  }
  if (placed.size < 2) return null;
  const env = attacks(decimate(bass, 2), INPUT_RATE / 2);
  const bars = [...placed.values()].sort((a, b) => a.index - b.index);
  snap(lay, bars, env);
  const confidence = trust(lay, bars, env);
  return { bars, scale, cost: value, jumps: segments.length - 1, transpose: ((transpose + 6) % 12) - 6, confidence, trusted: confidence >= TRUSTED };
}

function noteTimes(lay, bars) {
  const byBar = new Map(bars.map((b) => [b.index, { ...b, at: new Set() }]));
  let b = 0;
  for (const [start] of [...lay.bass].sort((p, q) => p[0] - q[0])) {
    while (b + 2 < lay.starts.length && lay.starts[b + 1] <= start + 1e-6) b++;
    const bar = byBar.get(b);
    if (bar) bar.at.add(bar.start + ((start - lay.starts[b]) / (lay.starts[b + 1] - lay.starts[b])) * (bar.end - bar.start));
  }
  return byBar;
}

function snap(lay, bars, env) {
  if (lay.bass.length < 8) return;
  const byBar = noteTimes(lay, bars), found = [];
  for (const bar of bars) {
    const at = [];
    for (let k = bar.index - 3; k <= bar.index + 3; k++) {
      const b = byBar.get(k);
      if (b && Math.abs(b.start - bar.start) <= 20) at.push(...b.at);
    }
    if (at.length < 4) continue;
    let best = -Infinity, shift = 0;
    for (let s = -24; s <= 24; s++) {
      let v = 0;
      for (const t of at) v += env[Math.max(0, Math.min(env.length - 1, Math.round((t - LEAD) * ENV_FPS) + s))];
      v = v / at.length - 0.8 * Math.abs(s / ENV_FPS);
      if (v > best) { best = v; shift = s / ENV_FPS; }
    }
    found.push([bar.index, shift]);
  }
  if (!found.length) return;
  const raw = bars.map(({ index }) => {
    const k = found.findIndex((f) => f[0] >= index);
    if (k < 0) return found.at(-1)[1];
    if (k === 0 || found[k][0] === index) return found[k][1];
    const [a, va] = found[k - 1], [b, vb] = found[k];
    return va + ((vb - va) * (index - a)) / (b - a);
  });
  bars.forEach((bar, n) => {
    const around = raw.slice(Math.max(0, n - 2), n + 3).sort((a, b) => a - b), h = around.length >> 1;
    const shift = around.length % 2 ? around[h] : (around[h - 1] + around[h]) / 2;
    bar.start = Math.max(0, bar.start + shift);
    bar.end += shift;
  });
  for (let n = 0; n + 1 < bars.length; n++) {
    const a = bars[n], b = bars[n + 1];
    if (a.end > b.start || (b.index === a.index + 1 && b.start - a.end < 0.5)) a.end = b.start;
  }
}

/** How much more attack there is at the charted notes than elsewhere. */
function trust(lay, bars, env) {
  const notes = [...noteTimes(lay, bars).values()].flatMap((b) => [...b.at]);
  if (notes.length < 8) return 0;
  const strength = (shift) => {
    let sum = 0;
    for (const t of notes) {
      const i = Math.round((t + shift - LEAD) * ENV_FPS);
      let v = 0;
      for (let k = -8; k <= 8; k++) v = Math.max(v, env[i + k] ?? 0);
      sum += v;
    }
    return sum / notes.length;
  };
  // Chance has to be measured: a busy bassline has an attack near anything.
  let chance = 0;
  for (let k = 0; k < 30; k++) chance += strength(0.15 + (2.15 * k) / 29) / 30;
  return strength(0) - chance;
}
