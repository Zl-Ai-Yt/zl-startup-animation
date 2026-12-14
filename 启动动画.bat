@echo off
set "TEMP=%~dp0Windows\runtime-temp"
set "TMP=%TEMP%"
set "PSModuleAnalysisCachePath=NUL"
set "PSModulePath=%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\install-animation.ps1" -Action install %*
set "ANIMATION_EXIT_CODE=%ERRORLEVEL%"
pause
exit /b %ANIMATION_EXIT_CODE%
