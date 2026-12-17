import crypto from 'node:crypto';
import { encrypt, mutateStore, readStore } from './store.js';
import { call, DEFAULT_BROWSER_USER_AGENT, formatQuota, isHtmlResponse, newApiAuthHeaders, readRemainingQuota, safeUrl } from './runner.js';
import { getRegistry } from '../adapters/registry.js';
import { createAdapterContext } from '../adapters/context.js';
import { isLoginRewardSite, newApiCheckinPath } from './newApiProtocol.js';
import { normalizeBrowserCookie, normalizeBrowserUserAgent } from './browserSession.js';

const AUTO_CHECKIN_TAG = '自动签到';

const TOKEN_PREFIX = 'sphimp_';
const MAX_IMPORT_RECORDS = 30;

function normalizeUserId(value) {
  const id = String(value ?? '').trim();
  return /^\d{1,20}$/.test(id) ? id.replace(/^0+(?=\d)/, '') : '';
}

function siteOrigin(value) {
  try {
    const url = new URL(String(value || '').trim());
    return ['http:', 'https:'].includes(url.protocol) && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password ? url.origin : '';
  } catch { return ''; }
}

function matchingSiteAccounts(accounts, baseUrl) {
  const origin = siteOrigin(baseUrl);
  return origin ? accounts.filter(account => siteOrigin(account.baseUrl) === origin) : [];
}

function matchingIdentity(accounts, userId) {
  const id = normalizeUserId(userId);
  return id ? accounts.filter(account => account.panelType !== 'generic' && normalizeUserId(account.userId) === id) : [];
}

const importRateBuckets = new Map();
let importChain = Promise.resolve();

function hashToken(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function timingSafeEqualHex(a, b) {
  const bufferA = Buffer.from(String(a || ''), 'hex');
  const bufferB = Buffer.from(String(b || ''), 'hex');
  return bufferA.length === bufferB.length && bufferA.length > 0 && crypto.timingSafeEqual(bufferA, bufferB);
}

export function validImportToken(token, hash) {
  if (!token || !hash) return false;
  const value = String(token);
  return value.startsWith(TOKEN_PREFIX) && timingSafeEqualHex(hashToken(value), hash);
}

export function rotateImportToken() {
  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  return mutateStore(db => {
    db.importToken = { hash: hashToken(token), createdAt: new Date().toISOString(), lastUsedAt: null };
    if (!Array.isArray(db.importRecords)) db.importRecords = [];
    return token;
  });
}

export function revokeImportToken() {
  mutateStore(db => { delete db.importToken; });
}

function rateLimited(ip) {
  const now = Date.now();
  const windowStart = now - 10 * 60000;
  const hits = (importRateBuckets.get(ip) || []).filter(time => time > windowStart);
  hits.push(now);
  importRateBuckets.set(ip, hits);
  if (importRateBuckets.size > 500) {
    for (const [key, times] of importRateBuckets) if (!times.some(time => time > windowStart)) importRateBuckets.delete(key);
  }
  return hits.length > 30;
}

// 只做无副作用探测：绝不用 POST 触发签到。GET 404 在部分框架下无法区分
// “路由不存在”和“方法不允许”，所以返回 true（确认支持）/ null（未确认）。
async function probeCheckinEndpoint(account) {
  if (isLoginRewardSite(account.baseUrl)) return false;
  try {
    const url = await safeUrl(account.baseUrl, newApiCheckinPath(account.baseUrl));
    const response = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json, text/plain, */*', 'user-agent': DEFAULT_BROWSER_USER_AGENT, ...newApiAuthHeaders(account, url), referer: `${account.baseUrl}/` },
      redirect: 'manual', signal: AbortSignal.timeout(15000)
    });
    const text = await response.text().catch(() => '');
    if (isHtmlResponse(text, response.headers.get('content-type') || '')) return null;
    let data;
    try { data = JSON.parse(text); } catch { return null; }
    if (data && typeof data === 'object' && (response.ok || [401, 403, 405].includes(response.status))) return true;
    return null;
  } catch {
    return null;
  }
}

export async function verifyImportedAccount(account) {
  let statusData = {};
  try { statusData = await call(account, '/api/status', 'GET', 'public'); } catch {}
  const self = await call(account, '/api/user/self', 'GET', 'newapi');
  if (self?.success === false) throw new Error(self?.message || '站点返回登录失败');
  const verifiedUserId = normalizeUserId(self?.data?.id);
  if (!verifiedUserId || verifiedUserId !== normalizeUserId(account.userId)) throw new Error('登录账号与用户 ID 不一致，请重新扫描当前登录账号');
  const rawBalance = readRemainingQuota(self);
  if (rawBalance === undefined) throw new Error(self?.message || '登录验证失败：余额响应中没有 data.quota');
  const statusHint = JSON.stringify(statusData).match(/"(checkin[_-]?enabled|checkinEnabled|sign[_-]?in[_-]?enabled)"\s*:\s*(true|1)/i);
  const checkinSupported = isLoginRewardSite(account.baseUrl) ? false : statusHint ? true : await probeCheckinEndpoint(account);
  return {
    balance: formatQuota(rawBalance, statusData, account.currency || 'auto'),
    rawBalance,
    quotaPerUnitValue: statusData,
    checkinSupported
  };
}

function sanitizedTags(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(/[,，]/);
  return [...new Set(list.map(tag => String(tag).trim()).filter(Boolean))].slice(0, 10).map(tag => tag.slice(0, 30));
}

export function buildImportPayload(body = {}) {
  const baseUrl = String(body.baseUrl || '').trim().replace(/\/+$/, '');
  const requestedAdapter = body.panelType === 'sub2api' ? 'sub2api' : String(body.adapterId || '').trim();
  const knownAdapter = requestedAdapter && getRegistry().get(requestedAdapter) ? requestedAdapter : '';
  const sub2api = knownAdapter === 'sub2api';
  const authType = body.authType === 'bearer' ? 'bearer' : 'cookie';
  const credential = String(body.credential || '').trim();
  return {
    baseUrl,
    panelType: sub2api ? 'sub2api' : body.panelType === 'generic' ? 'generic' : 'newapi',
    adapterId: knownAdapter,
    userId: normalizeUserId(body.userId),
    authType,
    browserCookie: !sub2api && authType === 'bearer' ? normalizeBrowserCookie(body.browserCookie) : '',
    browserUserAgent: normalizeBrowserUserAgent(body.browserUserAgent),
    credential: (authType === 'bearer'
      ? credential.replace(/^Authorization:\s*/i, '').replace(/^Bearer\s+/i, '')
      : credential.replace(/^Cookie:\s*/i, '')).trim().slice(0, 8192),
    name: String(body.name || '').trim().slice(0, 60),
    tags: sanitizedTags(body.tags)
  };
}

function recordImport(name, baseUrl, result, message = '') {
  mutateStore(db => {
    if (!Array.isArray(db.importRecords)) db.importRecords = [];
    let origin = baseUrl;
    try { origin = new URL(baseUrl).origin; } catch {}
    db.importRecords.unshift({ at: new Date().toISOString(), name, origin, result, message: String(message).slice(0, 200), source: 'browser-import' });
    db.importRecords = db.importRecords.slice(0, MAX_IMPORT_RECORDS);
  });
}

export function installImportRoutes(app, adminAuth) {
  app.use('/api/import', (req, res, next) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'authorization, content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  app.get('/api/import/token', adminAuth, (_req, res) => {
    const token = readStore().importToken;
    res.json({ active: Boolean(token), createdAt: token?.createdAt || null, lastUsedAt: token?.lastUsedAt || null });
  });
  app.post('/api/import/token', adminAuth, (_req, res) => res.json({ ok: true, token: rotateImportToken() }));
  app.delete('/api/import/token', adminAuth, (_req, res) => { revokeImportToken(); res.json({ ok: true }); });
  app.get('/api/import/records', adminAuth, (_req, res) => res.json({ records: readStore().importRecords || [] }));

  function importAuth(req, res, next) {
    if (rateLimited(req.ip || 'unknown')) return res.status(429).json({ error: '请求过于频繁，请稍后再试' });
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!validImportToken(token, readStore().importToken?.hash)) return res.status(401).json({ error: '导入 Token 无效或已吊销' });
    next();
  }

  app.get('/api/import/check', importAuth, (req, res) => {
    const accounts = matchingSiteAccounts(readStore().accounts, req.query.baseUrl);
    const matches = matchingIdentity(accounts, req.query.userId);
    const account = matches.length === 1 ? matches[0] : null;
    res.json({
      exists: Boolean(account), name: account?.name || null,
      accountId: account?.id || null, userId: account ? normalizeUserId(account.userId) : null,
      siteExists: accounts.length > 0, siteAccountCount: accounts.length,
      conflict: matches.length > 1 || accounts.some(item => item.panelType === 'generic')
    });
  });

  app.post('/api/import/account', importAuth, async (req, res) => {
    if (req.body.authType !== undefined && !['cookie', 'bearer'].includes(req.body.authType)) {
      return res.status(400).json({ error: '浏览器导入仅支持 Cookie 或 Bearer 认证' });
    }
    let payload;
    try { payload = buildImportPayload(req.body); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    if (!payload.baseUrl) return res.status(400).json({ error: '缺少站点地址' });
    try {
      const parsed = new URL(payload.baseUrl);
      if (!siteOrigin(payload.baseUrl)) return res.status(400).json({ error: '站点地址必须是根地址，例如 https://api.example.com' });
      payload.baseUrl = parsed.origin;
      await safeUrl(payload.baseUrl, '/');
    } catch (error) {
      return res.status(400).json({ error: `站点地址无效：${error.message}` });
    }
    if (!payload.credential) return res.status(400).json({ error: '缺少登录凭据' });
    if (['newapi', 'sub2api'].includes(payload.panelType) && !payload.userId) return res.status(400).json({ error: '缺少用户 ID：请在扩展中补填数字用户 ID' });

    const probe = {
      baseUrl: payload.baseUrl, panelType: payload.panelType, adapterId: payload.adapterId, userId: payload.userId,
      authType: payload.authType, authTypeVerified: true, headerName: '', refreshMode: 'http', currency: 'auto',
      credential: encrypt(payload.credential),
      browserCookie: encrypt(payload.browserCookie), browserUserAgent: payload.browserUserAgent
    };
    let verification;
    try {
      if (payload.adapterId && !['new-api', 'one-api'].includes(payload.adapterId)) {
        // 声明式/自定义 adapter：用适配器自身的余额实现做导入验证。
        const adapter = getRegistry().get(payload.adapterId);
        if (adapter.auth !== 'configurable' && adapter.auth !== payload.authType) {
          throw new Error('所选适配器不支持该登录认证方式');
        }
        const result = await adapter.run(createAdapterContext(probe, { dryRun: true }), probe, 'poll');
        const capability = payload.adapterId === 'sub2api'
          ? await adapter.getCheckinStatus(createAdapterContext(probe, { dryRun: true })).catch(() => ({ supported: null }))
          : { supported: await probeCheckinEndpoint(probe) };
        verification = { balance: result.balance, rawBalance: result.rawBalance, quotaPerUnit: result.quotaPerUnit, checkinSupported: capability.supported };
      } else {
        verification = await verifyImportedAccount(probe);
      }
    } catch (error) {
      recordImport(payload.name || payload.baseUrl, payload.baseUrl, 'failed', error.message);
      return res.status(400).json({ error: `登录验证失败，未保存：${error.message}` });
    }

    const outcome = await new Promise(resolve => {
      importChain = importChain.catch(() => {}).then(() => {
        try {
          resolve(mutateStore(db => {
            const now = new Date().toISOString();
            const siteAccounts = matchingSiteAccounts(db.accounts, payload.baseUrl);
            if (siteAccounts.some(account => account.panelType === 'generic')) return { result: 'conflict', message: '该地址已存在自定义 JSON API 站点，未覆盖' };
            const matches = matchingIdentity(siteAccounts, payload.userId);
            if (matches.length > 1) return { result: 'conflict', message: '该站点的同一用户 ID 已有多条记录，请先在积分台整理重复账号' };
            const old = matches[0] || (payload.panelType === 'sub2api' && siteAccounts.find(a =>
              a.source === 'web-migration' && !a.userId && !a.credential && a.baseUrl === payload.baseUrl));
            const shared = {
              name: payload.name || old?.name || payload.baseUrl.replace(/^https?:\/\//, ''),
              userId: payload.userId || old?.userId || '',
              panelType: payload.panelType,
              credential: probe.credential,
              browserCookie: probe.browserCookie,
              browserUserAgent: payload.browserUserAgent,
              authType: payload.authType,
              authTypeVerified: true,
              headerName: '',
              adapterId: payload.adapterId || (payload.panelType === 'generic' ? 'generic-json' : 'new-api'),
              tags: [...new Set([...(old?.tags || []), ...payload.tags])].slice(0, 10),
              source: 'browser-import',
              checkinSupported: verification.checkinSupported,
              balance: verification.balance,
              balanceRaw: verification.rawBalance,
              ...(verification.quotaPerUnit ? { quotaPerUnit: verification.quotaPerUnit } : {}),
              lastStatus: 'ok', lastError: '', lastErrorKind: '', lastCheckedAt: now
            };
            let account;
            if (old) {
              account = { ...old, ...shared, updatedAt: now };
              delete account.linxiSession;
              db.accounts[db.accounts.indexOf(old)] = account;
            } else {
              account = {
                id: crypto.randomUUID(), baseUrl: payload.baseUrl,
                inviteUrl: '', modelBaseUrl: '', panelType: payload.panelType, currency: 'auto',
                modelName: '', balancePath: '', balanceField: 'balance', balanceDivisor: '1',
                checkinPath: '', checkinMethod: 'POST', authType: 'cookie', headerName: '',
                refreshPath: '', refreshMode: 'http', enabled: true,
                credential: shared.credential, refreshCookie: '', pricingCookie: '', apiKey: '',
                ...shared, updatedAt: now, createdAt: now
              };
              db.accounts.push(account);
            }
            // 适配器明确确认支持签到时，自动加入「自动签到」队列（可全局关闭）。
            let autoTagged = false;
            const importSettings = db.settings || (db.settings = {});
            if (importSettings.autoCheckinOnImport !== false && verification.checkinSupported === true) {
              if (!db.tags.includes(AUTO_CHECKIN_TAG)) db.tags.push(AUTO_CHECKIN_TAG);
              if (!Array.isArray(db.pollTags)) db.pollTags = [];
              if (!db.pollTags.includes(AUTO_CHECKIN_TAG)) db.pollTags.push(AUTO_CHECKIN_TAG);
              account.tags = [...new Set([...(account.tags || []), AUTO_CHECKIN_TAG])].slice(0, 10);
              autoTagged = true;
            }
            db.runs.unshift({ id: crypto.randomUUID(), accountId: account.id, action: 'poll', status: 'ok', message: old ? '浏览器导入：更新登录态并验证成功' : '浏览器导入：验证成功', startedAt: now });
            db.runs = db.runs.slice(0, 5000);
            return { result: old ? 'updated' : 'created', account, autoTagged };
          }));
        } catch (error) {
          resolve({ error: error.message });
        }
      });
    });
    if (outcome.error) return res.status(400).json({ error: outcome.error });
    if (outcome.result === 'conflict') {
      recordImport(payload.name || payload.baseUrl, payload.baseUrl, 'conflict', outcome.message);
      return res.status(409).json({ error: outcome.message, result: 'conflict' });
    }

    recordImport(outcome.account.name, payload.baseUrl, outcome.result, verification.balance);
    mutateStore(db => { if (db.importToken) db.importToken.lastUsedAt = new Date().toISOString(); });
    res.json({
      ok: true,
      result: outcome.result,
      existed: outcome.result !== 'created',
      autoTagged: Boolean(outcome.autoTagged),
      verification: { balance: verification.balance, checkinSupported: verification.checkinSupported, checkinMode: isLoginRewardSite(payload.baseUrl) ? 'login' : 'endpoint' },
      account: { id: outcome.account.id, name: outcome.account.name, userId: outcome.account.userId, adapterId: outcome.account.adapterId }
    });
  });

  app.get('/api/import/settings', adminAuth, (_req, res) => {
    res.json({ autoCheckinOnImport: readStore().settings?.autoCheckinOnImport !== false });
  });
  app.post('/api/import/settings', adminAuth, (req, res) => {
    mutateStore(db => {
      db.settings = db.settings || {};
      db.settings.autoCheckinOnImport = req.body.enabled !== false;
    });
    res.json({ ok: true, autoCheckinOnImport: readStore().settings?.autoCheckinOnImport !== false });
  });
}
