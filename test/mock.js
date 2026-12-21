let progCb;
window.api = {
  ffmpegInfo: async () => ({ found: true, path: 'mock', rubberband: true }),
  setLang: async () => true,
  openDialog: async () => 'C:\\test\\test.mp3',
  saveDialog: async () => 'C:\\test\\out.mp3',
  readFile: async () => new Uint8Array(await (await fetch('/test/test.mp3')).arrayBuffer()),
  probe: async () => ({ codec: 'mp3', sampleRate: 44100, layout: 'stereo', bitrate: 192 }),
  decode: async () => { throw new Error('no'); },
  renderPreview: async (job) => { const r = await fetch('/render', { method: 'POST', body: JSON.stringify(job) }); if (!r.ok) return { ok: false, error: await r.text() }; return { ok: true, data: new Uint8Array(await r.arrayBuffer()) }; },
  renderExport: async (job) => { window.__lastJob = job; return { ok: true, outputs: [job.output] }; },
  cancelRender: async () => true,
  showInFolder: async () => true,
  pathForFile: () => 'C:\\test\\test.mp3',
  onProgress: (cb) => { progCb = cb; },
  onOpenPath: () => {},
};
