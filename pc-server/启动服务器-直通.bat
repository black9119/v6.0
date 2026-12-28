@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 本地服务器 - 直通测试（不变声）
if exist "runtime\node.exe" (
  "runtime\node.exe" server.js --bypass %*
) else (
  node server.js --bypass %*
)
echo.
echo 服务器已退出。
pause
