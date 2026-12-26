'use strict';
const $ = (id) => document.getElementById(id);

// ================= state =================
const S = {
  tracks: [],           // see tracks.js
  duration: 0,          // end of the last clip
  active: 0,            // id of the selected track
  armed: 0,             // id of the track recordings go to (0 = decided when recording starts)
  clipSel: 0,           // id of the selected clip
  dirty: false,         // changed since the last save or export
  projectPath: '',      // project file, when there is one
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
const PREF_DEFAULTS = { wave: 'green', step: 1, rememberFx: true, folder: '', suffix: '_edit', openFolder: false,
  micId: '', micStereo: false, micClean: false, recFolder: '', projFolder: '' };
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
// the first track has the color from the settings, the next ones take turns
const TRACK_ONLY_COLORS = [{ base: '#f0a35e', sel: '#ffd3a8', dim: '#a3703f' }, { base: '#f08bb4', sel: '#ffc9de', dim: '#a35d79' }];
function trackColors(tr) {
  const all = [waveColors(), ...Object.values(WAVE_COLORS).filter((c) => c !== waveColors()), ...TRACK_ONLY_COLORS];
  return all[tr.color % all.length];
}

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
// a history entry = cuts + tracks + effect settings (references only: none of them is changed in place)
function snapshot(fx = S.fxSnap) {
  return { removed: S.removed, tracks: S.tracks, fx };
}
function pushUndo(entry) {
  S.undo.push(entry);
  if (S.undo.length > 300) S.undo.shift();
  S.redo = [];
  S.dirty = true;
  queueMicrotask(syncDirty);     // after the change itself is made
}
function commit(newRemoved, label) {
  pushUndo(snapshot());
  S.removed = mergeIntervals(newRemoved);
  onEdited();
  if (label) toast(label, false, 1500);
}
// base = the tracks before the change, when they were already changed live (dragging)
function commitTracks(tracks, label, base = S.tracks) {
  if (tracks === base) return;
  pushUndo({ ...snapshot(), tracks: base });
  S.tracks = tracks;
  onTracksChanged();
  if (label) toast(label, false, 1500);
}
const withClips = (id, f) => S.tracks.map((tr) => { if (tr.id !== id) return tr; const clips = f(tr.clips); return clips === tr.clips ? tr : { ...tr, clips }; });
// change the clips of one track; false when nothing changed
function editClips(id, f, label) {
  const tracks = withClips(id, f);
  if (tracks.every((tr, i) => tr === S.tracks[i])) return false;
  commitTracks(tracks, label);
  return true;
}
function restore(st) {
  const cutsChanged = st.removed !== S.removed;
  const tracksChanged = st.tracks !== S.tracks;
  const fxChanged = st.fx && JSON.stringify(st.fx) !== JSON.stringify(S.fxSnap);
  S.removed = st.removed;
  S.tracks = st.tracks;
  if (fxChanged) applyFxState(st.fx);
  if (tracksChanged) onTracksChanged(); else onEdited();
  const n = cutsChanged + tracksChanged + !!fxChanged;
  return t(n !== 1 ? 'm.what.change' : fxChanged ? 'm.what.fx' : cutsChanged ? 'm.what.cut' : 'm.what.tracks');
}
function undo() {
  if (!S.undo.length || dragState) return;
  S.dirty = true;
  S.redo.push(snapshot());
  toast(t('m.undone', { what: restore(S.undo.pop()) }), false, 1200);
}
function redo() {
  if (!S.redo.length || dragState) return;
  S.dirty = true;
  S.undo.push(snapshot());
  toast(t('m.redone', { what: restore(S.redo.pop()) }), false, 1200);
}
// length, selected track and mixer after the tracks changed
function syncTracks() {
  S.duration = tracksDuration(S.tracks);
  if (!S.tracks.some((tr) => tr.id === S.active)) S.active = S.tracks.length ? S.tracks[0].id : 0;
  if (!S.tracks.some((tr) => tr.id === S.armed)) S.armed = 0;
  if (S.clipSel && !selectedClip()) S.clipSel = 0;
  if (!recorder.active) {
    S.playhead = Math.min(S.playhead, S.duration);
    if (S.sel && !dragState) { const b = Math.min(S.sel.b, S.duration); S.sel = b - S.sel.a > 0.001 ? { a: S.sel.a, b } : null; }
  }
  mixer.update();
}
function onTracksChanged() {
  syncTracks();
  setView(S.view.start, S.view.end);
  renderHeads();
  refreshFileInfo();
  updateSelInputs();
  onEdited();
}
function onEdited() {
  if (player.playing && !recorder.active) player.restart();
  invalidatePreview();
  syncDirty();
  updateStatus();
  updateButtons();
  draw();
}
const activeTrack = () => S.tracks.find((tr) => tr.id === S.active) || null;
function selectedClip() {
  for (const track of S.tracks) { const clip = track.clips.find((c) => c.id === S.clipSel); if (clip) return { track, clip }; }
  return null;
}
// do cuts apply to the whole project or only to the active track?
const scopeAll = () => S.tracks.length < 2 || $('optScope').value === 'all';

// ================= audio engine =================
const ctx = new AudioContext({ latencyHint: 'interactive' });
const master = ctx.createGain();
master.connect(ctx.destination);

// one channel strip per track: volume and balance, changed live without restarting playback
const mixer = {
  strips: new Map(),
  strip(id) {
    let s = this.strips.get(id);
    if (!s) {
      const input = new GainNode(ctx, { channelCount: 2, channelCountMode: 'explicit' });
      const split = ctx.createChannelSplitter(2), join = ctx.createChannelMerger(2);
      const l = ctx.createGain(), r = ctx.createGain();
      input.connect(split); split.connect(l, 0); split.connect(r, 1); l.connect(join, 0, 0); r.connect(join, 0, 1); join.connect(master);
      this.strips.set(id, s = { input, l, r, join, now: '' });
    }
    return s;
  },
  update() {
    const on = new Set(audibleTracks().map((tr) => tr.id));
    if (recorder.active) on.delete(recorder.trackId);    // the old take is being replaced
    for (const tr of S.tracks) {
      const s = this.strip(tr.id), g = on.has(tr.id) ? dbGain(tr.vol) : 0, [pl, pr] = balance(tr.pan);
      const key = `${g * pl}:${g * pr}`;
      if (key === s.now) continue;
      for (const [node, v] of [[s.l, g * pl], [s.r, g * pr]]) {
        node.gain.cancelScheduledValues(0);
        if (s.now && player.playing) node.gain.setTargetAtTime(v, ctx.currentTime, 0.008); else node.gain.value = v;
      }
      s.now = key;
    }
    for (const [id, s] of this.strips) if (!S.tracks.some((tr) => tr.id === id)) { s.join.disconnect(); this.strips.delete(id); }
  },
};

// Only the next few seconds are handed to the audio engine; pump() tops them up.
// This keeps starting and seeking instant with thousands of cuts and makes loops gapless.
const LOOKAHEAD = 10, MAX_AHEAD = 300, PUMP_MS = 200, FADE = 0.006;
const player = {
  playing: false,
  schedule: [],     // {s,e,t,evs,next}: timeline piece s..e starts at context time t; evs = clips in it
  live: new Set(),  // {src,g} sounds handed to the audio engine
  queue: [], qi: 0, // pieces to play and the next one to schedule
  loop: null,       // {a,b,segs} while looping a selection
  nextAt: 0, done: false, timer: 0, raf: 0,

  // recording = play straight on past the end, without skipping. Returns the context time of the start.
  start(from, recording = false) {
    if (!S.duration && !recording) return 0;
    this.stopSources();
    if (ctx.state === 'suspended') ctx.resume();
    let segs = $('optSkip').checked ? kept() : [[0, S.duration]];
    let lo = 0, hi = S.duration;
    this.loop = null;
    if (recording) {
      hi = from + 1e6; segs = [[from, hi]];
    } else if ($('optLoop').checked && S.sel && S.sel.b - S.sel.a > 0.01) {
      lo = S.sel.a; hi = S.sel.b;
      segs = intersect(segs, lo, hi);
      this.loop = { a: lo, b: hi, segs };
    }
    if (!segs.length) { this.finish(); toast(t('m.nothingToPlay'), true); return 0; }
    if (from < lo || from >= hi - 0.005) from = lo;
    const rest = intersect(segs, from, hi);
    this.queue = rest.length ? rest : segs; // cursor after last kept part → start from beginning of range
    this.qi = 0;
    this.done = false;
    const t0 = this.nextAt = ctx.currentTime + 0.04;
    this.playing = true;
    this.pump();
    if (!this.timer) this.timer = setInterval(() => this.pump(), PUMP_MS);
    if (!this.raf) this.raf = requestAnimationFrame(tick);
    $('btnPlay').textContent = '❚❚';
    previewPlayer.stop();
    return t0;
  },

  // clips of all tracks inside a piece, in order of time
  events(s, e) {
    const evs = [];
    for (const tr of S.tracks) {
      for (const p of playParts(tr.clips)) {
        const a = Math.max(s, p.start), b = Math.min(e, p.start + p.len);
        if (b - a > EPS) evs.push({ a, len: b - a, off: p.off + (a - p.start), media: p.media, track: tr.id });
      }
    }
    return evs.sort((x, y) => x.a - y.a);
  },

  pump() {
    if (!this.playing) return;
    const now = ctx.currentTime;
    // the looped selection was changed or cleared
    if (this.loop && !dragState && (!S.sel || S.sel.a !== this.loop.a || S.sel.b !== this.loop.b)) { this.restart(); return; }
    while (this.schedule.length > 1 && this.schedule[0].t + (this.schedule[0].e - this.schedule[0].s) < now - 0.2) this.schedule.shift();
    if (!this.done && this.nextAt < now) this.nextAt = now + 0.01;
    // timers may fire only once a minute while the window is minimized
    const ahead = document.hidden ? 90 : LOOKAHEAD, most = document.hidden ? MAX_AHEAD * 9 : MAX_AHEAD;
    while (!this.done && this.nextAt < now + ahead && this.schedule.length < most) {
      if (this.qi >= this.queue.length) {
        if (!this.loop) { this.done = true; break; }
        this.queue = this.loop.segs; this.qi = 0;
      }
      const [s, e] = this.queue[this.qi++];
      this.schedule.push({ s, e, t: this.nextAt, evs: this.events(s, e), next: 0 });
      this.nextAt += e - s;
    }
    for (const it of this.schedule) {
      if (it.t > now + ahead) break;
      while (it.next < it.evs.length && it.t + (it.evs[it.next].a - it.s) < now + ahead) this.play(it, it.evs[it.next++], now);
    }
    if (this.done && now >= this.nextAt) {
      S.playhead = this.schedule[this.schedule.length - 1].e;
      this.finish();
      draw();
    }
  },

  play(it, ev, now) {
    let at = it.t + (ev.a - it.s), { off, len } = ev;
    const late = now + 0.005 - at;            // came too late (busy window): join in at the right place
    if (late > 0) { at += late; off += late; len -= late; if (len <= EPS) return; }
    const src = ctx.createBufferSource();
    src.buffer = ev.media.buffer;
    const g = ctx.createGain();
    src.connect(g).connect(mixer.strip(ev.track).input);
    if (len > FADE * 3) {
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(1, at + FADE);
      g.gain.setValueAtTime(1, at + len - FADE);
      g.gain.linearRampToValueAtTime(0, at + len);
    }
    src.start(at, off, len);
    const item = { src, g };
    this.live.add(item);
    src.onended = () => { src.disconnect(); g.disconnect(); this.live.delete(item); };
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
    for (const { src, g } of this.live) { src.onended = null; try { src.stop(); } catch {} src.disconnect(); g.disconnect(); }
    this.live.clear();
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
    if (recorder.active) { recorder.stop(); return; }
    S.playhead = this.position();
    this.finish();
    draw();
  },

  restart() { if (this.playing && !recorder.active) this.start(this.position()); },
  toggle() { this.playing ? this.pause() : this.start(S.playhead); },
};

document.addEventListener('visibilitychange', () => player.pump());

function tick() {
  player.raf = 0;
  if (!player.playing) return;
  S.playhead = player.position();
  if (recorder.active) { S.duration = Math.max(S.duration, S.playhead); recorder.updateBar(); }
  if (($('optFollow').checked || recorder.active) && !dragState) {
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
let loadId = 0, loading = 0;

// decode a file and measure its waveform; null when another project was opened meanwhile
async function loadMedia(p, id) {
  const name = p.split(/[\\/]/).pop();
  for (const st of [...S.undo, ...S.redo, S]) for (const tr of st.tracks) for (const c of tr.clips) if (c.media.path === p) return c.media;
  delete $('fileInfo').dataset.i18n;
  $('fileInfo').innerHTML = t('m.loading', { name: `<b>${escapeHtml(name)}</b>` });
  const probeP = window.api.probe(p);
  let buffer;
  try {
    buffer = await ctx.decodeAudioData(wholeBuffer(await window.api.readFile(p)));
  } catch (e) {
    if (id !== loadId) return null;
    await ffmpegReady;
    if (!S.ffmpeg.found) throw new Error(t('m.noDecoder'));
    $('fileInfo').innerHTML = t('m.converting', { name: `<b>${escapeHtml(name)}</b>` });
    buffer = await ctx.decodeAudioData(wholeBuffer(await window.api.decode(p)));
  }
  if (id !== loadId) return null;
  const analysis = await analyze(buffer, () => id === loadId);
  const probe = await probeP;
  if (id !== loadId) return null;
  const info = [];
  if (probe) {
    info.push(probe.codec.toUpperCase(), `${(probe.sampleRate / 1000).toFixed(1)} kHz`, probe.layout);
    if (probe.bitrate) info.push(`${probe.bitrate} kbps`);
  } else {
    info.push(t('m.channels', { n: buffer.numberOfChannels }));
  }
  return { path: p, name, buffer, duration: buffer.duration, srcRate: (probe && probe.sampleRate) || buffer.sampleRate, info, recorded: false, ...analysis };
}

// open files as a new project; opening again while files are loading wins
async function openFiles(paths) {
  if (!paths.length || recorder.active || recorder.busy) return;
  const project = paths.find(isProject);
  if (project) return openProject(project);
  if (!(await mayDiscard())) return;
  const id = ++loadId;
  player.pause(); previewPlayer.clear();
  await loadAll(paths, id, (tracks) => {
    S.tracks = tracks; S.removed = []; S.undo = []; S.redo = []; S.sel = null; S.clipSel = 0; S.armed = 0; S.playhead = 0; S.projectPath = ''; S.dirty = false;
    S.active = tracks[0].id;
    syncTracks();
    setView(0, S.duration);
    onTracksChanged();
  }, []);
}
const loadPath = (p) => (p ? openFiles([p]) : undefined);

// add files to the project, each on its own track
async function addFiles(paths) {
  if (!paths.length || recorder.active || recorder.busy) return;
  if (!S.tracks.length || paths.some(isProject)) return openFiles(paths);
  await loadAll(paths, loadId, (tracks) => {
    const whole = S.view.end - S.view.start > S.duration * 0.98;
    commitTracks([...S.tracks, ...tracks], t('m.added', { n: tracks.length }));
    S.active = tracks[0].id;
    if (whole) setView(0, S.duration);
    renderHeads(); draw();
  });
}
async function loadAll(paths, id, done, existing) {
  loading++;
  $('dropZone').classList.add('hidden');
  const medias = [];
  try {
    for (const p of paths) {
      try {
        const m = await loadMedia(p, id);
        if (id !== loadId) return;
        medias.push(m);
      } catch (e) {
        if (id !== loadId) return;
        console.error(e);
        toast(t('m.loadError', { err: `${p.split(/[\\/]/).pop()}: ${e.message || e}` }), true, 6000);
      }
    }
    if (medias.length) {
      const old = S.tracks;
      if (existing) S.tracks = existing;       // colors start again in a new project
      const tracks = [];
      const keep = S.tracks;
      for (const m of medias) { const tr = makeTrack(m.name.replace(/\.[^.]+$/, ''), [makeClip(m)]); tracks.push(tr); S.tracks = [...S.tracks, tr]; }
      S.tracks = existing ? old : keep;
      done(tracks);
    }
  } finally {
    loading--;
    if (id === loadId) {
      refreshFileInfo();
      if (!S.tracks.length) $('fileInfo').textContent = t('m.loadFailed');
      $('dropZone').classList.toggle('hidden', S.tracks.length > 0);
    }
  }
}
function refreshFileInfo() {
  const el = $('fileInfo');
  $('dropZone').classList.toggle('hidden', S.tracks.length > 0);
  $('projName').textContent = S.projectPath ? fileName(S.projectPath) : '';
  $('projName').title = S.projectPath;
  $('btnSaveProj').disabled = !S.tracks.length;
  if (!S.tracks.length) { el.dataset.i18n = 'fileinfo.empty'; el.textContent = t('fileinfo.empty'); document.title = 'AudioCut'; return; }
  delete el.dataset.i18n;
  const medias = [...new Set(S.tracks.flatMap((tr) => tr.clips.map((c) => c.media)))];
  if (S.tracks.length === 1 && medias.length === 1) {
    const [m] = medias;
    el.innerHTML = `<b>${escapeHtml(m.name)}</b> &nbsp;·&nbsp; ${fmt(S.duration)} &nbsp;·&nbsp; ${escapeHtml(m.info.join(' · '))}`;
    document.title = `AudioCut – ${m.name}`;
  } else {
    el.innerHTML = `<b>${t('m.nTracks', { n: S.tracks.length })}</b> &nbsp;·&nbsp; ${fmt(S.duration)} &nbsp;·&nbsp; ${escapeHtml(medias.slice(0, 4).map((m) => m.name).join(', '))}${medias.length > 4 ? '…' : ''}`;
    document.title = `AudioCut – ${t('m.nTracks', { n: S.tracks.length })}`;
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
  renderHeads();
  if (fitCanvas(ovC)) ovCache = null;
  shown.wave = shown.ruler = shown.over = '';
  renderFrame();
}
window.addEventListener('resize', resize);
// the timeline also changes size when the buttons below it wrap to another line
new ResizeObserver(resize).observe(waveC);

// how far the view can go: with several tracks there is some room after the end to move clips to
const viewLimit = () => (recorder.active ? S.duration + S.view.end - S.view.start : S.duration * (S.tracks.length > 1 ? 1.25 : 1)) || 30;
const ovSpan = () => Math.max(S.duration, S.view.end) || 30;
function setView(a, b) {
  const max = viewLimit();
  const minW = Math.min(max, 0.005);
  const w = clamp(b - a, minW, max);
  a = clamp(a, 0, max - w);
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

// min / max of the mono mix of a source between two times, left in colMin and colMax
let colMin = 0, colMax = 0;
function columnMinMax(m, t0, t1) {
  const sr = m.buffer.sampleRate, n = m.buffer.length;
  let i0 = Math.max(0, Math.floor(t0 * sr)), i1 = Math.min(n, Math.ceil(t1 * sr));
  if (i1 <= i0) i1 = Math.min(n, i0 + 1);
  let mn = 1, mx = -1;
  if (i1 - i0 > PEAK_BLOCK * 2) {
    const [L0, L1, L2] = m.peaks;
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
    for (let i = i0; i < i1; i++) { const v = monoAt(m.chs, i); if (v < mn) mn = v; if (v > mx) mx = v; }
  }
  if (mn > mx) { mn = 0; mx = 0; }
  colMin = mn; colMax = mx;
}
function monoAt(c, i) {
  if (c.length === 2) return (c[0][i] + c[1][i]) * 0.5;
  if (c.length === 1) return c[0][i];
  let v = 0;
  for (const ch of c) v += ch[i];
  return v / c.length;
}

// ---- lanes: tracks share the height, or scroll when there are too many ----
const LANE_MIN = 66, STRIP = 16;
const headsEl = $('heads');
const laneH = () => Math.max(LANE_MIN, S.tracks.length ? Math.floor(waveC.clientHeight / S.tracks.length) : 0);
function laneBox(i) {
  const dpr = window.devicePixelRatio || 1, h = laneH();
  const y = Math.round((i * h - headsEl.scrollTop) * dpr);
  return { y, h: Math.round(h * dpr) };
}

// Every lane is painted once per view into a layer and then only copied.
// The second layer is the same picture in selection colors; the selected range is copied from it.
const layers = new Map();
function laneLayer(tr, H, selected) {
  const W = waveC.width, id = tr.id + (selected ? 's' : '');
  let l = layers.get(id);
  if (!l) layers.set(id, l = { key: '', c: document.createElement('canvas') });
  const clip = tr.clips.some((c) => c.id === S.clipSel) ? S.clipSel : 0;
  const key = [W, H, S.view.start, S.view.end, idOf(S.removed), idOf(tr.clips), PREFS.wave, tr.color, clip].join();
  if (l.key !== key) {
    if (l.c.width !== W || l.c.height !== H) { l.c.width = W; l.c.height = H; }
    paintLane(l.c.getContext('2d', OPAQUE), W, H, tr, selected);
    l.key = key;
  }
  return l.c;
}

function paintLane(g, W, H, tr, selected) {
  const dpr = window.devicePixelRatio || 1;
  g.fillStyle = '#101217'; g.fillRect(0, 0, W, H);
  const { start, end } = S.view;
  const spp = (end - start) / W;
  const strip = Math.round(STRIP * dpr), mid = strip + (H - strip) / 2;
  const removed = S.removed.filter(([a, b]) => b >= start && a <= end);
  const clips = tr.clips.filter((c) => clipEnd(c) >= start && c.start <= end);
  const wc = trackColors(tr);

  // grid
  const step = niceStep(spp);
  g.strokeStyle = 'rgba(255,255,255,0.04)'; g.lineWidth = 1;
  g.beginPath();
  for (let t = Math.ceil(start / step) * step; t < end; t += step) { const x = Math.round(tToX(t, W)) + 0.5; g.moveTo(x, 0); g.lineTo(x, H); }
  g.stroke();

  // clip bodies
  g.fillStyle = 'rgba(255,255,255,0.035)';
  for (const c of clips) { const x0 = Math.round(tToX(c.start, W)); g.fillRect(x0, 0, Math.max(1, Math.round(tToX(clipEnd(c), W)) - x0), H); }
  g.fillStyle = 'rgba(255,255,255,0.05)'; g.fillRect(0, Math.round(mid), W, 1);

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

  // waveforms
  for (const c of clips) paintClip(g, W, H, mid, strip, c, removed, selected, wc);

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

  // title bars: grab here to move a clip, at its ends to trim it
  g.font = `${10.5 * dpr}px "Segoe UI", sans-serif`; g.textBaseline = 'middle';
  for (const c of clips) {
    const x0 = Math.round(tToX(c.start, W)), x1 = Math.max(x0 + 1, Math.round(tToX(clipEnd(c), W)));
    const on = c.id === S.clipSel;
    g.globalAlpha = on ? 1 : 0.42; g.fillStyle = on ? wc.base : wc.dim;
    g.fillRect(x0, 0, x1 - x0, strip);
    g.globalAlpha = 1;
    const left = Math.max(x0, 0), room = Math.min(x1, W) - left - 10 * dpr;
    if (room > 24 * dpr) {
      g.save(); g.beginPath(); g.rect(left, 0, room + 6 * dpr, strip); g.clip();
      g.fillStyle = on ? '#0e1014' : '#dfe4ee'; g.fillText(c.media.name, left + 5 * dpr, strip / 2 + 0.5);
      g.restore();
    }
    g.fillStyle = on ? wc.base : 'rgba(255,255,255,0.22)';
    if (x0 >= 0) g.fillRect(x0, 0, 1, H);
    if (x1 <= W) g.fillRect(x1 - 1, 0, 1, H);
  }
  g.textBaseline = 'alphabetic';
  g.fillStyle = '#2d323d'; g.fillRect(0, H - 1, W, 1);
}

function paintClip(g, W, H, mid, strip, c, removed, selected, wc) {
  const dpr = window.devicePixelRatio || 1;
  const { start, end } = S.view, spp = (end - start) / W;
  const m = c.media, sr = m.buffer.sampleRate, shift = c.off - c.start;   // timeline + shift = time in the source
  const amp = ((H - strip) / 2) * 0.92 * (m.displayGain || 1);
  if (spp * sr < 2) {
    // very zoomed in: draw sample line
    const i0 = Math.max(0, Math.round(c.off * sr), Math.floor((start + shift) * sr) - 1);
    const i1 = Math.min(m.buffer.length - 1, Math.round((c.off + c.len) * sr) - 1, Math.ceil((end + shift) * sr) + 1);
    const line = (color) => {
      g.strokeStyle = color; g.beginPath();
      for (let i = i0; i <= i1; i++) { const x = tToX(i / sr - shift, W), y = mid - monoAt(m.chs, i) * amp; i === i0 ? g.moveTo(x, y) : g.lineTo(x, y); }
      g.stroke();
    };
    g.lineWidth = 1.5 * dpr;
    line(wc.base);
    // tint removed parts by overdrawing
    for (const [a, b] of removed) {
      g.save(); g.beginPath(); g.rect(tToX(a, W), 0, tToX(b, W) - tToX(a, W), H); g.clip();
      line('#ff5d6c'); g.restore();
    }
    if (spp * sr < 0.12) {
      g.fillStyle = wc.base;
      for (let i = i0; i <= i1; i++) g.fillRect(tToX(i / sr - shift, W) - 2, mid - monoAt(m.chs, i) * amp - 2, 4, 4);
    }
    return;
  }
  const cKept = selected ? wc.sel : wc.base, cRem = selected ? '#d8737c' : '#8a3a44';
  const cEnd = clipEnd(c);
  const xa = Math.max(0, Math.floor(tToX(c.start, W))), xb = Math.min(W, Math.ceil(tToX(cEnd, W)));
  let ri = 0, color = '';
  for (let x = xa; x < xb; x++) {
    const t0 = start + x * spp, tc = t0 + spp / 2;
    while (ri < removed.length && removed[ri][1] <= tc) ri++;
    const col = ri < removed.length && removed[ri][0] <= tc ? cRem : cKept;
    if (col !== color) g.fillStyle = color = col;
    columnMinMax(m, Math.max(t0, c.start) + shift, Math.min(t0 + spp, cEnd) + shift);
    let y0 = mid - colMax * amp, y1 = mid - colMin * amp;
    if (y1 - y0 < 1) { y0 = mid - 0.5; y1 = mid + 0.5; }
    g.fillRect(x, y0, 1, y1 - y0);
  }
}

// the take being recorded
function drawRecording(g, W) {
  const i = S.tracks.findIndex((tr) => tr.id === recorder.trackId);
  if (i < 0) return;
  const dpr = window.devicePixelRatio || 1, { y, h } = laneBox(i), strip = Math.round(STRIP * dpr);
  const from = recorder.from, x0 = Math.max(0, Math.round(tToX(from, W))), x1 = Math.min(W, Math.round(tToX(S.playhead, W)));
  if (x1 <= x0) return;
  g.fillStyle = '#1c1417'; g.fillRect(x0, y, x1 - x0, h - 1);
  g.fillStyle = '#ff5d6c'; g.globalAlpha = 0.6; g.fillRect(x0, y, x1 - x0, strip); g.globalAlpha = 1;
  const mid = y + strip + (h - strip) / 2, amp = ((h - strip) / 2) * 0.92;
  const spp = (S.view.end - S.view.start) / W, shift = recorder.skip() - from;
  const wide = spp * ctx.sampleRate > 8192, pk = wide ? recorder.coarse : recorder.peaks, block = (wide ? 4096 : PEAK_BLOCK) / ctx.sampleRate, n = pk.length / 2;
  g.fillStyle = '#ff8a95';
  for (let x = x0; x < x1; x++) {
    const t0 = S.view.start + x * spp + shift, b1 = Math.min(n, Math.max(Math.floor(t0 / block) + 1, Math.ceil((t0 + spp) / block)));
    let mn = 1, mx = -1;
    for (let b = Math.max(0, Math.floor(t0 / block)); b < b1; b++) { if (pk[b * 2] < mn) mn = pk[b * 2]; if (pk[b * 2 + 1] > mx) mx = pk[b * 2 + 1]; }
    if (mn > mx) continue;
    g.fillRect(x, mid - mx * amp, 1, Math.max(1, (mx - mn) * amp));
  }
}

function drawWave() {
  const W = waveC.width, H = waveC.height, dpr = window.devicePixelRatio || 1;
  const g = wctx;
  const { start, end } = S.view;
  const hov = hoverX != null && !dragState ? hoverX : '';
  const all = scopeAll();
  const key = [W, H, start, end, idOf(S.removed), idOf(S.tracks), headsEl.scrollTop, S.active, S.clipSel, all, PREFS.wave, S.sel ? S.sel.a + ':' + S.sel.b : '',
    Math.round(tToX(S.playhead, W)), hov, recorder.active ? recorder.frames : ''].join();
  if (key === shown.wave) return;
  shown.wave = key;
  g.fillStyle = '#101217'; g.fillRect(0, 0, W, H);
  if (!S.tracks.length) return;

  let selTop = H, selBottom = 0;
  const x0 = S.sel ? clamp(Math.round(tToX(S.sel.a, W)), 0, W) : 0, x1 = S.sel ? clamp(Math.round(tToX(S.sel.b, W)), 0, W) : 0;
  S.tracks.forEach((tr, i) => {
    const { y, h } = laneBox(i);
    if (y >= H || y + h <= 0) return;
    g.drawImage(laneLayer(tr, h, false), 0, y);
    if (S.sel && (all || tr.id === S.active)) {
      if (x1 > x0) g.drawImage(laneLayer(tr, h, true), x0, 0, x1 - x0, h, x0, y, x1 - x0, h);
      selTop = Math.min(selTop, y); selBottom = Math.max(selBottom, y + h);
    }
    if (S.tracks.length > 1 && tr.id === S.active) { g.strokeStyle = 'rgba(79,157,255,0.55)'; g.lineWidth = dpr; g.strokeRect(-2, y + 0.5, W + 4, h - 1.5); }
  });
  if (layers.size > S.tracks.length * 2) for (const id of layers.keys()) if (!S.tracks.some((tr) => tr.id === parseInt(id, 10))) layers.delete(id);
  if (recorder.active) drawRecording(g, W);

  // selection edges
  if (S.sel && selBottom > selTop) {
    selTop = Math.max(0, selTop); selBottom = Math.min(H, selBottom);
    g.strokeStyle = '#f5c542'; g.lineWidth = 1.5 * dpr;
    for (const t of [S.sel.a, S.sel.b]) {
      const x = Math.round(tToX(t, W)) + 0.5;
      g.beginPath(); g.moveTo(x, selTop); g.lineTo(x, selBottom); g.stroke();
      g.fillStyle = '#f5c542';
      g.beginPath(); g.moveTo(x - 6 * dpr, selTop); g.lineTo(x + 6 * dpr, selTop); g.lineTo(x, selTop + 8 * dpr); g.fill();
    }
  }

  // playhead
  if (S.playhead >= start && S.playhead <= end) {
    const x = Math.round(tToX(S.playhead, W)) + 0.5;
    g.strokeStyle = recorder.active ? '#ff5d6c' : '#ffffff'; g.lineWidth = 1.5 * dpr;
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
  const key = [W, H, S.view.start, S.view.end, idOf(S.removed), S.tracks.length, S.sel ? S.sel.a + ':' + S.sel.b : ''].join();
  if (key === shown.ruler) return;
  shown.ruler = key;
  g.fillStyle = '#171a20'; g.fillRect(0, 0, W, H);
  if (!S.tracks.length) return;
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
  const T = ovSpan();
  const px = Math.round((S.playhead / T) * W);
  const base = [W, H, idOf(S.removed), idOf(S.tracks), PREFS.wave, T].join();
  const key = [base, S.view.start, S.view.end, S.sel ? S.sel.a + ':' + S.sel.b : '', px].join();
  if (key === shown.over) return;
  shown.over = key;
  if (!S.tracks.length) { g.fillStyle = '#101217'; g.fillRect(0, 0, W, H); return; }
  if (!ovCache || ovCache.key !== base) {
    if (ovCache && (dragState || recorder.active) && ovCache.width === W) { /* repainted when the drag or recording ends */ } else {
      const off = document.createElement('canvas'); off.width = W; off.height = H;
      const o = off.getContext('2d');
      o.fillStyle = '#101217'; o.fillRect(0, 0, W, H);
      const spp = T / W, mid = H / 2;
      const top = new Float32Array(W), low = new Float32Array(W);
      for (const tr of S.tracks) {
        for (const c of tr.clips) {
          const shift = c.off - c.start, dg = (c.media.displayGain || 1) * 0.9;
          for (let x = Math.floor(c.start / spp), e = Math.min(W, Math.ceil(clipEnd(c) / spp)); x < e; x++) {
            columnMinMax(c.media, Math.max(x * spp, c.start) + shift, Math.min((x + 1) * spp, clipEnd(c)) + shift);
            top[x] = Math.max(top[x], colMax * dg); low[x] = Math.min(low[x], colMin * dg);
          }
        }
      }
      let ri = 0;
      const dim = waveColors().dim;
      for (let x = 0; x < W; x++) {
        const tc = (x + 0.5) * spp;
        while (ri < S.removed.length && S.removed[ri][1] <= tc) ri++;
        o.fillStyle = ri < S.removed.length && S.removed[ri][0] <= tc ? '#6b2f37' : dim;
        const y0 = mid - top[x] * mid;
        o.fillRect(x, y0, 1, Math.max(1, mid - low[x] * mid - y0));
      }
      ovCache = off; ovCache.key = base;
    }
  }
  g.drawImage(ovCache, 0, 0);
  const x0 = (S.view.start / T) * W, x1 = (S.view.end / T) * W;
  g.fillStyle = 'rgba(0,0,0,0.45)';
  g.fillRect(0, 0, x0, H); g.fillRect(x1, 0, W - x1, H);
  g.strokeStyle = '#4f9dff'; g.lineWidth = 2;
  g.strokeRect(x0 + 1, 1, Math.max(2, x1 - x0 - 2), H - 2);
  if (S.sel) {
    g.fillStyle = 'rgba(245,197,66,0.3)';
    g.fillRect((S.sel.a / T) * W, 0, ((S.sel.b - S.sel.a) / T) * W, H);
  }
  g.fillStyle = '#fff'; g.fillRect(px - 1, 0, 2, H);
}

const timeNow = $('timeDisplay').firstChild, timeAll = $('timeDisplay').querySelector('span').firstChild;
function setText(node, s) { if (node.data !== s) node.data = s; }
function updateTimeDisplay() {
  setText(timeNow, fmt(S.playhead) + ' ');
  setText(timeAll, '/ ' + fmt(S.duration));
}

// ================= track heads =================
let headsKey = '';
function renderHeads() {
  const key = S.tracks.map((tr) => tr.id).join();
  if (key !== headsKey) {
    headsKey = key;
    headsEl.replaceChildren(...S.tracks.map((tr) => {
      const el = document.createElement('div');
      el.className = 'head'; el.dataset.id = tr.id;
      el.innerHTML = `<div class="hrow"><i class="dot"></i><input class="hname" type="text" spellcheck="false" maxlength="60">
        <button class="hb arm" data-act="arm" data-i18n-title="trk.arm">●</button><button class="hb" data-act="mute" data-i18n-title="trk.mute">M</button><button class="hb solo" data-act="solo" data-i18n-title="trk.solo">S</button><button class="hb del" data-act="del" data-i18n-title="trk.del">✕</button></div>
        <div class="hrow hs"><input type="range" class="hvol" min="-40" max="12" step="0.5"><output class="hv"></output><input type="range" class="hpan" min="-1" max="1" step="0.05"></div>`;
      return el;
    }));
    applyI18n(headsEl);
  }
  const h = laneH();
  S.tracks.forEach((tr, i) => {
    const el = headsEl.children[i], q = (s) => el.querySelector(s);
    el.style.height = h + 'px';
    el.classList.toggle('active', tr.id === S.active && S.tracks.length > 1);
    q('.dot').style.background = trackColors(tr).base;
    if (document.activeElement !== q('.hname')) q('.hname').value = tr.name;
    q('.hname').title = tr.name;
    q('.arm').classList.toggle('on', tr.id === S.armed);
    q('[data-act=mute]').classList.toggle('on', tr.mute);
    q('.solo').classList.toggle('on', tr.solo);
    q('.hvol').value = tr.vol; q('.hpan').value = tr.pan;
    q('.hv').textContent = (tr.vol > 0 ? '+' : '') + tr.vol + ' dB';
    q('.hvol').title = `${t('fx.volume')}: ${q('.hv').textContent}`;
    q('.hpan').title = `${t('trk.pan')}: ${tr.pan ? Math.round(Math.abs(tr.pan) * 100) + '% ' + t(tr.pan < 0 ? 'trk.left' : 'trk.right') : t('trk.center')}`;
  });
  $('scopeBox').classList.toggle('hidden', S.tracks.length < 2);
}
const patchTrack = (id, change) => S.tracks.map((tr) => (tr.id === id ? { ...tr, ...change } : tr));
function setActive(id) {
  if (S.active === id) return;
  S.active = id;
  renderHeads(); updateButtons(); draw();
}
function addTrack() {
  if (recorder.active) return;
  const tr = makeTrack(t('trk.name', { n: S.tracks.length + 1 }));
  commitTracks([...S.tracks, tr]);
  if (!S.duration) setView(0, 30);
  setActive(tr.id);
  headsEl.scrollTop = headsEl.scrollHeight;
}
function removeTrack(id) {
  const tr = S.tracks.find((x) => x.id === id);
  if (tr) commitTracks(S.tracks.filter((x) => x !== tr), t('m.trackRemoved', { name: tr.name }));
}
const headId = (e) => +(e.target.closest('.head')?.dataset.id || 0);
headsEl.addEventListener('mousedown', (e) => { const id = headId(e); if (id && !recorder.active) setActive(id); });
headsEl.addEventListener('click', (e) => {
  const id = headId(e), act = e.target.dataset.act, tr = S.tracks.find((x) => x.id === id);
  if (!tr || !act) return;
  if (act === 'arm') { S.armed = S.armed === id ? 0 : id; renderHeads(); }
  else if (act === 'del') removeTrack(id);
  else toggleTrack(tr, act);
});
// mute and solo work at once, also while playing
function toggleTrack(tr, what) {
  pushUndo(snapshot());
  S.tracks = patchTrack(tr.id, { [what]: !tr[what] });
  mixer.update(); invalidatePreview(); renderHeads(); updateButtons(); draw();
}
// volume and balance: heard while dragging, one history entry per drag
let headBase = null;
headsEl.addEventListener('input', (e) => {
  const id = headId(e), prop = e.target.classList.contains('hvol') ? 'vol' : e.target.classList.contains('hpan') ? 'pan' : null;
  if (!id || !prop) return;
  headBase ??= S.tracks;
  let v = +e.target.value;
  if (prop === 'pan' && Math.abs(v) < 0.08) v = 0;
  S.tracks = patchTrack(id, { [prop]: v });
  mixer.update(); renderHeads();
});
function headDone() {
  if (!headBase) return;
  pushUndo({ ...snapshot(), tracks: headBase });
  headBase = null;
  invalidatePreview(); updateButtons();
}
headsEl.addEventListener('change', (e) => {
  if (e.target.classList.contains('hname')) {
    const id = headId(e), tr = S.tracks.find((x) => x.id === id), name = e.target.value.trim();
    if (tr && name && name !== tr.name) commitTracks(patchTrack(id, { name })); else renderHeads();
  } else headDone();
});
headsEl.addEventListener('keydown', (e) => {
  if (!e.target.classList.contains('hname')) return;
  if (e.key === 'Enter' || e.key === 'Escape') { if (e.key === 'Escape') e.target.value = e.target.title; e.target.blur(); }
  e.stopPropagation();
});
headsEl.addEventListener('dblclick', (e) => {
  const id = headId(e), prop = e.target.classList.contains('hvol') ? 'vol' : e.target.classList.contains('hpan') ? 'pan' : null;
  if (id && prop) commitTracks(patchTrack(id, { [prop]: 0 }));
});
headsEl.addEventListener('scroll', draw);
$('btnAddTrack').onclick = addTrack;

// ================= mouse on waveform =================
let dragState = null;
let hoverX = null;

function snapPoints(skipClip) {
  const pts = [0, S.duration, S.playhead];
  for (const [a, b] of S.removed) pts.push(a, b);
  for (const tr of S.tracks) for (const c of tr.clips) if (c.id !== skipClip) pts.push(c.start, clipEnd(c));
  return pts;
}
const snapTol = (W) => (8 * (window.devicePixelRatio || 1)) * (S.view.end - S.view.start) / W;
function snapTime(t, W, pts = snapPoints()) {
  if (!$('optSnap').checked) return t;
  let best = t, bd = snapTol(W);
  for (const p of pts) { const d = Math.abs(p - t); if (d < bd) { bd = d; best = p; } }
  return best;
}

// what is under the mouse
function hitTest(e) {
  const r = waveC.getBoundingClientRect(), dpr = window.devicePixelRatio || 1, W = waveC.width;
  const x = (e.clientX - r.left) * dpr, y = e.clientY - r.top + headsEl.scrollTop, h = laneH();
  const i = Math.floor(y / h), track = S.tracks[i] || null;
  const hit = { x, t: xToT(x, W), i, track, clip: null, edge: null };
  if (track && y - i * h < STRIP) {
    for (const c of track.clips) {
      const x0 = tToX(c.start, W), x1 = tToX(clipEnd(c), W);
      if (x < x0 - 1 || x > x1 + 1) continue;
      hit.clip = c;
      if (x1 - x0 > 22 * dpr) hit.edge = x - x0 < 7 * dpr ? 'l' : x1 - x < 7 * dpr ? 'r' : null;
      if (c.id === S.clipSel) break;
    }
  }
  return hit;
}
const nearSelEdge = (x, W) => {
  if (!S.sel) return null;
  const tol = 6 * (window.devicePixelRatio || 1);
  return Math.abs(x - tToX(S.sel.a, W)) < tol ? 'a' : Math.abs(x - tToX(S.sel.b, W)) < tol ? 'b' : null;
};

waveC.addEventListener('mousedown', (e) => {
  if (!S.tracks.length || e.button !== 0 || recorder.active) return;
  if (document.activeElement) document.activeElement.blur();
  const W = waveC.width;
  const hit = hitTest(e), { x, t } = hit;
  // grab a clip by its title bar?
  if (hit.clip) {
    setActive(hit.track.id);
    S.clipSel = hit.clip.id;
    dragState = { mode: hit.edge ? 'trim' : 'move', edge: hit.edge, clip: hit.clip, trackId: hit.track.id, base: S.tracks, x0: x, y0: e.clientY, t0: t, copyId: newId(), pts: snapPoints(hit.clip.id), moved: false };
    updateButtons(); draw();
    return;
  }
  if (!S.duration) { if (hit.track) setActive(hit.track.id); return; }
  // grab a selection edge?
  const inScope = scopeAll() || (hit.track && hit.track.id === S.active);
  const near = inScope && nearSelEdge(x, W);
  if (near) { dragState = { mode: 'edge', fixed: near === 'a' ? S.sel.b : S.sel.a, moved: true }; return; }
  if (hit.track) setActive(hit.track.id);
  S.clipSel = 0;
  if (e.shiftKey) {
    const tt = clamp(t, 0, S.duration);
    const anchor = S.sel ? (Math.abs(tt - S.sel.a) < Math.abs(tt - S.sel.b) ? S.sel.b : S.sel.a) : S.playhead;
    S.sel = { a: Math.min(anchor, tt), b: Math.max(anchor, tt) };
    dragState = { mode: 'edge', fixed: anchor, moved: true };
    updateSelInputs(); draw();
    return;
  }
  dragState = { mode: 'new', x0: x, t0: clamp(snapTime(t, W), 0, S.duration), moved: false };
  draw();
});

window.addEventListener('mousemove', (e) => {
  const r = waveC.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const W = waveC.width;
  const inside = e.target === waveC;
  const oldHover = hoverX;
  hoverX = inside && S.tracks.length && !recorder.active ? e.clientX - r.left : null;
  if (inside && !dragState && S.tracks.length) {
    const hit = hitTest(e);
    const cur = recorder.active ? 'default' : hit.edge ? 'col-resize' : hit.clip ? 'grab' : nearSelEdge(hit.x, W) && (scopeAll() || hit.track?.id === S.active) ? 'ew-resize' : 'text';
    if (waveC.style.cursor !== cur) waveC.style.cursor = cur;
  }
  if (!dragState) { if (hoverX !== oldHover) draw(); return; }
  const x = clamp((e.clientX - r.left) * dpr, 0, W);
  const ds = dragState, onClip = ds.mode === 'move' || ds.mode === 'trim';
  if (onClip && !ds.moved && Math.abs(x - ds.x0) < 3 * dpr && Math.abs(e.clientY - ds.y0) < 6) return;
  // auto-scroll when dragging outside
  if (e.clientX < r.left || e.clientX > r.right) {
    const w = S.view.end - S.view.start;
    const dir = e.clientX < r.left ? -1 : 1;
    setView(S.view.start + dir * w * 0.02, S.view.end + dir * w * 0.02);
  }
  if (onClip) {
    ds.moved = true;
    waveC.style.cursor = ds.mode === 'move' ? 'grabbing' : 'col-resize';
    dragClip(ds, xToT(x, W), e, W);
    return;
  }
  const t = clamp(snapTime(xToT(x, W), W), 0, S.duration);
  if (ds.mode === 'new') {
    if (!ds.moved && Math.abs(x - ds.x0) < 3 * dpr) return;
    ds.moved = true;
    S.sel = { a: Math.min(ds.t0, t), b: Math.max(ds.t0, t) };
  } else {
    S.sel = { a: Math.min(ds.fixed, t), b: Math.max(ds.fixed, t) };
  }
  updateSelInputs(); draw();
});

// move or trim a clip: always worked out from the state before the drag, so going back undoes it
function dragClip(ds, t, e, W) {
  const c = ds.clip;
  const snap = (v) => (e.altKey ? v : snapTime(v, W, ds.pts));
  let target = ds.trackId, clip;
  if (ds.mode === 'trim') {
    const end = clipEnd(c), min = 0.01;
    if (ds.edge === 'l') {
      const s = onGrid(clamp(snap(c.start + t - ds.t0), Math.max(0, c.start - c.off), end - min));
      clip = { ...c, start: s, off: c.off + (s - c.start), len: end - s };
    } else {
      const f = onGrid(clamp(snap(end + t - ds.t0), c.start + min, c.start + c.media.duration - c.off));
      clip = { ...c, len: f - c.start };
    }
  } else {
    let s = Math.max(0, c.start + t - ds.t0);
    const a = snap(s), b = snap(s + c.len);      // the nearer end snaps
    if (a !== s && (b === s + c.len || Math.abs(a - s) <= Math.abs(b - s - c.len))) s = a; else if (b !== s + c.len) s = Math.max(0, b - c.len);
    const y = e.clientY - waveC.getBoundingClientRect().top + headsEl.scrollTop;
    target = S.tracks[clamp(Math.floor(y / laneH()), 0, S.tracks.length - 1)].id;
    clip = { ...c, start: onGrid(s) };
    if (e.ctrlKey) clip.id = ds.copyId;
  }
  S.clipSel = clip.id;
  S.tracks = ds.base.map((tr) => {
    let clips = tr.clips;
    if (tr.id === ds.trackId && clip.id === c.id) clips = clips.filter((k) => k.id !== c.id);
    if (tr.id === target) clips = insertClips(clips, [clip]);
    return clips === tr.clips ? tr : { ...tr, clips };
  });
  S.duration = tracksDuration(S.tracks);
  if (S.active !== target) { S.active = target; renderHeads(); }
  draw();
}

window.addEventListener('mouseup', () => {
  if (!dragState) return;
  const ds = dragState;
  dragState = null;
  if (ds.mode === 'move' || ds.mode === 'trim') {
    waveC.style.cursor = '';
    if (ds.moved) commitTracks(S.tracks, null, ds.base);
    updateButtons(); draw();
    return;
  }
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
  if (!S.duration || recorder.active) return;
  const { t, track, clip } = hitTest(e);
  if (clip) { S.sel = { a: clip.start, b: clipEnd(clip) }; updateSelInputs(); draw(); return; }
  // find region (kept or removed) containing t, inside the clip under the mouse
  const all = [...S.removed, ...kept()].sort((a, b) => a[0] - b[0]);
  const reg = all.find(([a, b]) => t >= a && t <= b);
  if (!reg) return;
  let [a, b] = reg;
  if (track) {
    const c = track.clips.find((k) => t >= k.start && t <= clipEnd(k));
    if (c && !scopeAll()) { a = Math.max(a, c.start); b = Math.min(b, clipEnd(c)); }
  }
  S.sel = { a, b: Math.min(b, S.duration) }; updateSelInputs(); draw();
});

waveC.addEventListener('mouseleave', () => { hoverX = null; draw(); });

function onWheel(e, el) {
  if (!S.tracks.length) return;
  e.preventDefault();
  if (e.ctrlKey) { headsEl.scrollTop += e.deltaY; return; }   // up and down the tracks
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
rulerC.addEventListener('mousedown', (e) => { if (!S.duration || recorder.active) return; rulerDrag = true; rulerSeek(e); });
window.addEventListener('mousemove', (e) => { if (rulerDrag) rulerSeek(e); });
window.addEventListener('mouseup', () => { rulerDrag = false; });
function rulerSeek(e) {
  const r = rulerC.getBoundingClientRect();
  seek(clamp(xToT((e.clientX - r.left) * (window.devicePixelRatio || 1), rulerC.width), 0, S.duration));
}

// overview: drag view
let ovDrag = null;
ovC.addEventListener('mousedown', (e) => {
  if (!S.duration) return;
  const r = ovC.getBoundingClientRect();
  const t = ((e.clientX - r.left) / r.width) * ovSpan();
  const w = S.view.end - S.view.start;
  if (t < S.view.start || t > S.view.end) setView(t - w / 2, t + w / 2);
  ovDrag = { x: e.clientX, start: S.view.start, span: ovSpan() };
  draw();
});
window.addEventListener('mousemove', (e) => {
  if (!ovDrag) return;
  const r = ovC.getBoundingClientRect();
  const dt = ((e.clientX - ovDrag.x) / r.width) * ovDrag.span;
  const w = S.view.end - S.view.start;
  setView(ovDrag.start + dt, ovDrag.start + dt + w);
  draw();
});
window.addEventListener('mouseup', () => { ovDrag = null; });
ovC.addEventListener('wheel', (e) => {
  if (!S.duration) return;
  e.preventDefault();
  zoomAt((S.view.start + S.view.end) / 2, e.deltaY > 0 ? 1.25 : 0.8);
}, { passive: false });

function seek(t) {
  if (recorder.active) return;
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
  const c = !S.sel && selectedClip();
  if (c) { editClips(c.track.id, (clips) => clips.filter((k) => k !== c.clip), t('m.clipRemoved')); return; }
  if (!needSel()) return;
  const { a, b } = S.sel, msg = t('m.removed', { len: fmt(b - a) });
  if (scopeAll()) {
    commit([...S.removed, [a, b]], msg);
    S.playhead = b <= S.duration ? b : S.playhead;
  } else if (!editClips(S.active, (clips) => eraseRange(clips, a, b), msg)) { toast(t('m.emptyHere'), true); return; }
  S.sel = null; updateSelInputs(); updateButtons(); draw();
}
function opKeep() {
  if (!needSel()) return;
  const { a, b } = S.sel;
  if (scopeAll()) {
    const inside = intersect(S.removed, a, b);
    commit([[0, a], [b, S.duration], ...inside], t('m.keptOnly'));
  } else editClips(S.active, (clips) => eraseRange(eraseRange(clips, 0, a), b, S.duration + 1), t('m.keptOnly'));
  S.playhead = Math.min(a, S.duration); draw();
}
function opRestore() {
  if (!needSel()) return;
  const { a, b } = S.sel;
  if (scopeAll()) commit(subtract(S.removed, a, b), t('m.restored'));
  else if (!editClips(S.active, (clips) => restoreRange(clips, a, b), t('m.restored'))) toast(t('m.nothingToRestore'), true);
}
function opInvert() { if (S.duration) commit(kept(), t('m.inverted')); }
function opClear() { if (S.duration && S.removed.length) commit([], t('m.cleared')); }

// split clips at the cursor, or at both ends of the selection
function opSplit() {
  const at = S.sel ? [S.sel.a, S.sel.b] : [S.playhead], all = scopeAll();
  const tracks = S.tracks.map((tr) => {
    if (!all && tr.id !== S.active) return tr;
    const clips = at.reduce(splitClips, tr.clips);
    return clips === tr.clips ? tr : { ...tr, clips };
  });
  if (tracks.every((tr, i) => tr === S.tracks[i])) { toast(t('m.noSplit'), true); return; }
  commitTracks(tracks, t('m.split'));
}

// ---- clipboard: a selected clip, or the selected range of the active track ----
let clipboard = null;
function copyClips() {
  const c = !S.sel && selectedClip();
  if (c) clipboard = { len: c.clip.len, clips: [{ ...c.clip, start: 0 }] };
  else {
    if (!needSel()) return false;
    const a = onGrid(S.sel.a), b = onGrid(S.sel.b), tr = activeTrack();
    const inside = eraseRange(eraseRange(tr.clips, 0, a), b, S.duration + 1);
    if (!inside.length) { toast(t('m.emptyHere'), true); return false; }
    clipboard = { len: b - a, clips: inside.map((k) => ({ ...k, start: k.start - a })) };
  }
  return true;
}
function opCopy() { if (copyClips()) { toast(t('m.copied'), false, 1200); updateButtons(); } }
function opCutOut() {
  const c = !S.sel && selectedClip(), sel = S.sel;
  if (!copyClips()) return;
  editClips(c ? c.track.id : S.active, (clips) => (c ? clips.filter((k) => k !== c.clip) : eraseRange(clips, sel.a, sel.b)), t('m.cutOut'));
}
function pasteAt(at) {
  const tr = activeTrack();
  if (!clipboard || !tr) return;
  at = onGrid(at);
  const add = clipboard.clips.map((c) => ({ ...c, id: newId(), start: onGrid(at + c.start) }));
  S.sel = null;
  S.clipSel = add.length === 1 ? add[0].id : 0;
  editClips(tr.id, (clips) => insertClips(clips, add), t('m.pasted'));
  S.playhead = Math.min(S.duration, at + clipboard.len);
  if (!isInView(S.playhead)) { const w = S.view.end - S.view.start; setView(S.playhead - w / 2, S.playhead + w / 2); }
  draw();
}
const opPaste = () => pasteAt(S.playhead);
function opDuplicate() {
  const c = !S.sel && selectedClip(), old = clipboard, end = c ? clipEnd(c.clip) : S.sel ? S.sel.b : 0;
  if (c) S.active = c.track.id;
  if (copyClips()) { pasteAt(end); clipboard = old; renderHeads(); updateButtons(); }
}

// ================= silence detection =================
// loudness (mean square) of the project per 10 ms: all audible tracks, or only one
let loudCache = { key: '' };
function loudness(only) {
  const key = [idOf(S.tracks), only ? only.id : 0].join();
  if (loudCache.key === key) return loudCache;
  const list = only ? [only] : audibleTracks();
  const win = Math.max(1, Math.round(ctx.sampleRate * 0.01)), sec = win / ctx.sampleRate;
  const energy = new Float32Array(Math.ceil(S.duration / sec - 1e-6));
  for (const tr of list) {
    const g = list.length > 1 ? dbGain(tr.vol) ** 2 : 1;
    for (const p of playParts(tr.clips)) {
      const shift = Math.round((p.off - p.start) / sec), src = p.media.energy;
      const w1 = Math.min(energy.length, Math.ceil((p.start + p.len) / sec - 1e-6), src.length - shift);
      for (let w = Math.max(0, Math.floor(p.start / sec + 1e-6), -shift); w < w1; w++) energy[w] += src[w + shift] * g;
    }
  }
  return (loudCache = { key, energy, sec });
}
function detectSilence(thrDb, minLen, pad) {
  const only = scopeAll() ? null : activeTrack();
  const { energy, sec } = loudness(only);
  const thr = Math.pow(10, thrDb / 10);                // energy is a mean square
  const lo = S.sel ? S.sel.a : 0, hi = S.sel ? S.sel.b : S.duration;
  const w0 = Math.ceil(lo / sec - 1e-6), w1 = hi >= S.duration ? energy.length : Math.floor(hi / sec + 1e-6);
  const out = [];
  let run = -1;
  for (let w = w0; w <= w1; w++) {
    if (w < w1 && energy[w] < thr) { if (run < 0) run = w; }
    else if (run >= 0) { out.push([run === w0 ? lo : run * sec, w === w1 ? hi : w * sec]); run = -1; }
  }
  const found = out
    .filter(([a, b]) => b - a >= minLen)
    .map(([a, b]) => [a <= lo + 0.001 ? a : a + pad, b >= hi - 0.001 ? b : b - pad])
    .filter(([a, b]) => b - a > 0.01);
  // on one track the empty space between clips does not count
  return only ? playParts(only.clips).flatMap((p) => intersect(found, p.start, p.start + p.len)).filter(([a, b]) => b - a > 0.01) : found;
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
  if (!S.duration) return;
  $('silScope').textContent = S.sel ? t('sil.inSel', { a: fmt(S.sel.a), b: fmt(S.sel.b) }) : t(scopeAll() ? 'sil.whole' : 'sil.track', { name: activeTrack()?.name });
  $('silenceModal').classList.remove('hidden');
  updateSilencePreview();
}
['silThresh', 'silMin', 'silPad'].forEach((id) => $(id).addEventListener('input', updateSilencePreview));
$('silCancel').onclick = () => $('silenceModal').classList.add('hidden');
$('silApply').onclick = () => {
  const found = updateSilencePreview();
  $('silenceModal').classList.add('hidden');
  if (!found.length) { toast(t('m.noSilence')); return; }
  const msg = t('m.silenceRemoved', { n: found.length, len: fmt(sumLen(found)) });
  if (scopeAll()) commit([...S.removed, ...found], msg);
  else editClips(S.active, (clips) => found.reduce((l, [a, b]) => eraseRange(l, a, b), clips), msg);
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
  o.optScope = $('optScope').value;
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
  pushUndo(snapshot(S.fxSnap || cur));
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
$('optScope').addEventListener('change', (e) => { saveSettings(); updateButtons(); draw(); e.target.blur(); });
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
  const m = untouchedMedia();
  return {
    input: m ? m.path : null, segments: segs, fx: getFx(), srcRate: m ? m.srcRate : ctx.sampleRate,
    opts: { bitrate: +$('exBitrate').value, sampleRate: $('exRate').value ? +$('exRate').value : null, mono: $('fxMono').checked },
  };
}
// Mix the tracks to a temporary file when the job needs it. Returns { job, peak }, or null when cancelled.
let mixStop = false;
async function mixForJob(job) {
  if (job.input) return { job, peak: 0 };
  mixStop = false;
  showProgress(t('prog.mix') + '…');
  const from = Math.floor(job.segments[0][0]), to = job.segments[job.segments.length - 1][1];
  let id = 0;
  try {
    const res = await mixdown(from, Math.min(S.duration, to + 0.05), job.fx.smoothMs, {
      begin: async (channels) => { id = await window.api.mixBegin({ rate: ctx.sampleRate, channels }); },
      write: (f) => window.api.mixWrite(id, new Uint8Array(f.buffer)),
      progress: (p) => showPercent(p),
      stopped: () => mixStop,
    });
    if (!res) { window.api.mixDrop(id); return null; }
    await window.api.mixEnd(id);
    // title and artist survive when everything comes from one file
    const medias = [...new Set(audibleTracks().flatMap((tr) => tr.clips.map((c) => c.media)))];
    const metadataFrom = medias.length === 1 && !medias[0].recorded ? medias[0].path : null;
    return { peak: res.peak, job: { ...job, mix: id, metadataFrom, segments: job.segments.map(([a, b]) => [a - from, b - from]) } };
  } catch (e) { if (id) window.api.mixDrop(id); throw e; }
}
const sourcePaths = () => [...new Set(S.tracks.flatMap((tr) => tr.clips.map((c) => c.media.path)))];
function showPercent(p) {
  $('progFill').style.width = (p * 100).toFixed(1) + '%';
  $('progPct').textContent = Math.round(p * 100) + '%';
}
function showProgress(label) {
  $('progLabel').textContent = label; showPercent(0);
  $('progressModal').classList.remove('hidden');
}
function hideProgress() { $('progressModal').classList.add('hidden'); }
window.api.onProgress(({ p, key, i, n }) => {
  $('progLabel').textContent = t('prog.' + key, { i, n }) + '…';
  showPercent(p);
});
$('btnCancel').onclick = () => { mixStop = true; window.api.cancelRender(); };

// mix if needed, run, clean up; errors come back as { ok: false }
async function runJob(job, run) {
  let made = null;
  try {
    made = await mixForJob(job);
    if (!made) return { ok: false, cancelled: true };
    return { ...(await run(made.job)), peak: made.peak };
  } catch (e) {
    console.error(e);
    return { ok: false, error: e.message || String(e) };
  } finally {
    if (made && made.job.mix) window.api.mixDrop(made.job.mix);
    hideProgress();
  }
}

async function renderPreview() {
  if (!S.duration || recorder.active) return;
  await ffmpegReady;
  if (!S.ffmpeg.found) { toast(t('m.previewNeedsFfmpeg'), true); return; }
  const segs = exportSegments(); if (!segs) return;
  player.pause();
  showProgress(t('prog.preview') + '…');
  const res = await runJob(buildJob(segs), (job) => window.api.renderPreview(job));
  if (res.cancelled) return;
  if (!res.ok) { toast(t('m.ffmpegError', { err: res.error }), true, 9000); return; }
  const buf = await ctx.decodeAudioData(wholeBuffer(res.data));
  previewPlayer.set(buf);
  previewPlayer.play();
}

async function doExport() {
  if (!S.duration || recorder.active) return;
  await ffmpegReady;
  if (!S.ffmpeg.found) { toast(t('m.exportNeedsFfmpeg'), true, 8000); return; }
  const segs = exportSegments(); if (!segs) return;
  const ext = $('exFormat').value;
  const sources = sourcePaths();
  let base = sources[0].replace(/\.[^.\\/]+$/, '');
  if (PREFS.folder) base = PREFS.folder.replace(/[\\/]+$/, '') + '\\' + base.split(/[\\/]/).pop();
  const out = await window.api.saveDialog({ defaultPath: `${base}${PREFS.suffix}.${ext}`, ext });
  if (!out) return;
  if (sources.some((p) => p.toLowerCase() === out.toLowerCase())) { toast(t('m.noOverwrite'), true); return; }
  player.pause(); previewPlayer.stop();
  const job = { ...buildJob(segs), output: out, sources, fmt: ext, separate: $('exSeparate').checked && segs.length > 1 };
  showProgress(t('prog.export') + '…');
  const t0 = performance.now();
  const res = await runJob(job, (j) => window.api.renderExport(j));
  if (res.cancelled) { toast(t('m.exportCancelled')); return; }
  if (res.sameAsSource) { toast(t('m.noOverwrite'), true); return; }
  if (!res.ok) { toast(t('m.exportError', { err: res.error }), true, 10000); return; }
  if (!S.projectPath) setDirty(false);
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  const what = res.outputs.length > 1 ? t('m.nFiles', { n: res.outputs.length }) : escapeHtml(res.outputs[0].split(/[\\/]/).pop());
  // tracks added up louder than the file can hold, and nothing in the effects brings that down
  const over = 20 * Math.log10(res.peak || 1e-9) + job.fx.volume;
  const loud = over > 0.1 && !job.fx.limiter && !job.fx.normalize;
  toastLink(t('m.saved', { what, secs }) + (loud ? '\n' + t('m.tooLoud', { db: over.toFixed(1) }) : ''), res.outputs[0], loud ? 12000 : 8000);
  if (PREFS.openFolder) window.api.showInFolder(res.outputs[0]);
}
// message (html) with a link that shows a file in its folder
function toastLink(html, file, ms = 8000) {
  const el = $('toast');
  el.className = 'toast';
  el.innerHTML = `${html} &nbsp; <a id="showOut">${t('m.showInFolder')}</a>`;
  $('showOut').onclick = () => window.api.showInFolder(file);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}


// ================= UI state =================
function updateStatus() {
  if (!S.duration) {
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
  const has = S.duration > 0, sel = has && !!S.sel, clip = !!S.clipSel;
  for (const id of ['btnPlay', 'btnStop', 'btnZoomIn', 'btnZoomOut', 'btnZoomFit', 'btnInvert', 'btnSilence', 'btnExport', 'btnPrevRender', 'btnSetIn', 'btnSetOut']) $(id).disabled = !has;
  for (const id of ['btnKeep', 'btnRestore', 'btnZoomSel']) $(id).disabled = !sel;
  $('btnCut').disabled = !sel && !(has && clip);
  $('btnSplit').disabled = !has;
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
  if (!S.duration) return;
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
$('btnOpen').onclick = async () => openFiles(await window.api.openDialog());
$('btnAdd').onclick = async () => addFiles(await window.api.openDialog());
$('btnSaveProj').onclick = (e) => saveProject(e.shiftKey);
$('btnOpenProj').onclick = async () => openProject(await window.api.projectOpenDialog(PREFS.projFolder));
// the window is being closed and the answer was to save first
window.api.onSaveAndClose(async () => { if (await saveProject()) window.api.closeNow(); });
$('btnRec').onclick = () => recorder.toggle();
$('dropZone').onclick = (e) => { if (e.target.id === 'dropRec') recorder.start(); else $('btnOpen').click(); };
$('btnPlay').onclick = () => player.toggle();
$('btnStop').onclick = () => { if (recorder.active) { recorder.stop(); return; } player.pause(); S.playhead = S.sel ? S.sel.a : 0; draw(); };
$('btnUndo').onclick = undo;
$('btnRedo').onclick = redo;
$('btnZoomIn').onclick = () => zoomAt(player.playing || isInView(S.playhead) ? S.playhead : (S.view.start + S.view.end) / 2, 0.6);
$('btnZoomOut').onclick = () => zoomAt((S.view.start + S.view.end) / 2, 1.6);
$('btnZoomFit').onclick = () => { setView(0, S.duration || 30); draw(); };
$('btnZoomSel').onclick = zoomToSel;
$('btnCut').onclick = opCut;
$('btnSplit').onclick = opSplit;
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
  // the first files open a project, later ones are added to it as tracks
  addFiles([...e.dataTransfer.files].map((f) => window.api.pathForFile(f)).filter(Boolean));
});
window.api.onOpenPath((p) => loadPath(p));

// keyboard
window.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' && e.target.type === 'text') return;
  if (tag === 'select') return;
  const modal = !$('silenceModal').classList.contains('hidden') || !$('helpModal').classList.contains('hidden') || !$('settingsModal').classList.contains('hidden');
  if (e.key === 'Escape') {
    if (recorder.active) { recorder.stop(); return; }
    $('silenceModal').classList.add('hidden'); $('helpModal').classList.add('hidden');
    if (!$('settingsModal').classList.contains('hidden')) cancelSettings();
    if (!modal) { if (S.sel || S.clipSel) { S.sel = null; S.clipSel = 0; updateSelInputs(); draw(); } else player.pause(); }
    return;
  }
  if (modal || !$('progressModal').classList.contains('hidden')) return;
  const k = e.key.toLowerCase();
  if (e.ctrlKey && k === ',') { e.preventDefault(); openSettings(); return; }
  if (recorder.active) { if (e.key === ' ' || k === 'n') { e.preventDefault(); recorder.stop(); } return; }
  if (e.ctrlKey && k === 'o' && !e.shiftKey) { e.preventDefault(); $('btnOpen').click(); return; }
  if (e.ctrlKey && k === 's') { e.preventDefault(); saveProject(e.shiftKey); return; }
  if (e.ctrlKey && e.shiftKey && k === 'o') { e.preventDefault(); $('btnOpenProj').click(); return; }
  if (e.ctrlKey && k === 'i') { e.preventDefault(); $('btnAdd').click(); return; }
  if (!e.ctrlKey && k === 'n') { e.preventDefault(); recorder.start(); return; }
  if (e.ctrlKey && k === 't') { e.preventDefault(); addTrack(); return; }
  if (e.ctrlKey && k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
  if (e.ctrlKey && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return; }
  // arrows on a focused slider adjust the slider, not the playhead
  if (tag === 'input' && e.target.type === 'range' && e.key.startsWith('Arrow')) return;
  if (e.ctrlKey && k === 'v') { e.preventDefault(); opPaste(); return; }
  if (!S.duration) return;
  if (e.ctrlKey && k === 'c') { e.preventDefault(); opCopy(); return; }
  if (e.ctrlKey && k === 'x') { e.preventDefault(); opCutOut(); return; }
  if (e.ctrlKey && k === 'd') { e.preventDefault(); opDuplicate(); return; }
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
    case 'ArrowUp': case 'ArrowDown': {
      e.preventDefault();
      const i = S.tracks.findIndex((tr) => tr.id === S.active) + (e.key === 'ArrowUp' ? -1 : 1);
      if (S.tracks[i]) { setActive(S.tracks[i].id); headsEl.children[i].scrollIntoView({ block: 'nearest' }); }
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
      else if (k === 's') opSplit();
      else if (k === 'm') { const tr = activeTrack(); if (tr) toggleTrack(tr, 'mute'); }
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
  refreshFileInfo();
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
  if (S.tracks.length) { refreshFileInfo(); renderHeads(); }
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
  $('setRecPath').textContent = PREFS.recFolder || t('set.recFolder.default');
  $('setRecPath').title = PREFS.recFolder;
  $('setRecClear').classList.toggle('hidden', !PREFS.recFolder);
  $('setProjPath').textContent = PREFS.projFolder || t('set.projFolder.default');
  $('setProjPath').title = PREFS.projFolder;
  $('setProjClear').classList.toggle('hidden', !PREFS.projFolder);
  $('setMicStereo').value = PREFS.micStereo ? '2' : '1';
  $('setMicClean').checked = PREFS.micClean;
  document.querySelector('[data-i18n="h.arrows"]').textContent = t('h.arrows', { step: PREFS.step });
  document.documentElement.style.setProperty('--wave', waveColors().base);
}
function setPref(key, value) {
  PREFS[key] = value;
  localStorage.setItem('audiocut-prefs', JSON.stringify(PREFS));
  refreshPrefsUI();
  if (key === 'wave') { renderHeads(); draw(); }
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
  if (name === 'rec') listMics();
}
// microphones connected now; a chosen one that is unplugged stays on the list
async function listMics() {
  const mics = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
  const sel = $('setMic');
  sel.replaceChildren(new Option(t('set.mic.default'), ''), ...mics.map((d) => new Option(d.label || d.deviceId.slice(0, 8), d.deviceId)));
  if (PREFS.micId && !mics.some((d) => d.deviceId === PREFS.micId)) sel.append(new Option(t('set.mic.gone'), PREFS.micId));
  sel.value = PREFS.micId;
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
$('setMic').addEventListener('change', (e) => { setPref('micId', e.target.value); e.target.blur(); });
$('setMicStereo').addEventListener('change', (e) => { setPref('micStereo', e.target.value === '2'); e.target.blur(); });
$('setMicClean').addEventListener('change', (e) => setPref('micClean', e.target.checked));
$('setRecPick').onclick = async () => { const p = await window.api.pickFolder(PREFS.recFolder); if (p) setPref('recFolder', p); };
$('setProjPick').onclick = async () => { const p = await window.api.pickFolder(PREFS.projFolder || 'music'); if (p) setPref('projFolder', p); };
$('setProjClear').onclick = () => setPref('projFolder', '');
$('setRecClear').onclick = () => setPref('recFolder', '');
$('setReset').onclick = () => { for (const [k, v] of Object.entries(PREF_DEFAULTS)) setPref(k, v); };
$('linkProfile').onclick = (e) => { e.preventDefault(); openLink('profile'); };
$('linkRepo').onclick = (e) => { e.preventDefault(); openLink('repo'); };
window.api.appVersion().then((v) => { $('appVersion').textContent = v; });
