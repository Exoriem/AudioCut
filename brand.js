/* Wspólny wygląd programów Exoriem. Źródło: MediaTools/wspolne/brand.js – popraw tam i uruchom kopiuj.js. */
(() => {
  'use strict';
  const PALETTE = [['#2f7de1', 'Niebieski', 'Blue'], ['#5b5bd6', 'Indygo', 'Indigo'], ['#8b5cf6', 'Fioletowy', 'Purple'], ['#d6409f', 'Różowy', 'Pink'], ['#e5484d', 'Czerwony', 'Red'], ['#f97f2c', 'Pomarańczowy', 'Orange'], ['#e0a100', 'Bursztynowy', 'Amber'], ['#2b9a57', 'Zielony', 'Green'], ['#0e9384', 'Morski', 'Teal'], ['#7a7f87', 'Szary', 'Gray']];
  const THEMES = { system: ['Jak w Windows', 'Match Windows'], dark: ['Ciemny', 'Dark'], black: ['Czarny', 'Black'], light: ['Jasny', 'Light'], mid: ['Średni szary', 'Medium gray'] };
  const PREVIEW = { dark: ['#161616', '#232323', '#e2e2e2', '#b0b0b0'], black: ['#000', '#0f0f0f', '#e6e6e6', '#a8a8a8'], mid: ['#282828', '#4a4a4a', '#f2f2f2', '#d0d0d0'], light: ['#d8d8d8', '#fff', '#1e1e1e', '#777'] };
  // ikony liniowe 24×24, kreska 1,8
  const IC = {
    look: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"/>', view: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/>', files: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>', perf: '<path d="M4.5 18a9 9 0 1 1 15 0M12 14l4-5"/><circle cx="12" cy="14" r="1.3"/>', mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/>', export: '<path d="M12 15V4M8 8l4-4 4 4M4 14v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>', info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.8v.2"/>', keys: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h.01M11 10h.01M15 10h.01M8 14h8"/>', audio: '<path d="M4 10v4M8 6v12M12 3v18M16 7v10M20 10v4"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>', plus: '<path d="M12 5v14M5 12h14"/>', folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>', film: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M8 4v16M16 4v16M3 9h5M3 15h5M16 9h5M16 15h5"/>', image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m4 18 5-5 3 3 4-5 5 6"/>', file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5"/>', clip: '<rect x="6" y="5" width="12" height="16" rx="2"/><path d="M9 5a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 5v1.5H9z"/>',
    github: '<path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.4 5.4 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4M9 18c-4.51 2-5-2-7-2"/>',
    play: '<path d="M7 4.5v15l12-7.5z"/>', pause: '<path d="M8 5v14M16 5v14" stroke-width="3"/>', stop: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>', undo: '<path d="M8 5 4 9l4 4M4 9h10a6 6 0 0 1 0 12h-3"/>', redo: '<path d="m16 5 4 4-4 4M20 9H10a6 6 0 0 0 0 12h3"/>', minus: '<path d="M5 12h14"/>', fit: '<path d="M4 6v12M20 6v12M7 12h10M10 9l-3 3 3 3M14 9l3 3-3 3"/>', select: '<path d="M8 4H5v16h3M16 4h3v16h-3M10 12h4"/>', gear: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>', vol: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11"/>', cut: '<circle cx="6" cy="6.5" r="2.5"/><circle cx="6" cy="17.5" r="2.5"/><path d="M8.2 8 20 17M8.2 16 20 7"/>', check: '<path d="m5 12.5 4.5 4.5L19 7"/>', reset: '<path d="M4 12a8 8 0 1 0 2.5-5.8L4 8.5M4 4v4.5h4.5"/>', split: '<path d="M12 3v18M8 8l-4 4 4 4M16 8l4 4-4 4"/>', swap: '<path d="M4 8h15l-4-4M20 16H5l4 4"/>', wand: '<path d="m5 19 9.5-9.5M17 3v4M15 5h4M19.5 10v3M18 11.5h3M10 3.5v2.5M8.7 4.7h2.6"/>', save: '<path d="M5 4h11l4 4v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5zM8 4v5h7V4M8 20v-6h8v6"/>', sleep: '<path d="M4 9v6h4l5 4V5L8 9zM17 9l4 6M21 9l-4 6"/>', note: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M9 12h6M9 16h4"/>', code: '<path d="m8.5 7-5 5 5 5M15.5 7l5 5-5 5"/>',
  };
  const icon = (n, s = 18) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${IC[n] || ''}</svg>`;
  const h = (tag, at, ...kids) => {
    const [t, ...c] = tag.split('.'), e = document.createElement(t); if (c.length) e.className = c.join(' ');
    for (const k in at || {}) { const v = at[k]; if (v == null || v === false) continue; if (k === 'html') e.innerHTML = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k in e && typeof v !== 'string') e[k] = v; else e.setAttribute(k, v === true ? '' : v); }
    e.append(...kids.flat().filter(x => x != null && x !== false)); return e;
  };
  let lang = 'pl'; const L = (pl, en) => lang === 'en' ? en : pl;

  /* ---- kolory ---- */
  const rgb = x => { x = x.replace('#', ''); if (x.length === 3) x = [...x].map(c => c + c).join(''); return [0, 2, 4].map(i => parseInt(x.slice(i, i + 2), 16)); };
  const hex = c => '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
  const lum = x => { const f = v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4, c = rgb(x); return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
  const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
  const mix = (a, b, k) => { const p = rgb(a), q = rgb(b); return hex(p.map((v, i) => v + (q[i] - v) * k)); };
  const onAccent = ac => contrast(ac, '#ffffff') >= 3.4 ? '#ffffff' : '#141414';
  /** Odcień akcentu na linie i napisy, czytelny na podanych tłach. */
  const readable = (ac, bgs, min = 4.5) => { const to = lum(bgs[0]) > .3 ? '#000000' : '#ffffff'; for (let k = 0; k <= 1; k += .04) { const x = mix(ac, to, k); if (bgs.every(b => contrast(x, b) >= min)) return x; } return to; };
  const isHex = x => /^#[0-9a-f]{6}$/i.test(x || '');
  /** Najbliższy kolor wspólnej palety (dla ustawień zapisanych przez starsze wersje). */
  const nearest = x => { if (!isHex(x)) return PALETTE[0][0]; const hs = v => { const [r, g, b] = rgb(v), M = Math.max(r, g, b), d = M - Math.min(r, g, b); return [d ? (M === r ? (g - b) / d + 6 : M === g ? (b - r) / d + 2 : (r - g) / d + 4) % 6 * 60 : 0, M ? d / M : 0]; }, q = hs(x); if (q[1] < .3) return '#7a7f87'; const ds = p => { const a = Math.abs(hs(p)[0] - q[0]); return Math.min(a, 360 - a); }; return PALETTE.slice(0, -1).map(p => p[0]).sort((a, b) => ds(a) - ds(b))[0]; };
  const media = matchMedia('(prefers-color-scheme: light)');
  const resolve = t => t === 'system' ? (media.matches ? 'light' : 'dark') : PREVIEW[t] ? t : 'dark';
  let cur = null;
  /** Ustawia motyw i akcent. after() po każdej zmianie, także gdy Windows przełączy jasny/ciemny. */
  function apply({ theme, accent, after }) {
    cur = { theme, accent, after }; const r = document.documentElement, id = resolve(theme), ac = isHex(accent) ? accent : PALETTE[0][0];
    r.dataset.theme = id; accentVars(ac); if (after) after(id);
  }
  function accentVars(ac) {
    const r = document.documentElement, cs = getComputedStyle(r), bg = ['--b-bg1', '--b-bg2'].map(k => cs.getPropertyValue(k).trim()), on = onAccent(ac);
    r.style.setProperty('--b-ac', ac); r.style.setProperty('--b-on', on); r.style.setProperty('--b-acl', readable(ac, bg)); r.dataset.on = on === '#ffffff' ? 'light' : 'dark';
  }
  media.addEventListener('change', () => { if (cur && cur.theme === 'system') apply(cur); });

  /* ---- klocki ustawień ---- */
  const row = (label, ctl, desc) => { const e = h('div.b-row', null, h('div.b-lab', null, label, desc && h('small', null, desc)), h('div.b-ctl', null, ctl)), i = e.querySelectorAll('.b-ctl input:not([type=color]), .b-ctl select'); if (i.length === 1 && !i[0].getAttribute('aria-label')) i[0].setAttribute('aria-label', label); return e; };
  const sw = (on, fn) => { const e = h('input.b-sw', { type: 'checkbox', role: 'switch', onchange: () => fn(e.checked) }); e.checked = !!on; return e; };
  const select = (opts, value, fn) => { const e = h('select.b-sel', { onchange: () => fn(opts.find(o => String(o[0]) === e.value)[0]) }, opts.map(o => h('option', { value: String(o[0]) }, o[1]))); e.value = String(value); return e; };
  const range = ({ min, max, step = 1, value, fmt = v => v, fn }) => { const o = h('output', null, String(fmt(value))), e = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), oninput: () => { o.textContent = fmt(+e.value); fn(+e.value); } }); e.value = value; return h('div.b-rng', null, e, o); };
  const button = (label, fn, cls = '') => h('button.b-btn' + (cls && '.' + cls), { type: 'button', onclick: fn }, label);
  const input = (value, fn, at) => { const e = h('input.b-in', { type: 'text', spellcheck: 'false', ...at, onchange: () => fn(e.value, e) }); e.value = value; return e; };
  const themes = (ids, value, fn) => { const box = h('div.b-themes'), paint = () => box.replaceChildren(...ids.map(id => { const p = PREVIEW[resolve(id)], q = id === 'system' ? PREVIEW.light : p, d = id === 'system' ? PREVIEW.dark : p; return h('button.b-th' + (id === value ? '.on' : ''), { type: 'button', 'aria-pressed': String(id === value), onclick: () => { value = id; paint(); fn(id); } }, h('span.b-pv', { 'aria-hidden': 'true' }, h('i', { style: 'background:' + d[0] }), h('span', { style: 'background:' + q[1] }, h('b', { style: 'width:80%;background:' + q[2] }), h('b', { style: 'width:55%;background:' + q[3] }))), L(...THEMES[id])); })); paint(); return box; };
  const accents = (value, fn) => { const box = h('div.b-accs'), set = v => { value = v; paint(); fn(v); }, paint = () => { const own = isHex(value) && !PALETTE.some(p => p[0] === value), c = h('input', { type: 'color', title: L('Własny kolor', 'Custom color'), 'aria-label': L('Własny kolor', 'Custom color'), onchange: () => set(c.value) }); c.value = isHex(value) ? value : PALETTE[0][0]; box.replaceChildren(...PALETTE.map(p => h('button' + (p[0] === value ? '.on' : ''), { type: 'button', title: L(p[1], p[2]), 'aria-label': L(p[1], p[2]), 'aria-pressed': String(p[0] === value), style: 'background:' + p[0], onclick: () => set(p[0]) })), h('label' + (own ? '.on' : ''), null, c)); }; paint(); return box; };
  const look = ({ ids = ['system', 'dark', 'black', 'light'], theme, accent, lang: lg, onTheme, onAccent, onLang }) => [h('h3', null, L('Motyw', 'Theme')), themes(ids, theme, onTheme), row(L('Kolor akcentu', 'Accent color'), accents(accent, onAccent)), onLang && row(L('Język', 'Language'), select([['pl', 'Polski'], ['en', 'English']], lg, onLang))];
  /** Czy wersja a jest nowsza niż b ("v1.10.0" > "1.9.2"). */
  const newer = (a, b) => { const n = v => (String(v).match(/\d+(\.\d+)*/) || ['0'])[0].split('.').map(Number); a = n(a); b = n(b); for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0); return false; };
  /** „Sprawdź aktualizacje”: pyta GitHuba o najnowsze wydanie dopiero po kliknięciu; gdy jest nowsze, staje się linkiem (openRepo). */
  const update = (repo, version, openRepo) => {
    let state = 'idle';
    const set = (s, text) => { state = s; b.textContent = text; b.classList.toggle('off', s === 'busy' || s === 'latest'); b.setAttribute('aria-disabled', s === 'busy' || s === 'latest'); };
    const b = h('button.b-link.b-upd', { type: 'button', 'aria-live': 'polite', onclick: async () => {
      if (state === 'found') return openRepo();
      if (state === 'busy' || state === 'latest') return;
      set('busy', L('Sprawdzam…', 'Checking…'));
      try {
        const r = await fetch('https://api.github.com/repos/Exoriem/' + repo + '/releases/latest', { cache: 'no-store', signal: AbortSignal.timeout(10000) }), tag = r.ok && (await r.json()).tag_name;
        if (!tag) throw new Error('HTTP ' + r.status);
        if (newer(tag, version)) set('found', L('Dostępna aktualizacja do ', 'Update available: ') + 'v' + tag.replace(/^v/i, ''));
        else set('latest', L('Używasz najnowszej wersji', 'You are using the latest version'));
      } catch { set('failed', L('Nie udało się sprawdzić. Spróbuj ponownie', 'Could not check. Try again')); }
    } }, L('Sprawdź aktualizacje', 'Check for updates'));
    return b;
  };
  const about = ({ logo, name, version, text, built, open, openRepo, extra }) => h('div.b-about', null, h('img', { src: logo, alt: '', draggable: 'false' }), h('h2', null, name), h('div.b-ver', null, L('Wersja', 'Version') + ' ' + version), update(name, version, openRepo), h('p', null, text), h('div.b-card', null, h('div', null, L('Twórca: ', 'Created by: '), h('b', null, 'Exoriem')), h('button.b-link', { type: 'button', onclick: open }, h('span', { html: icon('github', 18), style: 'display:flex' }), 'https://github.com/Exoriem')), h('small', null, built, extra));
  /** Panel ustawień do wstawienia w okno modalne programu. pages: [{id, icon, label, build}] */
  function settings({ pages, page, onOk, onCancel, onReset, onPage }) {
    const title = h('h2'), body = h('div.b-body', { tabindex: '-1' }), nav = h('nav.b-nav'), x = h('button.b-x', { type: 'button', title: L('Anuluj', 'Cancel'), 'aria-label': L('Anuluj', 'Cancel'), html: icon('x', 18), onclick: () => onCancel() });
    const el = h('div.b-set', { role: 'dialog', tabindex: '-1', 'aria-modal': 'true', 'aria-label': L('Ustawienia', 'Settings') }, nav, h('div.b-main', null, h('div.b-head', null, title, x), body, h('div.b-foot', null, onReset && button(L('Przywróć domyślne', 'Restore defaults'), () => onReset(), 'ghost'), button(L('Anuluj', 'Cancel'), () => onCancel()), button('OK', () => onOk(), 'primary'))));
    if (!onReset) el.querySelector('.b-foot').style.justifyContent = 'flex-end';
    const show = id => { const p = pages.find(q => q.id === id) || pages[0], same = p.id === page; page = p.id; const top = same ? body.scrollTop : 0; title.textContent = p.label; body.replaceChildren(...[p.build()].flat(3).filter(Boolean)); body.scrollTop = top; nav.replaceChildren(...pages.map(q => h('button' + (q === p ? '.on' : ''), { type: 'button', 'data-page': q.id, 'aria-current': q === p ? 'page' : null, onclick: () => { show(q.id); nav.querySelector('.on').focus(); } }, h('span', { html: icon(q.icon, 17), style: 'display:flex' }), q.label))); if (onPage) onPage(page); };
    show(page); return { el, show, refresh: () => show(page), get page() { return page; } };
  }
  /** Ekran startowy. cards: [{icon, label, key, fn, id}], recent: [{icon, name, path, time, missing, open, remove, menu}] */
  function start({ logo, name, tagline, back, cards, drop, recentTitle, recentEmpty, recent }) {
    const list = h('div.b-rec'), el = h('div.b-start', null, h('div.b-sh', null, h('img', { src: logo, alt: '', draggable: 'false' }), h('div', null, h('h1', null, name), h('p', null, tagline)), back && button(back[0], back[1])), h('div.b-cards', null, cards.map(c => h('button.b-cd', { type: 'button', id: c.id, onclick: c.fn }, h('span', { html: icon(c.icon, 25), style: 'display:flex' }), h('b', null, c.label), h('small', null, c.key || '')))), h('div.b-drop', null, drop.split('**').map((s, i) => i % 2 ? h('b', null, s) : s)), h('h4', null, recentTitle), list);
    const setRecent = r => list.replaceChildren(...(r.length ? r.map(q => h('div.b-rr' + (q.missing ? '.missing' : ''), { title: q.path, oncontextmenu: q.menu && (e => { e.preventDefault(); q.menu(e); }) }, h('button.b-ro', { type: 'button', onclick: q.open }, h('span', { html: icon(q.icon, 16), style: 'display:flex;flex:none' }), h('b', { translate: 'no' }, q.name), h('span', null, q.dir || ''), h('time', null, q.time || '')), q.remove && h('button.b-rx', { type: 'button', title: L('Usuń z listy', 'Remove from list'), 'aria-label': L('Usuń z listy', 'Remove from list'), html: icon('x', 14), onclick: q.remove }))) : [h('p', null, recentEmpty)]));
    setRecent(recent || []); return { el, setRecent };
  }
  const when = ms => { const d = new Date(ms), day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime(), n = Math.round((day(new Date()) - day(d)) / 864e5), loc = lang === 'pl' ? 'pl-PL' : 'en-GB'; return n === 0 || n === 1 ? (n ? L('wczoraj', 'yesterday') : L('dzisiaj', 'today')) + ', ' + d.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString(loc, { day: 'numeric', month: 'short', year: 'numeric' }); };
  globalThis.Brand = { PALETTE, THEMES, icon, h, L, contrast, mix, onAccent, readable, nearest, isHex, resolve, apply, accentVars, row, sw, select, range, button, input, themes, accents, look, about, settings, start, when, setLang: l => { lang = l; }, get dark() { return document.documentElement.dataset.theme !== 'light'; } };
})();
