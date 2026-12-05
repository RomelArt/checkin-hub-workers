import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sph-account-auth-'));
process.env.APP_SECRET = 'account-auth-test-secret';
const { createApp } = await import('../src/server.js');
const { decrypt, encrypt, readStore, mutateStore } = await import('../src/store.js');
const { APP_VERSION } = await import('../src/version.js');
const app = createApp({ password: 'fixture-password', sessionSecret: 'fixture-session-secret' });
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'fixture-password' }) });
const cookie = login.headers.get('set-cookie').split(';')[0];
after(() => server.close());
async function save(payload) {
  const response = await fetch(`${base}/api/accounts`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  return { status: response.status, body: await response.json() };
}
const fields = { name: '测试账号', baseUrl: 'https://example.com', panelType: 'newapi', userId: '42' };

test('new panel accounts default to cookie and normalize a copied Cookie header', async () => {
  const response = await save({ ...fields, credential: ' Cookie: session=fixture-cookie ' });
  assert.equal(response.status, 200);
  const account = readStore().accounts.find(account => account.id === response.body.id);
  assert.equal(account.authType, 'cookie');
  assert.equal(decrypt(account.credential), 'session=fixture-cookie');
  assert.equal(account.authTypeVerified, true);
});

test('editing a bearer account without credentials preserves its encrypted login token', async () => {
  const created = await save({ ...fields, authType: 'bearer', credential: 'Authorization: Bearer fixture-login-token' });
  const original = readStore().accounts.find(account => account.id === created.body.id);
  const response = await save({ ...fields, id: original.id, name: '已改名称', credential: '' });
  assert.equal(response.status, 200);
  const account = readStore().accounts.find(account => account.id === original.id);
  assert.equal(account.authType, 'bearer');
  assert.equal(account.credential, original.credential);
  assert.equal(decrypt(account.credential), 'fixture-login-token');
});

test('switching authentication requires a new credential and leaves the previous account intact on failure', async () => {
  const created = await save({ ...fields, authType: 'cookie', credential: 'session=fixture-old-cookie' });
  const original = readStore().accounts.find(account => account.id === created.body.id);
  const rejected = await save({ ...fields, id: original.id, authType: 'bearer', credential: '' });
  assert.equal(rejected.status, 400);
  assert.match(rejected.body.error, /切换认证方式/);
  assert.deepEqual(readStore().accounts.find(account => account.id === original.id), original);
  const accepted = await save({ ...fields, id: original.id, authType: 'bearer', credential: 'Bearer fixture-new-token' });
  assert.equal(accepted.status, 200);
  const changed = readStore().accounts.find(account => account.id === original.id);
  assert.equal(changed.authType, 'bearer');
  assert.equal(decrypt(changed.credential), 'fixture-new-token');
});

test('legacy mislabeled cookies display as cookie and can be saved without replacing the secret', async () => {
  const credential = encrypt('session=fixture-legacy-cookie');
  mutateStore(db => db.accounts.push({ ...fields, id: 'legacy-auth-account', authType: 'bearer', credential }));
  const dashboard = await (await fetch(`${base}/api/dashboard`, { headers: { cookie } })).json();
  const view = dashboard.accounts.find(account => account.id === 'legacy-auth-account');
  assert.equal(view.authType, 'cookie');
  assert.equal('credential' in view, false);
  const response = await save({ ...fields, id: 'legacy-auth-account', authType: 'cookie', credential: '' });
  assert.equal(response.status, 200);
  const account = readStore().accounts.find(account => account.id === 'legacy-auth-account');
  assert.equal(account.authType, 'cookie');
  assert.equal(account.credential, credential);
});

test('health reports a deployable application version without requiring a session', async () => {
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, version: APP_VERSION });
});
