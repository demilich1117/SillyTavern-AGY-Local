@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
title AGY Local - Windows
set "NoDefaultCurrentDirectoryInExePath=1"
set "NODE_OPTIONS="
set "NODE_PATH="
set "AGY_SELECTED_FOLDER=%~1"
if not exist "%~dp0installer\setup.mjs" goto unpack
if not exist "%~dp0plugins\agy-local\driver.mjs" goto unpack
node.exe -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >nul 2>&1
if not errorlevel 1 goto run

echo 需要 Node.js 22 或更高版本。当前没有找到可用版本。
echo 如果你用版本管理器，请先切换 Node.js 版本，再双击本文件。
if not exist "%LOCALAPPDATA%\Microsoft\WindowsApps\winget.exe" goto manual
"%SystemRoot%\System32\choice.exe" /C YN /M "是否使用 Windows 的 WinGet 安装或升级 Node.js LTS？ Y 安装，N 取消"
if not "%errorlevel%"=="1" goto stop
"%LOCALAPPDATA%\Microsoft\WindowsApps\winget.exe" install --id OpenJS.NodeJS.LTS --exact --source winget
if errorlevel 1 goto manual
set "PATH=%ProgramFiles%\nodejs;%PATH%"
node.exe -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >nul 2>&1
if not errorlevel 1 goto run

:manual
echo 请从 https://nodejs.org/zh-cn/download 安装 Node.js LTS，再重新双击本文件。
goto stop

:unpack
echo 请右键点击下载的 ZIP，选择「全部提取」，再打开解压后的文件夹双击本文件。
goto stop

:run
node.exe "%~dp0installer\setup.mjs"
set "result=%errorlevel%"
echo.
pause
exit /b %result%

:stop
pause
exit /b 1
