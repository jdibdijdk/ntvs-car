// Backend de banco para Node.js (SQLite embutido do Node ≥ 22.13).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openNodeBackend(path) {
  mkdirSync(dirname(path), { recursive: true });
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');

  /** Transação reentrante (BEGIN IMMEDIATE). SQLite síncrono + Node single-thread tornam as transições atômicas. */
  let depth = 0;
  function tx(fn) {
    if (depth > 0) return fn();
    raw.exec('BEGIN IMMEDIATE');
    depth++;
    try {
      const out = fn();
      raw.exec('COMMIT');
      return out;
    } catch (e) {
      raw.exec('ROLLBACK');
      throw e;
    } finally {
      depth--;
    }
  }

  return {
    prepare: (sql) => raw.prepare(sql),
    exec: (sql) => raw.exec(sql),
    tx,
    close: () => raw.close(),
  };
}
