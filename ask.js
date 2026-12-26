'use strict';
// Questions from the main process, shown in the app's own style instead of a system message box.
// q = { id, title, detail, icon, buttons: [{ id, text, kind }], focus, cancel }
const Ask = (() => {
  const modal = $('askModal'), box = $('askButtons');
  const queue = [];
  let now = null, before = null;
  const buttons = () => [...box.children];

  function next() {
    now = queue.shift() || null;
    modal.classList.toggle('hidden', !now);
    if (!now) { if (before?.isConnected) before.focus(); before = null; return; }
    before ??= document.activeElement;
    $('askIcon').innerHTML = Brand.icon(now.icon || 'info', 22);
    $('askTitle').textContent = now.title;
    $('askDetail').textContent = now.detail || '';
    $('askDetail').classList.toggle('hidden', !now.detail);
    box.replaceChildren(...now.buttons.map((b) => {
      const el = document.createElement('button');
      el.className = 'btn ' + (b.kind || ''); el.textContent = b.text; el.dataset.id = b.id;
      el.onclick = () => answer(b.id);
      return el;
    }));
    buttons().find((b) => b.dataset.id === now.focus)?.focus({ focusVisible: true });
  }
  function answer(id) {
    if (!now) return;
    window.api.askAnswer(now.id, id);
    next();
  }

  // while a question is open no key reaches the program behind it
  window.addEventListener('keydown', (e) => {
    if (!now) return;
    e.stopImmediatePropagation();
    if (e.key === 'Escape') { e.preventDefault(); answer(now.cancel); return; }
    const all = buttons(), at = all.indexOf(document.activeElement);
    const step = e.key === 'Tab' ? (e.shiftKey ? -1 : 1) : e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (step) { e.preventDefault(); all[(at + step + all.length) % all.length].focus({ focusVisible: true }); }
    else if (at < 0 || !['Enter', ' '].includes(e.key) || e.repeat) e.preventDefault();
  }, true);
  modal.addEventListener('mousedown', (e) => { if (!e.target.closest('button')) e.preventDefault(); });   // keep the focus
  for (const type of ['dragover', 'drop']) window.addEventListener(type, (e) => { if (now) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);

  window.api.onAsk((q) => { window.api.askSeen(q.id); queue.push(q); if (!now) next(); });
  window.api.onAskDrop((id) => {
    const i = queue.findIndex((q) => q.id === id);
    if (i >= 0) queue.splice(i, 1);
    if (now?.id === id) next();
  });
  return { get open() { return !!now; } };
})();
