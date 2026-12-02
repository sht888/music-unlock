@echo off
chcp 65001 >nul
cd /d %~dp0
title 音乐解锁网页
echo ==================================================
echo   正在启动本地音乐网页...
echo   启动后浏览器打开： http://127.0.0.1:8080/
echo   关闭本窗口即停止服务
echo ==================================================
echo.
node server/app.js
echo.
echo [服务已退出] 退出码: %ERRORLEVEL%
pause
