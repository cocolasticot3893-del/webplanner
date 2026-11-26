@echo off
setlocal EnableExtensions

set "SCRIPT_DIR=%~dp0"
set "PYTHON_EXE=C:\Users\alexi\.antigravity-venv\Scripts\python.exe"
set "PIPELINE_PY=%SCRIPT_DIR%horizon_pipeline.py"

if not exist "%PYTHON_EXE%" (
    echo [ERREUR] Interpreteur Python introuvable : "%PYTHON_EXE%"
    exit /b 1
)

if not exist "%PIPELINE_PY%" (
    echo [ERREUR] Script pipeline introuvable : "%PIPELINE_PY%"
    exit /b 1
)

set "PIPELINE_ARGS=--local-sources --auto-env --days 730"

echo [RUN] "%PYTHON_EXE%" "%PIPELINE_PY%" %PIPELINE_ARGS%
"%PYTHON_EXE%" "%PIPELINE_PY%" %PIPELINE_ARGS%
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
    echo [ERREUR] Echec du pipeline ^(code %EXIT_CODE%^).
    exit /b %EXIT_CODE%
)

echo [OK] Synchronisation Horizon terminee avec succes.
exit /b 0
