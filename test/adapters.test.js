import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sph-adapters-'));
process.env.APP_SECRET = 'test-secret-for-adapters';

const upstream = new Map(Object.entries({
  '/api/status': { status: 200, body: { success: true, data: { system_name: '糖糕站', version: 'v1', quota_per_unit: 500000 } } },
  '/api/user/self': { status: 200, body: { success: true, data: { id: 42, username: 'tanggao', quota: 1000000, used_quota: 0 } } },
  '/api/user/checkin': { status: 200, body: { success: true, message: '签到成功' } },
  '/api/user': { status: 200, body: { data: { points: 120 } } },
  '/api/checkin': { status: 200, body: { success: true, message: '签到成功' } }
}));

const realFetch = globalThis.fetch;
let requiredAuth = null;
const recordedRequests = [];
globalThis.fetch = async (input, init = {}) => {
  const pathname = new URL(String(input instanceof Request ? input.url : input)).pathname;
  recordedRequests.push({ url: String(input), headers: new Headers(init.headers), method: init.method });
  if (requiredAuth && pathname.startsWith('/api/user/')) {
    const headers = new Headers(init.headers);
    const allowed = headers.get('new-api-user') === '42' && (requiredAuth.type === 'bearer'
      ? headers.get('authorization') === `Bearer ${requiredAuth.credential}` && (requiredAuth.browserCookie ? headers.get('cookie') === requiredAuth.browserCookie : !headers.has('cookie'))
      : headers.get('cookie') === requiredAuth.credential && !headers.has('authorization'));
    if (!allowed) return new Response(JSON.stringify({ success: false, message: 'Invalid authentication headers' }), { status: 401 });
  }
  const hit = upstream.get(pathname) || { status: 404, body: { message: 'Not Found' } };
  return { ok: hit.status < 400, status: hit.status, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(hit.body) };
};

const { runAccount } = await import('../src/runner.js');
const { mutateStore } = await import('../src/store.js');
const { encrypt } = await import('../src/store.js');
const newApi = (await import('../adapters/new-api.js')).default;
const genericJson = (await import('../adapters/generic-json.js')).default;
const { createAdapterContext } = await import('../adapters/context.js');

mutateStore(db => {
  db.accounts.push(
    { id: 'legacy-newapi', name: '旧版 New API 账号', baseUrl: 'https://example.com', panelType: 'newapi', userId: '42', credential: encrypt('session=legacy-cookie'), tags: ['常用'], enabled: true },
    { id: 'legacy-generic', name: '旧版自定义账号', baseUrl: 'https://example.com', panelType: 'generic', authType: 'cookie', balancePath: '/api/user', balanceField: 'data.points', balanceDivisor: '1', checkinPath: '/api/checkin', checkinMethod: 'POST', credential: encrypt('session=legacy-generic'), tags: ['备用'], enabled: true }
  );
});

test('New API adapter context preserves same-origin browser session alongside Bearer', async () => {
  const browserCookie = 'acw_tc=fixture-context-clearance';
  const browserUserAgent = 'Fixture Context Browser/1.0';
  const account = { baseUrl: 'https://example.com', panelType: 'newapi', authType: 'bearer', authTypeVerified: true, userId: '42', credential: encrypt('fixture-context-token'), browserCookie: encrypt(browserCookie), browserUserAgent };
  requiredAuth = { type: 'bearer', credential: 'fixture-context-token', browserCookie };
  recordedRequests.length = 0;
  try {
    const ctx = createAdapterContext(account);
    assert.equal((await newApi.getBalance(ctx, account)).balance, '$2.00');
    assert.equal((await newApi.checkin(ctx)).status, 'ok');
    assert.ok(recordedRequests.every(request => request.headers.get('cookie') === browserCookie && request.headers.get('user-agent') === browserUserAgent));
    assert.ok(recordedRequests.filter(request => new URL(request.url).pathname === '/api/status').every(request => !request.headers.has('authorization')));
    await ctx.fetchJson('https://example.net/public', { auth: false });
    const foreign = recordedRequests.at(-1);
    assert.equal(foreign.headers.has('cookie'), false);
    assert.equal(foreign.headers.has('authorization'), false);
    assert.notEqual(foreign.headers.get('user-agent'), browserUserAgent);
  } finally { requiredAuth = null; }
});

test('legacy newapi accounts run through the new-api adapter without migration', async () => {
  const account = await runAccount('legacy-newapi', 'poll');
  assert.equal(account.lastStatus, 'ok');
  assert.equal(account.balance, '$2.00');
  assert.equal(account.balanceRaw, 1000000);
  assert.equal(account.adapterId, 'new-api');
  assert.equal(account.detectedType, 'newapi');
});

test('legacy generic accounts keep their balance field and divisor semantics', async () => {
  const account = await runAccount('legacy-generic', 'poll');
  assert.equal(account.lastStatus, 'ok');
  assert.equal(account.balance, '120.00');
  assert.equal(account.balanceRaw, 120);
  assert.equal(account.adapterId, 'generic-json');
});

test('check-in still classifies business results through the adapter path', async () => {
  const account = await runAccount('legacy-newapi', 'checkin');
  assert.equal(account.lastCheckinStatus, 'ok');
  assert.equal(account.lastCheckinMessage, '签到成功');
  upstream.set('/api/user/checkin', { status: 200, body: { success: false, message: '今日已签到' } });
  try {
    const again = await runAccount('legacy-newapi', 'checkin');
    assert.equal(again.lastCheckinStatus, 'already');
  } finally {
    upstream.set('/api/user/checkin', { status: 200, body: { success: true, message: '签到成功' } });
  }
});

test('run failures carry a failure kind instead of a bare error', async () => {
  upstream.set('/api/user/self', { status: 401, body: { success: false, message: '无权进行此操作，未登录' } });
  try {
    const account = await runAccount('legacy-newapi', 'poll');
    assert.equal(account.lastStatus, 'error');
    assert.equal(account.lastErrorKind, 'auth_expired');
  } finally {
    upstream.set('/api/user/self', { status: 200, body: { success: true, data: { id: 42, username: 'tanggao', quota: 1000000, used_quota: 0 } } });
  }
});

test('new-api adapter exposes read-only capability probes over the context', async () => {
  const context = createAdapterContext({ baseUrl: 'https://example.com', credential: encrypt('session=x'), authType: 'cookie', userId: '42' });
  const status = await newApi.getCheckinStatus(context);
  assert.equal(status.supported, true);
  const user = await newApi.getUser(context);
  assert.equal(user.id, 42);
  const balance = await newApi.getBalance(context, { currency: 'auto' });
  assert.equal(balance.balance, '$2.00');
});

test('generic-json adapter reads configured fields over the context', async () => {
  const context = createAdapterContext({ baseUrl: 'https://example.com', credential: encrypt('session=x'), authType: 'cookie' });
  const balance = await genericJson.getBalance(context, { balancePath: '/api/user', balanceField: 'data.points', balanceDivisor: '1', currency: 'raw' });
  assert.equal(balance.rawBalance, 120);
  const checkin = await genericJson.checkin(context, { checkinPath: '/api/checkin', checkinMethod: 'POST' });
  assert.deepEqual(checkin, { status: 'ok', message: '签到成功' });
});

test('legacy New API forms mislabeled session Cookies as bearer without breaking existing accounts', async () => {
  requiredAuth = { type: 'cookie', credential: 'session=legacy-hidden-bearer-cookie' };
  mutateStore(db => db.accounts.push({ id: 'legacy-mislabeled', name: '旧表单 Cookie', baseUrl: 'https://example.com', panelType: 'newapi', userId: '42', authType: 'bearer', credential: encrypt(requiredAuth.credential), tags: [], enabled: true }));
  try {
    const poll = await runAccount('legacy-mislabeled', 'poll');
    assert.equal(poll.lastStatus, 'ok', poll.lastError);
    const checked = await runAccount('legacy-mislabeled', 'checkin');
    assert.equal(checked.lastCheckinStatus, 'ok', checked.lastError);
  } finally { requiredAuth = null; }
});

test('New API Bearer credentials preserve JWT and base64 padding and explicit verified modes', async () => {
  try {
    for (const [index, credential] of ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.c2lnbmF0dXJl==', 'ZmFrZS1iYXNlNjQ=', 'session=opaque-verified-access-token'].entries()) {
      requiredAuth = { type: 'bearer', credential };
      const account = { baseUrl: 'https://example.com', userId: '42', authType: 'bearer', authTypeVerified: index === 2, credential: encrypt(credential), currency: 'auto' };
      const result = await newApi.run(createAdapterContext(account), account, 'checkin');
      assert.equal(result.checkin.status, 'ok');
      assert.equal(result.rawBalance, 1000000);
    }
  } finally { requiredAuth = null; }
});

test('New API context balance and check-in include Bearer and the user ID', async () => {
  requiredAuth = { type: 'bearer', credential: 'fixture-context-bearer-token' };
  const context = createAdapterContext({ baseUrl: 'https://example.com', userId: '42', authType: 'bearer', credential: encrypt(requiredAuth.credential) });
  try {
    assert.equal((await newApi.getUser(context)).id, 42);
    assert.equal((await newApi.getBalance(context, { currency: 'auto' })).rawBalance, 1000000);
    assert.equal((await newApi.checkin(context)).status, 'ok');
  } finally { requiredAuth = null; }
});

after(() => { globalThis.fetch = realFetch; });
