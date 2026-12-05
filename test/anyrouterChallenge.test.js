import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { anyRouterChallengeCookie, mergeAnyRouterCookies } from '../src/anyrouterChallenge.js';

// Public, unexecuted challenge markup with a synthetic argument, never a real
// browser session or WAF cookie. Tests do not evaluate scripts from the fixture.
const html = fs.readFileSync(new URL('./fixtures/anyrouter-challenge.html', import.meta.url), 'utf8');
const syntheticArg = '0123456789ABCDEF0123456789ABCDEF01234567';
const syntheticCookie = 'd2c7186598ab1a508a4f6064e4fa746323ab17c6';
const plainCookies = value => Object.fromEntries(value.split('; ').filter(Boolean).map(part => {
  const equal = part.indexOf('=');
  return [part.slice(0, equal), part.slice(equal + 1)];
}));

test('known AnyRouter challenge computes the cookie using only static data', () => {
  assert.equal(anyRouterChallengeCookie('https://anyrouter.top', html), syntheticCookie);
  assert.equal(anyRouterChallengeCookie('https://ANYROUTER.TOP:443/api/user/self', `\n${html}\n`), syntheticCookie);
  const zeros = html.replace(syntheticArg, '0'.repeat(40));
  assert.equal(anyRouterChallengeCookie('https://anyrouter.top', zeros), '3000176000856006061501533003690027800375');
});

test('challenge recognition rejects other origins, cleartext HTTP and embedded credentials', () => {
  for (const url of ['http://anyrouter.top', 'https://api.anyrouter.top', 'https://anyrouter.top.evil.example', 'https://evilanyrouter.top', 'https://anyrouter.top:8443', 'https://anyrouter.top@evil.example', 'https://user:anything@anyrouter.top', 'invalid']) {
    assert.equal(anyRouterChallengeCookie(url, html), null, url);
  }
});

test('challenge recognition rejects oversized, malformed and unknown templates', () => {
  const mutations = [
    null,
    '<html>ordinary login page</html>',
    html.replace(syntheticArg, 'a'.repeat(39)),
    html.replace(syntheticArg, 'g'.repeat(40)),
    html.replace('0xf,0x23', '0xe,0x23'),
    html.replace('acw_sc__v2=', 'unknown_cookie='),
    html.replace('mZaWmde3nJaWmdG1nJaWnJa2mtuWmtuZmZaWmZy5mdaYnZGWmdm3nq', 'unknown_key'),
    html.replace('document[', 'otherObject['),
    html.replace('</script>', ';newUnknownBehavior();</script>'),
    html + ' '.repeat(65536),
    html + '中'.repeat(22000),
  ];
  for (const value of mutations) assert.equal(anyRouterChallengeCookie('https://anyrouter.top', value), null);
});

test('cookie merge preserves login state and replaces only allowed WAF response cookies', () => {
  const headers = { getSetCookie: () => [
    'acw_tc=fresh-traffic; Path=/; HttpOnly; Secure',
    'cdn_sec_tc=fresh-security; Path=/',
    'session=untrusted-replacement; Path=/',
    'third_party=ignored; Path=/',
    'acw_sc__v2=server-old; Path=/',
  ] };
  const result = plainCookies(mergeAnyRouterCookies('session=fixture-login==; user_id=42; acw_tc=old; custom=kept', headers, syntheticCookie));
  assert.deepEqual(result, { session:'fixture-login==', user_id:'42', acw_tc:'fresh-traffic', custom:'kept', cdn_sec_tc:'fresh-security', acw_sc__v2:syntheticCookie });
});

test('cookie merge supports combined Set-Cookie while ignoring Expires commas and attributes', () => {
  const headers = { get: name => name === 'set-cookie' ? 'acw_tc=traffic; Expires=Wed, 21 Oct 2030 07:28:00 GMT; Path=/, cdn_sec_tc=security; SameSite=Lax, other=ignored' : null };
  assert.deepEqual(plainCookies(mergeAnyRouterCookies('session=fixture', headers, null)), { session:'fixture', acw_tc:'traffic', cdn_sec_tc:'security' });
});

test('duplicate existing cookies preserve the first path-specific session while fresh WAF values still replace old ones', () => {
  const headers = { getSetCookie: () => ['acw_tc=fresh-waf; Path=/'] };
  assert.deepEqual(plainCookies(mergeAnyRouterCookies('session=path-specific; acw_tc=path-waf; session=root-session; acw_tc=root-waf', headers, null)), { session:'path-specific', acw_tc:'fresh-waf' });
});

test('cookie merge removes CRLF and other invalid values without losing valid session cookies', () => {
  const headers = { getSetCookie: () => ['acw_tc=bad\r\nInjected: yes', 'cdn_sec_tc=bad value', 'acw_tc=valid; Path=/'] };
  const result = mergeAnyRouterCookies('session=fixture; bad=hello\r\nworld; another=\u0000; user_id=42', headers, 'f'.repeat(40) + '\r\nInjected: yes');
  assert.deepEqual(plainCookies(result), { session:'fixture', user_id:'42', acw_tc:'valid' });
  assert.doesNotMatch(result, /[\r\n\x00]/);
});

test('absent headers and invalid challenge values do not introduce or erase cookies', () => {
  assert.equal(mergeAnyRouterCookies('session=fixture', null, null), 'session=fixture');
  assert.equal(mergeAnyRouterCookies('', undefined, 'not-hex'), '');
  assert.equal(mergeAnyRouterCookies('', {}, syntheticCookie.toUpperCase()), `acw_sc__v2=${syntheticCookie}`);
  assert.equal(mergeAnyRouterCookies('acw_sc__v2=old', {}, 'short'), 'acw_sc__v2=old');
});

test('getSetCookie failure falls back to a standard combined header', () => {
  const headers = { getSetCookie() { throw new Error('unavailable'); }, get: () => 'acw_tc=fixture-traffic; Path=/' };
  assert.equal(mergeAnyRouterCookies('session=fixture', headers, null), 'session=fixture; acw_tc=fixture-traffic');
});
