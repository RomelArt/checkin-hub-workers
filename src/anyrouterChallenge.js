import { createHash } from 'node:crypto';

// This recognizes one observed AnyRouter challenge template. It never evaluates
// the returned page. Unknown templates fail closed and require a reviewed update.
const MAX_HTML_BYTES = 64 * 1024;
const TEMPLATE_SHA256 = '172ec1b117f1f8b54b0032d91e9d71a1467b9b823cf2b4db71c2948f5cb13682';
const PERMUTATION = [15, 35, 29, 24, 33, 16, 1, 38, 10, 9, 19, 31, 40, 27, 22, 23, 25, 13, 6, 11, 39, 18, 20, 8, 14, 21, 32, 26, 2, 30, 7, 4, 17, 5, 3, 28, 34, 37, 12, 36];
const XOR_KEY = '3000176000856006061501533003690027800375';
const WAF_COOKIE_NAMES = new Set(['acw_tc', 'cdn_sec_tc', 'acw_sc__v2']);
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function anyRouterChallengeCookie(baseUrl, html) {
  let url;
  try { url = new URL(baseUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'anyrouter.top' || url.port || url.username || url.password) return null;
  if (typeof html !== 'string' || html.length > MAX_HTML_BYTES || new TextEncoder().encode(html).byteLength > MAX_HTML_BYTES) return null;
  const source = html.trim();
  const arg = source.match(/\bvar arg1='([0-9a-fA-F]{40})';/);
  if (!arg || !source.includes('acw_sc__v2=') || !source.includes('document[')) return null;
  const permutation = source.match(/var m=\[([0-9a-fx,]+)\],p=/);
  if (!permutation) return null;
  const values = permutation[1].split(',').map(value => Number(value));
  if (values.length !== PERMUTATION.length || values.some((value, index) => value !== PERMUTATION[index])) return null;
  // The fingerprint includes the exact encoded XOR key and algorithm, with only
  // the per-request challenge argument replaced by a fixed placeholder.
  const normalized = source.replace(arg[0], "var arg1='<challenge>';");
  if (createHash('sha256').update(normalized).digest('hex') !== TEMPLATE_SHA256) return null;
  const permuted = PERMUTATION.map(position => arg[1][position - 1]).join('');
  let result = '';
  for (let index = 0; index < permuted.length; index += 2) {
    result += (parseInt(permuted.slice(index, index + 2), 16) ^ parseInt(XOR_KEY.slice(index, index + 2), 16)).toString(16).padStart(2, '0');
  }
  return result;
}

function cookiePair(text) {
  if (typeof text !== 'string' || /[\r\n]/.test(text)) return null;
  const equal = text.indexOf('=');
  if (equal < 1) return null;
  const name = text.slice(0, equal).trim();
  const value = text.slice(equal + 1).trim();
  if (!COOKIE_NAME.test(name) || /[\x00-\x20\x7f;,]/.test(value)) return null;
  return [name, value];
}

export function mergeAnyRouterCookies(existingCookieHeader, responseHeaders, challengeValue) {
  const cookies = new Map();
  if (typeof existingCookieHeader === 'string') {
    for (const part of existingCookieHeader.split(';')) {
      const pair = cookiePair(part);
      // Browser Cookie headers place the more specific path first. Preserve
      // that first value instead of replacing it with a later root cookie.
      if (pair && !cookies.has(pair[0])) cookies.set(...pair);
    }
  }
  let headers = [];
  try {
    if (typeof responseHeaders?.getSetCookie === 'function') {
      const values = responseHeaders.getSetCookie();
      if (Array.isArray(values)) headers = values.filter(value => typeof value === 'string');
    }
  } catch {}
  if (!headers.length) {
    try {
      const combined = responseHeaders?.get?.('set-cookie');
      if (typeof combined === 'string') headers = [combined];
    } catch {}
  }
  for (const header of headers) {
    if (/[\r\n]/.test(header)) continue;
    // A comma in Expires is not a cookie boundary. Split only before name=.
    for (const item of header.split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/)) {
      const pair = cookiePair(item.split(';', 1)[0]);
      if (pair && WAF_COOKIE_NAMES.has(pair[0])) cookies.set(...pair);
    }
  }
  if (typeof challengeValue === 'string' && /^[0-9a-fA-F]{40}$/.test(challengeValue)) cookies.set('acw_sc__v2', challengeValue.toLowerCase());
  return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
}
