// The pause and its extensions are checkpoints in the same transaction as
// the promise dates. Extending an existing pause applies only its new tail.
export function installPromisePauses(db) {
  const move = (from) => `
    UPDATE econ_market SET expires = CASE WHEN expires >= ${from} THEN expires + NEW.end - ${from} ELSE expires END,
      due = CASE WHEN due >= ${from} THEN due + NEW.end - ${from} ELSE due END,
      terms = CASE
        WHEN kind = 'loan' THEN json_set(terms, '$.due', json_extract(terms, '$.due') + NEW.end - ${from})
        WHEN kind = 'rent' AND due >= ${from} THEN json_set(terms, '$.paused_ms', coalesce(json_extract(terms, '$.paused_ms'), 0) + NEW.end - ${from})
        ELSE terms END
      WHERE time <= ${from} AND (expires >= ${from} OR due >= ${from});
    UPDATE econ_gifts SET expires_at = expires_at + NEW.end - ${from}
      WHERE time <= ${from} AND expires_at >= ${from} AND accepted_seq IS NULL;
  `;
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS econ_pause_promises AFTER INSERT ON world_pauses
      WHEN NEW.end > NEW.start BEGIN ${move('NEW.start')} END;
    CREATE TRIGGER IF NOT EXISTS econ_extend_promise_pause AFTER UPDATE OF end ON world_pauses
      WHEN NEW.end > OLD.end BEGIN ${move('OLD.end')} END;
  `);
}
