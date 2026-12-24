// A tiny stand-in for Cloudflare D1 over an in-memory SQLite, so the SQL really runs.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export function d1(rows = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  for (const [user, data] of Object.entries(rows)) db.prepare('INSERT INTO state (user, data) VALUES (?, ?)').run(user, data);
  const log = []; // every statement that was prepared
  const statement = (sql, args) => ({
    bind: (...next) => statement(sql, next),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    now: () => db.prepare(sql).run(...args)
  });
  return {
    log,
    prepare: sql => { log.push(sql); return statement(sql, []); },
    batch: async list => {
      db.exec('BEGIN');
      try {
        const out = list.map(s => ({ meta: { changes: Number(s.now().changes) } }));
        db.exec('COMMIT');
        return out;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    dump: () => Object.fromEntries(db.prepare('SELECT user, data FROM state ORDER BY user').all().map(r => [r.user, r.data]))
  };
}
