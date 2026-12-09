import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns/promises';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sph-sub2api-'));
process.env.APP_SECRET = 'fixture-sub2api-encryption';
const { encrypt } = await import('../src/store.js');
const { createAdapterContext } = await import('../adapters/context.js');
const adapter = (await import('../adapters/sub2api.js')).default;
const realFetch = globalThis.fetch;
const realLookup = dns.lookup;
dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
after(() => { globalThis.fetch = realFetch; dns.lookup = realLookup; });

const credential = 'fixture-private-sub2api-token';
const account = () => ({ baseUrl: 'https://example.com', userId: '42', panelType: 'sub2api', adapterId: 'sub2api', authType: 'bearer', credential: encrypt(credential) });
const user = { id: 42, username: 'fixture', balance: 35.35, free_balance: 684.77 };
const status = { enabled: true, checked_in_today: false, turnstile_required: false, balance: 35.35, free_balance: 684.77 };
const envelope = data => Response.json({ code: 0, message: 'success', data });

function setup(respond) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const call = { path: new URL(input).pathname, origin: new URL(input).origin, method: init.method || 'GET', headers: new Headers(init.headers), body: init.body ? JSON.parse(init.body) : null, redirect: init.redirect };
    calls.push(call);
    const response = await respond?.(call);
    if (response) return response;
    if (call.path === '/api/v1/auth/me') return envelope(user);
    if (call.path === '/api/v1/check-in/status') return envelope(status);
    if (call.path === '/api/v1/check-in') return envelope({ ...status, checked_in_today: true, reward_amount: 80, free_balance: 764.77 });
    if (call.path === '/api/v1/settings/public') return envelope({ site_name: 'Fixture', version: '0.2.18', registration_enabled: true, server_timezone: 'Asia/Shanghai' });
    throw new Error(`Unexpected path ${call.path}`);
  };
  return calls;
}

const run = (action = 'poll', overrides = {}, contextOptions = {}) => {
  const saved = { ...account(), ...overrides };
  return adapter.run(createAdapterContext(saved, contextOptions), saved, action);
};

test('Sub2API reads and verifies user identity and reports both USD pools without quota conversion', async () => {
  const calls = setup();
  const result = await run();
  assert.equal(result.balance, '免费 $684.77 · 付费 $35.35');
  assert.ok(Math.abs(result.rawBalance - 720.12) < 0.000001);
  assert.equal(result.quotaPerUnit, 1);
  assert.deepEqual(calls.map(call => call.path), ['/api/v1/auth/me']);
  assert.equal(calls[0].headers.get('authorization'), `Bearer ${credential}`);
  assert.equal(calls[0].headers.get('x-user-ui-request'), '1');
  assert.equal(calls[0].headers.get('cookie'), null);
  assert.equal(calls[0].headers.get('new-api-user'), null);
  assert.equal(calls[0].redirect, 'manual');
  assert.ok(!JSON.stringify(result).includes(credential));
});

test('free balance may come from the optional fork status endpoint, which never blocks core balance reads', async () => {
  for (const unavailable of [false, true]) {
    const calls = setup(call => {
      if (call.path === '/api/v1/auth/me') return envelope({ id: 42, balance: 35.35 });
      if (unavailable && call.path === '/api/v1/check-in/status') return new Response('Not Found', { status: 404 });
    });
    const result = await run();
    assert.equal(result.balance, unavailable ? '$35.35' : '免费 $684.77 · 付费 $35.35');
    assert.ok(calls.every(call => call.method === 'GET'));
  }
});

test('wrong identity blocks both polling and any attempted check-in write', async () => {
  for (const action of ['poll', 'checkin']) {
    const calls = setup(() => envelope({ ...user, id: 84 }));
    await assert.rejects(run(action), /用户 ID 不一致/);
    assert.deepEqual(calls.map(call => call.path), ['/api/v1/auth/me']);
  }
});

test('Sub2API login and success envelope are strict and failed response secrets are redacted', async () => {
  for (const body of [{ code: 1, message: credential, data: user }, { code: '0', data: user }, { success: true, data: user }, { code: 0, data: { ...user, balance: null } }, { code: 0, data: { ...user, balance: false } }]) {
    const calls = setup(() => Response.json(body));
    await assert.rejects(run('checkin'), error => !error.message.includes(credential));
    assert.equal(calls.length, 1);
  }
  const calls = setup(() => Response.json({ code: 'UNAUTHORIZED', message: `Invalid access token ${credential}` }, { status: 401 }));
  await assert.rejects(run(), error => /HTTP 401/.test(error.message) && !error.message.includes(credential));
  assert.equal(calls.length, 1);
});

test('missing token or unsupported authentication never reaches an upstream endpoint', async () => {
  const calls = setup();
  for (const overrides of [{ credential: '' }, { authType: 'cookie' }, { userId: '' }]) await assert.rejects(run('poll', overrides));
  assert.equal(calls.length, 0);
});

test('Sub2API check-in uses one guarded JSON POST and the confirmed resulting balances', async () => {
  const calls = setup();
  const result = await run('checkin');
  assert.deepEqual(calls.map(call => [call.method, call.path]), [['GET', '/api/v1/auth/me'], ['GET', '/api/v1/check-in/status'], ['POST', '/api/v1/check-in']]);
  assert.deepEqual(calls[2].body, { turnstile_token: '' });
  assert.equal(calls[2].headers.get('content-type'), 'application/json');
  assert.ok(calls.every(call => call.redirect === 'manual' && call.origin === 'https://example.com'));
  assert.equal(result.checkin.status, 'ok');
  assert.match(result.checkin.message, /免费额度 \+\$80.00/);
  assert.equal(result.balance, '免费 $764.77 · 付费 $35.35');
});

test('already checked status avoids POST even when verification would be required', async () => {
  const calls = setup(call => call.path === '/api/v1/check-in/status' ? envelope({ ...status, checked_in_today: true, turnstile_required: true }) : null);
  const result = await run('checkin');
  assert.equal(result.checkin.status, 'already');
  assert.equal(calls.filter(call => call.method === 'POST').length, 0);
});

test('disabled, incomplete, and captcha-required statuses block check-in POST', async () => {
  for (const data of [{ ...status, enabled: false }, { ...status, turnstile_required: true }, { ...status, turnstile_required: undefined }, { ...status, checked_in_today: undefined }, {}]) {
    const calls = setup(call => call.path === '/api/v1/check-in/status' ? envelope(data) : null);
    await assert.rejects(run('checkin'));
    assert.equal(calls.filter(call => call.method === 'POST').length, 0);
  }
});

test('unknown success, redirects, HTML, and upstream POST failures are never retried or reported as success', async () => {
  for (const response of [envelope({ reward_amount: 80 }), envelope({ checked_in_today: false }), new Response(null, { status: 302, headers: { location: 'https://example.com/login' } }), new Response('<html>Verify</html>'), Response.json({ code: 'UNAUTHORIZED', message: `Unauthorized ${credential}` }, { status: 401 })]) {
    const calls = setup(call => call.method === 'POST' ? response : null);
    await assert.rejects(run('checkin'), error => !error.message.includes(credential));
    assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  }
});

test('already_checked_in response handles a race with a successful browser check-in', async () => {
  const calls = setup(call => call.method === 'POST' ? envelope({ ...status, already_checked_in: true }) : null);
  const result = await run('checkin');
  assert.equal(result.checkin.status, 'already');
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('dry-run prevents writes and network exceptions redact Bearer values', async () => {
  const calls = setup();
  await assert.rejects(run('checkin', {}, { dryRun: true }), /dry-run/);
  assert.ok(calls.every(call => call.method === 'GET'));
  setup(() => { throw new Error(`fetch failed for ${credential}`); });
  await assert.rejects(run(), error => error.message.includes('fetch failed') && !error.message.includes(credential));
});

test('protocol match reads public settings without sending credentials and rejects other schemas', async () => {
  const calls = setup();
  const ctx = createAdapterContext(account(), { dryRun: true });
  assert.equal((await adapter.match(ctx)).score, 95);
  assert.equal(calls[0].headers.get('authorization'), null);
  assert.equal(calls[0].method, 'GET');
  setup(() => Response.json({ success: true, data: { system_name: 'New API', version: '1' } }));
  assert.equal((await adapter.match(ctx)).score, 0);
});

test('Sub2API capability detection is read-only and distinguishes disabled from unknown', async () => {
  const calls = setup();
  const ctx = createAdapterContext(account(), { dryRun: true });
  const result = await adapter.getCheckinStatus(ctx);
  assert.equal(result.supported, true);
  assert.equal(result.checkedToday, false);
  assert.equal(result.turnstileRequired, false);
  assert.ok(calls.every(call => call.method === 'GET'));
  setup(() => envelope({ enabled: false }));
  assert.equal((await adapter.getCheckinStatus(ctx)).supported, false);
  setup(() => envelope({}));
  await assert.rejects(adapter.getCheckinStatus(ctx));
});

const xingchi = { baseUrl: 'https://xingchiapi.com/' };
const xingchiPath = '/api/v1/user/checkin';
const xingchiStatus = { enabled: true, claimed_today: false, amount: 300, total_count: 2, total_amount: 600 };

test('Xingchi discovers the dashboard check-in status only on its exact HTTPS root', async () => {
  const calls = setup(call => call.path === xingchiPath ? envelope(xingchiStatus) : null);
  for (const baseUrl of [xingchi.baseUrl, 'https://www.xingchiapi.com', 'https://xingchiapi.com.example.com', 'https://xingchiapi.com/other']) {
    const context = createAdapterContext({ ...account(), baseUrl }, { dryRun: true });
    const result = await adapter.getCheckinStatus(context);
    assert.equal(result.supported, true);
    assert.equal(result.checkedToday, false);
  }
  assert.deepEqual(calls.map(call => call.path), [xingchiPath, ...Array(3).fill('/api/v1/check-in/status')]);
  assert.ok(calls.every(call => call.method === 'GET'));
  assert.equal(calls[0].headers.get('authorization'), `Bearer ${credential}`);
  assert.equal(calls[0].headers.get('x-user-ui-request'), '1');
});

test('Xingchi verifies identity, posts once without a body, and keeps quota rewards separate from USD balance', async () => {
  let claimed = false;
  const calls = setup(call => {
    if (call.path === '/api/v1/auth/me') return envelope({ id: 42, balance: claimed ? 42.50 : 35.35 });
    if (call.path === xingchiPath && call.method === 'GET') return envelope(xingchiStatus);
    if (call.path === xingchiPath && call.method === 'POST') {
      claimed = true;
      return envelope({ status: { ...xingchiStatus, claimed_today: true }, amount: 300 });
    }
  });
  const result = await run('checkin', xingchi);
  assert.deepEqual(calls.map(call => [call.method, call.path]), [['GET', '/api/v1/auth/me'], ['GET', xingchiPath], ['POST', xingchiPath], ['GET', '/api/v1/auth/me']]);
  assert.ok(calls.every(call => call.headers.get('authorization') === `Bearer ${credential}`
    && call.headers.get('x-user-ui-request') === '1' && !call.headers.has('cookie') && call.redirect === 'manual'));
  assert.equal(calls[2].body, null);
  assert.deepEqual(result, { balance: '$42.50', rawBalance: 42.50, quotaPerUnit: 1, checkin: { status: 'ok', message: '签到成功，额度 +300' } });
});

test('Xingchi retains its verified balance and confirmed claim when the balance refresh mismatches the account', async () => {
  let userReads = 0;
  const calls = setup(call => {
    if (call.path === '/api/v1/auth/me') return envelope(++userReads === 1 ? { id: 42, balance: 35.35 } : { id: 84, balance: 999 });
    if (call.path === xingchiPath) return envelope(call.method === 'GET' ? xingchiStatus : { status: { ...xingchiStatus, claimed_today: true }, amount: 300 });
  });
  const result = await run('checkin', xingchi);
  assert.equal(result.lastError, undefined);
  assert.equal(result.checkin.status, 'ok');
  assert.equal(result.balance, '$35.35');
  assert.deepEqual(calls.map(call => call.method), ['GET', 'GET', 'POST', 'GET']);
});

test('Xingchi writes only after a matching identity and an enabled, unchecked status without an explicit challenge', async () => {
  const wrongUser = setup(() => envelope({ ...user, id: 41 }));
  await assert.rejects(run('checkin', xingchi), /用户 ID 不一致/);
  assert.deepEqual(wrongUser.map(call => call.path), ['/api/v1/auth/me']);
  for (const data of [{ enabled: false }, { ...xingchiStatus, claimed_today: 'false' }, { ...xingchiStatus, captcha_required: true }]) {
    const calls = setup(call => call.path === xingchiPath ? envelope(data) : null);
    await assert.rejects(run('checkin', xingchi));
    assert.ok(calls.every(call => call.method === 'GET'));
  }
  const dryRun = setup(call => call.path === xingchiPath ? envelope(xingchiStatus) : null);
  await assert.rejects(run('checkin', xingchi, { dryRun: true }), /dry-run/);
  assert.ok(dryRun.every(call => call.method === 'GET'));
  const claimed = setup(call => call.path === xingchiPath ? envelope({ ...xingchiStatus, claimed_today: true }) : null);
  assert.equal((await run('checkin', xingchi)).checkin.status, 'already');
  assert.ok(claimed.every(call => call.method === 'GET'));
});

test('Xingchi confirms the already-claimed race with a GET and never retries an unconfirmed POST', async () => {
  let claimed = false;
  const raceCalls = setup(call => {
    if (call.path === xingchiPath && call.method === 'GET') return envelope({ ...xingchiStatus, claimed_today: claimed });
    if (call.path === xingchiPath && call.method === 'POST') {
      claimed = true;
      return Response.json({ code: 409, reason: 'CHECKIN_ALREADY_CLAIMED', message: 'Already claimed' }, { status: 409 });
    }
  });
  assert.equal((await run('checkin', xingchi)).checkin.status, 'already');
  assert.deepEqual(raceCalls.map(call => call.method), ['GET', 'GET', 'POST', 'GET']);
  const uncertain = setup(call => call.path === xingchiPath ? envelope(call.method === 'GET' ? xingchiStatus : { amount: 300 }) : null);
  await assert.rejects(run('checkin', xingchi), /未确认今日签到成功/);
  assert.deepEqual(uncertain.map(call => call.method), ['GET', 'GET', 'POST']);
});
