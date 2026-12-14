@echo off
setlocal DisableDelayedExpansion
set "PSModuleAnalysisCachePath=NUL"
set "PSModulePath=%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules"
set "TEMP=%~dp0Windows\runtime-temp"
set "TMP=%TEMP%"
if not "%~1"=="" set "WALLPAPER_ENGINE_DIR=%~1"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\setup-local.ps1"
set "result=%ERRORLEVEL%"
if not defined ZL_PRELUDE_WINDOWS_SETUP_NO_PAUSE pause
exit /b %result%
