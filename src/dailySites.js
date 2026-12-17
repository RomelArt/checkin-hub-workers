// Only these exact HTTPS origins use the two daily reward protocols.
export const dailySites = [
  { id: 'qingxiang', name: '轻享 AI', origin: 'https://gogo.aiqingxiang.xyz', page: '/check-in', status: '/api/v1/check-in/status', claim: '/api/v1/check-in', reset: 0, hour: 8 },
  { id: 'chatflows', name: 'ChatflowsAI', origin: 'https://ai.chatflowsai.com', page: '/custom/daily-checkin', status: '/api/checkin/status', claim: '/api/checkin', reset: 12, hour: 12 }
];

export function dailySite(base) {
  return dailySites.find(site => base === site.origin || base === site.origin + '/');
}

export function dailyPeriod(site, now = Date.now()) {
  return new Date(Number(now) + (8 - site.reset) * 3600000).toISOString().slice(0, 10);
}

export function needsConnection(a) {
  return a.panelType === 'sub2api' && !!dailySite(a.baseUrl) && (!a.userId || !a.credential);
}

// One-time conversion, without enabling disabled tags, storing a fake user ID
// or treating a historical manual confirmation as an API response.
export function migrateWebCheckins(db) {
  if (!db.webCheckins) return false;
  for (const site of dailySites) {
    const prior = db.webCheckins[site.id];
    if (!prior) continue;
    const matches = db.accounts.filter(a => dailySite(a.baseUrl) === site);
    if (!matches.length) {
      const account = {
        id: crypto.randomUUID(), name: site.name, baseUrl: site.origin,
        adapterId: 'sub2api', panelType: 'sub2api', userId: '', authType: 'bearer',
        authTypeVerified: true, credential: '', enabled: true, refreshMode: 'http',
        tags: ['自动签到'], source: 'web-migration', checkinSupported: null,
        createdAt: new Date().toISOString()
      };
      db.tags = [...new Set([...(db.tags || []), '自动签到'])];
      db.accounts.push(account);
      matches.push(account);
    }
    if (prior.period && matches.length === 1) matches[0].manualPeriod = prior.period;
  }
  db.legacyWebCheckins = db.webCheckins;
  delete db.webCheckins;
  return true;
}
