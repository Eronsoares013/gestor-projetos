@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Gerar GestorProjetos.exe
echo Instalando dependencias (so na primeira vez)...
python -m pip install -q -r requirements.txt pyinstaller
if errorlevel 1 (echo Falhou a instalacao. Confira se o Python esta instalado. & pause & exit /b 1)
python construir_exe.py
if errorlevel 1 (echo Falhou a geracao do .exe. & pause & exit /b 1)
echo.
echo O programa esta em: %~dp0dist\GestorProjetos.exe
pause
