"""Sincronização do banco com o Google Drive (ou com uma pasta qualquer).

Como funciona
-------------
* O Drive guarda UM arquivo JSON (`gestor_dados.json`) com um retrato completo dos dados (“snapshot”)
  e um número de revisão. Cada aparelho lembra a última revisão que viu e um “hash” do que estava
  igual ao Drive naquele momento; assim sabe se TEM alterações locais ainda não enviadas.
* Ao abrir (e a cada poucos minutos): se o Drive tem revisão nova e este aparelho não tem alterações
  locais → baixa e se atualiza. Se tem alterações nos dois lados → CONFLITO: nada é sobrescrito sozinho;
  o usuário escolhe “usar o do Drive” ou “usar o deste aparelho”.
* Depois de qualquer alteração local, envia ao Drive após alguns segundos.
* Modos: `drive` (API do Google Drive, escopo `drive.file`: o app só enxerga os arquivos que ele mesmo
  criou — é o modo que funciona com o app do celular) e `pasta` (qualquer pasta, ex.: do Google Drive
  para computador; serve para ligar dois PCs, mas o celular NÃO enxerga esse arquivo).
"""
from __future__ import annotations

import hashlib
import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime
from pathlib import Path

from . import db, eventos

ARQUIVO = "gestor_dados.json"
PASTA_DRIVE = "Gestor de Projetos"
ESCOPO = "https://www.googleapis.com/auth/drive.file"
TABELAS = ["recursos", "projetos", "tarefas", "dependencias", "alocacoes", "historico", "calendario_excecoes",
           "baselines", "apontamentos"]
ORDEM_POR = {"calendario_excecoes": "data", "baselines": "tarefa_id"}

_TRAVA = threading.RLock()
_aplicando = False
_timer: threading.Timer | None = None
_login: dict = {}
_estado_volatil = {"sincronizando": False}


class ErroSync(Exception):
    pass


# ------------------------------------------------------------------ configuração (tabela config, chaves sync_*)
def _cfg(conn, chave: str, padrao: str = "") -> str:
    r = conn.execute("SELECT valor FROM config WHERE chave=?", ("sync_" + chave,)).fetchone()
    return r["valor"] if r else padrao


def _set(conn, **kv) -> None:
    for k, v in kv.items():
        if v is None:
            conn.execute("DELETE FROM config WHERE chave=?", ("sync_" + k,))
        else:
            conn.execute("INSERT OR REPLACE INTO config (chave, valor) VALUES (?,?)", ("sync_" + k, str(v)))


def _ler_cfg() -> dict:
    with db.leitura() as c:
        return {r["chave"][5:]: r["valor"] for r in c.execute("SELECT chave, valor FROM config WHERE chave LIKE 'sync\\_%' ESCAPE '\\'")}


def _gravar_cfg(**kv) -> None:
    with db.transacao() as c:
        _set(c, **kv)


# ------------------------------------------------------------------ snapshot
def exportar_snapshot(conn) -> dict:
    tabelas = {}
    for t in TABELAS:
        tabelas[t] = [dict(r) for r in conn.execute(f"SELECT * FROM {t} ORDER BY {ORDEM_POR.get(t, 'id')}")]
    tabelas["config"] = [{"chave": r["chave"], "valor": r["valor"]} for r in conn.execute(
        "SELECT chave, valor FROM config WHERE chave IN ('dias_semana','horas_semana') ORDER BY chave")]
    return {"formato": 1, "tabelas": tabelas}


def hash_snapshot(snap: dict) -> str:
    return hashlib.sha256(json.dumps(snap["tabelas"], sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def _vazio(snap: dict) -> bool:
    t = snap["tabelas"]
    return not (t["projetos"] or t["tarefas"] or t["recursos"])


def importar_snapshot(conn, snap: dict) -> None:
    """Substitui TODOS os dados pelos do snapshot (dentro da transação do chamador)."""
    if not isinstance(snap, dict) or snap.get("formato") != 1 or "tabelas" not in snap:
        raise ErroSync("Arquivo de sincronização inválido ou de versão desconhecida.")
    tab = snap["tabelas"]
    for t in reversed(TABELAS):
        conn.execute(f"DELETE FROM {t}")
    conn.execute("DELETE FROM config WHERE chave IN ('dias_semana','horas_semana')")
    conn.execute("DELETE FROM sqlite_sequence WHERE name IN (%s)" % ",".join("?" * len(TABELAS)), TABELAS)   # próximos ids = maior id + 1
    colunas = {t: [r["name"] for r in conn.execute(f"PRAGMA table_info({t})")] for t in TABELAS}

    def inserir(t, linha, sem=()):
        cols = [c for c in colunas[t] if c in linha and c not in sem]
        conn.execute(f"INSERT INTO {t} ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})", [linha[c] for c in cols])

    for t in TABELAS:
        for linha in tab.get(t, []):
            inserir(t, linha, sem=("pai_id",) if t == "tarefas" else ())
    for linha in tab.get("tarefas", []):                      # pais depois (evita depender da ordem)
        if linha.get("pai_id") is not None:
            conn.execute("UPDATE tarefas SET pai_id=? WHERE id=?", (linha["pai_id"], linha["id"]))
    for c in tab.get("config", []):
        if c.get("chave") in ("dias_semana", "horas_semana"):
            conn.execute("INSERT OR REPLACE INTO config (chave, valor) VALUES (?, ?)", (c["chave"], str(c["valor"])))


# ------------------------------------------------------------------ transportes
class Pasta:
    def __init__(self, caminho: str):
        if not caminho:
            raise ErroSync("Informe a pasta de sincronização.")
        self.dir = Path(caminho).expanduser()

    def ler(self):
        p = self.dir / ARQUIVO
        if not p.exists():
            return None
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            raise ErroSync(f"Não consegui ler {p}: {e}")

    def gravar(self, env: dict) -> None:
        try:
            self.dir.mkdir(parents=True, exist_ok=True)
            tmp = self.dir / (ARQUIVO + ".tmp")
            tmp.write_text(json.dumps(env, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, self.dir / ARQUIVO)
        except OSError as e:
            raise ErroSync(f"Não consegui gravar na pasta: {e}")


class Drive:
    def __init__(self, cfg: dict):
        self.cfg = cfg

    # --- HTTP
    @staticmethod
    def _http(metodo, url, dados=None, cab=None, esperado_json=True):
        req = urllib.request.Request(url, data=dados, method=metodo, headers=cab or {})
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                corpo = r.read()
        except urllib.error.HTTPError as e:
            corpo = e.read()
            try:
                j = json.loads(corpo)
                err = j.get("error")
                msg = err.get("message") if isinstance(err, dict) else f"{err}: {j.get('error_description', '')}"
            except Exception:
                msg = corpo[:200].decode("utf-8", "replace")
            raise ErroSync(f"Google respondeu {e.code}: {msg}") from None
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise ErroSync(f"Sem conexão com o Google ({getattr(e, 'reason', e)}).") from None
        return json.loads(corpo) if esperado_json and corpo else corpo

    def _token(self) -> str:
        cfg = _ler_cfg()
        if cfg.get("access_token") and float(cfg.get("access_exp", 0)) - 60 > time.time():
            return cfg["access_token"]
        if not cfg.get("refresh_token"):
            raise ErroSync("Conecte sua conta do Google primeiro.")
        r = self._http("POST", "https://oauth2.googleapis.com/token", urllib.parse.urlencode({
            "client_id": cfg.get("client_id", ""), "client_secret": cfg.get("client_secret", ""),
            "refresh_token": cfg["refresh_token"], "grant_type": "refresh_token"}).encode(),
            {"Content-Type": "application/x-www-form-urlencoded"})
        _gravar_cfg(access_token=r["access_token"], access_exp=time.time() + int(r.get("expires_in", 3600)))
        return r["access_token"]

    def _api(self, metodo, url, dados=None, cab=None, esperado_json=True):
        h = {"Authorization": "Bearer " + self._token(), **(cab or {})}
        return self._http(metodo, url, dados, h, esperado_json)

    # --- arquivos
    def _achar(self, q: str):
        r = self._api("GET", "https://www.googleapis.com/drive/v3/files?" + urllib.parse.urlencode({
            "q": q + " and trashed=false", "fields": "files(id,name,createdTime)", "orderBy": "createdTime", "pageSize": 10}))
        return r.get("files", [])

    def _pasta(self) -> str:
        pid = _ler_cfg().get("pasta_id")
        if pid:
            return pid
        achadas = self._achar(f"name='{PASTA_DRIVE}' and mimeType='application/vnd.google-apps.folder'")
        if achadas:
            pid = achadas[0]["id"]
        else:
            pid = self._api("POST", "https://www.googleapis.com/drive/v3/files", json.dumps(
                {"name": PASTA_DRIVE, "mimeType": "application/vnd.google-apps.folder"}).encode(),
                {"Content-Type": "application/json"})["id"]
        _gravar_cfg(pasta_id=pid)
        return pid

    def _arquivo(self, criar=False):
        fid = _ler_cfg().get("arquivo_id")
        if fid:
            return fid
        achados = self._achar(f"name='{ARQUIVO}' and '{self._pasta()}' in parents")
        if achados:
            fid = achados[0]["id"]
        elif criar:
            return None
        else:
            return None
        _gravar_cfg(arquivo_id=fid)
        return fid

    def ler(self):
        fid = self._arquivo()
        if not fid:
            return None
        try:
            return json.loads(self._api("GET", f"https://www.googleapis.com/drive/v3/files/{fid}?alt=media", esperado_json=False))
        except ErroSync as e:
            if "404" in str(e):
                _gravar_cfg(arquivo_id=None)
                return None
            raise

    def gravar(self, env: dict) -> None:
        corpo = json.dumps(env, ensure_ascii=False).encode("utf-8")
        fid = self._arquivo()
        if fid:
            self._api("PATCH", f"https://www.googleapis.com/upload/drive/v3/files/{fid}?uploadType=media", corpo,
                      {"Content-Type": "application/json"})
            return
        limite = "gestor" + uuid.uuid4().hex
        meta = json.dumps({"name": ARQUIVO, "parents": [self._pasta()], "mimeType": "application/json"}).encode()
        multi = (f"--{limite}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n".encode() + meta +
                 f"\r\n--{limite}\r\nContent-Type: application/json\r\n\r\n".encode() + corpo + f"\r\n--{limite}--".encode())
        novo = self._api("POST", "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", multi,
                         {"Content-Type": f"multipart/related; boundary={limite}"})
        _gravar_cfg(arquivo_id=novo["id"])


def _transporte():
    cfg = _ler_cfg()
    modo = cfg.get("modo", "")
    if modo == "pasta":
        return Pasta(cfg.get("pasta", ""))
    if modo == "drive":
        if not cfg.get("refresh_token"):
            raise ErroSync("Conecte sua conta do Google para sincronizar.")
        return Drive(cfg)
    return None


# ------------------------------------------------------------------ login do Google (fluxo “dispositivo”)
def iniciar_login() -> dict:
    cfg = _ler_cfg()
    if not cfg.get("client_id") or not cfg.get("client_secret"):
        raise ErroSync("Preencha o ID do cliente e o segredo do cliente (veja o guia) antes de conectar.")
    r = Drive._http("POST", "https://oauth2.googleapis.com/device/code", urllib.parse.urlencode(
        {"client_id": cfg["client_id"], "scope": ESCOPO}).encode(), {"Content-Type": "application/x-www-form-urlencoded"})
    _login.clear()
    _login.update(device_code=r["device_code"], intervalo=int(r.get("interval", 5)),
                  expira=time.time() + int(r.get("expires_in", 1800)))
    return {"codigo": r["user_code"], "url": r.get("verification_url") or r.get("verification_uri"),
            "expira_em": int(r.get("expires_in", 1800)), "intervalo": _login["intervalo"]}


def consultar_login() -> dict:
    if not _login:
        return {"estado": "erro", "msg": "Nenhum login em andamento."}
    if time.time() > _login["expira"]:
        _login.clear()
        return {"estado": "expirado", "msg": "O código expirou. Gere outro."}
    cfg = _ler_cfg()
    try:
        r = Drive._http("POST", "https://oauth2.googleapis.com/token", urllib.parse.urlencode({
            "client_id": cfg["client_id"], "client_secret": cfg["client_secret"], "device_code": _login["device_code"],
            "grant_type": "urn:ietf:params:oauth:grant-type:device_code"}).encode(),
            {"Content-Type": "application/x-www-form-urlencoded"})
    except ErroSync as e:
        if "authorization_pending" in str(e) or "slow_down" in str(e):
            return {"estado": "pendente"}
        _login.clear()
        return {"estado": "erro", "msg": str(e)}
    _gravar_cfg(refresh_token=r["refresh_token"], access_token=r["access_token"],
                access_exp=time.time() + int(r.get("expires_in", 3600)), modo="drive", erro=None)
    _login.clear()
    return {"estado": "ok"}


# ------------------------------------------------------------------ sincronização
def _envelope(snap: dict, revisao: int, dispositivo: str) -> dict:
    return {"formato": 1, "revisao": revisao, "atualizado_em": datetime.now().isoformat(timespec="seconds"),
            "dispositivo": dispositivo, **{"tabelas": snap["tabelas"]}}


def _dispositivo() -> str:
    cfg = _ler_cfg()
    if not cfg.get("dispositivo"):
        _gravar_cfg(dispositivo=f"pc-{uuid.uuid4().hex[:6]}")
        cfg = _ler_cfg()
    return cfg["dispositivo"]


def _aplicar_remoto(env: dict) -> None:
    global _aplicando
    _aplicando = True
    try:
        with db.transacao() as c:
            importar_snapshot(c, env)
            h = hash_snapshot(exportar_snapshot(c))
            _set(c, revisao=env["revisao"], hash=h, conflito=None, erro=None, ultimo=datetime.now().isoformat(timespec="seconds"))
    finally:
        _aplicando = False
    eventos.publicar("sync_atualizado", usuario="sistema")


def sincronizar(origem: str = "manual") -> dict:
    """Uma rodada completa (ler Drive → baixar/enviar/avisar conflito). Nunca lança: erros ficam no estado."""
    with _TRAVA:
        _estado_volatil["sincronizando"] = True
        try:
            transp = _transporte()
            if transp:
                _rodada(transp)
        except ErroSync as e:
            _gravar_cfg(erro=str(e))
        except Exception as e:  # noqa: BLE001 — a sincronização não pode derrubar o programa
            _gravar_cfg(erro=f"Erro inesperado: {e}")
        finally:
            _estado_volatil["sincronizando"] = False
    return estado()


def _rodada(transp, forcar: str | None = None) -> None:
    dispositivo = _dispositivo()
    remoto = transp.ler()
    with db.leitura() as c:
        snap = exportar_snapshot(c)
    h = hash_snapshot(snap)
    cfg = _ler_cfg()
    base = int(cfg.get("revisao", 0) or 0)
    sujo = h != cfg.get("hash") and not (not cfg.get("hash") and _vazio(snap))

    def enviar(rev):
        transp.gravar(_envelope(snap, rev, dispositivo))
        _gravar_cfg(revisao=rev, hash=h, conflito=None, erro=None, ultimo=datetime.now().isoformat(timespec="seconds"))

    if forcar == "local":
        enviar(max(base, int(remoto["revisao"]) if remoto else 0) + 1)
        return
    if forcar == "drive":
        if not remoto:
            raise ErroSync("Não há dados no Drive para baixar.")
        _aplicar_remoto(remoto)
        return
    if remoto is None:
        if not _vazio(snap):
            enviar(base + 1)
        else:
            _gravar_cfg(erro=None, ultimo=datetime.now().isoformat(timespec="seconds"))
        return
    rr = int(remoto.get("revisao", 0))
    if rr == base:
        if sujo:
            enviar(rr + 1)
        else:
            _gravar_cfg(erro=None, conflito=None, ultimo=datetime.now().isoformat(timespec="seconds"))
    elif rr > base:
        if not sujo:
            _aplicar_remoto(remoto)
        else:
            _gravar_cfg(conflito=json.dumps({"revisao": rr, "atualizado_em": remoto.get("atualizado_em"),
                                             "dispositivo": remoto.get("dispositivo")}), erro=None)
    else:                                  # o Drive voltou para uma revisão menor: este aparelho é a referência
        enviar(base + 1)


def resolver(usar: str) -> dict:
    if usar not in ("drive", "local"):
        raise ErroSync("Escolha “drive” ou “local”.")
    with _TRAVA:
        try:
            transp = _transporte()
            if not transp:
                raise ErroSync("A sincronização não está configurada.")
            _rodada(transp, forcar=usar)
        except ErroSync as e:
            _gravar_cfg(erro=str(e))
    return estado()


def configurar(modo: str, pasta: str | None = None, client_id: str | None = None, client_secret: str | None = None) -> dict:
    if modo not in ("", "nenhum", "pasta", "drive"):
        raise ErroSync("Modo inválido.")
    kv = {"modo": None if modo in ("", "nenhum") else modo}
    if modo == "pasta":
        Pasta(pasta or "")
        kv["pasta"] = (pasta or "").strip()
    if client_id is not None:
        kv["client_id"] = client_id.strip() or None
    if client_secret is not None:
        kv["client_secret"] = client_secret.strip() or None
    if modo == "drive":
        kv["modo"] = "drive" if _ler_cfg().get("refresh_token") else None   # só vale depois do login
    _gravar_cfg(**kv, erro=None)
    if modo == "pasta":
        agendar_envio(1)
    return estado()


def desconectar() -> dict:
    _gravar_cfg(modo=None, refresh_token=None, access_token=None, access_exp=None, arquivo_id=None, pasta_id=None,
                revisao=None, hash=None, conflito=None, erro=None)
    return estado()


def estado() -> dict:
    cfg = _ler_cfg()
    with db.leitura() as c:
        h = hash_snapshot(exportar_snapshot(c))
        vazio = _vazio(exportar_snapshot(c))
    sujo = h != cfg.get("hash") and not (not cfg.get("hash") and vazio)
    modo = cfg.get("modo", "")
    return {
        "plataforma": "desktop", "modo": modo or "nenhum", "pasta": cfg.get("pasta", ""),
        "client_id": cfg.get("client_id", ""), "tem_segredo": bool(cfg.get("client_secret")),
        "conectado": bool(cfg.get("refresh_token")), "ultimo": cfg.get("ultimo"), "revisao": int(cfg.get("revisao", 0) or 0),
        "pendente_envio": bool(modo) and sujo, "conflito": json.loads(cfg["conflito"]) if cfg.get("conflito") else None,
        "erro": cfg.get("erro") or None, "sincronizando": _estado_volatil["sincronizando"],
        "dispositivo": cfg.get("dispositivo", ""),
    }


# ------------------------------------------------------------------ gatilhos automáticos
def agendar_envio(atraso: float = 4.0) -> None:
    global _timer
    if _timer:
        _timer.cancel()
    _timer = threading.Timer(atraso, lambda: sincronizar("automatico"))
    _timer.daemon = True
    _timer.start()


def _ouvinte(msg: dict) -> None:
    if _aplicando or str(msg.get("tipo", "")).startswith(("sync", "alertas", "conectado")):
        return
    try:
        if _ler_cfg().get("modo"):
            agendar_envio()
    except Exception:  # noqa: BLE001
        pass


def _laco_periodico() -> None:
    while True:
        time.sleep(120)
        try:
            if _ler_cfg().get("modo"):
                sincronizar("periodico")
        except Exception:  # noqa: BLE001
            pass


def iniciar() -> None:
    """Chamado na subida do servidor: liga o ouvinte, sincroniza ao abrir e a cada 2 minutos."""
    if _ouvinte not in eventos.corretor.ouvintes:
        eventos.corretor.ouvintes.append(_ouvinte)
    threading.Thread(target=lambda: sincronizar("abertura"), daemon=True).start()
    threading.Thread(target=_laco_periodico, daemon=True).start()
