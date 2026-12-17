import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { dedupeOrigins, detectSite, describeSite } from '../browser-extension/detector.js';

const source = fs.readFileSync(new URL('../browser-extension/popup.js', import.meta.url), 'utf8');
const probeSource = source.slice(source.indexOf('function probeInPage('), source.indexOf('\nasync function probeTab('));
const emptyStorage = { length: 0, key() {}, getItem() {} };
const fixture = {
  origin: 'https://fixture.example', title: '测试面板', userId: '42', candidates: ['42'],
  status: { status: 200, data: { data: { system_name: '测试面板', quota_per_unit: 500000 } } },
  self: { status: 200, data: { data: { id: 42, quota: 1000000 } } },
  checkin: { status: 200, data: { success: true } }
};

function makeProbe(fetch, storage = {}, origin = fixture.origin, title = fixture.title) {
  return vm.runInNewContext(`${probeSource}\nprobeInPage;`, {
    location: { origin }, document: { title },
    localStorage: storage.localStorage || emptyStorage, sessionStorage: storage.sessionStorage || emptyStorage,
    fetch, navigator: { userAgent: 'FixtureBrowser/1.0' }, AbortController, Date, setTimeout, clearTimeout
  });
}
function response(data, status = 200) { return { status, text: async () => JSON.stringify(data) }; }
const settle = () => new Promise(resolve => setImmediate(resolve));

test('Agent Router scan only reads status and self and never probes a click check-in endpoint', async () => {
  const calls = [];
  const probe = makeProbe(async (path, options) => {
    calls.push({ path, method: options.method });
    if (path === '/api/status') return response(fixture.status.data);
    if (path === '/api/user/self') return response(fixture.self.data);
    throw new Error(`Unexpected endpoint: ${path}`);
  }, {}, 'https://ps.air-outer.com');
  const result = await probe('https://hub.example');
  assert.deepEqual(calls, [{ path: '/api/status', method: 'GET' }, { path: '/api/user/self', method: 'GET' }]);
  assert.equal(result.checkin, null);
  assert.equal(detectSite(result).checkinMode, 'login');
  assert.equal(detectSite(result).checkinSupported, false);
});

test('an unrecognized Agent Router response does not trigger generic check-in discovery', async () => {
  const calls = [];
  const probe = makeProbe(async path => { calls.push(path); return response({}); }, {}, 'https://ps.air-outer.com');
  const result = await probe('https://hub.example');
  assert.deepEqual(calls, ['/api/status', '/api/user/self']);
  assert.equal(result.discovery, null);
});

async function makePopup({ inject, query, fetch, cookies, confirm, timerCap = 35 } = {}) {
  const nodes = new Map();
  const node = selector => {
    if (!nodes.has(selector)) nodes.set(selector, { value: '', textContent: '', innerHTML: '', disabled: false, open: false });
    return nodes.get(selector);
  };
  const calls = { tabs: 0, injections: 0, cookies: 0, cookieFilters: [], stored: [], confirmations: [] };
  const controls = { ids: [], picks: [], authorizations: [], verify: [] };
  const querySelectorAll = selector => {
    const html = node('#results').innerHTML;
    if (selector === '.uid-input') {
      controls.ids = [...html.matchAll(/class="uid-input" data-origin="([^"]+)" value="([^"]*)"/g)].map(match => ({ dataset: { origin: match[1] }, value: match[2] }));
      return controls.ids;
    }
    if (selector === '.pick') {
      controls.picks = [...html.matchAll(/class="pick" data-origin="([^"]+)"([^>]*)>/g)].map(match => ({ dataset: { origin: match[1] }, checked: /\bchecked\b/.test(match[2]) }));
      return controls.picks;
    }
    if (selector === '.pick:checked') return controls.picks.filter(box => box.checked);
    if (selector === '.authorization-input') {
      controls.authorizations = [...html.matchAll(/class="authorization-input" data-origin="([^"]+)"/g)].map(match => ({ dataset: { origin: match[1] }, value: '' }));
      return controls.authorizations;
    }
    if (selector === '.verify-auth') {
      controls.verify = [...html.matchAll(/class="verify-auth" data-origin="([^"]+)"/g)].map(match => ({ dataset: { origin: match[1] } }));
      return controls.verify;
    }
    return [];
  };
  const context = {
    document: { querySelector: node, querySelectorAll },
    chrome: {
      runtime: {},
      storage: { local: {
        get(_keys, callback) { callback({ hubUrl: 'https://hub.example', importToken: 'fixture-import-token' }); },
        set(settings, callback) { calls.stored.push(settings); callback(); }
      } },
      cookies: { getAll(filter, callback) { calls.cookies++; calls.cookieFilters.push(filter); callback(cookies || []); } },
      tabs: { query(filter, callback) {
        calls.tabs++;
        if (query) query(filter, callback);
        else callback([{ id: 7, url: fixture.origin + '/account' }]);
      } },
      scripting: { executeScript(request, callback) {
        calls.injections++;
        if (inject) inject(request, callback);
        else callback([{ result: fixture }]);
      } }
    },
    dedupeOrigins, detectSite, describeSite, URL, Promise, AbortController, fetch,
    confirm(message) { calls.confirmations.push(message); return confirm ? confirm(message) : true; },
    // Accelerate timeout fixtures; no real browser is launched by these tests.
    setTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, timerCap)),
    clearTimeout
  };
  const code = source.replace(/^import[^\n]*\n/gm, '') + '\n;globalThis.scanTest = { runScan, importSelected, verifySiteAuthorization, getResults: () => [...scanResults.values()] };';
  vm.runInNewContext(code, context);
  await settle();
  return { ...context.scanTest, node, calls, controls };
}

test('extension scan uses the saved hub settings and returns an importable account', async () => {
  let injected;
  const popup = await makePopup({ inject(request, callback) { injected = request; callback([{ result: fixture }]); } });
  await popup.runScan('current');
  assert.equal(popup.calls.injections, 1);
  assert.equal(injected.args[0], 'https://hub.example');
  assert.equal(injected.target.tabId, 7);
  assert.equal(popup.getResults()[0].importable, true);
  assert.match(popup.node('#scanStatus').textContent, /扫描完成.*1 个已登录可用/);
  assert.equal(popup.node('#scanCurrent').disabled, false);
});

test('Agent Router import preserves login reward mode and directs password setup to the hub', async () => {
  let payload;
  const origin = 'https://ps.air-outer.com';
  const popup = await makePopup({
    query(_filter, callback) { callback([{ id: 7, url: `${origin}/console` }]); },
    inject(_request, callback) { callback([{ result: { ...fixture, origin } }]); },
    cookies: [{ name: 'session', value: 'fixture-agent-router-session' }],
    fetch: async (url, options) => {
      if (url.includes('/api/import/check?')) return { status: 200, json: async () => ({ exists: false }) };
      payload = JSON.parse(options.body);
      return { status: 200, json: async () => ({ result: 'created', verification: { balance: '$2.00', checkinSupported: false } }) };
    }
  });
  await popup.runScan('current');
  assert.equal(popup.getResults()[0].checkinMode, 'login');
  assert.match(popup.node('#results').innerHTML, /每日登录奖励/);
  await popup.importSelected();
  assert.equal(payload.checkinSupported, false);
  assert.equal('loginPassword' in payload, false);
  assert.match(popup.node('#importStatus').textContent, /积分台编辑该账号.*用户名和密码/);
});

test('extension reports a missing browser injection callback instead of scanning forever', { timeout: 1000 }, async () => {
  const popup = await makePopup({ inject() {} });
  await popup.runScan('current');
  assert.match(popup.node('#scanStatus').textContent, /扫描完成.*1 个探测失败/);
  assert.match(popup.getResults()[0].error, /扫描超时/);
  assert.equal(popup.node('#scanAll').disabled, false);
});

test('extension catches tab query failures and restores scan controls', { timeout: 1000 }, async () => {
  const popup = await makePopup({ query() {} });
  await popup.runScan('current');
  assert.match(popup.node('#scanStatus').textContent, /扫描失败.*读取当前标签页超时/);
  assert.equal(popup.node('#scanCurrent').disabled, false);
  assert.equal(popup.node('#scanAll').disabled, false);
});

test('repeated scan clicks do not start overlapping tab scans', { timeout: 1000 }, async () => {
  const popup = await makePopup({ inject() {} });
  await Promise.all([popup.runScan('current'), popup.runScan('current')]);
  assert.equal(popup.calls.tabs, 1);
  assert.equal(popup.calls.injections, 1);
});

test('completed sites are rendered while another site is still waiting', { timeout: 1000 }, async () => {
  let finishSecond;
  const popup = await makePopup({
    timerCap: 500,
    query(_filter, callback) { callback([{ id: 7, url: fixture.origin }, { id: 8, url: 'https://slow.example' }]); },
    inject(request, callback) {
      if (request.target.tabId === 7) callback([{ result: fixture }]);
      else finishSecond = callback;
    }
  });
  const scan = popup.runScan('all');
  await settle();
  assert.equal(popup.getResults().length, 1);
  assert.match(popup.node('#results').innerHTML, /测试面板/);
  finishSecond([{ result: { ...fixture, origin: 'https://slow.example' } }]);
  await scan;
  assert.equal(popup.getResults().length, 2);
});

test('HTML probe failures show a useful reason rather than an empty unsupported result', async () => {
  const popup = await makePopup({ inject(_request, callback) {
    callback([{ result: { origin: fixture.origin, title: fixture.title, status: { status: 200, data: null }, self: { status: 200, data: null }, errors: ['接口返回网页或非 JSON 内容（HTTP 200）'] } }]);
  } });
  await popup.runScan('current');
  assert.equal(popup.getResults()[0].status, 'error');
  assert.match(popup.getResults()[0].error, /HTTP 200/);
});

test('page probe reads a recognized panel using GET requests only', async () => {
  const calls = [];
  const probe = makeProbe(async (path, options) => {
    calls.push({ path, method: options.method });
    if (path === '/api/status') return response(fixture.status.data);
    if (path === '/api/user/self') return response(fixture.self.data);
    return response({ success: true });
  });
  const result = await probe('https://hub.example');
  assert.equal(result.self.data.data.id, 42);
  assert.equal(result.discovery, null);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.method === 'GET'));
});

test('page probe times out and aborts network requests that never settle', { timeout: 1000 }, async () => {
  const signals = [];
  const probe = makeProbe((_path, options) => { signals.push(options.signal); return new Promise(() => {}); });
  const result = await probe('https://hub.example', { requestTimeoutMs: 5, totalTimeoutMs: 30 });
  assert.equal(result.timedOut, true);
  assert.ok(result.errors.some(error => /超时/.test(error)));
  assert.ok(signals.some(signal => signal.aborted));
});

test('page probe deadline includes response body reads', { timeout: 1000 }, async () => {
  const probe = makeProbe(async () => ({ status: 200, text: () => new Promise(() => {}) }));
  const result = await probe('https://hub.example', { requestTimeoutMs: 5, totalTimeoutMs: 25 });
  assert.equal(result.timedOut, true);
});

test('total page deadline stops additional discovery requests', { timeout: 1000 }, async () => {
  let count = 0;
  const probe = makeProbe(() => { count++; return new Promise(() => {}); });
  const result = await probe('https://hub.example', { requestTimeoutMs: 200, totalTimeoutMs: 10 });
  assert.equal(result.timedOut, true);
  assert.equal(count, 1);
});

test('unknown panel discovery is bounded to three concurrent read requests', { timeout: 1000 }, async () => {
  let active = 0, peak = 0;
  const methods = [];
  const probe = makeProbe(async (path, options) => {
    active++;
    peak = Math.max(peak, active);
    methods.push(options.method);
    await new Promise(resolve => setTimeout(resolve, 3));
    active--;
    return response(path === '/api/balance' ? { balance: 5 } : {});
  });
  const result = await probe('https://hub.example', { requestTimeoutMs: 80, totalTimeoutMs: 300 });
  assert.ok(peak > 1 && peak <= 3);
  assert.ok(result.discovery.possibleBalanceEndpoints.some(endpoint => endpoint.path === '/api/balance'));
  assert.ok(methods.every(method => method === 'GET'));
});

test('optional check-in probe timeout preserves a successfully identified account', { timeout: 1000 }, async () => {
  const probe = makeProbe(async path => {
    if (path === '/api/status') return response(fixture.status.data);
    if (path === '/api/user/self') return response(fixture.self.data);
    return new Promise(() => {});
  });
  const result = await probe('https://hub.example', { requestTimeoutMs: 5, totalTimeoutMs: 50 });
  assert.equal(result.timedOut, true);
  assert.equal(detectSite(result).importable, true);
});

test('HTTP 200 business authentication failure retries another candidate user ID', async () => {
  const entries = [['uid', '11'], ['user', JSON.stringify({ id: 42 })]];
  const storage = { length: entries.length, key: index => entries[index][0], getItem: key => entries.find(entry => entry[0] === key)?.[1] };
  const tried = [];
  const probe = makeProbe(async (path, options) => {
    if (path === '/api/status') return response(fixture.status.data);
    if (path === '/api/user/self') {
      tried.push(options.headers['new-api-user']);
      return response(options.headers['new-api-user'] === '42' ? fixture.self.data : { success: false, message: '用户 ID 不匹配' });
    }
    return response({ success: true });
  }, { localStorage: storage });
  const result = await probe('https://hub.example');
  assert.deepEqual(tried, ['11', '42']);
  assert.equal(detectSite(result).userId, '42');
  assert.equal(detectSite(result).loggedIn, true);
});

test('verification HTML is distinguished from an expired login and does not cycle user IDs', async () => {
  const entries = [['uid', '11'], ['user', JSON.stringify({ id: 42 })]];
  const storage = { length: entries.length, key: index => entries[index][0], getItem: key => entries.find(entry => entry[0] === key)?.[1] };
  let accountReads = 0;
  const probe = makeProbe(async path => {
    if (path === '/api/status') return response(fixture.status.data);
    if (path === '/api/user/self') {
      accountReads++;
      return { status: 403, text: async () => '<html><script>var acw_sc__v2 = "fixture";</script></html>' };
    }
    return response({ success: true });
  }, { localStorage: storage });
  const result = await probe('https://hub.example');
  assert.equal(accountReads, 1);
  assert.equal(result.self.responseType, 'html');
  assert.equal(detectSite(result).status, 'verification-required');
});

test('manual user ID completion supplies a selectable account and preserves server verification', async () => {
  const popup = await makePopup({ inject(_request, callback) {
    callback([{ result: { ...fixture, userId: '', candidates: [], self: { status: 401, data: { message: '缺少 New-Api-User 请求头' } } } }]);
  } });
  await popup.runScan('current');
  assert.equal(popup.controls.ids.length, 1);
  assert.equal(popup.controls.picks.length, 1);
  assert.equal(popup.node('#importBtn').disabled, true);
  popup.controls.ids[0].value = '42';
  popup.controls.ids[0].oninput();
  popup.controls.picks[0].checked = true;
  popup.controls.picks[0].onchange();
  assert.equal(popup.node('#importBtn').disabled, false);
  popup.controls.ids[0].value = '';
  popup.controls.ids[0].oninput();
  assert.equal(popup.node('#importBtn').disabled, true);
});

test('unauthorized account shows the actual reason and permits explicit user ID verification', async () => {
  const popup = await makePopup({ inject(_request, callback) {
    callback([{ result: { ...fixture, self: { status: 403, data: { message: 'Forbidden: account request denied' } } } }]);
  } });
  await popup.runScan('current');
  assert.match(popup.node('#results').innerHTML, /接口未授权/);
  assert.match(popup.node('#results').innerHTML, /Forbidden: account request denied/);
  assert.doesNotMatch(popup.node('#results').innerHTML, /当前浏览器登录态无效或已过期/);
  assert.equal(popup.node('#importBtn').disabled, true);
  popup.controls.picks[0].checked = true;
  popup.controls.picks[0].onchange();
  assert.equal(popup.node('#importBtn').disabled, false);
});

function fixtureStorage(entries) {
  return { length: entries.length, key: index => entries[index][0], getItem: key => entries.find(entry => entry[0] === key)?.[1] };
}

test('One API user.token is validated with Bearer and retained only after successful self', async () => {
  const token = 'fixture-login-access-token';
  const calls = [];
  const probe = makeProbe(async (path, options) => {
    calls.push({ path, ...options });
    if (path === '/api/status') return response(fixture.status.data);
    if (path === '/api/user/self') return options.headers.authorization === `Bearer ${token}` && options.headers['new-api-user'] === '42'
      ? response(fixture.self.data) : response({ success: false, message: 'Unauthorized, invalid access token' }, 401);
    return response({ success: true });
  }, { localStorage: fixtureStorage([['user', JSON.stringify({ id: 42, token })]]) });
  const result = await probe('https://hub.example');
  assert.equal(detectSite(result).loggedIn, true);
  assert.equal(result.authType, 'bearer');
  assert.equal(result.authCredential, token);
  assert.equal(calls.filter(call => call.path === '/api/user/self').length, 2);
  assert.equal(calls[0].headers.authorization, undefined);
  assert.equal(calls.at(-1).headers.authorization, `Bearer ${token}`);
  assert.equal(calls.at(-1).headers['new-api-user'], '42');
  assert.ok(calls.every(call => call.method === 'GET' && call.redirect === 'error'));
});

test('session access_token is supported and unvalidated/model keys never become import credentials', async () => {
  const token = 'fixture-session-login';
  const attempted = [];
  const storage = { sessionStorage: fixtureStorage([['uid', '42'], ['access_token', token], ['api_key', 'sk-fixture-key'], ['refresh_token', 'fixture-refresh'], ['token', 'sk-fixture-key']]) };
  const probe = makeProbe(async (path, options) => {
    if (path === '/api/status') return response(fixture.status.data);
    if (path === '/api/user/self') {
      attempted.push(options.headers.authorization || 'cookie');
      return response({ success: false, message: 'invalid access token' }, 401);
    }
    return response({}, 404);
  }, storage);
  const result = await probe('https://hub.example');
  assert.deepEqual(attempted, ['cookie', `Bearer ${token}`]);
  assert.equal(result.authCredential, '');
  assert.equal(detectSite(result).importable, false);
});

test('working Cookie login takes priority over a stale stored access token', async () => {
  const headers = [];
  const probe = makeProbe(async (path, options) => {
    headers.push(options.headers);
    if (path === '/api/status') return response(fixture.status.data);
    if (path === '/api/user/self') return response(fixture.self.data);
    return response({ success: true });
  }, { localStorage: fixtureStorage([['user', JSON.stringify({ id: 42, access_token: 'stale-fixture-token' })]]) });
  const result = await probe('https://hub.example');
  assert.equal(result.authType, 'cookie');
  assert.equal(result.authCredential, '');
  assert.ok(headers.every(header => !header.authorization));
});

test('AnyRouter scan only GETs standard checkin and does not trigger a real check-in', async () => {
  const paths = [];
  const probe = makeProbe(async (path, options) => {
    assert.equal(options.method, 'GET');
    paths.push(path);
    if (path === '/api/status') return response(fixture.status.data);
    if (path === '/api/user/self') return response(fixture.self.data);
    return response({}, 405);
  }, {}, 'https://anyrouter.top');
  await probe('https://hub.example');
  assert.deepEqual(paths, ['/api/status', '/api/user/self', '/api/user/checkin']);
});

test('Bearer import preserves browser Cookie and user agent only in the configured hub payload', async () => {
  const token = 'fixture-validated-login-token';
  const requests = [];
  const popup = await makePopup({
    cookies: [{ name: 'session', value: 'fixture-session', path: '/' }, { name: 'acw_sc__v2', value: 'fixture-waf', path: '/api' }],
    inject(_request, callback) { callback([{ result: { ...fixture, authType: 'bearer', authCredential: token, browserUserAgent: 'FixtureBrowser/1.0' } }]); },
    async fetch(url, options) {
      requests.push({ url, ...options });
      return { status: 200, json: async () => url.includes('/check?') ? { exists: false } : { result: 'created' } };
    }
  });
  await popup.runScan('current');
  assert.equal(popup.calls.cookies, 0);
  assert.ok(!popup.node('#results').innerHTML.includes(token));
  await popup.importSelected();
  assert.equal(popup.calls.cookies, 1);
  assert.equal(popup.calls.cookieFilters[0].url, fixture.origin + '/api/user/self');
  assert.equal(popup.calls.stored.length, 0);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => request.url.startsWith('https://hub.example/')));
  assert.ok(requests.every(request => request.redirect === 'error'));
  const payload = JSON.parse(requests[1].body);
  assert.equal(payload.authType, 'bearer');
  assert.equal(payload.credential, token);
  assert.equal(payload.browserCookie, 'acw_sc__v2=fixture-waf; session=fixture-session');
  assert.equal(payload.browserUserAgent, 'FixtureBrowser/1.0');
  assert.equal(payload.userId, '42');
  assert.equal(requests[1].headers.authorization, 'Bearer fixture-import-token');
  assert.equal(popup.getResults().length, 0);
});

test('Cookie import still reads browser cookies only when user starts import', async () => {
  let imported;
  const popup = await makePopup({
    cookies: [{ name: 'session', value: 'fixture-cookie' }],
    async fetch(url, options) {
      if (options.body) imported = JSON.parse(options.body);
      return { status: 200, json: async () => url.includes('/check?') ? { exists: false } : { result: 'created' } };
    }
  });
  await popup.runScan('current');
  assert.equal(popup.calls.cookies, 0);
  await popup.importSelected();
  assert.equal(popup.calls.cookies, 1);
  assert.equal(imported.authType, 'cookie');
  assert.equal(imported.credential, 'session=fixture-cookie');
  assert.equal(imported.browserCookie, '');
});

test('corrected user ID is revalidated with stored Bearer before import', async () => {
  let imported, attempts = 0;
  const popup = await makePopup({
    inject(request, callback) {
      attempts++;
      if (attempts === 1) callback([{ result: { ...fixture, userId: '', candidates: [], self: { status: 401, data: { message: '缺少 New-Api-User' } } } }]);
      else {
        assert.equal(request.args[1].userId, '42');
        callback([{ result: { ...fixture, authType: 'bearer', authCredential: 'fixture-corrected-token' } }]);
      }
    },
    async fetch(url, options) {
      if (options.body) imported = JSON.parse(options.body);
      return { status: 200, json: async () => url.includes('/check?') ? { exists: false } : { result: 'created' } };
    }
  });
  await popup.runScan('current');
  popup.controls.ids[0].value = '42';
  popup.controls.ids[0].oninput();
  popup.controls.picks[0].checked = true;
  popup.controls.picks[0].onchange();
  await popup.importSelected();
  assert.equal(attempts, 2);
  assert.equal(imported.authType, 'bearer');
  assert.equal(imported.credential, 'fixture-corrected-token');
  assert.equal(popup.calls.cookies, 1);
});

test('a second account on the same site is checked by user ID and imported without an overwrite prompt', async () => {
  let imported;
  const popup = await makePopup({
    cookies: [{ name: 'session', value: 'fixture-second-account-cookie' }],
    inject(_request, callback) {
      callback([{ result: { ...fixture, userId: '84', self: { status: 200, data: { data: { id: 84, quota: 2000000 } } } } }]);
    },
    async fetch(url, options) {
      if (url.includes('/check?')) {
        assert.equal(new URL(url).searchParams.get('baseUrl'), fixture.origin);
        assert.equal(new URL(url).searchParams.get('userId'), '84');
        return { status: 200, json: async () => ({ exists: false, siteExists: true, siteAccountCount: 1 }) };
      }
      imported = JSON.parse(options.body);
      return { status: 200, json: async () => ({ result: 'created' }) };
    }
  });
  await popup.runScan('current');
  assert.match(popup.node('#results').innerHTML, /账号 ID：84/);
  await popup.importSelected();
  assert.equal(popup.calls.confirmations.length, 0);
  assert.equal(imported.userId, '84');
  assert.equal(imported.credential, 'session=fixture-second-account-cookie');
  assert.match(popup.node('#importStatus').textContent, /账号 ID 84.*已加入/);
});

test('re-importing the same user confirms only that account and cancellation saves nothing', async () => {
  let writes = 0;
  const popup = await makePopup({
    confirm: () => false,
    async fetch(url, options) {
      if (options.method === 'POST') writes++;
      return { status: 200, json: async () => ({ exists: true, name: '我的主账号', userId: '42', accountId: 'stored-account', siteAccountCount: 2 }) };
    }
  });
  await popup.runScan('current');
  await popup.importSelected();
  assert.equal(popup.calls.confirmations.length, 1);
  assert.match(popup.calls.confirmations[0], /账号 ID 42.*我的主账号/);
  assert.match(popup.calls.confirmations[0], /更新该账号的登录态/);
  assert.doesNotMatch(popup.calls.confirmations[0], /覆盖|用户 ID/);
  assert.equal(writes, 0);
  assert.equal(popup.calls.cookies, 0);
  assert.match(popup.node('#importStatus').textContent, /已跳过.*账号 ID 42/);
});

test('site-only duplicate responses from an older hub cannot authorize an account overwrite', async () => {
  let writes = 0;
  const popup = await makePopup({
    async fetch(_url, options) {
      if (options.method === 'POST') writes++;
      return { status: 200, json: async () => ({ exists: true, name: '另一个账号' }) };
    }
  });
  await popup.runScan('current');
  await popup.importSelected();
  assert.equal(writes, 0);
  assert.equal(popup.calls.confirmations.length, 0);
  assert.match(popup.node('#importStatus').textContent, /更新积分台服务/);
});

test('switching the logged-in account after scanning blocks import before hub or Cookie access', async () => {
  let probes = 0, hubRequests = 0;
  const popup = await makePopup({
    inject(_request, callback) {
      probes++;
      callback([{ result: probes === 1 ? fixture : { ...fixture, userId: '84', self: { status: 200, data: { data: { id: 84, quota: 2000000 } } } } }]);
    },
    async fetch() { hubRequests++; throw new Error('Unexpected hub request'); }
  });
  await popup.runScan('current');
  await popup.importSelected();
  assert.equal(hubRequests, 0);
  assert.equal(popup.calls.cookies, 0);
  assert.match(popup.node('#importStatus').textContent, /当前登录账号已变为 ID 84.*重新扫描/);
});

test('verified Bearer identity is rechecked using the same token before duplicate detection', async () => {
  const token = 'fixture-pinned-login-token';
  let probes = 0;
  const popup = await makePopup({
    inject(request, callback) {
      probes++;
      if (probes === 2) assert.equal(request.args[1].authorization, token);
      callback([{ result: { ...fixture, authType: 'bearer', authCredential: token } }]);
    },
    async fetch(url) {
      assert.equal(probes, 2);
      return { status: 200, json: async () => url.includes('/check?') ? { exists: false } : { result: 'created' } };
    }
  });
  await popup.runScan('current');
  await popup.importSelected();
  assert.match(popup.node('#importStatus').textContent, /账号 ID 42.*已加入/);
});

test('a corrected unverified ID is resolved before checking whether that account already exists', async () => {
  let probes = 0, checkedUserId, imported;
  const popup = await makePopup({
    cookies: [{ name: 'session', value: 'fixture-cookie' }],
    inject(_request, callback) {
      probes++;
      callback([{ result: probes === 1
        ? { ...fixture, userId: '', candidates: [], self: { status: 401, data: { message: '缺少 New-Api-User' } } }
        : { ...fixture, userId: '84', self: { status: 200, data: { data: { id: 84, quota: 2000000 } } } } }]);
    },
    async fetch(url, options) {
      if (url.includes('/check?')) checkedUserId = new URL(url).searchParams.get('userId');
      else imported = JSON.parse(options.body);
      return { status: 200, json: async () => url.includes('/check?') ? { exists: false } : { result: 'created' } };
    }
  });
  await popup.runScan('current');
  popup.controls.ids[0].value = '42';
  popup.controls.ids[0].oninput();
  popup.controls.picks[0].checked = true;
  popup.controls.picks[0].onchange();
  await popup.importSelected();
  assert.equal(checkedUserId, '84');
  assert.equal(imported.userId, '84');
});

test('manual user ID is tried before stale storage user IDs', async () => {
  const ids = [];
  const probe = makeProbe(async (path, options) => {
    if (path === '/api/status') return response(fixture.status.data);
    if (path === '/api/user/self') { ids.push(options.headers['new-api-user']); return response(fixture.self.data); }
    return response({ success: true });
  }, { localStorage: fixtureStorage([['user', JSON.stringify({ id: 11 })]]) });
  await probe('https://hub.example', { userId: '42' });
  assert.deepEqual(ids, ['42']);
});

test('import timeout includes response body and restores controls without leaking credentials', async () => {
  let signal;
  const popup = await makePopup({ async fetch(_url, options) {
    signal = options.signal;
    return { status: 200, json: () => new Promise(() => {}) };
  } });
  await popup.runScan('current');
  await popup.importSelected();
  assert.match(popup.node('#importStatus').textContent, /积分台请求超时/);
  assert.equal(signal.aborted, true);
  assert.equal(popup.node('#importBtn').disabled, false);
});

test('manual Authorization formats use exactly the provided Bearer and never fall back to stored credentials', async () => {
  const token = 'fixture-manual-login-token';
  for (const authorization of [token, `Bearer ${token}`, `Authorization: Bearer ${token}`]) {
    const selfRequests = [];
    const probe = makeProbe(async (path, options) => {
      assert.equal(options.method, 'GET');
      if (path === '/api/status') return response(fixture.status.data);
      if (path === '/api/user/self') {
        selfRequests.push(options.headers);
        return response(fixture.self.data);
      }
      return response({ success: true });
    }, { localStorage: fixtureStorage([['user', JSON.stringify({ id: 42, token: 'fixture-stale-storage-token' })]]) });
    const result = await probe('https://hub.example', { userId: '42', authorization, expectedOrigin: fixture.origin });
    assert.equal(selfRequests.length, 1);
    assert.equal(selfRequests[0].authorization, `Bearer ${token}`);
    assert.equal(selfRequests[0]['new-api-user'], '42');
    assert.equal(result.authType, 'bearer');
    assert.equal(result.authCredential, token);
    assert.deepEqual(JSON.parse(JSON.stringify(result.authDiagnostics)), { storedTokens: 1, cookieAttempts: 0, bearerAttempts: 1, manual: true });
    assert.ok(!JSON.stringify(result.authDiagnostics).includes(token));
  }
});

test('changed tab origin blocks manual Authorization before any network access', async () => {
  let requests = 0;
  const probe = makeProbe(async () => { requests++; return response({}); }, {}, 'https://different.example');
  const result = await probe('https://hub.example', { authorization: 'Bearer fixture-private-token', expectedOrigin: fixture.origin });
  assert.equal(result.originMismatch, true);
  assert.equal(result.origin, 'https://different.example');
  assert.equal(requests, 0);
  assert.equal(result.authCredential, undefined);
});

test('multiline or non-Bearer manual values are rejected without sending a request', async () => {
  for (const authorization of ['Bearer fixture-token\r\nCookie: session=fixture', 'Basic fixture-token', 'Bearer bad token', 'a'.repeat(8193)]) {
    let requests = 0;
    const probe = makeProbe(async () => { requests++; return response({}); });
    const result = await probe('https://hub.example', { authorization, expectedOrigin: fixture.origin });
    assert.match(result.inputError, /Authorization 格式不正确/);
    assert.equal(requests, 0);
  }
});

test('manual 401 exposes only safe diagnostics and redacts reflected Authorization from response strings', async () => {
  const token = 'fixture-rejected-manual-token';
  const probe = makeProbe(async path => {
    if (path === '/api/status') return response(fixture.status.data);
    if (path === '/api/user/self') return response({ success: false, message: `Unauthorized: ${token}`, data: { detail: `Bearer ${token}`, status: 401 } }, 401);
    return response({ message: token }, 401);
  });
  const result = await probe('https://hub.example', { userId: '42', authorization: `Bearer ${token}`, expectedOrigin: fixture.origin });
  assert.equal(result.authCredential, '');
  assert.equal(detectSite(result).importable, false);
  assert.equal(result.self.status, 401);
  assert.equal(result.self.data.data.status, 401);
  assert.match(result.self.data.message, /已隐藏/);
  assert.ok(!JSON.stringify(result).includes(token));
  assert.deepEqual(JSON.parse(JSON.stringify(result.authDiagnostics)), { storedTokens: 0, cookieAttempts: 0, bearerAttempts: 1, manual: true });
});

test('manual request failures redact tokens in error diagnostics without exporting credentials', async () => {
  const token = 'fixture-request-error-token';
  const probe = makeProbe(async path => {
    if (path === '/api/status') return response(fixture.status.data);
    if (path === '/api/user/self') throw new Error(`Request denied for ${token}`);
    return response({});
  });
  const result = await probe('https://hub.example', { authorization: token, expectedOrigin: fixture.origin });
  assert.equal(result.authCredential, '');
  assert.equal(result.authDiagnostics.bearerAttempts, 1);
  assert.ok(result.errors.some(error => /已隐藏/.test(error)));
  assert.ok(!JSON.stringify(result).includes(token));
});

test('safe automatic diagnostics distinguish no stored login token from a rejected Bearer', async () => {
  const probe = makeProbe(async path => path === '/api/status'
    ? response(fixture.status.data)
    : response({ success: false, message: 'Unauthorized, invalid access token' }, 401));
  const result = await probe('https://hub.example', { expectedOrigin: fixture.origin });
  assert.deepEqual(JSON.parse(JSON.stringify(result.authDiagnostics)), { storedTokens: 0, cookieAttempts: 1, bearerAttempts: 0, manual: false });
});

test('AnyRouter asks for a scoped access token only on its exact HTTPS origin', async () => {
  for (const origin of ['https://anyrouter.top', 'https://anyrouter.top.example', 'http://anyrouter.top', 'https://anyrouter.top:444']) {
    const popup = await makePopup({
      query(_filter, callback) { callback([{ id: 7, url: `${origin}/security` }]); },
      inject(request, callback) {
        callback([{ result: request.args[1].authorization
          ? { ...fixture, origin, authType: 'bearer', authCredential: 'nap_fixture_access_token' }
          : { ...fixture, origin, self: { status: 401, data: { message: 'Unauthorized' } } } }]);
      }
    });
    await popup.runScan('current');
    const html = popup.node('#results').innerHTML;
    if (origin !== 'https://anyrouter.top') {
      assert.match(html, /网页登录 Authorization/);
      assert.doesNotMatch(html, /验证访问令牌|个人资料 → 查看/);
      continue;
    }
    assert.match(html, /访问令牌 Authorization/);
    assert.match(html, /验证访问令牌/);
    assert.match(html, /个人资料 → 查看/);
    assert.doesNotMatch(html, /以目标网页 self 请求|填写同一请求的 Authorization/);
    await popup.verifySiteAuthorization(popup.getResults()[0], 'nap_fixture_access_token');
    assert.equal(popup.getResults()[0].importable, true);
    assert.match(popup.node('#importStatus').textContent, /访问令牌验证通过/);
    assert.ok(!popup.node('#results').innerHTML.includes('nap_fixture_access_token'));
    assert.equal(popup.calls.stored.length, 0);
  }
});

test('manual verification is read-only, blocks overlapping actions, and makes successful login selectable', async () => {
  let completeVerification, hubRequests = 0, injected;
  const popup = await makePopup({
    timerCap: 500,
    inject(request, callback) {
      if (!request.args[1].authorization) callback([{ result: { ...fixture, self: { status: 401, data: { message: 'Unauthorized' } } } }]);
      else { injected = request; completeVerification = callback; }
    },
    async fetch() { hubRequests++; throw new Error('Verification must not contact hub'); }
  });
  await popup.runScan('current');
  assert.equal(popup.node('#extensionVersion').textContent, 'v1.0.5');
  assert.match(popup.node('#results').innerHTML, /class="authorization-input"[^>]*type="password"/);
  const site = popup.getResults()[0];
  const verify = popup.verifySiteAuthorization(site, 'Bearer fixture-manual-valid-token');
  await settle();
  assert.equal(popup.node('#scanCurrent').disabled, true);
  assert.equal(popup.node('#scanAll').disabled, true);
  assert.equal(popup.node('#importBtn').disabled, true);
  await popup.runScan('all');
  await popup.importSelected();
  await popup.verifySiteAuthorization(site, 'Bearer fixture-overlapping-token');
  assert.equal(popup.calls.injections, 2);
  assert.equal(popup.calls.tabs, 1);
  assert.equal(hubRequests, 0);
  assert.equal(injected.args[1].expectedOrigin, fixture.origin);
  assert.equal(injected.args[1].authorization, 'Bearer fixture-manual-valid-token');
  completeVerification([{ result: { ...fixture, authType: 'bearer', authCredential: 'fixture-manual-valid-token', authDiagnostics: { storedTokens: 0, cookieAttempts: 0, bearerAttempts: 1, manual: true } } }]);
  await verify;
  assert.equal(popup.getResults()[0].importable, true);
  assert.equal(popup.getResults()[0].authType, 'bearer');
  assert.equal(popup.node('#scanCurrent').disabled, false);
  assert.equal(popup.node('#importBtn').disabled, false);
  assert.match(popup.node('#importStatus').textContent, /网页登录验证通过/);
  assert.ok(!popup.node('#results').innerHTML.includes('fixture-manual-valid-token'));
  assert.equal(popup.calls.stored.length, 0);
  assert.equal(hubRequests, 0);
});

test('failed manual verification restores controls and allows a corrected Authorization retry', async () => {
  let manualAttempts = 0, hubRequests = 0;
  const popup = await makePopup({
    inject(request, callback) {
      if (request.args[1].authorization) manualAttempts++;
      callback([{ result: manualAttempts === 2
        ? { ...fixture, authType: 'bearer', authCredential: 'fixture-corrected-manual-token' }
        : { ...fixture, self: { status: 401, data: { message: 'Unauthorized, invalid access token' } }, authType: 'cookie', authCredential: '' } }]);
    },
    async fetch() { hubRequests++; throw new Error('Unexpected hub request'); }
  });
  await popup.runScan('current');
  await popup.verifySiteAuthorization(popup.getResults()[0], 'Bearer fixture-invalid-manual-token');
  assert.equal(popup.getResults()[0].authCredential, '');
  assert.equal(popup.getResults()[0].importable, false);
  assert.equal(popup.node('#scanCurrent').disabled, false);
  assert.equal(popup.node('#scanAll').disabled, false);
  assert.match(popup.node('#results').innerHTML, /verify-auth/);
  assert.match(popup.node('#importStatus').textContent, /验证未通过/);
  await popup.verifySiteAuthorization(popup.getResults()[0], 'Bearer fixture-corrected-manual-token');
  assert.equal(popup.getResults()[0].importable, true);
  assert.equal(popup.getResults()[0].authCredential, 'fixture-corrected-manual-token');
  assert.equal(hubRequests, 0);
});

test('Linxi Sub2API probes the verified Bearer API directly without exhausting New API routes', async () => {
  const token = 'fixture-sub2api-access-token';
  const calls = [];
  const probe = makeProbe(async (path, options) => {
    calls.push({ path, method: options.method, headers: options.headers });
    assert.equal(options.headers.authorization, `Bearer ${token}`);
    assert.equal(options.headers['new-api-user'], undefined);
    if (path === '/api/v1/auth/me') return response({ code: 0, data: { id: 84, username: 'linxi', balance: 35.35 } });
    if (path === '/api/v1/check-in/status') return response({ code: 0, data: { enabled: true, checked_in_today: true, free_balance: 684.77, balance: 35.35, turnstile_required: false } });
    throw new Error(`Unexpected route ${path}`);
  }, { localStorage: fixtureStorage([['auth_token', token], ['auth_user', JSON.stringify({ id: 42, balance: 100 })], ['refresh_token', 'fixture-private-refresh-token']]) }, 'https://k40.shengqainbang.cn');
  const result = await probe('https://hub.example');
  assert.deepEqual(calls.map(({ path, method }) => ({ path, method })), [
    { path: '/api/v1/auth/me', method: 'GET' }, { path: '/api/v1/check-in/status', method: 'GET' }
  ]);
  assert.equal(calls[0].headers['X-User-UI-Request'], '1');
  assert.equal(result.authCredential, token);
  assert.equal(result.authDiagnostics.bearerAttempts, 1);
  assert.equal(result.authDiagnostics.cookieAttempts, 0);
  assert.equal(result.userId, '84');
  const site = detectSite(result);
  assert.equal(site.panelType, 'sub2api');
  assert.equal(site.adapterId, 'sub2api');
  assert.equal(site.importable, true);
  assert.equal(site.balance, '免费 $684.77 · 付费 $35.35');
  assert.match(describeSite(site), /Sub2API.*今日已签到/);
  assert.ok(!JSON.stringify(result).includes('fixture-private-refresh-token'));
});

test('Sub2API storage markers route an unknown host without trusting cached account data', async () => {
  const token = 'fixture-sub2api-rejected';
  const calls = [];
  const probe = makeProbe(async path => { calls.push(path); return response({ code: 'UNAUTHORIZED', message: `Invalid ${token}` }, 401); }, {
    localStorage: fixtureStorage([['sub2api_locale', 'zh'], ['auth_user', JSON.stringify({ id: 42, balance: 100 })], ['auth_token', token]])
  });
  const result = await probe('https://hub.example');
  assert.deepEqual(calls, ['/api/v1/auth/me']);
  assert.equal(detectSite(result).loggedIn, false);
  assert.equal(detectSite(result).status, 'unauthenticated');
  assert.equal(result.authCredential, '');
  assert.ok(!JSON.stringify(result).includes(token));
});

test('Xingchi falls back to public Sub2API settings and imports with read-only native check-in detection', async () => {
  const origin = 'https://xingchiapi.com';
  const token = 'fixture-xingchi-login-token';
  const requests = [];
  const probe = makeProbe(async (path, options) => {
    requests.push({ path, ...options });
    if (path === '/api/status') return new Response('404 page not found', { status: 404 });
    if (path === '/api/v1/settings/public') {
      return response({ code: 0, data: { site_name: '星驰API公益站', version: '0.2.18', registration_enabled: true, server_timezone: 'Asia/Shanghai' } });
    }
    if (path === '/api/v1/auth/me') return response({ code: 0, data: { id: 77, balance: 12.25 } });
    if (path === '/api/v1/user/checkin') return response({ code: 0, data: { enabled: true, claimed_today: false, amount: 300 } });
    throw new Error(`Unexpected route ${path}`);
  }, { localStorage: fixtureStorage([['auth_token', token], ['auth_user', '{"id":42}']]) }, origin, '仪表盘 - 星驰API公益站');
  let payload;
  const popup = await makePopup({
    query(_filter, callback) { callback([{ id: 7, url: origin + '/dashboard' }]); },
    inject(request, callback) { probe(...request.args).then(result => callback([{ result }])); },
    fetch: async (url, options) => {
      if (new URL(url).pathname === '/api/import/check') return { status: 200, json: async () => ({ exists: false }) };
      assert.equal(new URL(url).pathname, '/api/import/account');
      assert.equal(options.method, 'POST');
      payload = JSON.parse(options.body);
      return { status: 200, json: async () => ({ result: 'created', verification: { balance: '$12.25', checkinSupported: true } }) };
    }
  });

  await popup.runScan('current');
  const site = popup.getResults()[0];
  assert.equal(site.name, '星驰API公益站');
  assert.equal(site.status, 'ok');
  assert.equal(site.panelType, 'sub2api');
  assert.equal(site.userId, '77');
  assert.equal(site.balance, '$12.25');
  assert.equal(site.checkinSupported, true);
  assert.equal(site.checkedToday, false);
  assert.match(popup.node('#results').innerHTML, /可签到/);
  assert.doesNotMatch(popup.node('#results').innerHTML, /探测失败|fixture-xingchi-login-token/);

  await popup.importSelected();
  const routes = ['/api/status', '/api/v1/settings/public', '/api/v1/auth/me', '/api/v1/user/checkin'];
  assert.deepEqual(requests.map(request => request.path), [...routes, ...routes]);
  assert.ok(requests.every(request => request.method === 'GET'));
  for (const request of requests.filter(item => item.path === '/api/v1/settings/public')) {
    assert.equal(request.credentials, 'omit');
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers['new-api-user'], undefined);
  }
  for (const request of requests.filter(item => ['/api/v1/auth/me', '/api/v1/user/checkin'].includes(item.path))) {
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    assert.equal(request.headers['new-api-user'], undefined);
    assert.equal(request.headers['X-User-UI-Request'], '1');
  }
  assert.equal(popup.calls.cookies, 0);
  assert.equal(payload.adapterId, 'sub2api');
  assert.equal(payload.baseUrl, origin);
  assert.equal(payload.userId, '77');
  assert.equal(payload.credential, token);
  assert.equal(payload.browserCookie, '');
  assert.equal(payload.checkinSupported, true);
  assert.match(popup.node('#importStatus').textContent, /已加入.*余额/);
});

test('Sub2API fallback requires a successful public settings envelope and all protocol markers', async () => {
  const settings = { site_name: 'Other panel', version: '1.0.0', registration_enabled: false, server_timezone: 'UTC' };
  for (const publicSettings of [
    response({ code: 0, data: settings }, 403),
    response({ code: '0', data: settings }),
    response({ code: 0, data: { ...settings, server_timezone: '' } }),
    response({ code: 0, data: { ...settings, registration_enabled: 'false' } })
  ]) {
    const paths = [];
    const probe = makeProbe(async path => {
      paths.push(path);
      if (path === '/api/status') return new Response('404 page not found', { status: 404 });
      if (path === '/api/v1/settings/public') return publicSettings;
      if (path === '/api/user/self') return response(fixture.self.data);
      if (path === '/api/user/checkin') return response(fixture.checkin.data);
      throw new Error(`Unexpected route ${path}`);
    });
    const result = await probe('https://hub.example');
    assert.deepEqual(paths, ['/api/status', '/api/v1/settings/public', '/api/user/self', '/api/user/checkin']);
    assert.equal(detectSite(result).panelType, 'newapi');
    assert.equal(detectSite(result).importable, true);
  }
});

test('Sub2API rejects failed business responses and refresh tokens without exporting either', async () => {
  let calls = 0;
  const token = 'fixture-sub2api-business-failure';
  const probe = makeProbe(async () => { calls++; return response({ code: 401, message: `Rejected ${token}`, data: { id: 42, balance: 100 } }); }, {
    localStorage: fixtureStorage([['auth_token', token], ['refresh_token', 'fixture-sub2api-refresh-only']])
  }, 'https://k40.shengqainbang.cn');
  const result = await probe('https://hub.example');
  assert.equal(calls, 1);
  assert.equal(result.authCredential, '');
  assert.equal(detectSite(result).importable, false);
  assert.ok(!JSON.stringify(result).includes(token));
  const missingToken = makeProbe(async () => { throw new Error('Refresh token must never authenticate'); }, {
    localStorage: fixtureStorage([['refresh_token', 'fixture-sub2api-refresh-only'], ['auth_user', JSON.stringify({ id: 42, balance: 100 })]])
  }, 'https://k40.shengqainbang.cn');
  const missingResult = await missingToken('https://hub.example');
  assert.equal(missingResult.authDiagnostics.bearerAttempts, 0);
  assert.equal(detectSite(missingResult).status, 'unauthenticated');
});

test('Sub2API identity read timeouts name the correct endpoint and preserve no credentials', { timeout: 1000 }, async () => {
  const probe = makeProbe(() => new Promise(() => {}), {
    localStorage: fixtureStorage([['auth_token', 'fixture-sub2api-timeout']])
  }, 'https://k40.shengqainbang.cn');
  const result = await probe('https://hub.example', { requestTimeoutMs: 5, totalTimeoutMs: 25 });
  assert.equal(result.timedOut, true);
  assert.equal(result.authCredential, '');
  assert.match(detectSite(result).error, /Sub2API.*\/api\/v1\/auth\/me.*超时/);
});

test('Sub2API optional check-in timeout preserves verified user and exact monetary balance', { timeout: 1000 }, async () => {
  const probe = makeProbe(async path => path === '/api/v1/auth/me'
    ? response({ code: 0, data: { id: 42, balance: '0', free_balance: '123.45' } }) : new Promise(() => {}), {
    localStorage: fixtureStorage([['auth_token', 'fixture-sub2api-slow-checkin']])
  }, 'https://k40.shengqainbang.cn');
  const result = await probe('https://hub.example', { requestTimeoutMs: 5, totalTimeoutMs: 25 });
  const site = detectSite(result);
  assert.equal(site.importable, true);
  assert.equal(site.balance, '免费 $123.45 · 付费 $0.00');
  assert.equal(site.checkinSupported, null);
});

test('Sub2API manual Authorization validates only the supplied token and origin guard precedes all requests', async () => {
  const headers = [];
  const probe = makeProbe(async (path, options) => {
    headers.push(options.headers.authorization);
    return response({ code: 0, data: path.endsWith('/me') ? { id: 42, balance: 5 } : { enabled: true } });
  }, { localStorage: fixtureStorage([['auth_token', 'fixture-sub2api-stale']]) }, 'https://k40.shengqainbang.cn');
  const mismatch = await probe('https://hub.example', { expectedOrigin: 'https://other.example', authorization: 'fixture-manual-secret' });
  assert.equal(mismatch.originMismatch, true);
  assert.equal(headers.length, 0);
  const result = await probe('https://hub.example', { expectedOrigin: 'https://k40.shengqainbang.cn', authorization: 'Bearer fixture-manual-secret' });
  assert.equal(result.authCredential, 'fixture-manual-secret');
  assert.deepEqual(headers, ['Bearer fixture-manual-secret', 'Bearer fixture-manual-secret']);
});

test('Sub2API import carries the verified adapter and identity without collecting browser cookies', async () => {
  const token = 'fixture-sub2api-import-token';
  const subFixture = { ...fixture, protocol: 'sub2api', authType: 'bearer', authCredential: token,
    self: { status: 200, data: { code: 0, data: { id: 42, balance: 35.35 } } },
    checkin: { status: 200, data: { code: 0, data: { enabled: true } } } };
  let payload;
  const popup = await makePopup({
    inject(request, callback) {
      if (request.args[1].authorization) assert.equal(request.args[1].authorization, token);
      callback([{ result: subFixture }]);
    },
    fetch: async (url, options) => {
      if (url.includes('/check?')) return { status: 200, json: async () => ({ exists: false }) };
      payload = JSON.parse(options.body);
      return { status: 200, json: async () => ({ result: 'created' }) };
    }
  });
  await popup.runScan('current');
  assert.ok(!popup.node('#results').innerHTML.includes(token));
  await popup.importSelected();
  assert.equal(payload.adapterId, 'sub2api');
  assert.equal(payload.panelType, 'sub2api');
  assert.equal(payload.userId, '42');
  assert.equal(payload.credential, token);
  assert.equal(popup.calls.cookies, 0);
  assert.equal(payload.browserCookie, '');
  assert.match(popup.node('#importStatus').textContent, /登录令牌过期后，请重新登录网站并再次导入。/);
});

test('Sub2API failure redacts its login token even after unrelated storage tokens fill the generic limit', async () => {
  const token = 'fixture-fourth-sub2api-token';
  const probe = makeProbe(async () => response({ code: 'UNAUTHORIZED', message: `Rejected ${token}` }, 401), {
    localStorage: fixtureStorage([['token', 'fixture-unrelated-token'], ['access_token', 'fixture-unrelated-access'], ['authorization', 'fixture-unrelated-auth'], ['auth_token', token]])
  }, 'https://k40.shengqainbang.cn');
  const result = await probe('https://hub.example');
  assert.equal(result.authCredential, '');
  assert.ok(!JSON.stringify(result).includes(token));
});

test('a generic auth_token alone does not reroute another panel to Sub2API', async () => {
  const paths = [];
  const probe = makeProbe(async path => {
    paths.push(path);
    return response(path === '/api/status' ? fixture.status.data : path === '/api/user/self' ? fixture.self.data : { success: true });
  }, { localStorage: fixtureStorage([['auth_token', 'fixture-other-panel-token']]) });
  const result = await probe('https://hub.example');
  assert.equal(detectSite(result).panelType, 'newapi');
  assert.ok(paths.every(path => !path.startsWith('/api/v1/')));
});

test('web collection routes both exact sites without probing or collecting credentials', async () => {
  const popup = await makePopup({ query(_filter, callback) {
    callback([{ id:1, url:'https://ai.chatflowsai.com/dashboard' }, { id:2, url:'https://gogo.aiqingxiang.xyz/redeem' }]);
  }});
  await popup.runScan('all');
  assert.equal(popup.calls.injections,0);
  assert.equal(popup.calls.cookies,0);
  assert.equal(popup.getResults().length,2);
  assert.ok(popup.getResults().every(s => s.status === 'web' && !s.loggedIn && !s.importable));
  assert.match(popup.node('#results').innerHTML,/hub.example\/#web-chatflows/);
  assert.match(popup.node('#results').innerHTML,/hub.example\/#web-qingxiang/);
  assert.match(popup.node('#scanStatus').textContent,/2 个云端签到/);
});
