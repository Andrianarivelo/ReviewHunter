@echo off
rem Benchmark L: references detected in documents, previous release vs current.
rem 1) builds a throw-away checkout of the previous release (d0e6aec) as the baseline,
rem 2) measures both versions offline, 3) renders the figure (PNG, PDF, SVG).
rem The Crossref validation needs a library with article PDFs; see L_reference_detect_notes.md.
setlocal
cd /d "%~dp0.."
set BASELINE=%TEMP%\claude\rh-old
if not exist "%BASELINE%\doi_hunter_web" git worktree add -f "%BASELINE%" d0e6aec
if errorlevel 1 goto failed
".venv\Scripts\python.exe" "benchmarks\benchmark_reference_detect.py" measure --baseline-root "%BASELINE%"
if errorlevel 1 goto failed
if exist "%USERPROFILE%\miniconda3\python.exe" (
    "%USERPROFILE%\miniconda3\python.exe" "benchmarks\benchmark_reference_detect.py" plot
) else (
    python "benchmarks\benchmark_reference_detect.py" plot
)
if errorlevel 1 goto failed
echo Results saved in benchmarks\results\L_reference_detect.*
pause
exit /b 0
:failed
echo Benchmark failed. Review the error above.
pause
exit /b 1
