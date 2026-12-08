// The ship's manifest as the server last confirmed it, and the single road
// every cargo write takes (docs/API.md, ship manifest).
//
// - Writes are relative ("add one", "take one away") and go one at a time in
//   tap order, so two quick taps are two copies and nothing the server holds
//   is ever overwritten from an old picture.
// - Every manifest has a version. A response or a read older than the one on
//   screen is dropped, so a slow answer cannot roll the ship back.
// - After a failed or uncertain write, or a lost event stream, the manifest
//   is read again before the next write is sent. A failed read changes
//   nothing on screen: the last confirmed manifest stays.
const version = (m) => (Number.isInteger(m?.version) ? m.version : -1);
const valid = (m) => !!m && typeof m === 'object' && Array.isArray(m.items);

export function createCargo(api, { onChange }) {
  let shown = null;          // last confirmed manifest
  let requiredVersion = -1;
  let stale = true;          // a read is owed before the next write
  let reading = null;        // the read in flight, if any
  let readId = 0;            // bumped when a read in flight can no longer clear `stale`
  let tail = Promise.resolve();
  let queued = 0;
  let epoch = 0;             // bumped by reset(): answers for an older ship or player are dropped

  function accept(m, e = epoch) {
    if (e !== epoch || !valid(m)) return false;
    const prevSalvo = shown?.ship?.salvo ?? 1;
    const nextSalvo = m.ship?.salvo ?? 1;
    const shipChanged = Boolean(shown?.ship?.id && m.ship?.id && m.ship.id !== shown.ship.id);
    const newerSalvo = Boolean(shown && (nextSalvo > prevSalvo || (nextSalvo === prevSalvo && shipChanged)));
    if (shown && !newerSalvo) {
      if (nextSalvo < prevSalvo) return false;
      if (version(m) < version(shown)) return false;
      if (version(m) === version(shown) && m.ship?.site === shown.ship?.site) return false;
    }
    if (newerSalvo) requiredVersion = version(m);
    shown = m;
    onChange(m);
    return true;
  }

  function readResult() {
    if (reading) return reading;
    const id = ++readId, e = epoch;
    const p = (async () => {
      let m;
      try { m = await api().manifest(); } catch (error) { return { error }; }
      if (e !== epoch || !valid(m)) return { current: false };
      if (id === readId) accept(m, e);
      const current = Math.max(version(m), version(shown)) >= requiredVersion;
      if (id === readId) stale = !current;
      return { current };
    })();
    reading = p;
    p.finally(() => { if (reading === p) reading = null; });
    return p;
  }

  const read = () => readResult().then(({ current }) => !!current);

  function markStale() { stale = true; readId++; reading = null; }

  /**
   * Queue one write. send() performs the request and resolves to a manifest.
   * Resolves to { ok, manifest, prior } or { ok: false, error, refused,
   * landed, offline, login }: refused means the server answered no (nothing
   * changed); landed means the answer was lost but the ship moved on.
   */
  function write(send) {
    const e = epoch;
    queued++;
    const run = tail.then(async () => {
      if (e !== epoch) return { ok: false, dropped: true };
      while (stale) {
        const { current, error } = await readResult();
        if (error?.status === 401) return { ok: false, login: true, error };
        if (e !== epoch) return { ok: false, dropped: true };
        if (!current) return { ok: false, offline: true };
      }
      const prior = shown;
      try {
        const m = await send();
        if (e !== epoch) return { ok: false, dropped: true };
        if (!valid(m)) throw new Error('bad answer');
        accept(m, e);
        return { ok: true, manifest: m, prior };
      } catch (error) {
        const status = error?.status ?? 0;
        if (status === 401) return { ok: false, login: true, error };
        if (e !== epoch) return { ok: false, dropped: true };
        const refused = status >= 400 && status < 500;
        markStale();
        await read();
        return { ok: false, error, refused, landed: !refused && version(shown) > version(prior), offline: !refused && stale, prior };
      }
    }).finally(() => { queued--; });
    tail = run.catch(() => {});
    return run;
  }

  return {
    get shown() { return shown; },
    get stale() { return stale; },
    get busy() { return queued > 0; },
    read,
    write,
    /** The event stream dropped or came back: what it missed is unknown. */
    lost: markStale,
    /** A manifest event: read when it is newer than what is shown (or carries no version). */
    heard(v) {
      if (Number.isInteger(v) && v <= version(shown)) return;
      if (Number.isInteger(v)) requiredVersion = Math.max(v, requiredVersion);
      markStale();
      return read();
    },
    /** Another player: forget everything, including queued writes. */
    reset() { epoch++; shown = null; requiredVersion = -1; markStale(); tail = Promise.resolve(); },
  };
}
