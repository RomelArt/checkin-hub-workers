// AnyRouter uses a distinct check-in route. Restrict this compatibility rule to
// its exact public hostname; arbitrary imported sites keep the New API route.
export function isLoginRewardSite(baseUrl) {
  try {
    const url = new URL(baseUrl);
    return url.origin === 'https://ps.air-outer.com' && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
  } catch { return false; }
}

export function loginRewardReady(account) {
  return Boolean(account && account.panelType !== 'generic' && isLoginRewardSite(account.baseUrl)
    && account.loginRewardEnabled === true && typeof account.loginUsername === 'string' && account.loginUsername.trim()
    && typeof account.loginPassword === 'string' && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(account.loginPassword));
}

export function newApiCheckinPath(baseUrl) {
  if (isLoginRewardSite(baseUrl)) throw new Error('该站点通过重新登录领取每日奖励，不支持普通签到接口');
  try {
    if (new URL(baseUrl).hostname === 'anyrouter.top') return '/api/user/sign_in';
  } catch {}
  return '/api/user/checkin';
}
