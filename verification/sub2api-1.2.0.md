# Sub2API / 林夕修复 1.2.0

日期：2026-12-05，Asia/Shanghai。服务 1.2.0-cf.1，扩展 1.2.0。

## 发现与修改

林夕 k40.shengqainbang.cn 是 Sub2API fork。公开 GET 实测旧 /api/status、/api/user/self、/api/user/checkin 返回404；站点前端使用 /api/v1，严格 code===0。扩展原先多轮错误路径探测导致扫描超时。

扩展在明确 Sub2API 信号下直接验证 auth/me + check-in/status，验证实际数字ID和美元余额，不用缓存冒充登录成功。服务端独立适配器核对真实身份，加密保存 Bearer，并分别显示免费/付费余额。已签到跳过POST，Turnstile或不明确状态阻止写入；签到只发送一次POST，只有明确今日签到/已签到标志才记录成功。导入不获取或上传 Sub2API Cookie、refresh token。

## 验证

- Node：255/255，通过；最初新增导入测试继承前面测试关闭自动标签的设置，测试隔离修正后全通过，产品代码无需修正。
- SQLite：6/6，通过。
- Wrangler production bundle dry-run：通过。
- Workers：原有 62、AgentRouter 登录奖励 28、Sub2API 28，全部通过。
- 最后新增的 Sub2API 令牌过期提示，单项导入测试通过。
- 用户现有浏览器页面：可见已登录、今日已签到、免费/付费余额。未读取用户令牌；未用用户账号提交签到。
- 新版扫描、导入和签到功能以实际源码驱动的夹具测试确认，真实账号导入/云端领奖仍待用户升级扩展后验证。

## 限制

登录 access token 会过期，本站实际有效期未认证验证。本版不导入旋转 refresh token，过期需重新登录站点并导入。不保证长期无需续期自动签到。其他 Sub2API 部署不一定含签到功能或免费余额。

公开协议来源详见 sub2api-public-evidence.md。详细测试日志为本目录 sub2api-1.2.0-*.txt。
