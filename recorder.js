'use strict';
// Microphone recording straight onto a track. Samples go to a WAV file on disk while recording,
// so nothing is lost if the app closes, and stay in memory to become a clip at the end.
const recorder = {
  active: false, busy: false,
  trackId: 0, from: 0,          // where the recording goes
  chunks: [], frames: 0, ch: 1,
  capStart: null, t0: 0,        // context time of the first sample / of the start of playback
  overdub: false, latency: 0, level: 0, label: '', diskError: null,
  peaks: [], coarse: [],        // live [min,max,...] per 256 and 4096 samples
  moduleReady: null,

  toggle() { return this.active ? this.stop() : this.start(); },

  async start() {
    if (this.active || this.busy || loading) return;
    this.busy = true;
    let stream = null;
    try {
      player.pause(); previewPlayer.stop();
      const clean = PREFS.micClean;
      stream = await navigator.mediaDevices.getUserMedia({ audio: {
        deviceId: PREFS.micId ? { ideal: PREFS.micId } : undefined,
        channelCount: { ideal: PREFS.micStereo ? 2 : 1 },
        echoCancellation: clean, noiseSuppression: clean, autoGainControl: clean,
      } });
      await ctx.resume();
      await (this.moduleReady ??= ctx.audioWorklet.addModule('rec-worklet.js'));
      this.stream = stream;
      const mic = stream.getAudioTracks()[0];
      this.label = mic.label;
      this.ch = PREFS.micStereo ? 2 : 1;
      const file = await window.api.recStart({ rate: ctx.sampleRate, channels: this.ch, folder: PREFS.recFolder, name: t('rec.name') });
      this.path = file.path; this.name = file.name;
      this.chunks = []; this.frames = 0; this.capStart = null; this.peaks = []; this.coarse = []; this.level = 0; this.diskError = null;

      // where to: the armed track, else the active one if it is free from the cursor on, else a new one
      this.base = S.tracks;
      this.from = onGrid(S.playhead);
      let tr = S.tracks.find((x) => x.id === S.armed);
      if (!tr) { const a = activeTrack(); if (a && !a.clips.some((c) => clipEnd(c) > this.from + 0.05)) tr = a; }
      if (!tr) { tr = makeTrack(t('trk.rec', { n: S.tracks.length + 1 })); S.tracks = [...S.tracks, tr]; }
      this.trackId = S.active = tr.id;
      this.overdub = audibleTracks().some((x) => x.id !== tr.id && x.clips.some((c) => clipEnd(c) > this.from));

      this.src = ctx.createMediaStreamSource(stream);
      this.node = new AudioWorkletNode(ctx, 'recorder', { numberOfOutputs: 1, channelCount: this.ch, channelCountMode: 'explicit', processorOptions: { channels: this.ch } });
      const first = new Promise((res, rej) => { this.gotFirst = res; setTimeout(() => rej(new Error('timeout')), 5000); });
      this.node.port.onmessage = ({ data }) => this.onData(data);
      this.src.connect(this.node).connect(ctx.destination);   // the node itself outputs silence
      await first;
      mic.onended = () => this.stop();                         // unplugged
      const inLat = mic.getSettings().latency || 0;
      this.latency = this.overdub ? (ctx.outputLatency || 0) + (ctx.baseLatency || 0) + inLat : 0;
      this.active = true;
      S.sel = null; S.clipSel = 0;
      document.body.classList.add('recording');
      if (!S.duration) S.view = { start: 0, end: 30 };
      onTracksChanged();
      this.t0 = player.start(this.from, true);
      if (this.from > S.view.end || this.from < S.view.start) { const w = S.view.end - S.view.start; setView(this.from - w * 0.1, this.from + w * 0.9); }
      syncDirty();
      updateSelInputs(); this.updateBar();
    } catch (e) {
      console.error(e);
      if (stream) for (const m of stream.getTracks()) m.stop();
      this.release();
      if (this.path) { window.api.recStop(true); this.path = null; }
      if (this.base) { S.tracks = this.base; this.base = null; onTracksChanged(); }
      const key = { NotAllowedError: 'm.micDenied', NotFoundError: 'm.micMissing', NotReadableError: 'm.micBusy' }[e.name];
      toast(key ? t(key) : t('m.recError', { err: e.message || e }), true, 8000);
    } finally { this.busy = false; }
  },

  onData(d) {
    if (d.done) { this.flushed?.(); return; }
    if (this.capStart === null) { this.capStart = d.frame / ctx.sampleRate; this.gotFirst(); }
    const n = d.data[0].length;
    this.chunks.push(d.data);
    this.frames += n;
    let out = d.data[0];
    if (this.ch === 2) { out = new Float32Array(n * 2); for (let i = 0; i < n; i++) { out[i * 2] = d.data[0][i]; out[i * 2 + 1] = d.data[1][i]; } }
    window.api.recData(new Uint8Array(out.buffer, out.byteOffset, out.byteLength)).catch((e) => { this.diskError = e; });
    // live waveform
    let top = 0, lo = 1, hi = -1;
    for (let i = 0; i < n; i += PEAK_BLOCK) {
      let mn = 1, mx = -1;
      for (let j = i, e = Math.min(n, i + PEAK_BLOCK); j < e; j++) { const v = this.ch === 2 ? (d.data[0][j] + d.data[1][j]) / 2 : d.data[0][j]; if (v < mn) mn = v; if (v > mx) mx = v; }
      this.peaks.push(mn, mx);
      if (mn < lo) lo = mn; if (mx > hi) hi = mx;
    }
    this.coarse.push(lo, hi);
    top = Math.max(-lo, hi);
    this.level = Math.max(top, this.level * 0.8);
  },

  // recorded time that lies before the cursor position (start-up and latency)
  skip() { return this.t0 + this.latency - this.capStart; },
  end() { return this.from + Math.max(0, this.frames / ctx.sampleRate - this.skip()); },

  updateBar() {
    $('recTime').textContent = fmt(Math.max(0, this.end() - this.from)).slice(0, -2);
    const db = 20 * Math.log10(Math.max(1e-4, this.level));
    $('recMeter').style.width = clamp((db + 60) / 60, 0, 1) * 100 + '%';
    $('recMeter').classList.toggle('hot', this.level > 0.97);
    if ($('recDevice').textContent !== this.label) $('recDevice').textContent = this.label;
  },

  release() {
    try { this.src?.disconnect(); this.node?.disconnect(); } catch {}
    for (const m of this.stream?.getTracks() || []) { m.onended = null; m.stop(); }
    this.src = this.node = this.stream = null;
    this.active = false;
    document.body.classList.remove('recording');
  },

  async stop() {
    if (!this.active || this.busy) return;
    this.busy = true;
    try {
      const last = new Promise((r) => { this.flushed = r; setTimeout(r, 800); });
      this.node.port.postMessage('stop');
      await last;
      player.finish();
      const { base, chunks, ch, frames, from } = this;
      const skip = this.skip(), len = frames / ctx.sampleRate - Math.max(0, skip);
      this.release();
      const keep = len > 0.05;
      let saved = await window.api.recStop(!keep).catch((e) => ({ error: e.message }));
      if (this.diskError) saved = { error: this.diskError.message };
      const { path, name } = this;
      this.path = null; this.base = null;
      if (!keep) { S.tracks = base; onTracksChanged(); toast(t('m.recShort'), true); return; }
      const buffer = ctx.createBuffer(ch, frames, ctx.sampleRate);
      let at = 0;
      for (const data of chunks) { for (let c = 0; c < ch; c++) buffer.copyToChannel(data[c], c, at); at += data[0].length; }
      this.chunks = []; this.peaks = []; this.coarse = [];
      const media = { path, name, buffer, duration: buffer.duration, srcRate: ctx.sampleRate, info: [t('m.recorded'), `${(ctx.sampleRate / 1000).toFixed(1)} kHz`], recorded: true, ...(await analyze(buffer, () => true)) };
      const clip = makeClip(media, from + Math.max(0, -skip), Math.max(0, skip));
      const tracks = S.tracks.map((tr) => (tr.id === this.trackId ? { ...tr, clips: insertClips(tr.clips, [clip]) } : tr));
      S.playhead = clipEnd(clip);
      S.clipSel = clip.id;
      commitTracks(tracks, null, base);
      if (S.view.end > S.duration || base.length === 0) setView(0, S.duration);
      draw();
      if (saved.error) toast(t('m.recNotSaved', { err: saved.error }), true, 9000);
      else toastLink(t('m.recSaved', { len: fmt(clip.len), name: escapeHtml(name) }), path);
    } finally { this.busy = false; }
  },
};
