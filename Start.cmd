@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
pushd "%~dp0" || goto :failed
if exist "app\bundle.json" cd /d "app"
set "NODE=node.exe"
node.exe -e "process.exit(Number(process.versions.node.split('.')[0]) > 22 || (Number(process.versions.node.split('.')[0]) === 22 && Number(process.versions.node.split('.')[1]) >= 13) ? 0 : 1)" >nul 2>&1
if not errorlevel 1 goto :run
set "CPU=%PROCESSOR_ARCHITECTURE%"
if defined PROCESSOR_ARCHITEW6432 set "CPU=%PROCESSOR_ARCHITEW6432%"
if /i "%CPU%"=="AMD64" goto :x64
if /i "%CPU%"=="ARM64" goto :arm64
echo A 64-bit version of Windows is required.
goto :failed

:x64
set "DIST=node-v26.15.1-win-x64"
set "EXPECTED=d2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e"
goto :portable

:arm64
set "DIST=node-v26.15.1-win-arm64"
set "EXPECTED=41319cc1ed09ff2ec785fcc23343867d03e9479c5ebed3546a7fa50fb220729a"

:portable
if not exist ".runtime" mkdir ".runtime"
if not exist ".runtime" goto :failed
set "NODE=.runtime\%DIST%\node.exe"
if exist "%NODE%" goto :run
call :install 9>".runtime\bootstrap.lock"
if errorlevel 1 goto :failed

:run
"%NODE%" scripts\launch.mjs
if errorlevel 1 goto :failed
popd
exit /b 0

:install
if exist "%NODE%" exit /b 0
echo Downloading Node.js for the first start...
set "STAGE=.runtime\node-stage-%RANDOM%-%RANDOM%"
mkdir "%STAGE%" || exit /b 1
set "ARCHIVE=%STAGE%\node.zip"
"%SystemRoot%\System32\curl.exe" -fL --proto =https --retry 2 --connect-timeout 25 --max-time 600 "https://nodejs.org/dist/v26.15.1/%DIST%.zip" -o "%ARCHIVE%" || exit /b 1
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "if ((Get-FileHash -LiteralPath $env:ARCHIVE -Algorithm SHA256).Hash -ne $env:EXPECTED) {exit 1}" || exit /b 1
"%SystemRoot%\System32\tar.exe" -xf "%ARCHIVE%" -C "%STAGE%" || exit /b 1
"%STAGE%\%DIST%\node.exe" --version || exit /b 1
move "%STAGE%\%DIST%" ".runtime\%DIST%" >nul || exit /b 1
del "%ARCHIVE%"
rmdir "%STAGE%"
exit /b 0

:failed
echo Cannot start. If another window is setting up, please wait.
echo Otherwise extract the entire ZIP to a short writable path and try again.
pause
exit /b 1
