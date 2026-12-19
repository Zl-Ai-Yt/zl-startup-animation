@echo off
setlocal
pushd "%~dp0" || exit /b 1
set "TEMP=%CD%"
set "TMP=%CD%"
"%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" -nologo -optimize+ -codepage:65001 -target:winexe -platform:x64 -define:ZL_VERIFIED_UPDATE_GATE -out:..\startup-host.exe -r:System.Windows.Forms.dll -r:System.Drawing.dll -r:System.Xml.dll *.cs
set "RESULT=%ERRORLEVEL%"
popd
exit /b %RESULT%

