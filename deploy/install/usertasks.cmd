@echo off
goto run
rem -------------------------------------------------------------
exit /b %errorlevel%
:run
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0usertasks.ps1" %*
exit /b %errorlevel%
