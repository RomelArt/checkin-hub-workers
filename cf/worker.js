import { DurableObject } from 'cloudflare:workers';
import { httpServerHandler } from 'cloudflare:node';
import { createServer } from 'node:http';
import { createApp } from '../src/server.js';
import { withRuntime } from './context.js';
import { initializeSql, scheduleJobs, processNextJob, pendingJobs } from './scheduler.js';

function configurationError(env) {
  if (!env.ADMIN_PASSWORD || String(env.ADMIN_PASSWORD).length < 12) return '请设置至少 12 位的 ADMIN_PASSWORD Secret。';
  if (!env.APP_SECRET || String(env.APP_SECRET).length < 32) return '请设置至少 32 位的 APP_SECRET Secret，并长期保管，勿随意更换。';
  return null;
}
function getHub(env) { return env.HUB.getByName('main'); }
let sharedHandler;
function expressHandler(env) {
  // One Node server per isolate, rather than leaking a listening server each
  // time a DO is evicted and reconstructed. SQLite is scoped through ALS.
  if (!sharedHandler) sharedHandler = httpServerHandler(createServer(createApp({ password: String(env.ADMIN_PASSWORD || ''), sessionSecret: String(env.APP_SECRET || '') })));
  return sharedHandler;
}

export class CheckinHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.runtime = { sql: ctx.storage.sql, env, waitUntil: p => ctx.waitUntil(p), transactionSync: fn => ctx.storage.transactionSync(fn) };
    initializeSql(this.runtime.sql);
    this.handler = expressHandler(env);
  }
  async fetch(request) {
    const error = configurationError(this.env);
    if (error) return Response.json({ error }, { status: 503 });
    return withRuntime(this.runtime, () => this.handler.fetch(request, this.env, this.ctx));
  }
  async tick(timestamp) {
    const error = configurationError(this.env);
    if (error) throw new Error(error);
    const result = withRuntime(this.runtime, () => this.ctx.storage.transactionSync(() => scheduleJobs(this.runtime.sql, this.env, timestamp)));
    if (result.pending && await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 1000);
    return result;
  }
  async alarm() {
    if (configurationError(this.env)) {
      await this.ctx.storage.setAlarm(Date.now() + 3600000);
      return;
    }
    // A durable alarm, unlike setInterval, does not keep the object awake.
    await this.ctx.storage.setAlarm(Date.now() + 60000);
    await withRuntime(this.runtime, () => processNextJob(this.runtime.sql));
    if (pendingJobs(this.runtime.sql)) await this.ctx.storage.setAlarm(Date.now() + 1000);
    else await this.ctx.storage.deleteAlarm();
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (!/^\/(?:api(?:\/|$)|v1(?:\/|$)|health$|browser(?:\/|$))/.test(path)) return env.ASSETS.fetch(request);
    const error = configurationError(env);
    if (error) return Response.json({ error }, { status: 503 });
    return getHub(env).fetch(request);
  },
  async scheduled(controller, env, ctx) {
    // Heavy work runs in the SQLite DO, not in the Free Worker's 10 ms budget.
    ctx.waitUntil(getHub(env).tick(controller.scheduledTime));
  }
};
