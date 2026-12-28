@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 本地服务器 - 控制面板
echo 正在启动本地变声服务器（图形面板）…
echo 浏览器会在约 2 秒后自动打开面板；关掉本窗口即停止服务。
echo.
start "" /min cmd /c "timeout /t 2 >nul & start http://127.0.0.1:9600/"
if exist "runtime\node.exe" (
  "runtime\node.exe" server.js %*
) else (
  node server.js %*
)
echo.
echo 服务器已退出。
pause
