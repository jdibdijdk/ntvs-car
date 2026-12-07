// Backend de banco para Cloudflare: SQLite do Durable Object (API síncrona, como o node:sqlite).
// Um único Durable Object guarda o banco inteiro, então as transições de corrida seguem atômicas.

/** @param {DurableObjectStorage} storage */
export function createDoBackend(storage) {
  const sql = storage.sql;
  let depth = 0;
  return {
    prepare(text) {
      return {
        get: (...p) => sql.exec(text, ...p).toArray()[0],
        all: (...p) => sql.exec(text, ...p).toArray(),
        run(...p) {
          sql.exec(text, ...p).toArray();
          const m = sql.exec('SELECT changes() AS changes, last_insert_rowid() AS id').one();
          return { changes: m.changes, lastInsertRowid: m.id };
        },
      };
    },
    exec(text) { sql.exec(text).toArray(); },
    tx(fn) {
      if (depth > 0) return fn();
      depth++;
      try { return storage.transactionSync(fn); } finally { depth--; }
    },
    close() {},
  };
}
