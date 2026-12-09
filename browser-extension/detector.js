// 站点识别与去重的纯函数模块：不依赖任何浏览器 API，可在 Node 测试中直接 import。

const NUMERIC_ID = /^\d{1,20}$/;

export function dedupeOrigins(tabs, hubUrl = '') {
  let hubOrigin = '';
  try { hubOrigin = new URL(hubUrl).origin; } catch {}
  const seen = new Map();
  const skipped = [];
  for (const tab of tabs || []) {
    let url;
    try { url = new URL(tab.url || ''); } catch { if (tab.url) skipped.push(tab.url); continue; }
    if (!/^https?:$/.test(url.protocol)) { skipped.push(tab.url); continue; }
    const origin = url.origin;
    if (!origin || origin === hubOrigin) { skipped.push(tab.url); continue; }
    if (!seen.has(origin)) seen.set(origin, { origin, tabId: tab.id, url: tab.url });
  }
  return { targets: [...seen.values()], skipped };
}

export function pickUserIdCandidates(storage) {
  const found = [];
  const scan = entries => {
    for (const [key, value] of entries || []) {
      if (typeof value !== 'string') continue;
      if (NUMERIC_ID.test(value) && /user|uid|account/i.test(key)) found.push(value);
      if (/user|account/i.test(key) && value.startsWith('{')) {
        try {
          const obj = JSON.parse(value);
          for (const field of ['id', 'user_id', 'userId', 'ID', 'Id']) {
            const candidate = obj?.[field];
            if ((typeof candidate === 'number' || typeof candidate === 'string') && NUMERIC_ID.test(String(candidate))) found.push(String(candidate));
          }
        } catch {}
      }
    }
  };
  scan(storage?.localStorage);
  scan(storage?.sessionStorage);
  return [...new Set(found)].slice(0, 5);
}

function isPanelStatus(status) {
  if (!status || status.status !== 200 || !status.data || typeof status.data !== 'object') return false;
  const data = status.data.data;
  return Boolean(data && typeof data === 'object' && ['system_name', 'version', 'start_time', 'quota_per_unit'].some(key => key in data));
}

function findConfig(data, names) {
  if (!data || typeof data !== 'object') return undefined;
  for (const name of names) if (data[name] !== undefined) return data[name];
  for (const value of Object.values(data)) {
    const found = findConfig(value, names);
    if (found !== undefined) return found;
  }
}

export function formatBalance(quota, statusData) {
  const amount = Number(quota);
  if (!Number.isFinite(amount)) return '—';
  const perUnit = Number(findConfig(statusData, ['quota_per_unit', 'quotaPerUnit', 'QuotaPerUnit'])) || 500000;
  const displayType = String(findConfig(statusData, ['quota_display_type', 'quotaDisplayType']) || 'USD').toUpperCase();
  const usd = amount / perUnit;
  if (displayType === 'CNY') return `¥${(usd * (Number(findConfig(statusData, ['usd_exchange_rate', 'usdExchangeRate'])) || 7.2)).toFixed(2)}`;
  return `$${usd.toFixed(2)}`;
}

export function cleanSiteName(title = '', origin = '') {
  const cleaned = String(title).replace(/\s*[-–|·]\s*(New API|One API|New-API|Veloera|VoAPI).*$/i, '').trim();
  if (cleaned) return cleaned.slice(0, 40);
  try { return new URL(origin).hostname; } catch { return origin; }
}

export function readCheckinSupport(checkinProbe, statusData) {
  const hint = JSON.stringify(statusData || {}).match(/"(checkin[_-]?enabled|checkinEnabled|sign[_-]?in[_-]?enabled)"\s*:\s*(true|1)/i);
  if (hint) return true;
  if (!checkinProbe) return null;
  if (checkinProbe.responseType === 'html' || checkinProbe.verificationRequired) return null;
  if (checkinProbe.status === 200 && checkinProbe.data && typeof checkinProbe.data === 'object') {
    if (checkinProbe.data.success === false && checkinProbe.data.message && !/未登录|登录/i.test(checkinProbe.data.message)) return true;
    return true;
  }
  if ([401, 403, 405].includes(checkinProbe.status)) return true;
  return null;
}

function detectSub2api(probe, result) {
  result.panelType = 'sub2api';
  result.adapterId = 'sub2api';
  result.adapter = 'Sub2API Adapter';
  const self = probe.self;
  const user = self?.data?.data;
  const isAmount = value => (typeof value === 'number' || typeof value === 'string' && value.trim() !== '') && Number.isFinite(Number(value));
  const message = typeof self?.data?.message === 'string' ? self.data.message.slice(0, 240) : '';
  if (self?.responseType === 'html' || self?.verificationRequired) {
    result.status = 'verification-required';
    result.error = `Sub2API 账号接口返回网页（HTTP ${self.status}），请先在目标网页完成访问验证后重新扫描`;
    return result;
  }
  if (self?.status !== 200 || self?.data?.code !== 0 || !NUMERIC_ID.test(String(user?.id ?? '')) || !isAmount(user?.balance)) {
    result.status = [401, 403].includes(self?.status) || [401, 403, 'UNAUTHORIZED', 'FORBIDDEN'].includes(self?.data?.code) ? 'unauthenticated' : 'error';
    result.error = `读取 Sub2API 账号失败（/api/v1/auth/me）：${self?.error || message || `HTTP ${self?.status ?? 0}，未返回有效用户 ID 和余额`}`;
    return result;
  }
  result.status = 'ok';
  result.loggedIn = true;
  result.importable = true;
  result.userId = String(user.id);
  const checkin = probe.checkin?.status === 200 && probe.checkin?.data?.code === 0 ? probe.checkin.data.data : null;
  const freeBalance = isAmount(user.free_balance) ? user.free_balance : checkin?.free_balance;
  result.balance = isAmount(freeBalance)
    ? `免费 $${Number(freeBalance).toFixed(2)} · 付费 $${Number(user.balance).toFixed(2)}`
    : `$${Number(user.balance).toFixed(2)}`;
  const xingchi = probe.origin === 'https://xingchiapi.com';
  const checkedToday = xingchi ? checkin?.claimed_today : checkin?.checked_in_today;
  if (checkin?.enabled === false) result.checkinSupported = false;
  else if (checkin?.enabled === true && (!xingchi || typeof checkedToday === 'boolean')) result.checkinSupported = true;
  result.checkedToday = typeof checkedToday === 'boolean' ? checkedToday : null;
  result.checkinNeedsVerification = checkin?.turnstile_required === true;
  return result;
}

export function detectSite(probe) {
  const loginReward = probe.origin === 'https://ps.air-outer.com';
  const result = {
    origin: probe.origin, name: cleanSiteName(probe.title, probe.origin),
    panelType: 'unsupported', adapter: '', loggedIn: false, userId: probe.userId || '',
    balance: null, checkinMode: loginReward ? 'login' : 'endpoint', checkinSupported: loginReward ? false : null, status: 'unsupported', error: '', importable: false,
    discovery: probe.discovery || null
  };
  if (probe.protocol === 'sub2api') return detectSub2api(probe, result);
  const statusIsPanel = isPanelStatus(probe.status);
  const selfData = probe.self?.data?.data;
  const selfIsUser = probe.self?.status === 200 && probe.self?.data?.success !== false && probe.self?.data?.ok !== false
    && selfData && typeof selfData === 'object' && (selfData.id !== undefined || selfData.quota !== undefined || selfData.username !== undefined);
  const rawMessage = probe.self?.data?.message ?? probe.self?.data?.msg ?? probe.self?.data?.error?.message ?? probe.self?.data?.error;
  const selfMessage = typeof rawMessage === 'string' ? rawMessage.slice(0, 240) : '';
  if (!selfIsUser && (probe.self?.responseType === 'html' || probe.self?.verificationRequired)) {
    if (statusIsPanel) { result.panelType = 'newapi'; result.adapter = 'New API Adapter'; }
    result.status = 'verification-required';
    result.error = `账号接口返回网页（HTTP ${probe.self.status}），本次无法确认登录状态。请先在目标网页完成访问验证；这不等于浏览器已退出登录。`;
    return result;
  }
  if (!statusIsPanel && !selfIsUser) {
    const discovery = probe.discovery;
    if (discovery && (discovery.possibleCheckinEndpoints?.length || discovery.possibleBalanceEndpoints?.length)) {
      result.status = 'unknown-site';
      result.error = '未识别适配器；发现疑似可适配的接口，需要人工确认或编写适配器（未执行任何写操作）';
      return result;
    }
    result.status = 'unsupported';
    result.error = '未发现 New API / One API 特征（/api/status 与 /api/user/self 均不可识别）';
    return result;
  }
  result.panelType = 'newapi';
  result.adapter = 'New API Adapter';
  if (!selfIsUser) {
    if (/new[-_ ]?api[-_ ]?user|用户\s*ID|用户标识|user[-_ ]?id/i.test(selfMessage)) {
      result.status = 'missing-user-id';
      result.error = `账号接口要求核对用户 ID（HTTP ${probe.self.status}）：${selfMessage}`;
    } else if ([401, 403].includes(probe.self?.status) || /未登录|登录已?失效|unauthorized|not\s+logged\s+in/i.test(selfMessage)) {
      const triedCandidates = Boolean(probe.candidates?.length);
      const anyRouter = probe.origin === 'https://anyrouter.top';
      result.status = anyRouter || triedCandidates ? 'unauthenticated' : 'missing-user-id';
      result.error = anyRouter
        ? `AnyRouter 账号接口未授权（HTTP ${probe.self.status}）。新版网页登录令牌仅保存在页面内存中，并会自动续期。请到 AnyRouter「安全与访问 → 访问令牌」创建用于积分台的访问令牌，或核对已有令牌的有效期和权限；将访问令牌填入下方 Authorization，点击验证后再加入积分台。接口未授权不能单独证明网页已退出登录。`
        : triedCandidates
        ? `账号接口未授权（HTTP ${probe.self.status}）${selfMessage ? `：${selfMessage}` : '：请核对用户 ID 与当前网页会话。接口未授权不能单独证明网页登录已过期。'}`
        : `未自动找到用户 ID，请补填后交由积分台验证${selfMessage ? `；接口返回：${selfMessage}` : ''}`;
    } else {
      result.status = 'error';
      result.error = `读取用户信息失败：${selfMessage || probe.self?.error || `HTTP ${probe.self?.status}`}`;
    }
    result.checkinSupported = loginReward ? false : readCheckinSupport(probe.checkin, probe.status?.data);
    return result;
  }
  result.loggedIn = true;
  result.status = 'ok';
  if (NUMERIC_ID.test(String(selfData.id ?? ''))) result.userId = String(selfData.id);
  if (!result.userId) {
    result.status = 'missing-user-id';
    result.importable = false;
  } else {
    result.importable = true;
  }
  result.balance = formatBalance(selfData.quota, probe.status?.data);
  result.checkinSupported = loginReward ? false : readCheckinSupport(probe.checkin, probe.status?.data);
  return result;
}

export function describeSite(site) {
  const panelLabel = site.adapter || (site.panelType === 'newapi' ? 'New API Adapter' : '未知站点');
  const checkin = site.checkinMode === 'login' ? '每日登录奖励 · 需在积分台配置账号密码' : site.checkinSupported === true ? `${site.checkedToday === true ? '今日已签到' : '可签到'}${site.checkinNeedsVerification ? ' · 需要网页验证码' : ''}` : site.checkinSupported === null ? '签到接口未确认' : '不可签到';
  const balance = site.balance ? ` · 余额 ${site.balance}` : '';
  if (site.status === 'ok') return `${panelLabel} · 已登录 · ${checkin}${balance}`;
  if (site.status === 'missing-user-id') return `${panelLabel} · 未自动找到用户 ID 或需要核对，请补填后验证`;
  if (site.status === 'unauthenticated') return `${panelLabel} · 接口未授权，网页登录状态尚未确认`;
  if (site.status === 'verification-required') return `${panelLabel} · 接口返回网页，登录状态尚未确认`;
  if (site.status === 'unknown-site') {
    const found = site.discovery || {};
    const parts = [];
    if (found.possibleCheckinEndpoints?.length) parts.push(`疑似签到接口 ${found.possibleCheckinEndpoints.map(x => x.path).join('、')}`);
    if (found.possibleBalanceEndpoints?.length) parts.push(`疑似余额接口 ${found.possibleBalanceEndpoints.map(x => x.path).join('、')}`);
    if (found.possibleUserEndpoints?.length) parts.push(`疑似用户接口 ${found.possibleUserEndpoints.map(x => x.path).join('、')}`);
    return `Unknown Site · ${parts.length ? parts.join('；') + '；需要人工确认/添加适配器' : '未发现可适配接口'}（探测只读，未执行写操作）`;
  }
  if (site.status === 'error') return `${panelLabel} · 探测失败：${site.error}`;
  return '非支持站点';
}

export function summarizeScan(targets) {
  return {
    total: targets.length,
    supported: targets.filter(site => ['newapi', 'sub2api'].includes(site.panelType)).length,
    importable: targets.filter(site => site.importable).length
  };
}
