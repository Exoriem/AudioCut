'use strict';
// Start screen: open, record, drop area and recent files. It is shown while the project is empty
// and after clicking the logo; Esc goes back to the project.
const Start = {
  MAX: 10, home: false, ui: null,
  get el() { return $('startView'); },
  get visible() { return !this.el.classList.contains('hidden'); },
  // called whenever tracks appear or disappear
  sync() {
    const show = !loading && !recorder.active && (this.home || !S.tracks.length);
    if (!S.tracks.length) this.home = false;
    if (show && !this.visible) this.render();
    this.el.classList.toggle('hidden', !show);
  },
  toggle(on = !this.home) { if (recorder.active || (on && !S.tracks.length)) return; if (on) player.pause(); this.home = on; if (on) this.render(); this.sync(); },
  render() {
    this.ui = Brand.start({
      logo: 'logo.svg', name: 'AudioCut', tagline: t('start.tag'), back: S.tracks.length > 0 && [t('start.back'), () => this.toggle(false)],
      cards: [
        { icon: 'audio', label: t('start.open'), key: 'Ctrl+O', fn: () => $('btnOpen').click() },
        { icon: 'mic', label: t('start.rec'), key: 'N', fn: () => { this.home = false; recorder.start(); } },
        { icon: 'folder', label: t('proj.open'), key: 'Ctrl+Shift+O', fn: () => $('btnOpenProj').click() }],
      drop: t('start.drop'), recentTitle: t('start.recent'), recentEmpty: t('start.none'),
    });
    this.el.replaceChildren(this.ui.el);
    this.renderRecent();
  },
  async renderRecent() {
    const list = this.recent(), ui = this.ui, ok = await window.api.filesExist(list.map((r) => r.p));
    ui.setRecent(list.map((r, i) => ({
      icon: isProject(r.p) ? 'audio' : 'file', name: fileName(r.p), dir: r.p.replace(/[\\/][^\\/]*$/, ''), path: r.p, missing: !ok[i], time: ok[i] ? Brand.when(r.t) : t('start.missing'),
      open: () => { if (ok[i]) openFiles([r.p]); else toast(t('start.missing') + ': ' + r.p, true); }, remove: () => this.forget(r.p),
    })));
  },
  recent() { try { const l = JSON.parse(localStorage.getItem('audiocut-recent')); return Array.isArray(l) ? l.filter((r) => r && typeof r.p === 'string') : []; } catch { return []; } },
  save(l) { localStorage.setItem('audiocut-recent', JSON.stringify(l.slice(0, this.MAX))); },
  remember(p) { this.save([{ p, t: Date.now() }, ...this.recent().filter((r) => r.p.toLowerCase() !== p.toLowerCase())]); },
  forget(p) { this.save(this.recent().filter((r) => r.p !== p)); this.renderRecent(); },
};
