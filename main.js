const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');
const graph = require('./graph');

let win;
let ffmpegPath = null;
let hasRubberband = false;
let currentProc = null;
let lang = 'pl';

// texts shown by native dialogs (renderer tells us the language)
const MAIN_TEXT = {
  pl: { openTitle: 'Otwórz plik audio', saveTitle: 'Zapisz plik', folderTitle: 'Wybierz folder zapisu', audioVideo: 'Audio / wideo', allFiles: 'Wszystkie pliki',
        noFfmpegDecode: 'Brak ffmpeg – nie można zdekodować tego formatu.' },
  en: { openTitle: 'Open audio file', saveTitle: 'Save file', folderTitle: 'Choose save folder', audioVideo: 'Audio / video', allFiles: 'All files',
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
    backgroundColor: '#14161b',
    title: 'AudioCut',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile('index.html');
  // file passed as argument (e.g. "Open with")
  const arg = fileArg(process.argv, process.cwd());
  if (arg) win.webContents.once('did-finish-load', () => win.webContents.send('open-path', arg));
}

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

  app.whenReady().then(async () => {
    await initFfmpeg();
    createWindow();
  });
}
app.on('window-all-closed', () => app.quit());

// ---------- helpers ----------
function runFfmpeg(args, { duration = 0, onProgress } = {}) {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    currentProc = proc;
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
    proc.on('error', (e) => { currentProc = null; resolve({ code: -1, stderr: String(e) }); });
    proc.on('close', (code) => { currentProc = null; resolve({ code, stderr }); });
  });
}

function graphArgs(fg) {
  // long filtergraphs go to a file to avoid the Windows command line limit
  if (fg.length < 6000) return { args: ['-filter_complex', fg], tmp: null };
  const tmp = path.join(os.tmpdir(), `audiocut_graph_${Date.now()}.txt`);
  fs.writeFileSync(tmp, fg, 'utf8');
  return { args: ['-/filter_complex', tmp], tmp };
}

async function renderOne({ input, segments, fx, srcRate, output, fmt, opts, onProgress }) {
  const { graph: fg, outLen } = graph.buildFilter(segments, fx, srcRate, hasRubberband);
  const g = graphArgs(fg);
  const args = ['-hide_banner', '-y', '-i', input, ...g.args, '-map', '[out]', '-vn'];
  if (fmt !== 'wav-preview') args.push('-map_metadata', '0');
  if (opts.sampleRate) args.push('-ar', String(opts.sampleRate));
  if (opts.mono) args.push('-ac', '1');
  if (fmt === 'wav-preview') args.push('-c:a', 'pcm_s16le', '-f', 'wav');
  else args.push(...graph.codecArgs(fmt, opts));
  args.push('-progress', 'pipe:1', '-nostats', output);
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
ipcMain.handle('ffmpeg:info', () => ({ found: !!ffmpegPath, path: ffmpegPath, rubberband: hasRubberband }));

ipcMain.handle('dialog:open', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: T('openTitle'),
    properties: ['openFile'],
    filters: [
      { name: T('audioVideo'), extensions: ['mp3', 'wav', 'flac', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'wma', 'aiff', 'aif', 'amr', 'webm', 'mp4', 'mkv', 'mov', 'avi', 'mka', '3gp'] },
      { name: T('allFiles'), extensions: ['*'] },
    ],
  });
  return r.canceled ? null : r.filePaths[0];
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
  if (!ffmpegPath) throw new Error(T('noFfmpegDecode'));
  const tmp = path.join(os.tmpdir(), `audiocut_dec_${Date.now()}.wav`);
  const res = await runFfmpeg(['-hide_banner', '-y', '-i', p, '-vn', '-ac', '2', '-c:a', 'pcm_s16le', '-f', 'wav', tmp]);
  if (res.code !== 0) throw new Error(lastError(res.stderr));
  const buf = await fs.promises.readFile(tmp);
  fs.unlink(tmp, () => {});
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
});

ipcMain.handle('render:preview', async (_e, job) => {
  if (!ffmpegPath) return { ok: false, error: 'Nie znaleziono ffmpeg.' };
  cancelled = false;
  const tmp = path.join(os.tmpdir(), `audiocut_prev_${Date.now()}.wav`);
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

ipcMain.handle('render:export', async (_e, job) => {
  if (!ffmpegPath) return { ok: false, error: 'Nie znaleziono ffmpeg.' };
  cancelled = false;
  const outputs = [];
  if (job.separate) {
    const { dir, name, ext } = path.parse(job.output);
    const total = job.segments.reduce((a, [s, e]) => a + (e - s), 0);
    let done = 0;
    for (let i = 0; i < job.segments.length; i++) {
      const seg = job.segments[i];
      const out = path.join(dir, `${name}_${String(i + 1).padStart(2, '0')}${ext}`);
      const segLen = seg[1] - seg[0];
      const res = await renderOne({
        ...job, segments: [seg], output: out,
        onProgress: (p) => win.webContents.send('render:progress', {
          p: (done + p * segLen) / total, key: 'exportN', i: i + 1, n: job.segments.length,
        }),
      });
      if (cancelled) return { ok: false, cancelled: true };
      if (res.code !== 0) return { ok: false, error: lastError(res.stderr) };
      done += segLen;
      outputs.push(out);
    }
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
  if (currentProc) { try { currentProc.kill(); } catch {} }
  return true;
});

// only these addresses can be opened from the UI
const LINKS = { profile: 'https://github.com/Exoriem', repo: 'https://github.com/Exoriem/AudioCut' };
ipcMain.handle('shell:openLink', async (_e, which) => {
  if (!Object.hasOwn(LINKS, which)) return false;
  try { await shell.openExternal(LINKS[which]); return true; } catch { return false; }
});
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('dialog:folder', async (_e, current) => {
  const r = await dialog.showOpenDialog(win, { title: T('folderTitle'), defaultPath: current || undefined, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('shell:show', (_e, p) => { shell.showItemInFolder(p); return true; });
