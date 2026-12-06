@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 宿舍杀 · 监管版服务器

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 没有找到 Node.js。
  echo 请先安装 Node.js 18 或更高版本：https://nodejs.org/
  echo.
  pause
  exit /b 1
)

echo ==============================================
echo   宿舍杀 · 监管版
echo   内置 AI 的每条指控先由监管 AI 审核
echo.
echo   启动后浏览器会自动打开：
echo   http://127.0.0.1:18080
echo.
echo   如果没自动打开，手动复制上面地址。
echo   关闭这个窗口 = 关闭服务器。
echo ==============================================
echo.

rem 端口已经在监听：说明服务器已开着，直接打开浏览器，避免重复启动报 EADDRINUSE
powershell -NoProfile -Command "if (Get-NetTCPConnection -State Listen -LocalPort 18080 -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"
if not errorlevel 1 (
  echo 服务器已经在运行，正在打开浏览器...
  start "" http://127.0.0.1:18080
  timeout /t 2 >nul
  exit /b 0
)

rem 2 秒后自动打开浏览器；不要用 file:// 直接打开 public/index.html
start "" /min cmd /c "timeout /t 2 >nul & explorer http://127.0.0.1:18080"

node server.js

echo.
echo 服务器已停止（可能是端口被占用或出错了）。
echo 如果上面有报错，把报错内容发给我。
pause
