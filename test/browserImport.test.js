import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sph-import-'));
process.env.APP_SECRET = 'test-secret-for-browser-import';

const upstream = new Map(Object.entries({
  '/api/status': { status: 200, body: { success: true, data: { system_name: '糖糕站', version: 'v1.2.3', quota_per_unit: 500000, quota_display_type: 'USD' } } },
  '/api/user/self': { status: 200, body: { success: true, data: { id: 42, username: 'tanggao', quota: 1625000, used_quota: 0 } } },
  '/api/user/checkin': { status: 404, body: { message: 'Not Found' } }
}));

const realFetch = globalThis.fetch;
const remoteRequests = [];
let requiredAuth = null;
globalThis.fetch = async (input, init = {}) => {
  const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
  const headers = new Headers(init.headers);
  remoteRequests.push({ path, method: init.method || 'GET', headers });
  if (requiredAuth && path.startsWith('/api/user/')) {
    const allowed = headers.get('new-api-user') === '42' && (requiredAuth.type === 'bearer'
      ? headers.get('authorization') === `Bearer ${requiredAuth.credential}` && (requiredAuth.browserCookie ? headers.get('cookie') === requiredAuth.browserCookie : !headers.has('cookie'))
      : headers.get('cookie') === requiredAuth.credential && !headers.has('authorization'));
    if (!allowed) return new Response(JSON.stringify({ success: false, message: 'Invalid authentication headers' }), { status: 401 });
  }
  const hit = upstream.get(path) || { status: 404, body: { message: 'Not Found' } };
  return { ok: hit.status < 400, status: hit.status, headers: new Headers({ 'content-type': hit.contentType || 'application/json' }), text: async () => hit.text ?? JSON.stringify(hit.body) };
};

const { installImportRoutes, rotateImportToken, revokeImportToken, verifyImportedAccount } = await import('../src/browserImport.js');
const { decrypt, encrypt, mutateStore, readStore } = await import('../src/store.js');
const { runAccount } = await import('../src/runner.js');

const app = express();
app.set('trust proxy', 'loopback');
app.use(express.json());
installImportRoutes(app, (_req, _res, next) => next());
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let testClient = 0;
beforeEach(() => { testClient += 1; });
const callApi = async (apiPath, options = {}) => {
  const response = await realFetch(`${base}${apiPath}`, { ...options, headers: { ...options.headers, 'x-forwarded-for': `192.0.2.${testClient}` } });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};

let token = rotateImportToken();
after(() => server.close());
const credential = 'session=MTc0NjcxNTIyNnx6ExampleCookieValueDoNotLog';
const authHeaders = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
const goodPayload = { name: '糖糕站', baseUrl: 'https://example.com', panelType: 'newapi', userId: '42', credential };

test('AgentRouter import verifies only identity and balance, never probes a check-in endpoint or auto-enables login', async () => {
  remoteRequests.length = 0;
  const response = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...goodPayload, baseUrl: 'https://ps.air-outer.com', loginUsername: 'not-imported', loginPassword: 'not-imported', loginRewardEnabled: true }) });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.verification.checkinMode, 'login');
  assert.equal(response.body.verification.checkinSupported, false);
  assert.equal(response.body.autoTagged, false);
  assert.ok(remoteRequests.every(r => r.method === 'GET' && ['/api/status', '/api/user/self'].includes(r.path)));
  const account = readStore().accounts.find(a => a.id === response.body.account.id);
  assert.equal(account.loginPassword, undefined);
  assert.equal(account.loginRewardEnabled, undefined);
  assert.ok(!account.tags.includes('自动签到'));
});

test('import rejects missing and invalid tokens', async () => {
  const missing = await callApi('/api/import/account', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(goodPayload) });
  assert.equal(missing.status, 401);
  const wrong = await callApi('/api/import/account', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer sphimp_wrong' }, body: JSON.stringify(goodPayload) });
  assert.equal(wrong.status, 401);
});

test('creates a verified browser-import account without storing secrets in plaintext', async () => {
  const response = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify(goodPayload) });
  assert.equal(response.status, 200);
  assert.equal(response.body.result, 'created');
  assert.equal(response.body.verification.balance, '$3.25');
  const account = readStore().accounts.find(x => x.baseUrl === 'https://example.com');
  assert.ok(account);
  assert.equal(account.source, 'browser-import');
  assert.notEqual(account.credential, credential);
  assert.match(account.credential, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(account.apiKey, '');
  assert.equal(account.refreshCookie, '');
  assert.equal(account.pricingCookie, '');
  assert.equal(account.balance, '$3.25');
  assert.equal(account.userId, '42');
  assert.equal(account.lastStatus, 'ok');
  // GET 探测返回 404：签到接口应标记为“未确认”，绝不 POST 触发签到
  assert.equal(account.checkinSupported, null);
});

test('ignores fields the browser is not allowed to set', async () => {
  await callApi('/api/import/account', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      ...goodPayload,
      id: 'forged-id',
      apiKey: 'sk-forbidden',
      refreshCookie: 'new_api_refresh=forbidden',
      pricingCookie: 'session=forbidden',
      balancePath: '/etc/passwd',
      inviteUrl: 'https://evil.example',
      enabled: false,
      refreshMode: 'browser',
      secretField: 'nope'
    })
  });
  const account = readStore().accounts.find(x => x.baseUrl === 'https://example.com');
  assert.equal(account.apiKey, '');
  assert.equal(account.refreshCookie, '');
  assert.equal(account.pricingCookie, '');
  assert.equal(account.balancePath, '');
  assert.equal(account.inviteUrl, '');
  assert.equal(account.enabled, true);
  assert.equal(account.refreshMode, 'http');
  assert.equal(account.id, 'forged-id' ? account.id : account.id);
  assert.notEqual(account.id, 'forged-id');
});

test('re-importing the same site and user ID updates instead of duplicating', async () => {
  const before = readStore().accounts.length;
  const response = await callApi('/api/import/account', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ ...goodPayload, name: '糖糕站改名', credential: 'session=rotated-cookie-value' })
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.result, 'updated');
  assert.equal(response.body.existed, true);
  const matches = readStore().accounts.filter(x => x.baseUrl === 'https://example.com');
  assert.equal(matches.length, 1);
  assert.equal(readStore().accounts.length, before);
  assert.equal(matches[0].name, '糖糕站改名');
  assert.equal(matches[0].source, 'browser-import');
});

test('failed verification saves nothing and keeps the existing credential', async () => {
  const account = readStore().accounts.find(x => x.baseUrl === 'https://example.com');
  const previousCredential = account.credential;
  const previousCount = readStore().accounts.length;
  upstream.set('/api/user/self', { status: 401, body: { success: false, message: '无权进行此操作，未登录' } });
  try {
    const response = await callApi('/api/import/account', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ ...goodPayload, credential: 'session=expired-or-invalid-cookie' })
    });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /登录验证失败/);
    assert.equal(readStore().accounts.length, previousCount);
    assert.equal(readStore().accounts.find(x => x.baseUrl === 'https://example.com').credential, previousCredential);
    const serialized = JSON.stringify(response.body) + JSON.stringify(readStore().importRecords);
    assert.ok(!serialized.includes('expired-or-invalid-cookie'));
  } finally {
    upstream.set('/api/user/self', { status: 200, body: { success: true, data: { id: 42, username: 'tanggao', quota: 1625000, used_quota: 0 } } });
  }
});

test('newapi imports without a numeric user id are rejected', async () => {
  const response = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...goodPayload, userId: 'abc' }) });
  assert.equal(response.status, 400);
  assert.match(response.body.error, /用户 ID/);
});

test('import refuses plaintext http targets in production mode', async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const response = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...goodPayload, baseUrl: 'http://example.com' }) });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /HTTPS|内网|无效/);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous;
  }
});

test('import refuses loopback targets even over https', async () => {
  const response = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...goodPayload, baseUrl: 'https://127.0.0.1' }) });
  assert.equal(response.status, 400);
  assert.match(response.body.error, /内网/);
});

test('check endpoint reports existing sites without exposing credentials', async () => {
  const response = await callApi(`/api/import/check?baseUrl=${encodeURIComponent('https://example.com')}&userId=42`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  assert.equal(response.body.exists, true);
  assert.ok(!JSON.stringify(response.body).includes(credential));
});

test('revoked tokens stop working immediately', async () => {
  revokeImportToken();
  const response = await callApi('/api/import/check', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 401);
  const previous = token;
  token = rotateImportToken();
  authHeaders.authorization = `Bearer ${token}`;
  const ok = await callApi('/api/import/check', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(ok.status, 200);
  const old = await callApi('/api/import/check', { headers: { authorization: `Bearer ${previous}` } });
  assert.equal(old.status, 401);
});

test('manual accounts created through the admin API keep working alongside imports', async () => {
  const { mutateStore } = await import('../src/store.js');
  mutateStore(db => {
    db.accounts.push({
      id: 'manual-1', name: '手动站', baseUrl: 'https://manual.example.com', panelType: 'newapi',
      userId: '7', credential: 'encrypted-manual', apiKey: '', refreshCookie: '', pricingCookie: '',
      tags: ['常用'], enabled: true
    });
  });
  const manual = readStore().accounts.find(x => x.id === 'manual-1');
  assert.equal(manual.source, undefined, '手动账号不带 browser-import 来源标记');
  assert.equal(manual.credential, 'encrypted-manual');
  const response = await callApi(`/api/import/check?baseUrl=${encodeURIComponent('https://example.com')}&userId=42`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  assert.equal(response.body.name, '糖糕站改名');
});

test('confirmed checkin support auto-joins the check-in queue with the tag', async () => {
  upstream.set('/api/user/checkin', { status: 200, body: { success: true, message: '签到成功' } });
  const response = await callApi('/api/import/account', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ ...goodPayload, baseUrl: 'https://example.org', name: '可签到站' })
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.autoTagged, true);
  assert.equal(response.body.account.adapterId, 'new-api');
  const db = readStore();
  assert.ok(db.tags.includes('自动签到'), '标签应被自动创建');
  assert.ok(db.pollTags.includes('自动签到'), '标签应默认参与轮询');
  assert.ok(db.accounts.find(x => x.baseUrl === 'https://example.org').tags.includes('自动签到'));
});

test('unconfirmed checkin support never auto-joins the check-in queue', async () => {
  upstream.set('/api/user/checkin', { status: 404, body: { message: 'Not Found' } });
  const response = await callApi('/api/import/account', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ ...goodPayload, baseUrl: 'https://www.example.com', name: '待确认站' })
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.autoTagged, false);
  const account = readStore().accounts.find(x => x.baseUrl === 'https://www.example.com');
  assert.equal(account.tags.includes('自动签到'), false);
  assert.equal(account.checkinSupported, null);
});

test('the auto check-in queue toggle can be turned off and respected', async () => {
  const off = await realFetch(`${base}/api/import/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
  assert.equal(off.status, 200);
  upstream.set('/api/user/checkin', { status: 200, body: { success: true, message: '签到成功' } });
  const response = await callApi('/api/import/account', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ ...goodPayload, baseUrl: 'https://www.example.org', name: '关掉自动签到的站' })
  });
  assert.equal(response.body.autoTagged, false);
  assert.equal(readStore().accounts.find(x => x.baseUrl === 'https://www.example.org').tags.includes('自动签到'), false);
  const settings = await realFetch(`${base}/api/import/settings`);
  assert.equal((await settings.json()).autoCheckinOnImport, false);
});

test('imports record the resolved adapter on the account', () => {
  const legacy = readStore().accounts.find(x => x.baseUrl === 'https://example.com');
  assert.equal(legacy.adapterId, 'new-api');
  assert.equal(legacy.source, 'browser-import');
});

test('Bearer imports retain the authentication mode for verification, balance and check-in', async () => {
  const previousCheckin = upstream.get('/api/user/checkin');
  upstream.set('/api/user/checkin', { status: 200, body: { success: true, message: '签到成功' } });
  requiredAuth = { type: 'bearer', credential: 'fixture-browser-access-token' };
  try {
    for (const adapterId of ['', 'new-api', 'one-api']) {
      remoteRequests.length = 0;
      const response = await callApi('/api/import/account', {
        method: 'POST', headers: authHeaders,
        body: JSON.stringify({ ...goodPayload, baseUrl: 'https://example.net', adapterId, authType: 'bearer', credential: `Authorization: Bearer ${requiredAuth.credential}` })
      });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.verification.checkinSupported, true);
      assert.ok(remoteRequests.every(request => request.method === 'GET'), 'import must remain read-only');
      const account = readStore().accounts.find(x => x.id === response.body.account.id);
      assert.equal(account.authType, 'bearer');
      assert.equal(decrypt(account.credential), requiredAuth.credential);
      assert.ok(!JSON.stringify(readStore()).includes(requiredAuth.credential), 'token must stay encrypted in storage');
      assert.ok(!JSON.stringify(response.body).includes(requiredAuth.credential));
      const polled = await runAccount(account.id, 'poll');
      assert.equal(polled.lastStatus, 'ok', polled.lastError);
      const checked = await runAccount(account.id, 'checkin');
      assert.equal(checked.lastCheckinStatus, 'ok', checked.lastError);
      const authenticated = remoteRequests.filter(request => request.path.startsWith('/api/user/'));
      assert.ok(authenticated.some(request => request.path === '/api/user/checkin' && request.method === 'POST'));
      assert.ok(authenticated.every(request => request.headers.get('authorization') === `Bearer ${requiredAuth.credential}` && request.headers.get('new-api-user') === '42' && !request.headers.has('cookie')));
      assert.ok(remoteRequests.filter(request => request.path === '/api/status').every(request => !request.headers.has('authorization') && !request.headers.has('cookie')));
    }
  } finally {
    requiredAuth = null;
    upstream.set('/api/user/checkin', previousCheckin);
  }
});

test('re-import switches Cookie and Bearer credentials together and defaults to Cookie', async () => {
  let accountId;
  try {
    for (const authType of ['cookie', 'bearer', undefined]) {
      const type = authType || 'cookie';
      requiredAuth = { type, credential: type === 'bearer' ? 'fixture-switched-access-token' : 'session=fixture-switched-cookie' };
      const response = await callApi('/api/import/account', {
        method: 'POST', headers: authHeaders,
        body: JSON.stringify({ ...goodPayload, baseUrl: 'https://www.example.net', authType, credential: requiredAuth.credential })
      });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.result, accountId ? 'updated' : 'created');
      if (accountId) assert.equal(response.body.account.id, accountId);
      accountId = response.body.account.id;
      const account = readStore().accounts.find(x => x.id === accountId);
      assert.equal(account.authType, type);
      assert.equal(decrypt(account.credential), requiredAuth.credential);
      assert.equal((await runAccount(accountId, 'poll')).lastStatus, 'ok');
    }
  } finally { requiredAuth = null; }
});

test('failed Bearer verification preserves the existing credential and authentication mode', async () => {
  const account = readStore().accounts.find(x => x.baseUrl === 'https://www.example.net');
  const previous = { credential: account.credential, authType: account.authType };
  requiredAuth = { type: 'bearer', credential: 'expected-token-not-provided' };
  try {
    const response = await callApi('/api/import/account', {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ ...goodPayload, baseUrl: account.baseUrl, authType: 'bearer', credential: 'fixture-invalid-bearer-token' })
    });
    assert.equal(response.status, 400);
    const saved = readStore().accounts.find(x => x.id === account.id);
    assert.deepEqual({ credential: saved.credential, authType: saved.authType }, previous);
    assert.ok(!JSON.stringify(response.body).includes('fixture-invalid-bearer-token'));
    assert.ok(!JSON.stringify(readStore().importRecords).includes('fixture-invalid-bearer-token'));
  } finally { requiredAuth = null; }
});

test('browser import rejects arbitrary authentication modes before contacting the site', async () => {
  remoteRequests.length = 0;
  const response = await callApi('/api/import/account', {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ ...goodPayload, authType: 'header', headerName: 'x-custom-secret' })
  });
  assert.equal(response.status, 400);
  assert.equal(remoteRequests.length, 0);
});

test('Bearer imports preserve browser Cookie and User-Agent for metadata, verification and later check-in', async () => {
  const previousCheckin = upstream.get('/api/user/checkin');
  upstream.set('/api/user/checkin', { status: 200, body: { success: true, message: '签到成功' } });
  requiredAuth = { type: 'bearer', credential: 'fixture-combined-token', browserCookie: 'acw_tc=fixture-clearance; session=fixture-browser-session' };
  const browserUserAgent = 'Fixture Edge Browser/1.0';
  try {
    for (const adapterId of ['', 'new-api']) {
      remoteRequests.length = 0;
      const response = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...goodPayload, baseUrl: 'https://example.org', adapterId, authType: 'bearer', credential: requiredAuth.credential, browserCookie: requiredAuth.browserCookie, browserUserAgent }) });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.ok(remoteRequests.every(request => request.method === 'GET'));
      const account = readStore().accounts.find(account => account.id === response.body.account.id);
      assert.equal(decrypt(account.browserCookie), requiredAuth.browserCookie);
      assert.equal(account.browserUserAgent, browserUserAgent);
      assert.equal(account.refreshCookie, '');
      assert.ok(!JSON.stringify(readStore()).includes(requiredAuth.browserCookie));
      assert.ok(!JSON.stringify(response.body).includes(account.browserCookie));
      assert.equal((await runAccount(account.id, 'poll')).lastStatus, 'ok');
      assert.equal((await runAccount(account.id, 'checkin')).lastCheckinStatus, 'ok');
      assert.ok(remoteRequests.every(request => request.headers.get('user-agent') === browserUserAgent && request.headers.get('cookie') === requiredAuth.browserCookie));
      assert.ok(remoteRequests.filter(request => request.path === '/api/status').every(request => !request.headers.has('authorization') && !request.headers.has('new-api-user')));
    }
    const previous = readStore().accounts.find(account => account.baseUrl === 'https://example.org');
    const failed = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...goodPayload, baseUrl: previous.baseUrl, authType: 'bearer', credential: 'wrong-fixture-token', browserCookie: 'wrong=fixture' }) });
    assert.equal(failed.status, 400);
    assert.equal(readStore().accounts.find(account => account.id === previous.id).browserCookie, previous.browserCookie);
    requiredAuth = { type: 'cookie', credential: 'session=fixture-replaced-cookie' };
    const replacement = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...goodPayload, baseUrl: previous.baseUrl, credential: requiredAuth.credential }) });
    assert.equal(replacement.status, 200);
    const cleared = readStore().accounts.find(account => account.id === previous.id);
    assert.equal(cleared.browserCookie, '');
    assert.equal(cleared.browserUserAgent, '');
  } finally { requiredAuth = null; upstream.set('/api/user/checkin', previousCheckin); }
});

test('browser import rejects injected headers before upstream requests', async () => {
  remoteRequests.length = 0;
  const response = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...goodPayload, authType: 'bearer', credential: 'fixture-token', browserCookie: 'session=fixture\r\nx-secret: value' }) });
  assert.equal(response.status, 400);
  assert.equal(remoteRequests.length, 0);
  assert.ok(!JSON.stringify(response.body).includes('x-secret'));
});

test('HTML and non-JSON check-in responses never confirm capability or trigger a write', async () => {
  const previous = upstream.get('/api/user/checkin');
  try {
    for (const hit of [{ status: 200, contentType: 'text/html', text: '<html>acw_sc__v2 fixture</html>' }, { status: 403, contentType: 'text/html', text: '<html>challenge-platform fixture</html>' }, { status: 200, text: 'not json' }]) {
      upstream.set('/api/user/checkin', hit);
      remoteRequests.length = 0;
      const result = await verifyImportedAccount({ ...goodPayload, authType: 'cookie', credential: encrypt(credential) });
      assert.equal(result.checkinSupported, null);
      assert.ok(remoteRequests.every(request => request.method === 'GET'));
    }
  } finally { upstream.set('/api/user/checkin', previous); }
});

test('two users on the same normalized site keep separate credentials and update only their own account', async () => {
  const first = readStore().accounts.find(account => account.baseUrl === goodPayload.baseUrl && account.userId === '42');
  const firstSnapshot = structuredClone(first);
  const previousSelf = upstream.get('/api/user/self');
  try {
    upstream.set('/api/user/self', { status: 200, body: { success: true, data: { id: 43, quota: 2500000 } } });
    const secondPayload = { ...goodPayload, baseUrl: 'https://EXAMPLE.COM:443/', userId: '0043', credential: 'session=second-account', name: '糖糕站第二账号' };
    const imported = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify(secondPayload) });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    assert.equal(imported.body.result, 'created');
    assert.notEqual(imported.body.account.id, first.id);
    assert.equal(imported.body.account.userId, '43');
    assert.deepEqual(readStore().accounts.find(account => account.id === first.id), firstSnapshot);
    const second = readStore().accounts.find(account => account.id === imported.body.account.id);
    assert.equal(second.baseUrl, goodPayload.baseUrl);
    assert.equal(decrypt(second.credential), 'session=second-account');
    assert.equal(second.balance, '$5.00');

    for (const [userId, expected] of [['42', first], ['0043', second], ['44', null], ['', null]]) {
      const checked = await callApi(`/api/import/check?baseUrl=${encodeURIComponent('https://EXAMPLE.COM:443/')}&userId=${userId}`, { headers: authHeaders });
      assert.equal(checked.status, 200);
      assert.equal(checked.body.exists, Boolean(expected));
      assert.equal(checked.body.accountId, expected?.id || null);
      assert.equal(checked.body.name, expected?.name || null);
      assert.equal(checked.body.siteAccountCount, 2);
      assert.equal(checked.body.siteExists, true);
      assert.equal(checked.body.conflict, false);
    }
    const rotated = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...secondPayload, credential: 'session=second-account-rotated' }) });
    assert.equal(rotated.body.result, 'updated');
    assert.equal(rotated.body.account.id, second.id);
    assert.deepEqual(readStore().accounts.find(account => account.id === first.id), firstSnapshot);
    assert.equal(decrypt(readStore().accounts.find(account => account.id === second.id).credential), 'session=second-account-rotated');
    upstream.set('/api/user/self', previousSelf);
    const refreshedFirst = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...goodPayload, credential: 'session=first-account-rotated' }) });
    assert.equal(refreshedFirst.body.result, 'updated');
    assert.equal(refreshedFirst.body.account.id, first.id);
    assert.equal(decrypt(readStore().accounts.find(account => account.id === second.id).credential), 'session=second-account-rotated');
    assert.equal(readStore().accounts.filter(account => account.baseUrl === goodPayload.baseUrl).length, 2);
  } finally { upstream.set('/api/user/self', previousSelf); }
});

test('legacy accounts without a user ID are preserved instead of being overwritten', async () => {
  const legacy = { id: 'legacy-without-user-id', baseUrl: 'https://example.com/', name: '历史账号', panelType: 'newapi', credential: encrypt('session=legacy') };
  mutateStore(db => { db.accounts.push(legacy); });
  const previousSelf = upstream.get('/api/user/self');
  try {
    upstream.set('/api/user/self', { status: 200, body: { success: true, data: { id: 44, quota: 500000 } } });
    const response = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...goodPayload, userId: '44', credential: 'session=fourth-account' }) });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.result, 'created');
    assert.notEqual(response.body.account.id, legacy.id);
    assert.deepEqual(readStore().accounts.find(account => account.id === legacy.id), legacy);
  } finally { upstream.set('/api/user/self', previousSelf); }
});

test('generic site conflicts return JSON 409 and preserve the original record', async () => {
  const generic = { id: 'generic-conflict', baseUrl: 'https://EXAMPLE.ORG:443/', name: '自定义站', panelType: 'generic', credential: encrypt('custom-fixture-credential') };
  mutateStore(db => { db.accounts.push(generic); });
  try {
    const before = readStore().accounts;
    const response = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...goodPayload, baseUrl: 'https://example.org' }) });
    assert.equal(response.status, 409);
    assert.equal(response.body.result, 'conflict');
    assert.match(response.body.error, /自定义 JSON API/);
    assert.deepEqual(readStore().accounts, before);
  } finally { mutateStore(db => { db.accounts = db.accounts.filter(account => account.id !== generic.id); }); }
});

test('ambiguous duplicate identities are rejected instead of updating an arbitrary account', async () => {
  const original = readStore().accounts.find(account => account.baseUrl === goodPayload.baseUrl && account.userId === '42');
  mutateStore(db => { db.accounts.push({ ...original, id: 'duplicate-identity' }); });
  try {
    const before = readStore().accounts;
    const check = await callApi(`/api/import/check?baseUrl=${encodeURIComponent(goodPayload.baseUrl)}&userId=42`, { headers: authHeaders });
    assert.equal(check.body.exists, false);
    assert.equal(check.body.conflict, true);
    const response = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify(goodPayload) });
    assert.equal(response.status, 409);
    assert.match(response.body.error, /同一用户 ID/);
    assert.deepEqual(readStore().accounts, before);
  } finally { mutateStore(db => { db.accounts = db.accounts.filter(account => account.id !== 'duplicate-identity'); }); }
});

test('stale browser user ID cannot replace another account even with valid credentials', async () => {
  const before = readStore().accounts;
  for (const adapterId of ['', 'new-api', 'one-api']) {
    const response = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...goodPayload, adapterId, userId: '43' }) });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /登录账号与用户 ID 不一致/);
    assert.deepEqual(readStore().accounts, before);
  }
});

test('malformed IDs and non-root URLs are rejected without silently selecting another identity', async () => {
  for (const change of [{ userId: '4x2' }, { userId: '123456789012345678901' }, { baseUrl: 'https://example.com?account=42' }, { baseUrl: 'https://example.com/#account42' }, { baseUrl: 'https://user@example.com' }]) {
    remoteRequests.length = 0;
    const response = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...goodPayload, ...change }) });
    assert.equal(response.status, 400, JSON.stringify(change));
    assert.equal(remoteRequests.length, 0);
  }
});

test('Sub2API imports verify identity, preserve dollar units, and never probe New API routes', async () => {
  const oldImportSetting = readStore().settings?.autoCheckinOnImport;
  mutateStore(db => { db.settings.autoCheckinOnImport = true; });
  upstream.set('/api/v1/auth/me', { status: 200, body: { code: 0, data: { id: 712, username: 'fixture', balance: 35.35, free_balance: 684.77 } } });
  upstream.set('/api/v1/check-in/status', { status: 200, body: { code: 0, data: { enabled: true, checked_in_today: true, turnstile_required: false, balance: 35.35, free_balance: 684.77 } } });
  const payload = { name: 'Sub2API fixture', baseUrl: 'https://example.com', panelType: 'sub2api', adapterId: 'sub2api', userId: '712', authType: 'bearer', credential: 'fixture-sub2api-import-token', browserCookie: 'unneeded=fixture' };
  remoteRequests.length = 0;
  try {
    const imported = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify(payload) });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    assert.equal(imported.body.account.adapterId, 'sub2api');
    assert.equal(imported.body.autoTagged, true);
    const saved = readStore().accounts.find(a => a.id === imported.body.account.id);
    assert.equal(saved.panelType, 'sub2api');
    assert.equal(saved.quotaPerUnit, 1);
    assert.match(saved.balance, /684\.77/);
    assert.match(saved.balance, /35\.35/);
    assert.ok(Math.abs(saved.balanceRaw - 720.12) < 0.000001);
    assert.notEqual(saved.credential, payload.credential);
    assert.equal(decrypt(saved.browserCookie), '');
    assert.ok(remoteRequests.every(r => r.method === 'GET' && ['/api/v1/auth/me', '/api/v1/check-in/status'].includes(r.path)));
    assert.ok(remoteRequests.every(r => r.headers.get('authorization') === `Bearer ${payload.credential}` && !r.headers.has('cookie') && !r.headers.has('new-api-user')));
    const before = readStore().accounts;
    const wrongIdentity = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...payload, userId: '713' }) });
    assert.equal(wrongIdentity.status, 400);
    assert.deepEqual(readStore().accounts, before);
    const updated = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...payload, name: 'updated' }) });
    assert.equal(updated.body.result, 'updated');
    assert.equal(updated.body.account.id, saved.id);
    assert.equal(readStore().accounts.find(a => a.id === saved.id).quotaPerUnit, 1);
    for (const change of [{ authType: 'cookie' }, { userId: '' }]) {
      const invalid = await callApi('/api/import/account', { method: 'POST', headers: authHeaders, body: JSON.stringify({ ...payload, ...change }) });
      assert.equal(invalid.status, 400);
    }
  } finally {
    upstream.delete('/api/v1/auth/me');
    upstream.delete('/api/v1/check-in/status');
    mutateStore(db => { db.settings.autoCheckinOnImport = oldImportSetting; });
  }
});
