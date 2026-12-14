"""Importação de cronogramas: Excel (.xlsx exportado por este sistema) e XML do MS Project (MSPDI).

Cada projeto encontrado vira um NOVO projeto (nunca sobrescreve um existente; se o nome já existe,
acrescenta “(importado)”). Tudo entra na mesma transação: se algo der errado, nada é gravado.

Excel exportado por aqui: importação completa (projeto, tarefas, dependências, recursos, alocações,
histórico; o calendário só é aplicado se este banco ainda não tem projetos). XML do MS Project: tarefas,
hierarquia, dependências, recursos e alocações; ligações que não são fim-início viram fim-início (com aviso).
"""
from __future__ import annotations

import io
import re
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import date, datetime

from . import servico as s

PRIO_DE_TXT = {"baixa": "baixa", "media": "media", "média": "media", "alta": "alta", "urgente": "urgente"}


def _nome_livre(conn, nome: str) -> str:
    existentes = {r["nome"] for r in conn.execute("SELECT nome FROM projetos")}
    if nome not in existentes:
        return nome
    n = f"{nome} (importado)"
    k = 2
    while n in existentes:
        n, k = f"{nome} (importado {k})", k + 1
    return n


def _recurso(conn, nome: str, tipo: str | None = None, cap: int | None = None) -> int:
    r = conn.execute("SELECT id FROM recursos WHERE nome=?", (nome,)).fetchone()
    if r:
        return r["id"]
    return s.criar_recurso(conn, {"nome": nome, "tipo": tipo or "pessoa", "capacidade": cap or 100})["id"]


def _construir(conn, nome: str, tarefas: list[dict], usuario: str, avisos: list[str], proj: dict | None = None) -> dict:
    """tarefas: dicts com key, pai (key|None), nome, inicio (date|None), dur, marco, pct, resp, prio, notas, preds [(key, lag)]."""
    if not tarefas:
        raise s.ErroNegocio(f"O projeto “{nome}” não tem tarefas para importar.")
    inicios = [t["inicio"] for t in tarefas if t["inicio"]]
    nome_final = _nome_livre(conn, nome)
    proj = proj or {}
    pid = s.criar_projeto(conn, {
        "nome": nome_final, "cliente": proj.get("cliente", ""), "responsavel": proj.get("responsavel", ""),
        "data_inicio": (proj.get("inicio") or (min(inicios) if inicios else None)) and
                       (proj.get("inicio") or min(inicios)).isoformat(),
        "data_fim_prevista": proj["fim_previsto"].isoformat() if proj.get("fim_previsto") else None,
    }, usuario)["id"]
    ids: dict[str, int] = {}
    tem_filho = {t["pai"] for t in tarefas if t["pai"]}
    for t in tarefas:
        folha = t["key"] not in tem_filho
        dados = {"projeto_id": pid, "nome": t["nome"], "responsavel": t["resp"], "prioridade": t["prio"],
                 "notas": t["notas"], "marco": t["marco"] and folha}
        if t["pai"] in ids:
            dados["pai_id"] = ids[t["pai"]]
        if t["inicio"]:
            dados["data_inicio"] = t["inicio"].isoformat()
        if folha:
            dados["percentual"] = t["pct"]
            if t.get("status") in ("planejado", "em_andamento", "concluido"):
                dados["status"] = t["status"]
            if not dados["marco"]:
                dados["duracao"] = max(1, int(t["dur"] or 1))
        ids[t["key"]] = s.criar_tarefa(conn, dados, usuario)["id"]
        if folha and t.get("alocs"):
            s.definir_alocacoes(conn, ids[t["key"]], [
                {"recurso_id": _recurso(conn, n), "percentual": p} for n, p in t["alocs"]], usuario, _registrar=False)
    ligadas = 0
    for t in tarefas:
        lista = []
        for chave, lag in t["preds"]:
            if chave not in ids:
                avisos.append(f"“{t['nome']}”: predecessora {chave} não encontrada — ignorada.")
            elif chave in tem_filho or t["key"] in tem_filho:
                avisos.append(f"“{t['nome']}”: dependência com tarefa-resumo ignorada.")
            else:
                lista.append({"predecessora_id": ids[chave], "lag": lag})
        if lista:
            try:
                s.definir_predecessoras(conn, ids[t["key"]], lista, usuario, _registrar=False)
                ligadas += len(lista)
            except s.ErroNegocio as e:
                avisos.append(f"“{t['nome']}”: {e}")
    s.recalcular(conn, pid)
    return {"projeto_id": pid, "nome": nome_final, "tarefas": len(tarefas), "dependencias": ligadas, "_ids": ids}


# ------------------------------------------------------------------ Excel
def _data(v) -> date | None:
    if v is None or v == "":
        return None
    if isinstance(v, datetime):
        return v.date()
    if isinstance(v, date):
        return v
    txt = str(v).strip()
    for fmt in ("%d/%m/%Y", "%Y-%m-%d", "%d/%m/%y"):
        try:
            return datetime.strptime(txt, fmt).date()
        except ValueError:
            pass
    return None


def _pct(v) -> int:
    try:
        x = float(v)
    except (TypeError, ValueError):
        return 0
    x = x * 100 if x <= 1 else x
    return max(0, min(100, round(x)))


def _abas(wb, nome: str) -> list[tuple]:
    if nome not in wb.sheetnames:
        return []
    linhas = list(wb[nome].iter_rows(values_only=True))
    return [tuple(r) for r in linhas[1:] if any(c not in (None, "") for c in r)]


def _calendario_do_arquivo(conn, wb, tinha_projetos: bool, avisos: list[str]) -> None:
    linhas = _abas(wb, "Calendário")
    if not linhas:
        return
    semana, excecoes, horas = None, {}, None
    for r in linhas:
        if r[0] == "semana":
            semana = sorted({int(x) for x in str(r[1]).split(",") if x.strip().isdigit()})
        elif r[0] == "horas":
            try:
                horas = [float(x) for x in str(r[1]).split(",")]
            except ValueError:
                horas = None
        elif r[0] == "excecao" and _data(r[1]):
            excecoes[_data(r[1]).isoformat()] = (1 if str(r[2]).strip().lower().startswith("s") else 0, str(r[3] or ""))
    atual = s.obter_calendario(conn)
    igual = (semana is None or semana == atual["dias_semana"]) and (
        horas is None or horas == atual["horas_semana"]) and all(
        d in {e["data"] for e in atual["excecoes"]} for d in excecoes)
    if igual:
        return
    if tinha_projetos:
        avisos.append("O calendário de trabalho do arquivo (dias da semana/feriados) é diferente do desta instalação e "
                      "NÃO foi aplicado, para não mexer nos outros projetos. As durações foram mantidas, mas as datas "
                      "finais podem divergir; ajuste em Recursos > Calendário.")
        return
    if semana:
        conn.execute("INSERT OR REPLACE INTO config (chave, valor) VALUES ('dias_semana', ?)", (",".join(map(str, semana)),))
    if horas and len(horas) == 7:
        conn.execute("INSERT OR REPLACE INTO config (chave, valor) VALUES ('horas_semana', ?)", (",".join(f"{x:g}" for x in horas),))
    for d, (util, desc) in excecoes.items():
        conn.execute("INSERT OR REPLACE INTO calendario_excecoes (data, util, descricao) VALUES (?,?,?)", (d, util, desc))
    avisos.append("Calendário de trabalho do arquivo aplicado (esta instalação ainda não tinha projetos).")


def importar_xlsx(conn, conteudo: bytes, usuario: str, nome_arquivo: str = "") -> dict:
    from openpyxl import load_workbook
    try:
        wb = load_workbook(io.BytesIO(conteudo), data_only=True)
    except Exception:
        raise s.ErroNegocio("Não consegui abrir o arquivo Excel. Use o .xlsx exportado por este sistema.")
    ws = wb["Cronograma"] if "Cronograma" in wb.sheetnames else wb.worksheets[0]
    linhas = list(ws.iter_rows(values_only=True))
    if not linhas:
        raise s.ErroNegocio("A planilha está vazia.")
    cab = [str(c or "").strip().lower() for c in linhas[0]]

    def col(*nomes):
        for n in nomes:
            for i, c in enumerate(cab):
                if c.startswith(n):
                    return i
        return None
    ip, ie, it, ii, ifim, idur, ipct, ir, ipr, ipred, iobs, ibase = (
        col("projeto"), col("edt"), col("tarefa"), col("início", "inicio"), col("fim"), col("dur"),
        col("% conc"), col("respons"), col("priorid"), col("predec"), col("observ"), col("status base"))
    if it is None or ie is None:
        raise s.ErroNegocio("Cabeçalho não reconhecido: a planilha precisa das colunas EDT e Tarefa "
                            "(use o Excel exportado por este sistema).")
    get = lambda r, i: (r[i] if i is not None and i < len(r) else None)

    avisos: list[str] = []
    tinha_projetos = bool(conn.execute("SELECT 1 FROM projetos").fetchone())
    _calendario_do_arquivo(conn, wb, tinha_projetos, avisos)

    # dados das outras abas
    info = {str(r[0]).strip(): {"cliente": str(r[1] or ""), "responsavel": str(r[2] or ""),
                                "inicio": _data(r[3]), "fim_previsto": _data(r[4])}
            for r in _abas(wb, "Projetos") if r[0]}
    for r in _abas(wb, "Recursos"):
        if r[0]:
            _recurso(conn, str(r[0]).strip(), str(r[1] or "pessoa"), int(r[2] or 100))
    alocs = defaultdict(list)
    for r in _abas(wb, "Alocações"):
        if r[0] and r[1] and r[2]:
            alocs[(str(r[0]).strip(), str(r[1]).strip())].append((str(r[2]).strip(), int(r[3] or 100)))

    grupos: dict[str, list[dict]] = defaultdict(list)
    for r in linhas[1:]:
        wbs = str(get(r, ie) or "").strip()
        nome = str(get(r, it) or "").strip()
        if not wbs or not nome:
            continue
        marco = nome.startswith("◆")
        nome = nome.lstrip("◆ ").strip()
        preds = []
        for parte in str(get(r, ipred) or "").split(","):
            m = re.fullmatch(r"\s*([\d.]+)\s*(?:([+-]\d+)\s*d?)?\s*", parte)
            if m:
                preds.append((m.group(1), int(m.group(2) or 0)))
        pai = wbs.rsplit(".", 1)[0] if "." in wbs else None
        proj = str(get(r, ip) or "Projeto importado").strip()
        grupos[proj].append({
            "key": wbs, "pai": pai, "nome": nome, "inicio": _data(get(r, ii)), "dur": get(r, idur),
            "marco": marco, "pct": _pct(get(r, ipct)), "resp": str(get(r, ir) or "").strip(),
            "prio": PRIO_DE_TXT.get(str(get(r, ipr) or "").strip().lower(), "media"),
            "notas": str(get(r, iobs) or ""), "status": str(get(r, ibase) or ""), "preds": preds,
            "alocs": alocs.get((proj, wbs), [])})
    if not grupos:
        raise s.ErroNegocio("Nenhuma tarefa encontrada na planilha.")
    projetos = [_construir(conn, n, ts, usuario, avisos, info.get(n)) for n, ts in grupos.items()]

    # histórico original: substitui o que foi gerado automaticamente pela importação
    hist = _abas(wb, "Histórico")
    por_nome = {n: p for (n, _), p in zip(grupos.items(), projetos)}
    if hist:
        for p in projetos:
            conn.execute("DELETE FROM historico WHERE projeto_id=?", (p["projeto_id"],))
        for h in hist:
            p = por_nome.get(str(h[0]).strip())
            if not p:
                continue
            tid = p["_ids"].get(str(h[1] or "").strip())
            conn.execute(
                "INSERT INTO historico (tarefa_id, tarefa_nome, projeto_id, usuario, campo, valor_antigo, valor_novo, quando)"
                " VALUES (?,?,?,?,?,?,?,?)",
                (tid, str(h[2] or ""), p["projeto_id"], str(h[4] or "importação"), str(h[5] or ""),
                 None if h[6] is None else str(h[6]), None if h[7] is None else str(h[7]),
                 h[3].strftime("%Y-%m-%d %H:%M:%S") if isinstance(h[3], datetime) else str(h[3] or "")))
    for p in projetos:
        conn.execute("INSERT INTO historico (tarefa_id, tarefa_nome, projeto_id, usuario, campo, valor_antigo, valor_novo)"
                     " VALUES (NULL, '', ?, ?, 'importação', NULL, ?)",
                     (p["projeto_id"], usuario, f"projeto importado de {nome_arquivo or 'arquivo'}"))
        p.pop("_ids", None)
    return {"projetos": projetos, "avisos": avisos}


# ------------------------------------------------------------------ MS Project XML (MSPDI)
def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _txt(el, nome: str, padrao: str = "") -> str:
    for c in el:
        if _local(c.tag) == nome:
            return (c.text or "").strip()
    return padrao


def _dias_iso(dur: str) -> int:
    m = re.fullmatch(r"P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:[\d.]+S)?", dur or "")
    if not m:
        return 1
    d, h, mi = (int(x or 0) for x in m.groups())
    return round(d + (h + mi / 60) / 8)


def _bloco(raiz, nome: str):
    """Elemento filho com esse nome, ou None (cuidado: um elemento vazio é “falso” no Python)."""
    return next((c for c in raiz if _local(c.tag) == nome), None)


def _filhos(raiz, nome: str) -> list:
    b = _bloco(raiz, nome)
    return list(b) if b is not None else []


def importar_xml(conn, conteudo: bytes, usuario: str, nome_arquivo: str = "") -> dict:
    try:
        raiz = ET.fromstring(conteudo)
    except ET.ParseError:
        raise s.ErroNegocio("O arquivo não é um XML válido do MS Project.")
    if _local(raiz.tag) != "Project":
        raise s.ErroNegocio("XML não reconhecido: esperado o formato do MS Project (elemento <Project>).")
    nome = _txt(raiz, "Title") or _txt(raiz, "Name") or "Projeto importado"
    bloco = _bloco(raiz, "Tasks")
    if bloco is None:
        raise s.ErroNegocio("O XML não tem tarefas.")
    avisos: list[str] = []

    recursos = {}                                        # uid -> (nome, tipo, capacidade)
    for r in _filhos(raiz, "Resources"):
        n = _txt(r, "Name")
        if n and _txt(r, "UID") != "0":
            grupo = _txt(r, "Group").lower()
            try:
                cap = round(float(_txt(r, "MaxUnits", "1")) * 100)
            except ValueError:
                cap = 100
            recursos[_txt(r, "UID")] = (n, grupo if grupo in s.TIPOS_RECURSO else "pessoa", max(1, cap))
    alocs = defaultdict(list)                            # uid da tarefa -> [(recurso, %)]
    for a in _filhos(raiz, "Assignments"):
        ru = _txt(a, "ResourceUID")
        if ru in recursos:
            try:
                p = round(float(_txt(a, "Units", "1")) * 100)
            except ValueError:
                p = 100
            alocs[_txt(a, "TaskUID")].append((recursos[ru][0], max(1, p)))
    for n, tipo, cap in recursos.values():
        _recurso(conn, n, tipo, cap)

    tarefas: list[dict] = []
    pilha: dict[int, str] = {}                           # nível -> uid da última tarefa nesse nível
    for el in bloco:
        if _local(el.tag) != "Task":
            continue
        uid = _txt(el, "UID")
        if uid == "0" or not _txt(el, "Name"):           # 0 = tarefa-resumo do projeto no MS Project
            continue
        nivel = int(_txt(el, "OutlineLevel", "1") or 1)
        pai = pilha.get(nivel - 1) if nivel > 1 else None
        pilha[nivel] = uid
        for n in [k for k in pilha if k > nivel]:
            del pilha[n]
        preds, resp = [], ""
        for lk in el:
            if _local(lk.tag) == "PredecessorLink":
                if _txt(lk, "Type", "1") != "1":
                    avisos.append(f"“{_txt(el, 'Name')}”: ligação que não é fim-início foi tratada como fim-início.")
                try:
                    lag = round(int(_txt(lk, "LinkLag", "0") or 0) / 4800)
                except ValueError:
                    lag = 0
                preds.append((_txt(lk, "PredecessorUID"), lag))
            elif _local(lk.tag) == "ExtendedAttribute" and _txt(lk, "FieldID") == "188743731":
                resp = _txt(lk, "Value")
        prio = int(_txt(el, "Priority", "500") or 500)
        tarefas.append({
            "key": uid, "pai": pai, "nome": _txt(el, "Name"), "inicio": _data(_txt(el, "Start")[:10]),
            "dur": _dias_iso(_txt(el, "Duration")), "marco": _txt(el, "Milestone") == "1",
            "pct": max(0, min(100, int(float(_txt(el, "PercentComplete", "0") or 0)))),
            "resp": resp, "notas": _txt(el, "Notes"), "preds": preds, "alocs": alocs.get(uid, []),
            "prio": "baixa" if prio < 400 else "media" if prio < 600 else "alta" if prio < 800 else "urgente"})
    fim = re.search(r"(\d{4}-\d{2}-\d{2})", _txt(raiz, "Subject"))
    proj = {"cliente": _txt(raiz, "Company"), "responsavel": _txt(raiz, "Manager"),
            "inicio": _data(_txt(raiz, "StartDate")[:10]), "fim_previsto": _data(fim.group(1)) if fim else None}
    novo = _construir(conn, nome, tarefas, usuario, avisos, proj)
    novo.pop("_ids", None)
    conn.execute("INSERT INTO historico (tarefa_id, tarefa_nome, projeto_id, usuario, campo, valor_antigo, valor_novo)"
                 " VALUES (NULL, '', ?, ?, 'importação', NULL, ?)",
                 (novo["projeto_id"], usuario, f"projeto importado de {nome_arquivo or 'arquivo'}"))
    avisos.append("O calendário de trabalho e o histórico não fazem parte do XML do MS Project.")
    return {"projetos": [novo], "avisos": avisos}


def importar(conn, nome_arquivo: str, conteudo: bytes, usuario: str) -> dict:
    ext = (nome_arquivo or "").lower().rsplit(".", 1)[-1]
    if ext in ("xlsx", "xlsm"):
        return importar_xlsx(conn, conteudo, usuario, nome_arquivo)
    if ext == "xml":
        return importar_xml(conn, conteudo, usuario, nome_arquivo)
    if ext == "pdf":
        raise s.ErroNegocio("PDF é só para leitura/impressão e não pode ser importado. Use o Excel (.xlsx) ou o XML.")
    if ext == "mpp":
        raise s.ErroNegocio("O formato .mpp não é suportado. No MS Project use Arquivo > Salvar como > XML e importe o .xml.")
    raise s.ErroNegocio("Formato não suportado. Envie um arquivo .xlsx (exportado daqui) ou .xml do MS Project.")
