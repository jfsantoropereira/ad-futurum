// The only chrome in the game. Scenes describe what to show; the HUD decides
// how it looks, so every screen stays consistent. See docs/STYLE.md.
//
// hud.set({
//   theme: 'dark' | 'light',            // light = dark ink, for bright scenes
//   back: '#/space' | () => {},         // optional
//   crumb: ['MARS', 'JEZERO'],          // where you are
//   sub: '09:22',                       // one short line under the crumb
//   stats: [['MASS', '726 kg'], ...],   // bottom left, max 5 rows
//   actions: [{ label: 'TEST', primary: true, onClick }]  // bottom right, max 4
// })
// On a narrow screen the corners can meet. Then the leading actions move up
// to a second row on the right, and if that is not enough the stats move up
// above the actions. A wide screen never changes.
// hud.theme('light'|'dark') switch ink colour without touching anything else
// hud.stat(label, value)   update one stat value cheaply (per frame is fine)
// hud.sub(text)            update the sub line cheaply
// hud.hint(text, ms)       brief centred hint, fades by itself

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

export function createHud(root, { onAccount, onBack, onProving }) {
  const hud = el('div', 'hud');
  const tl = el('div', 'tl'), tr = el('div', 'tr'), bl = el('div', 'bl'), br = el('div', 'br'), hint = el('div', 'hint');
  const up = el('div', 'br up');
  hud.append(tl, tr, bl, up, br, hint);
  root.append(hud);
  const proving = onProving ? el('button', 'btn quiet', 'PROVING') : null;
  if (proving) {
    proving.onclick = () => onProving();
    tr.append(proving);
  }
  const account = el('button', 'btn quiet');
  account.onclick = () => onAccount();
  tr.append(account);
  let subEl = null; const statEls = new Map(); let hintTimer = 0;
  let buttons = [];

  const GAP = 12;
  const meet = () => {
    if (!bl.childElementCount || !br.childElementCount) return false;
    const a = bl.getBoundingClientRect();
    return [br, up].some((row) => {
      if (!row.childElementCount) return false;
      const b = row.getBoundingClientRect();
      return a.right + GAP > b.left && a.bottom > b.top;
    });
  };
  /** Lays out the bottom corners so stats and actions never overlap. */
  function fit() {
    hud.classList.remove('stack');
    hint.style.bottom = '';
    up.replaceChildren(); br.replaceChildren(...buttons);
    if (!meet()) return;
    let moved = false;
    while (br.childElementCount > 1) {
      up.append(br.firstElementChild);
      if (!meet()) { moved = true; break; }
    }
    if (!moved) {
      br.replaceChildren(...buttons); up.replaceChildren();
      hud.style.setProperty('--br-h', br.offsetHeight + 'px');
      hud.classList.add('stack');
    }
    // the centred hint sits above whatever now reaches highest
    const top = Math.min(bl.getBoundingClientRect().top, (up.childElementCount ? up : br).getBoundingClientRect().top);
    hint.style.bottom = `${hud.getBoundingClientRect().bottom - top + 16}px`;
  }
  addEventListener('resize', fit);
  document.fonts?.ready.then(fit);

  return {
    el: hud,
    account(text) { account.textContent = text; },
    provingActive(active) { if (proving) proving.hidden = !!active; },
    set(cfg = {}) {
      document.body.classList.toggle('theme-light', cfg.theme === 'light');
      tl.replaceChildren(); bl.replaceChildren(); br.replaceChildren(); statEls.clear(); subEl = null;
      if (cfg.back) {
        const b = el('button', 'btn quiet back', '‹');
        b.setAttribute('aria-label', 'Back');
        b.onclick = () => (typeof cfg.back === 'function' ? cfg.back() : onBack(cfg.back));
        tl.append(b);
      }
      if (cfg.crumb?.length) {
        const c = el('div', 'crumb');
        c.append(el('b', null, cfg.crumb.join(' / ')));
        subEl = el('span', 'num', cfg.sub ?? ''); c.append(subEl);
        tl.append(c);
      }
      for (const [k, v] of (cfg.stats || []).slice(0, 5)) {
        const row = el('div', 'stat'); const val = el('span', 'num', v);
        row.append(el('i', null, k), val); bl.append(row); statEls.set(k, val);
      }
      buttons = (cfg.actions || []).slice(0, 4).map((a) => {
        const b = el('button', 'btn' + (a.primary ? ' primary' : ''), a.label);
        if (a.disabled) b.disabled = true;
        b.onclick = a.onClick;
        return b;
      });
      fit();
    },
    theme(name) { document.body.classList.toggle('theme-light', name === 'light'); },
    stat(label, value) {
      const e = statEls.get(label);
      if (!e || e.textContent === value) return;
      const resized = value.length !== e.textContent.length;
      e.textContent = value;
      if (resized && buttons.length) fit();
    },
    sub(text) { if (subEl && subEl.textContent !== text) subEl.textContent = text; },
    hint(text, ms = 2600) {
      hint.textContent = text; hint.classList.add('on');
      clearTimeout(hintTimer); hintTimer = setTimeout(() => hint.classList.remove('on'), ms);
    },
    show(v) { hud.style.opacity = v ? 1 : 0; },
  };
}
