import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanSiteName, dedupeOrigins, detectSite, describeSite, formatBalance, pickUserIdCandidates, summarizeScan } from '../browser-extension/detector.js';

const statusOk = { status: 200, data: { success: true, data: { system_name: '糖糕站', version: 'v1.2.3', quota_per_unit: 500000 } } };
const selfOk = { status: 200, data: { success: true, data: { id: 42, username: 'tanggao', quota: 1625000, used_quota: 0 } } };

test('dedupes tabs by origin and skips non-web and hub pages', () => {
  const { targets, skipped } = dedupeOrigins([
    { id: 1, url: 'https://a.example.com/console' },
    { id: 2, url: 'https://a.example.com/other' },
    { id: 3, url: 'https://b.example.com/' },
    { id: 4, url: 'chrome://extensions/' },
    { id: 5, url: 'about:blank' },
    { id: 6, url: 'file:///etc/hosts' },
    { id: 7, url: 'https://hub.example.com/' },
    { id: 8 }
  ], 'https://hub.example.com');
  assert.deepEqual(targets.map(x => [x.origin, x.tabId]), [['https://a.example.com', 1], ['https://b.example.com', 3]]);
  assert.equal(skipped.length, 4);
});

test('extracts numeric user ids from storage without dumping everything', () => {
  const candidates = pickUserIdCandidates({
    localStorage: [
      ['user', '{"id": 42, "username": "tanggao"}'],
      ['uid', '42'],
      ['theme', 'dark'],
      ['session', 'not-a-number-object'],
      ['account', '{"user_id": "77"}']
    ],
    sessionStorage: [['uid', '42']]
  });
  assert.deepEqual(candidates, ['42', '77']);
  assert.equal(pickUserIdCandidates({ localStorage: [['random', '{"data": 1}']], sessionStorage: [] }).length, 0);
});

test('detects a logged-in New API site with balance and checkin state', () => {
  const site = detectSite({
    origin: 'https://a.example.com', title: '糖糕站 - New API',
    status: statusOk, self: selfOk, checkin: { status: 405, data: null }, userId: '42', candidates: ['42']
  });
  assert.equal(site.panelType, 'newapi');
  assert.equal(site.loggedIn, true);
  assert.equal(site.status, 'ok');
  assert.equal(site.name, '糖糕站');
  assert.equal(site.userId, '42');
  assert.equal(site.balance, '$3.25');
  assert.equal(site.checkinSupported, true);
  assert.equal(site.importable, true);
  assert.match(describeSite(site), /New API Adapter · 已登录 · 可签到 · 余额 \$3\.25/);
});

test('treats a 404 checkin probe as unconfirmed instead of unsupported', () => {
  const site = detectSite({
    origin: 'https://a.example.com', title: '糖糕站',
    status: statusOk, self: selfOk, checkin: { status: 404, data: { message: 'Not Found' } }, userId: '42', candidates: ['42']
  });
  assert.equal(site.checkinSupported, null);
  assert.match(describeSite(site), /签到接口未确认/);
});

test('reports a recognized panel with a missing user id for manual completion', () => {
  const site = detectSite({
    origin: 'https://a.example.com', title: '一元站',
    status: statusOk, self: { status: 401, data: null }, checkin: { status: 401, data: null }, userId: '', candidates: []
  });
  assert.equal(site.status, 'missing-user-id');
  assert.equal(site.importable, false);
  assert.equal(site.checkinSupported, true);
  assert.match(describeSite(site), /未自动找到用户 ID/);
});

test('reports interface authorization failure without claiming the browser login expired', () => {
  const site = detectSite({
    origin: 'https://a.example.com', title: '一元站',
    status: statusOk, self: { status: 401, data: null }, checkin: { status: 0 }, userId: '', candidates: ['42', '77']
  });
  assert.equal(site.status, 'unauthenticated');
  assert.match(describeSite(site), /接口未授权/);
  assert.doesNotMatch(describeSite(site), /登录已过期/);
});

test('AnyRouter authorization failures direct users to scoped access tokens without exposing response echoes', () => {
  for (const candidates of [[], ['42']]) {
    const site = detectSite({ origin: 'https://anyrouter.top', title: 'Any Router', status: statusOk,
      self: { status: 401, data: { message: 'Unauthorized, invalid access token fixture-private-token' } }, candidates });
    assert.equal(site.status, 'unauthenticated');
    assert.equal(site.importable, false);
    assert.match(site.error, /安全与访问 → 访问令牌/);
    assert.match(site.error, /Authorization.*验证.*加入积分台/);
    assert.match(site.error, /HTTP 401/);
    assert.doesNotMatch(site.error, /fixture-private-token|登录已过期|重新登录|刷新网页/);
    assert.match(describeSite(site), /接口未授权/);
  }
});

test('AnyRouter access-token guidance stays on its exact HTTPS origin and preserves identity correction', () => {
  for (const origin of ['https://anyrouter.top.example', 'http://anyrouter.top', 'https://anyrouter.top:444', 'https://other.example']) {
    const site = detectSite({ origin, title: 'Any Router', status: statusOk,
      self: { status: 401, data: { message: 'Unauthorized' } }, candidates: ['42'] });
    assert.doesNotMatch(site.error, /安全与访问|页面内存/);
  }
  const mismatch = detectSite({ origin: 'https://anyrouter.top', title: 'Any Router', status: statusOk,
    self: { status: 403, data: { message: 'New-Api-User 用户 ID 不匹配' } }, candidates: ['42'] });
  assert.equal(mismatch.status, 'missing-user-id');
  assert.match(mismatch.error, /用户 ID 不匹配/);
  assert.doesNotMatch(mismatch.error, /访问令牌/);
  const loggedIn = detectSite({ origin: 'https://anyrouter.top', title: 'Any Router', status: statusOk, self: selfOk });
  assert.equal(loggedIn.status, 'ok');
  assert.equal(loggedIn.error, '');
});

test('marks non-panel sites as unsupported', () => {
  const site = detectSite({
    origin: 'https://blog.example.com', title: '我的博客',
    status: { status: 200, data: null }, self: { status: 404, data: { message: 'Not Found' } }, checkin: { status: 0 }, userId: '', candidates: []
  });
  assert.equal(site.status, 'unsupported');
  assert.equal(site.importable, false);
  assert.match(describeSite(site), /非支持站点/);
});

test('formats balances with site quota settings', () => {
  assert.equal(formatBalance(1625000, statusOk.data), '$3.25');
  assert.equal(formatBalance(1625000, { data: { quota_per_unit: 500000, quota_display_type: 'CNY', usd_exchange_rate: 7.2 } }), '¥23.40');
  assert.equal(formatBalance('bad', {}), '—');
});

test('cleans panel suffixes from site titles', () => {
  assert.equal(cleanSiteName('糖糕站 - New API', 'https://a.example.com'), '糖糕站');
  assert.equal(cleanSiteName('一元站 | One API', 'https://b.example.com'), '一元站');
  assert.equal(cleanSiteName('', 'https://c.example.com'), 'c.example.com');
});

test('summarizes scan results', () => {
  const summary = summarizeScan([
    { panelType: 'newapi', importable: true },
    { panelType: 'newapi', importable: false },
    { panelType: 'unsupported', importable: false }
  ]);
  assert.deepEqual(summary, { total: 3, supported: 2, importable: 1 });
});

test('unknown sites surface read-only discovery instead of support claims', () => {
  const site = detectSite({
    origin: 'https://forum.example.com', title: '论坛',
    status: { status: 200, data: null }, self: { status: 404, data: null }, checkin: { status: 0 },
    userId: '', candidates: [],
    discovery: {
      possibleUserEndpoints: [{ path: '/api/me' }],
      possibleBalanceEndpoints: [{ path: '/api/points' }],
      possibleCheckinEndpoints: [{ path: '/api/checkin/status' }]
    }
  });
  assert.equal(site.status, 'unknown-site');
  assert.equal(site.importable, false);
  const description = describeSite(site);
  assert.match(description, /Unknown Site/);
  assert.match(description, /疑似签到接口/);
  assert.match(description, /人工确认/);
});

test('sites with no discovery hints stay plainly unsupported', () => {
  const site = detectSite({
    origin: 'https://blog.example.com', title: '博客',
    status: { status: 200, data: null }, self: { status: 404, data: null }, checkin: { status: 0 },
    userId: '', candidates: [], discovery: { possibleUserEndpoints: [], possibleBalanceEndpoints: [], possibleCheckinEndpoints: [] }
  });
  assert.equal(site.status, 'unsupported');
  assert.match(describeSite(site), /非支持站点/);
});

test('user ID mismatch is exposed for correction instead of being labelled an expired session', () => {
  const site = detectSite({ origin: 'https://fixture.example', title: 'Any Router', status: statusOk,
    self: { status: 403, data: { success: false, message: 'New-Api-User 用户 ID 不匹配' } }, userId: '11', candidates: ['11'] });
  assert.equal(site.status, 'missing-user-id');
  assert.match(site.error, /用户 ID 不匹配/);
  assert.equal(site.loggedIn, false);
});

test('HTTP 403 JSON message remains visible without making a browser session claim', () => {
  const site = detectSite({ origin: 'https://fixture.example', title: 'Any Router', status: statusOk,
    self: { status: 403, data: { message: 'Forbidden: request blocked' } }, candidates: ['42'] });
  assert.equal(site.status, 'unauthenticated');
  assert.match(site.error, /Forbidden: request blocked/);
  assert.match(describeSite(site), /登录状态尚未确认/);
});

test('HTTP 200 with success false and stale user data is not a logged-in account', () => {
  const site = detectSite({ origin: 'https://fixture.example', title: 'Any Router', status: statusOk,
    self: { status: 200, data: { success: false, message: '登录失效', data: { id: 42, quota: 1000 } } }, candidates: ['42'] });
  assert.equal(site.loggedIn, false);
  assert.equal(site.importable, false);
});

test('HTML response is displayed as a page response even when the panel itself is recognized', () => {
  const site = detectSite({ origin: 'https://fixture.example', title: 'Any Router', status: statusOk,
    self: { status: 403, data: null, responseType: 'html' }, candidates: ['42'] });
  assert.equal(site.status, 'verification-required');
  assert.match(site.error, /HTTP 403/);
  assert.equal(site.importable, false);
});

test('a browser verification page does not prove the check-in endpoint is usable', () => {
  const site = detectSite({ origin: 'https://fixture.example', title: 'Any Router', status: statusOk,
    self: selfOk, userId: '42', candidates: ['42'], checkin: { status: 403, data: null, responseType: 'html' } });
  assert.equal(site.loggedIn, true);
  assert.equal(site.checkinSupported, null);
});

test('Agent Router reports daily login rewards without accepting stale endpoint hints', () => {
  for (const self of [selfOk, { status: 401, data: { message: 'Unauthorized' } }]) {
    const site = detectSite({ origin: 'https://ps.air-outer.com', title: 'Agent Router', status: { ...statusOk, data: { ...statusOk.data, checkin_enabled: true } }, self, userId: '42', candidates: ['42'], checkin: { status: 200, data: { success: true } } });
    assert.equal(site.checkinMode, 'login');
    assert.equal(site.checkinSupported, false);
    if (site.loggedIn) {
      assert.equal(site.importable, true);
      assert.match(describeSite(site), /每日登录奖励.*需在积分台配置账号密码/);
      assert.doesNotMatch(describeSite(site), /可签到/);
    }
  }
});

test('login reward classification never spreads to lookalike origins', () => {
  for (const origin of ['https://ps.air-outer.com.example', 'http://ps.air-outer.com', 'https://ps.air-outer.com:444', 'https://other.example']) {
    const site = detectSite({ origin, title: 'Agent Router', status: statusOk, self: selfOk, checkin: { status: 200, data: { success: true } } });
    assert.equal(site.checkinMode, 'endpoint');
    assert.equal(site.checkinSupported, true);
  }
});

test('Sub2API treats CAPTCHA and disabled check-in as distinct from an available daily action', () => {
  const probe = { origin: 'https://k40.shengqainbang.cn', title: '林夕', protocol: 'sub2api', self: { status: 200, data: { code: 0, data: { id: 42, balance: 2 } } } };
  const captcha = detectSite({ ...probe, checkin: { status: 200, data: { code: 0, data: { enabled: true, turnstile_required: true, checked_in_today: false } } } });
  assert.equal(captcha.importable, true);
  assert.equal(captcha.checkinNeedsVerification, true);
  assert.match(describeSite(captcha), /需要网页验证码/);
  const disabled = detectSite({ ...probe, checkin: { status: 200, data: { code: 0, data: { enabled: false } } } });
  assert.equal(disabled.checkinSupported, false);
  assert.match(describeSite(disabled), /不可签到/);
  const denied = detectSite({ ...probe, checkin: { status: 401, data: { code: 'UNAUTHORIZED', data: { enabled: true } } } });
  assert.equal(denied.checkinSupported, null);
  const absent = detectSite({ ...probe, checkin: { status: 404, data: null, responseType: 'text' } });
  assert.equal(absent.checkinSupported, null);
  assert.equal(absent.importable, true);
  const gated = detectSite({ ...probe, checkin: { status: 404, data: null, responseType: 'html', verificationRequired: true } });
  assert.equal(gated.checkinSupported, null);
});

test('Sub2API never imports cached, malformed, or business-rejected identity and balances', () => {
  for (const [code, data] of [[401, { id: 42, balance: 5 }], [0, { id: 42, balance: null }], [0, { id: 42, balance: '' }], [0, { id: 'invalid', balance: 5 }], [0, { id: 42, balance: 'NaN' }]]) {
    const site = detectSite({ origin: 'https://k40.shengqainbang.cn', protocol: 'sub2api', self: { status: 200, data: { code, data } }, userId: '42' });
    assert.equal(site.importable, false);
    assert.equal(site.loggedIn, false);
  }
});

test('Xingchi reads the native claimed_today flag and rejects incomplete capability evidence', () => {
  const probe = { origin: 'https://xingchiapi.com', protocol: 'sub2api', self: { status: 200, data: { code: 0, data: { id: 42, balance: 2 } } } };
  const nativeStatus = data => ({ ...probe, checkin: { status: 200, data: { code: 0, data } } });
  const checked = detectSite(nativeStatus({ enabled: true, claimed_today: true }));
  assert.equal(checked.checkinSupported, true);
  assert.match(describeSite(checked), /今日已签到/);
  assert.equal(detectSite(nativeStatus({ enabled: true, checked_in_today: true })).checkinSupported, null);
  assert.equal(detectSite(nativeStatus({ enabled: false })).checkinSupported, false);
});
