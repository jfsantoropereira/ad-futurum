import { performance } from 'node:perf_hooks';

export function slowSchedulerSteps({ now = () => performance.now(), log = console.warn } = {}) {
  const last = new Map();
  return (kind, site, duration) => {
    if (duration <= 20) return;
    const key = kind + ':' + site;
    const time = now(), previous = last.get(key);
    if (previous && time - previous.time < 10000) {
      previous.skipped++;
      return;
    }
    log('world: slow scheduler step', { kind, site, duration_ms: Math.round(duration * 10) / 10,
      suppressed: previous?.skipped ?? 0 });
    last.set(key, { time, skipped: 0 });
  };
}
