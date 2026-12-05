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

test('AnyRouter establishes and validates a session with GET before exactly one sign-in POST', async () => {
  const account = makeAccount();
  const requests = setUpstream((request, count) => count === 1 ? challengeResponse() : Response.json(request.method === 'GET' ? selfData : { success: true, message: '签到成功' }));
  await call(account, '/api/user/sign_in', 'POST', 'newapi');
  assert.deepEqual(requests.map(request => [request.method, request.url.pathname]), [['GET', '/api/user/self'], ['GET', '/api/user/self'], ['POST', '/api/user/sign_in']]);
  assert.equal(requests[2].headers.get('cookie'), requests[1].headers.get('cookie'));
});

test('AnyRouter never sends sign-in after failed or mismatched account verification', async () => {
  for (const data of [{ success: false, message: 'invalid access token' }, { success: true, data: {} }, { success: true, data: { id: 99, quota: 1000000 } }, { success: true, data: { id: 42 } }]) {
    const requests = setUpstream(() => Response.json(data));
    await assert.rejects(() => call(makeAccount(), '/api/user/sign_in', 'POST', 'newapi'), /签到前登录验证未通过/);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'GET');
  }
});

test('AnyRouter POST verification pages are never retried', async () => {
  const requests = setUpstream(request => request.method === 'GET' ? Response.json(selfData) : challengeResponse());
  await assert.rejects(() => call(makeAccount(), '/api/user/sign_in', 'POST', 'newapi'), /目标站点返回访问验证页/);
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
