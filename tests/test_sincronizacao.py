"""Sincronização: pasta compartilhada e Drive simulado, com dois “aparelhos” (dois bancos)."""
import json
import re
import urllib.parse

import pytest

from backend import db, servico, sincronizacao as sy


@pytest.fixture
def aparelhos(tmp_path, monkeypatch):
    class Ap:
        def __init__(self, nome):
            self.arq = str(tmp_path / f"{nome}.db")
            self.entrar(); db.iniciar_banco()

        def entrar(self):
            monkeypatch.setenv("GESTOR_DB", self.arq)

    monkeypatch.setattr(sy, "agendar_envio", lambda *a, **k: None)
    return Ap("a"), Ap("b"), tmp_path


def _criar(ap, nome="Obra"):
    ap.entrar()
    with db.transacao() as c:
        p = servico.criar_projeto(c, {"nome": nome, "data_inicio": "2026-10-05"}, "t")["id"]
        servico.criar_tarefa(c, {"projeto_id": p, "nome": "T1", "data_inicio": "2026-10-05", "duracao": 3}, "t")
    return p


def _dados(ap):
    ap.entrar()
    with db.leitura() as c:
        return servico.gantt_data(c)["tarefas"], sy.hash_snapshot(sy.exportar_snapshot(c))


def test_snapshot_ida_e_volta(aparelhos):
    a, b, _ = aparelhos
    _criar(a)
    a.entrar()
    with db.leitura() as c:
        snap = sy.exportar_snapshot(c)
    b.entrar()
    with db.transacao() as c:
        sy.importar_snapshot(c, snap)
    assert _dados(a)[1] == _dados(b)[1]
    assert _dados(a)[0] == _dados(b)[0]


def test_pasta_baixa_envia_e_detecta_conflito(aparelhos):
    a, b, tmp = aparelhos
    pasta = str(tmp / "drive")
    _criar(a)
    a.entrar(); sy.configurar("pasta", pasta); e = sy.sincronizar()
    assert e["erro"] is None and e["revisao"] == 1 and not e["pendente_envio"]
    # B novo (vazio): baixa sozinho
    b.entrar(); sy.configurar("pasta", pasta); e = sy.sincronizar()
    assert e["revisao"] == 1 and e["conflito"] is None and _dados(a)[0] == _dados(b)[0]
    # B altera e envia; A (sem mudanças) se atualiza
    _criar(b, "Outra obra"); b.entrar(); assert sy.estado()["pendente_envio"]
    assert sy.sincronizar()["revisao"] == 2
    a.entrar(); assert sy.sincronizar()["revisao"] == 2 and _dados(a)[1] == _dados(b)[1]
    # os dois alteram: conflito, nada é sobrescrito
    _criar(a, "Só no A"); _criar(b, "Só no B")
    b.entrar(); assert sy.sincronizar()["revisao"] == 3
    a.entrar(); e = sy.sincronizar()
    assert e["conflito"] and e["conflito"]["revisao"] == 3 and e["pendente_envio"]
    nomes = lambda: {t["nome"] for t in _dados(a)[0]}
    with db.leitura() as c:
        assert "Só no A" in {p["nome"] for p in servico.gantt_data(c)["projetos"]}
    # escolher o do Drive
    e = sy.resolver("drive")
    assert e["conflito"] is None and not e["pendente_envio"]
    with db.leitura() as c:
        assert {p["nome"] for p in servico.gantt_data(c)["projetos"]} == {"Obra", "Outra obra", "Só no B"}
    # novo conflito e escolher o local
    _criar(a, "Local vence"); _criar(b, "Remoto perde"); b.entrar(); sy.sincronizar()
    a.entrar(); assert sy.sincronizar()["conflito"]
    e = sy.resolver("local")
    assert e["conflito"] is None and e["revisao"] == 5
    b.entrar(); sy.sincronizar()
    with db.leitura() as c:
        assert "Local vence" in {p["nome"] for p in servico.gantt_data(c)["projetos"]}


def test_pasta_invalida_e_arquivo_corrompido(aparelhos):
    a, _, tmp = aparelhos
    with pytest.raises(sy.ErroSync):
        sy.configurar("pasta", "")
    (tmp / "p").mkdir()
    (tmp / "p" / sy.ARQUIVO).write_text("{ não é json", encoding="utf-8")
    sy.configurar("pasta", str(tmp / "p"))
    assert "Não consegui ler" in sy.sincronizar()["erro"]
    with pytest.raises(sy.ErroSync):
        with db.transacao() as c:
            sy.importar_snapshot(c, {"formato": 99, "tabelas": {}})


class DriveFalso:
    """Imita só o que o programa usa do Google: device code, token e arquivos."""
    def __init__(self):
        self.arquivos, self.n, self.pendentes, self.refresh = {}, 0, 1, 0

    def __call__(self, metodo, url, dados=None, cab=None, esperado_json=True):
        u = urllib.parse.urlparse(url); q = urllib.parse.parse_qs(u.query)
        if u.path == "/device/code":
            return {"device_code": "dc", "user_code": "ABCD-EFGH", "verification_url": "https://google.com/device", "expires_in": 600, "interval": 5}
        if u.path == "/token":
            f = urllib.parse.parse_qs(dados.decode())
            if f["grant_type"] == ["refresh_token"]:
                self.refresh += 1
                return {"access_token": f"at{self.refresh}", "expires_in": 3600}
            if self.pendentes:
                self.pendentes -= 1
                raise sy.ErroSync("Google respondeu 428: authorization_pending")
            return {"access_token": "at0", "refresh_token": "rt", "expires_in": 3600}
        assert cab["Authorization"].startswith("Bearer at")
        if u.path == "/drive/v3/files" and metodo == "GET":
            qq = q["q"][0]
            if "mimeType='application/vnd.google-apps.folder'" in qq:
                return {"files": [{"id": "pasta1"}] if "pasta1" in self.arquivos else []}
            return {"files": [{"id": i} for i, v in self.arquivos.items() if v is not None and i != "pasta1" and "'pasta1' in parents" in qq]}
        if u.path == "/drive/v3/files" and metodo == "POST":
            self.arquivos["pasta1"] = b""
            return {"id": "pasta1"}
        if u.path == "/upload/drive/v3/files" and metodo == "POST":
            corpo = dados.decode()
            self.n += 1; fid = f"f{self.n}"
            self.arquivos[fid] = re.split(r"Content-Type: application/json\r\n\r\n", corpo)[1].rsplit("\r\n--", 1)[0].encode()
            return {"id": fid}
        m = re.match(r"/(upload/)?drive/v3/files/(\w+)", u.path)
        if m and metodo == "PATCH":
            self.arquivos[m.group(2)] = dados
            return {"id": m.group(2)}
        if m and metodo == "GET":
            return self.arquivos[m.group(2)]
        raise AssertionError((metodo, url))


def test_drive_login_e_sincronizacao(aparelhos, monkeypatch):
    a, b, _ = aparelhos
    falso = DriveFalso()
    monkeypatch.setattr(sy.Drive, "_http", staticmethod(falso))
    monkeypatch.setattr(sy.time, "time", lambda: 1_000_000.0)
    with pytest.raises(sy.ErroSync):
        a.entrar(); sy.iniciar_login()                              # sem credenciais
    for ap in (a, b):
        ap.entrar(); sy.configurar("nenhum", client_id="cid", client_secret="seg")
        l = sy.iniciar_login(); assert l["codigo"] == "ABCD-EFGH"
        assert sy.consultar_login()["estado"] == "pendente"
        falso.pendentes = 0
        assert sy.consultar_login()["estado"] == "ok"
        assert sy.estado()["conectado"] and sy.estado()["modo"] == "drive"
        falso.pendentes = 1
    _criar(a); a.entrar()
    e = sy.sincronizar(); assert e["erro"] is None and e["revisao"] == 1
    assert json.loads(falso.arquivos["f1"])["revisao"] == 1
    b.entrar(); e = sy.sincronizar()
    assert e["revisao"] == 1 and _dados(a)[1] == _dados(b)[1]
    monkeypatch.setattr(sy.time, "time", lambda: 1_000_000.0 + 7200)   # token vencido → renova
    _criar(b, "Do celular"); b.entrar(); assert sy.sincronizar()["revisao"] == 2 and falso.refresh >= 1
    a.entrar(); assert sy.sincronizar()["revisao"] == 2 and _dados(a)[1] == _dados(b)[1]
    sy.desconectar(); assert sy.estado()["modo"] == "nenhum" and not sy.estado()["conectado"]


def test_ouvinte_so_agenda_com_sincronizacao_ligada(aparelhos, monkeypatch):
    a, _, tmp = aparelhos
    chamadas = []
    monkeypatch.setattr(sy, "agendar_envio", lambda *x, **k: chamadas.append(1))
    sy._ouvinte({"tipo": "tarefa_criada"}); assert not chamadas
    sy.configurar("pasta", str(tmp / "d")); chamadas.clear()
    sy._ouvinte({"tipo": "tarefa_criada"}); assert chamadas
    sy._ouvinte({"tipo": "sync_atualizado"}); sy._ouvinte({"tipo": "alertas"}); assert len(chamadas) == 1


def test_snapshot_gerado_pelo_motor_js_e_aceito(aparelhos, monkeypatch):
    """Fixture criada pelo motor JS do celular a partir de um snapshot do Python: tem de voltar idêntica."""
    from pathlib import Path
    fx = Path(__file__).resolve().parent.parent / "mobile" / "tests" / "fixtures"
    if not (fx / "snapshot_js.json").exists():
        pytest.skip("fixtures do celular ausentes")
    monkeypatch.setenv("GESTOR_HOJE", "2026-10-05")      # data usada ao gerar as fixtures
    a, _, _ = aparelhos
    a.entrar()
    esperado = json.loads((fx / "gantt_python.json").read_text(encoding="utf-8"))
    with db.transacao() as c:
        sy.importar_snapshot(c, json.loads((fx / "snapshot_js.json").read_text(encoding="utf-8")))
    with db.leitura() as c:
        assert sy.exportar_snapshot(c)["tabelas"] == json.loads((fx / "snapshot_python.json").read_text(encoding="utf-8"))["tabelas"]
        g = servico.gantt_data(c)
    volateis = {"criado_em", "atualizado_em", "quando"}
    limpar = lambda v: [limpar(x) for x in v] if isinstance(v, list) else (
        {k: limpar(x) for k, x in v.items() if k not in volateis} if isinstance(v, dict) else v)
    assert [t["id"] for t in g["tarefas"]] == [t["id"] for t in esperado["tarefas"]]
    assert limpar(g["projetos"]) == limpar(esperado["projetos"])
