import { mutateStore } from './store.js';

// The web collection stores only a site ID and the last confirmed period.
// Never pass these entries to the API account runner or login flow.
const sites = [
  { id: 'qingxiang', name: '轻享 AI', url: 'https://gogo.aiqingxiang.xyz/check-in', hour: 0 },
  { id: 'chatflows', name: 'ChatflowsAI', url: 'https://ai.chatflowsai.com/custom/daily-checkin', hour: 12 }
];

export function webCheckins(db, now = Date.now()) {
  return sites.map(site => {
    const offset = (8 - site.hour) * 3600000;
    const period = new Date(now + offset).toISOString().slice(0, 10);
    const resetAt = Date.parse(period) + 86400000 - offset;
    const record = db.webCheckins?.[site.id];
    return { ...site, period, resetAt, joined: !!record, confirmed: record?.period === period };
  });
}

export function updateWebCheckin(db, id, action, period, now = Date.now()) {
  const site = webCheckins(db, now).find(s => s.id === id);
  if (!site) return 404;
  if (action === 'join') {
    db.webCheckins ??= {};
    db.webCheckins[id] ??= {};
  } else if (action === 'leave') {
    if (db.webCheckins) delete db.webCheckins[id];
  } else if (action === 'confirm' || action === 'undo') {
    if (!site.joined || site.period !== period) return 409;
    db.webCheckins[id] = action === 'confirm' ? { period } : {};
  } else return 400;
  return 200;
}

export function installWebCheckins(app, auth) {
  app.post('/api/web-checkins/:id', auth, (req, res) => {
    if (!req.is('application/json')) return res.sendStatus(415);
    const { action, period } = req.body || {};
    const status = mutateStore(db => updateWebCheckin(db, req.params.id, action, period));
    if (status !== 200) return res.status(status).json({ error: status === 409 ? '周期或合集已更新，请刷新后核对原站。' : '无效的签到站点或操作' });
    res.json({ ok: true });
  });
}
