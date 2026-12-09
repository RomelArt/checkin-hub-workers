import { createAdapterContext } from '../adapters/context.js';
import sub2api from '../adapters/sub2api.js';
import { decrypt, encrypt, mutateStore, readStore } from './store.js';

const ORIGIN = 'https://k40.shengqainbang.cn';
const SETTINGS = '/api/v1/settings/public';
const LOGIN = '/api/v1/auth/login';
const REFRESH = '/api/v1/auth/refresh';
const refreshLeadMs = 120_000;
const numericId = value => /^\d{1,20}$/.test(String(value ?? '')) ? String(value).replace(/^0+(?=\d)/, '') : '';
const validToken = value => typeof value === 'string' && value.length > 0 && value.length <= 16_384 && !/[\s\x00-\x1f\x7f]/.test(value);

export function isLinxiAccount(account) {
  if (account?.panelType !== 'sub2api' || (account.adapterId && account.adapterId !== 'sub2api')) return false;
  try { return new URL(account.baseUrl).href === `${ORIGIN}/`; }
  catch { return false; }
}

export function linxiSessionUnchanged(current, original) {
  return isLinxiAccount(current) && current.userId === original.userId && current.enabled === original.enabled
    && current.authType === original.authType && current.credential === original.credential
    && current.linxiSession?.refreshCredential === original.linxiSession?.refreshCredential
    && current.linxiSession?.accessExpiresAt === original.linxiSession?.accessExpiresAt;
}

function savedAccount(id) {
  const account = readStore().accounts.find(item => item.id === id);
  if (!isLinxiAccount(account)) throw new Error('此功能仅支持已添加的林夕 Sub2API 账号');
  if (!numericId(account.userId)) throw new Error('请先核对该站点的数字用户 ID');
  return account;
}

function saveSession(account, changes) {
  const saved = mutateStore(db => {
    const current = db.accounts.find(item => item.id === account.id);
    if (!linxiSessionUnchanged(current, account)) throw new Error('林夕账号或会话已变更，请刷新积分台后重试');
    Object.assign(current, changes);
    return current;
  });
  Object.assign(account, changes);
  return saved;
}

function authContext() {
  return createAdapterContext({ baseUrl: ORIGIN, panelType: 'sub2api', authType: 'none' });
}

// The login and refresh responses contain secrets. Do not surface their
// response bodies, headers, or exceptions from the network stack.
async function authRequest(ctx, path, label, body) {
  let response;
  try {
    response = body === undefined ? await ctx.fetchJson(path, { auth: false })
      : await ctx.fetchJson(path, { method: 'POST', auth: false, headers: { 'content-type': 'application/json' }, body });
  } catch { throw new Error(`${label}网络请求失败，结果未确认`); }
  if (response.status === 429) {
    const error = new Error(`${label}触发站点限流 (HTTP 429)，请稍后再试`);
    error.code = 'LINXI_AUTH_RATE_LIMITED';
    throw error;
  }
  if (response.status >= 300 && response.status < 400) throw new Error(`${label}返回重定向，已停止 (HTTP ${response.status})`);
  if (/html/i.test(response.contentType)) throw new Error(`${label}返回网页，可能需要在原站验证 (HTTP ${response.status})`);
  const data = response.data?.data;
  if (response.status !== 200 || response.data?.code !== 0 || !data || typeof data !== 'object' || Array.isArray(data)) {
    const hint = path === LOGIN ? '，请核对邮箱、密码或原站验证要求' : '';
    throw new Error(`${label}未获站点确认 (HTTP ${response.status})${hint}`);
  }
  return data;
}

function sessionFields(data) {
  const accessExpiresAt = Date.now() + data.expires_in * 1000;
  if (!validToken(data.access_token) || !validToken(data.refresh_token) || typeof data.expires_in !== 'number'
      || data.expires_in <= 0 || !Number.isSafeInteger(accessExpiresAt)
      || (data.token_type !== undefined && !/^bearer$/i.test(data.token_type))) {
    throw new Error('站点未返回有效的访问令牌、续期令牌和有效期');
  }
  return {
    credential: encrypt(data.access_token),
    linxiSession: { refreshCredential: encrypt(data.refresh_token), accessExpiresAt }
  };
}

export async function authorizeLinxiSession(id, input) {
  const account = savedAccount(id);
  const email = typeof input?.email === 'string' ? input.email.trim() : '';
  const password = input?.password;
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email) || typeof password !== 'string' || !password || password.length > 4096) {
    throw new Error('请填写有效的林夕登录邮箱和密码');
  }

  const ctx = authContext();
  const settings = await authRequest(ctx, SETTINGS, '林夕登录设置读取');
  if (typeof settings.site_name !== 'string' || typeof settings.turnstile_enabled !== 'boolean') {
    throw new Error('林夕未返回可识别的登录设置，未发送邮箱和密码');
  }
  if (settings.turnstile_enabled || settings.tencent_captcha_enabled || settings.aliyun_captcha_enabled || settings.login_agreement_enabled) {
    throw new Error('林夕登录要求验证码或确认协议，请在原站处理');
  }
  const data = await authRequest(ctx, LOGIN, '林夕登录', { email, password });
  if (data.requires_2fa === true) throw new Error('林夕登录要求双因素验证，请在原站完成登录');
  if (numericId(data.user?.id) !== numericId(account.userId)) throw new Error('登录账号与积分台卡片的用户 ID 不一致');
  const changes = { ...sessionFields(data), authType: 'bearer', authTypeVerified: true, headerName: '', browserCookie: '', refreshCookie: '' };
  try { await sub2api.getUser(createAdapterContext({ ...account, ...changes })); }
  catch { throw new Error('林夕新会话的身份复核失败，原有积分台会话已保留'); }
  return saveSession(account, { ...changes, lastStatus: 'ok', lastError: '', lastErrorKind: '', lastCheckedAt: new Date().toISOString() });
}

export function clearLinxiSession(id) {
  const account = savedAccount(id);
  if (!account.linxiSession) return account;
  return saveSession(account, { credential: '', linxiSession: null });
}

export async function renewLinxiSession(account, force = false) {
  const session = account.linxiSession;
  if (!session || (!force && session.accessExpiresAt > Date.now() + refreshLeadMs)) return false;

  let changes;
  try {
    const refreshToken = decrypt(session.refreshCredential);
    if (!validToken(refreshToken)) throw new Error('缺少有效的续期令牌');
    const data = await authRequest(authContext(), REFRESH, '林夕会话续期', { refresh_token: refreshToken });
    if (data.refresh_token === refreshToken) throw new Error('站点没有返回轮换后的续期令牌');
    changes = sessionFields(data);
  } catch (error) {
    if (error.code === 'LINXI_AUTH_RATE_LIMITED') throw error;
    // Refresh tokens rotate. If the previous request's outcome is unknown,
    // sending the old token again can invalidate the new session.
    saveSession(account, { credential: '', linxiSession: null });
    throw new Error(`林夕云端会话登录失效：${error.message}。请在「林夕续期设置」重新授权。`);
  }

  // Commit the rotated pair together before any further account requests.
  saveSession(account, changes);
  return true;
}
