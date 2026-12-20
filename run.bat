@echo off
setlocal
title Just Another Bad Mouse Hub
cd /d "%~dp0"

set "PY="
where python >nul 2>nul && set "PY=python"
if not defined PY (
    where py >nul 2>nul && set "PY=py -3"
)
if not defined PY goto :nopython

%PY% server.py
if errorlevel 1 pause
exit /b

:nopython
echo Python 3 is required but was not found.
echo Install it from https://www.python.org/downloads/ and tick "Add python.exe to PATH".
pause
exit /b 1
