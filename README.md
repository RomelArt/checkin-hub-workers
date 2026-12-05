# Checkin Hub · Cloudflare 免费版适配

本目录是对 **fox988r/checkin-hub 原项目源码**的实际修改，版本 `1.0.0-cf.1`。

- 原项目：https://github.com/fox988r/checkin-hub
- 基线提交：`1c5f9549abadbf4e37caa527f75549d23f57b58e`
- 上游说明完整保存在 `UPSTREAM_README.md`。
- 不包含此前独立实现的 APIHub 程序、页面、存储或管理 Token 方案。

## 免费方案与保留功能

使用 Cloudflare **Workers Free + SQLite Durable Objects + Static Assets + Cron Triggers**。配置文件会创建数据库绑定和定时任务，不需要购买 VPS、开通 Containers、KV、D1 或 R2。

保留原项目的站点面板、账号编辑、同站点多账号、标签轮询、余额查询、手动/每日签到、日志、浏览器扩展导入、模型与价格、降价提醒、原有统一网关和调用统计。保留原页面布局与配色，只修改 Cloudflare 相关提示。

平台限制：免费 Workers 不运行原项目的服务器 Chromium/VNC，因此服务器浏览器登录与服务器浏览器续期不可用。**本地浏览器扩展导入仍然保留**。普通 HTTP 续期是否成功取决于目标站点；Cloudflare IP 风控、交互验证码、登录态过期等不能保证自动解决。

免费是指在官方免费额度内使用，并非无限资源。仅使用 SQLite 型 Durable Objects；不要将 `new_sqlite_classes` 改成传统 KV 型 `new_classes`。

官方依据：

- Express 支持：https://developers.cloudflare.com/workers/tutorials/deploy-an-express-app/
- Durable Objects 免费计划与额度：https://developers.cloudflare.com/durable-objects/platform/pricing/
- Workers 限制：https://developers.cloudflare.com/workers/platform/limits/

## 方法一：把项目放进 GitHub，再由 Cloudflare 部署

这是网页操作为主的方式。**使用 Workers 项目，不是纯静态 Pages，也不是粘贴单文件的 Hello World 编辑器。**

1. 解压源码 ZIP，打开其中的 `checkin-hub-workers` 文件夹。应能直接看到 `package.json`、`wrangler.jsonc`、`public`、`src`、`cf`。
2. 在自己的 GitHub 中新建一个私人仓库，例如 `my-checkin-hub`。
3. 上传上述文件夹**里面的文件和子文件夹**。确认仓库根目录直接有 `package.json` 和 `wrangler.jsonc`，不要额外套一层文件夹。不要上传 `.dev.vars`、`.env`、`data` 或任何真实凭据。
4. 打开 Cloudflare Dashboard → Workers & Pages → 创建应用 → 导入/连接 Git 仓库，选择刚才的仓库。
5. 配置：
   - 项目类型：Worker。
   - 根目录：仓库根目录。
   - 构建命令：`npm run prepare:cf`。
   - 部署命令：`npx wrangler deploy`。
   - Worker 名称：`checkin-hub-workers`，与 `wrangler.jsonc` 中的 `name` 保持一致；如界面名称不同，修改其中一处使两者一致。
   - Node.js：使用 Node.js 24 LTS。
6. 点击部署。首次部署会创建 SQLite Durable Object 和每 30 分钟一次的 Cron。原来那个 `apihub` Worker 可以暂时保留；此项目默认使用新名称。
7. 部署后进入这个 Worker → 设置 → 变量与机密，新增下面两项，类型都选 **Secret/机密**：

   | 名称 | 内容 |
   | --- | --- |
   | `ADMIN_PASSWORD` | 你自己设定的管理密码，至少 12 位。以后网页登录就填它。 |
   | `APP_SECRET` | 至少 32 位随机字符串。用密码管理器生成并保存，用于加密网站 Cookie/Token 和签署会话。 |

8. 保存并部署这些设置，再打开 Worker 的 `https://…workers.dev` 地址。
9. 输入 `ADMIN_PASSWORD` 登录。若 API 提示缺少 Secret 或 HTTP 503，先检查第 7–8 步。旧版的 `ADMIN_TOKEN` 不是本项目的登录密码，不能代替这两项。
10. 在 Worker 设置的“绑定”中确认存在 `HUB`；在“触发器/Cron”中确认存在 `*/30 * * * *`。它们来自配置文件，一般不需要手动创建。

如果 Cloudflare 提示必须开通付费计划，先停止，核对导入的是本项目的 `wrangler.jsonc`、迁移字段是 `new_sqlite_classes`，且没有另选 Containers 或付费 Browser Rendering。

## 方法二：在电脑上用命令部署

适合电脑已安装 Node.js 24 的情况。在解压目录打开终端：

```powershell
npm ci
npx wrangler login
npm run deploy
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put APP_SECRET
```

每个 `secret put` 会要求输入对应值；不要把真实值写进脚本、聊天或 GitHub。也可以双击 `部署到Cloudflare.cmd` 完成安装、登录和源码部署，之后按窗口提示设置两个 Secret。

首次部署、尚未设置 Secret 时，API 返回 503 是预期行为；页面不会使用原项目的默认 `admin` 密码放行。设置完即可使用。

## 登录后怎样使用

1. 点击“添加站点”，填写原项目表单里的名称、网址、面板类型和登录凭据。
2. New API / One API 类型一般需要网页登录 Cookie 和数字用户 ID。它们不等于用来调用模型的 `sk-…` API Key。也可以安装目录里的 `browser-extension`，在本地浏览器登录目标站点后导入。
3. 保存后先点单个站点的“刷新”，核对余额，再点“签到”查看真实返回。
4. 要让站点**自动**运行：添加一个标签，例如“每日签到”，给账号勾选该标签，然后在“轮询标签”处点亮它。只保存账号而未点亮标签，不会自动执行。
5. 默认每 30 分钟刷新余额；北京时间每天 08:00 后的定时触发将当日签到任务入队。任务逐个执行，可能延后几秒或受平台调度影响。漏过 08:00 时，当天后续触发可补入队。
6. 同一个网站有两个账号时，可以“添加站点”两次，分别填写各自的 Cookie 和用户 ID。**上游浏览器扩展按站点网址匹配已有账号，重复导入可能覆盖同网址账号**；第二个账号建议通过表单单独新增、维护。
7. 导入失效时，在本地浏览器重新登录后更新凭据。需要验证码/风控的站点不能承诺无人值守。

本次沿用原项目的适配器，没有借用此前为四个域名编写的专用规则，也没有拿你的真实账号做签到验证。目标站点是否支持，需要部署后用自己的登录态验证。

## 配置与数据

- 非机密变量在 `wrangler.jsonc` 的 `vars` 中；默认时区 `Asia/Shanghai`、签到小时 `8`、余额和价格间隔 `30` 分钟。
- Cron 为每 30 分钟，间隔变量最小按 30 分钟处理；不要只把变量改成 5 就认为每 5 分钟执行。
- 上游网关使用独立的可选 `GATEWAY_API_KEY` Secret；不设置时，网关 API 拒绝访问。仅需签到/余额时不用设置它。
- 可选通知保留原来的 `NOTIFY_WEBHOOK_URL`；不设置就不发送外部通知。
- 数据保存在 `HUB` 中名为 `main` 的 SQLite Durable Object。更新代码不会清空数据；删除数据库命名空间、改对象名称或改绑新数据库可能丢失访问。
- **长期保管 `APP_SECRET`。** 随意更换后，原来保存的加密凭据将无法解密，需要重新填写。不要为了重新部署而重新生成它。
- 本地调试：将 `.dev.vars.example` 复制为 `.dev.vars`，换成自己的测试值，再运行 `npm run dev`。本地数据与云端数据分离；自动任务以已部署的 Cron 为准。

## 改动与验证

- 原有 Express 路由提取为 `createApp()`，使用 Cloudflare 官方 Node HTTP 兼容层运行。
- 原有同步 store 接口保留，云端后端改成 SQLite；保留 AES-256-GCM 格式，JSON 分块事务写入以避免单行过大。
- 原来的进程定时器改成 Cron → 持久任务队列 → DO alarms，按账号拆分执行；每日标记和队列均写入 SQLite。
- 声明式适配器在构建时从原目录打包，不依赖云端持久文件系统。
- 保留上游测试；增加真实 workerd/Miniflare 运行时测试和存储测试。测试中的网站请求使用 HTTP/DNS 夹具，不代表目标网站实测。
- 原 `Dockerfile`、`start-container.sh` 和 `.env.example` 仅保留作上游参考与测试依据，不作为本适配包的部署入口；本包请使用 `wrangler.jsonc`。

```powershell
npm ci
npm test
```

实际验证结果见 `验证记录.md`。未登录你的 Cloudflare 执行部署，也未宣称真实账号签到成功。

原仓库未提供明确的 LICENSE，本适配包不擅自增加上游许可证；保留来源和上游说明。对外发布、分发请遵从原作者授权。
