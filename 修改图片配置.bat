@echo off
setlocal
rem Opens the media library and scene settings. The native launcher finds Node and
rem starts the settings window directly; errors are shown in a message box.
for %%F in (extension\startup-host.exe scene-timing.js native-scene-playback.js tools\library-settings.html) do (
  if not exist "%~dp0%%F" (
    echo Missing settings component: %%F
    echo Please extract the complete animation package and try again.
    pause
    exit /b 1
  )
)
start "" "%~dp0extension\startup-host.exe" --settings
