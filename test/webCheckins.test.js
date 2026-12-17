import test from 'node:test';
import assert from 'node:assert/strict';
import { webCheckins, updateWebCheckin } from '../src/webCheckins.js';
const noon = Date.parse('2026-12-17T04:00:00Z');
const db = () => ({ accounts: [{ id:'keep' }], runs:[], tags:['keep'] });

test('Beijing noon and midnight are separate boundaries', () => {
  const [q, c] = webCheckins({}, noon - 1);
  assert.equal(c.period,'2026-12-16');
  assert.equal(c.resetAt,noon);
  assert.equal(q.period,'2026-12-17');
  assert.equal(q.resetAt,noon + 43200000);
  assert.equal(webCheckins({}, noon)[1].period,'2026-12-17');
  assert.equal(webCheckins({}, noon+43200000)[0].period,'2026-12-18');
});

test('old forms cannot confirm a new period and join is idempotent', () => {
  const d = db();
  const act = (action, time) => updateWebCheckin(d,'chatflows',action,'2026-12-16',time);
  assert.equal(act('confirm',noon-1),409);
  for (const action of ['join','confirm','join']) assert.equal(act(action,noon-1),200);
  assert.ok(webCheckins(d,noon-1)[1].confirmed);
  assert.equal(act('confirm',noon),409);
  assert.equal(webCheckins(d,noon)[1].confirmed,false);
  assert.equal(webCheckins(d,noon)[1].joined,true);
  assert.equal(act('leave',noon),200);
  assert.deepEqual(d,{...db(),webCheckins:{}});
});

test('collection ignores arbitrary destinations and supports undo', () => {
  const d = db();
  for (const id of ['__proto__', 'other', 'https://example.org']) assert.equal(updateWebCheckin(d,id,'join'),404);
  assert.deepEqual(d,db());
  for (const action of ['join','confirm','undo']) assert.equal(updateWebCheckin(d,'qingxiang',action,'2026-12-17',noon),200);
  assert.deepEqual(d.webCheckins,{ qingxiang:{} });
});
