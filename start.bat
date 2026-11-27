@echo off
setlocal
cd /d "%~dp0"
start "" "http://localhost:8737"
python server.py 8737
