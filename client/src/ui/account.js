import { createAgentKeys, mcpLink, maskLink } from './agent.js';
import { PLAY_TEXT as TEXT } from './play-text.js';

const PROVIDERS = { x: 'X', github: 'GitHub', google: 'Google' };
// The play screen asks the account about the link it shows. An answer this
// young is taken as it stands; COPY and SHOW wait no longer than VOUCH_MS for a new one.
const FRESH_MS = 15000, VOUCH_MS = 3000;
// Whether the clipboard takes text that is still on its way (a promise in a
// ClipboardItem): Safari and current Chromium do. Turned off for the visit if it fails.
let lateClipboard = typeof ClipboardItem === 'function';

export function accountError(error) {
  const code = error?.data?.error || error;
  if (code === 'signup_full') return 'Signup full';
  if (error?.status === 429) return error.retryAfter ? `Wait ${error.retryAfter} s` : 'Wait';
  const labels = {
    bad_credentials: 'Wrong', name_taken: 'Taken', callsign_reserved: 'Reserved', name_reserved: 'Reserved', short_password: 'Short', storage_full: 'Full',
    bad_name: 'Bad callsign', bad_input: 'Invalid', auth_required: 'Sign in',
    bad_code: 'Expired', bad_state: 'Expired', denied: 'Denied', busy: 'Busy',
    bad_return: 'Invalid', no_provider: 'Unavailable', provider_off: 'Unavailable',
    provider_failed: 'Unavailable', identity_taken: 'Identity taken', provider_linked: 'Already linked',
    agent_key: 'Agent key', key_limit: 'Key limit', no_key: 'Key gone',
    last_sign_in: 'Last sign-in', conflict: 'Try again',
  };
  if (Object.hasOwn(labels, code)) return labels[code];
  // an answer the table does not know is still an answer: only no answer is OFFLINE
  if (error?.status === 503) return 'Busy';
  return error?.status ? 'Refused' : 'Offline';
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** A paragraph of the play screen's own text: **words** between asterisks are set bold. */
function paragraph(text) {
  const node = element('p', 'play-text');
  text.split('**').forEach((part, i) => node.append(i % 2 ? element('strong', '', part) : part));
  return node;
}

function field(label, type, autocomplete) {
  const input = element('input', 'field');
  input.type = type;
  input.name = type === 'password' ? 'password' : 'username';
  input.placeholder = label;
  input.setAttribute('aria-label', label);
  input.autocomplete = autocomplete;
  input.required = true;
  input.spellcheck = false;
  return input;
}

export function createAccountForm({ session, root, layers, hud }) {
  let screen = null;
  let closeAccount = null;
  let dismiss = null;
  const agentKeys = createAgentKeys(session);
  const refresh = () => {
    hud.account(session.player?.name || 'Sign in');
    closeAccount?.();
  };
  session.onChange(refresh);
  refresh();

  function show({ returnTo, onClose, provider, error, linked, play }) {
    if (screen) return false;
    const spectator = session.spectator;
    const claiming = session.legacy;
    let viewing = !spectator && !provider;
    const opener = document.activeElement;
    const view = screen = element('div', 'login');
    view.tabIndex = -1;
    const form = element('form');
    form.noValidate = true;
    const title = element('h1');
    title.tabIndex = -1;
    const status = element('div', 'account-status dim', error ? accountError(error) : linked ? 'Linked' : '');
    status.setAttribute('role', 'status');
    status.hidden = !status.textContent;
    const row = element('div', 'row');
    const providers = element('div', 'row account-providers');
    providers.hidden = true;
    const recovery = element('div', 'account-status dim', 'No recovery');
    const details = element('div', 'account-details');
    let busy = false;
    let available = [];
    let mode = 'main';
    let submitAction = null;
    // a sign-up on its way to the server: the form stays until it is answered,
    // or the new player would be signed in without ever meeting the play screen
    let holding = false;
    let leavePlay = null;

    function close() {
      if (screen !== view || holding) return;
      leavePlay?.();
      document.removeEventListener('keydown', escape, true);
      view.remove();
      screen = closeAccount = dismiss = null;
      layers.inert = hud.el.inert = false;
      hud.show(true);
      root.classList.remove('login-open', 'login-read');
      onClose();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    }

    function escape(ev) {
      if (ev.key !== 'Escape') return;
      ev.preventDefault();
      ev.stopPropagation();
      close();
    }

    function button(label, action, style = '') {
      const node = element('button', 'btn' + (style ? ' ' + style : ''), label);
      node.type = action ? 'button' : 'submit';
      if (action) node.onclick = action;
      return node;
    }

    function setStatus(text) {
      status.textContent = text;
      status.hidden = !text;
    }

    function withFields(action, ...fields) {
      const empty = fields.find((input) => input.type === 'password' ? !input.value : !input.value.trim());
      if (empty) { setStatus(empty.getAttribute('aria-label')); empty.focus(); }
      else action();
    }

    async function run(action, complete = close, hold = false) {
      if (busy) return;
      busy = true;
      holding = hold;
      setStatus('');
      form.setAttribute('aria-busy', 'true');
      for (const b of form.querySelectorAll('button')) b.disabled = true;
      // every button is off while the answer is out: past a second, say so
      let waited = false;
      const slow = setTimeout(() => { waited = true; setStatus('Wait'); }, 1000);
      try {
        const result = await action();
        holding = false;
        if (waited) setStatus('');
        if (screen === view) complete(result);
      }
      // a request that ran out of time was not refused, and the server may yet be there
      catch (err) { setStatus(err?.name === 'TimeoutError' ? 'Try again' : accountError(err)); }
      finally {
        clearTimeout(slow);
        busy = holding = false;
        form.removeAttribute('aria-busy');
        for (const b of form.querySelectorAll('button')) b.disabled = false;
      }
    }

    function renderProviders() {
      providers.replaceChildren();
      if (mode !== 'main' || provider) { providers.hidden = true; return; }
      const linkedProviders = session.account?.providers ?? [];
      if (viewing) for (const { provider: id } of linkedProviders) {
        const name = PROVIDERS[id] ?? id;
        providers.append(button(`Unlink ${name}`, () => run(async () => {
          await session.del('/api/auth/identities/' + encodeURIComponent(id));
          await session.refresh();
        }, renderProviders)));
      }
      for (const { id, on } of available) {
        if (!on || !Object.hasOwn(PROVIDERS, id) || linkedProviders.some((p) => p.provider === id)) continue;
        providers.append(button(viewing ? `Link ${PROVIDERS[id]}` : PROVIDERS[id], () => run(
          () => session.startProvider(id, returnTo, viewing),
          ({ url }) => { location.href = url; },
        )));
      }
      for (const b of providers.children) b.disabled = busy;
      providers.hidden = !providers.childElementCount;
    }

    function layout(...fields) {
      const playing = mode === 'play';
      if (!playing) leavePlay?.();
      view.classList.toggle('play', playing);
      root.classList.toggle('login-read', playing || mode === 'keys');
      title.className = viewing && !playing ? 'account-name' : '';
      title.textContent = playing ? TEXT.title : viewing ? session.player?.name : provider ? PROVIDERS[provider.provider] : 'Ad Futurum';
      form.replaceChildren(title, ...fields, row, details, status, providers);
    }

    function showPassword() {
      mode = claiming ? 'main' : 'password';
      if (!claiming) setStatus('');
      row.replaceChildren();
      details.replaceChildren();
      const user = field('Callsign', 'text', 'username');
      user.value = session.player?.name ?? '';
      user.hidden = true;
      user.tabIndex = -1;
      user.required = false;
      const current = !claiming && session.account?.password ? field('Current password', 'password', 'current-password') : null;
      const password = field('Password', 'password', 'new-password');
      password.placeholder = 'Password 10+';
      if (current) password.name = 'new_password';
      row.append(button(current ? 'Change password' : 'Set password', null, 'primary'), button('Back', claiming ? close : summary));
      submitAction = () => withFields(() => run(() => session.setPassword(password.value, current?.value)),
        ...[current, password].filter(Boolean));
      layout(...[user, current, password].filter(Boolean));
      renderProviders();
      if (!claiming) (current ?? password).focus();
    }

    function showKeys(back = summary) {
      mode = 'keys';
      submitAction = null;
      setStatus('');
      row.replaceChildren(button('Back', () => back()));
      details.replaceChildren();
      for (const key of session.keys) {
        const item = element('div', 'row');
        // two parts, so that a long label gives way before the end of the key, which tells it apart
        const name = element('span', 'dim key-name');
        if (key.hint) name.append(element('span', '', key.label), element('span', '', '…' + key.hint));
        else name.textContent = 'Legacy';
        item.append(name,
          button('Revoke', () => run(async () => {
            await session.revokeKey(key.id);
            await session.refresh();
          }, () => showKeys(back))));
        details.append(item);
      }
      if (!session.keys.length) setStatus('No keys');
      layout();
      renderProviders();
      row.firstChild.focus();
    }

    function summary() {
      if (mode !== 'main') setStatus('');
      mode = 'main';
      submitAction = null;
      row.replaceChildren(button('Password', () => {
        if (session.account) showPassword();
        else run(async () => { if (!await session.refresh()) throw new Error('Account unavailable'); }, showPassword);
      }), button('Sign out', () => run(() => session.logout())),
        button('Back', close));
      links();
      layout();
      renderProviders();
    }

    function links() {
      const more = element('div', 'row even');
      more.append(button(TEXT.open, () => showPlay()));
      if (session.account) more.append(button('Keys', () => showKeys()));
      details.replaceChildren(more);
    }

    // The play screen: what the game is, and the one link an agent needs. The
    // link holds the key, so it is drawn masked and never put in an attribute.
    function showPlay() {
      leavePlay?.();
      mode = 'play';
      submitAction = null;
      setStatus('');
      details.replaceChildren();
      const link = element('div', 'row play-link');
      const note = element('p', 'play-text dim');
      // the whole link, where the clipboard is refused: empty and out of sight until SHOW is tapped
      const whole = element('textarea', 'play-full num');
      whole.readOnly = true;
      whole.spellcheck = false;
      whole.hidden = true;
      whole.setAttribute('aria-label', TEXT.heading);
      const keys = button(TEXT.keys, async () => {
        await session.refresh();
        if (link.isConnected) showKeys(showPlay);
      });
      // `confirmed`: when the account last answered for the link on screen; `asked`: when it was last asked
      let shown = null, timer = 0, check = null, again = false, confirmed = 0, asked = 0;
      const within = (at) => { const age = Date.now() - at; return age >= 0 && age < FRESH_MS; };

      const word = (text) => {
        const node = element('span', 'play-state dim', text);
        node.setAttribute('role', 'status');
        return node;
      };

      /** What stands in the link's row; `full` is the link it offers, if any. */
      function put(full, ...nodes) {
        const held = link.contains(document.activeElement) || document.activeElement === whole;
        shown = full;
        clearTimeout(timer);
        whole.value = '';
        whole.hidden = true;
        link.replaceChildren(...nodes);
        if (held && link.isConnected) (link.querySelector('button') ?? title).focus({ preventScroll: true });
      }

      async function load(make) {
        put(null);
        link.setAttribute('aria-busy', 'true');
        note.textContent = '';
        let result;
        try { result = await agentKeys.load(make); } catch (err) { result = { error: err }; }
        if (!link.isConnected) return;
        link.removeAttribute('aria-busy');
        const { saved, error: refused } = result;
        const limit = refused?.data?.error === 'key_limit';
        keys.classList.toggle('primary', limit);
        if (saved) {
          // the list this came with is the account's answer for it
          confirmed = asked = Date.now();
          drawLink(mcpLink(saved));
        } else {
          // no link to show: say why, and leave a way on (a new link, another try, the keys list)
          if (refused) link.append(element('span', 'play-mask dim', accountError(refused)));
          if (!limit) link.append(button(refused ? TEXT.retry : TEXT.create, () => load(refused ? make || result.tried === true : true), 'primary'));
          note.textContent = limit ? TEXT.limit : refused ? '' : TEXT.absent;
        }
      }

      // The link on screen may have been revoked or replaced somewhere else
      // (another tab, another device). The account is asked again when that
      // could have happened unseen: a dead link does not stay here. One check
      // is out at a time, and whoever asks meanwhile shares its answer.
      // `sure`: something did change, so an answer already on its way is not enough.
      function recheck(sure) {
        if (check) { again ||= !!sure; return check; }
        check = (async () => { do { again = false; await ask(); } while (again); })().catch(() => {}).finally(() => { check = null; });
        return check;
      }

      async function ask() {
        const full = shown;
        if (!full) return;
        asked = Date.now();
        let result;
        try { result = await agentKeys.load(false, true); } catch (err) { result = { error: err }; }
        if (!link.isConnected || shown !== full) return;
        // No list (the server away, a 429) with no word of what this device
        // holds, or a session that changed: nothing was learned, and the link stays.
        if (result.error ? !('saved' in result) : !result.keys) return;
        const now = result.saved ? mcpLink(result.saved) : null;
        // still the account's, or no answer came and this device holds what it held
        if (now === full) { if (!result.error) confirmed = Date.now(); return; }
        if (result.error) void load(false);
        else if (now) {
          confirmed = Date.now();
          drawLink(now);
          note.textContent = TEXT.replaced + ' ' + TEXT.note;
        } else {
          put(null, word(TEXT.revoked), button(TEXT.create, () => load(true), 'primary'));
          note.textContent = TEXT.gone;
        }
      }

      /** The account's word on the link shown, for as long as COPY or SHOW may wait. A dead link is off the screen when this ends; no word in time is not a no. */
      const vouch = () => Promise.race([recheck(), new Promise((done) => setTimeout(done, VOUCH_MS))]);

      function drawLink(full) {
        const mask = element('span', 'play-mask num', maskLink(full));
        const copy = button(TEXT.copy, async () => {
          let copied = false, vouched = false;
          if (!within(confirmed) && lateClipboard && navigator.clipboard?.write) {
            // The account's last word is old, so it is asked before the link
            // reaches the clipboard. The write starts inside the tap all the
            // same (a clipboard call after a wait is no longer the player's
            // own): its text is a promise, kept only if the link is still shown.
            vouched = true;
            const text = vouch().then(() => {
              if (shown !== full) throw new DOMException('The link is gone', 'AbortError');
              return new Blob([full], { type: 'text/plain' });
            });
            text.catch(() => {});
            try {
              await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })]);
              copied = true;
            } catch {
              // refused because the link died: the screen says so already
              if (shown !== full) return;
              // this clipboard takes no promise: as before from here on, copy first and ask after
              lateClipboard = false;
            }
          }
          if (!copied) {
            // copied first, inside the tap
            try { await navigator.clipboard.writeText(full); copied = true; } catch { /* no clipboard: SHOW */ }
          }
          if (shown !== full) return;
          if (copied) {
            copy.textContent = TEXT.copied;
            clearTimeout(timer);
            timer = setTimeout(() => { copy.textContent = TEXT.copy; }, 1600);
          } else {
            // no clipboard here (an old phone, a refused permission): the link
            // stays masked, and SHOW puts the whole of it under the warning
            let asking = false;
            const show = button(TEXT.show, async () => {
              if (asking) return;
              // the same question as COPY's, before the whole link is on the screen
              const old = whole.hidden && !within(confirmed);
              if (old) {
                asking = true;
                await vouch();
                asking = false;
                if (shown !== full || !whole.hidden) return;
              }
              whole.hidden = !whole.hidden;
              whole.value = whole.hidden ? '' : full;
              show.textContent = whole.hidden ? TEXT.show : TEXT.hide;
              if (whole.hidden) return;
              whole.style.height = '';
              whole.style.height = whole.scrollHeight + 'px';
              whole.focus();
              whole.select();
              if (!old) void recheck();
            }, 'primary');
            put(full, mask, word(TEXT.failed), show);
          }
          if (!vouched) void recheck();
        }, 'primary');
        put(full, mask, copy);
        note.textContent = TEXT.note;
      }

      const entry = 'adf.agent.' + session.player?.id;
      // what this device holds now, read here: only a change is worth a question to the account
      const held = () => {
        try { const saved = JSON.parse(localStorage.getItem(entry)); return saved ? mcpLink(saved) : null; } catch { return undefined; }
      };
      const onStorage = (ev) => { if ((ev.key === entry || ev.key === null) && shown && held() !== shown) void recheck(true); };
      // focus and visibility come in bursts: one question in FRESH_MS is enough
      const onReturn = () => { if (!document.hidden && !within(asked)) void recheck(); };
      window.addEventListener('storage', onStorage);
      window.addEventListener('focus', onReturn);
      document.addEventListener('visibilitychange', onReturn);
      leavePlay = () => {
        leavePlay = null;
        window.removeEventListener('storage', onStorage);
        window.removeEventListener('focus', onReturn);
        document.removeEventListener('visibilitychange', onReturn);
        put(null);
      };

      row.replaceChildren(button(TEXT.done, close), keys);
      layout(element('h2', 'play-heading', TEXT.heading), link, note, whole, ...TEXT.about.map(paragraph));
      view.scrollTop = 0;
      title.focus({ preventScroll: true });
      void load(false);
    }

    // a new account goes on to the play screen; from here this is its account view
    function welcome() {
      if (session.spectator) { close(); return; }
      viewing = true;
      follow();
      showPlay();
    }

    function follow() {
      closeAccount = () => { if (session.spectator || (claiming && !session.legacy)) close(); };
    }

    if (spectator || provider) {
      const name = field('Callsign', 'text', 'username');
      name.value = provider?.suggest || '';
      name.autocapitalize = 'none';
      if (provider) {
        row.append(button('Create', null, 'primary'));
        submitAction = () => withFields(() => run(() => session.finishProvider(provider.code, name.value), welcome, true), name);
        layout(name);
      } else {
        const password = field('Password', 'password', 'current-password');
        password.placeholder = 'Password 10+';
        const enter = button('Enter', null, 'primary');
        const create = button('Create');
        row.append(enter, create);
        for (const [b, hint] of [[enter, 'current-password'], [create, 'new-password']]) {
          b.addEventListener('focus', () => { password.autocomplete = hint; });
          b.addEventListener('pointerdown', () => { password.autocomplete = hint; });
        }
        // A sign-up that got no answer may have made the account all the same.
        // Its callsign and password are kept, so that the same CREATE again,
        // told the callsign is taken, can find out whether it took it itself.
        let unsure = null;
        const signup = async (who) => {
          try {
            const made = await session.signup(who.name, who.password);
            unsure = null;
            return made;
          }
          catch (err) {
            if (!err?.status || err.status >= 500) unsure = who;
            else if (err.data?.error === 'name_taken' && unsure?.name === who.name && unsure.password === who.password) {
              unsure = null;
              // one sign-in with the same two: if it opens, this is the account that sign-up made
              try { return await session.login(who.name, who.password); } catch { /* somebody else's: Taken */ }
            }
            throw err;
          }
        };
        submitAction = (submitter) => {
          const creating = submitter === create;
          password.autocomplete = creating ? 'new-password' : 'current-password';
          const who = { name: name.value, password: password.value };
          withFields(() => run(() => (creating ? signup(who) : session.login(who.name, who.password)),
            creating ? () => { password.value = ''; welcome(); } : close, creating), name, password);
        };
        details.append(recovery);
        layout(name, password);
      }
      row.append(button('Spectate', close));
    } else if (play) showPlay();
    else if (claiming) showPassword();
    else summary();
    if (viewing) follow();
    form.onsubmit = (ev) => { ev.preventDefault(); submitAction?.(ev.submitter); };
    form.addEventListener('input', () => setStatus(''));
    document.addEventListener('keydown', escape, true);

    view.append(form);
    root.append(view);
    layers.inert = hud.el.inert = true;
    hud.show(false);
    root.classList.add('login-open');
    (mode === 'play' ? title : view).focus({ preventScroll: true });
    dismiss = close;

    if (!provider) {
      session.providers().then(({ providers: enabled }) => {
        if (screen !== view) return;
        available = enabled;
        renderProviders();
      }).catch(() => {});
    }
    if (viewing) session.refresh().then(() => {
      if (screen !== view) return;
      if (!claiming && mode === 'main') links();
      renderProviders();
    });
    return true;
  }

  /** Take the open screen away, if there is one and it may go (main.js: the route changed under it). */
  return { show, close: () => dismiss?.() };
}
