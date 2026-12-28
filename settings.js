'use strict';
// ================= settings window =================
// changes are visible at once; Cancel brings back the state from when the window was opened
let settingsBackup = null, settingsUi = null;
function settingsPages() {
  const { row, sw, select, input, button, h } = Brand;
  const folder = (key, label, def, pick, clearTitle) => row(label, [
    h('span', { title: PREFS[key], style: 'max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--b-tx2)' }, PREFS[key] || def),
    button(t('set.folder.pick'), async () => { const p = await window.api.pickFolder(pick()); if (p) { setPref(key, p); settingsUi?.refresh(); } }),
    PREFS[key] && h('button.b-x', { type: 'button', title: clearTitle, 'aria-label': clearTitle, html: Brand.icon('x', 15), onclick: () => { setPref(key, ''); settingsUi.refresh(); } })]);
  return [
    { id: 'look', icon: 'look', label: LANG === 'pl' ? 'Wygląd' : 'Appearance', build: () => [
      ...Brand.look({ theme: PREFS.theme, accent: PREFS.accent, lang: LANG, onTheme: (v) => setPref('theme', v), onAccent: (v) => setPref('accent', v), onLang: (v) => { setLanguage(v); mountSettings('look'); } }),
      row(t('set.wave'), select(['green', 'blue', 'purple', 'gray'].map((k) => [k, t('set.wave.' + k)]), PREFS.wave, (v) => setPref('wave', v)))] },
    { id: 'edit', icon: 'files', label: t('set.edit'), build: () => [
      row(t('set.step'), select([0.1, 0.5, 1, 2, 5].map((s) => [s, s + ' s']), PREFS.step, (v) => setPref('step', v))),
      row(t('set.rememberFx'), sw(PREFS.rememberFx, (v) => setPref('rememberFx', v))),
      folder('projFolder', t('set.projFolder'), t('set.projFolder.default'), () => PREFS.projFolder || 'music', t('set.recFolder.clear'))] },
    { id: 'rec', icon: 'mic', label: t('set.rec'), build: () => {
      const mic = select([[PREFS.micId, '…']], PREFS.micId, () => {});
      listMics(mic);
      return [row(t('set.mic'), mic), row(t('set.micCh'), select([[false, t('set.micCh.1')], [true, t('set.micCh.2')]], PREFS.micStereo, (v) => setPref('micStereo', v))), row(t('set.micClean'), sw(PREFS.micClean, (v) => setPref('micClean', v))),
        folder('recFolder', t('set.recFolder'), t('set.recFolder.default'), () => PREFS.recFolder, t('set.recFolder.clear')), h('p.b-note', null, t('set.recHint'))];
    } },
    { id: 'export', icon: 'export', label: t('ex.title'), build: () => [
      folder('folder', t('set.folder'), t('set.folder.source'), () => PREFS.folder, t('set.folder.clear')),
      // characters Windows does not allow in file names are dropped
      row(t('set.suffix'), input(PREFS.suffix, (v, e) => { setPref('suffix', v.replace(/[\\/:*?"<>|]/g, '').trimEnd()); e.value = PREFS.suffix; }, { maxlength: '40' })),
      row(t('set.openFolder'), sw(PREFS.openFolder, (v) => setPref('openFolder', v)))] },
    { id: 'about', icon: 'info', label: t('set.about'), build: () => Brand.about({ logo: 'logo.svg', name: 'AudioCut', version: appVersion, text: t('set.desc'), open: () => openLink('profile'), openRepo: () => openLink('repo'),
      built: t('set.built') + ' ', extra: h('button.b-link', { type: 'button', onclick: () => openLink('repo') }, t('set.repo')) }) },
  ];
}
function mountSettings(page) {
  settingsUi = Brand.settings({ pages: settingsPages(), page, onCancel: cancelSettings, onOk: () => { document.activeElement?.blur(); closeSettings(); },
    onReset: () => { for (const [k, v] of Object.entries(PREF_DEFAULTS)) setPref(k, v); settingsUi.refresh(); } });
  $('settingsModal').replaceChildren(settingsUi.el);
  settingsUi.el.focus();
}
function openSettings() {
  settingsBackup = { prefs: { ...PREFS }, lang: LANG };
  $('settingsModal').classList.remove('hidden');
  mountSettings('look');
}
function closeSettings() {
  settingsBackup = settingsUi = null;
  $('settingsModal').classList.add('hidden'); $('settingsModal').replaceChildren();
}
function cancelSettings() {
  if (settingsBackup) {
    const { prefs, lang } = settingsBackup;
    for (const [k, v] of Object.entries(prefs)) if (PREFS[k] !== v) setPref(k, v);
    if (lang !== LANG) setLanguage(lang);
  }
  closeSettings();
}
// microphones connected now; a chosen one that is unplugged stays on the list
async function listMics(sel) {
  const mics = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
  sel.replaceChildren(new Option(t('set.mic.default'), ''), ...mics.map((d) => new Option(d.label || d.deviceId.slice(0, 8), d.deviceId)));
  if (PREFS.micId && !mics.some((d) => d.deviceId === PREFS.micId)) sel.append(new Option(t('set.mic.gone'), PREFS.micId));
  sel.value = PREFS.micId;
  sel.onchange = () => setPref('micId', sel.value);
}
async function openLink(which) {
  if (!(await window.api.openLink(which))) toast(t('m.linkFailed'), true);
}
let appVersion = '';
window.api.appVersion().then((v) => { appVersion = v; });
