import { dedupeOrigins, detectSite, describeSite } from './detector.js';

const $ = selector => document.querySelector(selector);

// ---- chrome API 兼容封装：Chrome / Firefox 都支持回调式调用 ----
function callApi(method, ...args) {
  return new Promise((resolve, reject) => {
    try {
      method(...args, result => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message)); else resolve(result);
      });
    } catch (error) { reject(error); }
  });
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function loadSettings() {
  const stored = await callApi(chrome.storage.local.get.bind(chrome.storage.local), ['hubUrl', 'importToken']);
  $('#hubUrl').value = stored.hubUrl || '';
  $('#importToken').value = stored.importToken || '';
  return { hubUrl: (stored.hubUrl || '').trim().replace(/\/+$/, ''), importToken: (stored.importToken || '').trim() };
}

async function saveSettings() {
  const hubUrl = $('#hubUrl').value.trim().replace(/\/+$/, '');
  const importToken = $('#importToken').value.trim();
  await callApi(chrome.storage.local.set.bind(chrome.storage.local), { hubUrl, importToken });
  return { hubUrl, importToken };
}

// 同源只读探测：先使用 Cookie，再尝试页面保存的登录 access token。
// 仅验证通过的令牌返回扩展内存；不写入扩展存储、DOM 或日志。
function probeInPage(hubOrigin, limits = {}) {
  const NUMERIC = /^\d{1,20}$/;
  if (location.origin === hubOrigin) return { isHub: true, origin: location.origin };
  if (limits.expectedOrigin && location.origin !== limits.expectedOrigin) return { origin: location.origin, originMismatch: true };
  const manualAuthorization = String(limits.authorization || '').trim().replace(/^Authorization:\s*/i, '').replace(/^Bearer\s+/i, '').trim();
  if (manualAuthorization && (manualAuthorization.length > 8192 || !/^[A-Za-z0-9._~+\/-]+=*$/.test(manualAuthorization))) {
    return { origin: location.origin, inputError: location.origin === 'https://anyrouter.top'
      ? '访问令牌格式不正确，请填写完整访问令牌，或 Bearer 加空格再加访问令牌'
      : 'Authorization 格式不正确，请只复制请求标头中这一项的完整值（Bearer …）' };
  }
  const requestTimeoutMs = Math.max(1, Number(limits.requestTimeoutMs) || 4000);
  const totalTimeoutMs = Math.max(1, Number(limits.totalTimeoutMs) || 18000);
  const deadline = Date.now() + totalTimeoutMs;
  const probeErrors = [];
  const authDiagnostics = { storedTokens: 0, cookieAttempts: 0, bearerAttempts: 0, manual: Boolean(manualAuthorization) };
  let timedOut = false;
  const storageEntries = () => {
    const collect = store => {
      const entries = [];
      try {
        for (let index = 0; index < store.length; index += 1) {
          const key = store.key(index);
          if (key) entries.push([key, store.getItem(key)]);
        }
      } catch {}
      return entries;
    };
    return { localStorage: collect(localStorage), sessionStorage: collect(sessionStorage) };
  };
  const candidatesFromStorage = entries => {
    const found = [];
    const push = value => { if (NUMERIC.test(String(value)) && !found.includes(String(value))) found.push(String(value)); };
    const scan = list => {
      for (const [key, value] of list || []) {
        if (typeof value !== 'string') continue;
        if (NUMERIC.test(value) && /user|uid|account/i.test(key)) push(value);
        if (/user|account/i.test(key) && value.startsWith('{')) {
          try {
            const obj = JSON.parse(value);
            for (const field of ['id', 'user_id', 'userId', 'ID', 'Id']) {
              const candidate = obj?.[field];
              if (typeof candidate === 'number' || typeof candidate === 'string') push(candidate);
            }
          } catch {}
        }
      }
    };
    scan(entries?.localStorage);
    scan(entries?.sessionStorage);
    return found.slice(0, 5);
  };
  const tokensFromStorage = entries => {
    const found = [];
    const push = value => {
      if (typeof value !== 'string') return;
      const token = value.trim().replace(/^Bearer\s+/i, '');
      // 排除模型 API Key；不扫描任意字符串或 refresh token。
      if (token.length >= 8 && token.length <= 8192 && !/[\s\x00-\x1f\x7f]/.test(token) && !/^sk-/i.test(token) && !found.includes(token)) found.push(token);
    };
    for (const [key, value] of [...(entries.localStorage || []), ...(entries.sessionStorage || [])]) {
      if (typeof value !== 'string') continue;
      if (/^(?:access[_-]?token|auth[_-]?token|authorization|token)$/i.test(key)) {
        try { push(JSON.parse(value)); } catch { push(value); }
      }
      if (/^(?:user|userInfo|user_info|account|auth)$/i.test(key)) {
        try {
          const user = JSON.parse(value);
          for (const field of ['access_token', 'accessToken', 'token', 'authorization']) push(user?.[field]);
        } catch {}
      }
    }
    return found.slice(0, 3);
  };
  const getJSON = async (path, headers = {}, credentials = 'include') => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      timedOut = true;
      return { status: 0, data: null, error: '整站扫描达到时间上限' };
    }
    const controller = new AbortController();
    let timer;
    try {
      const request = (async () => {
        const response = await fetch(path, { method: 'GET', headers: { accept: 'application/json, text/plain, */*', ...headers }, credentials, redirect: 'error', cache: 'no-store', signal: controller.signal });
        const text = await response.text();
        try { return { status: response.status, data: JSON.parse(text) }; }
        catch {
          const isHtml = /text\/html/i.test(response.headers?.get?.('content-type') || '') || /^\s*<(?:!doctype|html|head|body|script)\b/i.test(text);
          return {
            status: response.status, data: null,
            responseType: isHtml ? 'html' : 'text',
            verificationRequired: isHtml && /acw_sc__v2|cdn_sec_tc|cf-chl-|challenge-platform|turnstile|just a moment/i.test(text),
            error: `接口返回${isHtml ? '网页，无法据此确认登录状态' : '非 JSON 内容'}（HTTP ${response.status}）`
          };
        }
      })();
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve({ status: 0, data: null, error: '接口请求超时' });
          controller.abort();
        }, Math.min(requestTimeoutMs, remaining));
      });
      const result = await Promise.race([request, timeout]);
      if (result.error) probeErrors.push(`${path}：${result.error}`);
      return result;
    } catch (error) {
      const message = String((error && error.message) || error);
      probeErrors.push(`${path}：${message}`);
      return { status: 0, data: null, error: message };
    } finally { clearTimeout(timer); }
  };
  const discoverInPage = async getJSON => {
    const paths = ['/api/user', '/api/user/self', '/api/me', '/api/profile', '/api/account', '/api/points', '/api/balance', '/api/user/points', '/api/user/balance', '/api/checkin/status', '/api/signin/status', '/api/checkin', '/api/user/checkin'];
    const userHints = ['id', 'user_id', 'userid', 'uid', 'username', 'email', 'nickname'];
    const balanceHints = ['points', 'balance', 'credit', 'quota', 'coin', 'coins', 'score', 'integral'];
    const checkinHints = ['checkin', 'checked', 'sign_in', 'signed', 'signin'];
    const collectKeys = value => {
      const keys = new Set();
      const walk = (node, depth) => {
        if (depth > 3 || !node || typeof node !== 'object') return;
        for (const [key, child] of Object.entries(node)) { keys.add(key.toLowerCase()); walk(child, depth + 1); }
      };
      walk(value, 0);
      return keys;
    };
    const matches = (keys, hints) => hints.some(hint => keys.has(hint));
    const out = { possibleUserEndpoints: [], possibleBalanceEndpoints: [], possibleCheckinEndpoints: [], notes: ['仅只读 GET 探测，未执行任何写请求'] };
    const queue = [...paths];
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (queue.length && Date.now() < deadline) {
        const path = queue.shift();
        const result = await getJSON(path);
        if (result.status !== 200 || !result.data || typeof result.data !== 'object') continue;
        const keys = collectKeys(result.data);
        const entry = { path };
        if (matches(keys, balanceHints)) out.possibleBalanceEndpoints.push(entry);
        else if (matches(keys, checkinHints)) out.possibleCheckinEndpoints.push(entry);
        else if (matches(keys, userHints)) out.possibleUserEndpoints.push(entry);
      }
    }));
    if (queue.length) timedOut = true;
    return out;
  };
  return (async () => {
    const entries = storageEntries();
    const candidates = candidatesFromStorage(entries);
    if (NUMERIC.test(String(limits.userId || ''))) candidates.unshift(String(limits.userId));
    const tokens = tokensFromStorage(entries);
    // Sub2API uses a different API namespace and Bearer login protocol. Route
    // known pages before any New API requests can consume the scan deadline.
    const storageKeys = new Set([...(entries.localStorage || []), ...(entries.sessionStorage || [])].map(([key]) => key));
    const knownSub2api = location.origin === 'https://k40.shengqainbang.cn'
      || (storageKeys.has('sub2api_locale') && storageKeys.has('auth_user'))
      || /\bSub2API\b/i.test(String(document.title || ''));
    const status = knownSub2api ? null : await getJSON('/api/status');
    // Forks may remove the title and storage markers. Check the public Sub2API
    // schema before trying authenticated requests against New API routes.
    const publicSettings = status?.status === 404 ? await getJSON('/api/v1/settings/public', {}, 'omit') : null;
    const settings = publicSettings?.status === 200 && publicSettings.data?.code === 0 ? publicSettings.data.data : null;
    const verifiedSub2api = typeof settings?.site_name === 'string' && settings.site_name.trim() !== ''
      && typeof settings.version === 'string' && settings.version.trim() !== ''
      && typeof settings.registration_enabled === 'boolean'
      && typeof settings.server_timezone === 'string' && settings.server_timezone.trim() !== '';
    const secrets = [manualAuthorization, ...tokens].filter(Boolean);
    const sanitize = value => {
      if (typeof value === 'string') return secrets.reduce((text, token) => text.split(token).join('[已隐藏]'), value);
      if (Array.isArray(value)) return value.map(sanitize);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item)]));
      return value;
    };
    if (knownSub2api || verifiedSub2api) {
      const loginTokens = tokensFromStorage({
        localStorage: entries.localStorage.filter(([key]) => key === 'auth_token'),
        sessionStorage: entries.sessionStorage.filter(([key]) => key === 'auth_token')
      });
      secrets.push(...loginTokens);
      authDiagnostics.storedTokens = loginTokens.length;
      const isAmount = value => (typeof value === 'number' || typeof value === 'string' && value.trim() !== '') && Number.isFinite(Number(value));
      const hasUser = result => result.status === 200 && result.data?.code === 0
        && NUMERIC.test(String(result.data?.data?.id ?? '')) && isAmount(result.data.data.balance);
      let self = { status: 401, data: null, error: '未找到 Sub2API 登录令牌，请在目标网页重新登录后扫描，或在扩展中填写 Authorization 验证' };
      let authCredential = '';
      for (const token of manualAuthorization ? [manualAuthorization] : loginTokens) {
        if (Date.now() >= deadline) break;
        authDiagnostics.bearerAttempts++;
        self = await getJSON('/api/v1/auth/me', { authorization: `Bearer ${token}`, 'X-User-UI-Request': '1' });
        if (hasUser(self)) { authCredential = token; break; }
        if (self.responseType === 'html') break;
      }
      const verifiedId = hasUser(self) ? String(self.data.data.id) : '';
      const xingchi = location.origin === 'https://xingchiapi.com';
      const checkinPath = xingchi ? '/api/v1/user/checkin' : '/api/v1/check-in/status';
      const checkinHeaders = { authorization: `Bearer ${authCredential}`, ...(xingchi ? { 'X-User-UI-Request': '1' } : {}) };
      const checkin = verifiedId ? await getJSON(checkinPath, checkinHeaders) : null;
      return {
        origin: location.origin, title: sanitize(verifiedSub2api ? settings.site_name.trim() : String(document.title || '')).slice(0, 80), protocol: 'sub2api',
        browserUserAgent: typeof navigator === 'undefined' ? '' : String(navigator.userAgent || '').slice(0, 1024),
        status: null, self: sanitize(self), checkin: sanitize(checkin), authType: 'bearer', authCredential, authDiagnostics,
        userId: verifiedId || candidates[0] || '', candidates: verifiedId ? [verifiedId] : candidates,
        discovery: null, timedOut, errors: sanitize(probeErrors.slice(0, 8))
      };
    }
    authDiagnostics.storedTokens = tokens.length;
    let self;
    let authType = 'cookie';
    let authCredential = '';
    let authHeaders = {};
    const hasUser = result => result.status === 200 && result.data?.success !== false && result.data?.ok !== false
      && result.data?.data && typeof result.data.data === 'object'
      && ['id', 'quota', 'username'].some(key => result.data.data[key] !== undefined);
    probeAuth: for (const candidate of candidates.length ? [...candidates] : ['']) {
      for (const token of manualAuthorization ? [manualAuthorization] : ['', ...tokens]) {
        if (Date.now() >= deadline) break;
        const headers = { ...(candidate ? { 'new-api-user': candidate } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) };
        if (token) authDiagnostics.bearerAttempts++; else authDiagnostics.cookieAttempts++;
        self = await getJSON('/api/user/self', headers);
        if (hasUser(self)) {
          const verifiedId = NUMERIC.test(String(self.data.data.id ?? '')) ? String(self.data.data.id) : candidate;
          if (verifiedId) candidates.unshift(verifiedId);
          authType = token ? 'bearer' : 'cookie';
          authCredential = token;
          authHeaders = { ...headers, ...(verifiedId ? { 'new-api-user': verifiedId } : {}) };
          break probeAuth;
        }
        if (self.responseType === 'html') break probeAuth;
      }
    }
    self ||= { status: 0, data: null, error: '整站扫描达到时间上限' };
    const loginReward = location.origin === 'https://ps.air-outer.com';
    const checkin = loginReward ? null : await getJSON('/api/user/checkin', authHeaders);
    // 未识别面板时做通用发现：只读 GET，绝不 POST/PUT/PATCH。
    const looksPanel = status.status === 200 && status.data?.data && typeof status.data.data === 'object'
      && ['system_name', 'version', 'start_time', 'quota_per_unit'].some(key => key in status.data.data);
    const looksUser = hasUser(self);
    let discovery = null;
    if (!loginReward && !looksPanel && !looksUser) {
      discovery = await discoverInPage(getJSON);
    }
    // 失败响应可能回显请求值；返回前隐藏所有已尝试令牌。
    return {
      origin: location.origin,
      title: String(document.title || '').slice(0, 80),
      browserUserAgent: typeof navigator === 'undefined' ? '' : String(navigator.userAgent || '').slice(0, 1024),
      status, self: sanitize(self), checkin: sanitize(checkin), authType, authCredential, authDiagnostics,
      userId: candidates[0] || '',
      candidates,
      discovery,
      timedOut,
      errors: sanitize(probeErrors.slice(0, 8))
    };
  })();
}

async function probeTab(tab, hubUrl, userId = '', authorization = '') {
  // These pages have their own check-in flows. No injected credential probe.
  const web = new Map([
    ['https://gogo.aiqingxiang.xyz', ['qingxiang','轻享 AI','/check-in']],
    ['https://ai.chatflowsai.com', ['chatflows','ChatflowsAI','/custom/daily-checkin']]
  ]).get(tab.origin);
  if (web) {
    const [id, name, path] = web;
    const link = new URL(hubUrl);
    if (link.protocol !== 'https:' && !['localhost','127.0.0.1'].includes(link.hostname)) throw Error('请设置 HTTPS 积分台地址');
    return { origin:tab.origin, name, status:'web', panelType:'web', importable:false, loggedIn:false,
      hubLink:link.origin + '/#web-' + id, siteLink:tab.origin + path };
  }
  try {
    const [injection] = await withTimeout(callApi(chrome.scripting.executeScript.bind(chrome.scripting), {
      target: { tabId: tab.tabId ?? tab.id },
      func: probeInPage,
      args: [hubUrl ? new URL(hubUrl).origin : '', { userId, authorization, expectedOrigin: tab.origin }]
    }), 20000, '扫描超时（20 秒）：页面通信未结束，请先刷新目标网页并确认已登录后重试');
    const probe = injection?.result ?? injection;
    if (!probe) return { origin: tab.origin, error: '无法读取页面（可能被浏览器限制）', status: 'error' };
    if (probe.isHub) return null;
    if (probe.originMismatch) throw new Error('目标标签页已切换站点，请重新扫描；未发送登录凭据');
    if (probe.inputError) throw new Error(probe.inputError);
    const site = { ...detectSite(probe), tabId: tab.tabId ?? tab.id, candidates: probe.candidates || [], authType: probe.authType === 'bearer' ? 'bearer' : 'cookie', authCredential: probe.authType === 'bearer' ? probe.authCredential || '' : '', browserUserAgent: String(probe.browserUserAgent || '').slice(0, 1024), authDiagnostics: probe.authDiagnostics || null };
    if (site.status === 'unsupported' && (probe.timedOut || probe.errors?.length)) {
      site.status = 'error';
      site.error = probe.timedOut ? '扫描超时：站点接口未及时响应，请刷新网页后重试' : probe.errors[0];
    }
    return site;
  } catch (error) {
    return { origin: tab.origin, panelType: 'unsupported', status: 'error', error: `页面探测失败：${error.message}`, loggedIn: false, importable: false, userId: '', balance: null, checkinSupported: null, name: tab.origin };
  }
}

async function scan(targets) {
  const results = [];
  let active = 0;
  const queue = [...targets];
  const hubUrl = settings.hubUrl;
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const target = queue.shift();
      active += 1;
      $('#scanStatus').textContent = `正在扫描（并发 ${active}，等待 ${queue.length}，已完成 ${results.length}/${targets.length}；单站最多 20 秒）：${target.origin}`;
      const site = await probeTab(target, hubUrl);
      active -= 1;
      if (site) {
        results.push(site);
        scanResults.set(site.origin, site);
        renderResults();
      }
    }
  }));
  return results;
}

// ---- 结果渲染与导入 ----
const scanResults = new Map();
let settings = { hubUrl: '', importToken: '' };

function badge(site) {
  if (site.status === 'ok') return '<span class="badge ok">✅ 已登录</span>';
  if (site.status === 'missing-user-id') return '<span class="badge warn">⚠️ 核对用户 ID</span>';
  if (site.status === 'unauthenticated') return '<span class="badge bad">⚠️ 接口未授权</span>';
  if (site.status === 'verification-required') return '<span class="badge warn">⚠️ 接口返回网页</span>';
  if (site.status === 'unknown-site') return '<span class="badge warn">⚠️ Unknown Site</span>';
  if (site.status === 'error') return '<span class="badge bad">⚠️ 探测失败</span>';
  return '<span class="badge mute">— 非支持站点</span>';
}

function renderResults() {
  const items = [...scanResults.values()];
  $('#results').innerHTML = items.map((site, index) => {
    if (site.status === 'web') return `<div class="site">
      <div class="head"><span class="name">${escapeHtml(site.name)}</span><span class="badge ok">云端签到</span></div>
      <p class="hint">到积分台对应的站点卡片点击「连接自动签到」。无需通过扩展导入登录凭据。</p>
      <a target="_blank" rel="noopener noreferrer" href="${escapeHtml(site.hubLink)}">打开积分台站点卡片 ↗</a> ·
      <a target="_blank" rel="noopener noreferrer" href="${escapeHtml(site.siteLink)}">打开签到页 ↗</a></div>`;
    const anyRouter = site.origin === 'https://anyrouter.top';
    return `
    <div class="site" data-origin="${site.origin}">
      <div class="head">
        ${site.importable || ['missing-user-id', 'unauthenticated'].includes(site.status) ? `<input type="checkbox" class="pick" data-origin="${site.origin}" ${site.importable ? 'checked' : ''}>` : ''}
        <span class="name">${escapeHtml(site.name)}</span>
        <span class="origin">${escapeHtml(site.origin.replace(/^https?:\/\//, ''))}</span>
        ${badge(site)}
      </div>
      <p class="desc">${escapeHtml(describeSite(site))}</p>
      ${site.loggedIn && site.userId ? `<p class="hint">账号 ID：${escapeHtml(site.userId)} · 同站不同账号分别保存</p>` : ''}
      ${site.authDiagnostics ? `<p class="hint">认证探测：仅 Cookie ${Number(site.authDiagnostics.cookieAttempts) || 0} 次 · 找到登录令牌 ${Number(site.authDiagnostics.storedTokens) || 0} 个 · Bearer ${Number(site.authDiagnostics.bearerAttempts) || 0} 次${site.panelType === 'sub2api' ? '' : '（同时携带浏览器 Cookie）'}</p>` : ''}
      ${['missing-user-id', 'unauthenticated'].includes(site.status) ? `<div class="uid-row">核对用户 ID：<input type="text" class="uid-input" data-origin="${site.origin}" value="${escapeHtml(site.userId || site.candidates?.[0] || '')}" placeholder="填当前账号的数字 ID"></div><p class="hint">${anyRouter ? '请使用 AnyRouter「安全与访问 → 访问令牌」中的令牌，账号接口验证至少需要「个人资料 → 查看」权限。填写后点击验证，无需复制网页请求中的短期令牌。账号认证通过后，签到能力仍需单独验证。' : site.panelType === 'sub2api' ? 'Sub2API 会通过账号接口核对用户 ID。请先重新登录目标网页；也可在下面填写账号请求的 Authorization 再验证。' : '以目标网页 self 请求的 New-Api-User 为准。自动识别失败时，可在下面填写同一请求的 Authorization，再点验证。'}</p><label>${anyRouter ? '访问令牌 Authorization' : '网页登录 Authorization（可选）'}<input class="authorization-input" data-origin="${site.origin}" type="password" autocomplete="off" spellcheck="false" placeholder="${anyRouter ? '访问令牌或 Bearer …；无需发到聊天' : 'Bearer …；只填在此处，无需发到聊天'}"></label><button class="verify-auth" data-origin="${site.origin}" ${authBusy || scanBusy ? 'disabled' : ''}>${anyRouter ? '验证访问令牌' : '验证网页登录'}</button><p class="hint">仅向当前站点验证，验证成功后再由你点击「加入积分台」。不会保存到扩展设置。</p>` : ''}
      ${site.error ? `<p class="desc error">${escapeHtml(site.error)}</p>` : ''}
    </div>`;
  }).join('') || '<p class="hint">还没有扫描结果。</p>';
  document.querySelectorAll('.uid-input').forEach(input => {
    input.oninput = () => {
      const site = scanResults.get(input.dataset.origin);
      if (!site) return;
      site.userId = input.value.replace(/\D/g, '');
      site.importable = /^\d{1,20}$/.test(site.userId);
      refreshImportButton();
    };
  });
  document.querySelectorAll('.pick').forEach(box => {
    box.onchange = () => {
      const site = scanResults.get(box.dataset.origin);
      if (box.checked && site && ['missing-user-id', 'unauthenticated'].includes(site.status)) {
        site.importable = /^\d{1,20}$/.test(site.userId || '');
      }
      refreshImportButton();
    };
  });
  document.querySelectorAll('.verify-auth').forEach(button => {
    button.onclick = () => {
      const site = scanResults.get(button.dataset.origin);
      const input = [...document.querySelectorAll('.authorization-input')].find(item => item.dataset.origin === button.dataset.origin);
      const authorization = input?.value || '';
      if (input) input.value = '';
      return verifySiteAuthorization(site, authorization);
    };
  });
  refreshImportButton();
}

let authBusy = false;

async function verifySiteAuthorization(site, authorization = '') {
  if (!site || authBusy || scanBusy) return;
  const origin = site.origin;
  const authLabel = origin === 'https://anyrouter.top' ? '访问令牌' : '网页登录';
  authBusy = true;
  $('#scanCurrent').disabled = true;
  $('#scanAll').disabled = true;
  $('#importStatus').textContent = `正在验证${authLabel}（只读）…`;
  renderResults();
  try {
    const result = await probeTab(site, settings.hubUrl, site.userId, authorization);
    if (!result || result.origin !== origin) throw new Error('目标标签页已切换，请重新扫描');
    if (result.status === 'error') {
      site.error = result.error;
    } else scanResults.set(origin, result);
    $('#importStatus').textContent = result.loggedIn ? `${authLabel}验证通过，请勾选后点击「加入积分台」。` : `${authLabel}验证未通过，请查看下方原因；凭据未导入。`;
  } catch (error) {
    site.error = error.message;
    $('#importStatus').textContent = `${authLabel}验证未完成；凭据未导入。`;
  } finally {
    authorization = '';
    authBusy = false;
    $('#scanCurrent').disabled = false;
    $('#scanAll').disabled = false;
    const current = [...scanResults.values()];
    $('#scanStatus').textContent = `当前结果：${current.length} 个站点，${current.filter(item => item.loggedIn).length} 个已登录可用。`;
    renderResults();
  }
}

function selectedSites() {
  return [...document.querySelectorAll('.pick:checked')].map(box => scanResults.get(box.dataset.origin)).filter(site => site?.importable);
}

function refreshImportButton() {
  const settingsReady = settings.hubUrl && settings.importToken;
  $('#importBtn').disabled = scanBusy || authBusy || !(selectedSites().length && settingsReady);
  if (scanResults.size && [...scanResults.values()].every(s => s.status === 'web')) {
    $('#importStatus').textContent = '请使用上方站点卡片链接。';
  } else if (!settingsReady) $('#importStatus').textContent = '请先在「积分台连接设置」里填写地址与导入 Token。';
}

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

async function hubFetch(path, options = {}) {
  const controller = new AbortController();
  try {
    return await withTimeout((async () => {
      const response = await fetch(`${settings.hubUrl}${path}`, {
        ...options, redirect: 'error', signal: controller.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.importToken}`, ...(options.headers || {}) }
      });
      const data = await response.json().catch(() => ({}));
      return { status: response.status, data };
    })(), 30000, '积分台请求超时，请查看导入记录后重试');
  } finally { controller.abort(); }
}

async function importSelected() {
  if (authBusy || scanBusy) return;
  const sites = selectedSites();
  $('#importBtn').disabled = true;
  for (const site of sites) {
    const origin = site.origin;
    try {
      // 导入时再次核对身份，避免扫描后切换账号，把新 Cookie 写进旧账号。
      const wasVerified = site.loggedIn;
      const previousUserId = String(site.userId || '').replace(/^0+(?=\d)/, '');
      const verified = await probeTab(site, settings.hubUrl, site.userId, site.authType === 'bearer' ? site.authCredential || '' : '');
      if (verified?.origin !== origin) throw new Error('目标标签页已切换站点，请重新扫描');
      if (!verified?.loggedIn || !verified.importable) throw new Error(verified?.error || '当前账号登录验证失败，请刷新目标网页再扫描');
      if (wasVerified && previousUserId !== String(verified.userId || '').replace(/^0+(?=\d)/, '')) {
        throw new Error(`当前登录账号已变为 ID ${verified.userId}，请重新扫描后再导入`);
      }
      Object.assign(site, verified);
      const check = await hubFetch(`/api/import/check?baseUrl=${encodeURIComponent(origin)}&userId=${encodeURIComponent(site.userId)}`);
      if (check.status === 401) throw new Error('导入 Token 无效或已吊销，请到积分台后台重新生成');
      if (check.status !== 200) throw new Error(check.data.error || `检查失败 HTTP ${check.status}`);
      if (check.data.exists && String(check.data.userId || '').replace(/^0+(?=\d)/, '') !== String(site.userId).replace(/^0+(?=\d)/, '')) {
        throw new Error('积分台尚未确认同站账号身份，请更新积分台服务后重试');
      }
      if (check.data.exists && !confirm(`${origin} 的账号 ID ${site.userId} 已在积分台（${check.data.name}）。\n是否更新该账号的登录态？`)) {
        $('#importStatus').textContent = `已跳过 ${origin} 的账号 ID ${site.userId}`;
        continue;
      }
      const authType = site.authType === 'bearer' ? 'bearer' : 'cookie';
      // Bearer 探测也使用 credentials:include；保留同一请求携带的会话/防护 Cookie。
      // Sub2API 的登录协议只使用 Bearer，不收集额外浏览器 Cookie。
      const cookies = site.panelType === 'sub2api' ? [] : await withTimeout(callApi(chrome.cookies.getAll.bind(chrome.cookies), { url: `${origin}/api/user/self` }), 5000, '读取登录 Cookie 超时，请重新扫描');
      const cookieHeader = (cookies || []).slice().sort((a, b) => (b.path || '/').length - (a.path || '/').length).map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
      const credential = authType === 'cookie' ? cookieHeader : site.authCredential || '';
      if (!credential) throw new Error('未读取到可用的登录凭据，请刷新目标网页并重新扫描');
      const response = await hubFetch('/api/import/account', {
        method: 'POST',
        body: JSON.stringify({ name: site.name, baseUrl: origin, panelType: site.panelType, adapterId: site.adapterId || '', userId: site.userId, authType, credential, browserCookie: authType === 'bearer' ? cookieHeader : '', browserUserAgent: site.browserUserAgent || '', detectedBalance: site.balance, checkinSupported: site.checkinSupported })
      });
      if (response.status !== 200) throw new Error(response.data.error || `导入失败 HTTP ${response.status}`);
      const label = response.data.result === 'created' ? '已加入' : '已更新登录态';
      const balance = response.data.verification?.balance ? `，余额 ${response.data.verification.balance}` : '';
      const checkinSupported = response.data.verification?.checkinSupported ?? site.checkinSupported;
      const nextStep = site.checkinMode === 'login' ? '；请在积分台编辑该账号，配置用户名和密码以启用每日登录奖励。'
        : site.panelType === 'sub2api' ? `${checkinSupported === false ? '；仅同步余额，签到接口不可用' : ''}；登录令牌过期后，请重新登录网站并再次导入。`
        : '';
      $('#importStatus').textContent = `${site.name}（账号 ID ${site.userId}）${label}${balance}${nextStep}`;
      site.imported = true;
      scanResults.delete(origin);
    } catch (error) {
      $('#importStatus').textContent = `${site.name} 导入失败：${error.message}`;
    }
  }
  renderResults();
}

let scanBusy = false;

async function runScan(kind) {
  if (scanBusy || authBusy) return;
  $('#importStatus').textContent = '';
  scanResults.clear();
  if (!settings.hubUrl) { renderResults(); $('#scanStatus').textContent = '请先填写积分台地址。'; return; }
  scanBusy = true;
  $('#scanCurrent').disabled = true;
  $('#scanAll').disabled = true;
  renderResults();
  try {
  $('#scanStatus').textContent = '正在读取标签页…';
  let tabs;
  if (kind === 'current') {
    const [active] = await withTimeout(callApi(chrome.tabs.query.bind(chrome.tabs), { active: true, currentWindow: true }), 5000, '读取当前标签页超时，请重新打开扩展后重试');
    tabs = active ? [active] : [];
  } else {
    tabs = await withTimeout(callApi(chrome.tabs.query.bind(chrome.tabs), {}), 5000, '读取标签页列表超时，请重新打开扩展后重试');
  }
  const { targets } = dedupeOrigins(tabs, settings.hubUrl);
  if (!targets.length) { $('#scanStatus').textContent = '没有可扫描的 http/https 标签页。'; renderResults(); return; }
  $('#scanStatus').textContent = `共 ${targets.length} 个站点待扫描…`;
  const sites = await scan(targets);
  for (const site of sites) scanResults.set(site.origin, site);
  const okCount = sites.filter(site => site.status === 'ok').length;
  const errorCount = sites.filter(site => site.status === 'error').length;
  const webCount = sites.filter(site => site.status === 'web').length;
  $('#scanStatus').textContent = `扫描完成：${sites.length} 个站点，${okCount} 个已登录可用${webCount ? `，${webCount} 个云端签到` : ''}${errorCount ? `，${errorCount} 个探测失败（见下方原因）` : ''}。`;
  } catch (error) {
    $('#scanStatus').textContent = `扫描失败：${error.message}`;
  } finally {
    scanBusy = false;
    $('#scanCurrent').disabled = false;
    $('#scanAll').disabled = false;
    renderResults();
  }
}

$('#saveSettings').onclick = async () => {
  settings = await saveSettings();
  $('#settingsHint').textContent = settings.hubUrl ? `已保存：${settings.hubUrl}` : '请填写地址';
  refreshImportButton();
};
$('#scanCurrent').onclick = () => runScan('current');
$('#scanAll').onclick = () => runScan('all');
$('#importBtn').onclick = importSelected;

(async () => {
  $('#extensionVersion').textContent = `v${chrome.runtime.getManifest?.().version || '1.0.5'}`;
  settings = await loadSettings();
  if (settings.hubUrl) $('#settingsHint').textContent = `已保存：${settings.hubUrl}`;
  renderResults();
})();
