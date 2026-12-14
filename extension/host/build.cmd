@echo off
rem Builds extension\startup-host.exe from extension\host\*.cs with the .NET Framework
rem compiler that ships with Windows (no SDK needed). Output path can be overridden: build.cmd <out.exe>
setlocal
set "OUT=%~1"
if "%OUT%"=="" set "OUT=%~dp0..\startup-host.exe"
"%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" -nologo -optimize+ -codepage:65001 -target:winexe -platform:x64 ^
  -out:"%OUT%" -r:System.Windows.Forms.dll -r:System.Drawing.dll -r:System.Xml.dll "%~dp0*.cs"
exit /b %ERRORLEVEL%
