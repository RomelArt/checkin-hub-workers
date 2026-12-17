import { dailySite, dailyPeriod } from '../src/dailySites.js';
import { readStore, writeStore } from '../src/store.js';
import { refreshModelCatalog, runAccount, shouldPoll } from '../src/runner.js';
import { isLoginRewardSite, loginRewardReady } from '../src/newApiProtocol.js';
import { buildPriceLeaders, updatePriceWatchState } from '../src/price-alerts.js';

export function initializeSql(sql) {
  sql.exec('CREATE TABLE IF NOT EXISTS hub_state (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS hub_schedule (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS hub_jobs (sequence INTEGER PRIMARY KEY AUTOINCREMENT, job_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, account_id TEXT, attempts INTEGER NOT NULL DEFAULT 0)');
}
const get = (sql, key, fallback = null) => {
  const rows = sql.exec('SELECT value FROM hub_schedule WHERE key = ?', key).toArray();
  return rows.length ? JSON.parse(rows[0].value) : fallback;
};
const put = (sql, key, value) => sql.exec('INSERT INTO hub_schedule(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
const enqueue = (sql, key, kind, id = null) => sql.exec('INSERT OR IGNORE INTO hub_jobs(job_key, kind, account_id) VALUES (?, ?, ?)', key, kind, id);
export const pendingJobs = sql => Number(sql.exec('SELECT COUNT(*) AS count FROM hub_jobs').toArray()[0].count);
const interval = value => Math.max(30, Number(value) || 30) * 60000;
const canCheckin = account => account.panelType === 'generic' || !isLoginRewardSite(account.baseUrl) || loginRewardReady(account);

// Runs in a synchronous SQLite transaction. Cron retries cannot enqueue the
// same batch twice, and the queue survives DO eviction and Worker redeployment.
export function scheduleJobs(sql, env, timestamp = Date.now()) {
  const now = new Date(timestamp);
  const date = now.toLocaleDateString('sv-SE', { timeZone: env.TZ || 'Asia/Shanghai' });
  const hour = Number(new Intl.DateTimeFormat('en', { hour: 'numeric', hourCycle: 'h23', timeZone: env.TZ || 'Asia/Shanghai' }).format(now));
  const checkinHour = Math.min(23, Math.max(0, Number(env.AUTO_CHECKIN_HOUR ?? 8) || 0));
  const db = readStore();
  const eligible = db.accounts.filter(a => shouldPoll(a, db.pollTags || []));
  if (timestamp >= get(sql, 'nextPollAt', 0)) {
    for (const account of eligible) enqueue(sql, `poll:${timestamp}:${account.id}`, 'poll', account.id);
    put(sql, 'nextPollAt', timestamp + interval(env.POLL_INTERVAL_MINUTES));
  }
  // Independent account markers also cover first authorization after today's batch.
  const beijingHour = new Date(timestamp + 8 * 3600000).getUTCHours();
  const daily = a => a.panelType === 'sub2api' && dailySite(a.baseUrl);
  for (const account of eligible.filter(daily)) {
    const site = daily(account);
    if (beijingHour < site.hour) continue;
    const period = dailyPeriod(site, timestamp);
    const key = 'daily:' + account.id;
    if (get(sql, key, '') >= period) continue;
    enqueue(sql, 'checkin:' + period + ':' + account.id, 'checkin', account.id);
    put(sql, key, period);
  }
  if (hour >= checkinHour && get(sql, 'lastCheckinDate', '') !== date) {
    for (const account of eligible.filter(a => !daily(a) && canCheckin(a))) enqueue(sql, `checkin:${date}:${account.id}`, 'checkin', account.id);
    put(sql, 'lastCheckinDate', date);
  }
  const activePriceBatch = sql.exec("SELECT 1 FROM hub_jobs WHERE kind IN ('price', 'price-finalize') LIMIT 1").toArray().length;
  if (!activePriceBatch && timestamp >= get(sql, 'nextPriceAt', 0)) {
    const candidates = db.accounts.filter(a => a.enabled !== false && (a.models || []).some(m => m.billing === 'call'));
    put(sql, 'priceBatch', { monitored: candidates.length, refreshed: 0, errors: [] });
    for (const account of candidates) enqueue(sql, `price:${timestamp}:${account.id}`, 'price', account.id);
    enqueue(sql, `price-finalize:${timestamp}`, 'price-finalize');
    put(sql, 'nextPriceAt', timestamp + interval(env.PRICE_SCAN_INTERVAL_MINUTES));
  }
  return { pending: pendingJobs(sql), date, hour };
}

export async function processNextJob(sql) {
  const job = sql.exec('SELECT * FROM hub_jobs ORDER BY sequence LIMIT 1').toArray()[0];
  if (!job) return;
  if (job.account_id && !readStore().accounts.some(a => a.id === job.account_id && a.enabled !== false)) {
    sql.exec('DELETE FROM hub_jobs WHERE sequence = ?', job.sequence);
    return;
  }
  try {
    if (job.kind === 'poll' || job.kind === 'checkin') {
      // Recheck tag membership in case the user disabled polling after enqueue.
      const db = readStore();
      const account = db.accounts.find(a => a.id === job.account_id);
      if (shouldPoll(account, db.pollTags || []) && (job.kind !== 'checkin' || canCheckin(account))) await runAccount(job.account_id, job.kind);
    } else if (job.kind === 'price') {
      let failure = null;
      try { await refreshModelCatalog(job.account_id); } catch (error) { failure = error.message; }
      const batch = get(sql, 'priceBatch', { monitored: 0, refreshed: 0, errors: [] });
      if (failure) {
        const account = readStore().accounts.find(a => a.id === job.account_id);
        batch.errors.push({ accountId: job.account_id, accountName: account?.name || '已删除站点', message: failure });
      } else batch.refreshed++;
      put(sql, 'priceBatch', batch);
    } else if (job.kind === 'price-finalize') {
      const db = readStore();
      updatePriceWatchState(db, buildPriceLeaders(db.accounts), new Date());
      const batch = get(sql, 'priceBatch', { monitored: 0, refreshed: 0, errors: [] });
      db.priceWatch.lastScan = { ...batch, failed: batch.errors.length, errors: batch.errors.slice(0, 30) };
      writeStore(db);
    }
    sql.exec('DELETE FROM hub_jobs WHERE sequence = ?', job.sequence);
  } catch (error) {
    // Most upstream failures are already recorded by runAccount. Infrastructure
    // failures get two later retries; a poison job must not block the queue.
    if (job.attempts >= 2) {
      const db = readStore();
      db.runs.unshift({ id: crypto.randomUUID(), accountId: job.account_id || '', action: job.kind, status: 'error', message: `Cloudflare 定时任务失败：${error.message}`, startedAt: new Date().toISOString() });
      db.runs = db.runs.slice(0, 5000);
      writeStore(db);
      sql.exec('DELETE FROM hub_jobs WHERE sequence = ?', job.sequence);
    } else sql.exec('UPDATE hub_jobs SET attempts = attempts + 1 WHERE sequence = ?', job.sequence);
  }
}
