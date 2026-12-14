@echo off
rem ============================================================================
rem  Double-click to build dist\ReviewHunter-Setup.exe (the Windows setup program).
rem  Needs uv and Inno Setup 6 on this computer: see build_setup.py for details.
rem  Options are forwarded, e.g.  Build-Setup.cmd --fresh
rem ============================================================================
setlocal
cd /d "%~dp0..\.."
set "UV=uv"
where uv >nul 2>nul || set "UV=%USERPROFILE%\.local\bin\uv.exe"
"%UV%" run --no-project --python 3.12 python installer\windows\build_setup.py %*
set "RC=%errorlevel%"
echo.
if "%RC%"=="0" (echo   Finished. The setup program is in the dist folder.) else (echo   The build failed, see the message above.)
pause
exit /b %RC%
