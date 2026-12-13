@echo off
setlocal
node "%~dp0push-agent.mjs"
set EXITCODE=%ERRORLEVEL%
echo.
if %EXITCODE% EQU 0 (
  echo Sync completed successfully.
) else (
  echo Sync failed with exit code %EXITCODE%.
)
pause
exit /b %EXITCODE%
