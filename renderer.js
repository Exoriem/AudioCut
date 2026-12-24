'use strict';
const $ = (id) => document.getElementById(id);

// ================= state =================
const S = {
  path: null,
  name: '',
  buffer: null,
  duration: 0,
  srcRate: 0,
  chs: [],              // channel data of the buffer (not copied)
  peaks: null,          // [Float32Array min,max,min,max,...] per 256, 4096 and 65536 samples (mono mix)
  energy: null,         // Float32Array mean square per 10 ms window (mono mix)
  energyWin: 1,         // samples in one energy window
  removed: [],          // sorted, merged [[s,e],...]; never changed in place, always replaced
  undo: [],
  redo: [],
  sel: null,            // {a,b}
  view: { start: 0, end: 1 },
  playhead: 0,
  ffmpeg: { found: false, rubberband: false },
};
const PEAK_BLOCK = 256;
const EPS = 1e-4;

// ================= preferences (settings window) =================
const PREF_DEFAULTS = { wave: 'green', step: 1, rememberFx: true, folder: '', suffix: '_edit', openFolder: false };
const PREFS = { ...PREF_DEFAULTS };
try {
  const saved = JSON.parse(localStorage.getItem('audiocut-prefs') || '{}');
  for (const k of Object.keys(PREF_DEFAULTS)) if (typeof saved[k] === typeof PREF_DEFAULTS[k]) PREFS[k] = saved[k];
} catch {}
const WAVE_COLORS = {
  green: { base: '#3fd0a0', sel: '#9ff0d4', dim: '#2f8f72' },
  blue: { base: '#4f9dff', sel: '#a9d0ff', dim: '#3a6fb0' },
  purple: { base: '#a78bfa', sel: '#d6c8ff', dim: '#7561b0' },
  gray: { base: '#b4bccb', sel: '#eef1f6', dim: '#7b8290' },
};
const waveColors = () => WAVE_COLORS[PREFS.wave] || WAVE_COLORS.green;

// ================= utils =================
function fmt(t, ms = true) {
  if (!isFinite(t)) t = 0;
  const neg = t < 0; t = Math.abs(t);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  let out = (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + (ms ? s.toFixed(3).padStart(6, '0') : String(Math.floor(s)).padStart(2, '0'));
  return (neg ? '-' : '') + out;
}
function parseTime(str) {
  str = String(str).trim().replace(',', '.');
  if (!str) return NaN;
  const parts = str.split(':').map(Number);
  if (parts.some((p) => isNaN(p))) return NaN;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

let toastTimer;
function toast(msg, isErr = false, ms = 3500) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast' + (isErr ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

// ================= interval math =================
function mergeIntervals(list) {
  const a = list.filter(([s, e]) => e - s > EPS).map(([s, e]) => [s, e]).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const iv of a) {
    if (out.length && iv[0] <= out[out.length - 1][1] + EPS) out[out.length - 1][1] = Math.max(out[out.length - 1][1], iv[1]);
    else out.push(iv);
  }
  return out;
}
function subtract(list, s, e) {
  const out = [];
  for (const [a, b] of list) {
    if (b <= s || a >= e) { out.push([a, b]); continue; }
    if (a < s) out.push([a, s]);
    if (b > e) out.push([e, b]);
  }
  return mergeIntervals(out);
}
function complement(list, s = 0, e = S.duration) {
  const out = [];
  let cur = s;
  for (const [a, b] of list) {
    if (b <= s || a >= e) continue;
    if (a > cur) out.push([cur, Math.min(a, e)]);
    cur = Math.max(cur, b);
  }
  if (cur < e) out.push([cur, e]);
  return out.filter(([a, b]) => b - a > EPS);
}
function intersect(list, s, e) {
  return list.map(([a, b]) => [Math.max(a, s), Math.min(b, e)]).filter(([a, b]) => b - a > EPS);
}
const kept = () => complement(S.removed);
const sumLen = (l) => l.reduce((acc, [a, b]) => acc + (b - a), 0);
function isRemoved(t) { return S.removed.some(([a, b]) => t >= a && t < b); }

// ================= history =================
function commit(newRemoved, label) {
  S.undo.push(snapshot());
  if (S.undo.length > 300) S.undo.shift();
  S.redo = [];
  S.removed = mergeIntervals(newRemoved);
  invalidatePreview();
  onEdited();
  if (label) toast(label, false, 1500);
}
// a history entry = cuts + effect settings
function snapshot(fx = S.fxSnap) {
  return { removed: S.removed, fx };
}
function restore(st) {
  const cutsChanged = st.removed !== S.removed;
  const fxChanged = st.fx && JSON.stringify(st.fx) !== JSON.stringify(S.fxSnap);
  S.removed = st.removed;
  if (fxChanged) applyFxState(st.fx);
  invalidatePreview(); onEdited();
  return t(fxChanged && !cutsChanged ? 'm.what.fx' : cutsChanged && !fxChanged ? 'm.what.cut' : 'm.what.change');
}
function undo() {
  if (!S.undo.length) return;
  S.redo.push(snapshot());
  toast(t('m.undone', { what: restore(S.undo.pop()) }), false, 1200);
}
function redo() {
  if (!S.redo.length) return;
  S.undo.push(snapshot());
  toast(t('m.redone', { what: restore(S.redo.pop()) }), false, 1200);
}
function onEdited() {
  if (player.playing) player.restart();
  updateStatus();
  updateButtons();
  draw();
}

// ================= audio engine =================
const ctx = new AudioContext({ latencyHint: 'interactive' });
const master = ctx.createGain();
master.connect(ctx.destination);

// Only the next few seconds are handed to the audio engine; pump() tops them up.
// This keeps starting and seeking instant with thousands of cuts and makes loops gapless.
const LOOKAHEAD = 10, MAX_AHEAD = 300, PUMP_MS = 200;
const player = {
  playing: false,
  schedule: [],     // {s,e,t,src,g} pieces handed to the audio engine
  queue: [], qi: 0, // pieces to play and the next one to schedule
  loop: null,       // {a,b,segs} while looping a selection
  nextAt: 0, done: false, timer: 0, raf: 0,

  start(from) {
    if (!S.buffer) return;
    this.stopSources();
    if (ctx.state === 'suspended') ctx.resume();
    let segs = $('optSkip').checked ? kept() : [[0, S.duration]];
    let lo = 0, hi = S.duration;
    this.loop = null;
    if ($('optLoop').checked && S.sel && S.sel.b - S.sel.a > 0.01) {
      lo = S.sel.a; hi = S.sel.b;
      segs = intersect(segs, lo, hi);
      this.loop = { a: lo, b: hi, segs };
    }
    if (!segs.length) { this.finish(); toast(t('m.nothingToPlay'), true); return; }
    if (from < lo || from >= hi - 0.005) from = lo;
    const rest = intersect(segs, from, hi);
    this.queue = rest.length ? rest : segs; // cursor after last kept part → start from beginning of range
    this.qi = 0;
    this.done = false;
    this.nextAt = ctx.currentTime + 0.04;
    this.playing = true;
    this.pump();
    if (!this.timer) this.timer = setInterval(() => this.pump(), PUMP_MS);
    if (!this.raf) this.raf = requestAnimationFrame(tick);
    $('btnPlay').textContent = '❚❚';
    previewPlayer.stop();
  },

  pump() {
    if (!this.playing) return;
    const now = ctx.currentTime;
    // the looped selection was changed or cleared
    if (this.loop && !dragState && (!S.sel || S.sel.a !== this.loop.a || S.sel.b !== this.loop.b)) { this.restart(); return; }
    while (this.schedule.length > 1 && this.schedule[0].t + (this.schedule[0].e - this.schedule[0].s) < now - 0.2) {
      const old = this.schedule.shift();
      old.src.disconnect(); old.g.disconnect();
    }
    if (!this.done && this.nextAt < now) this.nextAt = now + 0.01;
    const fade = 0.006;
    // timers may fire only once a minute while the window is minimized
    const ahead = document.hidden ? 90 : LOOKAHEAD, most = document.hidden ? MAX_AHEAD * 9 : MAX_AHEAD;
    while (!this.done && this.nextAt < now + ahead && this.schedule.length < most) {
      if (this.qi >= this.queue.length) {
        if (!this.loop) { this.done = true; break; }
        this.queue = this.loop.segs; this.qi = 0;
      }
      const [s, e] = this.queue[this.qi++];
      const at = this.nextAt, d = e - s;
      const src = ctx.createBufferSource();
      src.buffer = S.buffer;
      const g = ctx.createGain();
      src.connect(g).connect(master);
      if (d > fade * 3) {
        g.gain.setValueAtTime(0, at);
        g.gain.linearRampToValueAtTime(1, at + fade);
        g.gain.setValueAtTime(1, at + d - fade);
        g.gain.linearRampToValueAtTime(0, at + d);
      }
      src.start(at, s, d);
      this.schedule.push({ s, e, t: at, src, g });
      this.nextAt = at + d;
    }
    if (this.done && now >= this.nextAt) {
      S.playhead = this.schedule[this.schedule.length - 1].e;
      this.finish();
      draw();
    }
  },

  position() {
    const now = ctx.currentTime;
    if (!this.schedule.length) return S.playhead;
    for (const it of this.schedule) {
      if (now < it.t + (it.e - it.s)) return it.s + Math.max(0, now - it.t);
    }
    return this.schedule[this.schedule.length - 1].e;
  },

  stopSources() {
    for (const { src, g } of this.schedule) { try { src.stop(); } catch {} src.disconnect(); g.disconnect(); }
    this.schedule = [];
  },

  finish() {
    this.stopSources();
    clearInterval(this.timer); this.timer = 0;
    cancelAnimationFrame(this.raf); this.raf = 0;
    this.playing = false;
    $('btnPlay').textContent = '▶';
  },

  pause() {
    if (!this.playing) return;
    S.playhead = this.position();
    this.finish();
    draw();
  },

  restart() { if (this.playing) this.start(this.position()); },
  toggle() { this.playing ? this.pause() : this.start(S.playhead); },
};

document.addEventListener('visibilitychange', () => player.pump());

function tick() {
  player.raf = 0;
  if (!player.playing) return;
  S.playhead = player.position();
  if ($('optFollow').checked && !dragState) {
    const w = S.view.end - S.view.start;
    if (S.playhead > S.view.end - w * 0.02 || S.playhead < S.view.start) {
      setView(S.playhead - w * 0.05, S.playhead - w * 0.05 + w);
    }
  }
  renderFrame();
  player.raf = requestAnimationFrame(tick);
}

// preview of rendered result
const previewPlayer = {
  buffer: null, src: null, playing: false, startedAt: 0, offset: 0, seeking: false, raf: 0,
  set(buf) {
    this.stop(); this.buffer = buf; this.offset = 0;
    $('btnPrevPlay').disabled = false; $('prevSeek').disabled = false;
    this.updateUI();
  },
  clear() {
    this.stop(); this.buffer = null; this.offset = 0;
    $('btnPrevPlay').disabled = true; $('prevSeek').disabled = true; $('prevSeek').value = 0;
    $('prevTime').textContent = '—';
  },
  play() {
    if (!this.buffer) return;
    player.pause();
    if (ctx.state === 'suspended') ctx.resume();
    if (this.offset >= this.buffer.duration - 0.01) this.offset = 0;
    this.src = ctx.createBufferSource();
    this.src.buffer = this.buffer;
    this.src.connect(master);
    this.src.start(0, this.offset);
    this.startedAt = ctx.currentTime - this.offset;
    this.playing = true;
    $('btnPrevPlay').textContent = '❚❚';
    const loop = () => {
      if (!this.playing) return;
      if (this.pos() >= this.buffer.duration) { this.offset = this.buffer.duration; this.stop(); this.updateUI(); return; }
      this.updateUI();
      this.raf = requestAnimationFrame(loop);
    };
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(loop);
  },
  pos() { return this.playing ? ctx.currentTime - this.startedAt : this.offset; },
  stop() {
    if (this.src) { try { this.src.stop(); } catch {} this.src.disconnect(); this.src = null; }
    if (this.playing) this.offset = Math.min(this.pos(), this.buffer ? this.buffer.duration : 0);
    this.playing = false;
    $('btnPrevPlay').textContent = '▶';
  },
  toggle() { this.playing ? (this.stop(), this.updateUI()) : this.play(); },
  seek(frac) {
    if (!this.buffer) return;
    const was = this.playing;
    this.stop();
    this.offset = frac * this.buffer.duration;
    if (was) this.play(); else this.updateUI();
  },
  updateUI() {
    if (!this.buffer) return;
    const p = this.pos();
    if (!this.seeking) $('prevSeek').value = Math.round((p / this.buffer.duration) * 1000);
    $('prevTime').textContent = `${fmt(p)} / ${fmt(this.buffer.duration)}`;
  },
};
function invalidatePreview() {
  if (previewPlayer.buffer) {
    previewPlayer.clear();
    $('prevTime').textContent = t('preview.changed');
  }
}

// ================= loading =================
// hand the bytes to the decoder without another copy when possible
const wholeBuffer = (u8) => (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer);
let loadId = 0;
async function loadPath(p) {
  if (!p) return;
  const id = ++loadId;   // opening another file while this one loads wins
  const oldInfo = $('fileInfo').innerHTML;
  player.pause(); previewPlayer.clear();
  const name = p.split(/[\\/]/).pop();
  delete $('fileInfo').dataset.i18n;
  $('fileInfo').innerHTML = t('m.loading', { name: `<b>${escapeHtml(name)}</b>` });
  $('dropZone').classList.add('hidden');
  try {
    const probeP = window.api.probe(p);
    let audio;
    try {
      audio = await ctx.decodeAudioData(wholeBuffer(await window.api.readFile(p)));
    } catch (e) {
      if (id !== loadId) return;
      await ffmpegReady;
      if (!S.ffmpeg.found) throw new Error(t('m.noDecoder'));
      $('fileInfo').innerHTML = t('m.converting', { name: `<b>${escapeHtml(name)}</b>` });
      audio = await ctx.decodeAudioData(wholeBuffer(await window.api.decode(p)));
    }
    if (id !== loadId) return;
    const analysis = await analyze(audio, () => id === loadId);
    const probe = await probeP;
    if (id !== loadId) return;
    player.pause(); previewPlayer.clear();
    S.path = p; S.name = name; S.buffer = audio; S.duration = audio.duration;
    S.srcRate = (probe && probe.sampleRate) || audio.sampleRate;
    S.removed = []; S.undo = []; S.redo = []; S.sel = null; S.playhead = 0;
    Object.assign(S, analysis);
    S.view = { start: 0, end: S.duration };
    const info = [];
    if (probe) {
      info.push(probe.codec.toUpperCase(), `${(probe.sampleRate / 1000).toFixed(1)} kHz`, probe.layout);
      if (probe.bitrate) info.push(`${probe.bitrate} kbps`);
    } else {
      info.push(t('m.channels', { n: audio.numberOfChannels }));
    }
    $('fileInfo').innerHTML = `<b>${escapeHtml(name)}</b> &nbsp;·&nbsp; ${fmt(S.duration)} &nbsp;·&nbsp; ${info.join(' · ')}`;
    document.title = `AudioCut – ${name}`;
    updateStatus(); updateButtons(); updateSelInputs(); draw();
  } catch (e) {
    if (id !== loadId) return;
    console.error(e);
    if (S.buffer) $('fileInfo').innerHTML = oldInfo;   // the previous file stays open
    else { $('fileInfo').textContent = t('m.loadFailed'); $('dropZone').classList.remove('hidden'); }
    toast(t('m.loadError', { err: e.message || e }), true, 6000);
  }
}
function escapeHtml(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// One pass over the samples: waveform peaks and loudness per 10 ms. Works in short slices
// so the window stays responsive, and does not keep a second copy of the audio.
async function analyze(b, isCurrent) {
  const n = b.length, chs = [];
  for (let c = 0; c < b.numberOfChannels; c++) chs.push(b.getChannelData(c));
  const L0 = new Float32Array(Math.ceil(n / PEAK_BLOCK) * 2);
  const energyWin = Math.max(1, Math.round(b.sampleRate * 0.01));
  const energy = new Float32Array(Math.ceil(n / energyWin));
  const CHUNK = PEAK_BLOCK * 1024;
  const mix = new Float32Array(CHUNK);
  const k = 1 / chs.length;
  let sum = 0, cnt = 0, w = 0, last = performance.now();
  for (let off = 0; off < n; off += CHUNK) {
    const len = Math.min(CHUNK, n - off);
    if (chs.length === 1) mix.set(chs[0].subarray(off, off + len));
    else if (chs.length === 2) { const l = chs[0], r = chs[1]; for (let i = 0; i < len; i++) mix[i] = (l[off + i] + r[off + i]) * 0.5; }
    else { mix.fill(0); for (const ch of chs) for (let i = 0; i < len; i++) mix[i] += ch[off + i] * k; }
    for (let i = 0, p = (off / PEAK_BLOCK) * 2; i < len; p += 2) {
      let mn = 1, mx = -1;
      for (const end = Math.min(len, i + PEAK_BLOCK); i < end; i++) { const v = mix[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
      L0[p] = mn; L0[p + 1] = mx;
    }
    for (let i = 0; i < len;) {
      const end = Math.min(len, i + energyWin - cnt);
      cnt += end - i;
      for (; i < end; i++) sum += mix[i] * mix[i];
      if (cnt === energyWin) { energy[w++] = sum / cnt; sum = 0; cnt = 0; }
    }
    if (performance.now() - last > 10) {
      await scheduler.yield();   // unlike a timer, not slowed down in a minimized window
      if (!isCurrent()) return null;
      last = performance.now();
    }
  }
  if (cnt) energy[w] = sum / cnt;
  const coarser = (src) => {
    const m = src.length / 2, out = new Float32Array(Math.ceil(m / 16) * 2);
    for (let o = 0; o < out.length / 2; o++) {
      let mn = 1, mx = -1;
      for (let i = o * 16, end = Math.min(m, i + 16); i < end; i++) { if (src[i * 2] < mn) mn = src[i * 2]; if (src[i * 2 + 1] > mx) mx = src[i * 2 + 1]; }
      out[o * 2] = mn; out[o * 2 + 1] = mx;
    }
    return out;
  };
  const L1 = coarser(L0), L2 = coarser(L1);
  // display gain so quiet files are still readable (max 6x)
  let peak = 0;
  for (let i = 0; i < L2.length; i++) peak = Math.max(peak, Math.abs(L2[i]));
  return { chs, peaks: [L0, L1, L2], energy, energyWin, displayGain: peak > 0 ? Math.min(6, 0.95 / peak) : 1 };
}

// ================= view / drawing =================
const waveC = $('wave'), rulerC = $('ruler'), ovC = $('overview');
const OPAQUE = { alpha: false };
const wctx = waveC.getContext('2d', OPAQUE), rctx = rulerC.getContext('2d', OPAQUE), octx = ovC.getContext('2d', OPAQUE);
let ovCache = null;
// what each canvas shows now; a canvas is painted again only when this changes
const shown = { wave: '', ruler: '', over: '' };
const ids = new WeakMap(); let idCount = 0;
const idOf = (o) => { if (!o) return 0; if (!ids.has(o)) ids.set(o, ++idCount); return ids.get(o); };

function fitCanvas(c) {
  const r = c.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; return true; }
  return false;
}
function resize() {
  fitCanvas(waveC); fitCanvas(rulerC);
  if (fitCanvas(ovC)) ovCache = null;
  shown.wave = shown.ruler = shown.over = '';
  renderFrame();
}
window.addEventListener('resize', resize);
// the timeline also changes size when the buttons below it wrap to another line
new ResizeObserver(resize).observe(waveC);

function setView(a, b) {
  if (!S.duration) return;
  const minW = Math.min(S.duration, 0.005);
  let w = clamp(b - a, minW, S.duration);
  a = clamp(a, 0, S.duration - w);
  S.view.start = a; S.view.end = a + w;
}
function zoomAt(t, factor) {
  const { start, end } = S.view;
  const nw = (end - start) * factor;
  const frac = (t - start) / (end - start);
  setView(t - frac * nw, t - frac * nw + nw);
  draw();
}
const xToT = (x, width) => S.view.start + (x / width) * (S.view.end - S.view.start);
const tToX = (t, width) => ((t - S.view.start) / (S.view.end - S.view.start)) * width;

let drawQueued = false;
function draw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; renderFrame(); });
}
function renderFrame() { drawWave(); drawRuler(); drawOverview(); updateTimeDisplay(); }

function niceStep(secPerPx) {
  const target = secPerPx * 90;
  const steps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  return steps.find((s) => s >= target) || 3600;
}

// min / max of the mono mix between two times, left in colMin and colMax
let colMin = 0, colMax = 0;
function columnMinMax(t0, t1, sr, n) {
  let i0 = Math.max(0, Math.floor(t0 * sr)), i1 = Math.min(n, Math.ceil(t1 * sr));
  if (i1 <= i0) i1 = Math.min(n, i0 + 1);
  let mn = 1, mx = -1;
  if (i1 - i0 > PEAK_BLOCK * 2) {
    const [L0, L1, L2] = S.peaks;
    const b1 = Math.ceil(i1 / PEAK_BLOCK);
    for (let b = Math.floor(i0 / PEAK_BLOCK); b < b1;) {
      // take the biggest ready-made block that fits
      let pk = L0, j = b, stepB = 1;
      if ((b & 255) === 0 && b + 256 <= b1) { pk = L2; j = b >> 8; stepB = 256; }
      else if ((b & 15) === 0 && b + 16 <= b1) { pk = L1; j = b >> 4; stepB = 16; }
      if (pk[j * 2] < mn) mn = pk[j * 2];
      if (pk[j * 2 + 1] > mx) mx = pk[j * 2 + 1];
      b += stepB;
    }
  } else {
    for (let i = i0; i < i1; i++) { const v = monoAt(i); if (v < mn) mn = v; if (v > mx) mx = v; }
  }
  if (mn > mx) { mn = 0; mx = 0; }
  colMin = mn; colMax = mx;
}
function monoAt(i) {
  const c = S.chs;
  if (c.length === 2) return (c[0][i] + c[1][i]) * 0.5;
  if (c.length === 1) return c[0][i];
  let v = 0;
  for (const ch of c) v += ch[i];
  return v / c.length;
}

// The waveform with its cuts is painted once per view into a layer and then only copied.
// layers[1] is the same picture in selection colors; the selected range is copied from it.
const layers = [{ key: '', c: null }, { key: '', c: null }];
function waveLayer(selected) {
  const l = layers[selected ? 1 : 0];
  const W = waveC.width, H = waveC.height;
  const key = [W, H, S.view.start, S.view.end, idOf(S.removed), idOf(S.buffer), PREFS.wave].join();
  if (l.key !== key) {
    l.c ??= document.createElement('canvas');
    if (l.c.width !== W || l.c.height !== H) { l.c.width = W; l.c.height = H; }
    paintWave(l.c.getContext('2d', OPAQUE), W, H, selected);
    l.key = key;
  }
  return l.c;
}

function paintWave(g, W, H, selected) {
  const dpr = window.devicePixelRatio || 1;
  g.fillStyle = '#101217'; g.fillRect(0, 0, W, H);
  const { start, end } = S.view;
  const spp = (end - start) / W;
  const mid = H / 2;
  const removed = S.removed.filter(([a, b]) => b >= start && a <= end);

  // grid
  const step = niceStep(spp);
  g.strokeStyle = 'rgba(255,255,255,0.04)'; g.lineWidth = 1;
  g.beginPath();
  for (let t = Math.ceil(start / step) * step; t < end; t += step) { const x = Math.round(tToX(t, W)) + 0.5; g.moveTo(x, 0); g.lineTo(x, H); }
  g.moveTo(0, mid + 0.5); g.lineTo(W, mid + 0.5);
  g.stroke();

  // removed regions: tint and hatching
  if (removed.length) {
    g.save(); g.beginPath();
    for (const [a, b] of removed) { const x0 = Math.max(0, tToX(a, W)); g.rect(x0, 0, Math.min(W, tToX(b, W)) - x0, H); }
    g.clip();
    g.fillStyle = 'rgba(255,93,108,0.10)'; g.fillRect(0, 0, W, H);
    g.strokeStyle = 'rgba(255,93,108,0.16)'; g.lineWidth = 1 * dpr;
    g.beginPath();
    for (let x = -H; x < W; x += 12 * dpr) { g.moveTo(x, H); g.lineTo(x + H, 0); }
    g.stroke(); g.restore();
  }
  if (selected) { g.fillStyle = 'rgba(245,197,66,0.13)'; g.fillRect(0, 0, W, H); }

  // waveform
  const sr = S.buffer.sampleRate, n = S.buffer.length;
  const amp = (H / 2) * 0.92 * (S.displayGain || 1);
  if (spp * sr < 2) {
    // very zoomed in: draw sample line
    g.lineWidth = 1.5 * dpr;
    let i0 = Math.max(0, Math.floor(start * sr) - 1), i1 = Math.min(n - 1, Math.ceil(end * sr) + 1);
    g.strokeStyle = waveColors().base;
    g.beginPath();
    for (let i = i0; i <= i1; i++) {
      const x = tToX(i / sr, W), y = mid - monoAt(i) * amp;
      i === i0 ? g.moveTo(x, y) : g.lineTo(x, y);
    }
    g.stroke();
    // tint removed parts by overdrawing
    for (const [a, b] of removed) {
      if (b < start || a > end) continue;
      g.save(); g.beginPath(); g.rect(tToX(a, W), 0, tToX(b, W) - tToX(a, W), H); g.clip();
      g.strokeStyle = '#ff5d6c'; g.beginPath();
      for (let i = i0; i <= i1; i++) { const x = tToX(i / sr, W), y = mid - monoAt(i) * amp; i === i0 ? g.moveTo(x, y) : g.lineTo(x, y); }
      g.stroke(); g.restore();
    }
    if (spp * sr < 0.12) {
      g.fillStyle = waveColors().base;
      for (let i = i0; i <= i1; i++) g.fillRect(tToX(i / sr, W) - 2, mid - monoAt(i) * amp - 2, 4, 4);
    }
  } else {
    const wc = waveColors();
    const cKept = selected ? wc.sel : wc.base, cRem = selected ? '#d8737c' : '#8a3a44';
    let ri = 0, color = '';
    for (let x = 0; x < W; x++) {
      const t0 = start + x * spp, tc = t0 + spp / 2;
      while (ri < removed.length && removed[ri][1] <= tc) ri++;
      const c = ri < removed.length && removed[ri][0] <= tc ? cRem : cKept;
      if (c !== color) g.fillStyle = color = c;
      columnMinMax(t0, t0 + spp, sr, n);
      let y0 = mid - colMax * amp, y1 = mid - colMin * amp;
      if (y1 - y0 < 1) { y0 = mid - 0.5; y1 = mid + 0.5; }
      g.fillRect(x, y0, 1, y1 - y0);
    }
  }

  // cut boundary lines
  g.lineWidth = 1 * dpr; g.strokeStyle = 'rgba(255,93,108,0.8)';
  g.beginPath();
  for (const iv of removed) {
    for (const t of iv) {
      if (t <= 0 || t >= S.duration || t < start || t > end) continue;
      const x = Math.round(tToX(t, W)) + 0.5;
      g.moveTo(x, 0); g.lineTo(x, H);
    }
  }
  g.stroke();
}

function drawWave() {
  const W = waveC.width, H = waveC.height, dpr = window.devicePixelRatio || 1;
  const g = wctx;
  const { start, end } = S.view;
  const hov = hoverX != null && !dragState ? hoverX : '';
  const key = [W, H, start, end, idOf(S.removed), idOf(S.buffer), PREFS.wave, S.sel ? S.sel.a + ':' + S.sel.b : '', Math.round(tToX(S.playhead, W)), hov].join();
  if (key === shown.wave) return;
  shown.wave = key;
  if (!S.buffer) { g.fillStyle = '#101217'; g.fillRect(0, 0, W, H); return; }
  g.drawImage(waveLayer(false), 0, 0);
  if (S.sel) {
    const x0 = clamp(Math.round(tToX(S.sel.a, W)), 0, W), x1 = clamp(Math.round(tToX(S.sel.b, W)), 0, W);
    if (x1 > x0) g.drawImage(waveLayer(true), x0, 0, x1 - x0, H, x0, 0, x1 - x0, H);
  }

  // selection edges
  if (S.sel) {
    g.strokeStyle = '#f5c542'; g.lineWidth = 1.5 * dpr;
    for (const t of [S.sel.a, S.sel.b]) {
      const x = Math.round(tToX(t, W)) + 0.5;
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
      g.fillStyle = '#f5c542';
      g.beginPath(); g.moveTo(x - 6 * dpr, 0); g.lineTo(x + 6 * dpr, 0); g.lineTo(x, 8 * dpr); g.fill();
    }
  }

  // playhead
  if (S.playhead >= start && S.playhead <= end) {
    const x = Math.round(tToX(S.playhead, W)) + 0.5;
    g.strokeStyle = '#ffffff'; g.lineWidth = 1.5 * dpr;
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
  }

  // hover line
  if (hoverX != null && !dragState) {
    g.strokeStyle = 'rgba(255,255,255,0.25)'; g.lineWidth = 1;
    g.beginPath(); g.moveTo(hoverX * dpr + 0.5, 0); g.lineTo(hoverX * dpr + 0.5, H); g.stroke();
    const t = xToT(hoverX * dpr, W);
    g.font = `${11 * dpr}px Consolas, monospace`;
    const label = fmt(t);
    const tw = g.measureText(label).width;
    const lx = Math.min(W - tw - 8 * dpr, hoverX * dpr + 6 * dpr);
    g.fillStyle = 'rgba(16,18,23,0.85)'; g.fillRect(lx - 3 * dpr, H - 18 * dpr, tw + 6 * dpr, 15 * dpr);
    g.fillStyle = '#c8cdd8'; g.fillText(label, lx, H - 6 * dpr);
  }
}

function drawRuler() {
  const W = rulerC.width, H = rulerC.height, dpr = window.devicePixelRatio || 1;
  const g = rctx;
  const key = [W, H, S.view.start, S.view.end, idOf(S.removed), idOf(S.buffer), S.sel ? S.sel.a + ':' + S.sel.b : ''].join();
  if (key === shown.ruler) return;
  shown.ruler = key;
  g.fillStyle = '#171a20'; g.fillRect(0, 0, W, H);
  if (!S.buffer) return;
  const { start, end } = S.view;
  const spp = (end - start) / W;
  const step = niceStep(spp);
  const minor = step / 5;
  g.strokeStyle = '#3a404d'; g.fillStyle = '#8a92a3';
  g.font = `${10.5 * dpr}px Consolas, monospace`;
  g.lineWidth = 1;
  g.beginPath();
  for (let t = Math.ceil(start / minor) * minor; t < end; t += minor) {
    const x = Math.round(tToX(t, W)) + 0.5;
    const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
    g.moveTo(x, H); g.lineTo(x, H - (major ? 10 : 4) * dpr);
    if (major) {
      const label = step < 1 ? fmt(t).replace(/0+$/, '').replace(/\.$/, '') : fmt(t, false);
      g.fillText(label, x + 3 * dpr, 11 * dpr);
    }
  }
  g.stroke();
  // removed ranges on ruler
  for (const [a, b] of S.removed) {
    if (b < start || a > end) continue;
    g.fillStyle = 'rgba(255,93,108,0.7)';
    g.fillRect(tToX(a, W), H - 3 * dpr, tToX(b, W) - tToX(a, W), 3 * dpr);
  }
  if (S.sel) {
    g.fillStyle = 'rgba(245,197,66,0.85)';
    g.fillRect(tToX(S.sel.a, W), H - 3 * dpr, tToX(S.sel.b, W) - tToX(S.sel.a, W), 3 * dpr);
  }
}

function drawOverview() {
  const W = ovC.width, H = ovC.height;
  const g = octx;
  const px = Math.round((S.playhead / S.duration) * W);
  const base = [W, H, idOf(S.removed), idOf(S.buffer), PREFS.wave].join();
  const key = [base, S.view.start, S.view.end, S.sel ? S.sel.a + ':' + S.sel.b : '', px].join();
  if (key === shown.over) return;
  shown.over = key;
  if (!S.buffer) { g.fillStyle = '#101217'; g.fillRect(0, 0, W, H); return; }
  if (!ovCache || ovCache.key !== base) {
    const off = document.createElement('canvas'); off.width = W; off.height = H;
    const o = off.getContext('2d');
    o.fillStyle = '#101217'; o.fillRect(0, 0, W, H);
    const spp = S.duration / W, sr = S.buffer.sampleRate, n = S.buffer.length, mid = H / 2;
    let ri = 0;
    for (let x = 0; x < W; x++) {
      const t0 = x * spp, tc = t0 + spp / 2;
      while (ri < S.removed.length && S.removed[ri][1] <= tc) ri++;
      const isRem = ri < S.removed.length && S.removed[ri][0] <= tc;
      columnMinMax(t0, t0 + spp, sr, n);
      o.fillStyle = isRem ? '#6b2f37' : waveColors().dim;
      const dg = (S.displayGain || 1) * 0.9, y0 = mid - colMax * mid * dg, y1 = mid - colMin * mid * dg;
      o.fillRect(x, y0, 1, Math.max(1, y1 - y0));
    }
    ovCache = off; ovCache.key = base;
  }
  g.drawImage(ovCache, 0, 0);
  const x0 = (S.view.start / S.duration) * W, x1 = (S.view.end / S.duration) * W;
  g.fillStyle = 'rgba(0,0,0,0.45)';
  g.fillRect(0, 0, x0, H); g.fillRect(x1, 0, W - x1, H);
  g.strokeStyle = '#4f9dff'; g.lineWidth = 2;
  g.strokeRect(x0 + 1, 1, Math.max(2, x1 - x0 - 2), H - 2);
  if (S.sel) {
    g.fillStyle = 'rgba(245,197,66,0.3)';
    g.fillRect((S.sel.a / S.duration) * W, 0, ((S.sel.b - S.sel.a) / S.duration) * W, H);
  }
  g.fillStyle = '#fff'; g.fillRect(px - 1, 0, 2, H);
}

const timeNow = $('timeDisplay').firstChild, timeAll = $('timeDisplay').querySelector('span').firstChild;
function setText(node, s) { if (node.data !== s) node.data = s; }
function updateTimeDisplay() {
  setText(timeNow, fmt(S.playhead) + ' ');
  setText(timeAll, '/ ' + fmt(S.duration));
}

// ================= mouse on waveform =================
let dragState = null;
let hoverX = null;

function snapTime(t, W) {
  if (!$('optSnap').checked) return t;
  const tol = (8 * (window.devicePixelRatio || 1)) * (S.view.end - S.view.start) / W;
  let best = t, bd = tol;
  const pts = [0, S.duration, S.playhead];
  for (const [a, b] of S.removed) pts.push(a, b);
  for (const p of pts) { const d = Math.abs(p - t); if (d < bd) { bd = d; best = p; } }
  return best;
}

waveC.addEventListener('mousedown', (e) => {
  if (!S.buffer || e.button !== 0) return;
  const r = waveC.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const W = waveC.width;
  const x = (e.clientX - r.left) * dpr;
  const t = xToT(x, W);
  // grab a selection edge?
  if (S.sel) {
    const xa = tToX(S.sel.a, W), xb = tToX(S.sel.b, W);
    if (Math.abs(x - xa) < 6 * dpr) { dragState = { mode: 'edge', fixed: S.sel.b, moved: true }; return; }
    if (Math.abs(x - xb) < 6 * dpr) { dragState = { mode: 'edge', fixed: S.sel.a, moved: true }; return; }
  }
  if (e.shiftKey) {
    const anchor = S.sel ? (Math.abs(t - S.sel.a) < Math.abs(t - S.sel.b) ? S.sel.b : S.sel.a) : S.playhead;
    S.sel = { a: Math.min(anchor, t), b: Math.max(anchor, t) };
    dragState = { mode: 'edge', fixed: anchor, moved: true };
    updateSelInputs(); draw();
    return;
  }
  dragState = { mode: 'new', x0: x, t0: snapTime(t, W), moved: false };
});

window.addEventListener('mousemove', (e) => {
  const r = waveC.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const W = waveC.width;
  const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  const oldHover = hoverX;
  hoverX = inside && S.buffer ? e.clientX - r.left : null;
  if (S.buffer && inside && !dragState && S.sel) {
    const x = (e.clientX - r.left) * dpr;
    const near = Math.abs(x - tToX(S.sel.a, W)) < 6 * dpr || Math.abs(x - tToX(S.sel.b, W)) < 6 * dpr;
    waveC.style.cursor = near ? 'ew-resize' : 'text';
  }
  if (!dragState) { if (hoverX !== oldHover) draw(); return; }
  const x = clamp((e.clientX - r.left) * dpr, 0, W);
  // auto-scroll when dragging outside
  if (e.clientX < r.left || e.clientX > r.right) {
    const w = S.view.end - S.view.start;
    const dir = e.clientX < r.left ? -1 : 1;
    setView(S.view.start + dir * w * 0.02, S.view.end + dir * w * 0.02);
  }
  const t = clamp(snapTime(xToT(x, W), W), 0, S.duration);
  if (dragState.mode === 'new') {
    if (!dragState.moved && Math.abs(x - dragState.x0) < 3 * dpr) return;
    dragState.moved = true;
    S.sel = { a: Math.min(dragState.t0, t), b: Math.max(dragState.t0, t) };
  } else if (dragState.mode === 'edge') {
    S.sel = { a: Math.min(dragState.fixed, t), b: Math.max(dragState.fixed, t) };
  }
  updateSelInputs(); draw();
});

window.addEventListener('mouseup', () => {
  if (!dragState) return;
  const ds = dragState;
  dragState = null;
  if (ds.mode === 'new' && !ds.moved) {
    seek(ds.t0);
    if (!$('optLoop').checked) { S.sel = null; updateSelInputs(); }
  } else if (S.sel && S.sel.b - S.sel.a < 0.001) {
    S.sel = null; updateSelInputs();
  } else if (S.sel && player.playing && $('optLoop').checked) {
    player.start(S.sel.a);
  }
  updateButtons();
  draw();
});

waveC.addEventListener('dblclick', (e) => {
  if (!S.buffer) return;
  const r = waveC.getBoundingClientRect();
  const t = xToT((e.clientX - r.left) * (window.devicePixelRatio || 1), waveC.width);
  // find region (kept or removed) containing t
  const all = [...S.removed, ...kept()].sort((a, b) => a[0] - b[0]);
  const reg = all.find(([a, b]) => t >= a && t <= b);
  if (reg) { S.sel = { a: reg[0], b: reg[1] }; updateSelInputs(); updateButtons(); draw(); }
});

waveC.addEventListener('mouseleave', () => { hoverX = null; draw(); });

function onWheel(e, el) {
  if (!S.buffer) return;
  e.preventDefault();
  const r = el.getBoundingClientRect();
  const W = waveC.width;
  const t = xToT((e.clientX - r.left) * (window.devicePixelRatio || 1), W);
  const w = S.view.end - S.view.start;
  if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    const d = (e.shiftKey ? e.deltaY : e.deltaX) || e.deltaY;
    setView(S.view.start + (d / 1000) * w, S.view.end + (d / 1000) * w);
    draw();
  } else {
    zoomAt(t, e.deltaY > 0 ? 1.25 : 0.8);
  }
}
waveC.addEventListener('wheel', (e) => onWheel(e, waveC), { passive: false });
rulerC.addEventListener('wheel', (e) => onWheel(e, rulerC), { passive: false });

// ruler: click/drag to seek
let rulerDrag = false;
rulerC.addEventListener('mousedown', (e) => { if (!S.buffer) return; rulerDrag = true; rulerSeek(e); });
window.addEventListener('mousemove', (e) => { if (rulerDrag) rulerSeek(e); });
window.addEventListener('mouseup', () => { rulerDrag = false; });
function rulerSeek(e) {
  const r = rulerC.getBoundingClientRect();
  seek(clamp(xToT((e.clientX - r.left) * (window.devicePixelRatio || 1), rulerC.width), 0, S.duration));
}

// overview: drag view
let ovDrag = null;
ovC.addEventListener('mousedown', (e) => {
  if (!S.buffer) return;
  const r = ovC.getBoundingClientRect();
  const t = ((e.clientX - r.left) / r.width) * S.duration;
  const w = S.view.end - S.view.start;
  if (t < S.view.start || t > S.view.end) setView(t - w / 2, t + w / 2);
  ovDrag = { x: e.clientX, start: S.view.start };
  draw();
});
window.addEventListener('mousemove', (e) => {
  if (!ovDrag) return;
  const r = ovC.getBoundingClientRect();
  const dt = ((e.clientX - ovDrag.x) / r.width) * S.duration;
  const w = S.view.end - S.view.start;
  setView(ovDrag.start + dt, ovDrag.start + dt + w);
  draw();
});
window.addEventListener('mouseup', () => { ovDrag = null; });
ovC.addEventListener('wheel', (e) => {
  if (!S.buffer) return;
  e.preventDefault();
  zoomAt((S.view.start + S.view.end) / 2, e.deltaY > 0 ? 1.25 : 0.8);
}, { passive: false });

function seek(t) {
  S.playhead = clamp(t, 0, S.duration);
  if (player.playing) player.start(S.playhead);
  draw();
}

// ================= edit operations =================
function needSel() {
  if (!S.sel || S.sel.b - S.sel.a < 0.001) { toast(t('m.needSel'), true); return false; }
  return true;
}
function opCut() {
  if (!needSel()) return;
  commit([...S.removed, [S.sel.a, S.sel.b]], t('m.removed', { len: fmt(S.sel.b - S.sel.a) }));
  S.playhead = S.sel.b <= S.duration ? S.sel.b : S.playhead;
  S.sel = null; updateSelInputs(); updateButtons(); draw();
}
function opKeep() {
  if (!needSel()) return;
  const inside = intersect(S.removed, S.sel.a, S.sel.b);
  commit([[0, S.sel.a], [S.sel.b, S.duration], ...inside], t('m.keptOnly'));
  S.playhead = S.sel.a; draw();
}
function opRestore() {
  if (!needSel()) return;
  commit(subtract(S.removed, S.sel.a, S.sel.b), t('m.restored'));
}
function opInvert() { if (S.buffer) commit(kept(), t('m.inverted')); }
function opClear() { if (S.buffer && S.removed.length) commit([], t('m.cleared')); }

// ================= silence detection =================
function detectSilence(thrDb, minLen, pad) {
  const sec = S.energyWin / S.buffer.sampleRate;       // length of one window
  const thr = Math.pow(10, thrDb / 10);                // energy is a mean square
  const lo = S.sel ? S.sel.a : 0, hi = S.sel ? S.sel.b : S.duration;
  const w0 = Math.ceil(lo / sec - 1e-6), w1 = hi >= S.duration ? S.energy.length : Math.floor(hi / sec + 1e-6);
  const out = [];
  let run = -1;
  for (let w = w0; w <= w1; w++) {
    if (w < w1 && S.energy[w] < thr) { if (run < 0) run = w; }
    else if (run >= 0) { out.push([run === w0 ? lo : run * sec, w === w1 ? hi : w * sec]); run = -1; }
  }
  return out
    .filter(([a, b]) => b - a >= minLen)
    .map(([a, b]) => [a <= lo + 0.001 ? a : a + pad, b >= hi - 0.001 ? b : b - pad])
    .filter(([a, b]) => b - a > 0.01);
}
function updateSilencePreview() {
  const thr = +$('silThresh').value, min = +$('silMin').value, pad = +$('silPad').value;
  $('oSilThresh').textContent = `${thr} dB`;
  $('oSilMin').textContent = `${min.toFixed(2)} s`;
  $('oSilPad').textContent = `${pad.toFixed(2)} s`;
  const found = detectSilence(thr, min, pad);
  $('silResult').textContent = t('sil.found', { n: found.length, len: fmt(sumLen(found)) });
  return found;
}
function openSilence() {
  if (!S.buffer) return;
  $('silScope').textContent = S.sel ? t('sil.inSel', { a: fmt(S.sel.a), b: fmt(S.sel.b) }) : t('sil.whole');
  $('silenceModal').classList.remove('hidden');
  updateSilencePreview();
}
['silThresh', 'silMin', 'silPad'].forEach((id) => $(id).addEventListener('input', updateSilencePreview));
$('silCancel').onclick = () => $('silenceModal').classList.add('hidden');
$('silApply').onclick = () => {
  const found = updateSilencePreview();
  $('silenceModal').classList.add('hidden');
  if (!found.length) { toast(t('m.noSilence')); return; }
  commit([...S.removed, ...found], t('m.silenceRemoved', { n: found.length, len: fmt(sumLen(found)) }));
};

// ================= effects =================
const FX_DEFAULTS = {
  fxSpeed: 1, fxPitch: 0, fxVolume: 0, fxBass: 0, fxTreble: 0, fxFadeIn: 0, fxFadeOut: 0, fxSmooth: 10, fxDenoiseAmt: 12,
  fxFormant: false, fxNormalize: false, fxDenoise: false, fxHighpass: false, fxCompressor: false, fxLimiter: false, fxMono: false, fxReverse: false,
};
const FX_OUT = {
  fxSpeed: ['oSpeed', (v) => `${(+v).toFixed(2)}×`],
  fxPitch: ['oPitch', (v) => `${v > 0 ? '+' : ''}${v} ${t('unit.semi')}`],
  fxVolume: ['oVolume', (v) => `${v > 0 ? '+' : ''}${v} dB`],
  fxBass: ['oBass', (v) => `${v > 0 ? '+' : ''}${v} dB`],
  fxTreble: ['oTreble', (v) => `${v > 0 ? '+' : ''}${v} dB`],
  fxFadeIn: ['oFadeIn', (v) => `${(+v).toFixed(1)} s`],
  fxFadeOut: ['oFadeOut', (v) => `${(+v).toFixed(1)} s`],
  fxSmooth: ['oSmooth', (v) => `${v} ms`],
  fxDenoiseAmt: ['oDenoiseAmt', (v) => `${v} dB`],
};
function refreshFxLabels() {
  $('denoiseBox').classList.toggle('off', !$('fxDenoise').checked);
  for (const [id, [out, f]] of Object.entries(FX_OUT)) $(out).textContent = f($(id).value);
}
function getFx() {
  return {
    speed: +$('fxSpeed').value, pitch: +$('fxPitch').value, volume: +$('fxVolume').value,
    bass: +$('fxBass').value, treble: +$('fxTreble').value, fadeIn: +$('fxFadeIn').value, fadeOut: +$('fxFadeOut').value,
    smoothMs: +$('fxSmooth').value, formant: $('fxFormant').checked, normalize: $('fxNormalize').checked,
    denoise: $('fxDenoise').checked, denoiseAmount: +$('fxDenoiseAmt').value, highpass: $('fxHighpass').checked, compressor: $('fxCompressor').checked,
    limiter: $('fxLimiter').checked, reverse: $('fxReverse').checked,
  };
}
let saveTimer = 0;
function saveSettings() { clearTimeout(saveTimer); saveTimer = setTimeout(writeSettings, 250); }
window.addEventListener('pagehide', () => { if (saveTimer) writeSettings(); });
function writeSettings() {
  clearTimeout(saveTimer); saveTimer = 0;
  const o = {};
  for (const id of Object.keys(FX_DEFAULTS)) o[id] = typeof FX_DEFAULTS[id] === 'boolean' ? $(id).checked : $(id).value;
  for (const id of ['exFormat', 'exBitrate', 'exRate']) o[id] = $(id).value;
  for (const id of ['optSkip', 'optFollow', 'optSnap']) o[id] = $(id).checked;
  o.monitorVol = $('monitorVol').value;
  localStorage.setItem('audiocut-settings', JSON.stringify(o));
}
function loadSettings() {
  try {
    const o = JSON.parse(localStorage.getItem('audiocut-settings') || '{}');
    for (const [id, v] of Object.entries(o)) {
      const el = $(id); if (!el) continue;
      if (!PREFS.rememberFx && id in FX_DEFAULTS) continue;
      if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
    }
  } catch {}
  master.gain.value = +$('monitorVol').value;
  refreshFxLabels(); updateExportUI();
}
// ---- effects state in undo history ----
function getFxState() {
  const o = {};
  for (const id of Object.keys(FX_DEFAULTS)) o[id] = typeof FX_DEFAULTS[id] === 'boolean' ? $(id).checked : String($(id).value);
  return o;
}
function applyFxState(st) {
  if (!st) return;
  for (const [id, v] of Object.entries(st)) {
    const el = $(id); if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
  }
  S.fxSnap = getFxState();
  refreshFxLabels(); updateStatus(); invalidatePreview(); saveSettings();
}
// called when an effect change is finished (slider released, checkbox toggled, reset)
function fxCommit() {
  const cur = getFxState();
  if (S.fxSnap && JSON.stringify(cur) === JSON.stringify(S.fxSnap)) return;
  S.undo.push(snapshot(S.fxSnap || cur));
  if (S.undo.length > 300) S.undo.shift();
  S.redo = [];
  S.fxSnap = cur;
  updateButtons();
}
function resetFx(id) {
  $(id).value = FX_DEFAULTS[id];
  $(id).dispatchEvent(new Event('input'));
  fxCommit();
}

for (const id of Object.keys(FX_DEFAULTS)) {
  $(id).addEventListener('input', () => { refreshFxLabels(); updateStatus(); invalidatePreview(); saveSettings(); });
  $(id).addEventListener('change', fxCommit);
  // double click slider → reset to default
  if (typeof FX_DEFAULTS[id] !== 'boolean') {
    $(id).addEventListener('dblclick', () => resetFx(id));
    const out = FX_OUT[id] && $(FX_OUT[id][0]);
    if (out) { out.dataset.i18nTitle = 'fx.clickReset'; out.title = t('fx.clickReset'); out.onclick = () => resetFx(id); }
  }
}
$('btnFxReset').onclick = () => {
  for (const [id, v] of Object.entries(FX_DEFAULTS)) { if (typeof v === 'boolean') $(id).checked = v; else $(id).value = v; }
  refreshFxLabels(); updateStatus(); invalidatePreview(); saveSettings();
  fxCommit();
};
$('monitorVol').addEventListener('input', () => { master.gain.value = +$('monitorVol').value; saveSettings(); });
['optSkip', 'optFollow', 'optSnap'].forEach((id) => $(id).addEventListener('change', () => { saveSettings(); if (id === 'optSkip') player.restart(); }));
$('optLoop').addEventListener('change', () => player.restart());

function updateExportUI() {
  const f = $('exFormat').value;
  $('exBitrate').disabled = f === 'wav' || f === 'flac';
}
['exFormat', 'exBitrate', 'exRate'].forEach((id) => $(id).addEventListener('change', () => { updateExportUI(); saveSettings(); }));

// ================= render / export =================
function exportSegments() {
  let segs = kept();
  if ($('exSelOnly').checked) {
    if (!needSel()) return null;
    segs = intersect(segs, S.sel.a, S.sel.b);
  }
  if (!segs.length) { toast(t('m.nothingToExport'), true); return null; }
  return segs;
}
function buildJob(segs) {
  return {
    input: S.path, segments: segs, fx: getFx(), srcRate: S.srcRate,
    opts: { bitrate: +$('exBitrate').value, sampleRate: $('exRate').value ? +$('exRate').value : null, mono: $('fxMono').checked },
  };
}
function showProgress(label) {
  $('progLabel').textContent = label; $('progFill').style.width = '0%'; $('progPct').textContent = '0%';
  $('progressModal').classList.remove('hidden');
}
function hideProgress() { $('progressModal').classList.add('hidden'); }
window.api.onProgress(({ p, key, i, n }) => {
  $('progLabel').textContent = t('prog.' + key, { i, n }) + '…';
  $('progFill').style.width = (p * 100).toFixed(1) + '%';
  $('progPct').textContent = Math.round(p * 100) + '%';
});
$('btnCancel').onclick = () => window.api.cancelRender();

async function renderPreview() {
  if (!S.buffer) return;
  await ffmpegReady;
  if (!S.ffmpeg.found) { toast(t('m.previewNeedsFfmpeg'), true); return; }
  const segs = exportSegments(); if (!segs) return;
  player.pause();
  showProgress(t('prog.preview') + '…');
  const res = await window.api.renderPreview(buildJob(segs));
  hideProgress();
  if (res.cancelled) return;
  if (!res.ok) { toast(t('m.ffmpegError', { err: res.error }), true, 9000); return; }
  const buf = await ctx.decodeAudioData(wholeBuffer(res.data));
  previewPlayer.set(buf);
  previewPlayer.play();
}

async function doExport() {
  if (!S.buffer) return;
  await ffmpegReady;
  if (!S.ffmpeg.found) { toast(t('m.exportNeedsFfmpeg'), true, 8000); return; }
  const segs = exportSegments(); if (!segs) return;
  const ext = $('exFormat').value;
  let base = S.path.replace(/\.[^.\\/]+$/, '');
  if (PREFS.folder) base = PREFS.folder.replace(/[\\/]+$/, '') + '\\' + base.split(/[\\/]/).pop();
  const out = await window.api.saveDialog({ defaultPath: `${base}${PREFS.suffix}.${ext}`, ext });
  if (!out) return;
  if (out.toLowerCase() === S.path.toLowerCase()) { toast(t('m.noOverwrite'), true); return; }
  player.pause(); previewPlayer.stop();
  const job = { ...buildJob(segs), output: out, fmt: ext, separate: $('exSeparate').checked && segs.length > 1 };
  showProgress(t('prog.export') + '…');
  const t0 = performance.now();
  const res = await window.api.renderExport(job);
  hideProgress();
  if (res.cancelled) { toast(t('m.exportCancelled')); return; }
  if (res.sameAsSource) { toast(t('m.noOverwrite'), true); return; }
  if (!res.ok) { toast(t('m.exportError', { err: res.error }), true, 10000); return; }
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  const el = $('toast');
  el.className = 'toast';
  const what = res.outputs.length > 1 ? t('m.nFiles', { n: res.outputs.length }) : escapeHtml(res.outputs[0].split(/[\\/]/).pop());
  el.innerHTML = `${t('m.saved', { what, secs })} &nbsp; <a id="showOut">${t('m.showInFolder')}</a>`;
  $('showOut').onclick = () => window.api.showInFolder(res.outputs[0]);
  if (PREFS.openFolder) window.api.showInFolder(res.outputs[0]);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 8000);
}

// ================= UI state =================
function updateStatus() {
  if (!S.buffer) {
    for (const [id, key] of [['stOrig', 'st.orig'], ['stKept', 'st.kept'], ['stOut', 'st.out'], ['stSegs', 'st.segs']]) $(id).textContent = `${t(key)}: —`;
    return;
  }
  const k = kept();
  const kl = sumLen(k);
  const speed = +$('fxSpeed').value || 1;
  $('stOrig').innerHTML = `${t('st.orig')}: <b>${fmt(S.duration)}</b>`;
  $('stKept').innerHTML = `${t('st.kept')}: <b>${fmt(kl)}</b> <span class="muted">(−${fmt(S.duration - kl)})</span>`;
  $('stOut').innerHTML = `${t('st.out')}: <b>${fmt(kl / speed)}</b>`;
  $('stSegs').innerHTML = `${t('st.segs')}: <b>${k.length}</b>`;
}
function updateButtons() {
  const has = !!S.buffer, sel = has && !!S.sel;
  for (const id of ['btnPlay', 'btnStop', 'btnZoomIn', 'btnZoomOut', 'btnZoomFit', 'btnInvert', 'btnSilence', 'btnExport', 'btnPrevRender', 'btnSetIn', 'btnSetOut']) $(id).disabled = !has;
  for (const id of ['btnCut', 'btnKeep', 'btnRestore', 'btnZoomSel']) $(id).disabled = !sel;
  $('btnClear').disabled = !has || !S.removed.length;
  $('btnUndo').disabled = !S.undo.length;
  $('btnRedo').disabled = !S.redo.length;
}
function updateSelInputs() {
  if (S.sel) {
    if (document.activeElement !== $('selStart')) $('selStart').value = fmt(S.sel.a);
    if (document.activeElement !== $('selEnd')) $('selEnd').value = fmt(S.sel.b);
    $('selLen').textContent = 'Δ ' + fmt(S.sel.b - S.sel.a);
  } else {
    $('selStart').value = ''; $('selEnd').value = ''; $('selLen').textContent = '—';
  }
  updateButtons();
}
function applySelInputs() {
  if (!S.buffer) return;
  let a = parseTime($('selStart').value), b = parseTime($('selEnd').value);
  if (isNaN(a) && isNaN(b)) return;
  if (isNaN(a)) a = S.sel ? S.sel.a : 0;
  if (isNaN(b)) b = S.sel ? S.sel.b : S.duration;
  a = clamp(a, 0, S.duration); b = clamp(b, 0, S.duration);
  if (b < a) [a, b] = [b, a];
  S.sel = b - a > 0.0005 ? { a, b } : null;
  updateSelInputs(); draw();
}
for (const id of ['selStart', 'selEnd']) {
  $(id).addEventListener('change', applySelInputs);
  $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') { applySelInputs(); e.target.blur(); } e.stopPropagation(); });
}
function setIn() {
  const t = S.playhead;
  S.sel = { a: t, b: S.sel && S.sel.b > t ? S.sel.b : S.duration };
  updateSelInputs(); draw();
}
function setOut() {
  const t = S.playhead;
  S.sel = { a: S.sel && S.sel.a < t ? S.sel.a : 0, b: t };
  if (S.sel.b - S.sel.a < 0.001) S.sel = null;
  updateSelInputs(); draw();
}

// ================= wiring =================
$('btnOpen').onclick = async () => { const p = await window.api.openDialog(); if (p) loadPath(p); };
$('dropZone').onclick = () => $('btnOpen').click();
$('btnPlay').onclick = () => player.toggle();
$('btnStop').onclick = () => { player.pause(); S.playhead = S.sel ? S.sel.a : 0; draw(); };
$('btnUndo').onclick = undo;
$('btnRedo').onclick = redo;
$('btnZoomIn').onclick = () => zoomAt(player.playing || isInView(S.playhead) ? S.playhead : (S.view.start + S.view.end) / 2, 0.6);
$('btnZoomOut').onclick = () => zoomAt((S.view.start + S.view.end) / 2, 1.6);
$('btnZoomFit').onclick = () => { setView(0, S.duration); draw(); };
$('btnZoomSel').onclick = zoomToSel;
$('btnCut').onclick = opCut;
$('btnKeep').onclick = opKeep;
$('btnRestore').onclick = opRestore;
$('btnInvert').onclick = opInvert;
$('btnClear').onclick = opClear;
$('btnSilence').onclick = openSilence;
$('btnSetIn').onclick = setIn;
$('btnSetOut').onclick = setOut;
$('btnExport').onclick = doExport;
$('btnPrevRender').onclick = renderPreview;
$('btnPrevPlay').onclick = () => previewPlayer.toggle();
$('prevSeek').addEventListener('input', () => { previewPlayer.seeking = true; if (previewPlayer.buffer) $('prevTime').textContent = `${fmt(($('prevSeek').value / 1000) * previewPlayer.buffer.duration)} / ${fmt(previewPlayer.buffer.duration)}`; });
$('prevSeek').addEventListener('change', () => { previewPlayer.seeking = false; previewPlayer.seek($('prevSeek').value / 1000); });
$('btnHelp').onclick = () => $('helpModal').classList.remove('hidden');
$('helpClose').onclick = () => $('helpModal').classList.add('hidden');

function isInView(t) { return t >= S.view.start && t <= S.view.end; }
function zoomToSel() {
  if (!S.sel) return;
  const pad = (S.sel.b - S.sel.a) * 0.08;
  setView(S.sel.a - pad, S.sel.b + pad); draw();
}

// drag & drop
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
window.addEventListener('dragleave', (e) => { e.preventDefault(); if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
  const f = e.dataTransfer.files[0];
  if (f) loadPath(window.api.pathForFile(f));
});
window.api.onOpenPath((p) => loadPath(p));

// keyboard
window.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' && e.target.type === 'text') return;
  if (tag === 'select') return;
  const modal = !$('silenceModal').classList.contains('hidden') || !$('helpModal').classList.contains('hidden') || !$('settingsModal').classList.contains('hidden');
  if (e.key === 'Escape') {
    $('silenceModal').classList.add('hidden'); $('helpModal').classList.add('hidden');
    if (!$('settingsModal').classList.contains('hidden')) cancelSettings();
    if (!modal) { if (S.sel) { S.sel = null; updateSelInputs(); draw(); } else player.pause(); }
    return;
  }
  if (modal || !$('progressModal').classList.contains('hidden')) return;
  const k = e.key.toLowerCase();
  if (e.ctrlKey && k === ',') { e.preventDefault(); openSettings(); return; }
  if (e.ctrlKey && k === 'o') { e.preventDefault(); $('btnOpen').click(); return; }
  if (e.ctrlKey && k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
  if (e.ctrlKey && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return; }
  // arrows on a focused slider adjust the slider, not the playhead
  if (tag === 'input' && e.target.type === 'range' && e.key.startsWith('Arrow')) return;
  if (!S.buffer) return;
  if (e.ctrlKey && k === 'e') { e.preventDefault(); doExport(); return; }
  if (e.ctrlKey && k === 'a') { e.preventDefault(); S.sel = { a: 0, b: S.duration }; updateSelInputs(); draw(); return; }
  if (e.ctrlKey) return;
  switch (e.key) {
    case ' ': e.preventDefault(); if (e.target.blur) e.target.blur(); player.toggle(); break;
    case 'Delete': case 'Backspace': e.preventDefault(); opCut(); break;
    case 'ArrowLeft': case 'ArrowRight': {
      e.preventDefault();
      const d = (e.altKey ? 0.05 : PREFS.step * (e.shiftKey ? 5 : 1)) * (e.key === 'ArrowLeft' ? -1 : 1);
      seek(S.playhead + d);
      if (!isInView(S.playhead)) { const w = S.view.end - S.view.start; setView(S.playhead - w / 2, S.playhead + w / 2); draw(); }
      break;
    }
    case 'Home': seek(0); setView(0, S.view.end - S.view.start); draw(); break;
    case 'End': seek(S.duration); { const w = S.view.end - S.view.start; setView(S.duration - w, S.duration); } draw(); break;
    case '+': case '=': $('btnZoomIn').click(); break;
    case '-': case '_': $('btnZoomOut').click(); break;
    case '0': $('btnZoomFit').click(); break;
    default:
      if (k === 'i') setIn();
      else if (k === 'o') setOut();
      else if (k === 'k') opKeep();
      else if (k === 'r') opRestore();
      else if (k === 'z') zoomToSel();
      else if (k === 'p') renderPreview();
      else if (k === 'l') { $('optLoop').checked = !$('optLoop').checked; player.restart(); toast(t('m.loop', { state: t($('optLoop').checked ? 'm.on' : 'm.off') }), false, 1200); }
  }
  // blur buttons so space doesn't re-trigger them
  if (tag === 'button') e.target.blur();
});
document.addEventListener('click', (e) => { if (e.target.tagName === 'BUTTON' || e.target.type === 'checkbox') e.target.blur(); });

// ================= init =================
const ffmpegReady = window.api.ffmpegInfo().then((info) => { S.ffmpeg = info; S.ffmpegChecked = true; });
(async function init() {
  setLanguage(LANG);
  loadSettings();
  S.fxSnap = getFxState();
  updateButtons();
  resize();
  await ffmpegReady;
  updateFfmpegStatus();
  $('stFfmpeg').title = S.ffmpeg.path || '';
  if (!S.ffmpeg.rubberband) {
    $('fxFormant').disabled = true;
    $('fxFormant').parentElement.dataset.i18nTitle = 'fx.formant.na';
    $('fxFormant').parentElement.title = t('fx.formant.na');
  }
})();

function updateFfmpegStatus() {
  $('stFfmpeg').innerHTML = S.ffmpeg.found
    ? `ffmpeg: <b style="color:var(--keep)">OK</b>${S.ffmpeg.rubberband ? ' · rubberband' : ''}`
    : `ffmpeg: <b style="color:var(--cut)">${t('st.ffmpegMissing')}</b>`;
}

// ================= language =================
function setLanguage(lang) {
  if (!I18N[lang]) return;
  LANG = lang;
  localStorage.setItem('audiocut-lang', lang);
  $('langSelect').value = lang;
  applyI18n();
  refreshPrefsUI();
  refreshFxLabels();
  updateStatus();
  if (S.ffmpegChecked) updateFfmpegStatus();
  if (!$('silenceModal').classList.contains('hidden')) openSilence();
  if (previewPlayer.buffer) previewPlayer.updateUI();
  else if ($('prevTime').textContent !== '—') $('prevTime').textContent = t('preview.changed');
  window.api.setLang(lang);
}
$('langSelect').addEventListener('change', (e) => { setLanguage(e.target.value); e.target.blur(); });

// ================= settings window =================
function refreshPrefsUI() {
  $('setWave').value = PREFS.wave;
  $('setStep').value = String(PREFS.step);
  $('setRememberFx').checked = PREFS.rememberFx;
  $('setSuffix').value = PREFS.suffix;
  $('setOpenFolder').checked = PREFS.openFolder;
  $('setFolderPath').textContent = PREFS.folder || t('set.folder.source');
  $('setFolderPath').title = PREFS.folder;
  $('setFolderClear').classList.toggle('hidden', !PREFS.folder);
  document.querySelector('[data-i18n="h.arrows"]').textContent = t('h.arrows', { step: PREFS.step });
  document.documentElement.style.setProperty('--wave', waveColors().base);
}
function setPref(key, value) {
  PREFS[key] = value;
  localStorage.setItem('audiocut-prefs', JSON.stringify(PREFS));
  refreshPrefsUI();
  if (key === 'wave') draw();
}
// changes are visible at once; Cancel brings back the state from when the window was opened
let settingsBackup = null;
function openSettings() {
  settingsBackup = { prefs: { ...PREFS }, lang: LANG };
  refreshPrefsUI();
  showSettingsTab('general');
  $('settingsModal').classList.remove('hidden');
}
function closeSettings() {
  settingsBackup = null;
  $('settingsModal').classList.add('hidden');
}
function cancelSettings() {
  if (settingsBackup) {
    const { prefs, lang } = settingsBackup;
    for (const [k, v] of Object.entries(prefs)) if (PREFS[k] !== v) setPref(k, v);
    if (lang !== LANG) setLanguage(lang);
  }
  closeSettings();
}
function showSettingsTab(name) {
  document.querySelectorAll('#settingsModal .tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === name);
    b.setAttribute('aria-selected', b.dataset.tab === name);
  });
  document.querySelectorAll('#settingsModal .tabpane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== name));
}
document.querySelectorAll('#settingsModal .tab').forEach((b) => { b.onclick = () => showSettingsTab(b.dataset.tab); });
async function openLink(which) {
  if (!(await window.api.openLink(which))) toast(t('m.linkFailed'), true);
}
$('btnSettings').onclick = openSettings;
$('setSave').onclick = closeSettings;
$('setCancel').onclick = cancelSettings;
$('setX').onclick = cancelSettings;
$('setWave').addEventListener('change', (e) => { setPref('wave', e.target.value); e.target.blur(); });
$('setStep').addEventListener('change', (e) => { setPref('step', +e.target.value); e.target.blur(); });
$('setRememberFx').addEventListener('change', (e) => setPref('rememberFx', e.target.checked));
$('setOpenFolder').addEventListener('change', (e) => setPref('openFolder', e.target.checked));
// characters Windows does not allow in file names are dropped
$('setSuffix').addEventListener('change', (e) => setPref('suffix', e.target.value.replace(/[\\/:*?"<>|]/g, '').trimEnd()));
$('setFolderPick').onclick = async () => { const p = await window.api.pickFolder(PREFS.folder); if (p) setPref('folder', p); };
$('setFolderClear').onclick = () => setPref('folder', '');
$('setReset').onclick = () => { for (const [k, v] of Object.entries(PREF_DEFAULTS)) setPref(k, v); };
$('linkProfile').onclick = (e) => { e.preventDefault(); openLink('profile'); };
$('linkRepo').onclick = (e) => { e.preventDefault(); openLink('repo'); };
window.api.appVersion().then((v) => { $('appVersion').textContent = v; });
