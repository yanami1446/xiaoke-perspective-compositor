@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || (
  echo Failed to enter folder.
  pause
  exit /b 1
)
set "NX_PORT=18129"
if not "%~1"=="" set "NX_PORT=%~1"
title Xiaoke Perspective Studio - http://127.0.0.1:%NX_PORT%/
if not exist "dist\index.html" (
  if not exist "node_modules" (
    echo [INFO] Installing npm dependencies...
    call npm.cmd install
    if errorlevel 1 (
      echo npm install failed. Please make sure Node.js is installed.
      pause
      popd
      exit /b 1
    )
  )
  echo Missing dist\index.html. Running npm run build...
  call npm.cmd run build
  if errorlevel 1 (
    echo Build failed.
    pause
    popd
    exit /b 1
  )
)
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found, falling back to PowerShell static server ^(no video export^).
  set "NX_PERSP_ROOT=%CD%"
  "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "& ([IO.Path]::Combine($env:NX_PERSP_ROOT, 'serve_dist.ps1')) -RootDir $env:NX_PERSP_ROOT -Port ([int]$env:NX_PORT) -NoBrowser:($env:NX_NO_BROWSER -eq '1')"
) else (
  node server.mjs %NX_PORT%
)
if errorlevel 1 (
  echo.
  echo Failed to start server. Check if port %NX_PORT% is already in use.
  pause
  popd
  exit /b 1
)
popd
exit /b 0
