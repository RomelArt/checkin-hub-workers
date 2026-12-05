import { decrypt } from './store.js';

function headerValue(value, name, limit) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${name} 格式无效或长度超限`);
  }
  return value.trim();
}

export function normalizeBrowserCookie(value) {
  return headerValue(value, '浏览器 Cookie', 16384).replace(/^Cookie:\s*/i, '');
}

export function normalizeBrowserUserAgent(value) {
  return headerValue(value, '浏览器 User-Agent', 1024);
}

export function sameOrigin(baseUrl, requestUrl) {
  try { return new URL(baseUrl).origin === new URL(requestUrl, baseUrl).origin; } catch { return false; }
}

// These browser-session hints belong to the original site only. The Cookie is
// separate from the refresh-token cookie and remains encrypted at rest.
export function browserSessionHeaders(account, requestUrl = account.baseUrl) {
  if (!sameOrigin(account.baseUrl, requestUrl)) return {};
  const headers = {};
  const userAgent = normalizeBrowserUserAgent(account.browserUserAgent);
  if (userAgent) headers['user-agent'] = userAgent;
  if (account.authType === 'bearer' && account.browserCookie) {
    const cookie = normalizeBrowserCookie(decrypt(account.browserCookie));
    if (cookie) headers.cookie = cookie;
  }
  return headers;
}
