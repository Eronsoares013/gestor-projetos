@echo off
chcp 65001 >nul
title Gestor de Projetos - Tailscale
cd /d "%~dp0"
echo.
echo  Procurando o endereco Tailscale deste computador...

set "TS="
where tailscale >nul 2>nul
if errorlevel 1 if exist "%ProgramW6432%\Tailscale\tailscale.exe" set "PATH=%PATH%;%ProgramW6432%\Tailscale"
where tailscale >nul 2>nul
if errorlevel 1 if exist "C:\Program Files\Tailscale\tailscale.exe" set "PATH=%PATH%;C:\Program Files\Tailscale"

rem 1) pergunta ao proprio Tailscale
for /f "delims=" %%i in ('tailscale ip -4 2^>nul') do if not defined TS set "TS=%%i"

rem 2) plano B: procura no ipconfig um endereco 100.x.x.x (faixa do Tailscale)
if not defined TS for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /R /C:"100\.[0-9]*\.[0-9]*\.[0-9]*"') do if not defined TS set "TS=%%a"
if defined TS set "TS=%TS: =%"

if not defined TS (
  echo.
  echo  NAO ACHEI o IP do Tailscale neste computador.
  echo  - O Tailscale precisa estar INSTALADO e CONECTADO NESTE PC ^(icone na bandeja do Windows^).
  echo  - Se voce usa o Tailscale em outro computador, instale-o tambem neste.
  echo  Se ja estiver conectado, digite abaixo o IP 100.x.x.x que aparece no app do Tailscale;
  echo  ou deixe em branco e tecle ENTER para sair.
  echo.
  set /p "TS=  IP do Tailscale: "
)
if not defined TS (
  pause
  exit /b 1
)

echo.
echo  Acesso pela rede Tailscale: http://%TS%:8765
echo  ^(so aparelhos da sua tailnet alcancam este endereco; nao ha senha no sistema^)
echo.
call iniciar_console.bat --host %TS%
pause
