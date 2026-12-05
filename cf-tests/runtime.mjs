import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root = fileURLToPath(new URL('../', import.meta.url));
const password = 'local-test-password-only';
const secret = 'local-test-encryption-key-32-characters-minimum';
let checks = 0;
let remoteCheckins = 0;
let importAuthType = 'cookie';
const remoteRequests = [];
function check(value, message) { assert.ok(value, message); checks++; console.log(`PASS ${message}`); }
const mfOptions = convertV4MiniflareOptions({
  unsafeInspectDurableObjects: true,
  name: 'checkin-hub-workers-test',
  modules: true,
  scriptPath: path.join(root, '.build/worker.js'),
  compatibilityDate: '2026-12-05',
  compatibilityFlags: ['nodejs_compat'],
  bindings: { ADMIN_PASSWORD: password, APP_SECRET: secret, NODE_ENV: 'production', TZ: 'Asia/Shanghai', AUTO_CHECKIN_HOUR: '8' },
  durableObjects: { HUB: { className: 'CheckinHub', useSQLite: true } },
  outboundService: async request => {
    const url = new URL(request.url);
    remoteRequests.push({ host: url.hostname, path: url.pathname, method: request.method });
    if (url.hostname === 'cloudflare-dns.com' && url.pathname === '/dns-query') {
      const ipv6 = ['AAAA', '28'].includes(url.searchParams.get('type'));
      return Response.json({ Status: 0, Question: [{ name: 'example.com', type: ipv6 ? 28 : 1 }], Answer: ipv6 ? [] : [{ name: 'example.com', type: 1, TTL: 300, data: '93.184.216.34' }] });
    }
    if (!['example.com', 'import.example.com', 'anyrouter.top'].includes(url.hostname)) return Response.json({ error: `Unexpected outbound destination: ${url.hostname}${url.pathname}` }, { status: 502 });
    if (url.pathname === '/api/status') return Response.json({ success: true, data: { system_name: 'New API fixture', quota_per_unit: 500000 } });
    const bearerExpected = url.hostname === 'anyrouter.top' || (url.hostname === 'import.example.com' && importAuthType === 'bearer');
    if (bearerExpected ? request.headers.get('authorization') !== 'Bearer fixture-workers-access-token' || request.headers.has('cookie') : !request.headers.get('cookie') || request.headers.has('authorization')) return Response.json({ message: 'unauthorized' }, { status: 401 });
    if (url.pathname.startsWith('/api/user/') && request.headers.get('new-api-user') !== '123') return Response.json({ message: 'missing user id' }, { status: 401 });
    if (url.pathname === '/balance') return Response.json({ balance: 12.5 });
    if (url.pathname === '/checkin' && request.method === 'POST') { remoteCheckins++; return Response.json({ success: true, message: '签到成功' }); }
    if (url.pathname === '/api/user/self') return Response.json({ success: true, data: { id: 123, quota: 2500000 } });
    if (url.pathname === (url.hostname === 'anyrouter.top' ? '/api/user/sign_in' : '/api/user/checkin')) {
      if (request.method === 'POST') remoteCheckins++;
      return Response.json({ success: true, message: request.method === 'POST' ? '签到成功' : 'checkin supported', data: {} });
    }
    return Response.json({ message: 'Not found' }, { status: 404 });
  },
  serviceBindings: {
    ASSETS: async request => {
      const pathname = new URL(request.url).pathname;
      if (pathname !== '/' && !/^\/(?:index\.html|app\.js|style\.css|invites\.html|invites\.js)$/.test(pathname)) return new Response('Not found', { status: 404 });
      return new Response(await fs.readFile(path.join(root, 'public', pathname === '/' ? 'index.html' : pathname.slice(1))));
    }
  }
});
mfOptions.workers.push(convertV4MiniflareOptions({
  name: 'scheduler-test-driver',
  modules: true,
  compatibilityDate: '2026-12-05',
  script: `export default { async fetch(request, env) { return Response.json(await env.HUB.getByName('main').tick(Number(new URL(request.url).searchParams.get('time')))); } };`,
  durableObjects: { HUB: { className: 'CheckinHub', scriptName: 'checkin-hub-workers-test' } }
}).workers[0]);
const mf = new Miniflare(mfOptions);
async function tick(time) {
  const driver = await mf.getWorker('scheduler-test-driver');
  return (await driver.fetch(`https://driver.test/?time=${time}`)).json();
}

let cookie = '';
const request = (pathname, method = 'GET', body) => mf.dispatchFetch(`https://hub.example${pathname}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
async function json(pathname, method = 'GET', body) { const r = await request(pathname, method, body); const data = await r.json(); assert.ok(r.ok, `${pathname}: HTTP ${r.status}: ${JSON.stringify(data)}`); return data; }

try {
  check((await (await request('/')).text()).includes('站点积分台'), 'original frontend is served');
  check((await json('/health')).ok, 'real Workers runtime health');
  check((await request('/api/dashboard')).status === 401, 'dashboard requires original session authentication');
  check((await request('/api/login', 'POST', { password: 'wrong' })).status === 401, 'wrong password rejected');
  const login = await request('/api/login', 'POST', { password });
  check(login.ok, 'original Express login works inside SQLite Durable Object');
  const setCookie = login.headers.get('set-cookie');
  check(setCookie.includes('HttpOnly') && setCookie.includes('Secure') && setCookie.includes('SameSite=Strict'), 'session cookie has security attributes');
  cookie = setCookie.split(';')[0];
  check((await json('/api/dashboard')).accounts.length === 0, 'new database starts empty');
  const account = { name: '运行时测试账号', baseUrl: 'https://example.com', panelType: 'generic', authType: 'cookie', credential: 'test-cookie-not-a-real-secret', balancePath: '/balance', checkinPath: '/checkin', tags: ['每日签到'] };
  const created = await json('/api/accounts', 'POST', account);
  check(Boolean(created.id), 'upstream account form API saves encrypted credentials to SQLite');
  const second = await json('/api/accounts', 'POST', { ...account, name: '同站点第二账号', credential: 'second-test-cookie' });
  check(second.id !== created.id && (await json('/api/dashboard')).accounts.length === 2, 'multiple accounts on the same site are preserved');
  const dashboard = await json('/api/dashboard');
  check(dashboard.accounts.every(a => a.hasCredential && !('credential' in a)), 'dashboard masks stored credentials');
  const polled = await json(`/api/accounts/${created.id}/poll`, 'POST');
  check(polled.lastStatus === 'ok' && polled.balance === '12.50', `original balance adapter completes in workerd (${polled.lastError || polled.balance})`);
  const checked = await json(`/api/accounts/${created.id}/checkin`, 'POST');
  check(checked.lastCheckinStatus === 'ok' && remoteCheckins === 1, 'original check-in adapter sends POST and refreshes balance against an HTTP fixture');
  const newapi = await json('/api/accounts', 'POST', { name: 'New API 夹具', baseUrl: 'https://example.com', panelType: 'newapi', userId: '123', authType: 'cookie', credential: 'newapi-test-cookie' });
  const newapiBalance = await json(`/api/accounts/${newapi.id}/poll`, 'POST');
  check(newapiBalance.lastStatus === 'ok' && newapiBalance.balanceRaw === 2500000, 'original New API adapter queries status and user quota');
  check((await json(`/api/accounts/${newapi.id}/checkin`, 'POST')).lastCheckinStatus === 'ok', 'original New API check-in runs successfully against a fixture');
  await json(`/api/accounts/${newapi.id}`, 'DELETE');
  const ns = await mf.getDurableObjectNamespace('HUB');
  const raw = await mf.unsafeGetDurableObjectStorage('checkin-hub-workers-test', 'CheckinHub', { name: 'main' });
  const saved = await raw.exec('SELECT value FROM hub_state WHERE id = 1');
  check(!saved[0].value.includes('test-cookie-not-a-real-secret'), 'SQLite contains encrypted credential ciphertext');
  const other = await ns.getByName('isolated-test').fetch('https://hub.example/api/dashboard', { headers: { cookie } });
  check((await other.json()).accounts.length === 0, 'AsyncLocalStorage isolates different Durable Object databases');
  await json('/api/tags', 'POST', { tag: '每日签到' });
  await json('/api/poll-tags', 'POST', { tag: '每日签到', enabled: true });
  check((await json('/api/dashboard')).pollTags.includes('每日签到'), 'original polling tag configuration works');
  await mf.unsafeEvictDurableObject('checkin-hub-workers-test', 'CheckinHub', { name: 'main' });
  check((await json('/api/dashboard')).accounts.length === 2, 'account data and session survive Durable Object eviction');
  const timestamp = Date.UTC(2026, 11, 5, 0, 0, 0);
  const checkinsBeforeCron = remoteCheckins;
  const firstTick = await tick(timestamp);
  const secondTick = await tick(timestamp);
  check(firstTick.pending === secondTick.pending && firstTick.pending === 5, 'same Cron tick enqueues two polls, two check-ins and price finalization exactly once');
  const deadline = Date.now() + 15000;
  let pending = firstTick.pending;
  while (pending && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 300));
    pending = Number((await raw.exec('SELECT COUNT(*) AS n FROM hub_jobs'))[0].n);
  }
  check(pending === 0 && remoteCheckins === checkinsBeforeCron + 2, 'durable alarms drain the queue and execute both automatic check-ins');
  await mf.unsafeEvictDurableObject('checkin-hub-workers-test', 'CheckinHub', { name: 'main' });
  check((await tick(timestamp + 60000)).pending === 0, 'scheduler markers survive eviction and prevent duplicate daily check-in');
  check((await json('/api/browser/status')).available === false, 'server browser accurately reports unavailable');
  check((await request('/browser')).status === 501, 'unsupported VNC has an explicit platform message');
  check(Array.isArray((await json('/api/logs')).runs), 'upstream log endpoint works');
  check((await request('/v1/models')).status === 401, 'gateway stays closed without its independent API key');
  const rotated = await json('/api/import/token', 'POST');
  check(Boolean(rotated.token), 'original browser extension import token can be created');
  check((await json('/api/import/settings')).autoCheckinOnImport !== undefined, 'original extension import settings are retained');
  const beforeImport = remoteCheckins;
  const importResponse = await mf.dispatchFetch('https://hub.example/api/import/account', { method: 'POST', headers: { authorization: `Bearer ${rotated.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: '扩展导入夹具', baseUrl: 'https://import.example.com', panelType: 'newapi', userId: '123', credential: 'import-test-cookie' }) });
  const imported = await importResponse.json();
  check(importResponse.ok && imported.result === 'created', `original extension import verifies and saves New API credentials (${imported.error || imported.result})`);
  check(remoteCheckins === beforeImport, 'extension import probes capability without triggering a check-in');
  importAuthType = 'bearer';
  const bearerResponse = await mf.dispatchFetch('https://hub.example/api/import/account', { method: 'POST', headers: { authorization: `Bearer ${rotated.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: '扩展 Bearer 夹具', baseUrl: 'https://import.example.com', panelType: 'newapi', adapterId: 'new-api', userId: '123', authType: 'bearer', credential: 'fixture-workers-access-token' }) });
  const bearerImported = await bearerResponse.json();
  check(bearerResponse.ok && bearerImported.result === 'updated' && bearerImported.account.id === imported.account.id, 'Bearer import replaces Cookie authentication on the existing account');
  check(remoteCheckins === beforeImport, 'Bearer import remains read-only');
  const bearerSaved = await raw.exec('SELECT value FROM hub_state WHERE id = 1');
  const bearerAccount = JSON.parse(bearerSaved[0].value).accounts.find(account => account.id === imported.account.id);
  check(bearerAccount.authType === 'bearer' && bearerAccount.authTypeVerified && !bearerSaved[0].value.includes('fixture-workers-access-token'), 'Bearer mode and encrypted credential are persisted together');
  await mf.unsafeEvictDurableObject('checkin-hub-workers-test', 'CheckinHub', { name: 'main' });
  check((await json(`/api/accounts/${imported.account.id}/poll`, 'POST')).lastStatus === 'ok', 'persisted Bearer account sends Authorization and New-Api-User after eviction');
  check((await json(`/api/accounts/${imported.account.id}/checkin`, 'POST')).lastCheckinStatus === 'ok' && remoteCheckins === beforeImport + 1, 'Bearer check-in sends one authenticated POST');
  const beforeAnyrouter = remoteCheckins;
  const anyrouterResponse = await mf.dispatchFetch('https://hub.example/api/import/account', { method: 'POST', headers: { authorization: `Bearer ${rotated.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'AnyRouter 协议夹具', baseUrl: 'https://anyrouter.top', panelType: 'newapi', userId: '123', authType: 'bearer', credential: 'fixture-workers-access-token' }) });
  const anyrouterImported = await anyrouterResponse.json();
  check(anyrouterResponse.ok && anyrouterImported.verification.checkinSupported === true && remoteCheckins === beforeAnyrouter, 'AnyRouter import verifies Bearer and probes sign_in without a write');
  check((await json(`/api/accounts/${anyrouterImported.account.id}/checkin`, 'POST')).lastCheckinStatus === 'ok' && remoteCheckins === beforeAnyrouter + 1, 'AnyRouter account executes one sign_in POST');
  check(remoteRequests.filter(request => request.host === 'anyrouter.top' && request.method === 'POST').every(request => request.path === '/api/user/sign_in'), 'AnyRouter never posts to the standard checkin route');
  await json(`/api/accounts/${anyrouterImported.account.id}`, 'DELETE');
  await json('/api/import/token', 'DELETE');
  const revoked = await mf.dispatchFetch('https://hub.example/api/import/check?baseUrl=https://import.example.com', { headers: { authorization: `Bearer ${rotated.token}` } });
  check(revoked.status === 401, 'revoked import token can no longer access import APIs');
  await json('/api/accounts/' + second.id, 'DELETE');
  check((await json('/api/dashboard')).accounts.length === 2, 'account deletion persists alongside extension-imported account');
  check((await json('/api/stats')).days !== null, 'original statistics endpoint responds');
  await json('/api/logout', 'POST');
  console.log(`Workers runtime checks passed: ${checks}`);
} finally {
  await mf.dispose();
}
