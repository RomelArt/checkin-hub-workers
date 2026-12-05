import { decrypt, encrypt } from './store.js';
import { DEFAULT_BROWSER_USER_AGENT, isHtmlResponse, readRemainingQuota, safeUrl } from './runner.js';
import { loginRewardReady } from './newApiProtocol.js';

const userId = value => /^\d{1,20}$/.test(String(value ?? '')) ? String(value).replace(/^0+(?=\d)/, '') : '';

// Authentication responses may echo secrets. Never include their bodies, headers,
// network exception text, or credentials in an error sent to logs or the client.
async function requestJson(baseUrl, path, options, label) {
  let response;
  let text;
  try {
    const url = await safeUrl(baseUrl, path);
    response = await fetch(url, { ...options, redirect: 'manual', signal: AbortSignal.timeout(15000) });
    text = await response.text();
  } catch { throw new Error(`${label}网络请求失败，未自动重试`); }
  if (response.status >= 300 && response.status < 400) throw new Error(`${label}发生重定向，已停止且未自动重试`);
  if (isHtmlResponse(text, response.headers.get('content-type') || '')) throw new Error(`${label}返回访问验证页，请在网站完成验证后再试 (HTTP ${response.status})`);
  if (!response.ok) throw new Error(`${label}失败 (HTTP ${response.status})，请检查网页登录和奖励设置`);
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`${label}没有返回有效 JSON`); }
  if (!data || typeof data !== 'object' || data.success !== true || data.ok === false) throw new Error(`${label}未通过，请检查账号密码或网站验证要求`);
  return { data, headers: response.headers };
}

function sessionCookie(headers) {
  const values = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [headers.get('set-cookie') || ''];
  const sessions = values.flatMap(value => [...value.matchAll(/(?:^|,\s*)session=([^;,\s]+)(?=;|,|$)/g)].map(match => match[1]));
  if (!sessions.length || new Set(sessions).size !== 1 || sessions[0].length > 16000 || /[\x00-\x1f\x7f]/.test(sessions[0])) {
    throw new Error('登录没有返回可验证的会话 Cookie，原账号凭据未替换');
  }
  return `session=${sessions[0]}`;
}

export async function performLoginReward(account) {
  if (!loginRewardReady(account)) throw new Error('每日登录奖励尚未配置：请在账号设置填写用户名和密码并启用');
  const expectedId = userId(account.userId);
  if (!expectedId) throw new Error('每日登录奖励缺少有效用户 ID，请重新导入账号');
  let password;
  try { password = decrypt(account.loginPassword); } catch { throw new Error('登录密码无法解密，请重新保存密码'); }
  if (!password) throw new Error('每日登录奖励尚未配置有效密码');
  const baseUrl = 'https://ps.air-outer.com';
  const headers = { accept: 'application/json', 'user-agent': DEFAULT_BROWSER_USER_AGENT, referer: `${baseUrl}/login` };
  const status = await requestJson(baseUrl, '/api/status', { method: 'GET', headers }, '登录能力检查');
  if (status.data.data?.turnstile_check === true) throw new Error('网站要求人机验证，无法自动登录，请在网站完成登录');
  // A fresh server-side login does not log out or reuse the user's browser session.
  const login = await requestJson(baseUrl, '/api/user/login', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ username: account.loginUsername.trim(), password })
  }, '每日奖励登录');
  password = '';
  if (userId(login.data.data?.id) !== expectedId) throw new Error('登录账号与保存的用户 ID 不一致，原账号凭据未替换');
  const cookie = sessionCookie(login.headers);
  const self = await requestJson(baseUrl, '/api/user/self', {
    method: 'GET', headers: { ...headers, cookie, 'new-api-user': expectedId }
  }, '登录身份复核');
  const rawBalance = readRemainingQuota(self.data);
  if (userId(self.data.data?.id) !== expectedId || rawBalance === undefined) throw new Error('新登录会话的用户 ID 或余额验证失败，原账号凭据未替换');
  account.credential = encrypt(cookie);
  account.authType = 'cookie';
  account.authTypeVerified = true;
  account.headerName = '';
  account.browserCookie = '';
  account.refreshCookie = '';
  if (login.data.data?.checked_in !== true) throw new Error('登录成功但奖励未确认，可能今日已领取');
  return { self: self.data, rawBalance, config: status.data, checkin: { status: 'ok', message: '重新登录成功，站点确认已发放每日奖励' } };
}
