import test from 'node:test';
import assert from 'node:assert/strict';
import { newApiCheckinPath } from '../src/newApiProtocol.js';
await import('../src/runner.js');
const newApi = (await import('../adapters/new-api.js')).default;

test('AnyRouter check-in routing matches only its exact hostname', () => {
  assert.equal(newApiCheckinPath('https://anyrouter.top'), '/api/user/sign_in');
  assert.equal(newApiCheckinPath('https://ANYROUTER.TOP/console'), '/api/user/sign_in');
  for (const url of ['https://example.com', 'https://anyrouter.top.example.com', 'https://api.anyrouter.top', 'https://evilanyrouter.top', 'https://anyrouter.top@evil.example', 'invalid']) {
    assert.equal(newApiCheckinPath(url), '/api/user/checkin', url);
  }
});

test('AnyRouter probes remain read-only and check-in sends exactly one POST to sign_in', async () => {
  const requests = [];
  const ctx = {
    baseUrl: 'https://anyrouter.top', userId: '42',
    async fetchJson(path, options = {}) {
      requests.push({ path, method: options.method || 'GET', headers: options.headers });
      return { status: 200, data: { success: true, message: '签到成功' } };
    }
  };
  assert.equal((await newApi.getCheckinStatus(ctx)).supported, true);
  assert.deepEqual(requests, [{ path: '/api/user/sign_in', method: 'GET', headers: { 'new-api-user': '42' } }]);
  assert.equal((await newApi.checkin(ctx)).status, 'ok');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], { path: '/api/user/sign_in', method: 'POST', headers: { 'new-api-user': '42' } });
});

test('failed AnyRouter writes never fall back to another check-in endpoint', async () => {
  const requests = [];
  const ctx = { baseUrl: 'https://anyrouter.top', userId: '42', async fetchJson(path, options) {
    requests.push({ path, method: options.method });
    return { status: 403, data: { success: false, message: 'Unauthorized' } };
  } };
  await assert.rejects(newApi.checkin(ctx), /Unauthorized/);
  assert.deepEqual(requests, [{ path: '/api/user/sign_in', method: 'POST' }]);
});
