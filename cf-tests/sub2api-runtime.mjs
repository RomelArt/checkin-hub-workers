import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// In-memory protocol fixtures only: no request reaches the real public site.
const root = fileURLToPath(new URL('../', import.meta.url));
const workerName = 'checkin-hub-sub2api-test';
const origin = 'https://k40.shengqainbang.cn';
const adminPassword = 'fixture-admin-sub2api-only';
const users = [
  { id: '401', username: 'fixture-linxi-first', token: 'fixture-sub2api-first-access-token', balance: 1.25, free_balance: 12.5 },
  { id: '402', username: 'fixture-linxi-second', token: 'fixture-sub2api-second-access-token', balance: 10.5, free_balance: 4 }
];
const xingchi = { origin: 'https://xingchiapi.com', id: '403', token: 'fixture-sub2api-xingchi-access-token', balance: 18.25 };
const linxiLogin = { email: `${users[0].username}@example.test`, password: 'fixture-linxi-login-password' };
const linxiPairs = [
  { access: 'fixture-linxi-session-initial-access', refresh: 'fixture-linxi-session-initial-refresh', lifetime: 1 },
  { access: 'fixture-linxi-session-renewed-access', refresh: 'fixture-linxi-session-renewed-refresh', lifetime: 3600 },
  { access: 'fixture-linxi-session-final-access', refresh: 'fixture-linxi-session-final-refresh', lifetime: 3600 }
];
const tokens = new Map(users.map(user => [user.token, user]));
const states = new Map(users.map((user, index) => [user.id, { enabled: true, checked_in_today: index === 1, turnstile_required: false }]));
const returnedIds = new Map(users.map(user => [user.id, Number(user.id)]));
const requests = [];
const dailyClaims = new Map();
const dailyHosts = ['gogo.aiqingxiang.xyz','ai.chatflowsai.com'];
let ambiguousPost = false;
let currentLinxiPair = 0;
let xingchiClaimed = false;
let checks = 0;
function check(value, message) { assert.ok(value, message); checks++; console.log(`PASS ${message}`); }
const success = data => Response.json({ code: 0, message: 'success', data });
const statusFor = user => ({ ...states.get(user.id), check_in_date: '2026-12-05', balance: user.balance, free_balance: user.free_balance });
function issueLinxiPair(includeUser = false) {
  const { access, refresh, lifetime } = linxiPairs[currentLinxiPair];
  tokens.set(access, users[0]);
  return success({
    access_token: access, refresh_token: refresh, expires_in: lifetime, token_type: 'Bearer',
    ...(includeUser ? { user: { id: Number(users[0].id) } } : {})
  });
}
const options = convertV4MiniflareOptions({
  unsafeInspectDurableObjects: true,
  name: workerName,
  modules: true,
  scriptPath: path.join(root, '.build/worker.js'),
  compatibilityDate: '2026-12-05',
  compatibilityFlags: ['nodejs_compat'],
  bindings: { ADMIN_PASSWORD: adminPassword, APP_SECRET: 'fixture-sub2api-encryption-secret-at-least-32', NODE_ENV: 'production', TZ: 'Asia/Shanghai', AUTO_CHECKIN_HOUR: '8' },
  durableObjects: { HUB: { className: 'CheckinHub', useSQLite: true } },
  outboundService: async request => {
    const url = new URL(request.url);
    if (url.hostname === 'cloudflare-dns.com' && url.pathname === '/dns-query') {
      const ipv6 = ['AAAA', '28'].includes(url.searchParams.get('type'));
      const name = url.searchParams.get('name');
      return Response.json({ Status: 0, Question: [{ name, type: ipv6 ? 28 : 1 }], Answer: ipv6 ? [] : [{ name, type: 1, TTL: 300, data: '93.184.216.34' }] });
    }
    const accessToken = (request.headers.get('authorization') || '').replace(/^Bearer /, '');
    const user = tokens.get(accessToken);
    const observation = { host: url.hostname, path: url.pathname, method: request.method, identity: user?.id || null, hasCookie: request.headers.has('cookie'), newApiUser: request.headers.get('new-api-user'), accessPair: linxiPairs.findIndex(pair => pair.access === accessToken), body: undefined };
    requests.push(observation);
    if (dailyHosts.includes(url.hostname)) {
      const chat = url.hostname === dailyHosts[1];
      const id = chat ? 72 : 71;
      const access = 'fixture-daily-' + id;
      const claimed = dailyClaims.has(id);
      if (url.pathname === '/api/v1/settings/public') return success({site_name:'test',turnstile_enabled:false});
      if (url.pathname === '/api/v1/auth/login' && request.method === 'POST') {
        return success({user:{id},access_token:access,refresh_token:access+'-refresh',expires_in:3600});
      }
      if (accessToken !== access || observation.hasCookie || observation.newApiUser) return new Response(null,{status:401});
      if (url.pathname === '/api/v1/auth/me') return success({id,balance:claimed?60:10});
      const route = chat ? '/api/checkin' : '/api/v1/check-in';
      if (url.pathname === route + '/status' && request.method === 'GET') {
        return success(chat ? {can_checkin:!claimed,checked_in_at:claimed ? new Date().toISOString() : null,
          period_key:new Date(Date.now()-4*3600000).toISOString().slice(0,10), balance:claimed?60:10}
          : {enabled:true,checked_in_today:claimed});
      }
      if (url.pathname === route && request.method === 'POST' && (await request.text()) === '') {
        dailyClaims.set(id,(dailyClaims.get(id)||0)+1);
        return success(chat ? {amount:50} : {reward_amount:50,already_checked_in:false});
      }
      return new Response(null,{status:404});
    }
    if (url.origin === xingchi.origin) {
      if (accessToken !== xingchi.token || observation.hasCookie || observation.newApiUser || request.headers.get('x-user-ui-request') !== '1') {
        return Response.json({ code: 'UNAUTHORIZED' }, { status: 401 });
      }
      observation.identity = xingchi.id;
      if (url.pathname === '/api/v1/auth/me' && request.method === 'GET') return success({ id: Number(xingchi.id), balance: xingchi.balance });
      if (url.pathname === '/api/v1/user/checkin') {
        const checkinStatus = () => ({ enabled: true, claimed_today: xingchiClaimed, amount: 300, total_count: xingchiClaimed ? 1 : 0, total_amount: xingchiClaimed ? 300 : 0 });
        if (request.method === 'GET') return success(checkinStatus());
        if (request.method === 'POST' && (await request.text()) === '' && !xingchiClaimed) {
          xingchiClaimed = true;
          return success({ status: checkinStatus(), amount: 300 });
        }
      }
      return new Response('404 page not found', { status: 404 });
    }
    if (url.origin !== origin) return Response.json({ code: 'FIXTURE_UNKNOWN_ORIGIN' }, { status: 502 });
    if (url.pathname === '/api/v1/settings/public' && request.method === 'GET') return success({ site_name: '林夕 Sub2API fixture', registration_enabled: true, turnstile_enabled: false });
    if (url.pathname === '/api/v1/auth/login' && request.method === 'POST') {
      const body = await request.json();
      if (accessToken || body.email !== linxiLogin.email || body.password !== linxiLogin.password || Object.keys(body).length !== 2) {
        return Response.json({ code: 'INVALID_LOGIN', message: 'Fixture rejected the ordinary email/password login' }, { status: 401 });
      }
      currentLinxiPair = 0;
      return issueLinxiPair(true);
    }
    if (url.pathname === '/api/v1/auth/refresh' && request.method === 'POST') {
      const body = await request.json();
      observation.refreshPair = linxiPairs.findIndex(pair => pair.refresh === body.refresh_token);
      if (accessToken || observation.refreshPair !== currentLinxiPair || currentLinxiPair >= linxiPairs.length - 1 || Object.keys(body).length !== 1) {
        return Response.json({ code: 'INVALID_REFRESH_TOKEN', message: 'Fixture accepts only the current refresh token' }, { status: 401 });
      }
      tokens.delete(linxiPairs[currentLinxiPair].access);
      currentLinxiPair++;
      return issueLinxiPair();
    }
    if (!user || observation.hasCookie || observation.newApiUser) return Response.json({ code: 'UNAUTHORIZED', message: 'Fixture requires only a valid Bearer access token' }, { status: 401 });
    if (url.pathname === '/api/v1/auth/me' && request.method === 'GET') {
      // The second user exercises the fork's check-in-status balance fallback.
      return success({ id: returnedIds.get(user.id), username: user.username, email: `${user.username}@example.test`, status: 'active', balance: user.balance, ...(user.id === users[0].id ? { free_balance: user.free_balance } : {}) });
    }
    if (url.pathname === '/api/v1/check-in/status' && request.method === 'GET') return success(statusFor(user));
    if (url.pathname === '/api/v1/check-in' && request.method === 'POST') {
      observation.body = await request.json();
      if (states.get(user.id).turnstile_required) return Response.json({ code: 'TURNSTILE_REQUIRED', message: 'Fixture requires captcha' }, { status: 400 });
      if (ambiguousPost) return success({ reward_amount: 0.75 });
      const already = states.get(user.id).checked_in_today;
      states.get(user.id).checked_in_today = true;
      if (!already) user.free_balance += 0.75;
      return success({ ...statusFor(user), already_checked_in: already, reward_amount: already ? 0 : 0.75, today_pool: 'free' });
    }
    return Response.json({ code: 'FIXTURE_UNSUPPORTED_ENDPOINT' }, { status: 404 });
  },
  serviceBindings: { ASSETS: async () => new Response('fixture asset') }
});
options.workers.push(convertV4MiniflareOptions({
  name: 'sub2api-scheduler-driver',
  modules: true,
  compatibilityDate: '2026-12-05',
  script: `export default { async fetch(request, env) { return Response.json(await env.HUB.getByName('main').tick(Number(new URL(request.url).searchParams.get('time')))); } };`,
  durableObjects: { HUB: { className: 'CheckinHub', scriptName: workerName } }
}).workers[0]);
const mf = new Miniflare(options);
let hubCookie = '';
const fixtureSecrets = [linxiLogin.password, xingchi.token, ...users.map(user => user.token), ...linxiPairs.flatMap(pair => [pair.access, pair.refresh])];
function noCredentials(value) {
  const encoded = JSON.stringify(value);
  return fixtureSecrets.every(secret => !encoded.includes(secret));
}
const encrypted = value => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
const request = (pathname, method = 'GET', body) => mf.dispatchFetch(`https://hub.example${pathname}`, {
  method, headers: { ...(hubCookie ? { cookie: hubCookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) })
});
async function json(pathname, method = 'GET', body) {
  const response = await request(pathname, method, body);
  const value = await response.json();
  assert.ok(noCredentials(value), `${pathname} must mask fixture credentials`);
  assert.ok(response.ok, `${pathname}: HTTP ${response.status}`);
  return value;
}
const payload = user => ({ name: `林夕 fixture ${user.id}`, baseUrl: origin, panelType: 'sub2api', adapterId: 'sub2api', userId: user.id, authType: 'bearer', credential: user.token });
const evict = () => mf.unsafeEvictDurableObject(workerName, 'CheckinHub', { name: 'main' });
try {
  const login = await request('/api/login', 'POST', { password: adminPassword });
  check(login.ok, 'Sub2API fixture authenticates the compiled Workers API');
  hubCookie = login.headers.get('set-cookie').split(';')[0];
  const importToken = (await json('/api/import/token', 'POST')).token;
  const importRequest = body => mf.dispatchFetch('https://hub.example/api/import/account', { method: 'POST', headers: { authorization: `Bearer ${importToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const imported = [];
  for (const user of users) {
    const before = requests.length;
    const response = await importRequest(payload(user));
    const result = await response.json();
    check(response.ok && result.result === 'created' && result.account.adapterId === 'sub2api', 'browser import selects the registered Sub2API adapter');
    check(result.verification.checkinSupported === true && requests.slice(before).every(call => call.method === 'GET') && requests.slice(before).some(call => call.path === '/api/v1/auth/me' && call.identity === user.id), 'Sub2API import verifies identity and capability using GET only');
    check(noCredentials(result), 'browser import response never returns its access token');
    imported.push(result.account);
  }
  const raw = await mf.unsafeGetDurableObjectStorage(workerName, 'CheckinHub', { name: 'main' });
  const stored = async () => JSON.parse((await raw.exec('SELECT value FROM hub_state ORDER BY id')).map(row => row.value).join(''));
  const initial = await stored();
  check(imported[0].id !== imported[1].id && initial.accounts.length === 2, 'same-site Sub2API users remain separate accounts');
  check(noCredentials(initial) && initial.accounts.every(account => encrypted(account.credential)), 'each Sub2API access token is encrypted in SQLite');
  check(initial.accounts.every(account => account.panelType === 'sub2api' && account.adapterId === 'sub2api' && account.authType === 'bearer'), 'Sub2API identity and protocol survive import normalization');
  check(initial.accounts.every(account => account.balanceRaw === users.find(user => user.id === account.userId).balance + users.find(user => user.id === account.userId).free_balance && account.quotaPerUnit === 1), 'both balance pools persist in dollar units without New API quota conversion');
  const beforeMismatch = requests.length;
  const mismatchResponse = await importRequest({ ...payload(users[0]), userId: '999' });
  const mismatch = await mismatchResponse.json();
  check(mismatchResponse.status === 400 && /ID|身份|账号/.test(mismatch.error) && noCredentials(mismatch), 'mismatched imported user ID is rejected without exposing the token');
  check((await stored()).accounts.length === 2 && requests.slice(beforeMismatch).every(call => call.method === 'GET'), 'failed identity verification saves no account and sends no write');
  await evict();
  for (const [index, account] of imported.entries()) {
    const before = requests.length;
    const result = await json(`/api/accounts/${account.id}/poll`, 'POST');
    check(result.lastStatus === 'ok' && result.balanceRaw === users[index].balance + users[index].free_balance && requests.slice(before).filter(call => call.path !== '/api/v1/settings/public').every(call => call.identity === users[index].id && call.method === 'GET'), 'polling after eviction restores each user token and its own balance');
    check(/免费/.test(result.balance) && /付费/.test(result.balance) && !('credential' in result), 'poll response shows separate balance pools and masks credentials');
  }
  const beforeAlready = requests.length;
  const already = await json(`/api/accounts/${imported[1].id}/checkin`, 'POST');
  check(already.lastCheckinStatus === 'already' && requests.slice(beforeAlready).every(call => call.method === 'GET'), 'an already checked-in account never submits a redundant POST');
  const beforeSuccess = requests.length;
  const signed = await json(`/api/accounts/${imported[0].id}/checkin`, 'POST');
  const successfulCalls = requests.slice(beforeSuccess);
  const posts = successfulCalls.filter(call => call.method === 'POST');
  check(signed.lastStatus === 'ok' && signed.lastCheckinStatus === 'ok' && posts.length === 1 && posts[0].path === '/api/v1/check-in' && posts[0].identity === users[0].id, 'one eligible account signs in once through the Sub2API POST endpoint');
  check(posts[0].body?.turnstile_token === '' && Object.keys(posts[0].body).length === 1, 'the normal sign-in body contains only the empty optional Turnstile token');
  check(signed.balanceRaw === users[0].balance + users[0].free_balance && successfulCalls.findIndex(call => call.path === '/api/v1/check-in/status') < successfulCalls.findIndex(call => call.method === 'POST'), 'the adapter checks status before writing and returns the rewarded balance');
  await evict();
  const afterSuccess = (await json('/api/dashboard')).accounts.find(account => account.id === imported[0].id);
  check(afterSuccess.lastCheckinStatus === 'ok' && afterSuccess.balanceRaw === signed.balanceRaw, 'successful Sub2API reward state persists across Durable Object eviction');
  states.get(users[0].id).checked_in_today = false;
  states.get(users[0].id).turnstile_required = true;
  const beforeCaptcha = requests.length;
  const captcha = await json(`/api/accounts/${imported[0].id}/checkin`, 'POST');
  check(captcha.lastCheckinStatus === 'error' && requests.slice(beforeCaptcha).every(call => call.method === 'GET') && /验证|Turnstile/i.test(captcha.lastError || captcha.lastCheckinMessage), 'required captcha stops automatic sign-in before any POST');
  states.get(users[0].id).turnstile_required = false;
  ambiguousPost = true;
  const beforeAmbiguous = requests.length;
  const uncertain = await json(`/api/accounts/${imported[0].id}/checkin`, 'POST');
  check(uncertain.lastCheckinStatus === 'error' && requests.slice(beforeAmbiguous).filter(call => call.method === 'POST').length === 1, 'a POST without confirmed checked_in_today never reports success or retries');
  ambiguousPost = false;
  returnedIds.set(users[0].id, 999);
  const beforeWrongUser = requests.length;
  const wrongUser = await json(`/api/accounts/${imported[0].id}/checkin`, 'POST');
  check(wrongUser.lastCheckinStatus === 'error' && requests.slice(beforeWrongUser).every(call => call.method === 'GET'), 'identity mismatch during a later run stops sign-in before any write');
  returnedIds.set(users[0].id, Number(users[0].id));
  tokens.delete(users[0].token);
  const beforeExpired = requests.length;
  const expired = await json(`/api/accounts/${imported[0].id}/poll`, 'POST');
  check(expired.lastStatus === 'error' && requests.slice(beforeExpired).every(call => call.method === 'GET'), 'expired Bearer credentials surface as an error without attempting credential refresh');

  const sessionRoute = `/api/accounts/${imported[0].id}/linxi-session`;
  const otherSessionRoute = `/api/accounts/${imported[1].id}/linxi-session`;
  const beforeMismatchSession = requests.length;
  const mismatchedSession = await request(otherSessionRoute, 'POST', linxiLogin);
  check(mismatchedSession.status === 400 && noCredentials(await mismatchedSession.json()) && !requests.slice(beforeMismatchSession).some(call => call.path === '/api/v1/check-in' && call.method === 'POST'), '林夕 login for a different user is rejected without exposing credentials or signing in');
  const otherSaved = (await stored()).accounts.find(account => account.id === imported[1].id);
  check(!otherSaved.linxiSession && otherSaved.credential === initial.accounts.find(account => account.id === otherSaved.id).credential, 'the mismatched login leaves the other account unchanged');

  const beforeSetup = requests.length;
  const configured = await json(sessionRoute, 'POST', linxiLogin);
  const setupCalls = requests.slice(beforeSetup);
  const setupWrites = setupCalls.filter(call => call.method === 'POST');
  check(configured.linxiSessionAvailable === true && configured.linxiSessionConfigured === true && !('credential' in configured) && !('linxiSession' in configured), '林夕 session setup responds with readiness and masks its session data');
  check(setupWrites.length === 1 && setupWrites[0].path === '/api/v1/auth/login' && setupCalls.some(call => call.path === '/api/v1/auth/me' && call.method === 'GET' && call.identity === users[0].id && call.accessPair === 0), '林夕 session setup logs in once and verifies the new identity without checking in or refreshing');
  const seeded = await stored();
  const seedAccount = seeded.accounts.find(account => account.id === imported[0].id);
  check(encrypted(seedAccount.credential) && encrypted(seedAccount.linxiSession?.refreshCredential) && Number.isFinite(seedAccount.linxiSession.accessExpiresAt) && noCredentials(seeded), 'SQLite stores both 林夕 tokens encrypted with the access expiry and without the login password');

  await evict();
  const beforeRotation = requests.length;
  const signs = await Promise.all([json(`/api/accounts/${imported[0].id}/checkin`, 'POST'), json(`/api/accounts/${imported[0].id}/checkin`, 'POST')]);
  const rotationCalls = requests.slice(beforeRotation);
  const renewalCalls = rotationCalls.filter(call => call.path === '/api/v1/auth/refresh');
  const checkinCalls = rotationCalls.filter(call => call.path === '/api/v1/check-in' && call.method === 'POST');
  check(renewalCalls.length === 1 && renewalCalls[0].method === 'POST' && renewalCalls[0].refreshPair === 0 && !rotationCalls.some(call => call.accessPair === 0), 'the nearly expired 林夕 session renews once before authenticated requests');
  check(signs.some(result => result.lastCheckinStatus === 'ok') && signs.some(result => result.lastCheckinStatus === 'already') && checkinCalls.length === 1 && checkinCalls[0].accessPair === 1, 'concurrent 林夕 check-in requests use the rotated session and submit one check-in POST');
  const rotated = await stored();
  const rotatedAccount = rotated.accounts.find(account => account.id === imported[0].id);
  check(encrypted(rotatedAccount.credential) && encrypted(rotatedAccount.linxiSession?.refreshCredential) && rotatedAccount.credential !== seedAccount.credential && rotatedAccount.linxiSession.refreshCredential !== seedAccount.linxiSession.refreshCredential && rotatedAccount.linxiSession.accessExpiresAt > seedAccount.linxiSession.accessExpiresAt && noCredentials(rotated), 'a successful 林夕 renewal persists the new encrypted pair and later expiry');

  await evict();
  const beforeReopened = requests.length;
  const reopened = await json(`/api/accounts/${imported[0].id}/poll`, 'POST');
  const reopenedCalls = requests.slice(beforeReopened);
  check(reopened.lastStatus === 'ok' && reopenedCalls.some(call => call.path === '/api/v1/auth/me' && call.accessPair === 1) && reopenedCalls.every(call => call.method === 'GET'), '林夕 polling after eviction restores the rotated access token without refreshing again');
  rotatedAccount.linxiSession.accessExpiresAt = Date.now() - 1;
  await raw.exec('UPDATE hub_state SET value = ? WHERE id = 1', JSON.stringify(rotated));
  await evict();
  const beforeNextRenewal = requests.length;
  const renewed = await json(`/api/accounts/${imported[0].id}/poll`, 'POST');
  const secondRenewalCalls = requests.slice(beforeNextRenewal);
  const refreshAfterEviction = secondRenewalCalls.filter(call => call.path === '/api/v1/auth/refresh');
  check(renewed.lastStatus === 'ok' && refreshAfterEviction.length === 1 && refreshAfterEviction[0].refreshPair === 1 && secondRenewalCalls.some(call => call.path === '/api/v1/auth/me' && call.accessPair === 2), 'the next renewal after eviction uses the saved rotated refresh token instead of its consumed predecessor');

  const beforeClear = requests.length;
  const cleared = await json(sessionRoute, 'DELETE');
  const clearedState = await stored();
  const clearedAccount = clearedState.accounts.find(account => account.id === imported[0].id);
  check(cleared.linxiSessionConfigured === false && cleared.hasCredential === false && !clearedAccount.linxiSession && !clearedAccount.credential && requests.length === beforeClear, 'clearing 林夕 removes the Hub session and access without an upstream logout');
  check(clearedState.accounts.find(account => account.id === otherSaved.id).credential === otherSaved.credential && noCredentials(clearedState), 'clearing 林夕 leaves the other account intact and no fixture credentials in plaintext');
  const beforeXingchi = requests.length;
  const xingchiResponse = await importRequest({ ...payload(xingchi), baseUrl: xingchi.origin, name: '星驰 fixture' });
  const xingchiImport = await xingchiResponse.json();
  check(xingchiResponse.ok && xingchiImport.result === 'created' && xingchiImport.verification.checkinSupported === true
    && xingchiImport.verification.balance === '$18.25' && xingchiImport.autoTagged && noCredentials(xingchiImport), 'Xingchi import confirms identity, balance, and automatic check-in capability');
  check(requests.slice(beforeXingchi).map(call => `${call.method} ${call.path}`).join('|')
    === 'GET /api/v1/auth/me|GET /api/v1/user/checkin', 'Xingchi import probes only the dashboard endpoints and performs no writes');
  for (const account of imported) await json(`/api/accounts/${account.id}/tags`, 'POST', { tags: [] });
  const driver = await mf.getWorker('sub2api-scheduler-driver');
  const tick = await driver.fetch(`https://driver.test/?time=${Date.UTC(2026, 11, 6, 0)}`);
  check(tick.ok && (await tick.json()).pending === 3, 'automatically tagged Xingchi is queued for balance polling and daily check-in');
  const deadline = Date.now() + 12000;
  while (!xingchiClaimed && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 200));
  const xingchiId = xingchiImport.account.id;
  const checked = await json(`/api/accounts/${xingchiId}/checkin`, 'POST');
  const xingchiCalls = requests.slice(beforeXingchi);
  check(xingchiClaimed && checked.lastCheckinStatus === 'already' && checked.balance === '$18.25'
    && xingchiCalls.filter(call => call.method === 'POST' && call.path === '/api/v1/user/checkin').length === 1
    && xingchiCalls.every(call => call.identity === xingchi.id), 'the scheduled Xingchi claim uses a single POST and another check-in observes the existing claim');
  check(requests.every(call => !call.newApiUser && !call.hasCookie && call.path.startsWith('/api/v1/')), 'Sub2API never sends New API headers, cookies or legacy routes');
  check(noCredentials(await json('/api/dashboard')) && noCredentials(await json('/api/logs')), 'dashboard and logs remain free of all Sub2API credentials');
  await json('/api/accounts/'+xingchiId+'/tags','POST',{tags:[]});
  const oldState = await stored();
  oldState.webCheckins = {qingxiang:{period:'2026-12-17'},chatflows:{period:'2026-12-17'}};
  await raw.exec('UPDATE hub_state SET value = ? WHERE id = 1', JSON.stringify(oldState));
  await evict();
  const cards = async () => (await json('/api/dashboard')).accounts.filter(a=>a.daily);
  const targets = await cards();
  check(targets.length===2 && targets.every(a=>a.daily.pending && a.tags.includes('自动签到') && a.manualPeriod === '2026-12-17' && !a.lastCheckinStatus), 'both web records migrate to tagged accounts without fabricated cloud success');
  check((await cards()).length===2, 'dashboard migration is idempotent');
  const checkpoint = requests.length;
  for (const a of targets) {
    const linked = await json('/api/accounts/'+a.id+'/linxi-session','POST',linxiLogin);
    check(linked.linxiSessionConfigured && !linked.daily.pending && linked.checkinSupported && linked.userId, 'link and validate '+a.name);
  }
  check(!dailyClaims.size && !JSON.stringify(await stored()).includes('fixture-daily-'), 'connection is read-only for check-in and secrets stay encrypted');
  const drive = async hour => {
    const result = await driver.fetch('https://driver.test/?time='+Date.UTC(2026,11,7,hour));
    assert.ok(result.ok);
  };
  const waitClaim = async id => {
    const end = Date.now()+16000;
    while (!dailyClaims.has(id) && Date.now()<end) await new Promise(resolve=>setTimeout(resolve,150));
  };
  await drive(0);
  await waitClaim(71);
  check(dailyClaims.get(71)===1 && !dailyClaims.has(72),'08:00 runs Qingxiang only');
  await drive(4);
  await waitClaim(72);
  check(dailyClaims.get(72)===1, '12:00 runs Chatflows after reset');
  for (const a of targets) {
    const result = await json('/api/accounts/'+a.id+'/checkin','POST');
    check(result.lastCheckinStatus==='already' && result.balance==='$60.00' && !result.daily.pending, 'manual check-in observes scheduled result for '+a.name);
  }
  check(dailyClaims.get(71)===1 && dailyClaims.get(72)===1 && requests.slice(checkpoint).every(r=>!r.hasCookie && !r.newApiUser), 'no duplicate claims and no cross-protocol headers');
  console.log(`Sub2API Workers checks passed: ${checks}`);
} finally {
  await mf.dispose();
}
