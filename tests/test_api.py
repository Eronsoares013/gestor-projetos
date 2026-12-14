"""Testes de integração da API (SQLite temporário)."""
from datetime import date, timedelta

import pytest
from fastapi.testclient import TestClient


@pytest.fixture
def c(tmp_path, monkeypatch):
    monkeypatch.setenv("GESTOR_DB", str(tmp_path / "t.db"))
    from backend.main import app
    with TestClient(app) as cli:
        yield cli


def mk_proj(c, **k):
    return c.post("/api/projetos", json={"nome": "P", "data_inicio": "2026-09-21", **k}).json()["id"]


def mk_tar(c, pid, nome, **k):
    r = c.post("/api/tarefas", json={"projeto_id": pid, "nome": nome, "data_inicio": "2026-09-21", **k})
    assert r.status_code == 201, r.text
    return r.json()["id"]


def tarefa(c, tid):
    return next(t for t in c.get("/api/tarefas").json() if t["id"] == tid)


def test_dependencia_recalcula_datas_automaticamente(c):
    p = mk_proj(c)
    a = mk_tar(c, p, "A", duracao=3)                        # seg 21 -> qua 23
    b = mk_tar(c, p, "B", duracao=2, predecessoras=[{"predecessora_id": a}])
    assert (tarefa(c, b)["data_inicio"], tarefa(c, b)["data_fim"]) == ("2026-09-24", "2026-09-25")
    r = c.patch(f"/api/tarefas/{a}", json={"duracao": 5}).json()  # A vai até sex 25
    assert r["afetadas"] == [b]
    assert (tarefa(c, b)["data_inicio"], tarefa(c, b)["data_fim"]) == ("2026-09-28", "2026-09-29")


def test_mover_antes_da_predecessora_e_ajustado(c):
    p = mk_proj(c)
    a = mk_tar(c, p, "A", duracao=3)
    b = mk_tar(c, p, "B", duracao=1, predecessoras=[{"predecessora_id": a}])
    r = c.patch(f"/api/tarefas/{b}", json={"data_inicio": "2026-09-21"}).json()
    assert r["ajustada_por_dependencia"] is True
    assert tarefa(c, b)["data_inicio"] == "2026-09-24"


def test_ciclo_retorna_409(c):
    p = mk_proj(c)
    a, b = mk_tar(c, p, "A"), mk_tar(c, p, "B")
    assert c.patch(f"/api/tarefas/{b}", json={"predecessoras": [{"predecessora_id": a}]}).status_code == 200
    r = c.patch(f"/api/tarefas/{a}", json={"predecessoras": [{"predecessora_id": b}]})
    assert r.status_code == 409 and "circular" in r.json()["detail"]


def test_caminho_critico_endpoint(c):
    p = mk_proj(c)
    a = mk_tar(c, p, "A", duracao=2)
    b = mk_tar(c, p, "B", duracao=5, predecessoras=[{"predecessora_id": a}])
    x = mk_tar(c, p, "Curta", duracao=1)
    cc = c.get(f"/api/projetos/{p}/caminho-critico").json()
    assert cc["tarefas"] == [a, b] and x not in cc["tarefas"]
    assert tarefa(c, x)["folga"] > 0


def test_resumo_subtarefas_e_wbs(c):
    p = mk_proj(c)
    pai = mk_tar(c, p, "Fase")
    f1 = mk_tar(c, p, "F1", pai_id=pai, duracao=2, percentual=100)
    f2 = mk_tar(c, p, "F2", pai_id=pai, duracao=2, predecessoras=[{"predecessora_id": f1}])
    t = {x["id"]: x for x in c.get("/api/tarefas").json()}
    assert t[pai]["resumo"] and t[pai]["percentual"] == 50
    assert (t[pai]["data_inicio"], t[pai]["data_fim"]) == ("2026-09-21", "2026-09-24")
    assert (t[f1]["wbs"], t[f2]["wbs"]) == ("1.1", "1.2")
    assert c.patch(f"/api/tarefas/{pai}", json={"percentual": 10}).status_code == 400


def test_atraso_e_alertas(c):
    p = mk_proj(c)
    ontem = (date.today() - timedelta(days=3)).isoformat()
    a = mk_tar(c, p, "Vencida", data_inicio=ontem, duracao=1)
    ok = mk_tar(c, p, "Feita", data_inicio=ontem, duracao=1, percentual=100)
    al = c.get("/api/alertas").json()
    assert [t["id"] for t in al["atrasadas"]] == [a] and ok not in [t["id"] for t in al["atrasadas"]]
    assert tarefa(c, a)["status"] == "atrasado"
    assert c.get("/api/dashboard").json()["resumo"]["atrasadas"] == 1


def test_historico_registra_quem_e_o_que(c):
    p = mk_proj(c)
    a = mk_tar(c, p, "A")
    c.put(f"/api/tarefas/{a}/progresso", json={"percentual": 40}, headers={"X-Usuario": "Maria%20S"})
    h = c.get(f"/api/tarefas/{a}/historico").json()
    ev = next(x for x in h if x["campo"] == "percentual")
    assert (ev["usuario"], ev["valor_antigo"], ev["valor_novo"]) == ("Maria S", "0", "40")


def test_sobrecarga_de_recurso(c):
    p = mk_proj(c)
    r = c.post("/api/recursos", json={"nome": "Bruno"}).json()["id"]
    mk_tar(c, p, "T1", duracao=2, alocacoes=[{"recurso_id": r, "percentual": 100}])
    mk_tar(c, p, "T2", duracao=2, alocacoes=[{"recurso_id": r, "percentual": 50}])
    carga = c.get("/api/recursos").json()["carga"][0]
    assert carga["pico_pct"] == 150 and carga["dias_sobrecarga"] == 2
    assert any(t["sobrecarga"] for t in c.get("/api/tarefas").json())


def test_calendario_do_usuario_recalcula(c):
    p = mk_proj(c)
    a = mk_tar(c, p, "A", duracao=3)                                   # seg 21 -> qua 23
    assert tarefa(c, a)["data_fim"] == "2026-09-23"
    # folga avulsa em terça: a tarefa se estende
    c.post("/api/calendario/excecoes", json={"data": "2026-09-22", "util": False, "descricao": "feriado"})
    assert tarefa(c, a)["data_fim"] == "2026-09-24"
    c.delete("/api/calendario/excecoes/2026-09-22")
    assert tarefa(c, a)["data_fim"] == "2026-09-23"


def test_sabado_trabalhado_e_semana_de_seis_dias(c):
    p = mk_proj(c)
    a = mk_tar(c, p, "A", data_inicio="2026-09-25", duracao=2)         # sexta
    assert tarefa(c, a)["data_fim"] == "2026-09-28"                     # padrão: pula o fim de semana
    c.post("/api/calendario/excecoes", json={"data": "2026-09-26", "util": True})
    assert tarefa(c, a)["data_fim"] == "2026-09-26"                     # sábado trabalhado
    b = mk_tar(c, p, "B", data_inicio="2026-09-26", duracao=1)          # tarefa iniciada no sábado fica no sábado
    assert tarefa(c, b)["data_inicio"] == "2026-09-26"
    r = c.put("/api/calendario/semana", json={"dias": [0, 1, 2, 3, 4, 5]}).json()
    assert r["dias_semana"] == [0, 1, 2, 3, 4, 5]
    assert c.put("/api/calendario/semana", json={"dias": []}).status_code == 400


def test_marco_kanban_e_exportacoes(c):
    p = mk_proj(c)
    a = mk_tar(c, p, "A", duracao=2)
    m = mk_tar(c, p, "Entrega", marco=True, predecessoras=[{"predecessora_id": a}])
    assert tarefa(c, m)["duracao"] == 0 and tarefa(c, m)["data_inicio"] == "2026-09-22"
    c.patch(f"/api/tarefas/{a}", json={"status": "concluido"})
    assert tarefa(c, a)["percentual"] == 100
    for fmt, magic in (("xlsx", b"PK"), ("pdf", b"%PDF"), ("xml", b"<?xml")):
        r = c.get(f"/api/exportar/{fmt}", params={"projeto_id": p})
        assert r.status_code == 200 and r.content.startswith(magic), fmt


def test_mover_hierarquia(c):
    p = mk_proj(c)
    a, b = mk_tar(c, p, "A"), mk_tar(c, p, "B")
    assert c.post(f"/api/tarefas/{b}/mover", json={"direcao": "recuar"}).status_code == 200
    t = {x["id"]: x for x in c.get("/api/tarefas").json()}
    assert t[b]["pai_id"] == a and t[a]["resumo"] and t[b]["wbs"] == "1.1"
    c.post(f"/api/tarefas/{b}/mover", json={"direcao": "avancar"})
    assert {x["id"]: x for x in c.get("/api/tarefas").json()}[b]["pai_id"] is None


def test_corretor_sse_entrega_eventos():
    import asyncio
    from backend import eventos

    async def cenario():
        fila = eventos.corretor.assinar()
        await asyncio.get_running_loop().run_in_executor(None, lambda: eventos.publicar("tarefa_criada", tarefa_id=1))
        msg = await asyncio.wait_for(fila.get(), 2)
        eventos.corretor.cancelar(fila)
        return msg

    assert asyncio.run(cenario())["tipo"] == "tarefa_criada"


def test_exemplo_de_obras_tem_conflito_do_caminhao_e_agenda(c):
    r = c.post("/api/demo")
    assert r.status_code == 201
    assert c.post("/api/demo").status_code == 409                     # não duplica o exemplo
    rec = {x["nome"]: x for x in c.get("/api/recursos").json()["carga"]}
    assert rec["Caminhão Munck"]["dias_sobrecarga"] == 2              # Alfa e Beta pedem o caminhão nos mesmos 2 dias
    ag = c.get("/api/recursos/agenda").json()
    camin = next(x for x in ag["recursos"] if x["nome"] == "Caminhão Munck")
    assert camin["tipo"] == "equipamento" and camin["dias_conflito"] == 2
    assert {i["projeto_id"] for cel in camin["celulas"] if cel["conflito"] for i in cel["itens"]} == {1, 2}
    assert len(ag["projetos"]) == 3 and len(ag["dias"]) == 42


def test_recurso_equipamento(c):
    rid = c.post("/api/recursos", json={"nome": "Guindaste", "tipo": "equipamento"}).json()["id"]
    assert next(x for x in c.get("/api/recursos").json()["recursos"] if x["id"] == rid)["tipo"] == "equipamento"


def test_nivelamento_simula_e_aplica(c):
    c.post("/api/demo")
    antes = {t["id"]: (t["data_inicio"], t["data_fim"]) for t in c.get("/api/tarefas").json()}
    sim = c.post("/api/recursos/nivelar").json()
    assert sim["aplicado"] is False and sim["conflitos_antes"] > 0 and sim["conflitos_depois"] == 0
    assert sim["tarefas"] and all(t["projeto_id"] != 1 for t in sim["tarefas"])   # a obra mais antiga (Alfa) não se move
    depois_sim = {t["id"]: (t["data_inicio"], t["data_fim"]) for t in c.get("/api/tarefas").json()}
    assert depois_sim == antes                                                   # simulação não grava nada
    ok = c.post("/api/recursos/nivelar", params={"aplicar": "true"}).json()
    assert ok["aplicado"] is True and ok["conflitos_depois"] == 0
    ag = c.get("/api/recursos/agenda", params={"dias": 120}).json()
    assert all(r["dias_conflito"] == 0 for r in ag["recursos"])
    assert c.post("/api/recursos/nivelar").json()["tarefas"] == []               # nada mais a fazer


def _montar_exemplo(c):
    p = mk_proj(c, nome="Obra X")
    fase = mk_tar(c, p, "Fase 1")
    a = mk_tar(c, p, "A", pai_id=fase, duracao=3, responsavel="Ana", prioridade="alta", percentual=100)
    b = mk_tar(c, p, "B", pai_id=fase, duracao=2, predecessoras=[{"predecessora_id": a, "lag": 1}])
    m = mk_tar(c, p, "Entrega", marco=True, predecessoras=[{"predecessora_id": b}])
    return p, [a, b, m]


def _comparar(c, p_orig, novo):
    def lst(pid):
        return [(t["wbs"], t["nome"], t["data_inicio"], t["data_fim"], t["duracao"], t["percentual"], t["marco"],
                 sorted(d["lag"] for d in t["predecessoras"]))
                for t in c.get("/api/tarefas", params={"projeto_id": pid}).json()]
    assert lst(p_orig) == lst(novo)


@pytest.mark.parametrize("fmt", ["xlsx", "xml"])
def test_importar_o_que_foi_exportado(c, fmt):
    p, _ = _montar_exemplo(c)
    arq = c.get(f"/api/exportar/{fmt}", params={"projeto_id": p}).content
    r = c.post("/api/importar", content=arq, headers={"X-Nome-Arquivo": f"cron.{fmt}"})
    assert r.status_code == 201, r.text
    novo = r.json()["projetos"][0]
    assert novo["nome"] == "Obra X (importado)" and novo["tarefas"] == 4 and novo["dependencias"] == 2
    _comparar(c, p, novo["projeto_id"])


def test_importar_formatos_invalidos(c):
    assert c.post("/api/importar", content=b"x", headers={"X-Nome-Arquivo": "a.pdf"}).status_code == 400
    assert c.post("/api/importar", content=b"x", headers={"X-Nome-Arquivo": "a.mpp"}).status_code == 400
    assert c.post("/api/importar", content=b"<a/>", headers={"X-Nome-Arquivo": "a.xml"}).status_code == 400
    assert c.post("/api/importar", content=b"lixo", headers={"X-Nome-Arquivo": "a.xlsx"}).status_code == 400
    assert c.get("/api/projetos").json() == []                     # nada foi gravado


def test_importar_xlsx_com_varios_projetos(c):
    _montar_exemplo(c)
    mk_tar(c, mk_proj(c, nome="Outra"), "Solta", duracao=2)
    arq = c.get("/api/exportar/xlsx").content                      # todos os projetos
    r = c.post("/api/importar", content=arq, headers={"X-Nome-Arquivo": "todos.xlsx"}).json()
    assert [x["nome"] for x in r["projetos"]] == ["Obra X (importado)", "Outra (importado)"] or len(r["projetos"]) == 2


def _impressao_digital(cli, pid):
    """Tudo que deve sobreviver a exportar + importar."""
    proj = next(p for p in cli.get("/api/gantt-data").json()["projetos"] if p["id"] == pid)
    tar = cli.get("/api/tarefas", params={"projeto_id": pid}).json()
    return {
        "projeto": (proj["cliente"], proj["responsavel"], proj["data_inicio"], proj["data_fim_prevista"]),
        "tarefas": [(t["wbs"], t["nome"], t["data_inicio"], t["data_fim"], t["duracao"], t["percentual"], t["marco"],
                     t["responsavel"], t["prioridade"], t["notas"], t["status_base"],
                     sorted((d["lag"], next(x["wbs"] for x in tar if x["id"] == d["predecessora_id"])) for d in t["predecessoras"]),
                     sorted((a["nome"], a["percentual"]) for a in t["alocacoes"]))
                    for t in tar],
    }


def _rico(c):
    eq = c.post("/api/recursos", json={"nome": "Equipe X", "tipo": "equipe", "capacidade": 200}).json()["id"]
    ca = c.post("/api/recursos", json={"nome": "Munck", "tipo": "equipamento"}).json()["id"]
    p = c.post("/api/projetos", json={"nome": "Obra Rica", "cliente": "ACME", "responsavel": "Eron",
                                      "data_inicio": "2026-09-21", "data_fim_prevista": "2026-11-30"}).json()["id"]
    fase = mk_tar(c, p, "Fase")
    a = mk_tar(c, p, "A", pai_id=fase, duracao=3, responsavel="Ana", prioridade="urgente", notas="cuidado com o óleo",
               alocacoes=[{"recurso_id": eq, "percentual": 60}, {"recurso_id": ca, "percentual": 100}])
    b = mk_tar(c, p, "B", pai_id=fase, duracao=2, predecessoras=[{"predecessora_id": a, "lag": 2}])
    mk_tar(c, p, "Marco", marco=True, predecessoras=[{"predecessora_id": b}])
    c.put(f"/api/tarefas/{a}/progresso", json={"percentual": 40}, headers={"X-Usuario": "Maria"})
    return p


def test_excel_ida_e_volta_fiel_no_mesmo_banco(c):
    p = _rico(c)
    arq = c.get("/api/exportar/xlsx", params={"projeto_id": p}).content
    r = c.post("/api/importar", content=arq, headers={"X-Nome-Arquivo": "x.xlsx"}).json()
    novo = r["projetos"][0]["projeto_id"]
    assert _impressao_digital(c, p) == _impressao_digital(c, novo)
    h = lambda pid: [(x["usuario"], x["campo"], x["valor_antigo"], x["valor_novo"], x["tarefa_nome"])
                     for x in c.get("/api/historico", params={"projeto_id": pid, "limite": 500}).json()]
    assert any(x[0] == "Maria" and x[1] == "percentual" for x in h(novo))       # autor original preservado
    assert h(novo)[0][1] == "importação" and h(novo)[1:] == h(p)                 # histórico igual + 1 linha da importação


def test_excel_ida_e_volta_fiel_em_banco_novo_com_calendario(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from backend.main import app
    monkeypatch.setenv("GESTOR_DB", str(tmp_path / "a.db"))
    with TestClient(app) as a:
        a.put("/api/calendario/semana", json={"dias": [0, 1, 2, 3, 4, 5]})               # trabalha sábado
        a.post("/api/calendario/excecoes", json={"data": "2026-09-23", "util": False, "descricao": "feriado"})
        p = _rico(a)
        orig = _impressao_digital(a, p)
        arq = a.get("/api/exportar/xlsx", params={"projeto_id": p}).content
    monkeypatch.setenv("GESTOR_DB", str(tmp_path / "b.db"))
    with TestClient(app) as b:
        r = b.post("/api/importar", content=arq, headers={"X-Nome-Arquivo": "x.xlsx"}).json()
        assert b.get("/api/calendario").json()["dias_semana"] == [0, 1, 2, 3, 4, 5]
        assert [e["data"] for e in b.get("/api/calendario").json()["excecoes"]] == ["2026-09-23"]
        assert _impressao_digital(b, r["projetos"][0]["projeto_id"]) == orig
        assert {x["nome"] for x in b.get("/api/recursos").json()["recursos"]} == {"Equipe X", "Munck"}


def test_xml_ida_e_volta_com_recursos_e_responsavel(c):
    p = _rico(c)
    arq = c.get("/api/exportar/xml", params={"projeto_id": p}).content
    r = c.post("/api/importar", content=arq, headers={"X-Nome-Arquivo": "x.xml"}).json()
    a, b = _impressao_digital(c, p), _impressao_digital(c, r["projetos"][0]["projeto_id"])
    assert a["tarefas"] == b["tarefas"]
    assert a["projeto"][:1] + a["projeto"][3:] == b["projeto"][:1] + b["projeto"][3:]     # cliente e fim previsto


def test_duplicar_projeto_como_modelo(c):
    c.post("/api/demo")
    projs = c.get("/api/projetos").json()
    alfa = next(p for p in projs if "Alfa" in p["nome"])
    antes = [t for t in c.get("/api/tarefas", params={"projeto_id": alfa["id"]}).json()]
    r = c.post(f"/api/projetos/{alfa['id']}/duplicar", json={"nome": "Modelo TR-03", "data_inicio": "2027-02-01"})
    assert r.status_code == 201 and r.json()["tarefas"] == len(antes)
    novo = r.json()["id"]
    cop = c.get("/api/tarefas", params={"projeto_id": novo}).json()
    assert len(cop) == len(antes) and all(t["percentual"] == 0 for t in cop)
    assert min(t["data_inicio"] for t in cop) >= "2027-02-01"
    assert [t["wbs"] for t in cop] == [t["wbs"] for t in antes]
    assert sum(len(t["predecessoras"]) for t in cop) == sum(len(t["predecessoras"]) for t in antes)
    assert sum(len(t["alocacoes"]) for t in cop) == sum(len(t["alocacoes"]) for t in antes)
    assert c.post("/api/projetos/9999/duplicar", json={}).status_code == 404


def test_jornada_por_dia_da_semana(c):
    cal = c.get("/api/calendario").json()
    assert cal["horas_semana"] == [8, 8, 8, 8, 8, 0, 0]
    r = c.put("/api/calendario/horas", json={"horas": [8, 8, 8, 8, 8, 4, 0]})
    assert r.status_code == 200 and r.json()["dias_semana"] == [0, 1, 2, 3, 4, 5]
    pid = c.post("/api/projetos", json={"nome": "H", "data_inicio": "2026-10-05"}).json()["id"]
    t = c.post("/api/tarefas", json={"nome": "T", "projeto_id": pid, "data_inicio": "2026-10-05", "duracao": 6}).json()
    tarefa = next(x for x in c.get("/api/tarefas").json() if x["id"] == t["id"])
    assert tarefa["horas"] == 44            # 5 x 8 h + sábado 4 h
    assert c.put("/api/calendario/horas", json={"horas": [0] * 7}).status_code == 400
    assert c.put("/api/calendario/horas", json={"horas": [8, 8]}).status_code == 400


def test_linha_de_base_e_apontamento_de_horas(c):
    c.post("/api/demo")
    pid = c.get("/api/projetos").json()[0]["id"]
    folhas = [t for t in c.get("/api/tarefas", params={"projeto_id": pid}).json() if not t["resumo"] and not t["marco"]]
    t = folhas[0]
    assert t["base_fim"] is None and t["var_fim"] is None
    assert c.post(f"/api/projetos/{pid}/baseline").json()["tarefas"] > 0
    c.patch(f"/api/tarefas/{t['id']}", json={"duracao": t["duracao"] + 2})
    novo = next(x for x in c.get("/api/tarefas", params={"projeto_id": pid}).json() if x["id"] == t["id"])
    assert novo["base_fim"] == t["data_fim"] and novo["var_fim"] == 2 and novo["var_inicio"] == 0
    assert c.post(f"/api/tarefas/{t['id']}/apontamentos", json={"horas": 6.5, "data": t["data_inicio"]}).status_code == 201
    assert c.post(f"/api/tarefas/{t['id']}/apontamentos", json={"horas": 30}).status_code == 400
    res = next(x for x in c.get("/api/tarefas", params={"projeto_id": pid}).json() if x["resumo"])
    assert res["horas_realizadas"] == 6.5
    ap = c.get("/api/apontamentos", params={"tarefa_id": t["id"]}).json()
    assert len(ap) == 1 and ap[0]["horas"] == 6.5
    assert c.delete(f"/api/apontamentos/{ap[0]['id']}").status_code == 200
    assert c.delete(f"/api/projetos/{pid}/baseline").status_code == 200
    assert next(x for x in c.get("/api/tarefas", params={"projeto_id": pid}).json() if x["id"] == t["id"])["base_fim"] is None
