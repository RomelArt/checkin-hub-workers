# Checkin Hub · Cloudflare 免费版适配

本目录是对 **fox988r/checkin-hub 原项目源码**的实际修改，版本 `1.4.0-cf.1`。

## 1.4.0-cf.1 / 扩展 1.4.0 · 统一自动签到

轻享 AI 和 ChatflowsAI 与其他账号共用站点卡片、标签、批量操作和运行日志。登录积分台后，原来加入过的两站会自动迁移，保留手动确认的日期。待连接账号不会参加批量或定时任务。

分别在卡片点击「连接自动签到」，使用对应站点的邮箱和密码登录一次。密码不落库，积分台加密保存独立会话。确认「自动签到」标签已点亮。按北京时间，轻享 AI 零点重置，08:00 起执行，ChatflowsAI 中午重置，12:00 起执行。每半小时检查一次队列，原站已签到时跳过领取。

- 原项目：https://github.com/fox988r/checkin-hub
- 基线提交：`1c5f9549abadbf4e37caa527f75549d23f57b58e`
- 上游说明完整保存在 `UPSTREAM_README.md`。
- 不包含此前独立实现的 APIHub 程序、页面、存储或管理 Token 方案。

## 1.2.3-cf.1 / 扩展 1.2.2 · 星驰 API 公益站

- 扩展在 `/api/status` 返回 404 时，用站点公开设置识别 Sub2API，再通过 `/api/v1/auth/me` 验证已登录账号。
- 星驰通过仪表盘的 `/api/v1/user/checkin` 读取今日签到状态和提交签到。扫描和导入只读。积分台在身份和状态验证通过后最多提交一次，站点确认已领取时才记录成功。
- 重新加载扩展 1.2.2，回到已登录的星驰页面，点「扫描当前站点」。勾选星驰后点「加入积分台」。积分台开启「浏览器导入后自动加入签到队列」且验证签到可用时，账号会加入每日任务。

## 1.2.2-cf.1 · 签到登录续期

- **林夕** · 打开现有账号卡片的「林夕续期设置」，用同一账号的邮箱和密码登录一次。密码仅用于这次登录，积分台加密保存该独立会话并按站点返回的期限续期。设置完成后点一次「签到」，之后按账号现有的轮询标签执行。若原站要求验证码、双因素验证或确认协议，请在原站处理。
- **AnyRouter** · 在站点「安全与访问 → 访问令牌」创建脚本令牌，开启「个人资料 → 查看」与「钱包 → 编辑」。在积分台编辑现有账号，把认证方式设为 Bearer Token，将令牌填入「登录凭据」。保存后先「刷新」确认账号身份，再点「签到」。钱包查看权限用于单独读取签到状态。
- 当前入口为 [站点积分台](https://api.donsfables.workers.dev/)。

## 1.2.1-cf.1 / 扩展 1.2.1

修复新版 AnyRouter 的签到地址与认证指引：公开配置确认签到已开启，当前前端调用 `/api/user/checkin`；服务端和扩展统一采用该地址，移除旧 `/api/user/sign_in` 特例。签到前核验账号身份，只发送一次 POST，失败不切换地址重试。

- 新版网页登录令牌存于内存并自动续期，旧令牌不能作为持久凭据。请在「安全与访问 → 访问令牌」创建供脚本使用的令牌，配置个人资料查看、钱包查看及编辑权限，然后在扩展中验证并导入；不要在聊天中发送令牌。
- 401 会明确区分「签到前身份验证失败，尚未提交签到」和「签到请求被拒绝」，不回显上游认证响应中的敏感内容。
- 扩展 1.2.0 已支持手动粘贴访问令牌，其旧按钮名为「验证网页登录」。扩展 1.2.1 更新为访问令牌文案，并修正只读签到探测路径。更新凭据无需先重装扩展。
- 测试和真实账号结果分别记录于 `verification/anyrouter-1.2.1.md`。真实签到还需要有效令牌，并受站点权限和云端访问条件影响。
- 保留用户的 Worker 名称 `api`，服务入口为 https://api.donsfables.workers.dev/。

## 上次更新：1.2.0-cf.1 / 扩展 1.2.0

修复「林夕」公益站 `k40.shengqainbang.cn` 扫描超时：该站使用 Sub2API，原先的 New API 接口返回 404。新增独立适配器，扩展直接验证 `/api/v1/auth/me` 的 Bearer 登录身份，再只读查询 `/api/v1/check-in/status`。

- 免费、付费余额分别以美元显示；不使用 New API 的 500000 倍换算。
- 导入和余额刷新只发送 GET；核对真实用户 ID 后加密保存登录令牌。同站不同账号各自保存。
- 自动签到沿用每日任务：先验证身份和今日状态；已签到不重复 POST；需要 Turnstile 或状态不明确时停止并提示。只确认真实成功标志，写请求不重试。
- 扩展不读取或上传 Sub2API 的 Cookie、refresh token。登录令牌过期时，需要重新登录网站并再次导入；本版不保证无需续期的长期无人值守签到。
- 请将扩展更新到 **1.2.0**，配套云端 `/health` 应为 **1.2.0-cf.1**。源码证据及验证边界见 `verification/sub2api-1.2.0.md`。

## 上次更新：1.1.0-cf.1 / 扩展 1.1.0

`ps.air-outer.com` 通过重新登录发放每日奖励，不使用普通签到接口。本版提供用户名密码登录领奖，两个账号分别保存设置与会话。

1. 在积分台分别编辑两个账号，填写对应的“站点用户名”和“站点登录密码”，勾选“启用每日重新登录领奖”后保存。
2. 保存后自动加入“自动签到”标签和每日任务；默认北京时间每天 08:00 起，由半小时 Cron 触发执行。移除轮询标签、停用账号或关闭登录领奖开关可暂停。
3. 可点击卡片的“重新登录领奖”立即验证。执行一次新的云端登录，不操作浏览器的退出按钮；核对登录响应与新会话的用户 ID，再更新该账号凭据。
4. 只有本次登录响应 `data.checked_in === true` 才记录奖励成功。登录成功但奖励未确认（包括可能当天已领取）会明确显示未确认，不将普通余额刷新或历史成功当作本次领取成功。

密码仅在自己的积分台填写，以现有 `APP_SECRET` 加密保存，API 不返回密码或密文；留空保留，清除密码会同时停用。更换站点、用户 ID 或用户名时不复用另一个身份的密码。请勿在聊天中发送密码。

该站未配置密码时，扩展显示“每日登录奖励”，不探测普通签到接口；每日任务也会跳过，包括升级前遗留的队列。验证码、访问验证页、重定向和身份不一致会停止操作；登录 POST 不自动重试。云端出口是否被站点接受、真实奖励到账仍需实际账号验证。

协议依据：[站点公开 FAQ](https://ps.air-outer.com/api/status) 的“需要退出后重新登陆才会到账”，以及 [All API Hub 密码登录观察实现](https://github.com/qixing-jk/all-api-hub/blob/331d4921526beef9edadce45ad31cbfaa8c5bcaa/src/services/accountLogin/providers/agentrouter/nativeLogin.ts#L58)。本版独立实现最小协议，没有复制该项目源码。扩展更新至 1.1.0 可同步显示；服务端 `/health` 版本应为 `1.1.0-cf.1`。

## 上次更新：1.0.3-cf.1 / 扩展 1.0.6

- 修复浏览器导入只按网站地址查重导致同站第二个账号覆盖第一个账号的问题。现在按站点地址和用户 ID 匹配：不同用户新增独立账号，相同用户只更新自己的登录态。
- 导入前重新验证当前账号；New API / One API 服务端核对账号接口返回的用户 ID，身份不一致时拒绝保存。
- 扩展和积分台账号卡片显示用户 ID，方便区分同名站点的两个账号。旧扩展的导入请求也由新服务端按用户 ID 隔离；建议重新加载扩展至 1.0.6，获得明确的同账号更新提示和导入前身份检查。
- 切换网页登录账号后，关闭扩展弹窗并重新打开、扫描当前站点，再导入。已保存的另一个账号会保留，余额、凭据、签到和记录分别管理。
- `/health` 应显示版本 `1.0.3-cf.1`。若之前已确认覆盖旧账号，需要重新登录那个账号并导入才能恢复，程序无法还原被覆盖的凭据。

## 上次更新：1.0.2-cf.1 / 扩展 1.0.5

- 1.0.5 将浏览器 Bearer 请求实际携带的同站 Cookie/UA 一并导入，Cookie 加密保存。AnyRouter 已知 ESA 验证页只允许一次 GET 握手；签到前先做只读身份检查，POST 不自动重试。
- 1.0.4 增加自动识别失败后的「网页登录 Authorization」密码输入与单独验证，详见 browser-extension/README.md；真实 AnyRouter 的自动识别与云端签到仍需账号验证。
- 扩展支持网页保存的 `user.token`、`user.access_token` 与独立登录 access token；先验证账号接口，再将有效凭据导入。
- 服务端验证、加密保存、余额查询与签到支持 Cookie / Bearer，并兼容历史 Cookie 账号。
- 精确匹配 `anyrouter.top` 使用 `/api/user/sign_in`；其他 New API 站点保持 `/api/user/checkin`，不尝试第二次 POST 回退。
- 此版本起，已安装扩展 1.0.4 的用户也可重试 Bearer 导入，服务端会建立已知验证页所需 Cookie。扩展 1.0.5 起额外同步浏览器 Cookie 和 User-Agent。
- access token 过期后需重新登录并导入；站点返回验证网页仍可能阻止云端查询或签到。

## 免费方案与保留功能

使用 Cloudflare **Workers Free + SQLite Durable Objects + Static Assets + Cron Triggers**。配置文件会创建数据库绑定和定时任务，不需要购买 VPS、开通 Containers、KV、D1 或 R2。

保留原项目的站点面板、账号编辑、同站点多账号、标签轮询、余额查询、手动/每日签到、日志、浏览器扩展导入、模型与价格、降价提醒、原有统一网关和调用统计。保留原页面布局与配色，补充 Cloudflare 提示与 Cookie / Bearer 登录方式选择。

平台限制：免费 Workers 不运行原项目的服务器 Chromium/VNC，因此服务器浏览器登录与服务器浏览器续期不可用。**本地浏览器扩展导入仍然保留**。普通 HTTP 续期是否成功取决于目标站点；Cloudflare IP 风控、交互验证码、登录态过期等不能保证自动解决。

免费是指在官方免费额度内使用，并非无限资源。仅使用 SQLite 型 Durable Objects；不要将 `new_sqlite_classes` 改成传统 KV 型 `new_classes`。

官方依据：

- Express 支持：https://developers.cloudflare.com/workers/tutorials/deploy-an-express-app/
- Durable Objects 免费计划与额度：https://developers.cloudflare.com/durable-objects/platform/pricing/
- Workers 限制：https://developers.cloudflare.com/workers/platform/limits/

## 方法一：通过 GitHub 部署到 Cloudflare（推荐）

以下步骤根据本次实际部署和排障过程重新整理。使用 **Workers Free**，部署完整仓库；项目的配置文件是根目录的 `wrangler.jsonc`。

### 第 1 步：连接 GitHub 仓库

项目已在 GitHub 中时，直接连接现有仓库即可。当前仓库为 `RomelArt/checkin-hub-workers`；使用自己的副本时，选择自己的仓库。

- **新建 Worker：** Cloudflare Dashboard → **Workers & Pages** → **创建应用 / Create application** → **GitHub** → 选择仓库。
- **已有 Worker，网页还显示 Hello world：** Workers & Pages → 打开这个 Worker → **设置 / Settings** → **构建 / Builds** → 连接或检查 GitHub 仓库。

私人仓库需要在 GitHub 授权页面允许 Cloudflare 访问。仓库根目录应直接包含 `package.json`、`package-lock.json`、`wrangler.jsonc`、`public`、`src`、`cf`；若从 ZIP 开始，先解压，再上传文件夹里面的源码文件。

### 第 2 步：填写构建配置

进入 **设置 → 构建 → 构建配置**，按下表填写：

| 配置项 | 正确内容 |
| --- | --- |
| Worker 名称 | `checkin-hub-workers`，与 `wrangler.jsonc` 的 `name` 一致 |
| Git 仓库 | 本项目所在的 GitHub 仓库 |
| 生产分支 | `main` |
| 根目录 | `/` |
| 左侧：构建命令 / Build command | `npm run prepare:cf` |
| **右侧：部署命令 / Deploy command** | **`npx wrangler deploy`** |
| Node.js | Node.js 24 LTS |

**两个命令输入框不能都填 `npm run prepare:cf`。** 这个命令只准备适配器文件；如果执行两遍，日志也可能显示“成功”，但项目代码没有上传，网页仍会是 Hello world。真正上传和发布项目的是右侧的 `npx wrangler deploy`。

Cloudflare 构建页里的命令是独立设置。修改 GitHub 中的 `wrangler.jsonc`，不会自动纠正页面里填错的部署命令。

### 第 3 步：保存配置并启动部署

1. 填好两个命令后，点击 **保存 / Save**；如果按钮在下方，向下滚动找到它。
2. 刷新这一页，确认右侧“部署命令”仍是 **`npx wrangler deploy`**，说明设置已保存。
3. 新建应用时，使用 **保存并部署 / Save and Deploy** 开始首次部署。已有 Worker 修改命令后，按第 5 步重试最新构建。

成功部署会根据仓库配置创建 SQLite Durable Object 的 `HUB` 绑定和每 30 分钟运行一次的 Cron，一般不需要手动新建数据库或购买 VPS。

### 第 4 步：设置运行时 Secret

进入这个 Worker → **设置 → 变量与机密 / Variables and Secrets**，添加下面两项，类型都选 **Secret / 机密**：

| 名称 | 内容 |
| --- | --- |
| `ADMIN_PASSWORD` | 自己设定的管理密码，至少 **12 位**。网页登录时输入这个密码。 |
| `APP_SECRET` | 至少 **32 位**随机字符串，用于加密站点凭据和签署会话。用密码管理器生成并长期保管。 |

这是 Worker 的**运行时机密**，要添加到“变量与机密”，仅放在“构建变量 / Build variables”里不能供线上程序使用。按界面提示保存并部署这些设置。

如果两项已经配置好，保留原值即可。尤其是 `APP_SECRET`，重新部署时沿用原值；更换后，原来保存的站点凭据将无法解密，需要重新填写。

首次代码部署后、Secret 尚未设置完成时，登录等 API 返回 HTTP 503 并提示缺少配置是预期行为。首页可能仍然能打开，不能只凭首页判断 Secret 是否已设置正确。真实密码、Cookie、Token 和 `.dev.vars`、`.env`、`data` 不应上传到 GitHub。

### 第 5 步：重试构建或部署更新

已经修改过命令、Worker 名称或代码时，按这个顺序操作：

1. 确认第 2 步的配置已经保存。
2. 打开 Worker 的 **部署 / Deployments** 页面。
3. 找到**最新代码提交对应的记录**，点击它右侧的 **构建 ↗** 进入构建详情；添加或更新 Secret 的记录不用于查看 GitHub 代码构建日志。
4. 点击 **重试构建 / Retry build**；有些界面会把该操作放在构建记录的 `…` 菜单里。
5. 打开这次新构建的日志，确认出现下面这一行：

```text
Executing user deploy command: npx wrangler deploy
```

还要确认后面有 Wrangler 实际上传、部署成功的输出。**绿色“就绪”或单独的 `Success: Deploy command completed`，只能说明所填命令正常退出；如果填的是准备命令，它并不能证明项目已经上线。**

本次曾出现的错误日志为：

```text
Executing user build command: npm run prepare:cf
Executing user deploy command: npm run prepare:cf
```

出现这种情况，回到第 2–3 步修改并保存右侧部署命令，再重试构建。Cloudflare 会在下一次构建或重试时使用当时已保存的构建设置。

以后推送代码到已连接仓库的 `main` 分支，会按保存的配置触发构建和部署。保持 `HUB` 绑定、对象名称和原 `APP_SECRET` 不变，正常更新代码不需要重新录入账号。

### 第 6 步：确认打开的是项目页面

1. 从当前 Worker 的概述页点击 **访问 / Visit**，打开它的 `workers.dev` 地址。
2. 首页应显示 **“站点积分台”管理员登录页**。
3. 输入 `ADMIN_PASSWORD` 登录；登录后按下文“登录后怎样使用”添加站点。
4. Secret 配置正确时，访问站点的 `/health` 应返回包含 `"ok": true` 的 JSON。
5. 在“绑定”中确认有 `HUB`，在“触发器 / Cron”中确认有 `*/30 * * * *`。

### 常见问题

| 现象 | 检查和处理 |
| --- | --- |
| 网站仍显示 Hello world，但构建是绿色“就绪” | 查看新日志中的部署命令；应是 `npx wrangler deploy`。保存正确命令后重试最新代码构建，并确认访问的是同一个 Worker。 |
| 黄色提示要求修改 `wrangler.jsonc` 的名称 | Cloudflare Worker 名称与 `name` 保持一致；本仓库当前使用 `checkin-hub-workers`。保存仓库修改后重新构建。 |
| 红色提示读取 GitHub 用户或组织信息失败 | 查看实际构建日志。如果已经成功克隆仓库，继续定位后续错误；若无法列出或拉取私人仓库，检查 Cloudflare 的 GitHub 授权和仓库访问范围，必要时按官方文档重新连接 Git 集成。 |
| 登录 API 返回 503，提示缺少 Secret 或长度不足 | 在 Worker 的“设置 → 变量与机密”检查 `ADMIN_PASSWORD` 和 `APP_SECRET`，不要只检查构建变量。 |
| 日志显示 `0 declarative adapter(s)` | 表示没有额外的声明式 JSON 适配器；内置 New API、One API 和自定义 JSON 适配器仍在，不是部署失败。 |
| 页面要求开通付费方案 | 核对使用的是本项目 `wrangler.jsonc`，迁移字段是 `new_sqlite_classes`，没有另外选择 Containers 或付费 Browser Rendering。 |

官方操作参考：[构建配置](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)、[构建排障与重试](https://developers.cloudflare.com/workers/ci-cd/builds/troubleshoot/)、[运行时 Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)。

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
