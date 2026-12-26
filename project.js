'use strict';
// Project files (.audiocut): JSON with the tracks, clips, cuts and effects. The audio itself stays in
// the original files; the project remembers where they are, also relative to the project file.
const PROJECT_VERSION = 1;
const isProject = (p) => /\.audiocut$/i.test(p);
const fileName = (p) => p.split(/[\\/]/).pop();

// would closing now lose work?
const unsaved = () => S.dirty && (!!S.projectPath || S.tracks.length > 1 || S.tracks.some((tr) => tr.clips.some((c) => c.media.recorded)));
let dirtyShown = null;
function syncDirty() {
  const d = unsaved() || recorder.active;
  if (d === dirtyShown) return;
  dirtyShown = d;
  window.api.setDirty(d);
  $('projDot').classList.toggle('hidden', !(S.projectPath && S.dirty));
}
function setDirty(d) { S.dirty = d; dirtyShown = null; syncDirty(); }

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
  const state = [S.tracks, S.removed, JSON.stringify(S.fxSnap)];
  try {
    await window.api.projectSave(file, projectData());
  } catch (e) {
    console.error(e);
    toast(t('m.projSaveError', { err: e.message || e }), true, 9000);
    return false;
  }
  S.projectPath = file; Start.remember(file);
  // something may have been edited while the file was being written
  setDirty(state[0] !== S.tracks || state[1] !== S.removed || state[2] !== JSON.stringify(S.fxSnap));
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
async function openProject(file) {
  if (!file || recorder.active || recorder.busy || !(await mayDiscard())) return;
  const id = ++loadId;
  player.pause(); previewPlayer.clear();
  loading++; Start.home = false; Start.sync();
  try {
    const { data, files } = await window.api.projectLoad(file);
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
    S.projectPath = file; Start.remember(file);
    S.duration = tracksDuration(tracks);
    S.playhead = num(data.playhead, 0, 0, S.duration);
    setView(num(data.view?.start, 0, 0, 1e7), num(data.view?.end, S.duration || 30, 0, 1e7));
    onTracksChanged();
    setDirty(changed);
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
