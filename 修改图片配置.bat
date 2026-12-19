@echo off
setlocal
rem Opens the media library and scene settings. The native launcher finds Node and
rem starts the settings window directly; errors are shown in a message box.
rem Setup prepares these in the installed app, including media-only installs.
if not exist "%~dp0index.html" goto unprepared
if not exist "%~dp0assets\chatgpt.ico" goto unprepared
for %%F in (extension\startup-host.exe scene-timing.js native-scene-playback.js tools\library-settings.html) do (
  if not exist "%~dp0%%F" (
    echo Missing settings component: %%F
    echo Please extract the complete animation package and try again.
    pause
    exit /b 1
  )
)
start "" "%~dp0extension\startup-host.exe" --settings
exit /b

:unprepared
chcp 65001 >nul
echo 当前目录尚未完成安装，已停止打开设置。
echo 如果已经安装，请在安装时所选目录下打开「ZL-Prelude\app\修改图片配置.bat」。
echo 例如，安装时选择了桌面，就打开「桌面\ZL-Prelude\app\修改图片配置.bat」。
echo 如果尚未安装，请先运行「安装.bat」。
pause
exit /b 1
