"""Gera tests/dourado.json: roda tests/cenarios.json contra o backend Python real (TestClient).

Uso (a partir de qualquer pasta):  python mobile/tests/gerar_dourado.py
Formato dos passos:
  {"m": "POST", "p": "/api/projetos?x=1", "corpo": {...}, "h": {"X-Usuario": "Ana"}, "s": 201}
  {"bruto": "texto"}        -> corpo enviado como texto cru (JSON inválido, por exemplo)
  {"reset": true, "hoje": "2026-10-05"}   -> banco novo (e "hoje" fixo)
  {"hoje": "2026-11-02"}                  -> só muda o "hoje"
  "s" (opcional) = status esperado; só serve de alerta de autoria (o dourado grava o que o Python devolveu).
"""
import json
import os
import sys
import tempfile
from pathlib import Path

RAIZ = Path(__file__).resolve().parents[2]          # .../gestor_projetos
AQUI = Path(__file__).resolve().parent
HOJE_PADRAO = "2026-10-05"

TMP = tempfile.mkdtemp(prefix="gestor_dourado_")
os.environ["GESTOR_DB"] = str(Path(TMP) / "inicial.db")
os.environ["GESTOR_HOJE"] = HOJE_PADRAO              # ANTES de importar o backend
sys.path.insert(0, str(RAIZ))

from fastapi.testclient import TestClient            # noqa: E402

from backend import db                                # noqa: E402
from backend.main import app                          # noqa: E402


def main() -> int:
    passos = json.loads((AQUI / "cenarios.json").read_text(encoding="utf-8"))
    cli = TestClient(app)                             # sem "with": sem lifespan (nada de vigia em segundo plano)
    saida, n_banco, avisos = [], 0, 0
    db.iniciar_banco()
    for i, p in enumerate(passos):
        if p.get("reset"):
            n_banco += 1
            os.environ["GESTOR_DB"] = str(Path(TMP) / f"cenario{n_banco}.db")
            os.environ["GESTOR_HOJE"] = p.get("hoje", HOJE_PADRAO)
            db.iniciar_banco()
            saida.append({"reset": True, "hoje": os.environ["GESTOR_HOJE"]})
            continue
        if "hoje" in p and "m" not in p:
            os.environ["GESTOR_HOJE"] = p["hoje"]
            saida.append({"hoje": p["hoje"]})
            continue
        kw = {"headers": dict(p.get("h") or {})}
        if "bruto" in p:
            kw["content"] = p["bruto"]
            kw["headers"]["Content-Type"] = "application/json"
        elif "corpo" in p:
            kw["json"] = p["corpo"]
        r = cli.request(p["m"], p["p"], **kw)
        try:
            corpo = r.json()
        except Exception:
            corpo = r.text
        saida.append({"status": r.status_code, "json": corpo})
        if "s" in p and p["s"] != r.status_code:
            avisos += 1
            print(f"AVISO passo {i} {p['m']} {p['p']}: esperado {p['s']}, veio {r.status_code}: {str(corpo)[:160]}")
    (AQUI / "dourado.json").write_text(json.dumps(saida, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"{len(saida)} passos gravados em dourado.json ({avisos} aviso(s))")
    return 0


if __name__ == "__main__":
    sys.exit(main())
