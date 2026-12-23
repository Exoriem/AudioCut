const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  ffmpegInfo: () => ipcRenderer.invoke('ffmpeg:info'),
  setLang: (lang) => ipcRenderer.invoke('app:setLang', lang),
  openDialog: () => ipcRenderer.invoke('dialog:open'),
  saveDialog: (opts) => ipcRenderer.invoke('dialog:save', opts),
  readFile: (p) => ipcRenderer.invoke('file:read', p),
  probe: (p) => ipcRenderer.invoke('file:probe', p),
  decode: (p) => ipcRenderer.invoke('file:decode', p),
  renderPreview: (job) => ipcRenderer.invoke('render:preview', job),
  renderExport: (job) => ipcRenderer.invoke('render:export', job),
  cancelRender: () => ipcRenderer.invoke('render:cancel'),
  openLink: (which) => ipcRenderer.invoke('shell:openLink', which),
  appVersion: () => ipcRenderer.invoke('app:version'),
  pickFolder: (current) => ipcRenderer.invoke('dialog:folder', current),
  showInFolder: (p) => ipcRenderer.invoke('shell:show', p),
  pathForFile: (f) => webUtils.getPathForFile(f),
  onProgress: (cb) => ipcRenderer.on('render:progress', (_e, d) => cb(d)),
  onOpenPath: (cb) => ipcRenderer.on('open-path', (_e, p) => cb(p)),
});
