#!/usr/bin/env bash
# Inicia o Gestor acessível só pela rede Tailscale (Linux/macOS).
cd "$(dirname "$0")"
TS=$(tailscale ip -4 2>/dev/null | head -1)
[ -n "$TS" ] || { echo "Tailscale não encontrado ou desconectado."; exit 1; }
echo "Acesso pela tailnet: http://$TS:8765"
exec ./iniciar_console.sh --host "$TS"
