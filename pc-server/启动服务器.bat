@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 本地服务器 - PC 变声服务器
if exist "runtime\node.exe" (
  "runtime\node.exe" server.js %*
) else (
  node server.js %*
)
echo.
echo 服务器已退出。
pause
