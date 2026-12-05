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

function makeProbe(fetch, storage = {}, origin = fixture.origin) {
  return vm.runInNewContext(`${probeSource}\nprobeInPage;`, {
    location: { origin }, document: { title: fixture.title },
    localStorage: storage.localStorage || emptyStorage, sessionStorage: storage.sessionStorage || emptyStorage,
    fetch, AbortController, Date, setTimeout, clearTimeout
  });
}
function response(data, status = 200) { return { status, text: async () => JSON.stringify(data) }; }
const settle = () => new Promise(resolve => setImmediate(resolve));

async function makePopup({ inject, query, fetch, cookies, timerCap = 35 } = {}) {
  const nodes = new Map();
  const node = selector => {
    if (!nodes.has(selector)) nodes.set(selector, { value: '', textContent: '', innerHTML: '', disabled: false, open: false });
    return nodes.get(selector);
  };
  const calls = { tabs: 0, injections: 0, cookies: 0, stored: [] };
  const controls = { ids: [], picks: [] };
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
      cookies: { getAll(_filter, callback) { calls.cookies++; callback(cookies || []); } },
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
    dedupeOrigins, detectSite, describeSite, URL, Promise, AbortController, fetch, confirm: () => true,
    // Accelerate timeout fixtures; no real browser is launched by these tests.
    setTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, timerCap)),
    clearTimeout
  };
  const code = source.replace(/^import[^\n]*\n/gm, '') + '\n;globalThis.scanTest = { runScan, importSelected, getResults: () => [...scanResults.values()] };';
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

test('AnyRouter scan only GETs sign_in and does not trigger a real check-in', async () => {
  const paths = [];
  const probe = makeProbe(async (path, options) => {
    assert.equal(options.method, 'GET');
    paths.push(path);
    if (path === '/api/status') return response(fixture.status.data);
    if (path === '/api/user/self') return response(fixture.self.data);
    return response({}, 405);
  }, {}, 'https://anyrouter.top');
  await probe('https://hub.example');
  assert.deepEqual(paths, ['/api/status', '/api/user/self', '/api/user/sign_in']);
});

test('Bearer import sends validated token only to configured hub without reading Cookie or persisting token', async () => {
  const token = 'fixture-validated-login-token';
  const requests = [];
  const popup = await makePopup({
    inject(_request, callback) { callback([{ result: { ...fixture, authType: 'bearer', authCredential: token } }]); },
    async fetch(url, options) {
      requests.push({ url, ...options });
      return { status: 200, json: async () => url.includes('/check?') ? { exists: false } : { result: 'created' } };
    }
  });
  await popup.runScan('current');
  assert.ok(!popup.node('#results').innerHTML.includes(token));
  await popup.importSelected();
  assert.equal(popup.calls.cookies, 0);
  assert.equal(popup.calls.stored.length, 0);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => request.url.startsWith('https://hub.example/')));
  assert.ok(requests.every(request => request.redirect === 'error'));
  const payload = JSON.parse(requests[1].body);
  assert.equal(payload.authType, 'bearer');
  assert.equal(payload.credential, token);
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
  assert.equal(popup.calls.cookies, 0);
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
