@echo off
chcp 65001 >nul
title 本地变声服务器 - 对讲模式
cd /d "%~dp0"
echo.
echo  对讲模式：两台手机接进来自动配对，A 说 B 听、B 说 A 听（不变声）。
echo  用来先验证「手机 - PC - 手机」这条路通不通、延迟多大。
echo.
node server.js --duplex --bypass --panel-port 9600
pause
