@echo off
rem Rebuilds capture.exe from capture.cpp with MSYS2 MinGW-w64 g++ (the toolchain the
rem shipped capture.exe is built with). Install MSYS2 and its mingw-w64-x86_64-gcc and
rem mingw-w64-x86_64-zlib packages, or put another MinGW-w64 g++ first on PATH.
rem Builds in this folder with relative names (g++ cannot open non-ASCII absolute paths)
rem and replaces capture.exe only after a successful build. Compiling and linking are two
rem steps, using -pipe for the C++ source and windres for the file version.
setlocal
set "MINGW=C:\msys64\mingw64\bin"
if exist "%MINGW%\g++.exe" (set "PATH=%MINGW%;%PATH%" & set "GPP=%MINGW%\g++.exe") else set "GPP=g++"
pushd "%~dp0"
if not exist ..\..\Windows\runtime-temp mkdir ..\..\Windows\runtime-temp
set "BUILD=..\..\Windows\runtime-temp\capture-%RANDOM%-%RANDOM%"
mkdir "%BUILD%" || (popd & exit /b 1)
set "TEMP=%CD%\%BUILD%"
set "TMP=%TEMP%"
"%GPP%" -pipe -O2 -std=c++20 -municode -c capture.cpp -o "%BUILD%\capture.o" || goto failed
windres -i capture.rc -O coff -o "%BUILD%\version.o" || goto failed
"%GPP%" -municode -static -s "%BUILD%\capture.o" "%BUILD%\version.o" -o "%BUILD%\capture.exe" -ld3d11 -ldwmapi -lz -lwindowsapp || goto failed
move /y "%BUILD%\capture.exe" capture.exe >nul || goto failed
popd
echo Built capture.exe
exit /b 0
:failed
popd
echo capture.exe build failed. Check the compiler and windres output.
exit /b 1
