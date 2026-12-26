'use strict';
// Tracks and clips. S.tracks and everything inside is never changed in place, always replaced,
// so history and drawing can compare references.
//   track = { id, name, vol (dB), pan (-1..1), mute, solo, color, clips: [clip] sorted, not overlapping }
//   clip  = { id, media, start (on the timeline), off (in the media), len }   seconds on the sample grid
let idSeq = 0;
const newId = () => ++idSeq;
const TINY = 1e-6;
const onGrid = (t) => Math.round(t * ctx.sampleRate) / ctx.sampleRate;
const clipEnd = (c) => c.start + c.len;
const dbGain = (db) => Math.pow(10, db / 20);

const makeClip = (media, start = 0, off = 0, len = media.duration - off) => ({ id: newId(), media, start: onGrid(start), off: onGrid(off), len: onGrid(len) });
function makeTrack(name, clips = []) {
  const used = new Set(S.tracks.map((tr) => tr.color));
  let color = 0;
  while (used.has(color)) color++;
  return { id: newId(), name, vol: 0, pan: 0, mute: false, solo: false, color, clips };
}
const tracksDuration = (tracks) => tracks.reduce((m, tr) => (tr.clips.length ? Math.max(m, clipEnd(tr.clips[tr.clips.length - 1])) : m), 0);
const sortClips = (clips) => clips.sort((a, b) => a.start - b.start);

// remove a time range; the rest of a clip that was cut stays where it is
function eraseRange(clips, a, b) {
  a = onGrid(a); b = onGrid(b);
  if (!clips.some((c) => clipEnd(c) > a + TINY && c.start < b - TINY)) return clips;
  const out = [];
  for (const c of clips) {
    const e = clipEnd(c);
    if (e <= a + TINY || c.start >= b - TINY) { out.push(c); continue; }
    if (c.start < a - TINY) out.push({ ...c, len: a - c.start });
    if (e > b + TINY) out.push({ ...c, id: c.start < a - TINY ? newId() : c.id, start: b, off: c.off + (b - c.start), len: e - b });
  }
  return out;
}
// put clips on a track; what was there before is replaced
function insertClips(clips, add) {
  let out = clips;
  for (const c of add) out = eraseRange(out, c.start, clipEnd(c));
  return sortClips([...out, ...add]);
}
function splitClips(clips, at) {
  at = onGrid(at);
  const c = clips.find((x) => x.start < at - 0.001 && clipEnd(x) > at + 0.001);
  if (!c) return clips;
  const left = { ...c, len: at - c.start };
  const right = { ...c, id: newId(), start: at, off: c.off + left.len, len: c.len - left.len };
  return sortClips([...clips.filter((x) => x !== c), left, right]);
}
// does b play on seamlessly after a (same recording, no jump)?
const continues = (a, b) => a.media === b.media && Math.abs(clipEnd(a) - b.start) < TINY && Math.abs(a.off + a.len - b.off) < TINY;

// bring back erased audio in a range, using the hidden part of the neighbouring clips
function restoreRange(clips, a, b) {
  a = onGrid(a); b = onGrid(b);
  const add = [];
  for (const [g0, g1] of complement(clips.map((c) => [c.start, clipEnd(c)]), a, b)) {
    let from = g0;
    const L = clips.findLast((c) => clipEnd(c) <= g0 + TINY);
    if (L) {
      const e = Math.min(g1, L.start - L.off + L.media.duration);
      if (e > from + TINY) { add.push({ ...L, id: newId(), start: from, off: L.off + (from - L.start), len: e - from }); from = e; }
    }
    const R = clips.find((c) => c.start >= g1 - TINY);
    if (R) {
      const s = Math.max(from, R.start - R.off);
      if (g1 > s + TINY) add.push({ ...R, id: newId(), start: s, off: R.off - (R.start - s), len: g1 - s });
    }
  }
  if (!add.length) return clips;
  const out = [];
  for (const c of sortClips([...clips, ...add])) {
    const p = out[out.length - 1];
    if (p && continues(p, c) && c.start >= a - TINY && c.start <= b + TINY) out[out.length - 1] = { ...p, len: p.len + c.len };
    else out.push(c);
  }
  return out;
}

// clips as they are heard: a clip that was only split plays as one
const partsCache = new WeakMap();
function playParts(clips) {
  let parts = partsCache.get(clips);
  if (!parts) {
    parts = [];
    for (const c of clips) {
      const p = parts[parts.length - 1];
      if (p && continues(p, c)) p.len += c.len;
      else parts.push({ media: c.media, start: c.start, off: c.off, len: c.len });
    }
    partsCache.set(clips, parts);
  }
  return parts;
}
function audibleTracks() {
  const solo = S.tracks.some((tr) => tr.solo);
  return S.tracks.filter((tr) => (solo ? tr.solo : !tr.mute));
}
const balance = (pan) => [pan > 0 ? 1 - pan : 1, pan < 0 ? 1 + pan : 1];

// ================= mixdown =================
// how each channel of a source goes to left and right (same rules as Web Audio)
function downmix(n) {
  const h = Math.SQRT1_2;
  if (n === 1) return [[0, 1, 1]];
  if (n === 4) return [[0, 0.5, 0], [1, 0, 0.5], [2, 0.5, 0], [3, 0, 0.5]];
  if (n === 6) return [[0, 1, 0], [1, 0, 1], [2, h, h], [4, h, 0], [5, 0, h]];
  return [[0, 1, 0], [1, 0, 1]];
}
// The project needs no mixing when it is just one untouched file: ffmpeg then reads the original.
function untouchedMedia() {
  const au = audibleTracks();
  if (au.length !== 1 || au[0].vol || au[0].pan) return null;
  const parts = playParts(au[0].clips);
  if (parts.length !== 1) return null;
  const [p] = parts;
  return !p.media.recorded && p.start === 0 && p.off === 0 && Math.abs(p.len - p.media.duration) < 1e-4 ? p.media : null;
}
// Mix all audible tracks between two times and hand the samples over in blocks.
// write(Float32Array interleaved) may be async. Returns { channels, peak } or null when stopped.
async function mixdown(from, to, smoothMs, { begin, write, progress, stopped }) {
  const sr = ctx.sampleRate;
  const n0 = Math.round(from * sr), n1 = Math.round(to * sr);
  const fade = Math.round((smoothMs / 1000) * sr);
  const list = [];
  let channels = 1;
  for (const tr of audibleTracks()) {
    const [pl, pr] = balance(tr.pan), g = dbGain(tr.vol);
    for (const p of playParts(tr.clips)) {
      const s = Math.round(p.start * sr), o = Math.round(p.off * sr), n = Math.min(Math.round(p.len * sr), p.media.buffer.length - o);
      if (s + n <= n0 || s >= n1) continue;
      if (p.media.chs.length > 1 || tr.pan) channels = 2;
      list.push({ s, o, n, chs: p.media.chs, map: downmix(p.media.chs.length).map(([c, l, r]) => [c, l * g * pl, r * g * pr]), f: n > fade * 3 ? fade : 0 });
    }
  }
  await begin(channels);
  const BLOCK = 1 << 17;
  const L = new Float32Array(BLOCK), R = new Float32Array(BLOCK);
  let peak = 0;
  for (let b0 = n0; b0 < n1; b0 += BLOCK) {
    if (stopped()) return null;
    const len = Math.min(BLOCK, n1 - b0);
    L.fill(0); R.fill(0);
    for (const p of list) {
      const i0 = Math.max(0, p.s - b0), i1 = Math.min(len, p.s + p.n - b0);
      if (i1 <= i0) continue;
      const rel = b0 - p.s;                       // block index → index inside the part
      const a = Math.min(i1, Math.max(i0, p.f - rel)), z = Math.max(a, Math.min(i1, p.n - p.f - rel));
      for (const [c, gl, gr] of p.map) {
        const src = p.chs[c], d = rel + p.o;
        for (let i = i0; i < a; i++) { const v = src[i + d] * ((i + rel) / p.f); L[i] += v * gl; R[i] += v * gr; }
        if (gl) for (let i = a; i < z; i++) L[i] += src[i + d] * gl;
        if (gr && channels === 2) for (let i = a; i < z; i++) R[i] += src[i + d] * gr;
        for (let i = z; i < i1; i++) { const v = src[i + d] * ((p.n - i - rel) / p.f); L[i] += v * gl; R[i] += v * gr; }
      }
    }
    const out = new Float32Array(len * channels);
    if (channels === 1) out.set(L.subarray(0, len));
    else for (let i = 0; i < len; i++) { out[i * 2] = L[i]; out[i * 2 + 1] = R[i]; }
    for (let i = 0; i < out.length; i++) { const v = out[i] < 0 ? -out[i] : out[i]; if (v > peak) peak = v; }
    await write(out);
    progress((b0 + len - n0) / (n1 - n0));
  }
  return { channels, peak };
}
