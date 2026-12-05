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
const tokens = new Map(users.map(user => [user.token, user]));
const states = new Map(users.map((user, index) => [user.id, { enabled: true, checked_in_today: index === 1, turnstile_required: false }]));
const returnedIds = new Map(users.map(user => [user.id, Number(user.id)]));
const requests = [];
let ambiguousPost = false;
let checks = 0;
function check(value, message) { assert.ok(value, message); checks++; console.log(`PASS ${message}`); }
const success = data => Response.json({ code: 0, message: 'success', data });
const statusFor = user => ({ ...states.get(user.id), check_in_date: '2026-12-05', balance: user.balance, free_balance: user.free_balance });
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
    const user = tokens.get((request.headers.get('authorization') || '').replace(/^Bearer /, ''));
    const observation = { host: url.hostname, path: url.pathname, method: request.method, identity: user?.id || null, hasCookie: request.headers.has('cookie'), newApiUser: request.headers.get('new-api-user'), body: undefined };
    requests.push(observation);
    if (url.origin !== origin) return Response.json({ code: 'FIXTURE_UNKNOWN_ORIGIN' }, { status: 502 });
    if (url.pathname === '/api/v1/settings/public' && request.method === 'GET') return success({ site_name: '林夕 Sub2API fixture', registration_enabled: true, turnstile_enabled: false });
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
const mf = new Miniflare(options);
let hubCookie = '';
const noCredentials = value => users.every(user => !JSON.stringify(value).includes(user.token));
const request = (pathname, method = 'GET', body) => mf.dispatchFetch(`https://hub.example${pathname}`, {
  method, headers: { ...(hubCookie ? { cookie: hubCookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) })
});
async function json(pathname, method = 'GET', body) {
  const response = await request(pathname, method, body);
  const value = await response.json();
  assert.ok(noCredentials(value), `${pathname} must mask fixture access tokens`);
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
  check(noCredentials(initial) && initial.accounts.every(account => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(account.credential)), 'each Sub2API access token is encrypted in SQLite');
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
  check(requests.every(call => !call.newApiUser && !call.hasCookie && call.path.startsWith('/api/v1/')), 'Sub2API never sends New API headers, cookies or legacy routes');
  check(noCredentials(await json('/api/dashboard')) && noCredentials(await json('/api/logs')), 'dashboard and logs remain free of all Sub2API access tokens');
  console.log(`Sub2API Workers checks passed: ${checks}`);
} finally {
  await mf.dispose();
}
