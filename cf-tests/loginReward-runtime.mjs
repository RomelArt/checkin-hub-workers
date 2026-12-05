import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root = fileURLToPath(new URL('../', import.meta.url));
const workerName = 'checkin-hub-login-reward-test';
const adminPassword = 'fixture-admin-login-reward-only';
const fixtureUsers = [
  { id: '101', username: 'fixture-primary', password: 'fixture-primary-password', quota: 1500000 },
  { id: '202', username: 'fixture-secondary', password: 'fixture-secondary-password', quota: 3000000 }
];
const initialSessions = new Map(fixtureUsers.map(user => [`fixture-initial-${user.id}`, user]));
const sessions = new Map(initialSessions);
const loginCounts = new Map(fixtureUsers.map(user => [user.id, 0]));
const rewardEvidence = new Map(fixtureUsers.map(user => [user.id, true]));
const requests = [];
let checks = 0;
function check(value, message) { assert.ok(value, message); checks++; console.log(`PASS ${message}`); }
const options = convertV4MiniflareOptions({
  unsafeInspectDurableObjects: true,
  name: workerName,
  modules: true,
  scriptPath: path.join(root, '.build/worker.js'),
  compatibilityDate: '2026-12-05',
  compatibilityFlags: ['nodejs_compat'],
  bindings: { ADMIN_PASSWORD: adminPassword, APP_SECRET: 'fixture-login-reward-encryption-secret-at-least-32', NODE_ENV: 'production', TZ: 'Asia/Shanghai', AUTO_CHECKIN_HOUR: '8' },
  durableObjects: { HUB: { className: 'CheckinHub', useSQLite: true } },
  outboundService: async request => {
    const url = new URL(request.url);
    if (url.hostname === 'cloudflare-dns.com' && url.pathname === '/dns-query') {
      const ipv6 = ['AAAA', '28'].includes(url.searchParams.get('type'));
      return Response.json({ Status: 0, Question: [{ name: url.searchParams.get('name'), type: ipv6 ? 28 : 1 }], Answer: ipv6 ? [] : [{ name: url.searchParams.get('name'), type: 1, TTL: 300, data: '93.184.216.34' }] });
    }
    const observation = { host: url.hostname, path: url.pathname, method: request.method, hasCookie: request.headers.has('cookie'), hasAuthorization: request.headers.has('authorization'), userId: request.headers.get('new-api-user'), identity: null };
    requests.push(observation);
    if (url.origin !== 'https://ps.air-outer.com') return Response.json({ success: false }, { status: 502 });
    if (url.pathname === '/api/status') return Response.json({ success: true, data: { system_name: 'Agent Router', quota_per_unit: 500000, turnstile_check: false } });
    if (url.pathname === '/api/user/login' && request.method === 'POST') {
      const body = await request.json();
      const user = fixtureUsers.find(item => body.username === item.username && body.password === item.password);
      if (!user || observation.hasCookie || observation.hasAuthorization) return Response.json({ success: false }, { status: 401 });
      observation.identity = user.id;
      const count = loginCounts.get(user.id) + 1;
      loginCounts.set(user.id, count);
      const session = `fixture-fresh-${user.id}-${count}`;
      sessions.set(session, user);
      const data = { id: Number(user.id), quota: user.quota };
      if (rewardEvidence.has(user.id)) data.checked_in = rewardEvidence.get(user.id);
      return Response.json({ success: true, data }, { headers: { 'set-cookie': `session=${session}; Path=/; HttpOnly; Secure; SameSite=Lax` } });
    }
    if (url.pathname === '/api/user/self' && request.method === 'GET') {
      const session = /(?:^|;\s*)session=([^;]+)/.exec(request.headers.get('cookie') || '')?.[1];
      const user = sessions.get(session);
      observation.identity = user?.id || null;
      if (!user || observation.userId !== user.id || observation.hasAuthorization) return Response.json({ success: false }, { status: 401 });
      return Response.json({ success: true, data: { id: Number(user.id), quota: user.quota } });
    }
    return Response.json({ success: false, message: 'Fixture forbids unsupported endpoint' }, { status: 404 });
  },
  serviceBindings: { ASSETS: async () => new Response('fixture asset') }
});
options.workers.push(convertV4MiniflareOptions({
  name: 'login-reward-scheduler-driver', modules: true, compatibilityDate: '2026-12-05',
  script: `export default { async fetch(request, env) { return Response.json(await env.HUB.getByName('main').tick(Number(new URL(request.url).searchParams.get('time')))); } };`,
  durableObjects: { HUB: { className: 'CheckinHub', scriptName: workerName } }
}).workers[0]);
const mf = new Miniflare(options);
let hubCookie = '';
const request = (pathname, method = 'GET', body) => mf.dispatchFetch(`https://hub.example${pathname}`, {
  method, headers: { ...(hubCookie ? { cookie: hubCookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) })
});
const noSecrets = value => fixtureUsers.every(user => !JSON.stringify(value).includes(user.password));
async function json(pathname, method = 'GET', body) {
  const response = await request(pathname, method, body);
  const value = await response.json();
  assert.ok(noSecrets(value), 'API response must not contain login passwords');
  assert.ok(response.ok, `${pathname}: HTTP ${response.status}`);
  return value;
}
const accountPayload = user => ({ name: `PS fixture ${user.id}`, baseUrl: 'https://ps.air-outer.com', panelType: 'newapi', userId: user.id, authType: 'cookie', credential: `session=fixture-initial-${user.id}`, loginUsername: user.username, loginPassword: user.password, loginRewardEnabled: true, tags: [] });
const evict = () => mf.unsafeEvictDurableObject(workerName, 'CheckinHub', { name: 'main' });
const tick = async time => {
  const driver = await mf.getWorker('login-reward-scheduler-driver');
  return (await driver.fetch(`https://driver.test/?time=${time}`)).json();
};
const totalLogins = () => [...loginCounts.values()].reduce((a, b) => a + b, 0);

try {
  const login = await request('/api/login', 'POST', { password: adminPassword });
  check(login.ok, 'login-reward fixture authenticates the real Workers API');
  hubCookie = login.headers.get('set-cookie').split(';')[0];
  const first = await json('/api/accounts', 'POST', accountPayload(fixtureUsers[0]));
  const second = await json('/api/accounts', 'POST', accountPayload(fixtureUsers[1]));
  const raw = await mf.unsafeGetDurableObjectStorage(workerName, 'CheckinHub', { name: 'main' });
  const stored = async () => JSON.parse((await raw.exec('SELECT value FROM hub_state ORDER BY id')).map(row => row.value).join(''));
  const initial = await stored();
  check(first.id !== second.id && initial.accounts.length === 2, 'password reward configuration preserves two distinct users on the same site');
  check(noSecrets(initial) && initial.accounts.every(account => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(account.loginPassword)), 'each login password is independently encrypted in SQLite');
  const configured = await json('/api/dashboard');
  check(configured.accounts.every(account => account.hasLoginPassword && account.loginRewardConfigured && account.checkinMode === 'login' && !('loginPassword' in account)), 'dashboard projects readiness without exposing encrypted or plaintext passwords');
  check(configured.accounts.every(account => account.tags.includes('自动签到')) && configured.pollTags.includes('自动签到'), 'enabling login rewards joins both accounts to automatic processing');
  const firstEncryptedPassword = initial.accounts.find(account => account.id === first.id).loginPassword;
  await json('/api/accounts', 'POST', { ...accountPayload(fixtureUsers[0]), id: first.id, loginPassword: '', credential: '' });
  check((await stored()).accounts.find(account => account.id === first.id).loginPassword === firstEncryptedPassword, 'blank password edits preserve the saved password for the same identity');
  for (const change of [{ baseUrl: 'https://example.com' }, { panelType: 'generic' }, { userId: '' }]) {
    const rejected = await request('/api/accounts', 'POST', { ...accountPayload(fixtureUsers[0]), ...change });
    check(rejected.status === 400 && noSecrets(await rejected.json()), 'invalid password reward configuration is rejected without disclosing credentials');
  }
  const originalCredentials = new Map((await stored()).accounts.map(account => [account.id, account.credential]));
  await evict();
  for (const [saved, user] of [[first, fixtureUsers[0]], [second, fixtureUsers[1]]]) {
    const before = requests.length;
    const result = await json(`/api/accounts/${saved.id}/checkin`, 'POST');
    const calls = requests.slice(before);
    if (result.lastCheckinStatus !== 'ok') console.error(JSON.stringify({ lastStatus: result.lastStatus, lastCheckinStatus: result.lastCheckinStatus, lastError: result.lastError, requests: calls.map(call => ({ path: call.path, method: call.method, identity: call.identity, userId: call.userId, hasCookie: call.hasCookie, hasAuthorization: call.hasAuthorization })) }));
    check(result.lastCheckinStatus === 'ok' && result.balanceRaw === user.quota && calls.filter(call => call.method === 'POST').length === 1 && calls.find(call => call.method === 'POST')?.identity === user.id && calls.some(call => call.path === '/api/user/self' && call.identity === user.id), 'each evicted account logs in once and validates its own newly issued session');
    check(result.hasLoginPassword && !('loginPassword' in result) && !('credential' in result), 'login-reward action response masks both password and refreshed session');
  }
  const loggedInState = await stored();
  check(loggedInState.accounts.every(account => account.credential !== originalCredentials.get(account.id) && account.authType === 'cookie') && noSecrets(loggedInState), 'fresh verified sessions replace only their respective encrypted account cookies');
  check(requests.filter(call => call.path === '/api/user/login').every(call => !call.hasCookie && !call.hasAuthorization), 'fresh login never reuses old Cookie or Bearer authentication');
  for (const session of initialSessions.keys()) sessions.delete(session);
  await evict();
  const beforePolling = totalLogins();
  const polled = await Promise.all([json(`/api/accounts/${first.id}/poll`, 'POST'), json(`/api/accounts/${second.id}/poll`, 'POST')]);
  check(polled.every(account => account.lastStatus === 'ok') && totalLogins() === beforePolling, 'ordinary polling uses persisted fresh cookies after eviction and never performs login');

  const legacy = await json('/api/accounts', 'POST', { name: 'PS legacy unconfigured', baseUrl: 'https://ps.air-outer.com', panelType: 'newapi', userId: '303', authType: 'cookie', credential: 'session=fixture-legacy', tags: ['自动签到'] });
  const legacyState = await stored();
  legacyState.accounts.find(account => account.id === legacy.id).checkinSupported = true;
  await raw.exec('UPDATE hub_state SET value = ? WHERE id = 1', JSON.stringify(legacyState));
  await evict();
  const beforeUnconfigured = requests.length;
  const missing = await json(`/api/accounts/${legacy.id}/checkin`, 'POST');
  check(missing.lastCheckinStatus === 'error' && requests.length === beforeUnconfigured, 'legacy checkinSupported=true without a password cannot trigger any upstream request');
  const timestamp = Date.UTC(2026, 11, 6, 0, 0, 0);
  for (const key of ['nextPollAt', 'nextPriceAt']) await raw.exec('INSERT INTO hub_schedule(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(timestamp + 10 * 86400000));
  await raw.exec('INSERT INTO hub_jobs(job_key,kind,account_id) VALUES (?,?,?)', 'legacy-pending-checkin', 'checkin', legacy.id);
  const loginsBeforeCron = totalLogins();
  const firstTick = await tick(timestamp);
  const sameTick = await tick(timestamp);
  check(firstTick.pending === 3 && sameTick.pending === 3, 'daily scheduler adds exactly the two configured rewards and excludes the legacy account');
  const deadline = Date.now() + 20000;
  let pending = firstTick.pending;
  while (pending && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250));
    pending = Number((await raw.exec('SELECT COUNT(*) AS n FROM hub_jobs'))[0].n);
  }
  check(pending === 0 && totalLogins() === loginsBeforeCron + 2 && !requests.slice(beforeUnconfigured).some(call => call.userId === '303'), 'alarms skip an already queued unconfigured reward and log in each configured account once');
  await evict();
  check((await tick(timestamp + 60000)).pending === 0 && totalLogins() === loginsBeforeCron + 2, 'persisted day markers prevent repeat reward logins after eviction');

  for (const evidence of [false, undefined]) {
    if (evidence === undefined) rewardEvidence.delete('101'); else rewardEvidence.set('101', evidence);
    const before = loginCounts.get('101');
    const beforeCredential = (await stored()).accounts.find(account => account.id === first.id).credential;
    const uncertain = await json(`/api/accounts/${first.id}/checkin`, 'POST');
    check(uncertain.lastStatus === 'error' && uncertain.lastCheckinStatus === 'error' && /未确认/.test(uncertain.lastCheckinMessage) && loginCounts.get('101') === before + 1, 'false or absent checked_in never preserves stale success or retries the login');
    const after = (await stored()).accounts.find(account => account.id === first.id);
    check(after.credential !== beforeCredential && after.lastCheckinStatus === 'error', 'identity-verified session persists even when reward issuance is unconfirmed');
  }
  await json('/api/accounts', 'POST', { ...accountPayload(fixtureUsers[1]), id: second.id, credential: '', loginPassword: '', loginRewardEnabled: false, loginUsername: 'different-fixture-username' });
  check(!(await json('/api/dashboard')).accounts.find(account => account.id === second.id).hasLoginPassword, 'changing the login username clears the password associated with the previous identity');
  await json('/api/accounts', 'POST', { ...accountPayload(fixtureUsers[0]), id: first.id, credential: '', loginPassword: '', clearLoginPassword: true });
  const cleared = (await json('/api/dashboard')).accounts.find(account => account.id === first.id);
  check(!cleared.hasLoginPassword && !cleared.loginRewardConfigured && !cleared.loginRewardEnabled, 'explicit password clearing also disables future login rewards');
  check(requests.every(call => !['/api/user/logout', '/api/user/checkin', '/api/user/sign_in'].includes(call.path)), 'AgentRouter never sends logout or generic check-in requests');
  check(noSecrets(await json('/api/logs')), 'login reward logs never disclose configured passwords');
  console.log(`Login reward Workers checks passed: ${checks}`);
} finally {
  await mf.dispose();
}
