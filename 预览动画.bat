@echo off
rem Plays the opening and the selected background in a separate preview window.
if exist "%~dp0index.html" goto ready
chcp 65001 >nul
echo 尚未准备启动页面。请先运行「安装.bat」。
pause
exit /b 1
:ready
start "" "%~dp0extension\startup-host.exe" --preview
