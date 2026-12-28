@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 本地服务器 - 快速1步（X202E 建议）
if exist "runtime\node.exe" (
  "runtime\node.exe" server.js --steps 1 %*
) else (
  node server.js --steps 1 %*
)
echo.
echo 服务器已退出。
pause
