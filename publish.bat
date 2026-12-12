@echo off
setlocal

cd /d "%~dp0"

set REGISTRY=https://registry.npmjs.org/

echo Checking npm login...
call npm whoami --registry=%REGISTRY% >nul 2>&1
if errorlevel 1 (
  echo Not logged in. Running npm login...
  call npm login --registry=%REGISTRY%
  if errorlevel 1 (
    echo npm login failed.
    pause
    exit /b 1
  )
) else (
  for /f "delims=" %%u in ('npm whoami --registry=%REGISTRY%') do echo Logged in as %%u
)

echo Building lib/client.js...
call npm run build
if errorlevel 1 (
  echo Build failed.
  pause
  exit /b 1
)

echo Publishing with tag latest...
call npm publish --registry=%REGISTRY% --access public --tag latest
if errorlevel 1 (
  echo Publish failed.
  pause
  exit /b 1
)

echo.
echo Publish done.
pause
exit /b 0
