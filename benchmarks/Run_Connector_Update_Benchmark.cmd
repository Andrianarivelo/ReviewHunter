@echo off
rem Benchmark Q: connector 1.5.0 vs 1.5.1 after "ReviewHunter updated, then browser restarted".
rem 1) measures both versions in a throw-away Chromium (about 6 minutes), 2) renders the figure.
setlocal
cd /d "%~dp0.."
".venv\Scripts\python.exe" "benchmarks\benchmark_connector_update.py" measure
if errorlevel 1 goto failed
if exist "%USERPROFILE%\miniconda3\python.exe" (
    "%USERPROFILE%\miniconda3\python.exe" "benchmarks\benchmark_connector_update.py" plot
) else (
    python "benchmarks\benchmark_connector_update.py" plot
)
if errorlevel 1 goto failed
echo Results saved in benchmarks\results\Q_connector_update.*
pause
exit /b 0
:failed
echo Benchmark failed. Review the error above.
pause
exit /b 1
