"""Regras de negócio: projetos, tarefas, dependências, recursos, CPM, alertas.

Funções principais (conforme especificação): criar_projeto, criar_tarefa,
atualizar_progresso, calcular_caminho_critico, verificar_atrasos.
Todas recebem uma conexão SQLite aberta em `db.transacao()`/`db.leitura()`.
"""
from __future__ import annotations

import os
import sqlite3
from collections import defaultdict
from datetime import date, timedelta

from . import cpm, eventos
from .calendario import Calendario

PRIORIDADES = ("baixa", "media", "alta", "urgente")
STATUS_BASE = ("planejado", "em_andamento", "concluido")
TIPOS_RECURSO = ("pessoa", "equipe", "equipamento")


class ErroNegocio(Exception):
    def __init__(self, msg: str, status: int = 400):
        super().__init__(msg)
        self.status = status


# ------------------------------------------------------------------ utilidades
def hoje_padrao() -> date:
    """Hoje; a variável GESTOR_HOJE (AAAA-MM-DD) congela a data para testes."""
    fixo = os.environ.get("GESTOR_HOJE")
    return date.fromisoformat(fixo) if fixo else date.today()


def dias_semana(conn) -> tuple[int, ...]:
    r = conn.execute("SELECT valor FROM config WHERE chave='dias_semana'").fetchone()
    try:
        dias = tuple(sorted({int(x) for x in r["valor"].split(",") if x != ""})) if r else ()
    except ValueError:
        dias = ()
    return dias or (0, 1, 2, 3, 4)


def horas_semana(conn) -> list[float]:
    """Horas de trabalho de cada dia da semana (0=segunda … 6=domingo). Dia fora de dias_semana = 0."""
    dias = dias_semana(conn)
    r = conn.execute("SELECT valor FROM config WHERE chave='horas_semana'").fetchone()
    try:
        guardado = [float(x) for x in r["valor"].split(",")] if r else []
    except ValueError:
        guardado = []
    if len(guardado) != 7:
        guardado = [8.0] * 7
    return [(guardado[i] if guardado[i] > 0 else 8.0) if i in dias else 0.0 for i in range(7)]


def _horas_do_dia(d: date, cal: Calendario, horas: list[float]) -> float:
    """Horas de trabalho em uma data (exceção 'trabalhado' usa a jornada do dia da semana, ou a maior)."""
    if not cal.eh_util(d):
        return 0.0
    h = horas[d.weekday()]
    return h if h > 0 else max(horas)


def horas_entre(cal: Calendario, horas: list[float], ini: date, fim: date) -> float:
    total, d = 0.0, ini
    while d <= fim:
        total += _horas_do_dia(d, cal, horas)
        d += timedelta(days=1)
    return round(total, 2)


def calendario(conn) -> Calendario:
    exc = tuple((r["data"], bool(r["util"])) for r in
                conn.execute("SELECT data, util FROM calendario_excecoes ORDER BY data"))
    return Calendario.obter(dias_semana(conn), exc)


def _d(txt) -> date | None:
    if txt in (None, ""):
        return None
    try:
        return date.fromisoformat(str(txt)[:10])
    except ValueError:
        raise ErroNegocio(f"Data inválida: {txt!r} (use AAAA-MM-DD).")


def _hist(conn, tarefa, usuario, campo, antigo, novo):
    if str(antigo) == str(novo):
        return
    conn.execute(
        "INSERT INTO historico (tarefa_id, tarefa_nome, projeto_id, usuario, campo, valor_antigo, valor_novo)"
        " VALUES (?,?,?,?,?,?,?)",
        (tarefa["id"], tarefa["nome"], tarefa["projeto_id"], usuario, campo,
         None if antigo is None else str(antigo), None if novo is None else str(novo)),
    )


def _tarefa(conn, tid: int) -> sqlite3.Row:
    r = conn.execute("SELECT * FROM tarefas WHERE id=?", (tid,)).fetchone()
    if not r:
        raise ErroNegocio("Tarefa não encontrada.", 404)
    return r


def _projeto(conn, pid: int) -> sqlite3.Row:
    r = conn.execute("SELECT * FROM projetos WHERE id=?", (pid,)).fetchone()
    if not r:
        raise ErroNegocio("Projeto não encontrado.", 404)
    return r


def _tem_filhos(conn, tid: int) -> bool:
    return conn.execute("SELECT 1 FROM tarefas WHERE pai_id=? LIMIT 1", (tid,)).fetchone() is not None


def _prioridade(v):
    if v not in PRIORIDADES:
        raise ErroNegocio(f"Prioridade inválida: {v!r}. Use {', '.join(PRIORIDADES)}.")
    return v


# ------------------------------------------------------------------ projetos
def criar_projeto(conn, dados: dict, usuario: str = "sistema") -> dict:
    nome = (dados.get("nome") or "").strip()
    if not nome:
        raise ErroNegocio("Informe o nome do projeto.")
    ini, fim = _d(dados.get("data_inicio")), _d(dados.get("data_fim_prevista"))
    if ini and fim and fim < ini:
        raise ErroNegocio("A data fim prevista não pode ser anterior ao início.")
    cur = conn.execute(
        "INSERT INTO projetos (nome, cliente, data_inicio, data_fim_prevista, status, responsavel)"
        " VALUES (?,?,?,?,?,?)",
        (nome, dados.get("cliente") or "", ini and ini.isoformat(), fim and fim.isoformat(),
         dados.get("status") or "planejado", dados.get("responsavel") or ""),
    )
    pid = cur.lastrowid
    eventos.publicar("projeto_criado", projeto_id=pid, usuario=usuario)
    return {"id": pid}


def duplicar_projeto(conn, pid: int, dados: dict, usuario: str = "sistema") -> dict:
    """Copia o projeto (tarefas, hierarquia, dependências e alocações) como modelo, zerando o andamento.

    Com `data_inicio`, desloca todas as datas pelo mesmo número de dias úteis.
    """
    p = _projeto(conn, pid)
    nome = (dados.get("nome") or "").strip() or f"{p['nome']} (cópia)"
    novo_ini = _d(dados.get("data_inicio"))
    tarefas = [dict(r) for r in conn.execute("SELECT * FROM tarefas WHERE projeto_id=? ORDER BY id", (pid,))]
    cal = calendario(conn)
    ini_ant = _d(p["data_inicio"]) or (min((date.fromisoformat(t["data_inicio"]) for t in tarefas), default=None))
    desl = 0
    if novo_ini and ini_ant:
        try:
            desl = cal.indice(novo_ini) - cal.indice(ini_ant)
        except ValueError:
            desl = 0

    def mover(d: date | None):
        if d is None or not desl:
            return d
        try:
            return cal.data(cal.indice(d) + desl)
        except ValueError:
            return d

    fim_prev = _d(p["data_fim_prevista"])
    cur = conn.execute(
        "INSERT INTO projetos (nome, cliente, data_inicio, data_fim_prevista, status, responsavel) VALUES (?,?,?,?,?,?)",
        (nome, p["cliente"], (novo_ini or ini_ant) and (novo_ini or ini_ant).isoformat(),
         mover(fim_prev) and mover(fim_prev).isoformat(), "planejado", p["responsavel"]))
    novo = cur.lastrowid
    ids: dict[int, int] = {}
    for t in tarefas:
        di, df = mover(date.fromisoformat(t["data_inicio"])), mover(date.fromisoformat(t["data_fim"]))
        c = conn.execute(
            "INSERT INTO tarefas (projeto_id, nome, data_inicio, data_fim, duracao, percentual, responsavel, prioridade,"
            " status, marco, ordem, notas, resumo) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (novo, t["nome"], di.isoformat(), df.isoformat(), t["duracao"], 0, t["responsavel"], t["prioridade"],
             "planejado", t["marco"], t["ordem"], t["notas"], t["resumo"]))
        ids[t["id"]] = c.lastrowid
    for t in tarefas:
        if t["pai_id"] in ids:
            conn.execute("UPDATE tarefas SET pai_id=? WHERE id=?", (ids[t["pai_id"]], ids[t["id"]]))
    for d in conn.execute("SELECT * FROM dependencias WHERE tarefa_id IN (SELECT id FROM tarefas WHERE projeto_id=?)", (pid,)).fetchall():
        if d["predecessora_id"] in ids:
            conn.execute("INSERT INTO dependencias (tarefa_id, predecessora_id, tipo, lag) VALUES (?,?,?,?)",
                         (ids[d["tarefa_id"]], ids[d["predecessora_id"]], d["tipo"], d["lag"]))
    for a in conn.execute("SELECT * FROM alocacoes WHERE tarefa_id IN (SELECT id FROM tarefas WHERE projeto_id=?)", (pid,)).fetchall():
        conn.execute("INSERT INTO alocacoes (tarefa_id, recurso_id, percentual) VALUES (?,?,?)",
                     (ids[a["tarefa_id"]], a["recurso_id"], a["percentual"]))
    recalcular(conn, novo, usuario)
    eventos.publicar("projeto_criado", projeto_id=novo, usuario=usuario)
    return {"id": novo, "tarefas": len(ids)}


def atualizar_projeto(conn, pid: int, dados: dict, usuario: str = "sistema") -> dict:
    atual = _projeto(conn, pid)
    campos = {}
    for k in ("nome", "cliente", "responsavel", "status"):
        if k in dados and dados[k] is not None:
            campos[k] = str(dados[k]).strip()
    if "nome" in campos and not campos["nome"]:
        raise ErroNegocio("Informe o nome do projeto.")
    for k in ("data_inicio", "data_fim_prevista"):
        if k in dados:
            d = _d(dados[k])
            campos[k] = d.isoformat() if d else None
    ini = campos.get("data_inicio", atual["data_inicio"])
    fim = campos.get("data_fim_prevista", atual["data_fim_prevista"])
    if ini and fim and fim < ini:
        raise ErroNegocio("A data fim prevista não pode ser anterior ao início.")
    if campos:
        sets = ", ".join(f"{k}=?" for k in campos)
        conn.execute(f"UPDATE projetos SET {sets} WHERE id=?", (*campos.values(), pid))
    eventos.publicar("projeto_atualizado", projeto_id=pid, usuario=usuario)
    return {"id": pid}


def excluir_projeto(conn, pid: int, usuario: str = "sistema") -> None:
    _projeto(conn, pid)
    conn.execute("DELETE FROM projetos WHERE id=?", (pid,))
    eventos.publicar("projeto_excluido", projeto_id=pid, usuario=usuario)


# ------------------------------------------------------------------ recálculo
def recalcular(conn, projeto_id: int, usuario: str = "sistema (dependência)",
               compactar: bool = False) -> list[int]:
    """Reagenda todo o projeto (datas dependentes + CPM + resumos).

    Retorna os ids das tarefas-folha cujas datas mudaram.
    """
    cal = calendario(conn)
    rows = conn.execute("SELECT * FROM tarefas WHERE projeto_id=?", (projeto_id,)).fetchall()
    if not rows:
        return []
    deps = [
        (d["predecessora_id"], d["tarefa_id"], d["lag"])
        for d in conn.execute(
            "SELECT d.* FROM dependencias d JOIN tarefas t ON t.id=d.tarefa_id WHERE t.projeto_id=?",
            (projeto_id,),
        )
    ]
    entrada = []
    for r in rows:
        i = cal.indice(date.fromisoformat(r["data_inicio"]))
        entrada.append(dict(
            id=r["id"], pai_id=r["pai_id"], projeto_id=projeto_id,
            S=i + 1 if r["marco"] else i, dur=r["duracao"], marco=bool(r["marco"]),
            percentual=r["percentual"],
        ))
    res = cpm.agendar(entrada, deps, compactar=compactar)

    mudou = []
    for r in rows:
        x = res[r["id"]]
        ini, fim = cal.data(x["ia"]).isoformat(), cal.data(x["ib"]).isoformat()
        dur = 0 if r["marco"] else (x["dur"] if x["resumo"] else r["duracao"])
        if x["resumo"]:
            dur = x["dur"]
        pct = x["percentual"] if x["resumo"] else r["percentual"]
        novo = (ini, fim, dur, pct, x["folga"], int(x["critica"]), int(x["resumo"]))
        velho = (r["data_inicio"], r["data_fim"], r["duracao"], r["percentual"],
                 r["folga"], r["critica"], r["resumo"])
        if novo == velho:
            continue
        conn.execute(
            "UPDATE tarefas SET data_inicio=?, data_fim=?, duracao=?, percentual=?, folga=?,"
            " critica=?, resumo=?, atualizado_em=datetime('now','localtime') WHERE id=?",
            (*novo, r["id"]),
        )
        if not x["resumo"] and (ini != r["data_inicio"] or fim != r["data_fim"]):
            _hist(conn, r, usuario, "data_inicio", r["data_inicio"], ini)
            _hist(conn, r, usuario, "data_fim", r["data_fim"], fim)
            mudou.append(r["id"])
    return mudou


def calcular_caminho_critico(conn, projeto_id: int) -> dict:
    """Tarefas que, se atrasarem, atrasam o projeto inteiro."""
    _projeto(conn, projeto_id)
    recalcular(conn, projeto_id)
    rows = conn.execute(
        "SELECT * FROM tarefas WHERE projeto_id=? AND critica=1 AND resumo=0 ORDER BY data_inicio, id",
        (projeto_id,),
    ).fetchall()
    todas = conn.execute(
        "SELECT MIN(data_inicio) i, MAX(data_fim) f FROM tarefas WHERE projeto_id=? AND resumo=0",
        (projeto_id,),
    ).fetchone()
    cal = calendario(conn)
    dur = None
    if todas["i"]:
        dur = cal.dias_uteis_entre(date.fromisoformat(todas["i"]), date.fromisoformat(todas["f"]))
    return {
        "projeto_id": projeto_id,
        "tarefas": [r["id"] for r in rows],
        "nomes": [r["nome"] for r in rows],
        "inicio": todas["i"], "fim": todas["f"], "duracao_dias_uteis": dur,
    }


def compactar_projeto(conn, projeto_id: int, usuario: str) -> list[int]:
    _projeto(conn, projeto_id)
    mudou = recalcular(conn, projeto_id, usuario=f"{usuario} (compactar)", compactar=True)
    eventos.publicar("recalculo", projeto_id=projeto_id, usuario=usuario, afetadas=mudou)
    return mudou


# ------------------------------------------------------------------ tarefas
def _resolver_datas(cal: Calendario, marco: bool, inicio: date, fim: date | None,
                    duracao: int | None) -> tuple[date, date, int]:
    try:
        ini = cal.util_a_partir(inicio)
        if marco:
            return ini, ini, 0
        if fim is not None:
            return ini, cal.data(cal.indice_anterior(fim)) if fim >= ini else ini, cal.dias_uteis_entre(ini, fim)
        d = max(1, int(duracao or 1))
        return ini, cal.fim_por_duracao(ini, d), d
    except ValueError as e:
        raise ErroNegocio(str(e))


def _status_por_pct(pct: int, status_pedido: str | None, atual: str) -> str:
    if pct >= 100:
        return "concluido"
    if pct > 0:
        return "em_andamento"
    if status_pedido in ("planejado", "em_andamento"):
        return status_pedido
    return atual if atual != "concluido" else "planejado"


def _pct(v) -> int:
    try:
        p = int(round(float(v)))
    except (TypeError, ValueError):
        raise ErroNegocio("Percentual inválido.")
    if not 0 <= p <= 100:
        raise ErroNegocio("O percentual deve estar entre 0 e 100.")
    return p


def _capacidade(v) -> int:
    try:
        c = int(round(float(v)))
    except (TypeError, ValueError):
        raise ErroNegocio("Capacidade inválida.")
    if not 1 <= c <= 1000:
        raise ErroNegocio("A capacidade deve estar entre 1 e 1000 (%).")
    return c


def _proxima_ordem(conn, projeto_id, pai_id) -> int:
    r = conn.execute(
        "SELECT COALESCE(MAX(ordem),0)+1 n FROM tarefas WHERE projeto_id=? AND pai_id IS ?",
        (projeto_id, pai_id),
    ).fetchone()
    return r["n"]


def _virar_resumo(conn, pai, usuario):
    """Quem ganha filhos vira resumo: perde dependências próprias."""
    if pai["marco"]:
        raise ErroNegocio("Um marco não pode ter subtarefas.")
    n = conn.execute(
        "DELETE FROM dependencias WHERE tarefa_id=? OR predecessora_id=?", (pai["id"], pai["id"])
    ).rowcount
    if n:
        _hist(conn, pai, usuario, "predecessoras", "(com dependências)", "(virou resumo — removidas)")
    conn.execute("DELETE FROM alocacoes WHERE tarefa_id=?", (pai["id"],))


def criar_tarefa(conn, dados: dict, usuario: str = "sistema") -> dict:
    nome = (dados.get("nome") or "").strip()
    if not nome:
        raise ErroNegocio("Informe o nome da tarefa.")
    pai = None
    pai_id = dados.get("pai_id")
    if pai_id:
        pai = _tarefa(conn, pai_id)
        projeto_id = pai["projeto_id"]
        if dados.get("projeto_id") and dados["projeto_id"] != projeto_id:
            raise ErroNegocio("A tarefa pai pertence a outro projeto.")
    else:
        projeto_id = dados.get("projeto_id")
        if not projeto_id:
            raise ErroNegocio("Informe o projeto da tarefa.")
    proj = _projeto(conn, projeto_id)
    cal = calendario(conn)

    marco = bool(dados.get("marco"))
    inicio = (_d(dados.get("data_inicio")) or (_d(pai["data_inicio"]) if pai else None)
              or _d(proj["data_inicio"]) or hoje_padrao())
    duracao = dados.get("duracao")
    fim = _d(dados.get("data_fim")) if duracao in (None, "") else None
    ini, fim, dur = _resolver_datas(cal, marco, inicio, fim, duracao)

    pct = _pct(dados.get("percentual") or 0)
    if marco and pct not in (0, 100):
        pct = 100 if pct >= 50 else 0
    status = _status_por_pct(pct, dados.get("status"), "planejado")
    prio = _prioridade(dados.get("prioridade") or "media")

    if pai:
        _virar_resumo(conn, pai, usuario)
    cur = conn.execute(
        "INSERT INTO tarefas (projeto_id, pai_id, nome, data_inicio, data_fim, duracao, percentual,"
        " responsavel, prioridade, status, marco, ordem, notas) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (projeto_id, pai_id or None, nome, ini.isoformat(), fim.isoformat(), dur, pct,
         (dados.get("responsavel") or "").strip(), prio, status, int(marco),
         _proxima_ordem(conn, projeto_id, pai_id or None), dados.get("notas") or ""),
    )
    tid = cur.lastrowid
    t = _tarefa(conn, tid)
    _hist(conn, t, usuario, "criada", None, nome)
    if dados.get("predecessoras"):
        definir_predecessoras(conn, tid, dados["predecessoras"], usuario, _registrar=False)
    if dados.get("alocacoes"):
        definir_alocacoes(conn, tid, dados["alocacoes"], usuario, _registrar=False)
    afetadas = recalcular(conn, projeto_id)
    eventos.publicar("tarefa_criada", tarefa_id=tid, projeto_id=projeto_id, usuario=usuario,
                     nome=nome, afetadas=afetadas)
    return {"id": tid, "afetadas": afetadas}


CAMPOS_SIMPLES = ("nome", "responsavel", "prioridade", "notas")


def atualizar_tarefa(conn, tid: int, dados: dict, usuario: str = "sistema") -> dict:
    t = _tarefa(conn, tid)
    resumo = _tem_filhos(conn, tid)
    cal = calendario(conn)
    upd: dict = {}

    if "nome" in dados:
        nome = (dados["nome"] or "").strip()
        if not nome:
            raise ErroNegocio("Informe o nome da tarefa.")
        upd["nome"] = nome
    if "responsavel" in dados:
        upd["responsavel"] = (dados["responsavel"] or "").strip()
    if "notas" in dados:
        upd["notas"] = dados["notas"] or ""
    if "prioridade" in dados:
        upd["prioridade"] = _prioridade(dados["prioridade"])

    tocou_datas = any(k in dados for k in ("data_inicio", "data_fim", "duracao", "marco"))
    tocou_prog = "percentual" in dados or "status" in dados
    if resumo and (tocou_datas or tocou_prog):
        raise ErroNegocio(
            "Tarefa-resumo: datas e progresso são calculados a partir das subtarefas. Edite as subtarefas."
        )

    inicio_pedido = None
    if tocou_datas:
        marco = bool(dados["marco"]) if "marco" in dados else bool(t["marco"])
        inicio = _d(dados.get("data_inicio")) or date.fromisoformat(t["data_inicio"])
        inicio_pedido = inicio
        fim = _d(dados.get("data_fim")) if "data_fim" in dados else None
        dur = dados.get("duracao") if "duracao" in dados else None
        fim_atual = date.fromisoformat(t["data_fim"])
        # prioridade: fim alterado > duração alterada > mantém duração
        if fim is not None and fim != fim_atual:
            dur = None
        else:
            fim = None
            if dur in (None, "") or int(dur) == t["duracao"]:
                dur = t["duracao"] if not (t["marco"] and not marco) else 1
            else:
                dur = int(dur)
        if marco and not t["marco"]:
            dur = 0
        ini, fimc, d = _resolver_datas(cal, marco, inicio, fim, dur)
        upd.update(data_inicio=ini.isoformat(), data_fim=fimc.isoformat(), duracao=d, marco=int(marco))
        if marco and t["percentual"] not in (0, 100):
            upd["percentual"] = 0

    if tocou_prog:
        pct = _pct(dados["percentual"]) if "percentual" in dados else t["percentual"]
        status = dados.get("status")
        if status == "atrasado":
            status = None
        if status is not None and status not in STATUS_BASE:
            raise ErroNegocio(f"Status inválido: {status!r}.")
        if "percentual" not in dados and status:
            # movimento no Kanban: o status manda no percentual
            if status == "concluido":
                pct = 100
            elif status == "planejado":
                pct = 0
            elif status == "em_andamento" and pct in (0, 100):
                pct = 0 if t["percentual"] == 0 else 90
        if "percentual" in dados and t["marco"]:
            pct = 100 if pct >= 50 else 0
        upd["percentual"] = pct
        upd["status"] = _status_por_pct(pct, status, t["status"])

    for k, v in upd.items():
        _hist(conn, t, usuario, k, t[k], v)
    if upd:
        sets = ", ".join(f"{k}=?" for k in upd)
        conn.execute(
            f"UPDATE tarefas SET {sets}, atualizado_em=datetime('now','localtime') WHERE id=?",
            (*upd.values(), tid),
        )
    if "predecessoras" in dados and dados["predecessoras"] is not None:
        if resumo:
            raise ErroNegocio("Tarefa-resumo não pode ter predecessoras; ligue as subtarefas.")
        definir_predecessoras(conn, tid, dados["predecessoras"], usuario)
    if "alocacoes" in dados and dados["alocacoes"] is not None:
        definir_alocacoes(conn, tid, dados["alocacoes"], usuario)

    if "projeto_id" in dados and dados["projeto_id"] not in (None, t["projeto_id"]):
        raise ErroNegocio("Para trocar de projeto, crie a tarefa no projeto de destino.")

    afetadas = [a for a in recalcular(conn, t["projeto_id"]) if a != tid]
    novo = _tarefa(conn, tid)
    ajustada = bool(
        inicio_pedido and not novo["marco"]
        and novo["data_inicio"] != cal.util_a_partir(inicio_pedido).isoformat()
    ) or bool(inicio_pedido and novo["marco"] and novo["data_inicio"] != cal.util_a_partir(inicio_pedido).isoformat())

    if upd.get("percentual") == 100 and t["percentual"] != 100:
        tipo = "tarefa_concluida"
    elif tocou_datas or afetadas:
        tipo = "tarefa_movida"
    else:
        tipo = "tarefa_atualizada"
    eventos.publicar(tipo, tarefa_id=tid, projeto_id=t["projeto_id"], usuario=usuario,
                     nome=novo["nome"], afetadas=afetadas)
    return {"id": tid, "afetadas": afetadas, "ajustada_por_dependencia": ajustada}


def atualizar_progresso(conn, tid: int, percentual: int, usuario: str = "sistema") -> dict:
    return atualizar_tarefa(conn, tid, {"percentual": percentual}, usuario)


# ------------------------------------------------------------------ linha de base e apontamentos
def salvar_baseline(conn, pid: int, usuario: str = "sistema") -> dict:
    """Guarda início/fim/duração atuais de todas as tarefas do projeto como linha de base (substitui a anterior)."""
    _projeto(conn, pid)
    conn.execute("DELETE FROM baselines WHERE projeto_id=?", (pid,))
    conn.execute("INSERT INTO baselines (tarefa_id, projeto_id, inicio, fim, duracao)"
                 " SELECT id, projeto_id, data_inicio, data_fim, duracao FROM tarefas WHERE projeto_id=?", (pid,))
    n = conn.execute("SELECT COUNT(*) n FROM baselines WHERE projeto_id=?", (pid,)).fetchone()["n"]
    eventos.publicar("recalculo", projeto_id=pid, usuario=usuario, afetadas=[])
    return {"tarefas": n}


def limpar_baseline(conn, pid: int, usuario: str = "sistema") -> dict:
    _projeto(conn, pid)
    conn.execute("DELETE FROM baselines WHERE projeto_id=?", (pid,))
    eventos.publicar("recalculo", projeto_id=pid, usuario=usuario, afetadas=[])
    return {"ok": True}


def registrar_apontamento(conn, tid: int, dados: dict, usuario: str = "sistema") -> dict:
    t = _tarefa(conn, tid)
    if t["resumo"] or t["marco"]:
        raise ErroNegocio("Aponte horas em uma tarefa (não em resumo ou marco).")
    d = _d(dados.get("data")) or hoje_padrao()
    try:
        h = round(float(dados.get("horas")), 2)
    except (TypeError, ValueError):
        raise ErroNegocio("Informe as horas trabalhadas.")
    if not (0 < h <= 24):
        raise ErroNegocio("As horas devem estar entre 0 e 24.")
    cur = conn.execute("INSERT INTO apontamentos (tarefa_id, data, horas, recurso, nota) VALUES (?,?,?,?,?)",
                       (tid, d.isoformat(), h, (dados.get("recurso") or "").strip(), (dados.get("nota") or "").strip()))
    _hist(conn, t, usuario, "horas_apontadas", None, f"{h:g} h em {d.isoformat()}")
    eventos.publicar("recalculo", projeto_id=t["projeto_id"], usuario=usuario, afetadas=[])
    return {"id": cur.lastrowid}


def excluir_apontamento(conn, aid: int, usuario: str = "sistema") -> None:
    a = conn.execute("SELECT * FROM apontamentos WHERE id=?", (aid,)).fetchone()
    if not a:
        raise ErroNegocio("Apontamento não encontrado.", 404)
    t = _tarefa(conn, a["tarefa_id"])
    conn.execute("DELETE FROM apontamentos WHERE id=?", (aid,))
    _hist(conn, t, usuario, "horas_removidas", f"{a['horas']:g} h em {a['data']}", None)
    eventos.publicar("recalculo", projeto_id=t["projeto_id"], usuario=usuario, afetadas=[])


def listar_apontamentos(conn, tarefa_id=None, projeto_id=None, desde=None) -> list[dict]:
    where, args = [], []
    if tarefa_id:
        where.append("a.tarefa_id=?"); args.append(tarefa_id)
    if projeto_id:
        where.append("t.projeto_id=?"); args.append(projeto_id)
    if desde:
        where.append("a.data>=?"); args.append(desde)
    rows = conn.execute(
        "SELECT a.id, a.tarefa_id, t.nome AS tarefa, t.projeto_id, a.data, a.horas, a.recurso, a.nota"
        " FROM apontamentos a JOIN tarefas t ON t.id=a.tarefa_id"
        f"{' WHERE ' + ' AND '.join(where) if where else ''} ORDER BY a.data DESC, a.id DESC", args)
    return [dict(r) for r in rows]


def excluir_tarefa(conn, tid: int, usuario: str = "sistema") -> None:
    t = _tarefa(conn, tid)
    _hist(conn, t, usuario, "excluida", t["nome"], None)
    conn.execute("DELETE FROM tarefas WHERE id=?", (tid,))
    afetadas = recalcular(conn, t["projeto_id"])
    eventos.publicar("tarefa_excluida", tarefa_id=tid, projeto_id=t["projeto_id"], usuario=usuario,
                     nome=t["nome"], afetadas=afetadas)


def mover_tarefa(conn, tid: int, direcao: str, usuario: str = "sistema") -> dict:
    """cima | baixo | recuar (vira filha da irmã anterior) | avancar (sobe um nível)."""
    t = _tarefa(conn, tid)
    pid = t["projeto_id"]

    def irmas(pai):
        return [r["id"] for r in conn.execute(
            "SELECT id FROM tarefas WHERE projeto_id=? AND pai_id IS ? ORDER BY ordem, id", (pid, pai))]

    def gravar(pai, ids):
        for n, i in enumerate(ids, 1):
            conn.execute("UPDATE tarefas SET ordem=? WHERE id=?", (n, i))

    lista = irmas(t["pai_id"])
    pos = lista.index(tid)
    if direcao in ("cima", "baixo"):
        alvo = pos - 1 if direcao == "cima" else pos + 1
        if 0 <= alvo < len(lista):
            lista[pos], lista[alvo] = lista[alvo], lista[pos]
            gravar(t["pai_id"], lista)
    elif direcao == "recuar":
        if pos == 0:
            raise ErroNegocio("Não há tarefa anterior no mesmo nível para receber esta como subtarefa.")
        novo_pai = _tarefa(conn, lista[pos - 1])
        _virar_resumo(conn, novo_pai, usuario)
        lista.pop(pos)
        gravar(t["pai_id"], lista)
        conn.execute("UPDATE tarefas SET pai_id=?, ordem=? WHERE id=?",
                     (novo_pai["id"], _proxima_ordem(conn, pid, novo_pai["id"]), tid))
        _hist(conn, t, usuario, "pai", t["pai_id"], novo_pai["id"])
    elif direcao == "avancar":
        if t["pai_id"] is None:
            raise ErroNegocio("A tarefa já está no nível mais alto.")
        pai = _tarefa(conn, t["pai_id"])
        avos = irmas(pai["pai_id"])
        avos.insert(avos.index(pai["id"]) + 1, tid)
        conn.execute("UPDATE tarefas SET pai_id=? WHERE id=?", (pai["pai_id"], tid))
        gravar(pai["pai_id"], avos)
        gravar(pai["id"], [i for i in irmas(pai["id"]) if i != tid])
        _hist(conn, t, usuario, "pai", t["pai_id"], pai["pai_id"])
    else:
        raise ErroNegocio("Direção inválida.")
    afetadas = recalcular(conn, pid)
    eventos.publicar("tarefa_movida", tarefa_id=tid, projeto_id=pid, usuario=usuario,
                     nome=t["nome"], afetadas=afetadas)
    return {"id": tid}


# ------------------------------------------------------------------ dependências e recursos
def definir_predecessoras(conn, tid: int, lista: list[dict], usuario="sistema", _registrar=True) -> None:
    t = _tarefa(conn, tid)
    if _tem_filhos(conn, tid):
        raise ErroNegocio("Tarefa-resumo não pode ter predecessoras; ligue as subtarefas.")
    antigas = conn.execute(
        "SELECT predecessora_id p, lag FROM dependencias WHERE tarefa_id=? ORDER BY predecessora_id", (tid,)
    ).fetchall()
    outras = [
        (d["predecessora_id"], d["tarefa_id"]) for d in conn.execute(
            "SELECT d.* FROM dependencias d JOIN tarefas x ON x.id=d.tarefa_id"
            " WHERE x.projeto_id=? AND d.tarefa_id<>?", (t["projeto_id"], tid))
    ]
    novas = {}
    for item in lista:
        pid = int(item["predecessora_id"] if "predecessora_id" in item else item["id"])
        lag = int(item.get("lag") or 0)
        p = _tarefa(conn, pid)
        if p["projeto_id"] != t["projeto_id"]:
            raise ErroNegocio("Predecessora de outro projeto não é permitida.")
        if _tem_filhos(conn, pid):
            raise ErroNegocio(f"'{p['nome']}' é tarefa-resumo; ligue uma de suas subtarefas.")
        if cpm.cria_ciclo(outras + list(novas), pid, tid) or pid == tid:
            raise ErroNegocio(f"Dependência circular: '{p['nome']}' já depende (direta ou indiretamente) de '{t['nome']}'.", 409)
        novas[(pid, tid)] = lag
    conn.execute("DELETE FROM dependencias WHERE tarefa_id=?", (tid,))
    for (pid, _), lag in novas.items():
        conn.execute("INSERT INTO dependencias (tarefa_id, predecessora_id, tipo, lag) VALUES (?,?,'FS',?)",
                     (tid, pid, lag))
    if _registrar:
        fmt = lambda xs: ", ".join(f"{p}{'%+d' % l if l else ''}" for p, l in xs) or "(nenhuma)"
        _hist(conn, t, usuario, "predecessoras",
              fmt([(a["p"], a["lag"]) for a in antigas]), fmt([(p, l) for (p, _), l in novas.items()]))


def definir_alocacoes(conn, tid: int, lista: list[dict], usuario="sistema", _registrar=True) -> None:
    t = _tarefa(conn, tid)
    antigas = conn.execute(
        "SELECT r.nome, a.percentual FROM alocacoes a JOIN recursos r ON r.id=a.recurso_id"
        " WHERE a.tarefa_id=? ORDER BY r.nome", (tid,)).fetchall()
    novas = {}
    for item in lista:
        rid = item.get("recurso_id")
        if not rid and item.get("nome"):
            r = conn.execute("SELECT id FROM recursos WHERE nome=?", (item["nome"].strip(),)).fetchone()
            rid = r["id"] if r else criar_recurso(conn, {"nome": item["nome"]})["id"]
        if not rid or not conn.execute("SELECT 1 FROM recursos WHERE id=?", (rid,)).fetchone():
            raise ErroNegocio("Recurso não encontrado.", 404)
        p = _pct(item.get("percentual", 100))
        if p == 0:
            continue
        novas[int(rid)] = p
    conn.execute("DELETE FROM alocacoes WHERE tarefa_id=?", (tid,))
    for rid, p in novas.items():
        conn.execute("INSERT INTO alocacoes (tarefa_id, recurso_id, percentual) VALUES (?,?,?)", (tid, rid, p))
    if _registrar:
        nomes = {r["id"]: r["nome"] for r in conn.execute("SELECT id, nome FROM recursos")}
        fmt = lambda xs: ", ".join(f"{n} {p}%" for n, p in xs) or "(nenhum)"
        _hist(conn, t, usuario, "recursos", fmt([(a["nome"], a["percentual"]) for a in antigas]),
              fmt(sorted((nomes[r], p) for r, p in novas.items())))


def criar_recurso(conn, dados: dict) -> dict:
    nome = (dados.get("nome") or "").strip()
    if not nome:
        raise ErroNegocio("Informe o nome do recurso.")
    if conn.execute("SELECT 1 FROM recursos WHERE nome=?", (nome,)).fetchone():
        raise ErroNegocio("Já existe um recurso com esse nome.", 409)
    cap = _capacidade(dados.get("capacidade", 100))
    tipo = dados.get("tipo") if dados.get("tipo") in TIPOS_RECURSO else "pessoa"
    cur = conn.execute("INSERT INTO recursos (nome, tipo, capacidade) VALUES (?,?,?)", (nome, tipo, cap))
    eventos.publicar("recurso_alterado")
    return {"id": cur.lastrowid}


def atualizar_recurso(conn, rid: int, dados: dict) -> dict:
    if not conn.execute("SELECT 1 FROM recursos WHERE id=?", (rid,)).fetchone():
        raise ErroNegocio("Recurso não encontrado.", 404)
    campos = {}
    if dados.get("nome"):
        campos["nome"] = dados["nome"].strip()
    if "capacidade" in dados:
        campos["capacidade"] = _capacidade(dados["capacidade"])
    if dados.get("tipo") in TIPOS_RECURSO:
        campos["tipo"] = dados["tipo"]
    if campos:
        try:
            conn.execute(f"UPDATE recursos SET {', '.join(k + '=?' for k in campos)} WHERE id=?",
                         (*campos.values(), rid))
        except sqlite3.IntegrityError:
            raise ErroNegocio("Já existe um recurso com esse nome.", 409)
    eventos.publicar("recurso_alterado")
    return {"id": rid}


def excluir_recurso(conn, rid: int) -> None:
    conn.execute("DELETE FROM recursos WHERE id=?", (rid,))
    eventos.publicar("recurso_alterado")


def listar_recursos(conn) -> list[dict]:
    return [dict(r) for r in conn.execute("SELECT * FROM recursos ORDER BY nome")]


# ------------------------------------------------------------------ calendário do usuário
def obter_calendario(conn) -> dict:
    return {
        "dias_semana": list(dias_semana(conn)),
        "horas_semana": horas_semana(conn),
        "excecoes": [{"data": r["data"], "util": bool(r["util"]), "descricao": r["descricao"]}
                     for r in conn.execute("SELECT * FROM calendario_excecoes ORDER BY data")],
    }


def _recalcular_todos(conn):
    for p in conn.execute("SELECT id FROM projetos").fetchall():
        recalcular(conn, p["id"], usuario="sistema (calendário)")
    eventos.publicar("recalculo")


def definir_dias_semana(conn, dias: list[int]) -> dict:
    """Quais dias da semana têm trabalho (0=segunda … 6=domingo)."""
    try:
        limpo = sorted({int(d) for d in dias})
    except (TypeError, ValueError):
        raise ErroNegocio("Dias da semana inválidos.")
    if not limpo or any(d < 0 or d > 6 for d in limpo):
        raise ErroNegocio("Marque ao menos um dia da semana (0=segunda … 6=domingo).")
    conn.execute("INSERT OR REPLACE INTO config (chave, valor) VALUES ('dias_semana', ?)",
                 (",".join(map(str, limpo)),))
    _recalcular_todos(conn)
    return obter_calendario(conn)


def definir_horas_semana(conn, horas: list[float]) -> dict:
    """Jornada (horas) de cada dia da semana; dia com 0 h não tem trabalho."""
    try:
        h = [round(float(x), 2) for x in horas]
    except (TypeError, ValueError):
        raise ErroNegocio("Horas inválidas.")
    if len(h) != 7 or any(x < 0 or x > 24 for x in h):
        raise ErroNegocio("Informe as horas (0 a 24) de cada dia da semana, de segunda a domingo.")
    dias = [i for i, x in enumerate(h) if x > 0]
    if not dias:
        raise ErroNegocio("Pelo menos um dia da semana precisa ter horas de trabalho.")
    conn.execute("INSERT OR REPLACE INTO config (chave, valor) VALUES ('horas_semana', ?)", (",".join(f"{x:g}" for x in h),))
    conn.execute("INSERT OR REPLACE INTO config (chave, valor) VALUES ('dias_semana', ?)", (",".join(map(str, dias)),))
    _recalcular_todos(conn)
    return obter_calendario(conn)


def definir_excecao(conn, data: str, util: bool, descricao: str = "") -> dict:
    """Marca uma data como folga (util=False) ou dia trabalhado (util=True), valendo mais que a semana."""
    d = _d(data)
    if not d:
        raise ErroNegocio("Informe a data.")
    conn.execute("INSERT OR REPLACE INTO calendario_excecoes (data, util, descricao) VALUES (?,?,?)",
                 (d.isoformat(), int(bool(util)), descricao or ""))
    _recalcular_todos(conn)
    return obter_calendario(conn)


def remover_excecao(conn, data: str) -> dict:
    conn.execute("DELETE FROM calendario_excecoes WHERE data=?", (data,))
    _recalcular_todos(conn)
    return obter_calendario(conn)


# ------------------------------------------------------------------ consultas
def _status_efetivo(status: str, pct: int, data_fim: str, hoje: date) -> str:
    if pct >= 100:
        return "concluido"
    if data_fim < hoje.isoformat():
        return "atrasado"
    return status


def _carga(conn, hoje: date) -> dict:
    """Carga por pessoa/recurso e tarefas em sobrecarga.

    Alocação efetiva de uma tarefa aberta: as alocações explícitas; se não houver,
    o responsável com 100%.
    """
    cal = calendario(conn)
    cap = {r["nome"]: r["capacidade"] for r in conn.execute("SELECT nome, capacidade FROM recursos")}
    aloc = defaultdict(list)
    for a in conn.execute("SELECT a.tarefa_id, r.nome, a.percentual FROM alocacoes a JOIN recursos r ON r.id=a.recurso_id"):
        aloc[a["tarefa_id"]].append((a["nome"], a["percentual"]))
    tarefas = conn.execute(
        "SELECT id, data_inicio, data_fim, responsavel, marco, duracao FROM tarefas"
        " WHERE resumo=0 AND percentual<100 AND marco=0").fetchall()
    dias = defaultdict(lambda: defaultdict(int))          # nome -> idx -> total%
    por_tarefa = defaultdict(list)                          # nome -> [(tid, ia, ib, pct)]
    abertas = defaultdict(int)
    dias_pessoa = defaultdict(float)
    for t in tarefas:
        alvos = aloc.get(t["id"]) or ([(t["responsavel"], 100)] if t["responsavel"] else [])
        if not alvos:
            continue
        ia = cal.indice(date.fromisoformat(t["data_inicio"]))
        ib = cal.indice_anterior(date.fromisoformat(t["data_fim"]))
        for nome, p in alvos:
            abertas[nome] += 1
            dias_pessoa[nome] += (ib - ia + 1) * p / 100
            por_tarefa[nome].append((t["id"], ia, ib))
            for i in range(ia, ib + 1):
                dias[nome][i] += p
    pessoas, tarefas_sobre = [], set()
    for nome in sorted(abertas):
        c = cap.get(nome, 100)
        mapa = dias[nome]
        sobre = {i for i, v in mapa.items() if v > c}
        for tid, ia, ib in por_tarefa[nome]:
            if any(i in sobre for i in range(ia, ib + 1)):
                tarefas_sobre.add(tid)
        # janelas consecutivas com o mesmo total em sobrecarga
        janelas, atual = [], None
        for i in sorted(sobre):
            if atual and atual["fim_i"] == i - 1 and atual["total"] == mapa[i]:
                atual["fim_i"] = i
            else:
                atual = {"ini_i": i, "fim_i": i, "total": mapa[i]}
                janelas.append(atual)
        pessoas.append({
            "nome": nome, "capacidade": c, "tarefas_abertas": abertas[nome],
            "dias_pessoa": round(dias_pessoa[nome], 1),
            "pico_pct": max(mapa.values()) if mapa else 0,
            "dias_sobrecarga": len(sobre),
            "sobrecargas": [{"inicio": cal.data(j["ini_i"]).isoformat(),
                             "fim": cal.data(j["fim_i"]).isoformat(), "total_pct": j["total"]}
                            for j in janelas[:20]],
        })
    return {"pessoas": pessoas, "tarefas_sobrecarregadas": tarefas_sobre}


def agenda_recursos(conn, inicio: str | None = None, dias: int = 42, hoje: date | None = None) -> dict:
    """Onde cada recurso (pessoa, equipe, caminhão…) está a cada dia, e se há conflito.

    Considera tarefas abertas. Sem alocação explícita, o responsável conta como 100%.
    """
    hoje = hoje or hoje_padrao()
    cal = calendario(conn)
    hs = horas_semana(conn)
    ini = _d(inicio) or (hoje - timedelta(days=hoje.weekday()))
    dias = max(7, min(int(dias), 120))
    datas = [ini + timedelta(days=i) for i in range(dias)]
    cap = {r["nome"]: (r["capacidade"], r["tipo"]) for r in conn.execute("SELECT nome, capacidade, tipo FROM recursos")}
    proj = {p["id"]: p["nome"] for p in conn.execute("SELECT id, nome FROM projetos")}
    aloc = defaultdict(list)
    for a in conn.execute("SELECT a.tarefa_id, r.nome, a.percentual FROM alocacoes a JOIN recursos r ON r.id=a.recurso_id"):
        aloc[a["tarefa_id"]].append((a["nome"], a["percentual"]))
    por_nome = defaultdict(lambda: [[] for _ in datas])
    for t in conn.execute("SELECT id, nome, projeto_id, data_inicio, data_fim, responsavel FROM tarefas"
                          " WHERE resumo=0 AND marco=0 AND percentual<100"):
        alvos = aloc.get(t["id"]) or ([(t["responsavel"], 100)] if t["responsavel"] else [])
        ti, tf = date.fromisoformat(t["data_inicio"]), date.fromisoformat(t["data_fim"])
        for nome, p in alvos:
            for k, d in enumerate(datas):
                if ti <= d <= tf and cal.eh_util(d):
                    por_nome[nome][k].append({"tarefa_id": t["id"], "tarefa": t["nome"], "projeto_id": t["projeto_id"],
                                              "projeto": proj.get(t["projeto_id"], ""), "pct": p})
    recursos = []
    nomes = sorted(set(por_nome) | set(cap), key=lambda n: (cap.get(n, (0, "z"))[1] != "equipamento", n.lower()))
    for nome in nomes:
        c, tipo = cap.get(nome, (100, "pessoa"))
        celulas = []
        for itens in por_nome[nome] if nome in por_nome else [[] for _ in datas]:
            total = sum(i["pct"] for i in itens)
            celulas.append({"total": total, "conflito": total > c, "itens": itens})
        recursos.append({"nome": nome, "tipo": tipo, "capacidade": c, "celulas": celulas,
                         "dias_conflito": sum(1 for x in celulas if x["conflito"])})
    return {"inicio": ini.isoformat(), "hoje": hoje.isoformat(),
            "dias": [{"data": d.isoformat(), "util": cal.eh_util(d), "horas": _horas_do_dia(d, cal, hs)} for d in datas],
            "projetos": [{"id": pid, "nome": n} for pid, n in sorted(proj.items())],
            "recursos": recursos}


def carga_trabalho(conn, hoje: date | None = None) -> list[dict]:
    return _carga(conn, hoje or hoje_padrao())["pessoas"]


def listar_tarefas(conn, hoje: date | None = None, projeto_id=None, responsavel=None,
                   status=None, prazo=None, q=None) -> list[dict]:
    """Tarefas em ordem de árvore (EDT), com predecessoras, alocações e status efetivo."""
    hoje = hoje or hoje_padrao()
    where, args = [], []
    if projeto_id:
        where.append("projeto_id=?"); args.append(projeto_id)
    rows = conn.execute(
        f"SELECT * FROM tarefas {'WHERE ' + ' AND '.join(where) if where else ''}"
        " ORDER BY projeto_id, ordem, id", args).fetchall()
    deps = defaultdict(list)
    for d in conn.execute("SELECT * FROM dependencias"):
        deps[d["tarefa_id"]].append({"predecessora_id": d["predecessora_id"], "lag": d["lag"], "tipo": d["tipo"]})
    aloc = defaultdict(list)
    for a in conn.execute("SELECT a.tarefa_id, a.recurso_id, r.nome, a.percentual FROM alocacoes a JOIN recursos r ON r.id=a.recurso_id"):
        aloc[a["tarefa_id"]].append({"recurso_id": a["recurso_id"], "nome": a["nome"], "percentual": a["percentual"]})
    sobre = _carga(conn, hoje)["tarefas_sobrecarregadas"]
    cal_h, horas_h = calendario(conn), horas_semana(conn)
    base = {b["tarefa_id"]: b for b in conn.execute("SELECT * FROM baselines")}
    real = {a["tarefa_id"]: a["h"] for a in conn.execute("SELECT tarefa_id, SUM(horas) h FROM apontamentos GROUP BY tarefa_id")}

    def var_dias(atual: str, antes: str) -> int:
        return cal_h.indice_anterior(date.fromisoformat(atual)) - cal_h.indice_anterior(date.fromisoformat(antes))

    filhos = defaultdict(list)
    for r in rows:
        filhos[(r["projeto_id"], r["pai_id"])].append(r)
    saida: list[dict] = []

    def visitar(pid_proj, pai, nivel, prefixo):
        for n, r in enumerate(filhos[(pid_proj, pai)], 1):
            wbs = f"{prefixo}{n}"
            d = dict(r)
            d.update(
                marco=bool(r["marco"]), critica=bool(r["critica"]), resumo=bool(r["resumo"]),
                wbs=wbs, nivel=nivel, predecessoras=deps.get(r["id"], []),
                alocacoes=aloc.get(r["id"], []), sobrecarga=r["id"] in sobre,
                status_base=r["status"],
            )
            b = base.get(r["id"])
            d["base_inicio"], d["base_fim"] = (b["inicio"], b["fim"]) if b else (None, None)
            d["var_inicio"] = var_dias(r["data_inicio"], b["inicio"]) if b else None
            d["var_fim"] = var_dias(r["data_fim"], b["fim"]) if b else None
            saida.append(d)
            idx = len(saida) - 1
            visitar(pid_proj, r["id"], nivel + 1, wbs + ".")
            if filhos[(pid_proj, r["id"])]:
                sub = [x for x in saida[idx + 1:] if x["nivel"] == nivel + 1]
                d["status"] = _status_resumo(d["percentual"], [x["status"] for x in sub])
                d["atraso_dias"] = 0
                d["horas"] = round(sum(x["horas"] for x in sub), 2)
                d["horas_realizadas"] = round(sum(x["horas_realizadas"] for x in sub), 2)
            else:
                d["horas_realizadas"] = round(real.get(r["id"], 0.0), 2)
                d["horas"] = 0.0 if r["marco"] else horas_entre(cal_h, horas_h, date.fromisoformat(r["data_inicio"]), date.fromisoformat(r["data_fim"]))
                d["status"] = _status_efetivo(r["status"], r["percentual"], r["data_fim"], hoje)
                d["atraso_dias"] = (hoje - date.fromisoformat(r["data_fim"])).days if d["status"] == "atrasado" else 0

    for proj in sorted({r["projeto_id"] for r in rows}):
        visitar(proj, None, 0, "")

    def passa(t):
        if responsavel and t["responsavel"] != responsavel and not any(a["nome"] == responsavel for a in t["alocacoes"]):
            return False
        if status and t["status"] != status:
            return False
        if q and q.lower() not in t["nome"].lower():
            return False
        if prazo:
            if t["percentual"] >= 100:
                return False
            fim = date.fromisoformat(t["data_fim"])
            if prazo == "atrasadas" and not fim < hoje:
                return False
            if prazo in ("7", "30") and not (hoje <= fim <= hoje + timedelta(days=int(prazo))):
                return False
        return True

    return [t for t in saida if passa(t)]


def _status_resumo(pct: int, filhos: list[str]) -> str:
    if pct >= 100:
        return "concluido"
    if "atrasado" in filhos:
        return "atrasado"
    if pct > 0 or "em_andamento" in filhos or "concluido" in filhos:
        return "em_andamento"
    return "planejado"


def verificar_atrasos(conn, hoje: date | None = None, dias_alerta: int = 3) -> dict:
    """Alertas: atrasadas (fim < hoje e < 100%) e as que vencem em até `dias_alerta` dias."""
    hoje = hoje or hoje_padrao()
    proj = {p["id"]: p["nome"] for p in conn.execute("SELECT id, nome FROM projetos")}
    atrasadas, vencendo = [], []
    for t in listar_tarefas(conn, hoje):
        if t["resumo"] or t["percentual"] >= 100:
            continue
        item = {"id": t["id"], "nome": t["nome"], "projeto_id": t["projeto_id"],
                "projeto": proj.get(t["projeto_id"], ""), "responsavel": t["responsavel"],
                "data_fim": t["data_fim"], "percentual": t["percentual"], "marco": t["marco"],
                "prioridade": t["prioridade"], "critica": t["critica"]}
        fim = date.fromisoformat(t["data_fim"])
        if fim < hoje:
            item["atraso_dias"] = (hoje - fim).days
            atrasadas.append(item)
        elif fim <= hoje + timedelta(days=dias_alerta):
            item["dias_restantes"] = (fim - hoje).days
            vencendo.append(item)
    atrasadas.sort(key=lambda x: (-x["atraso_dias"], x["nome"]))
    vencendo.sort(key=lambda x: (x["dias_restantes"], x["nome"]))
    return {"hoje": hoje.isoformat(), "atrasadas": atrasadas, "vencendo": vencendo}


def _resumo_projetos(conn, tarefas: list[dict], hoje: date) -> list[dict]:
    saida = []
    for p in conn.execute("SELECT * FROM projetos ORDER BY id"):
        folhas = [t for t in tarefas if t["projeto_id"] == p["id"] and not t["resumo"]]
        d = dict(p)
        d["n_tarefas"] = len(folhas)
        d["n_atrasadas"] = sum(1 for t in folhas if t["status"] == "atrasado")
        d["n_concluidas"] = sum(1 for t in folhas if t["status"] == "concluido")
        peso = sum(t["duracao"] for t in folhas)
        d["progresso"] = round(sum(t["duracao"] * t["percentual"] for t in folhas) / peso) if peso else (
            round(sum(t["percentual"] for t in folhas) / len(folhas)) if folhas else 0)
        d["inicio_real"] = min((t["data_inicio"] for t in folhas), default=None)
        d["fim_calculado"] = max((t["data_fim"] for t in folhas), default=None)
        d["desvio_dias"] = None
        if d["fim_calculado"] and p["data_fim_prevista"]:
            d["desvio_dias"] = (date.fromisoformat(d["fim_calculado"]) - date.fromisoformat(p["data_fim_prevista"])).days
        if folhas:
            if all(t["percentual"] >= 100 for t in folhas):
                d["status"] = "concluido"
            elif d["n_atrasadas"] or (d["desvio_dias"] or 0) > 0:
                d["status"] = "atrasado"
            elif any(t["percentual"] > 0 or t["status"] == "em_andamento" for t in folhas):
                d["status"] = "em_andamento"
            else:
                d["status"] = "planejado"
        d["status_manual"] = p["status"]
        saida.append(d)
    return saida


def gantt_data(conn, projeto_id=None, hoje: date | None = None) -> dict:
    """Tudo que a interface precisa em uma única chamada."""
    hoje = hoje or hoje_padrao()
    todas = listar_tarefas(conn, hoje)
    projetos = _resumo_projetos(conn, todas, hoje)
    tarefas = [t for t in todas if not projeto_id or t["projeto_id"] == projeto_id]
    links = [
        {"de": p["predecessora_id"], "para": t["id"], "lag": p["lag"], "tipo": p["tipo"]}
        for t in tarefas for p in t["predecessoras"]
    ]
    return {
        "hoje": hoje.isoformat(), "projetos": projetos, "tarefas": tarefas, "ligacoes": links,
        "recursos": listar_recursos(conn), "calendario": obter_calendario(conn),
        "alertas": verificar_atrasos(conn, hoje),
    }


def dashboard(conn, hoje: date | None = None) -> dict:
    hoje = hoje or hoje_padrao()
    todas = listar_tarefas(conn, hoje)
    folhas = [t for t in todas if not t["resumo"]]
    projetos = _resumo_projetos(conn, todas, hoje)
    al = verificar_atrasos(conn, hoje, dias_alerta=7)
    nomes = {p["id"]: p["nome"] for p in projetos}
    marcos = [
        {"id": t["id"], "nome": t["nome"], "projeto": nomes[t["projeto_id"]], "data": t["data_fim"],
         "dias": (date.fromisoformat(t["data_fim"]) - hoje).days, "critica": t["critica"]}
        for t in folhas if t["marco"] and t["percentual"] < 100
        and date.fromisoformat(t["data_fim"]) <= hoje + timedelta(days=90)
    ]
    marcos.sort(key=lambda m: m["data"])
    total = len(folhas)
    cont = lambda s: sum(1 for t in folhas if t["status"] == s)
    peso = sum(t["duracao"] for t in folhas)
    return {
        "hoje": hoje.isoformat(),
        "resumo": {
            "projetos": len(projetos), "tarefas": total,
            "concluidas": cont("concluido"), "em_andamento": cont("em_andamento"),
            "planejadas": cont("planejado"), "atrasadas": cont("atrasado"),
            "criticas_abertas": sum(1 for t in folhas if t["critica"]),
            "progresso_geral": round(sum(t["duracao"] * t["percentual"] for t in folhas) / peso) if peso else 0,
        },
        "projetos": projetos, "atrasadas": al["atrasadas"][:30], "vencendo": al["vencendo"],
        "proximos_marcos": marcos[:15], "carga": carga_trabalho(conn, hoje),
    }


def historico(conn, tarefa_id=None, projeto_id=None, limite: int = 200) -> list[dict]:
    where, args = [], []
    if tarefa_id:
        where.append("tarefa_id=?"); args.append(tarefa_id)
    if projeto_id:
        where.append("projeto_id=?"); args.append(projeto_id)
    sql = "SELECT * FROM historico" + (" WHERE " + " AND ".join(where) if where else "")
    return [dict(r) for r in conn.execute(sql + " ORDER BY id DESC LIMIT ?", (*args, min(limite, 1000)))]


def historico_completo(conn) -> list[dict]:
    """Todo o histórico, do mais antigo ao mais novo (para exportação)."""
    return [dict(r) for r in conn.execute("SELECT * FROM historico ORDER BY id")]


# ------------------------------------------------------------------ nivelamento de recursos
def _conflitos_recursos(conn, cal: Calendario) -> list[dict]:
    """Dias em que um recurso é pedido acima da capacidade, do mais cedo para o mais tarde."""
    cap = {r["nome"]: r["capacidade"] for r in conn.execute("SELECT nome, capacidade FROM recursos")}
    aloc = defaultdict(list)
    for a in conn.execute("SELECT a.tarefa_id, r.nome, a.percentual FROM alocacoes a JOIN recursos r ON r.id=a.recurso_id"):
        aloc[a["tarefa_id"]].append((a["nome"], a["percentual"]))
    mapa = defaultdict(list)                                  # (nome, idx) -> contribuintes
    for t in conn.execute("SELECT id, projeto_id, data_inicio, data_fim, responsavel, percentual FROM tarefas"
                          " WHERE resumo=0 AND marco=0 AND percentual<100"):
        alvos = aloc.get(t["id"]) or ([(t["responsavel"], 100)] if t["responsavel"] else [])
        ia = cal.indice(date.fromisoformat(t["data_inicio"]))
        ib = cal.indice_anterior(date.fromisoformat(t["data_fim"]))
        for nome, p in alvos:
            for i in range(ia, ib + 1):
                mapa[(nome, i)].append({"tid": t["id"], "pid": t["projeto_id"], "pct": p, "ia": ia, "ib": ib,
                                        "feito": t["percentual"]})
    out = []
    for (nome, i), itens in mapa.items():
        if sum(x["pct"] for x in itens) > cap.get(nome, 100):
            out.append({"recurso": nome, "idx": i, "itens": itens})
    out.sort(key=lambda c: (c["idx"], c["recurso"]))
    return out


def nivelar_recursos(conn, usuario: str = "sistema (nivelamento)", limite: int = 500) -> dict:
    """Resolve conflitos de recursos atrasando o início de tarefas.

    Regra de prioridade: a obra que começa primeiro (empate: a mais antiga) mantém as datas;
    a tarefa da obra posterior é a que espera. Tarefas já iniciadas (% > 0) não são movidas.
    O atraso é o mínimo necessário (começa no dia útil seguinte ao fim de quem já ocupa o recurso)
    e as dependentes são reagendadas em cascata. Quem chama decide se confirma ou desfaz a transação.
    """
    cal = calendario(conn)
    ordem = {p["id"]: k for k, p in enumerate(conn.execute("SELECT id FROM projetos ORDER BY data_inicio, id"))}
    nomes = {p["id"]: p["nome"] for p in conn.execute("SELECT id, nome FROM projetos")}
    antes = len(_conflitos_recursos(conn, cal))
    original = {t["id"]: (t["data_inicio"], t["data_fim"])
                for t in conn.execute("SELECT id, data_inicio, data_fim FROM tarefas WHERE resumo=0")}
    movidas: dict[int, bool] = {}
    ignorar: set = set()
    sem_solucao: list[dict] = []
    for _ in range(limite):
        pend = [c for c in _conflitos_recursos(conn, cal) if (c["recurso"], c["idx"]) not in ignorar]
        if not pend:
            break
        c = pend[0]
        itens = c["itens"]
        # quem espera: a tarefa da obra posterior, e dentro dela a que começa depois
        candidatas = [x for x in itens if x["feito"] == 0]
        if not candidatas or len(itens) < 2:
            ignorar.add((c["recurso"], c["idx"]))
            sem_solucao.append({"recurso": c["recurso"], "data": cal.data(c["idx"]).isoformat(),
                                "motivo": "todas as tarefas em conflito já foram iniciadas"})
            continue
        perdedora = max(candidatas, key=lambda x: (ordem.get(x["pid"], 0), x["ia"], x["tid"]))
        outros = [x for x in itens if x["tid"] != perdedora["tid"]]
        novo_idx = min(x["ib"] for x in outros) + 1
        nova = cal.data(novo_idx)
        antiga = _tarefa(conn, perdedora["tid"])
        if nova.isoformat() <= antiga["data_inicio"]:
            ignorar.add((c["recurso"], c["idx"]))
            sem_solucao.append({"recurso": c["recurso"], "data": cal.data(c["idx"]).isoformat(),
                                "motivo": "não foi possível adiar a tarefa"})
            continue
        atualizar_tarefa(conn, perdedora["tid"], {"data_inicio": nova.isoformat()}, usuario)
        movidas[perdedora["tid"]] = True
    else:
        sem_solucao.append({"recurso": "", "data": "", "motivo": "limite de iterações atingido"})

    mudou = []
    for t in conn.execute("SELECT id, nome, projeto_id, data_inicio, data_fim FROM tarefas WHERE resumo=0"):
        ini0, fim0 = original.get(t["id"], (t["data_inicio"], t["data_fim"]))
        if (ini0, fim0) != (t["data_inicio"], t["data_fim"]):
            mudou.append({"tarefa_id": t["id"], "tarefa": t["nome"], "projeto_id": t["projeto_id"],
                          "projeto": nomes.get(t["projeto_id"], ""), "de_inicio": ini0, "de_fim": fim0,
                          "para_inicio": t["data_inicio"], "para_fim": t["data_fim"],
                          "direta": t["id"] in movidas})
    mudou.sort(key=lambda x: (x["projeto_id"], x["para_inicio"]))
    fins = []
    for p in conn.execute("SELECT id, nome, data_fim_prevista FROM projetos ORDER BY id"):
        f = conn.execute("SELECT MAX(data_fim) f FROM tarefas WHERE projeto_id=? AND resumo=0", (p["id"],)).fetchone()["f"]
        fins.append({"projeto_id": p["id"], "projeto": p["nome"], "fim_calculado": f, "fim_previsto": p["data_fim_prevista"]})
    return {"conflitos_antes": antes, "conflitos_depois": len(_conflitos_recursos(conn, cal)),
            "tarefas": mudou, "sem_solucao": sem_solucao, "projetos": fins}
