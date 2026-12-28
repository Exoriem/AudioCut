'use strict';
// Project files (.audiocut): JSON with the tracks, clips, cuts and effects. The audio itself stays in
// the original files; the project remembers where they are, also relative to the project file.
const PROJECT_VERSION = 1;
const isProject = (p) => /\.audiocut$/i.test(p);
const fileName = (p) => p.split(/[\\/]/).pop();

// would closing now lose work?
const unsaved = () => S.dirty && S.tracks.length > 0 && (!!S.projectPath || S.tracks.some((tr) => tr.clips.length > 0));
let dirtyShown = null;
function syncDirty() {
  const d = unsaved() || recorder.active;
  Recovery.touch();
  if (d === dirtyShown) return;
  dirtyShown = d;
  window.api.setDirty(d);
  $('projDot').classList.toggle('hidden', !(S.projectPath && S.dirty));
}
// the state that needs no saving: just opened, saved or exported; undoing back to it leaves nothing to save
let savedState = null;
const stateNow = () => ({ tracks: S.tracks, removed: S.removed, fx: JSON.stringify(S.fxSnap) });
const isSaved = () => { const now = stateNow(); return !!savedState && Object.keys(now).every((k) => now[k] === savedState[k]); };
function setSaved(state = stateNow()) { savedState = state; S.dirty = !isSaved(); dirtyShown = null; syncDirty(); }

// Unsaved work is copied to disk right after every change. The copy goes away when the work is saved,
// exported or thrown away on purpose, so one found at start means that the program ended unexpectedly.
const Recovery = {
  id: Date.now().toString(36), timer: 0, has: false, failed: false,
  touch() {
    if (unsaved() || recorder.active) this.timer ||= setTimeout(() => this.write(), 800);
    else {
      clearTimeout(this.timer); this.timer = 0;
      if (this.has) { this.has = false; window.api.recoveryClear(this.id).catch(console.error); }
    }
  },
  data() {
    const d = projectData();
    d.recovery = { project: S.projectPath, name: S.projectPath ? fileName(S.projectPath) : S.tracks[0]?.name || '' };
    // a recording in progress: its file grows on disk, the clip takes all that will be there
    const tr = recorder.active && d.tracks[S.tracks.findIndex((x) => x.id === recorder.trackId)];
    if (tr) {
      const skip = recorder.skip();
      tr.clips = [...tr.clips, { media: d.media.push({ path: recorder.path, recorded: true }) - 1, start: recorder.from + Math.max(0, -skip), off: Math.max(0, skip), len: 1e7 }];
    }
    return d;
  },
  // true when the copy is on disk
  async write() {
    clearTimeout(this.timer); this.timer = 0; this.has = true;
    try { await window.api.recoveryWrite(this.id, this.data()); return true; } catch (e) {
      console.error(e);
      if (!this.failed) toast(t('m.recovFail', { err: e.message || e }), true, 9000);
      this.failed = true;
      return false;
    }
  },
  async offer() {
    const found = await window.api.recoveryOffer(this.id);
    if (found) await openProject(found.file, found);
  },
};

function projectData() {
  const medias = [...new Set(S.tracks.flatMap((tr) => tr.clips.map((c) => c.media)))];
  return {
    app: 'AudioCut', version: PROJECT_VERSION,
    media: medias.map((m) => ({ path: m.path, recorded: !!m.recorded })),
    tracks: S.tracks.map(({ name, vol, pan, mute, solo, color, clips }) => ({
      name, vol, pan, mute, solo, color,
      clips: clips.map((c) => ({ media: medias.indexOf(c.media), start: c.start, off: c.off, len: c.len })),
    })),
    removed: S.removed, fx: getFxState(), playhead: S.playhead, view: S.view,
  };
}

// true when the project is on disk
async function saveProject(as = false) {
  if (recorder.active) await recorder.stop();
  if (!S.tracks.length || loading) return false;
  let file = S.projectPath;
  if (!file || as) {
    const name = (file ? fileName(file).replace(/\.audiocut$/i, '') : S.tracks[0].name).replace(/[\\/:*?"<>|]/g, '').trim() || 'AudioCut';
    file = await window.api.projectSaveDialog({ folder: PREFS.projFolder, name, current: S.projectPath });
    if (!file) return false;
  }
  const state = stateNow();
  try {
    await window.api.projectSave(file, projectData());
  } catch (e) {
    console.error(e);
    toast(t('m.projSaveError', { err: e.message || e }), true, 9000);
    return false;
  }
  S.projectPath = file; Start.remember(file);
  setSaved(state);           // something may have been edited while the file was being written
  refreshFileInfo();
  toastLink(t('m.projSaved', { name: escapeHtml(fileName(file)) }), file, 4000);
  return true;
}

// ask before throwing work away; true = go on
async function mayDiscard() {
  if (!unsaved()) return true;
  const answer = await window.api.askSave();
  return answer === 'save' ? saveProject() : answer === 'discard';
}

const num = (v, def, lo, hi) => (typeof v === 'number' && isFinite(v) ? clamp(v, lo, hi) : def);
// recovered = the copy of unsaved work to open instead of a project file
async function openProject(file, recovered = null) {
  if (!file || recorder.active || recorder.busy || (!recovered && !(await mayDiscard()))) return;
  const id = ++loadId;
  player.pause(); previewPlayer.clear();
  loading++; Start.home = false; Start.sync();
  try {
    const { data, files } = recovered || await window.api.projectLoad(file);
    if (!data || data.app !== 'AudioCut' || !Array.isArray(data.tracks) || !Array.isArray(data.media)) throw new Error(t('m.projBad'));
    if (data.version > PROJECT_VERSION) throw new Error(t('m.projNewer'));
    const medias = [];
    let changed = false, missing = 0;
    for (let i = 0; i < data.media.length; i++) {
      let p = files[i], m = null;
      while (!m) {
        if (!p) { p = await window.api.projectLocate(data.media[i].path); changed = true; }
        if (id !== loadId) return;
        if (!p) break;                                  // skipped
        try { m = await loadMedia(p, id); } catch (e) { console.error(e); toast(t('m.loadError', { err: `${fileName(p)}: ${e.message || e}` }), true, 6000); p = null; }
        if (id !== loadId) return;
      }
      if (!m) missing++;
      else if (data.media[i].recorded && !m.recorded) m = { ...m, recorded: true };
      medias.push(m);
    }
    const tracks = data.tracks.map((tr, i) => {
      let clips = [];
      for (const c of Array.isArray(tr.clips) ? tr.clips : []) {
        const m = medias[c.media];
        if (!m) continue;
        const start = onGrid(num(c.start, 0, 0, 1e7)), off = onGrid(num(c.off, 0, 0, m.duration));
        const len = Math.min(onGrid(start + num(c.len, 0, 0, 1e7)) - start, m.duration - off);
        if (len > 0.0005) clips = insertClips(clips, [{ id: newId(), media: m, start, off, len }]);
      }
      return { id: newId(), name: String(tr.name || t('trk.name', { n: i + 1 })).slice(0, 60), vol: num(tr.vol, 0, -40, 12), pan: num(tr.pan, 0, -1, 1), mute: !!tr.mute, solo: !!tr.solo, color: Math.round(num(tr.color, i, 0, 1e6)), clips };
    });
    const pairs = (Array.isArray(data.removed) ? data.removed : []).filter((r) => Array.isArray(r) && r.every((x) => typeof x === 'number' && isFinite(x) && x >= 0));
    S.tracks = tracks; S.removed = mergeIntervals(pairs); S.undo = []; S.redo = []; S.sel = null; S.clipSel = 0; S.armed = 0;
    S.active = tracks[0]?.id || 0;
    applyFxState(Object.fromEntries(Object.entries({ ...FX_DEFAULTS, ...data.fx }).filter(([k]) => k in FX_DEFAULTS)));
    S.projectPath = recovered ? recovered.project : file;
    if (!recovered) Start.remember(file);
    S.duration = tracksDuration(tracks);
    S.playhead = num(data.playhead, 0, 0, S.duration);
    setView(num(data.view?.start, 0, 0, 1e7), num(data.view?.end, S.duration || 30, 0, 1e7));
    onTracksChanged();
    setSaved(recovered || changed ? null : stateNow());
    // the old copy may go once the work is in the new one, unless some audio was not found
    if (recovered && (await Recovery.write()) && !missing) { window.api.recoveryClear(recovered.id).catch(console.error); toast(t('m.recovered'), false, 7000); }
    if (missing) toast(t('m.projMissing', { n: missing }), true, 9000);
  } catch (e) {
    if (id !== loadId) return;
    console.error(e);
    toast(t('m.projOpenError', { err: e.message || e }), true, 8000);
  } finally {
    loading--;
    if (id === loadId) refreshFileInfo();
  }
}
