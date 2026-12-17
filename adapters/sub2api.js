// Sub2API uses USD balances and the /api/v1 protocol, independently of New API.
// The check-in extension is optional; all discovery and import requests are GET.
import { dailySite, dailyPeriod } from '../src/dailySites.js';
const USER_PATH = '/api/v1/auth/me';
const STATUS_PATH = '/api/v1/check-in/status';
const CHECKIN_PATH = '/api/v1/check-in';
const XINGCHI_ORIGIN = 'https://xingchiapi.com';
const XINGCHI_CHECKIN_PATH = '/api/v1/user/checkin';
const XINGCHI_ALREADY_CLAIMED = 'CHECKIN_ALREADY_CLAIMED';
const SETTINGS_PATH = '/api/v1/settings/public';
const USER_UI_HEADERS = { 'X-User-UI-Request': '1' };
export const SUB2API_ACCESS_EXPIRED = 'SUB2API_ACCESS_EXPIRED';
const unconfirmedCheckin = '签到请求已返回，但未确认今日签到成功；请在站点网页核对，未自动重试';
const numericId = value => /^\d{1,20}$/.test(String(value ?? '')) ? String(value).replace(/^0+(?=\d)/, '') : '';
const amount = value => (typeof value === 'number' || (typeof value === 'string' && value.trim())) && Number.isFinite(Number(value)) ? Number(value) : null;
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function usesXingchiCheckin(ctx) {
  try { return new URL(ctx.baseUrl).href === `${XINGCHI_ORIGIN}/`; }
  catch { return false; }
}

function safeMessage(ctx, value) {
  let message = String(value || '请求失败');
  if (ctx.credential) message = message.split(ctx.credential).join('[已隐藏]');
  return message.slice(0, 240);
}

async function request(ctx, path, options = {}) {
  let response;
  try { response = await ctx.fetchJson(path, options); }
  catch (error) { throw new Error(`${path}：${safeMessage(ctx, error?.message)}`); }
  const body = response?.data;
  if (response?.status !== 200 || !object(body) || body.code !== 0 || !object(body.data)) {
    const remoteMessage = typeof body?.message === 'string' ? body.message : '';
    const detail = response?.status >= 300 && response.status < 400 ? '接口重定向，未继续请求'
      : !object(body) ? '接口没有返回有效 JSON，可能需要访问验证'
      : remoteMessage || '接口响应格式或成功标志不正确';
    const error = new Error(`${path}：${safeMessage(ctx, detail)} (HTTP ${response?.status || 0})`);
    if (path === USER_PATH && response?.status === 401 && (body?.code === 'TOKEN_EXPIRED' || body?.reason === 'TOKEN_EXPIRED')) {
      error.code = SUB2API_ACCESS_EXPIRED;
    }
    if (path === XINGCHI_CHECKIN_PATH && options.method === 'POST' && body?.reason === XINGCHI_ALREADY_CLAIMED) {
      error.code = XINGCHI_ALREADY_CLAIMED;
    }
    throw error;
  }
  return body.data;
}

function requireAuth(ctx, account) {
  if (ctx.authType !== 'bearer') throw new Error('Sub2API 仅支持 Bearer 登录令牌，请重新扫描导入');
  if (!ctx.credential) throw new Error('缺少 Sub2API 登录令牌，请重新扫描导入');
  if (!numericId(account.userId)) throw new Error('请填写数字用户 ID');
}

async function readUser(ctx, account) {
  requireAuth(ctx, account);
  const user = await request(ctx, USER_PATH, { headers: USER_UI_HEADERS });
  if (!numericId(user.id) || numericId(user.id) !== numericId(account.userId)) {
    throw new Error('登录账号与用户 ID 不一致，请重新扫描当前登录账号');
  }
  if (amount(user.balance) === null) throw new Error('Sub2API 账号接口缺少有效美元余额 data.balance');
  return user;
}

async function readStatus(ctx, xingchi = false) {
  const data = xingchi ? await request(ctx, XINGCHI_CHECKIN_PATH, { headers: USER_UI_HEADERS }) : await request(ctx, STATUS_PATH);
  const checkedToday = xingchi ? data.claimed_today : data.checked_in_today;
  if (typeof data.enabled !== 'boolean' || (data.enabled && typeof checkedToday !== 'boolean')) {
    throw new Error('Sub2API 签到状态不完整，未执行签到');
  }
  return data;
}

const xingchiNeedsVerification = status => [status.turnstile_required, status.captcha_required, status.verification_required].includes(true);

function balanceResult(user, status = {}) {
  const paid = amount(status.balance) ?? amount(user.balance);
  const free = amount(status.free_balance) ?? amount(user.free_balance);
  return {
    balance: free === null ? `$${paid.toFixed(2)}` : `免费 $${free.toFixed(2)} · 付费 $${paid.toFixed(2)}`,
    rawBalance: paid + (free ?? 0), quotaPerUnit: 1
  };
}

async function claimXingchiCheckin(ctx, account, user) {
  let data;
  try {
    // The dashboard sends a POST with no request body.
    data = await request(ctx, XINGCHI_CHECKIN_PATH, { method: 'POST', headers: USER_UI_HEADERS });
  } catch (error) {
    if (error.code === XINGCHI_ALREADY_CLAIMED) {
      const current = await readStatus(ctx, true).catch(() => null);
      if (current?.claimed_today === true) {
        return { ...balanceResult(user), checkin: { status: 'already', message: '今日已签到' } };
      }
    }
    throw error;
  }
  if (data.status?.claimed_today !== true) throw new Error(unconfirmedCheckin);
  const reward = amount(data.amount);
  const message = reward === null ? '今日签到成功' : `签到成功，额度 +${reward}`;
  const refreshedUser = await readUser(ctx, account).catch(() => user);
  return { ...balanceResult(refreshedUser), checkin: { status: 'ok', message } };
}

async function dailyStatus(ctx, site) {
  const data = await request(ctx, site.status, { headers: USER_UI_HEADERS });
  const period = dailyPeriod(site, ctx.now || Date.now());
  const blocked = xingchiNeedsVerification(data) || data.requires_captcha === true;
  if (site.id === 'chatflows') {
    if (data.period_key !== period || typeof data.can_checkin !== 'boolean' ||
        (!data.can_checkin && !data.checked_in_at) || (data.can_checkin && data.checked_in_at)) {
      throw new Error('ChatflowsAI 本轮状态不明确，请在原站核对');
    }
    return { supported: true, checkedToday: !data.can_checkin, turnstileRequired: blocked, data };
  }
  if (typeof data.enabled !== 'boolean' || (data.enabled && typeof data.checked_in_today !== 'boolean')) {
    throw new Error('轻享 AI 签到状态不明确，请在原站核对');
  }
  return { supported: data.enabled, checkedToday: data.checked_in_today, turnstileRequired: blocked, data };
}

async function claimDaily(ctx, site, user) {
  const before = await dailyStatus(ctx, site);
  if (!before.supported) throw new Error('该站未启用签到');
  const result = (state, already, reward) => ({
    ...balanceResult(user, state.data),
    checkin: { status: already ? 'already' : 'ok', message: already ? '本轮已签到' :
      '签到成功' + (reward === null ? '' : '，额度 +' + reward.toFixed(2)) }
  });
  if (before.checkedToday) return result(before, true, null);
  if (before.turnstileRequired) throw new Error('该站需要人机验证，请在原站完成');
  if (ctx.dryRun) throw new Error('dry-run：已拦截签到');
  let response;
  try {
    response = await ctx.fetchJson(site.claim, { method: 'POST', headers: USER_UI_HEADERS });
  } catch { throw new Error(unconfirmedCheckin); }
  const body = response?.data;
  const already = response?.status === 409 || body?.code === 409 || body?.data?.already_checked_in === true;
  if (!already && (response?.status !== 200 || body?.code !== 0 || !object(body.data))) {
    throw new Error('签到未获确认 (HTTP ' + (response?.status || 0) + ')，请在原站核对');
  }
  // Never retry a write; require a positive state on the same cycle.
  const after = await dailyStatus(ctx, site).catch(() => null);
  if (!after?.supported || !after.checkedToday) throw new Error(unconfirmedCheckin);
  const reward = amount(site.id === 'chatflows' ? body?.data?.amount : body?.data?.reward_amount);
  if (site.id === 'qingxiang' && !already && reward !== null && amount(after.data.balance) === null) {
    const current = await request(ctx, USER_PATH, { headers: USER_UI_HEADERS }).catch(() => null);
    if (current && numericId(current.id) === numericId(user.id) && amount(current.balance) !== null) user = current;
  }
  return result(after, already, reward);
}

const adapter = {
  id: 'sub2api', name: 'Sub2API', auth: 'bearer', family: ['sub2api'],

  async match(ctx) {
    try {
      const data = await request(ctx, SETTINGS_PATH, { auth: false });
      const matched = typeof data.site_name === 'string' && typeof data.version === 'string'
        && typeof data.registration_enabled === 'boolean' && typeof data.server_timezone === 'string';
      return { score: matched ? 95 : 0, reason: matched ? 'matched Sub2API /api/v1/settings/public shape' : 'settings response is not a Sub2API shape' };
    } catch (error) { return { score: 0, reason: safeMessage(ctx, error.message) }; }
  },

  async detect(ctx) {
    const data = await request(ctx, SETTINGS_PATH, { auth: false });
    return { name: String(data.site_name || ctx.baseUrl).slice(0, 60), version: data.version || '', quotaPerUnit: 1, panelFamily: 'sub2api' };
  },

  async getUser(ctx) { return readUser(ctx, { userId: ctx.userId }); },

  async getCheckinStatus(ctx) {
    const site = dailySite(ctx.baseUrl);
    if (site) return dailyStatus(ctx, site);
    const xingchi = usesXingchiCheckin(ctx);
    const data = await readStatus(ctx, xingchi);
    return {
      supported: data.enabled,
      checkedToday: data.enabled ? (xingchi ? data.claimed_today : data.checked_in_today) : null,
      turnstileRequired: xingchi && xingchiNeedsVerification(data) ? true
        : typeof data.turnstile_required === 'boolean' ? data.turnstile_required : null,
      evidence: xingchi ? 'Xingchi dashboard check-in status' : 'Sub2API read-only check-in status', data
    };
  },

  async getBalance(ctx, account) {
    const user = await readUser(ctx, account);
    if (dailySite(ctx.baseUrl)) return balanceResult(user);
    // Some forks put the free balance only in their optional check-in status.
    const status = !usesXingchiCheckin(ctx) && amount(user.free_balance) === null ? await readStatus(ctx).catch(() => ({})) : {};
    return balanceResult(user, status);
  },

  async run(ctx, account, action) {
    if (action !== 'checkin') return this.getBalance(ctx, account);
    const user = await readUser(ctx, account);
    const site = dailySite(ctx.baseUrl);
    if (site) return claimDaily(ctx, site, user);
    const xingchi = usesXingchiCheckin(ctx);
    const status = await readStatus(ctx, xingchi);
    if (!status.enabled) throw new Error('该 Sub2API 站点未启用签到');
    const checkedToday = xingchi ? status.claimed_today : status.checked_in_today;
    if (checkedToday) return { ...balanceResult(user, xingchi ? undefined : status), checkin: { status: 'already', message: '今日已签到' } };
    if (xingchi && xingchiNeedsVerification(status)) throw new Error('签到需要人机验证，请在站点网页完成');
    if (!xingchi && status.turnstile_required !== false) {
      throw new Error(status.turnstile_required ? '签到需要 Turnstile 人机验证，请在站点网页完成' : '签到验证要求尚未确认，未发送签到请求');
    }
    if (ctx.dryRun) throw new Error('dry-run：已拦截 Sub2API 签到请求');
    if (xingchi) return claimXingchiCheckin(ctx, account, user);
    const data = await request(ctx, CHECKIN_PATH, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { turnstile_token: '' }
    });
    if (data.checked_in_today !== true && data.already_checked_in !== true) {
      throw new Error(unconfirmedCheckin);
    }
    const already = data.already_checked_in === true;
    const reward = amount(data.reward_amount);
    const message = already ? '今日已签到' : reward === null ? '今日签到成功'
      : `签到成功，${data.today_pool === 'paid' ? '付费' : '免费'}额度 +$${reward.toFixed(2)}`;
    return { ...balanceResult(user, { ...status, ...data }), checkin: { status: already ? 'already' : 'ok', message } };
  }
};

export default adapter;
