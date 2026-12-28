@echo off
chcp 65001 >nul
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo 需要管理员权限，正在请求提升...
  powershell -Command "Start-Process '%~f0' -Verb RunAs"
  exit /b
)
netsh advfirewall firewall delete rule name="LocalVCServer UDP 9500" >nul 2>&1
netsh advfirewall firewall add rule name="LocalVCServer UDP 9500" dir=in action=allow protocol=UDP localport=9500 profile=private,domain
echo 已放行 UDP 9500（专用网络/域）。
pause
