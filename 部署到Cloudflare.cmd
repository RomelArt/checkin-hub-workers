@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 请先安装 Node.js 24 LTS，然后重新打开这个文件。
  pause
  exit /b 1
)
call npm ci
if errorlevel 1 goto failed
call npx wrangler login
if errorlevel 1 goto failed
call npm run deploy
if errorlevel 1 goto failed
echo.
echo 源码部署完成。接下来输入至少 12 位的管理员登录密码。
call npx wrangler secret put ADMIN_PASSWORD
if errorlevel 1 goto failed
echo.
echo 接下来输入已用密码管理器生成并保管的 APP_SECRET，至少 32 位。
echo 若以前部署过且已有账号数据，必须沿用原来的 APP_SECRET。
call npx wrangler secret put APP_SECRET
if errorlevel 1 goto failed
echo.
echo 部署和 Secret 设置命令均已完成，请打开上面显示的 workers.dev 地址。
echo 登录后先测试单个账号，再点亮轮询标签以启用自动任务。
pause
exit /b 0
:failed
echo.
echo 上一步命令失败，未宣称部署完成。请保留错误内容并按 README 排查。
pause
exit /b 1
