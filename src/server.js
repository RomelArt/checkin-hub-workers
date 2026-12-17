import express from 'express';
import { dailySite, dailyPeriod, migrateWebCheckins, needsConnection } from './dailySites.js';
import crypto from 'node:crypto';
import { currentRuntime } from '../cf/context.js';
import { encrypt, readStore, writeStore } from './store.js';
import { estimateAccountCalls, newApiAuthType, refreshModelCatalog, refreshModelPrice, runAccount, runAll, safeUrl, serializeAccountRun, testModelConnection } from './runner.js';
import { APP_VERSION } from './version.js';
import { isLoginRewardSite, loginRewardReady } from './newApiProtocol.js';
import { normalizeBrowserCookie, normalizeBrowserUserAgent, sameOrigin } from './browserSession.js';
import { installGateway } from './gateway.js';
import { createSession, validSession } from './session.js';
import { installImportRoutes } from './browserImport.js';
import { matchAdapters } from '../adapters/registry.js';
import { createAdapterContext } from '../adapters/context.js';
import { discoverSite } from '../adapters/discovery.js';
import { NOTIFIER_ACTIVE } from '../notifiers/webhook.js';
import { gatewayStatistics } from './stats.js';
import { browserAvailable, openBrowserLogin } from './browser.js';
import { clearPriceAlerts, markPriceAlertsRead, priceAlertsView, scanPriceAlerts } from './price-alerts.js';
import { authorizeLinxiSession, clearLinxiSession, isLinxiAccount } from './linxiSession.js';

function accountView({ credential, browserCookie, loginPassword, refreshCookie, pricingCookie, apiKey, models, linxiSession, ...account }) {
  const loginReward = account.panelType !== 'generic' && isLoginRewardSite(account.baseUrl);
  const linxiSessionAvailable = isLinxiAccount(account);
  const site = account.panelType === 'sub2api' && dailySite(account.baseUrl);
  const daily = site ? {
    siteId: site.id, page: site.origin + site.page, hour: site.hour, period: dailyPeriod(site),
    pending: needsConnection({ ...account, credential })
  } : null;
  return { ...account, daily, checkinMode: loginReward ? 'login' : 'endpoint', loginRewardConfigured: loginRewardReady({ ...account, loginPassword }), hasLoginPassword: Boolean(loginPassword), authType: account.panelType === 'generic' ? account.authType : newApiAuthType({ ...account, credential }), hasCredential: Boolean(credential), hasBrowserCookie: Boolean(browserCookie), hasRefreshCookie: Boolean(refreshCookie), hasPricingCookie: Boolean(pricingCookie), hasApiKey: Boolean(apiKey), modelCount: models?.length || 0, linxiSessionAvailable, linxiSessionConfigured: linxiSessionAvailable && Boolean(linxiSession?.refreshCredential) };
}

export function createApp({ password = process.env.ADMIN_PASSWORD || 'admin', sessionSecret = process.env.APP_SECRET || 'development-only-secret', staticFiles = false } = {}) {
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));
if (staticFiles) app.use(express.static('public'));
installGateway(app);

function cookies(req) { return Object.fromEntries((req.headers.cookie || '').split(';').filter(Boolean).map(x => x.trim().split('='))); }
function auth(req, res, next) { if (!validSession(cookies(req).session, sessionSecret)) return res.status(401).json({ error: '请先登录' }); next(); }
installImportRoutes(app, auth);

app.get('/api/notifiers', auth, (_req, res) => res.json({ active: NOTIFIER_ACTIVE ? ['webhook'] : [] }));
// 通用站点发现：只读 GET 探测 + adapter 评分，dry-run 上下文双保险拦截写请求。
app.post('/api/discover', auth, async (req, res) => {
  try {
    const baseUrl = String(req.body.baseUrl || '').trim().replace(/\/+$/, '');
    if (!baseUrl) return res.status(400).json({ error: '缺少站点地址' });
    await safeUrl(baseUrl, '/');
    const probe = {
      baseUrl,
      credential: encrypt(String(req.body.credential || '')),
      authType: ['bearer', 'cookie', 'header', 'none'].includes(req.body.authType) ? req.body.authType : 'cookie',
      headerName: String(req.body.headerName || '').slice(0, 50),
      userId: String(req.body.userId || '').replace(/\D/g, '').slice(0, 20)
    };
    const context = createAdapterContext(probe, { dryRun: true });
    const [match, discovery] = await Promise.all([matchAdapters(context), discoverSite(context)]);
    res.json({ match: { adapterId: match.adapterId, confidence: match.confidence, reasons: match.reasons || [] }, discovery });
  } catch (error) { res.status(400).json({ error: error.message }); }
});
app.get('/health', (_req, res) => res.json({ ok: true, version: APP_VERSION }));
app.get('/browser', auth, (_req, res) => currentRuntime() ? res.status(501).json({ error: 'Cloudflare 免费版不运行服务器浏览器，请使用原项目的本地浏览器扩展导入登录凭据。' }) : res.redirect('/browser/vnc.html?path=browser/websockify&autoconnect=true&resize=scale'));
app.use('/browser', auth, express.static(process.env.BROWSER_WEB_ROOT || '/usr/share/novnc'));
app.get('/api/public/invites', (_req, res) => {
  const db = readStore();
  const invites = db.accounts.flatMap(account => {
    try {
      const url = new URL(String(account.inviteUrl || ''));
      if (url.protocol !== 'https:') return [];
      return [{ name: String(account.name || '').trim(), tags: (account.tags || []).map(tag => String(tag)).filter(Boolean), url: url.href }];
    } catch { return []; }
  }).filter(item => item.name);
  res.json({ invites });
});
app.post('/api/login', (req, res) => {
  const a = Buffer.from(String(req.body.password || '')); const b = Buffer.from(password);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: '密码错误' });
  const token = createSession(sessionSecret);
  res.setHeader('set-cookie', `session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
  res.json({ ok: true });
});
app.post('/api/logout', auth, (_req, res) => { res.setHeader('set-cookie', 'session=; Path=/; Max-Age=0'); res.json({ ok: true }); });
app.get('/api/dashboard', auth, (_req, res) => {
  const db = readStore();
  if (migrateWebCheckins(db)) writeStore(db);
  const tags = [...new Set([...(db.tags || []), ...db.accounts.flatMap(account => account.tags || [])])];
  res.json({ accounts: db.accounts.map(accountView), tags, pollTags: db.pollTags || [], runs: db.runs.slice(0, 30), priceAlertUnreadCount: priceAlertsView(db).unreadCount });
});
app.get('/api/stats', auth, (_req, res) => {
  const db = readStore();
  const days = Number(_req.query.days) === 30 ? 30 : 7;
  const accountId = String(_req.query.accountId || '').slice(0, 100); const modelName = String(_req.query.modelName || '').slice(0, 200);
  res.json(gatewayStatistics(db.runs, db.accounts, new Date(), process.env.TZ || 'Asia/Shanghai', days, { accountId, modelName }));
});
app.get('/api/logs', auth, (req, res) => {
  const db = readStore();
  const action = String(req.query.action || ''); const status = String(req.query.status || ''); const accountId = String(req.query.accountId || '');
  const allowedActions = new Set(['', 'gateway', 'poll', 'checkin']); const allowedStatuses = new Set(['', 'ok', 'error', 'already']);
  if (!allowedActions.has(action) || !allowedStatuses.has(status)) return res.status(400).json({ error: '筛选条件无效' });
  const accountNames = new Map(db.accounts.map(account => [account.id, account.name]));
  const runs = db.runs.filter(run => (!action || run.action === action) && (!status || run.status === status) && (!accountId || run.accountId === accountId)).slice(0, 500);
  res.json({ runs: runs.map(run => ({ ...run, accountName: accountNames.get(run.accountId) || '已删除站点' })), accounts: db.accounts.map(account => ({ id: account.id, name: account.name })) });
});
app.get('/api/price-alerts', auth, (_req, res) => res.json(priceAlertsView()));
app.post('/api/price-alerts/scan', auth, async (_req, res) => {
  try { res.json(await scanPriceAlerts()); } catch (error) { res.status(400).json({ error: error.message }); }
});
app.post('/api/price-alerts/read', auth, (_req, res) => res.json(markPriceAlertsRead()));
app.delete('/api/price-alerts', auth, (_req, res) => res.json(clearPriceAlerts()));
app.post('/api/accounts', auth, (req, res) => {
  const b = req.body;
  if (!b.name || !b.baseUrl) return res.status(400).json({ error: '名称和站点地址必填' });
  const db = readStore(); const old = b.id && db.accounts.find(x => x.id === b.id);
  const panelType = b.panelType || old?.panelType || 'auto';
  const oldAuthType = old && (old.panelType === 'generic' ? old.authType || 'bearer' : newApiAuthType(old));
  const authType = b.authType || oldAuthType || (['generic', 'sub2api'].includes(panelType) ? 'bearer' : 'cookie');
  const allowedAuthTypes = panelType === 'generic' ? ['bearer', 'cookie', 'header', 'none'] : ['bearer', 'cookie'];
  if (!allowedAuthTypes.includes(authType)) return res.status(400).json({ error: '所选面板不支持此认证方式' });
  if (panelType === 'sub2api' && (authType !== 'bearer' || !/^\d{1,20}$/.test(String(b.userId || '')))) return res.status(400).json({ error: 'Sub2API 需要 Bearer 登录令牌和数字用户 ID，请用新版扩展扫描导入' });
  let credential = String(b.credential || '').trim();
  if (authType === 'bearer') credential = credential.replace(/^Authorization:\s*/i, '').replace(/^Bearer\s+/i, '').trim();
  if (authType === 'cookie') credential = credential.replace(/^Cookie:\s*/i, '').trim();
  if (old?.credential && authType !== oldAuthType && !credential) return res.status(400).json({ error: '切换认证方式时，请填写对应的新登录凭据；原凭据已保留' });
  const keepBrowserSession = old && panelType !== 'generic' && sameOrigin(old.baseUrl, b.baseUrl) && authType === oldAuthType && !credential && String(b.userId ?? '') === String(old.userId ?? '');
  let browserCookie = keepBrowserSession ? old.browserCookie || '' : '';
  let browserUserAgent = keepBrowserSession ? old.browserUserAgent || '' : '';
  try {
    if (b.browserCookie !== undefined) browserCookie = encrypt(normalizeBrowserCookie(b.browserCookie));
    if (b.browserUserAgent !== undefined) browserUserAgent = normalizeBrowserUserAgent(b.browserUserAgent);
  } catch (error) { return res.status(400).json({ error: error.message }); }
  if (authType !== 'bearer' || ['generic', 'sub2api'].includes(panelType)) browserCookie = '';
  if (panelType === 'generic') browserUserAgent = '';
  const loginRewardSite = panelType !== 'generic' && isLoginRewardSite(b.baseUrl);
  const sameLoginIdentity = old && loginRewardSite && sameOrigin(old.baseUrl, b.baseUrl) && String(old.userId || '').trim() === String(b.userId || '').trim();
  const loginUsername = loginRewardSite ? String(b.loginUsername ?? (sameLoginIdentity ? old.loginUsername || '' : '')).trim() : '';
  const suppliedLoginPassword = b.loginPassword ?? '';
  if (typeof suppliedLoginPassword !== 'string' || suppliedLoginPassword.length > 4096 || loginUsername.length > 200 || /[\x00-\x1f\x7f]/.test(loginUsername)) return res.status(400).json({ error: '登录账号或密码格式无效或长度超限' });
  if (b.loginRewardEnabled !== undefined && typeof b.loginRewardEnabled !== 'boolean') return res.status(400).json({ error: '每日登录奖励开关必须是布尔值' });
  if (!loginRewardSite && (suppliedLoginPassword || b.loginRewardEnabled === true)) return res.status(400).json({ error: '用户名密码登录领奖仅支持 https://ps.air-outer.com' });
  const loginPassword = !loginRewardSite || b.clearLoginPassword === true ? '' : suppliedLoginPassword ? encrypt(suppliedLoginPassword) : sameLoginIdentity && loginUsername === old.loginUsername ? old.loginPassword || '' : '';
  const loginRewardEnabled = loginRewardSite && b.clearLoginPassword !== true && (b.loginRewardEnabled ?? Boolean(sameLoginIdentity && old.loginRewardEnabled));
  if (loginRewardEnabled && (!loginUsername || !loginPassword || !/^\d{1,20}$/.test(String(b.userId || '')))) return res.status(400).json({ error: '启用每日登录领奖需要当前账号的用户名、密码和数字用户 ID；修改身份后请重新填写密码' });
  const tags = b.tags === undefined ? old?.tags || [] : Array.isArray(b.tags) ? b.tags : String(b.tags || '').split(/[,，]/);
  const account = {
    ...old, id: old?.id || crypto.randomUUID(), name: b.name.trim(), baseUrl: b.baseUrl.trim().replace(/\/$/, ''), inviteUrl: b.inviteUrl?.trim() || '', modelBaseUrl: b.modelBaseUrl?.trim().replace(/\/$/, '') || '', panelType, currency: b.currency || 'auto', userId: b.userId?.trim() || '', modelName: b.modelName !== undefined ? b.modelName.trim() : old?.modelName || '', tags: [...new Set(tags.map(x => String(x).trim()).filter(Boolean))].slice(0, 10), balancePath: b.balancePath?.trim() || '', balanceField: b.balanceField || 'balance', balanceDivisor: b.balanceDivisor || '1', checkinPath: b.checkinPath?.trim() || '', checkinMethod: b.checkinMethod || 'POST', authType, authTypeVerified: true, headerName: b.headerName || '', refreshPath: b.refreshPath?.trim() || '', refreshMode: b.refreshMode === 'browser' ? 'browser' : 'http', enabled: b.enabled !== false,
    credential: credential ? encrypt(credential) : old?.credential || '',
    browserCookie, browserUserAgent, loginUsername, loginPassword, loginRewardEnabled,
    adapterId: panelType === 'sub2api' ? 'sub2api' : old?.adapterId === 'sub2api' ? (panelType === 'generic' ? 'generic-json' : 'new-api') : old?.adapterId || '',
    refreshCookie: b.refreshCookie ? encrypt(b.refreshCookie.replace(/^Cookie:\s*/i, '')) : old?.refreshCookie || '',
    pricingCookie: b.pricingCookie ? encrypt(b.pricingCookie.replace(/^Cookie:\s*/i, '')) : old?.pricingCookie || '',
    apiKey: b.apiKey ? encrypt(b.apiKey.replace(/^Bearer\s+/i, '')) : old?.apiKey || '', updatedAt: new Date().toISOString()
  };
  if (old?.linxiSession && (credential || old.baseUrl !== account.baseUrl || !isLinxiAccount(account) || account.userId !== old.userId || authType !== oldAuthType)) {
    delete account.linxiSession;
    if (!credential) account.credential = '';
  }
  if (old?.modelName !== account.modelName) account.modelPrice = null;
  if (b.loginRewardEnabled === true && loginRewardReady(account)) {
    const tag = '自动签到';
    db.tags = [...new Set([...(db.tags || []), tag])];
    db.pollTags = [...new Set([...(db.pollTags || []), tag])];
    account.tags = [...new Set([...account.tags.filter(value => value !== tag).slice(0, 9), tag])];
  }
  if (old) db.accounts[db.accounts.indexOf(old)] = account; else db.accounts.push(account);
  writeStore(db); res.json({ ok: true, id: account.id });
});
app.delete('/api/accounts/:id', auth, (req, res) => { const db = readStore(); db.accounts = db.accounts.filter(x => x.id !== req.params.id); writeStore(db); res.json({ ok: true }); });
app.post('/api/tags', auth, (req, res) => {
  const tag = String(req.body.tag || '').trim();
  if (!tag) return res.status(400).json({ error: '标签不能为空' });
  if (tag.length > 30) return res.status(400).json({ error: '标签最多 30 个字' });
  const db = readStore(); db.tags = [...new Set([...(db.tags || []), tag])];
  writeStore(db); res.json({ ok: true, tags: db.tags });
});
app.delete('/api/tags/:tag', auth, (req, res) => {
  const tag = String(req.params.tag || '').trim(); const db = readStore();
  db.tags = (db.tags || []).filter(item => item !== tag);
  db.pollTags = (db.pollTags || []).filter(item => item !== tag);
  db.accounts.forEach(account => { account.tags = (account.tags || []).filter(item => item !== tag); });
  writeStore(db); res.json({ ok: true });
});
app.post('/api/accounts/:id/tags', auth, (req, res) => {
  const db = readStore(); const account = db.accounts.find(x => x.id === req.params.id);
  if (!account) return res.status(404).json({ error: '账户不存在' });
  const known = new Set([...(db.tags || []), ...db.accounts.flatMap(item => item.tags || [])]);
  account.tags = [...new Set((Array.isArray(req.body.tags) ? req.body.tags : []).map(x => String(x).trim()).filter(tag => known.has(tag)))];
  writeStore(db); res.json({ ok: true, tags: account.tags });
});
app.post('/api/accounts/order', auth, (req, res) => {
  const db = readStore(); const orderedIds = Array.isArray(req.body.orderedIds) ? req.body.orderedIds : [];
  const selected = new Set(orderedIds); const byId = new Map(db.accounts.map(account => [account.id, account]));
  if (selected.size !== orderedIds.length || orderedIds.some(id => !byId.has(id))) return res.status(400).json({ error: '站点顺序无效' });
  const ordered = orderedIds.map(id => byId.get(id)); let index = 0;
  db.accounts = db.accounts.map(account => selected.has(account.id) ? ordered[index++] : account);
  writeStore(db); res.json({ ok: true });
});
app.post('/api/poll-tags', auth, (req, res) => {
  const tag = String(req.body.tag || '').trim();
  if (!tag) return res.status(400).json({ error: '标签不能为空' });
  const db = readStore(); const tags = new Set(db.pollTags || []);
  if (req.body.enabled === true) tags.add(tag); else tags.delete(tag);
  db.pollTags = [...tags]; writeStore(db); res.json({ ok: true, pollTags: db.pollTags });
});
app.post('/api/accounts/:id/polling', auth, (req, res) => {
  const db = readStore(); const account = db.accounts.find(x => x.id === req.params.id);
  if (!account) return res.status(404).json({ error: '账户不存在' });
  account.pollEnabled = req.body.enabled === true;
  writeStore(db); res.json({ ok: true, pollEnabled: account.pollEnabled });
});
app.post('/api/accounts/:id/pricing', auth, async (req, res) => { try { res.json(await refreshModelPrice(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
app.post('/api/accounts/:id/models', auth, async (req, res) => { try { res.json({ models: await refreshModelCatalog(req.params.id) }); } catch (e) { res.status(400).json({ error: e.message }); } });
app.post('/api/accounts/:id/model', auth, (req, res) => {
  const db = readStore(); const account = db.accounts.find(x => x.id === req.params.id);
  if (!account) return res.status(404).json({ error: '账户不存在' });
  const model = account.models?.find(x => x.name === req.body.model);
  if (!model) return res.status(400).json({ error: '请从已拉取的模型中选择' });
  account.modelName = model.name;
  account.modelPrice = {
    type: model.billing === 'call' ? 'per_call' : 'tokens', text: model.text, model: model.name,
    price: model.price, priceUnit: model.priceUnit,
    estimatedCalls: estimateAccountCalls(account, model)
  };
  writeStore(db); res.json({ ok: true, modelName: model.name, modelPrice: account.modelPrice });
});
app.post('/api/accounts/:id/model-test', auth, async (req, res) => { try { res.json(await testModelConnection(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
app.get('/api/browser/status', auth, async (_req, res) => res.json({ available: await browserAvailable() }));
app.post('/api/accounts/:id/browser-open', auth, async (req, res) => {
  try {
    const account = readStore().accounts.find(x => x.id === req.params.id);
    if (!account) return res.status(404).json({ error: '账户不存在' });
    if (account.refreshMode !== 'browser') return res.status(400).json({ error: '请先把续期方式设为服务器浏览器' });
    const url = await safeUrl(account.baseUrl, '/');
    res.json(await openBrowserLogin(url.href));
  } catch (e) { res.status(503).json({ error: e.message }); }
});
app.post('/api/accounts/:id/linxi-session', auth, async (req, res) => {
  const { id } = req.params;
  try { res.json(accountView(await serializeAccountRun(id, () => authorizeLinxiSession(id, req.body)))); }
  catch (error) { res.status(400).json({ error: error.message }); }
});
app.delete('/api/accounts/:id/linxi-session', auth, async (req, res) => {
  const { id } = req.params;
  try { res.json(accountView(await serializeAccountRun(id, () => clearLinxiSession(id)))); }
  catch (error) { res.status(400).json({ error: error.message }); }
});
app.post('/api/accounts/:id/:action', auth, async (req, res) => { try { res.json(accountView(await runAccount(req.params.id, req.params.action))); } catch (e) { res.status(400).json({ error: e.message }); } });
app.post('/api/run-all/:action', auth, async (req, res) => { await runAll(req.params.action); res.json({ ok: true }); });

return app;
}
