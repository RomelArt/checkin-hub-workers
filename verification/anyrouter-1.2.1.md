# AnyRouter 1.2.1 验证记录

日期：2026-12-05（Asia/Shanghai）。服务版本 1.2.1-cf.1，扩展版本 1.2.1。

## 公开协议证据

- 实际站点 https://anyrouter.top/api/status 无账号凭据 GET，经已知静态 ESA 握手后 HTTP 200 JSON：checkin_enabled=true、turnstile_check=false、version=v1.0.0-rc.52。
- 当前公开 index.4ee1b1227c.js 引用 77302.86c8b6dc43.js；该模块调用 GET /api/user/checkin?month=… 与 POST /api/user/checkin。此前 /api/user/sign_in 特例已移除。
- 当前公开前端 auth store 把 accessToken 保存在内存；刷新接口 POST /api/user/auth/refresh 使用浏览器会话自动续期。旧 localStorage 扫描不再能取得它。
- 安全与访问页面明确提供脚本用访问令牌（PAT）。上游权限映射：GET /self 为 profile:read；GET /checkin 为 wallet:read；POST /checkin 为 wallet:write。实际站点是否接受所建令牌仍需真实验证。
- 未测得该站点网页登录令牌的精确有效期，不以源码上游默认值推断实际站点寿命。

## 实现

- 服务与扩展均使用标准 /api/user/checkin；扩展探测全程 GET。
- AnyRouter 签到前 GET /self 校验用户 ID 和余额结构；失败说明尚未提交签到。只有身份核验通过后发送一次 POST，无其他路径写请求回退。
- 区分预检401和实际POST401，认证错误不回显响应正文。
- 扩展 exact HTTPS origin 提示访问令牌；1.2.0 已有手动填写入口，用户不必为更新凭据重装。

## 验证结果与边界

- 定向回归：路由/认证/AgentRouter 36项，扩展75项通过。
- 完整 npm test 退出码0：261项Node测试、6项存储、Wrangler dry-run构建、62项原Workers、28项AgentRouter、28项Sub2API全部通过。另一次只读审查未发现阻断问题。
- 当前真实账号：网页登录正常，旧积分台Bearer失效。尚未创建访问令牌、更新真实凭据或执行真实签到；不能把夹具测试视为真实签到成功。
- 标准GET返回的stats今日状态尚未解析，现有适配器checkedToday仍为null；签到已完成由POST响应识别，不新增写请求重试。
- 保留用户Worker名api。发布、云端health版本稍后据实补全。
