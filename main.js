const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');
const graph = require('./graph');
const WavWriter = require('./wav');

let win;
let ffmpegPath = null;
let hasRubberband = false;
let ffmpegReady = Promise.resolve();
const procs = new Set();   // running ffmpeg processes
let tmpCounter = 0;
const tmpFile = (name, ext) => path.join(os.tmpdir(), `audiocut_${name}_${process.pid}_${Date.now()}_${++tmpCounter}.${ext}`);
let lang = 'pl';

// texts shown by native dialogs (renderer tells us the language)
const MAIN_TEXT = {
  pl: { openTitle: 'Otwórz pliki audio', saveTitle: 'Zapisz plik', folderTitle: 'Wybierz folder zapisu', audioVideo: 'Audio / wideo', allFiles: 'Wszystkie pliki',
        noFfmpeg: 'Nie znaleziono ffmpeg.', overwrite: 'Zastąp', cancel: 'Anuluj',
        overwriteMsg: 'Pliki o tych nazwach już istnieją ({n}). Zastąpić je?', dirtyMsg: 'Zapisać zmiany w projekcie?', dirtyDetail: 'Bez zapisu cięcia i układ ścieżek przepadną. Nagrania z mikrofonu i tak zostają w folderze nagrań.', dirtySave: 'Zapisz', dirtyGo: 'Nie zapisuj',
        recovMsg: 'Odzyskać niezapisaną pracę?', recovDetail: 'AudioCut zakończył się, zanim zapisano „{f}”.\nOstatnia zmiana: {when}.', recovGo: 'Odzyskaj', recovLater: 'Później', recovDrop: 'Usuń',
        project: 'Projekt AudioCut', projOpen: 'Otwórz projekt', projSave: 'Zapisz projekt', missMsg: 'Nie znaleziono pliku „{f}”', missDetail: 'Projekt go używa, ale nie ma go już tutaj:', missFind: 'Wskaż plik…', missSkip: 'Pomiń',
        noFfmpegDecode: 'Brak ffmpeg – nie można zdekodować tego formatu.' },
  en: { openTitle: 'Open audio files', saveTitle: 'Save file', folderTitle: 'Choose save folder', audioVideo: 'Audio / video', allFiles: 'All files',
        noFfmpeg: 'ffmpeg not found.', overwrite: 'Replace', cancel: 'Cancel',
        overwriteMsg: 'Files with these names already exist ({n}). Replace them?', dirtyMsg: 'Save changes to the project?', dirtyDetail: 'Without saving, the track layout and cuts will be lost. Microphone recordings stay in the recordings folder anyway.', dirtySave: 'Save', dirtyGo: 'Don\'t save',
        recovMsg: 'Recover unsaved work?', recovDetail: 'AudioCut ended before “{f}” was saved.\nLast change: {when}.', recovGo: 'Recover', recovLater: 'Later', recovDrop: 'Delete',
        project: 'AudioCut project', projOpen: 'Open project', projSave: 'Save project', missMsg: 'File “{f}” not found', missDetail: 'The project uses it, but it is no longer here:', missFind: 'Locate…', missSkip: 'Skip',
        noFfmpegDecode: 'ffmpeg not found – cannot decode this format.' },
};
const T = (k) => (MAIN_TEXT[lang] || MAIN_TEXT.pl)[k] || k;
let cancelled = false;

// ---------- ffmpeg lookup ----------
function findFfmpeg() {
  const candidates = [];
  // 1. bundled next to the app
  candidates.push(path.join(process.resourcesPath || '', 'ffmpeg.exe'));
  candidates.push(path.join(__dirname, 'ffmpeg.exe'));
  candidates.push(path.join(__dirname, 'bin', 'ffmpeg.exe'));
  // 2. PATH
  const pathDirs = (process.env.PATH || '').split(path.delimiter);
  for (const d of pathDirs) if (d) candidates.push(path.join(d, 'ffmpeg.exe'));
  // 3. common install locations
  const local = process.env.LOCALAPPDATA || '';
  candidates.push(path.join(local, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'));
  candidates.push('C:\\ffmpeg\\bin\\ffmpeg.exe');
  candidates.push('C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe');
  candidates.push(path.join(process.env.USERPROFILE || '', 'scoop', 'shims', 'ffmpeg.exe'));
  candidates.push('C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe');
  for (const c of candidates) {
    try { if (c && fs.existsSync(c)) return c; } catch {}
  }
  // 4. WinGet packages folder
  try {
    const pk = path.join(local, 'Microsoft', 'WinGet', 'Packages');
    for (const dir of fs.readdirSync(pk)) {
      if (!/ffmpeg/i.test(dir)) continue;
      const base = path.join(pk, dir);
      for (const sub of fs.readdirSync(base)) {
        const p = path.join(base, sub, 'bin', 'ffmpeg.exe');
        if (fs.existsSync(p)) return p;
      }
    }
  } catch {}
  return null;
}

function initFfmpeg() {
  ffmpegPath = findFfmpeg();
  if (!ffmpegPath) return Promise.resolve();
  return new Promise((resolve) => {
    execFile(ffmpegPath, ['-hide_banner', '-filters'], { maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      hasRubberband = /\srubberband\s/.test(stdout || '');
      resolve();
    });
  });
}

// ---------- window ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 860,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#161616',
    title: 'AudioCut',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // the page may use the microphone and nothing else
  session.defaultSession.setPermissionRequestHandler((_wc, permission, done, d) => done(permission === 'media' && !(d.mediaTypes || []).includes('video')));
  // a crashed page starts again and offers the unsaved work; twice in a row it stays closed
  let crashedAt = 0;
  win.webContents.on('render-process-gone', (_e, d) => {
    dirty = false;
    if (d.reason === 'clean-exit' || Date.now() - crashedAt < 15000) return;
    crashedAt = Date.now();
    win.webContents.reload();
  });
  win.on('close', (e) => {
    if (!dirty) { if (!win.webContents.isCrashed()) dropRecovery(); return; }
    e.preventDefault();
    if (asking) return;
    asking = true;
    askSave().then((a) => {
      if (a === 'discard') { dirty = false; win.close(); }
      if (a === 'save') win.webContents.send('save-and-close');
    }).finally(() => { asking = false; });
  });
  win.setMenuBarVisibility(false);
  win.loadFile('index.html');
  // file passed as argument (e.g. "Open with")
  const arg = fileArg(process.argv, process.cwd());
  if (arg) win.webContents.once('did-finish-load', () => win.webContents.send('open-path', arg));
}

// ---------- questions ----------
// Shown by the page (ask.js). If the page does not respond, a system box is used, so that
// the window can always be closed. Resolves with the id of the chosen button.
const asks = new Map();
let askCounter = 0;
function ask(q) {
  if (win.isMinimized()) win.restore();
  win.show();
  return new Promise((resolve) => {
    const id = ++askCounter;
    const native = async () => {
      if (!asks.delete(id)) return;
      if (win.isDestroyed()) { resolve(q.cancel); return; }
      if (!win.webContents.isCrashed()) win.webContents.send('ask:drop', id);
      const at = (b) => q.buttons.findIndex((x) => x.id === b);
      const r = await dialog.showMessageBox(win, { type: 'warning', buttons: q.buttons.map((b) => b.text), defaultId: at(q.focus), cancelId: at(q.cancel), noLink: true, message: q.title, detail: q.detail });
      resolve(q.buttons[r.response].id);
    };
    asks.set(id, { resolve, timer: setTimeout(native, 3000) });
    if (win.webContents.isCrashed()) native(); else win.webContents.send('ask', { ...q, id });
  });
}
ipcMain.on('ask:seen', (_e, id) => clearTimeout(asks.get(id)?.timer));
ipcMain.on('ask:answer', (_e, id, button) => { const a = asks.get(id); if (a) { asks.delete(id); clearTimeout(a.timer); a.resolve(button); } });

// unsaved work is not thrown away without asking
let dirty = false, asking = false;
async function askSave() {
  return ask({
    title: T('dirtyMsg'), detail: T('dirtyDetail'), icon: 'save', focus: 'save', cancel: 'cancel',
    buttons: [{ id: 'discard', text: T('dirtyGo'), kind: 'danger first' }, { id: 'cancel', text: T('cancel') }, { id: 'save', text: T('dirtySave'), kind: 'primary' }],
  });
}
ipcMain.handle('app:closeNow', () => { dirty = false; win.close(); });
ipcMain.handle('app:setDirty', (_e, d) => { dirty = !!d; });
ipcMain.handle('app:askSave', askSave);

// ---------- project files ----------
const isProject = (p) => typeof p === 'string' && /\.audiocut$/i.test(p);
const projectFilter = () => [{ name: T('project'), extensions: ['audiocut'] }];
// the folder from the settings, or the system Music folder; remembered folders may be gone
const startFolder = (folder) => (folder && fs.existsSync(folder) ? folder : app.getPath('music'));
ipcMain.handle('project:openDialog', async (_e, folder) => {
  const r = await dialog.showOpenDialog(win, { title: T('projOpen'), defaultPath: startFolder(folder), properties: ['openFile'], filters: projectFilter() });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('project:saveDialog', async (_e, { folder, name, current }) => {
  const r = await dialog.showSaveDialog(win, { title: T('projSave'), defaultPath: current || path.join(startFolder(folder), `${name}.audiocut`), filters: projectFilter() });
  return r.canceled ? null : isProject(r.filePath) ? r.filePath : r.filePath + '.audiocut';
});
// written next to the old file and swapped in, so a failed save never damages it
ipcMain.handle('project:save', async (_e, file, data) => {
  if (!isProject(file)) throw new Error('bad file name');
  data.media = data.media.map((m) => ({ ...m, rel: path.relative(path.dirname(file), m.path) }));
  const tmp = file + '.tmp';
  try {
    await fs.promises.writeFile(tmp, JSON.stringify(data, null, 1), 'utf8');
    await fs.promises.rename(tmp, file);
  } catch (e) { await fs.promises.unlink(tmp).catch(() => {}); throw e; }
});
// the project and where its audio files are now (null = not found): the same place,
// the same place relative to the project, or right next to the project
ipcMain.handle('project:load', (_e, file) => {
  if (!isProject(file)) throw new Error('bad file name');
  return readProject(file);
});
async function readProject(file) {
  let data = null;
  try { data = JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
  const dir = path.dirname(file);
  const files = (Array.isArray(data?.media) ? data.media : []).map((m) => {
    if (typeof m?.path !== 'string') return null;
    const places = [m.path, typeof m.rel === 'string' && path.resolve(dir, m.rel), path.join(dir, path.basename(m.path))];
    return places.find((p) => { try { return p && fs.statSync(p).isFile(); } catch { return false; } }) || null;
  });
  return { data, files };
}

// ---------- unsaved work ----------
// one file for each run of the page, written after every change and one operation at a time
const recovDir = () => path.join(app.getPath('userData'), 'recovery');
const recovFile = (id) => path.join(recovDir(), String(id).replace(/[^a-z0-9]/gi, '') + '.audiocut');
let recovOwn = null, recovQueue = Promise.resolve();
const recovDo = (f) => { const p = recovQueue.then(f); recovQueue = p.catch(() => {}); return p; };
ipcMain.handle('recovery:write', (_e, id, data) => { recovOwn = id; return recovDo(async () => {
  const file = recovFile(id), tmp = file + '.tmp';
  await fs.promises.mkdir(recovDir(), { recursive: true });
  await fs.promises.writeFile(tmp, JSON.stringify(data), 'utf8');
  if (recovOwn) await fs.promises.rename(tmp, file);
}); });
const recovClear = (id) => recovDo(() => fs.promises.rm(recovFile(id), { force: true }));
ipcMain.handle('recovery:clear', (_e, id) => recovClear(id));
// the window closes with everything saved or thrown away on purpose
function dropRecovery() {
  if (!recovOwn) return;
  const file = recovFile(recovOwn);
  recovOwn = null;
  for (const f of [file, file + '.tmp']) try { fs.rmSync(f, { force: true }); } catch {}
}
// asks about work left by earlier runs, the newest first; resolves with the one to open or null
ipcMain.handle('recovery:offer', async (_e, own) => {
  const names = (await fs.promises.readdir(recovDir()).catch(() => [])).filter((n) => isProject(n) && n !== path.basename(recovFile(own)));
  const found = [];
  for (const n of names) {
    const file = path.join(recovDir(), n);
    try { found.push({ id: n.replace(/\.audiocut$/i, ''), file, time: (await fs.promises.stat(file)).mtimeMs, ...(await readProject(file)) }); } catch (e) { console.error(e); }
  }
  for (const f of found.sort((a, b) => b.time - a.time)) {
    if (!f.data) { await recovClear(f.id); continue; }          // damaged, nothing to read
    const when = new Date(f.time).toLocaleString(lang === 'en' ? 'en-GB' : 'pl-PL', { dateStyle: 'long', timeStyle: 'short' });
    const answer = await ask({
      title: T('recovMsg'), detail: T('recovDetail').replace('{f}', () => f.data.recovery?.name || 'AudioCut').replace('{when}', when), icon: 'save', focus: 'go', cancel: 'later',
      buttons: [{ id: 'drop', text: T('recovDrop'), kind: 'danger first' }, { id: 'later', text: T('recovLater') }, { id: 'go', text: T('recovGo'), kind: 'primary' }],
    });
    if (answer === 'go') return { ...f, project: typeof f.data.recovery?.project === 'string' ? f.data.recovery.project : '' };
    if (answer === 'later') return null;
    await recovClear(f.id);
  }
  return null;
});
ipcMain.handle('project:locate', async (_e, missing) => {
  const answer = await ask({
    title: T('missMsg').replace('{f}', () => path.basename(String(missing))), detail: `${T('missDetail')}\n${missing}`, icon: 'file', focus: 'find', cancel: 'skip',
    buttons: [{ id: 'skip', text: T('missSkip') }, { id: 'find', text: T('missFind'), kind: 'primary' }],
  });
  if (answer !== 'find') return null;
  const o = await dialog.showOpenDialog(win, { title: path.basename(String(missing)), properties: ['openFile'], defaultPath: app.getPath('music') });
  return o.canceled ? null : o.filePaths[0];
});

// first existing file among the command-line arguments (skips the exe / app path and flags)
function fileArg(argv, cwd) {
  for (const a of argv.slice(app.isPackaged ? 1 : 2)) {
    if (!a || a.startsWith('-')) continue;
    const p = path.resolve(cwd || process.cwd(), a);
    try { if (fs.statSync(p).isFile()) return p; } catch {}
  }
  return null;
}

// ---------- single instance ----------
// a second launch only brings the existing window to the front (and opens the file it was given)
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv, workingDirectory) => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    const p = fileArg(argv, workingDirectory);
    if (p) win.webContents.send('open-path', p);
  });

  // the window does not wait for ffmpeg: handlers that need it await ffmpegReady
  ffmpegReady = initFfmpeg();
  app.whenReady().then(createWindow);
}
app.on('window-all-closed', () => app.quit());

// ---------- helpers ----------
function runFfmpeg(args, { duration = 0, onProgress } = {}) {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    procs.add(proc);
    let stderr = '';
    let outBuf = '';
    proc.stdout.on('data', (d) => {
      outBuf += d.toString();
      const lines = outBuf.split(/\r?\n/);
      outBuf = lines.pop();
      for (const l of lines) {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(l);
        if (m && duration > 0 && onProgress) {
          const sec = parseInt(m[1], 10) / 1e6;
          onProgress(Math.max(0, Math.min(1, sec / duration)));
        }
      }
    });
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 200000) stderr = stderr.slice(-100000);
    });
    proc.on('error', (e) => { procs.delete(proc); resolve({ code: -1, stderr: String(e) }); });
    proc.on('close', (code) => { procs.delete(proc); resolve({ code, stderr }); });
  });
}

function graphArgs(fg) {
  // long filtergraphs go to a file to avoid the Windows command line limit
  if (fg.length < 6000) return { args: ['-filter_complex', fg], tmp: null };
  const tmp = tmpFile('graph', 'txt');
  fs.writeFileSync(tmp, fg, 'utf8');
  return { args: ['-/filter_complex', tmp], tmp };
}

async function renderOne({ input, inputArgs = [], segments, fx, srcRate, output, fmt, opts, onProgress, metadataFrom = null }) {
  const { graph: fg, outLen } = graph.buildFilter(segments, fx, srcRate, hasRubberband);
  const g = graphArgs(fg);
  const args = ['-hide_banner', '-y', ...inputArgs, '-i', input, ...(metadataFrom ? ['-i', metadataFrom] : []), ...g.args, '-map', '[out]', '-vn'];
  if (fmt !== 'wav-preview') args.push('-map_metadata', metadataFrom ? '1' : '0');
  if (opts.sampleRate) args.push('-ar', String(opts.sampleRate));
  if (opts.mono) args.push('-ac', '1');
  if (fmt === 'wav-preview') args.push('-c:a', 'pcm_s16le', '-f', 'wav');
  else args.push(...graph.codecArgs(fmt, opts));
  args.push('-progress', 'pipe:1', '-stats_period', '0.1', '-nostats', output);
  const res = await runFfmpeg(args, { duration: outLen, onProgress });
  if (g.tmp) fs.unlink(g.tmp, () => {});
  return res;
}

function lastError(stderr) {
  const lines = (stderr || '').trim().split(/\r?\n/).filter(Boolean);
  return lines.slice(-6).join('\n');
}

// ---------- IPC ----------
ipcMain.handle('app:setLang', (_e, l) => { if (MAIN_TEXT[l]) lang = l; return true; });
ipcMain.handle('ffmpeg:info', async () => {
  await ffmpegReady;
  return { found: !!ffmpegPath, path: ffmpegPath, rubberband: hasRubberband };
});

// inMusic = start in the system Music folder; otherwise Windows opens the folder used last
ipcMain.handle('dialog:open', async (_e, inMusic) => {
  const r = await dialog.showOpenDialog(win, {
    title: T('openTitle'),
    defaultPath: inMusic ? app.getPath('music') : undefined,
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: T('audioVideo'), extensions: ['audiocut', 'mp3', 'wav', 'flac', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'wma', 'aiff', 'aif', 'amr', 'webm', 'mp4', 'mkv', 'mov', 'avi', 'mka', '3gp'] },
      { name: T('allFiles'), extensions: ['*'] },
    ],
  });
  return r.canceled ? [] : r.filePaths;
});

ipcMain.handle('dialog:save', async (_e, { defaultPath, ext }) => {
  const names = { mp3: 'MP3', wav: 'WAV', flac: 'FLAC', ogg: 'OGG Vorbis', m4a: 'M4A (AAC)', opus: 'Opus' };
  const r = await dialog.showSaveDialog(win, {
    title: T('saveTitle'),
    defaultPath,
    filters: [{ name: names[ext] || ext, extensions: [ext] }],
  });
  return r.canceled ? null : r.filePath;
});

ipcMain.handle('file:read', async (_e, p) => {
  const buf = await fs.promises.readFile(p);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
});

ipcMain.handle('file:probe', async (_e, p) => {
  await ffmpegReady;
  if (!ffmpegPath) return null;
  return new Promise((resolve) => {
    execFile(ffmpegPath, ['-hide_banner', '-i', p], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (_err, _o, stderr) => {
      const m = /Stream #\S+.*?Audio:\s*([^,\s]+).*?(\d+) Hz,\s*([^,]+)/.exec(stderr || '');
      const br = /bitrate:\s*(\d+) kb\/s/.exec(stderr || '');
      if (!m) return resolve(null);
      resolve({ codec: m[1], sampleRate: parseInt(m[2], 10), layout: m[3].trim(), bitrate: br ? parseInt(br[1], 10) : null });
    });
  });
});

// decode any format to wav via ffmpeg (used when Chromium can't decode the file)
ipcMain.handle('file:decode', async (_e, p) => {
  await ffmpegReady;
  if (!ffmpegPath) throw new Error(T('noFfmpegDecode'));
  const tmp = tmpFile('dec', 'wav');
  const res = await runFfmpeg(['-hide_banner', '-y', '-i', p, '-vn', '-ac', '2', '-c:a', 'pcm_s16le', '-f', 'wav', tmp]);
  if (res.code !== 0) fs.unlink(tmp, () => {});
  if (res.code !== 0) throw new Error(lastError(res.stderr));
  const buf = await fs.promises.readFile(tmp);
  fs.unlink(tmp, () => {});
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
});

// ---------- recording: the microphone goes straight to a WAV file ----------
let rec = null;
ipcMain.handle('rec:start', async (_e, { rate, channels, folder, name }) => {
  if (rec) { await rec.close().catch(() => {}); rec = null; }
  const dir = folder || path.join(app.getPath('music'), 'AudioCut');
  await fs.promises.mkdir(dir, { recursive: true });
  const d = new Date(), p2 = (n) => String(n).padStart(2, '0');
  const base = `${String(name).replace(/[\\/:*?"<>|]/g, '')} ${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}.${p2(d.getMinutes())}.${p2(d.getSeconds())}`;
  let file = path.join(dir, base + '.wav');
  for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${base} (${i}).wav`);
  rec = new WavWriter(file, rate, channels, true);
  await rec.ready;
  return { path: file, name: path.basename(file) };
});
ipcMain.handle('rec:data', (_e, bytes) => rec && rec.write(bytes));
ipcMain.handle('rec:stop', async (_e, discard) => {
  const r = rec; rec = null;
  if (!r) return {};
  await r.close();
  if (discard) await fs.promises.unlink(r.file).catch(() => {});
  return {};
});

// ---------- mix of all tracks, sent by the window block by block ----------
const mixes = new Map();
ipcMain.handle('mix:begin', async (_e, { rate, channels }) => {
  const w = new WavWriter(tmpFile('mix', 'wav'), rate, channels);
  await w.ready;
  const id = ++tmpCounter;
  mixes.set(id, w);
  return id;
});
ipcMain.handle('mix:write', (_e, id, bytes) => mixes.get(id).write(bytes));
ipcMain.handle('mix:end', (_e, id) => mixes.get(id).close());
async function dropMix(id) {
  const w = mixes.get(id);
  if (!w) return;
  mixes.delete(id);
  await w.close().catch(() => {});
  await fs.promises.unlink(w.file).catch(() => {});
}
ipcMain.handle('mix:drop', (_e, id) => dropMix(id));
app.on('will-quit', () => { for (const w of mixes.values()) { try { fs.closeSync(w.fd); } catch {} try { fs.unlinkSync(w.file); } catch {} } });
// a job points at the mix by its number, or at an original file by its path
const withInput = (job) => (job.mix ? { ...job, input: mixes.get(job.mix).file } : job);

ipcMain.handle('render:preview', async (_e, job) => {
  job = withInput(job);
  await ffmpegReady;
  if (!ffmpegPath) return { ok: false, error: T('noFfmpeg') };
  cancelled = false;
  const tmp = tmpFile('prev', 'wav');
  const res = await renderOne({
    ...job, output: tmp, fmt: 'wav-preview', opts: { mono: job.opts && job.opts.mono },
    onProgress: (p) => win.webContents.send('render:progress', { p, key: 'preview' }),
  });
  if (cancelled) { fs.unlink(tmp, () => {}); return { ok: false, cancelled: true }; }
  if (res.code !== 0) { fs.unlink(tmp, () => {}); return { ok: false, error: lastError(res.stderr) }; }
  const buf = await fs.promises.readFile(tmp);
  fs.unlink(tmp, () => {});
  return { ok: true, data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
});

// Every segment into its own file. The source is decoded once to a temporary WAV, which can be
// read from any point at once, and then several segments are encoded at the same time.
async function exportSeparate(job, outs) {
  const total = job.segments.reduce((a, [s, e]) => a + (e - s), 0);
  const end = job.segments[job.segments.length - 1][1];
  const send = (p, i) => win.webContents.send('render:progress', { p, key: 'exportN', i, n: outs.length });
  let wav = job.mix ? job.input : null;   // the mix already is such a file
  if (!wav) try {
    const { bavail, bsize } = await fs.promises.statfs(os.tmpdir());
    const need = end * (job.srcRate || 48000) * 4 * 8;   // up to 8 channels of 32-bit samples
    if (outs.length > 2 && bavail * bsize > need * 1.5) {
      wav = tmpFile('src', 'wav');
      const r = await runFfmpeg(['-hide_banner', '-y', '-i', job.input, '-map', '0:a:0', '-vn', '-t', String(end + 1), '-c:a', 'pcm_f32le', '-rf64', 'auto', '-f', 'wav', '-progress', 'pipe:1', '-nostats', wav],
        { duration: end, onProgress: (p) => send(p * 0.2, 1) });
      if (r.code !== 0) { fs.unlink(wav, () => {}); wav = null; }
    }
  } catch { wav = null; }

  const base = wav && !job.mix ? 0.2 : 0;
  const done = new Array(outs.length).fill(0);
  let next = 0, finished = 0, error = null;
  const worker = async () => {
    while (next < outs.length && !cancelled && error === null) {
      const i = next++;
      const [s, e] = job.segments[i];
      const src = wav ? { input: wav, inputArgs: ['-ss', s.toFixed(6)], segments: [[0, e - s]] } : { segments: [[s, e]] };
      const res = await renderOne({
        ...job, ...src, output: outs[i], metadataFrom: job.metadataFrom || (wav && !job.mix ? job.input : null),
        onProgress: (p) => { done[i] = p * (e - s); send(base + (1 - base) * done.reduce((a, b) => a + b, 0) / total, Math.min(outs.length, finished + 1)); },
      });
      if (cancelled || res.code !== 0) { fs.unlink(outs[i], () => {}); if (!cancelled) error ??= lastError(res.stderr); return; }
      done[i] = e - s; finished++;
    }
  };
  const lanes = Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2), outs.length));
  await Promise.all(Array.from({ length: lanes }, worker));
  if (wav && !job.mix) fs.unlink(wav, () => {});
  if (cancelled) return { ok: false, cancelled: true };
  if (error !== null) return { ok: false, error };
  return { ok: true, outputs: outs };
}

ipcMain.handle('render:export', async (_e, job) => {
  job = withInput(job);
  await ffmpegReady;
  if (!ffmpegPath) return { ok: false, error: T('noFfmpeg') };
  cancelled = false;
  const outputs = [];
  if (job.separate) {
    const { dir, name, ext } = path.parse(job.output);
    const outs = job.segments.map((_, i) => path.join(dir, `${name}_${String(i + 1).padStart(2, '0')}${ext}`));
    const sources = new Set([job.input, ...(job.sources || [])].map((p) => path.resolve(p).toLowerCase()));
    if (outs.some((o) => sources.has(path.resolve(o).toLowerCase()))) return { ok: false, sameAsSource: true };
    const existing = outs.filter((o) => fs.existsSync(o));
    if (existing.length) {
      const answer = await ask({
        focus: 'cancel', cancel: 'cancel', buttons: [{ id: 'cancel', text: T('cancel') }, { id: 'overwrite', text: T('overwrite'), kind: 'danger' }],
        title: T('overwriteMsg').replace('{n}', existing.length), detail: existing.slice(0, 5).map((o) => path.basename(o)).join('\n') + (existing.length > 5 ? '\n…' : ''),
      });
      if (answer !== 'overwrite') return { ok: false, cancelled: true };
    }
    return exportSeparate(job, outs);
  } else {
    const res = await renderOne({
      ...job,
      onProgress: (p) => win.webContents.send('render:progress', { p, key: 'export' }),
    });
    if (cancelled) { fs.unlink(job.output, () => {}); return { ok: false, cancelled: true }; }
    if (res.code !== 0) return { ok: false, error: lastError(res.stderr) };
    outputs.push(job.output);
  }
  return { ok: true, outputs };
});

ipcMain.handle('render:cancel', () => {
  cancelled = true;
  for (const p of procs) { try { p.kill(); } catch {} }
  return true;
});

// only these addresses can be opened from the UI
const LINKS = { profile: 'https://github.com/Exoriem', repo: 'https://github.com/Exoriem/AudioCut' };
ipcMain.handle('shell:openLink', async (_e, which) => {
  if (!Object.hasOwn(LINKS, which)) return false;
  try { await shell.openExternal(LINKS[which]); return true; } catch { return false; }
});
ipcMain.handle('file:exist', (_e, list) => Promise.all((Array.isArray(list) ? list : []).slice(0, 20).map((p) => fs.promises.access(p).then(() => true, () => false))));
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('dialog:folder', async (_e, current) => {
  const r = await dialog.showOpenDialog(win, { title: T('folderTitle'), defaultPath: current === 'music' ? app.getPath('music') : current || undefined, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('shell:show', (_e, p) => { shell.showItemInFolder(p); return true; });
