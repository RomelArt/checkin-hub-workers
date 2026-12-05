import test from 'node:test';
import assert from 'node:assert/strict';
import { encrypt } from '../src/store.js';
import { browserSessionHeaders, normalizeBrowserCookie, normalizeBrowserUserAgent } from '../src/browserSession.js';

test('browser session headers are bound to the exact original origin', () => {
  const account = { baseUrl: 'https://example.com', authType: 'bearer', browserCookie: encrypt('session=fixture; acw_tc=fixture-clearance'), browserUserAgent: 'Fixture Browser/1.0' };
  assert.deepEqual(browserSessionHeaders(account, 'https://example.com/api/status'), { cookie: 'session=fixture; acw_tc=fixture-clearance', 'user-agent': 'Fixture Browser/1.0' });
  for (const target of ['https://example.com.attacker.test/api/status', 'https://other.example.com/api/status', 'http://example.com/api/status', 'https://example.com:8443/api/status']) assert.deepEqual(browserSessionHeaders(account, target), {});
  assert.deepEqual(browserSessionHeaders({ ...account, authType: 'cookie' }), { 'user-agent': 'Fixture Browser/1.0' });
  assert.deepEqual(browserSessionHeaders({ baseUrl: 'https://example.com', authType: 'bearer' }), {});
});

test('browser headers reject injection and oversize values without echoing them', () => {
  assert.equal(normalizeBrowserCookie(' Cookie: session=fixture '), 'session=fixture');
  for (const value of ['fixture\r\nAuthorization: secret', 'fixture\0secret', 'x'.repeat(16385), { secret: 'value' }]) assert.throws(() => normalizeBrowserCookie(value), /^Error: 浏览器 Cookie 格式无效或长度超限$/);
  for (const value of ['fixture\r\nCookie: secret', 'x'.repeat(1025), 123]) assert.throws(() => normalizeBrowserUserAgent(value), /^Error: 浏览器 User-Agent 格式无效或长度超限$/);
});
