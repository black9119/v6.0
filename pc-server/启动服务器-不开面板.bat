@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 本地服务器 - 仅命令行
if exist "runtime\node.exe" (
  "runtime\node.exe" server.js --no-panel %*
) else (
  node server.js --no-panel %*
)
echo.
echo 服务器已退出。
pause
