import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { currentRuntime } from '../cf/context.js';

const dir = process.env.DATA_DIR || './data';
const file = path.join(dir, 'store.json');
let cachedSecret, cachedKey;
function encryptionKey() {
  const secret = currentRuntime()?.env.APP_SECRET || process.env.APP_SECRET || 'development-only-secret';
  if (secret !== cachedSecret) { cachedKey = crypto.scryptSync(secret, 'site-points-hub', 32); cachedSecret = secret; }
  return cachedKey;
}

const blank = () => ({ accounts: [], runs: [], tags: [], pollTags: [], priceWatch: { initialized: false, leaders: {}, alerts: [] } });

export function readStore() {
  const runtime = currentRuntime();
  if (runtime) {
    const rows = runtime.sql.exec('SELECT value FROM hub_state ORDER BY id').toArray();
    return rows.length ? JSON.parse(rows.map(row => row.value).join('')) : blank();
  }
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(file)) return blank();
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return blank(); }
}

export function writeStore(data) {
  const runtime = currentRuntime();
  if (runtime) {
    // Chunk the original JSON store below SQLite DO's per-row size limit.
    // Keep surrogate pairs together when SQLite encodes each chunk as UTF-8.
    const json = JSON.stringify(data);
    runtime.transactionSync(() => {
      runtime.sql.exec('DELETE FROM hub_state');
      for (let offset = 0, id = 1; offset < json.length; id++) {
        let end = Math.min(offset + 65536, json.length);
        const last = json.charCodeAt(end - 1);
        if (end < json.length && last >= 0xd800 && last <= 0xdbff) end--;
        runtime.sql.exec('INSERT INTO hub_state (id, value) VALUES (?, ?)', id, json.slice(offset, end));
        offset = end;
      }
    });
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

export function mutateStore(mutator) {
  const data = readStore();
  const result = mutator(data);
  writeStore(data);
  return result;
}

export function encrypt(value = '') {
  if (!value) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map(x => x.toString('base64url')).join('.');
}

export function decrypt(value = '') {
  if (!value) return '';
  const [iv, tag, body] = value.split('.').map(x => Buffer.from(x, 'base64url'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}
