import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns/promises';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sph-login-reward-'));
process.env.APP_SECRET = 'fixture-login-reward-encryption-only';
const { encrypt, decrypt, mutateStore, readStore } = await import('../src/store.js');
const { isLoginRewardSite, loginRewardReady, newApiCheckinPath } = await import('../src/newApiProtocol.js');
const { performLoginReward } = await import('../src/loginReward.js');
const { runAccount, runAll } = await import('../src/runner.js');
const { createAdapterContext } = await import('../adapters/context.js');
const adapter = (await import('../adapters/new-api.js')).default;
const originalFetch = globalThis.fetch;
const originalLookup = dns.lookup;
dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
after(() => { globalThis.fetch = originalFetch; dns.lookup = originalLookup; });

const makeAccount = (changes = {}) => ({
  id: 'login-reward-42', name: '登录奖励夹具', baseUrl: 'https://ps.air-outer.com', panelType: 'newapi', adapterId: 'new-api',
  userId: '42', credential: encrypt('old-bearer-secret'), authType: 'bearer', authTypeVerified: true,
  browserCookie: encrypt('session=old-browser-session'), refreshCookie: encrypt('old-refresh-cookie'),
  loginRewardEnabled: true, loginUsername: 'fixture-user-42', loginPassword: encrypt('fixture-password-42'),
  tags: ['每日签到'], enabled: true, ...changes
});

function setup(respond) {
  const requests = [];
  globalThis.fetch = async (input, init = {}) => {
    const request = { url: new URL(input), method: init.method || 'GET', headers: new Headers(init.headers), redirect: init.redirect, body: init.body ? JSON.parse(init.body) : null };
    requests.push(request);
    if (respond) { const response = await respond(request, requests.length); if (response) return response; }
    if (request.url.pathname === '/api/status') return Response.json({ success: true, data: { turnstile_check: false, quota_per_unit: 500000 } });
    if (request.url.pathname === '/api/user/login') return Response.json({ success: true, data: { id: 42, checked_in: true } }, { headers: { 'set-cookie': 'session=fresh-session-42; HttpOnly; Secure; Path=/' } });
    if (request.url.pathname === '/api/user/self') return Response.json({ success: true, data: { id: 42, quota: 2500000 } });
    throw new Error(`Unexpected fixture path ${request.url.pathname}`);
  };
  return requests;
}

test('login reward scope is restricted to the exact HTTPS root and configured encrypted password', () => {
  for (const url of ['https://ps.air-outer.com', 'https://ps.air-outer.com/']) assert.equal(isLoginRewardSite(url), true);
  for (const url of ['http://ps.air-outer.com', 'https://ps.air-outer.com:444', 'https://ps.air-outer.com.evil.example', 'https://sub.ps.air-outer.com', 'https://user@ps.air-outer.com', 'https://ps.air-outer.com/login', 'https://ps.air-outer.com/?x=1', 'https://ps.air-outer.com/#x']) assert.equal(isLoginRewardSite(url), false, url);
  assert.equal(loginRewardReady(makeAccount()), true);
  for (const changes of [{ panelType: 'generic' }, { loginRewardEnabled: false }, { loginUsername: '' }, { loginPassword: 'plaintext' }, { baseUrl: 'https://anyrouter.top' }]) assert.equal(loginRewardReady(makeAccount(changes)), false);
  assert.throws(() => newApiCheckinPath('https://ps.air-outer.com'), /重新登录/);
  assert.equal(newApiCheckinPath('https://anyrouter.top'), '/api/user/sign_in');
  assert.equal(newApiCheckinPath('https://example.com'), '/api/user/checkin');
});

test('daily reward uses one anonymous login POST then validates the new session identity', async () => {
  const account = makeAccount();
  const requests = setup();
  const result = await adapter.run(createAdapterContext(account), account, 'checkin');
  assert.deepEqual(requests.map(r => [r.method, r.url.pathname]), [['GET', '/api/status'], ['POST', '/api/user/login'], ['GET', '/api/user/self']]);
  assert.ok(requests.every(r => r.redirect === 'manual' && r.url.origin === 'https://ps.air-outer.com'));
  assert.deepEqual(requests[1].body, { username: 'fixture-user-42', password: 'fixture-password-42' });
  assert.ok(requests.slice(0, 2).every(r => !r.headers.has('cookie') && !r.headers.has('authorization') && !r.headers.has('new-api-user')));
  assert.equal(requests[2].headers.get('cookie'), 'session=fresh-session-42');
  assert.equal(requests[2].headers.get('new-api-user'), '42');
  assert.equal(result.checkin.status, 'ok');
  assert.equal(result.balance, '$5.00');
  assert.equal(account.authType, 'cookie');
  assert.equal(decrypt(account.credential), 'session=fresh-session-42');
  assert.equal(account.browserCookie, '');
  assert.equal(account.refreshCookie, '');
  assert.ok(!JSON.stringify(result).includes('session'));
});

test('missing configuration and dry-run cannot submit login or check-in requests', async () => {
  const requests = setup();
  for (const changes of [{ loginRewardEnabled: false }, { loginPassword: '' }, { loginUsername: '' }]) await assert.rejects(() => performLoginReward(makeAccount(changes)), /尚未配置/);
  const account = makeAccount();
  await assert.rejects(() => adapter.run(createAdapterContext(account, { dryRun: true }), account, 'checkin'), /dry-run/);
  await assert.rejects(() => adapter.checkin(createAdapterContext(account)), /重新登录/);
  const support = await adapter.getCheckinStatus(createAdapterContext(account));
  assert.equal(support.supported, false);
  assert.equal(support.mode, 'login-reward');
  assert.equal(requests.length, 0);
});

test('captcha requirements stop before login without attempting a bypass', async () => {
  const requests = setup(request => request.url.pathname === '/api/status' ? Response.json({ success: true, data: { turnstile_check: true } }) : null);
  await assert.rejects(() => performLoginReward(makeAccount()), /人机验证/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
});

test('login and self identity mismatches preserve existing credentials', async () => {
  for (const mismatchAt of ['/api/user/login', '/api/user/self']) {
    const account = makeAccount();
    const previous = structuredClone(account);
    const requests = setup(request => request.url.pathname === mismatchAt ? Response.json({ success: true, data: { id: 999, quota: 2500000, checked_in: true } }, { headers: { 'set-cookie': 'session=other-user' } }) : null);
    await assert.rejects(() => performLoginReward(account), /用户 ID/);
    assert.deepEqual(account, previous);
    assert.equal(requests.filter(r => r.method === 'POST').length, 1);
    assert.ok(requests.length <= 3);
  }
});

test('missing session or quota fails without replacing authentication', async () => {
  for (const missing of ['session', 'quota']) {
    const account = makeAccount();
    const before = structuredClone(account);
    setup(request => missing === 'session' && request.url.pathname === '/api/user/login'
      ? Response.json({ success: true, data: { id: 42, checked_in: true } })
      : missing === 'quota' && request.url.pathname === '/api/user/self' ? Response.json({ success: true, data: { id: 42 } }) : null);
    await assert.rejects(() => performLoginReward(account), /会话 Cookie|余额验证失败/);
    assert.deepEqual(account, before);
  }
});

test('only explicit data.checked_in true confirms the reward while verified cookies can rotate', async () => {
  for (const flag of [false, undefined, 1, 'true']) {
    const account = makeAccount();
    setup(request => request.url.pathname === '/api/user/login' ? Response.json({ success: true, checked_in: true, data: { id: 42, checked_in: flag } }, { headers: { 'set-cookie': 'session=verified-but-unconfirmed; Path=/' } }) : null);
    await assert.rejects(() => performLoginReward(account), /登录成功但奖励未确认/);
    assert.equal(account.authType, 'cookie');
    assert.equal(decrypt(account.credential), 'session=verified-but-unconfirmed');
  }
});

test('redirects, HTML, JSON failures and network errors never retry login or echo secrets', async () => {
  const secret = 'fixture-password-42 old-bearer-secret session=echoed-secret response-token';
  for (const makeResponse of [
    () => new Response(secret, { status: 302, headers: { location: 'https://evil.example' } }),
    () => new Response(`<html>${secret}</html>`, { headers: { 'content-type': 'text/html' } }),
    () => Response.json({ success: false, message: secret, token: 'response-token' }),
    () => Response.json({ success: false, message: secret }, { status: 401 }),
    () => { throw new Error(secret); }
  ]) {
    const account = makeAccount();
    const before = structuredClone(account);
    const requests = setup(request => request.url.pathname === '/api/user/login' ? makeResponse() : null);
    await assert.rejects(() => performLoginReward(account), error => {
      for (const value of secret.split(' ')) assert.ok(!error.message.includes(value));
      return true;
    });
    assert.equal(requests.filter(r => r.method === 'POST').length, 1);
    assert.ok(requests.every(r => r.redirect === 'manual'));
    assert.deepEqual(account, before);
  }
});

test('runner persists fresh cookie auth and clears stale success when reward is unconfirmed', async () => {
  const account = makeAccount({ lastCheckinStatus: 'ok', lastCheckinMessage: 'old success' });
  mutateStore(db => { db.accounts = [account]; db.runs = []; });
  setup(request => request.url.pathname === '/api/user/login' ? Response.json({ success: true, data: { id: 42, checked_in: false } }, { headers: { 'set-cookie': 'session=runner-unconfirmed' } }) : null);
  const result = await runAccount(account.id, 'checkin');
  assert.equal(result.lastCheckinStatus, 'error');
  assert.match(result.lastCheckinMessage, /奖励未确认/);
  assert.equal(result.authType, 'cookie');
  assert.equal(decrypt(result.credential), 'session=runner-unconfirmed');
  assert.equal(readStore().runs[0].status, 'error');
  assert.ok(!JSON.stringify(readStore()).includes('fixture-password-42'));
});

test('ordinary balance polling never logs in or changes reward success state', async () => {
  const account = makeAccount({ lastCheckinStatus: 'error', lastCheckinMessage: '奖励未确认' });
  mutateStore(db => { db.accounts = [account]; db.runs = []; });
  const requests = setup();
  const result = await runAccount(account.id, 'poll');
  assert.equal(result.lastStatus, 'ok');
  assert.equal(result.lastCheckinStatus, 'error');
  assert.ok(requests.every(r => r.method === 'GET' && r.url.pathname !== '/api/user/login'));
  assert.equal(readStore().runs[0].action, 'poll');
});

test('two accounts use their own login identities and persist separate sessions', async () => {
  const first = makeAccount();
  const second = makeAccount({ id: 'login-reward-43', userId: '43', loginUsername: 'fixture-user-43', loginPassword: encrypt('fixture-password-43') });
  mutateStore(db => { db.accounts = [first, second]; db.tags = ['每日签到']; db.pollTags = ['每日签到']; db.runs = []; });
  const requests = setup(request => {
    if (request.url.pathname === '/api/user/login') {
      const id = request.body.username === 'fixture-user-42' ? 42 : 43;
      assert.equal(request.body.password, `fixture-password-${id}`);
      return Response.json({ success: true, data: { id, checked_in: true } }, { headers: { 'set-cookie': `session=user-${id}` } });
    }
    if (request.url.pathname === '/api/user/self') {
      const id = Number(request.headers.get('cookie').split('-').at(-1));
      assert.equal(request.headers.get('new-api-user'), String(id));
      return Response.json({ success: true, data: { id, quota: id * 500000 } });
    }
  });
  await runAll('checkin');
  const saved = readStore().accounts;
  assert.equal(saved[0].balance, '$42.00');
  assert.equal(saved[1].balance, '$43.00');
  assert.equal(decrypt(saved[0].credential), 'session=user-42');
  assert.equal(decrypt(saved[1].credential), 'session=user-43');
  assert.ok(saved.every(a => a.lastCheckinStatus === 'ok'));
  assert.equal(requests.filter(r => r.method === 'POST').length, 2);
});

test('runAll skips unconfigured login reward accounts without any remote requests', async () => {
  mutateStore(db => { db.accounts = [makeAccount({ loginRewardEnabled: false })]; db.pollTags = ['每日签到']; });
  const requests = setup();
  assert.deepEqual(await runAll('checkin'), []);
  assert.equal(requests.length, 0);
});

test('concurrent identity, credential or login-setting edits prevent stale session replacement', async () => {
  for (const change of [{ userId: '99' }, { credential: encrypt('edited-credential') }, { loginUsername: 'edited-user' }, { loginPassword: encrypt('edited-password') }, { loginRewardEnabled: false }, { authType: 'cookie' }, { baseUrl: 'https://other.example' }, { adapterId: 'one-api' }]) {
    const account = makeAccount();
    mutateStore(db => { db.accounts = [account]; });
    setup(request => {
      if (request.url.pathname === '/api/user/self') mutateStore(db => { Object.assign(db.accounts[0], change); });
    });
    await runAccount(account.id, 'checkin');
    const saved = readStore().accounts[0];
    for (const [field, value] of Object.entries(change)) assert.equal(saved[field], value, field);
    assert.equal(saved.credential, change.credential || account.credential);
  }
});
