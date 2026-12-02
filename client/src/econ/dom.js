// The few DOM pieces the economy screens are made of: hairline tables, a
// label over a row, fields and buttons from ui/style.css. No panels.

/** h('div.a.b', { onclick }, child, 'text', [more]) */
export function h(spec, attrs, ...children) {
  const [tag, ...classes] = spec.split('.');
  const e = document.createElement(tag || 'div');
  if (classes.length) e.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) { children.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(e.dataset, v);
    else if (k in e && typeof v !== 'string') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  append(e, children);
  return e;
}
function append(e, children) {
  for (const c of children.flat(Infinity)) if (c != null && c !== false) e.append(c instanceof Node ? c : String(c));
}

/**
 * A hairline table. cols: [{ label, num? }] (num: right-aligned figures).
 * rows: [{ cells: [...], onclick?, mark? }] or plain arrays. Empty rows: one dim dash.
 */
export function table(cols, rows, { empty = '—' } = {}) {
  const head = h('tr', cols.map((c) => h('th' + (c.num ? '.n' : ''), h('span', c.label))));
  const body = rows.length ? rows.map((r) => {
    const row = Array.isArray(r) ? { cells: r } : r;
    if (row.span) return h('tr.more', h('td', { colSpan: row.span }, row.cells));
    return h('tr' + (row.onclick ? '.tap' : '') + (row.mark ? '.mark' : ''), row.onclick ? { onclick: row.onclick } : null,
      row.cells.map((v, i) => h('td' + (cols[i]?.num ? '.n.num' : ''), typeof v === 'string' ? h('span', v) : v)));
  }) : [h('tr', h('td.dim', { colSpan: cols.length }, h('span', empty)))];
  return h('table.econ-t', h('thead', head), h('tbody', body));
}

/** A small label over what follows. */
export const label = (text, ...right) => h('div.econ-label', h('span', text), ...right);

export function button(text, onclick, { primary = false, disabled = false } = {}) {
  return h('button.btn' + (primary ? '.primary' : ''), { type: 'button', onclick, disabled }, text);
}

/** A field that takes joules ("1.5 GJ") or a count. */
export const field = (placeholder, value = '', { mode = 'text' } = {}) =>
  h('input.field', { placeholder, value, inputMode: mode, autocomplete: 'off', spellcheck: false });

export function select(options, value) {
  const s = h('select.field.econ-select');
  for (const [v, text] of options) s.append(h('option', { value: v, selected: v === value }, text));
  return s;
}

// The server's refusals (docs/API.md) in a few plain words, beside the button that met them.
const WORDS = {
  insufficient_balance: 'NOT ENOUGH BALANCE', payment_too_small: 'AT LEAST 1 MJ', self_transfer: 'THAT IS YOURS',
  no_plot: 'NEEDS A PLOT HERE', wrong_site: 'ANOTHER SITE', not_owner: 'NOT YOURS', not_recipient: 'NOT FOR YOU',
  reserved_owner: 'NOT FOR SALE', founder_only: 'WATCH ONLY', auth_required: 'SIGN IN FIRST', throttled: 'BUSY, TRY SOON',
  rate_limit: 'TOO FAST, TRY SOON', read_budget: 'TOO FAST, TRY SOON', overloaded: 'SERVER BUSY', no_entry: 'CANNOT GO THERE',
  asset_promised: 'ALREADY PROMISED', offer_expired: 'ENDED', offer_limit: 'TOO MANY POSTED', contract_active: 'IN USE',
  bad_contract_action: 'NOT NOW', design_not_found: 'NO SUCH DESIGN', wrong_design: 'WRONG DESIGN', sell_with_plot: 'SELLS WITH ITS PLOT',
  not_a_bank: 'NOT A BANK', not_a_bin: 'NOT A BIN', gift_exists: 'ALREADY OFFERED', gift_limit: 'TOO MANY GIFTS',
  gift_expired: 'ENDED', not_a_plot: 'NOT A PLOT', market_unavailable: 'MARKET CLOSED', not_found: 'GONE',
  bad_input: 'CHECK THE FIGURES', not_fabricator: 'NOT A FABRICATOR', no_room: 'NO ROOM', design_too_large: 'TOO LARGE',
  program_limit: 'TOO MANY AT WORK', no_computer: 'NO COMPUTER', no_link: 'NO LINK', blocked: 'BLOCKED', no_path: 'NO WAY THERE',
  stale_session: 'SIGNED OUT', no_exit: 'NO WAY OUT', dump_full: 'NOWHERE TO TIP', nothing_to_dig: 'NOTHING LEFT TO DIG',
  dig_blocked: 'DIGGING BLOCKED', no_receiver: 'NOBODY TOOK IT', charger_empty: 'NO POWER', build_queue: 'WAITING FOR POWER',
  invalid_design: 'DESIGN NO LONGER PASSES', no_soil: 'NO SOIL', planning: 'PLANNING',
  grid_off: 'THE GRID IS OFF', link_too_small: 'AT LEAST 1 MJ', redemption_too_small: 'AT LEAST 1 MJ', redemption_active: 'ALREADY PULLING',
  nothing_owed: 'NOTHING OWED', no_generation: 'NO SPARE POWER', not_grid_endpoint: 'NOT ON THE GRID', books_error: 'BOOKS CHECK FAILED',
  over_cap: 'OVER THE 100 GJ CAP',
};
export function refusal(err, words = {}) {
  if (err?.missing) return 'NOT YET';
  const code = String(err?.data?.error || err?.message || 'refused');
  if (code.startsWith('set ')) return code.toUpperCase();
  return words[code] ?? WORDS[code] ?? code.replace(/_/g, ' ').toUpperCase();
}

/**
 * A write: runs fn on tap, shows the answer in a word beside the button
 * (DONE, or the server's refusal code in its own words), and calls then().
 */
export function act(text, fn, { primary = false, then, words } = {}) {
  const note = h('span.econ-note.dim');
  const b = h('button.btn' + (primary ? '.primary' : ''), { type: 'button' }, text);
  b.onclick = async (e) => {
    e.stopPropagation();
    b.disabled = true; note.textContent = '';
    try {
      const out = await fn();
      if (out === false) return;
      note.textContent = 'DONE';
      then?.(out);
    } catch (err) {
      note.textContent = refusal(err, words);
    } finally {
      b.disabled = false;
      // (Said to the page too, for tools/screens/writes.mjs: the row may be drawn again before the word can be read.)
      document.dispatchEvent(new CustomEvent('econ-answer', { detail: { label: text, answer: note.textContent } }));
    }
  };
  return h('span.econ-act', b, note);
}
