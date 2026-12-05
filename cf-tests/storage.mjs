import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { withRuntime } from '../cf/context.js';
import { initializeSql } from '../cf/scheduler.js';
import { readStore, writeStore, encrypt, decrypt, mutateStore } from '../src/store.js';

const db = new DatabaseSync(':memory:');
const sql = { exec(query, ...values) {
  const statement = db.prepare(query);
  const rows = statement.columns().length ? statement.all(...values) : (statement.run(...values), []);
  return { toArray: () => rows };
} };
const runtime = { sql, env: { APP_SECRET: 'storage-test-secret-with-at-least-32-characters' }, waitUntil() {}, transactionSync(fn) {
  db.exec('BEGIN');
  try { const value = fn(); db.exec('COMMIT'); return value; } catch (error) { db.exec('ROLLBACK'); throw error; }
} };
initializeSql(sql);
let checks = 0;
function check(value, message) { assert.ok(value, message); checks++; console.log(`PASS ${message}`); }
try {
  withRuntime(runtime, () => {
    check(readStore().accounts.length === 0, 'SQLite store preserves upstream blank schema');
    const ciphertext = encrypt('test-only-credential');
    check(ciphertext !== 'test-only-credential' && decrypt(ciphertext) === 'test-only-credential', 'upstream AES-GCM credential format round-trips');
    // Force a surrogate pair across the naive 64K boundary, then exceed 2 MiB.
    const start = JSON.stringify({ payload: '' }).indexOf('""') + 1;
    const expected = { payload: 'x'.repeat(65535 - start) + '🌟' + '中文🧩'.repeat(230000), accounts: [], runs: [] };
    writeStore(expected);
    assert.deepEqual(readStore(), expected);
    check(true, 'multi-megabyte Chinese/emoji data survives chunked SQLite storage');
    check(sql.exec('SELECT COUNT(*) AS n FROM hub_state').toArray()[0].n > 1, 'large original JSON store is split into bounded rows');
    const failing = { ...runtime, sql: { exec(query, ...args) {
      if (query.startsWith('INSERT INTO hub_state') && args[0] === 2) throw new Error('simulated write failure');
      return sql.exec(query, ...args);
    } } };
    assert.throws(() => withRuntime(failing, () => writeStore({ payload: 'z'.repeat(200000) })), /simulated write failure/);
    assert.deepEqual(readStore(), expected);
    check(true, 'failed multi-row writes roll back without losing the existing store');
    writeStore({ accounts: [], runs: [] });
    mutateStore(data => data.accounts.push({ id: 'test' }));
    check(readStore().accounts[0].id === 'test' && sql.exec('SELECT COUNT(*) AS n FROM hub_state').toArray()[0].n === 1, 'small writes remove obsolete chunks and retain mutateStore behavior');
  });
  console.log(`Storage checks passed: ${checks}`);
} finally { db.close(); }
