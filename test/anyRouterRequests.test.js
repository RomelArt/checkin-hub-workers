import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns/promises';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sph-anyrouter-request-'));
process.env.APP_SECRET = 'fixture-anyrouter-request-secret';
const { call, runAccount } = await import('../src/runner.js');
const { encrypt, decrypt, mutateStore, readStore } = await import('../src/store.js');
const { anyRouterChallengeCookie } = await import('../src/anyrouterChallenge.js');
const challengeHtml = fs.readFileSync(new URL('./fixtures/anyrouter-challenge.html', import.meta.url), 'utf8');
const challengeValue = anyRouterChallengeCookie('https://anyrouter.top', challengeHtml);
const originalFetch = globalThis.fetch;
const originalLookup = dns.lookup;
dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
after(() => { globalThis.fetch = originalFetch; dns.lookup = originalLookup; });

const makeAccount = (changes = {}) => ({ id: 'anyrouter-fixture', name: 'AnyRouter fixture', baseUrl: 'https://anyrouter.top', panelType: 'newapi', adapterId: 'new-api', authType: 'bearer', authTypeVerified: true, userId: '42', credential: encrypt('fixture-anyrouter-token'), browserCookie: encrypt('session=fixture-browser; acw_tc=old-clearance'), browserUserAgent: 'Fixture Browser/1.0', tags: [], enabled: true, ...changes });
const selfData = { success: true, data: { id: 42, quota: 1000000 } };
const challengeResponse = (status = 200) => new Response(challengeHtml, { status, headers: { 'content-type': 'text/html', 'set-cookie': 'acw_tc=new-clearance; Path=/, cdn_sec_tc=cdn-clearance; Path=/, session=remote-replacement; Path=/' } });

function setUpstream(respond) {
  const requests = [];
  globalThis.fetch = async (input, init) => {
    const request = { url: new URL(input), method: init.method, headers: new Headers(init.headers), redirect: init.redirect };
    requests.push(request);
    return respond(request, requests.length);
  };
  return requests;
}

test('AnyRouter known challenge retries a GET once with merged Cookie and preserves its headers', async () => {
  for (const authType of ['bearer', 'cookie']) {
    const account = makeAccount(authType === 'cookie' ? { authType, credential: encrypt('session=fixture-login; acw_tc=old-clearance'), browserCookie: '' } : {});
    const originalCredential = account.credential;
    const requests = setUpstream((_request, count) => count === 1 ? challengeResponse() : Response.json(selfData));
    assert.deepEqual(await call(account, '/api/user/self', 'GET', 'newapi'), selfData);
    assert.equal(requests.length, 2);
    assert.ok(requests.every(request => request.method === 'GET' && request.redirect === 'manual' && request.headers.get('user-agent') === account.browserUserAgent));
    assert.equal(requests[0].url.href, requests[1].url.href);
    for (const key of ['authorization', 'new-api-user', 'referer']) assert.equal(requests[0].headers.get(key), requests[1].headers.get(key));
    const cookie = requests[1].headers.get('cookie');
    assert.match(cookie, /acw_tc=new-clearance/);
    assert.match(cookie, /cdn_sec_tc=cdn-clearance/);
    assert.ok(cookie.includes(`acw_sc__v2=${challengeValue}`));
    assert.ok(!cookie.includes('remote-replacement'));
    assert.equal(decrypt(authType === 'bearer' ? account.browserCookie : account.credential), cookie);
    if (authType === 'bearer') assert.equal(account.credential, originalCredential);
  }
});

test('public AnyRouter challenge requests carry no Bearer and preserve session Cookie', async () => {
  const account = makeAccount();
  const requests = setUpstream((_request, count) => count === 1 ? challengeResponse() : Response.json({ success: true, data: { quota_per_unit: 500000 } }));
  await call(account, '/api/status', 'GET', 'public');
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => !request.headers.has('authorization') && !request.headers.has('new-api-user')));
  assert.match(decrypt(account.browserCookie), /session=fixture-browser/);
});

test('AnyRouter repeated and unknown HTML is reported safely without an unbounded retry', async () => {
  for (const [baseUrl, html, expectedRequests] of [['https://anyrouter.top', challengeHtml, 2], ['https://anyrouter.top', '<html>acw_sc__v2 unknown private content</html>', 1], ['https://other.example.com', challengeHtml, 1]]) {
    const account = makeAccount({ baseUrl });
    const oldCookie = account.browserCookie;
    const requests = setUpstream(() => new Response(html, { status: 403, headers: { 'content-type': 'text/html' } }));
    await assert.rejects(() => call(account, '/api/user/self', 'GET', 'newapi'), error => /目标站点返回访问验证页.*阿里云 ESA.*HTTP 403/.test(error.message) && !error.message.includes('private content') && !error.message.includes('acw_sc__v2'));
    assert.equal(requests.length, expectedRequests);
    assert.equal(account.browserCookie, oldCookie);
  }
});

test('Cloudflare and unknown HTML have distinct sanitized error messages', async () => {
  for (const [html, pattern] of [['<html>challenge-platform private-content</html>', /目标站点返回访问验证页.*Cloudflare/], ['<html>private-content</html>', /接口返回网页而不是 JSON \(HTTP 200\)/]]) {
    const requests = setUpstream(() => new Response(html, { headers: { 'content-type': 'text/html' } }));
    await assert.rejects(() => call(makeAccount(), '/api/user/self', 'GET', 'newapi'), error => pattern.test(error.message) && !error.message.includes('private-content'));
    assert.equal(requests.length, 1);
  }
});

test('AnyRouter establishes and validates a session with GET before exactly one check-in POST', async () => {
  const account = makeAccount();
  const requests = setUpstream((request, count) => count === 1 ? challengeResponse() : Response.json(request.method === 'GET' ? selfData : { success: true, message: '签到成功' }));
  await call(account, '/api/user/checkin', 'POST', 'newapi');
  assert.deepEqual(requests.map(request => [request.method, request.url.pathname]), [['GET', '/api/user/self'], ['GET', '/api/user/self'], ['POST', '/api/user/checkin']]);
  assert.equal(requests[2].headers.get('cookie'), requests[1].headers.get('cookie'));
});

test('AnyRouter never sends check-in after failed or mismatched account verification', async () => {
  for (const data of [{ success: false, message: 'invalid access token' }, { success: true, data: {} }, { success: true, data: { id: 99, quota: 1000000 } }, { success: true, data: { id: 42 } }]) {
    const requests = setUpstream(() => Response.json(data));
    await assert.rejects(() => call(makeAccount(), '/api/user/checkin', 'POST', 'newapi'), /签到前身份验证失败，尚未提交签到/);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'GET');
  }
});

test('AnyRouter expired profile credentials explain persistent access without leaking upstream content', async () => {
  for (const status of [200, 401]) {
    const account = makeAccount({ id: `anyrouter-expired-profile-${status}` });
    mutateStore(db => { db.accounts.push(account); });
    const requests = setUpstream(request => request.url.pathname === '/api/status'
      ? Response.json({ success: true, data: {} })
      : Response.json({ success: false, message: 'Unauthorized fixture-anyrouter-token session=fixture-browser' }, { status }));
    const result = await runAccount(account.id, 'poll');
    assert.equal(result.lastStatus, 'error');
    assert.equal(result.lastErrorKind, 'auth_expired');
    assert.match(result.lastError, /账号身份验证失败/);
    assert.match(result.lastError, /会话或访问令牌可能已过期/);
    assert.match(result.lastError, /安全与访问 → 访问令牌.*PAT/);
    assert.match(result.lastError, /签到是否可用仍取决于站点接口和令牌权限/);
    assert.ok(!result.lastError.includes('fixture-anyrouter-token'));
    assert.ok(!result.lastError.includes('fixture-browser'));
    assert.ok(!result.lastError.includes('尚未提交签到'));
    assert.ok(requests.every(request => request.method === 'GET'));
  }
});

test('AnyRouter preflight 401 prevents check-in while a check-in 401 identifies the actual POST', async () => {
  for (const preflightFails of [true, false]) {
    const requests = setUpstream(request => !preflightFails && request.method === 'GET'
      ? Response.json(selfData)
      : new Response('Unauthorized fixture-anyrouter-token', { status: 401 }));
    await assert.rejects(() => call(makeAccount(), '/api/user/checkin', 'POST', 'newapi'), error => {
      assert.match(error.message, /HTTP 401/);
      assert.ok(!error.message.includes('fixture-anyrouter-token'));
      if (preflightFails) assert.match(error.message, /签到前身份验证失败，尚未提交签到/);
      else {
        assert.match(error.message, /签到请求被拒绝/);
        assert.ok(!error.message.includes('尚未提交签到'));
      }
      return true;
    });
    assert.deepEqual(requests.map(request => [request.method, request.url.pathname]), preflightFails
      ? [['GET', '/api/user/self']]
      : [['GET', '/api/user/self'], ['POST', '/api/user/checkin']]);
  }
});

test('AnyRouter scoped auth guidance does not replace permission failures or other sites errors', async () => {
  for (const [baseUrl, status] of [['https://anyrouter.top', 403], ['https://other.example.com', 401]]) {
    setUpstream(() => Response.json({ success: false, message: 'Permission denied' }, { status }));
    await assert.rejects(() => call(makeAccount({ baseUrl }), '/api/user/self', 'GET', 'newapi'), error => {
      assert.equal(error.message, `Permission denied (HTTP ${status})`);
      return true;
    });
  }
});

test('AnyRouter POST verification pages are never retried', async () => {
  const requests = setUpstream(request => request.method === 'GET' ? Response.json(selfData) : challengeResponse());
  await assert.rejects(() => call(makeAccount(), '/api/user/checkin', 'POST', 'newapi'), /目标站点返回访问验证页/);
  assert.deepEqual(requests.map(request => request.method), ['GET', 'POST']);
});

test('runAccount persists renewed browser Cookie without overwriting concurrently edited identity', async () => {
  for (const edited of [false, true]) {
    const account = makeAccount({ id: `anyrouter-run-${edited}` });
    mutateStore(db => { db.accounts.push(account); });
    setUpstream((request, count) => {
      if (count === 1) return challengeResponse();
      if (edited && count === 2) mutateStore(db => { const saved = db.accounts.find(item => item.id === account.id); saved.credential = encrypt('fixture-concurrent-token'); });
      return Response.json(request.url.pathname === '/api/status' ? { success: true, data: { quota_per_unit: 500000 } } : selfData);
    });
    const result = await runAccount(account.id, 'poll');
    assert.equal(result.lastStatus, 'ok');
    const saved = readStore().accounts.find(item => item.id === account.id);
    if (edited) assert.equal(saved.browserCookie, account.browserCookie);
    else assert.ok(decrypt(saved.browserCookie).includes(`acw_sc__v2=${challengeValue}`));
    assert.ok(!JSON.stringify(readStore()).includes(challengeValue));
  }
});
