@echo off
rem Benchmark R: setting up the online library, 2.13.2 vs 2.14.0.
rem 1) saves the sync state with both versions while a reader holds the file, encodes the pairing codes,
rem 2) reads the codes back, computes the statistics and renders the figure.
setlocal
cd /d "%~dp0.."
".venv\Scripts\python.exe" "benchmarks\benchmark_web_pairing.py" measure
if errorlevel 1 goto failed
if exist "%USERPROFILE%\miniconda3\python.exe" (
    "%USERPROFILE%\miniconda3\python.exe" "benchmarks\benchmark_web_pairing.py" plot
) else (
    python "benchmarks\benchmark_web_pairing.py" plot
)
if errorlevel 1 goto failed
echo Results saved in benchmarks\results\R_*
pause
exit /b 0
:failed
echo Benchmark failed. Review the error above.
pause
exit /b 1
