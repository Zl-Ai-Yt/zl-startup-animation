@echo off
setlocal
set "TEMP=%~dp0Windows\runtime-temp"
set "TMP=%TEMP%"
if not exist "%TEMP%" mkdir "%TEMP%"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\pack.ps1"
if errorlevel 1 (pause & exit /b 1)
pause
