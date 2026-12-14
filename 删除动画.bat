@echo off
setlocal
set "ANIMATION_INSTALLER=%~dp0tools\install-animation.ps1"
set "TEMP=%~dp0Windows\runtime-temp"
set "TMP=%TEMP%"
set "PSModuleAnalysisCachePath=NUL"
set "PSModulePath=%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules"
cd /d "%SystemRoot%"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%ANIMATION_INSTALLER%" -Action uninstall %*
set "ANIMATION_EXIT_CODE=%ERRORLEVEL%"
if not "%ANIMATION_EXIT_CODE%"=="0" pause
exit /b %ANIMATION_EXIT_CODE%
