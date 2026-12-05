// AnyRouter uses a distinct check-in route. Restrict this compatibility rule to
// its exact public hostname; arbitrary imported sites keep the New API route.
export function newApiCheckinPath(baseUrl) {
  try {
    if (new URL(baseUrl).hostname === 'anyrouter.top') return '/api/user/sign_in';
  } catch {}
  return '/api/user/checkin';
}
