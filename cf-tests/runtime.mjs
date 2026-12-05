import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { anyRouterChallengeCookie } from '../src/anyrouterChallenge.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const packageVersion = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')).version;
const password = 'local-test-password-only';
const secret = 'local-test-encryption-key-32-characters-minimum';
let checks = 0;
let remoteCheckins = 0;
let importAuthType = 'cookie';
const importIdentities = new Map([
  ['fixture-workers-access-token', { id: '123', quota: 2500000 }],
  ['fixture-workers-second-token', { id: '456', quota: 4250000 }]
]);
const anyrouterChallengeHtml = await fs.readFile(new URL('../test/fixtures/anyrouter-challenge.html', import.meta.url), 'utf8');
const anyrouterChallengeValue = anyRouterChallengeCookie('https://anyrouter.top', anyrouterChallengeHtml);
let anyrouterClearance = 'fixture-workers-clearance';
let anyrouterSelfValid = true;
let anyrouterPostHtml = false;
let anyrouterRequireBrowserUserAgent = true;
const remoteRequests = [];
const anyRouterRequestsSince = index => remoteRequests.slice(index).filter(request => request.host === 'anyrouter.top');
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
    remoteRequests.push({ host: url.hostname, path: url.pathname, method: request.method, cookie: request.headers.get('cookie'), authorization: request.headers.get('authorization'), userAgent: request.headers.get('user-agent'), userId: request.headers.get('new-api-user') });
    if (url.hostname === 'cloudflare-dns.com' && url.pathname === '/dns-query') {
      const ipv6 = ['AAAA', '28'].includes(url.searchParams.get('type'));
      return Response.json({ Status: 0, Question: [{ name: 'example.com', type: ipv6 ? 28 : 1 }], Answer: ipv6 ? [] : [{ name: 'example.com', type: 1, TTL: 300, data: '93.184.216.34' }] });
    }
    if (!['example.com', 'import.example.com', 'anyrouter.top'].includes(url.hostname)) return Response.json({ error: `Unexpected outbound destination: ${url.hostname}${url.pathname}` }, { status: 502 });
    if (url.hostname === 'anyrouter.top') {
      const browserCookie = request.headers.get('cookie') || '';
      if (anyrouterRequireBrowserUserAgent && request.headers.get('user-agent') !== 'Fixture Workers Browser/1.0') return new Response('<html>fixture browser session required</html>', { headers: { 'content-type': 'text/html' } });
      if (!browserCookie.includes(`acw_tc=${anyrouterClearance}`) || !browserCookie.includes(`acw_sc__v2=${anyrouterChallengeValue}`)) return new Response(anyrouterChallengeHtml, { headers: { 'content-type': 'text/html', 'set-cookie': `acw_tc=${anyrouterClearance}; Path=/` } });
      if (url.pathname === '/api/user/self' && !anyrouterSelfValid) return Response.json({ success: true, data: { id: 999, quota: 2500000 } });
      if (request.method === 'POST' && anyrouterPostHtml) return new Response(anyrouterChallengeHtml, { headers: { 'content-type': 'text/html' } });
    }
    if (url.pathname === '/api/status') return Response.json({ success: true, data: { system_name: 'New API fixture', quota_per_unit: 500000 } });
    const bearerExpected = url.hostname === 'anyrouter.top' || (url.hostname === 'import.example.com' && importAuthType === 'bearer');
    const identity = url.hostname === 'import.example.com' && bearerExpected
      ? importIdentities.get((request.headers.get('authorization') || '').replace(/^Bearer /, ''))
      : { id: '123', quota: 2500000 };
    const validBearer = url.hostname === 'import.example.com' ? Boolean(identity) : request.headers.get('authorization') === 'Bearer fixture-workers-access-token';
    if (bearerExpected ? !validBearer || (url.hostname !== 'anyrouter.top' && request.headers.has('cookie')) : !request.headers.get('cookie') || request.headers.has('authorization')) return Response.json({ message: 'unauthorized' }, { status: 401 });
    if (url.pathname.startsWith('/api/user/') && request.headers.get('new-api-user') !== identity.id) return Response.json({ message: 'incorrect user id for this credential' }, { status: 401 });
    if (url.pathname === '/balance') return Response.json({ balance: 12.5 });
    if (url.pathname === '/checkin' && request.method === 'POST') { remoteCheckins++; return Response.json({ success: true, message: '签到成功' }); }
    if (url.pathname === '/api/user/self') return Response.json({ success: true, data: { id: Number(identity.id), quota: identity.quota } });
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
  const health = await json('/health');
  check(health.ok && health.version === packageVersion, 'real Workers runtime health reports the packaged service version');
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
  const importHeaders = { authorization: `Bearer ${rotated.token}`, 'content-type': 'application/json' };
  const checkImport = async userId => {
    const query = new URLSearchParams({ baseUrl: 'https://import.example.com' });
    if (userId !== undefined) query.set('userId', userId);
    const response = await mf.dispatchFetch(`https://hub.example/api/import/check?${query}`, { headers: importHeaders });
    assert.ok(response.ok);
    return response.json();
  };
  const secondPreflight = await checkImport('456');
  check(secondPreflight.exists === false && secondPreflight.siteExists === true, 'different user on an existing site is offered as a new account');
  check((await checkImport()).exists === false, 'legacy preflight without a user ID never suggests replacing a site account');
  const firstPreflight = await checkImport('123');
  check(firstPreflight.exists === true && firstPreflight.accountId === imported.account.id, 'preflight identifies the existing account by site and user ID');
  const firstBeforeSecondImport = JSON.parse((await raw.exec('SELECT value FROM hub_state WHERE id = 1'))[0].value).accounts.find(account => account.id === imported.account.id);
  const secondPayload = { name: '同站扩展第二账号', baseUrl: 'https://import.example.com', panelType: 'newapi', adapterId: 'new-api', userId: '456', authType: 'bearer', credential: 'fixture-workers-second-token' };
  const secondImportResponse = await mf.dispatchFetch('https://hub.example/api/import/account', { method: 'POST', headers: importHeaders, body: JSON.stringify(secondPayload) });
  const secondImport = await secondImportResponse.json();
  check(secondImportResponse.ok && secondImport.result === 'created' && secondImport.account.id !== imported.account.id, 'extension imports a second user on the same site into a separate account');
  const secondSavedState = (await raw.exec('SELECT value FROM hub_state WHERE id = 1'))[0].value;
  const secondSavedAccounts = JSON.parse(secondSavedState).accounts.filter(account => account.baseUrl === secondPayload.baseUrl);
  check(secondSavedAccounts.length === 2 && secondSavedAccounts.find(account => account.id === imported.account.id).credential === firstBeforeSecondImport.credential && !secondSavedState.includes(secondPayload.credential), 'second-user import preserves the first credential and encrypts the second credential independently');
  importIdentities.delete(secondPayload.credential);
  secondPayload.credential = 'fixture-workers-second-token-rotated';
  importIdentities.set(secondPayload.credential, { id: '456', quota: 4500000 });
  const secondUpdateResponse = await mf.dispatchFetch('https://hub.example/api/import/account', { method: 'POST', headers: importHeaders, body: JSON.stringify(secondPayload) });
  const secondUpdate = await secondUpdateResponse.json();
  check(secondUpdateResponse.ok && secondUpdate.result === 'updated' && secondUpdate.account.id === secondImport.account.id, 're-importing the second user updates only that user instead of the first site match');
  const secondUpdatedAccounts = JSON.parse((await raw.exec('SELECT value FROM hub_state WHERE id = 1'))[0].value).accounts.filter(account => account.baseUrl === secondPayload.baseUrl);
  check(secondUpdatedAccounts.length === 2 && secondUpdatedAccounts.find(account => account.id === imported.account.id).credential === firstBeforeSecondImport.credential && secondUpdatedAccounts.find(account => account.id === secondImport.account.id).credential !== secondSavedAccounts.find(account => account.id === secondImport.account.id).credential, 'credential rotation changes only the matching account and creates no duplicates');
  check((await checkImport('456')).accountId === secondImport.account.id, 'second-user preflight returns the second account rather than the first site match');
  await mf.unsafeEvictDurableObject('checkin-hub-workers-test', 'CheckinHub', { name: 'main' });
  const firstAfterEviction = await json(`/api/accounts/${imported.account.id}/poll`, 'POST');
  const secondAfterEviction = await json(`/api/accounts/${secondImport.account.id}/poll`, 'POST');
  check(firstAfterEviction.lastStatus === 'ok' && firstAfterEviction.balanceRaw === 2500000 && secondAfterEviction.lastStatus === 'ok' && secondAfterEviction.balanceRaw === 4500000, 'both users retain their own credentials and balances after Durable Object eviction');
  const beforeMultiUserPosts = remoteRequests.length;
  const beforeMultiUserCheckins = remoteCheckins;
  const firstUserCheckin = await json(`/api/accounts/${imported.account.id}/checkin`, 'POST');
  const secondUserCheckin = await json(`/api/accounts/${secondImport.account.id}/checkin`, 'POST');
  const multiUserPosts = remoteRequests.slice(beforeMultiUserPosts).filter(request => request.host === 'import.example.com' && request.method === 'POST');
  check(firstUserCheckin.lastCheckinStatus === 'ok' && secondUserCheckin.lastCheckinStatus === 'ok' && remoteCheckins === beforeMultiUserCheckins + 2 && multiUserPosts.length === 2 && multiUserPosts[0].userId === '123' && multiUserPosts[0].authorization === 'Bearer fixture-workers-access-token' && multiUserPosts[1].userId === '456' && multiUserPosts[1].authorization === 'Bearer fixture-workers-second-token-rotated', 'each persisted user signs in once using its own user ID and credential');
  await json(`/api/accounts/${secondImport.account.id}`, 'DELETE');
  const beforeAnyrouter = remoteCheckins;
  const beforeAnyrouterRequests = remoteRequests.length;
  const anyrouterResponse = await mf.dispatchFetch('https://hub.example/api/import/account', { method: 'POST', headers: { authorization: `Bearer ${rotated.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'AnyRouter 协议夹具', baseUrl: 'https://anyrouter.top', panelType: 'newapi', userId: '123', authType: 'bearer', credential: 'fixture-workers-access-token', browserCookie: 'acw_tc=fixture-workers-clearance', browserUserAgent: 'Fixture Workers Browser/1.0' }) });
  const anyrouterImported = await anyrouterResponse.json();
  check(anyrouterResponse.ok && anyrouterImported.verification.checkinSupported === true && remoteCheckins === beforeAnyrouter, 'AnyRouter import verifies Bearer and probes sign_in without a write');
  const handshakeRequests = anyRouterRequestsSince(beforeAnyrouterRequests);
  check(handshakeRequests.every(request => request.method === 'GET') && handshakeRequests[0].path === '/api/status' && handshakeRequests[1].path === '/api/status' && !handshakeRequests[0].cookie.includes('acw_sc__v2=') && handshakeRequests[1].cookie.includes(`acw_sc__v2=${anyrouterChallengeValue}`), 'AnyRouter import resolves one known read-only challenge before verification');
  const combinedState = (await raw.exec('SELECT value FROM hub_state ORDER BY id')).map(row => row.value).join('');
  const combinedAccount = JSON.parse(combinedState).accounts.find(account => account.id === anyrouterImported.account.id);
  check(Boolean(combinedAccount.browserCookie) && !combinedState.includes('fixture-workers-clearance') && !combinedState.includes(anyrouterChallengeValue), 'supplemental browser Cookie and renewed challenge are encrypted in SQLite');
  await mf.unsafeEvictDurableObject('checkin-hub-workers-test', 'CheckinHub', { name: 'main' });
  const beforePersistedPoll = remoteRequests.length;
  check((await json(`/api/accounts/${anyrouterImported.account.id}/poll`, 'POST')).lastStatus === 'ok' && anyRouterRequestsSince(beforePersistedPoll).every(request => request.cookie.includes(`acw_sc__v2=${anyrouterChallengeValue}`)), 'import saves the renewed probe Cookie and reuses it after eviction');
  anyrouterClearance = 'fixture-workers-renewed-clearance';
  const beforeCombinedCheckin = remoteRequests.length;
  const combinedCheckin = await json(`/api/accounts/${anyrouterImported.account.id}/checkin`, 'POST');
  check(combinedCheckin.lastCheckinStatus === 'ok' && remoteCheckins === beforeAnyrouter + 1, 'AnyRouter browser Cookie and User-Agent survive eviction for one sign_in POST');
  check(JSON.stringify(anyRouterRequestsSince(beforeCombinedCheckin).slice(0, 3).map(request => [request.method, request.path])) === JSON.stringify([['GET', '/api/user/self'], ['GET', '/api/user/self'], ['POST', '/api/user/sign_in']]), 'expired AnyRouter clearance is renewed by two self GETs before one POST');
  check(combinedCheckin.hasBrowserCookie && !('browserCookie' in combinedCheckin) && !('credential' in combinedCheckin), 'account action masks supplemental and primary credentials');
  const combinedView = (await json('/api/dashboard')).accounts.find(account => account.id === anyrouterImported.account.id);
  check(combinedView.hasBrowserCookie && !('browserCookie' in combinedView), 'dashboard masks supplemental browser Cookie');
  check(remoteRequests.filter(request => request.host === 'anyrouter.top' && request.path === '/api/status').every(request => request.cookie.includes('acw_tc=') && request.userAgent === 'Fixture Workers Browser/1.0' && !request.authorization), 'same-origin public metadata carries browser session but no Bearer token');
  check(remoteRequests.filter(request => request.host === 'anyrouter.top' && request.method === 'POST').every(request => request.path === '/api/user/sign_in'), 'AnyRouter never posts to the standard checkin route');
  await mf.unsafeEvictDurableObject('checkin-hub-workers-test', 'CheckinHub', { name: 'main' });
  const beforeRenewedPoll = remoteRequests.length;
  check((await json(`/api/accounts/${anyrouterImported.account.id}/poll`, 'POST')).lastStatus === 'ok' && anyRouterRequestsSince(beforeRenewedPoll).every(request => request.cookie.includes(`acw_tc=${anyrouterClearance}`)), 'runAccount persists renewed clearance across Durable Object eviction');
  anyrouterSelfValid = false;
  const beforeInvalidCheckin = remoteRequests.length;
  const invalidCheckin = await json(`/api/accounts/${anyrouterImported.account.id}/checkin`, 'POST');
  check(invalidCheckin.lastStatus === 'error' && anyRouterRequestsSince(beforeInvalidCheckin).every(request => request.method === 'GET') && remoteCheckins === beforeAnyrouter + 1, 'mismatched AnyRouter identity blocks every sign-in POST');
  anyrouterSelfValid = true;
  anyrouterPostHtml = true;
  const beforePostHtml = remoteRequests.length;
  const blockedPost = await json(`/api/accounts/${anyrouterImported.account.id}/checkin`, 'POST');
  check(blockedPost.lastStatus === 'error' && blockedPost.lastError.includes('访问验证页') && anyRouterRequestsSince(beforePostHtml).filter(request => request.method === 'POST').length === 1, 'AnyRouter POST verification page is reported without retrying POST');
  anyrouterPostHtml = false;
  anyrouterRequireBrowserUserAgent = false;
  const beforeLegacyAnyrouter = remoteRequests.length;
  const legacyAnyrouterResponse = await mf.dispatchFetch('https://hub.example/api/import/account', { method: 'POST', headers: { authorization: `Bearer ${rotated.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'AnyRouter 旧扩展夹具', baseUrl: 'https://anyrouter.top', panelType: 'newapi', adapterId: 'new-api', userId: '123', authType: 'bearer', credential: 'fixture-workers-access-token' }) });
  const legacyAnyrouter = await legacyAnyrouterResponse.json();
  const legacyAnyrouterRequests = anyRouterRequestsSince(beforeLegacyAnyrouter);
  check(legacyAnyrouterResponse.ok && legacyAnyrouter.result === 'updated' && legacyAnyrouterRequests.every(request => request.method === 'GET') && new Set(legacyAnyrouterRequests.map(request => request.userAgent)).size === 1 && !legacyAnyrouterRequests[0].cookie && legacyAnyrouterRequests.some(request => request.cookie?.includes(`acw_sc__v2=${anyrouterChallengeValue}`)), 'extension 1.0.4 Bearer-only payload imports through one server challenge handshake');
  const legacyState = (await raw.exec('SELECT value FROM hub_state WHERE id = 1'))[0].value;
  check(Boolean(JSON.parse(legacyState).accounts.find(account => account.id === anyrouterImported.account.id).browserCookie) && !legacyState.includes(anyrouterChallengeValue), 'legacy extension import persists newly acquired WAF Cookie encrypted');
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
