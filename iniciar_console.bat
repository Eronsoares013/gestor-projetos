@echo off
chcp 65001 >nul
title Gestor de Projetos e Tarefas
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
  echo Python nao encontrado. Instale em https://www.python.org/downloads/ ^(marque "Add Python to PATH"^).
  pause
  exit /b 1
)

if not exist ".venv\Scripts\activate.bat" (
  echo Criando ambiente virtual...
  python -m venv .venv
)
call ".venv\Scripts\activate.bat"

if not exist ".venv\.instalado" (
  echo Instalando dependencias ^(so na primeira vez^)...
  python -m pip install -q -r requirements.txt && echo ok> ".venv\.instalado"
)

echo.
echo  Gestor de Projetos rodando em http://localhost:8765  ^(feche esta janela para encerrar^)
echo.
python -m backend.main %*
pause
