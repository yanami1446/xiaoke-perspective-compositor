@echo off
setlocal
set "APP_DIR=%~dp0"
set "NX_DEPTH_PORT=8000"
set "NX_DEPTH_MODEL=metric-outdoor"
set "HF_ENDPOINT=https://hf-mirror.com"
set "HF_HUB_DISABLE_XET=1"
set "HF_HUB_DISABLE_SYMLINKS_WARNING=1"
title Xiaoke Depth-Anything-V2 Metric-Outdoor (RTX CUDA)
echo ==========================================================
echo   Starting Depth-Anything-V2 Metric-Outdoor (Real Meters)
echo   API: http://127.0.0.1:8000/predict_depth
echo   Web: http://127.0.0.1:8000/
echo ==========================================================
python "%APP_DIR%depth_server.py"
if errorlevel 1 (
  echo.
  echo [ERROR] Failed to start depth server.
  pause
)
endlocal
