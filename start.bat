@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0"
node -e "const [major,minor]=process.versions.node.split('.').map(Number);process.exit(major>22 || major===22 && minor>=15 ? 0 : 1)" 2>nul
if errorlevel 1 goto neednode
if not exist "node_modules\@gltf-transform\core\package.json" goto install
if not exist "node_modules\@xmldom\xmldom\package.json" goto install
if not exist "node_modules\gl-matrix\package.json" goto install
goto run
:install
call npm.cmd ci --ignore-scripts --no-fund --no-audit
if errorlevel 1 goto failed
:run
node "src\cli.js" %*
set "status=%errorlevel%"
goto done
:neednode
echo Install Node.js 22.15 or newer from https://nodejs.org/
:failed
set "status=1"
:done
popd
if "%~1"=="" pause
if exist "%~1" pause
exit /b %status%
