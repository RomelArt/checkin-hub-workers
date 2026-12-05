# 林夕 Sub2API 公开协议证据

采集：2026-12-05 Asia/Shanghai。只读、无认证 GET；未读取或输出任何账号密钥。

- 当前根页面标题为「林夕」公益站 - AI API Gateway；Vue 前端，入口 `/assets/index-C__uuYmD.js`。来源链接 `https://github.com/Wei-Shaw/sub2api`；`sub2api_locale`、`sub2api-auth-token-refresh` 等标识。本站有免费余额/签到扩展，不能用上游原版替代全部本站行为。
- 公开 GET `/api/status`、`/api/user/self`、`/api/user/checkin` 都是 404 text/plain，单次 0.2–3.3 秒。此站并非 New API。
- `/api/v1/settings/public` 是 200 JSON `{code:0,message:"success",data:{site_name,...}}`；`/api/v1/auth/me`、`/api/v1/check-in/status` 未认证返回 401 `{code:"UNAUTHORIZED",message:"Authorization header is required"}`。
- 前端 Axios baseURL `/api/v1`；成功 envelope 严格 `code === 0` 后用 `data`。失败 code 可能字符串。所有请求 Bearer 来自 localStorage `auth_token`，用户缓存 `auth_user`；`refresh_token` 是独立续期凭据，不是 access token。
- GET `/auth/me` 发 `X-User-UI-Request: 1`；GET 附 timezone。上游 User / CurrentUserResponse 是展开的用户对象（不是 data.user）：`id:number, username:string, email:string, balance:number, status,...`。上游 `auth_handler.go` GET current user response.Success(UserResponse{userProfileResponse,...run_mode})。本站 auth/me 是否含 `free_balance` 尚未用真实认证接口验证；本站签到状态明确含该字段。
- GET `/check-in/status`：前端使用 `enabled, checked_in_today, turnstile_required, turnstile_site_key, check_in_date, current_streak, total_check_in_days, total_free_reward, total_paid_reward, free_balance, balance`。
- `free_balance` 是免费美元余额，`balance` 是付费美元余额；无需 New API quota 换算。
- POST `/check-in`，JSON `{turnstile_token: token || ""}`。扫描只读 GET。UI 在 disabled、不启用、已签到时不提交；`turnstile_required` 且无验证 token 时停止。
- POST 成功 envelope 内 `already_checked_in === true` 显示已经签到，否则显示 `reward_amount`（`today_pool || "free"` 区分奖励池）。返回对象替换整个状态对象，再 GET auth/me 更新用户缓存。实现宜还检查 `checked_in_today === true`，避免不明确响应误报成功。
- token 有 expires_in 秒数、token_expires_at 毫秒缓存。前端在过期前 120 秒或请求收到 401 后用 POST `/auth/refresh` `{refresh_token}` 更新 auth_token、refresh_token、expires_in；带同用户及旧 refresh token 一致性保护。未确认本站具体 token 有效期；本次不实现云端 refresh，不应宣称 access token 永久有效。

## 本地证据

- `root.html`：公开 HTML/config
- `frontend.js`：站点实际入口 bundle
- `CheckInView.js`：实际签到页 bundle
- `public-probe.json`：公开 GET 状态/时延/短 body
- `api_v1_settings_public.txt`：完整公开设置
- `upstream/frontend_src_types_index.ts`：User 第 66 行、AuthResponse 第 294 行、CurrentUserResponse 第 302 行
- `upstream/backend_internal_handler_auth_handler.go`：GetCurrentUser 第 422 行

上游来源：https://raw.githubusercontent.com/Wei-Shaw/sub2api/main/frontend/src/types/index.ts 与 backend/internal/handler/auth_handler.go；采集时 main 内容，仅用于补充基础 schema。
