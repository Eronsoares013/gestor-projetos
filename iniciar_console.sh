#!/usr/bin/env bash
# Inicia o Gestor de Projetos (Linux/macOS). Uso: ./iniciar_console.sh [--porta 8765]
set -e
cd "$(dirname "$0")"
command -v python3 >/dev/null || { echo "Python 3 não encontrado."; exit 1; }
[ -d .venv ] || python3 -m venv .venv
. .venv/bin/activate
[ -f .venv/.instalado ] || { echo "Instalando dependências (só na primeira vez)..."; pip install -q -r requirements.txt && touch .venv/.instalado; }
echo "Gestor de Projetos em http://localhost:8765  (Ctrl+C encerra)"
exec python -m backend.main "$@"
