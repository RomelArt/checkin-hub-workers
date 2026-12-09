// Sub2API uses USD balances and the /api/v1 protocol, independently of New API.
// The check-in extension is optional; all discovery and import requests are GET.
const USER_PATH = '/api/v1/auth/me';
const STATUS_PATH = '/api/v1/check-in/status';
const CHECKIN_PATH = '/api/v1/check-in';
const SETTINGS_PATH = '/api/v1/settings/public';
export const SUB2API_ACCESS_EXPIRED = 'SUB2API_ACCESS_EXPIRED';
const numericId = value => /^\d{1,20}$/.test(String(value ?? '')) ? String(value).replace(/^0+(?=\d)/, '') : '';
const amount = value => (typeof value === 'number' || (typeof value === 'string' && value.trim())) && Number.isFinite(Number(value)) ? Number(value) : null;
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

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
  const user = await request(ctx, USER_PATH, { headers: { 'X-User-UI-Request': '1' } });
  if (!numericId(user.id) || numericId(user.id) !== numericId(account.userId)) {
    throw new Error('登录账号与用户 ID 不一致，请重新扫描当前登录账号');
  }
  if (amount(user.balance) === null) throw new Error('Sub2API 账号接口缺少有效美元余额 data.balance');
  return user;
}

async function readStatus(ctx) {
  const data = await request(ctx, STATUS_PATH);
  if (typeof data.enabled !== 'boolean' || (data.enabled && typeof data.checked_in_today !== 'boolean')) {
    throw new Error('Sub2API 签到状态不完整，未执行签到');
  }
  return data;
}

function balanceResult(user, status = {}) {
  const paid = amount(status.balance) ?? amount(user.balance);
  const free = amount(status.free_balance) ?? amount(user.free_balance);
  return {
    balance: free === null ? `$${paid.toFixed(2)}` : `免费 $${free.toFixed(2)} · 付费 $${paid.toFixed(2)}`,
    rawBalance: paid + (free ?? 0), quotaPerUnit: 1
  };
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
    const data = await readStatus(ctx);
    return {
      supported: data.enabled,
      checkedToday: data.enabled ? data.checked_in_today : null,
      turnstileRequired: typeof data.turnstile_required === 'boolean' ? data.turnstile_required : null,
      evidence: 'Sub2API read-only check-in status', data
    };
  },

  async getBalance(ctx, account) {
    const user = await readUser(ctx, account);
    // Some forks put the free balance only in their optional check-in status.
    const status = amount(user.free_balance) === null ? await readStatus(ctx).catch(() => ({})) : {};
    return balanceResult(user, status);
  },

  async run(ctx, account, action) {
    if (action !== 'checkin') return this.getBalance(ctx, account);
    const user = await readUser(ctx, account);
    const status = await readStatus(ctx);
    if (!status.enabled) throw new Error('该 Sub2API 站点未启用签到');
    if (status.checked_in_today) return { ...balanceResult(user, status), checkin: { status: 'already', message: '今日已签到' } };
    if (status.turnstile_required !== false) {
      throw new Error(status.turnstile_required ? '签到需要 Turnstile 人机验证，请在站点网页完成' : '签到验证要求尚未确认，未发送签到请求');
    }
    if (ctx.dryRun) throw new Error('dry-run：已拦截 Sub2API 签到请求');
    const data = await request(ctx, CHECKIN_PATH, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: { turnstile_token: '' }
    });
    if (data.checked_in_today !== true && data.already_checked_in !== true) {
      throw new Error('签到请求已返回，但未确认今日签到成功；请在站点网页核对，未自动重试');
    }
    const already = data.already_checked_in === true;
    const reward = amount(data.reward_amount);
    const message = already ? '今日已签到' : reward === null ? '今日签到成功'
      : `签到成功，${data.today_pool === 'paid' ? '付费' : '免费'}额度 +$${reward.toFixed(2)}`;
    return { ...balanceResult(user, { ...status, ...data }), checkin: { status: already ? 'already' : 'ok', message } };
  }
};

export default adapter;
