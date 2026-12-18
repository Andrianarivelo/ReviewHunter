@echo off
rem Benchmark S: neural insights of 2.15.0 against 2.14.0 and against methods without a network.
rem 1) measures neighbour quality, speed and hidden links on the public sample with the shipped neural.js (Node),
rem 2) computes the statistics and renders the figure.
rem To add a private library (numbers only are written): pass its read-only export as first argument,
rem    python benchmarks\export_library_text.py                (writes the export, read-only, outside the repository)
rem    Run_Neural_Insights_Benchmark.cmd C:\path\to\export.json
setlocal
cd /d "%~dp0.."
set PY=python
if exist "%USERPROFILE%\miniconda3\python.exe" set PY="%USERPROFILE%\miniconda3\python.exe"
if "%~1"=="" (
    %PY% "benchmarks\benchmark_neural_insights.py" measure
) else (
    %PY% "benchmarks\benchmark_neural_insights.py" measure --private "%~1"
)
if errorlevel 1 goto failed
%PY% "benchmarks\benchmark_neural_insights.py" plot
if errorlevel 1 goto failed
echo Results saved in benchmarks\results\S_*
pause
exit /b 0
:failed
echo Benchmark failed. Review the error above.
pause
exit /b 1
