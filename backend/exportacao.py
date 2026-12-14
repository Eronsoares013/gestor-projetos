"""Exportação do cronograma: Excel (.xlsx), PDF e XML no formato do MS Project (MSPDI).

Excel e PDF dependem de openpyxl / reportlab (listados em requirements.txt).
O XML do MS Project é experimental: gera o esquema MSPDI básico (tarefas,
hierarquia, marcos, % e predecessoras FS); teste a abertura no seu Project.
"""
from __future__ import annotations

import io
from datetime import date, timedelta
from xml.sax.saxutils import escape

STATUS_TXT = {"planejado": "Planejado", "em_andamento": "Em andamento", "concluido": "Concluído", "atrasado": "Atrasado"}
COR_STATUS = {"concluido": "2E9E5B", "em_andamento": "2F6FDE", "atrasado": "D64545", "planejado": "9AA3AF"}
PRIO_TXT = {"baixa": "Baixa", "media": "Média", "alta": "Alta", "urgente": "Urgente"}


def _br(iso: str | None) -> str:
    return date.fromisoformat(iso).strftime("%d/%m/%Y") if iso else ""


def _tarefas_do_projeto(dados: dict, projeto_id):
    projs = {p["id"]: p for p in dados["projetos"]}
    alvo = [t for t in dados["tarefas"] if not projeto_id or t["projeto_id"] == projeto_id]
    return projs, alvo


def _periodos(tarefas: list[dict], max_colunas: int = 30):
    """Colunas do mini-Gantt: semanas (ou meses, se o cronograma for longo)."""
    if not tarefas:
        return []
    ini = min(date.fromisoformat(t["data_inicio"]) for t in tarefas)
    fim = max(date.fromisoformat(t["data_fim"]) for t in tarefas)
    seg = ini - timedelta(days=ini.weekday())
    semanas = []
    d = seg
    while d <= fim:
        semanas.append((d.strftime("%d/%m"), d, d + timedelta(days=6)))
        d += timedelta(days=7)
    if len(semanas) <= max_colunas:
        return semanas
    meses, d = [], date(ini.year, ini.month, 1)
    while d <= fim:
        prox = date(d.year + (d.month == 12), d.month % 12 + 1, 1)
        meses.append((d.strftime("%m/%y"), d, prox - timedelta(days=1)))
        d = prox
    return meses


def _cobre(t: dict, p_ini: date, p_fim: date) -> bool:
    return date.fromisoformat(t["data_inicio"]) <= p_fim and date.fromisoformat(t["data_fim"]) >= p_ini


def _pred_txt(t: dict, por_id: dict) -> str:
    partes = []
    for p in t["predecessoras"]:
        w = por_id.get(p["predecessora_id"], {}).get("wbs", "?")
        partes.append(f"{w}" + (f"{p['lag']:+d}d" if p["lag"] else ""))
    return ", ".join(partes)


# ------------------------------------------------------------------ Excel
def para_excel(dados: dict, projeto_id=None) -> bytes:
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter

    projs, tarefas = _tarefas_do_projeto(dados, projeto_id)
    por_id = {t["id"]: t for t in dados["tarefas"]}
    wb = Workbook()
    ws = wb.active
    ws.title = "Cronograma"
    cab = ["Projeto", "EDT", "Tarefa", "Início", "Fim", "Dur. (dias úteis)", "% concl.", "Responsável",
           "Prioridade", "Status", "Predecessoras", "Crítica", "Folga (dias úteis)", "Observações", "Status base"]
    ws.append(cab)
    for c in ws[1]:
        c.font = Font(bold=True, color="FFFFFF")
        c.fill = PatternFill("solid", fgColor="1F2937")
        c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    for t in tarefas:
        ws.append([
            projs[t["projeto_id"]]["nome"], t["wbs"], ("    " * t["nivel"]) + ("◆ " if t["marco"] else "") + t["nome"],
            date.fromisoformat(t["data_inicio"]), date.fromisoformat(t["data_fim"]), t["duracao"],
            t["percentual"] / 100, t["responsavel"], PRIO_TXT.get(t["prioridade"], ""),
            STATUS_TXT.get(t["status"], t["status"]), _pred_txt(t, por_id),
            "Sim" if t["critica"] else "", t["folga"] if t["folga"] is not None else "",
            t.get("notas") or "", t.get("status_base") or "",
        ])
        r = ws.max_row
        ws.cell(r, 4).number_format = ws.cell(r, 5).number_format = "dd/mm/yyyy"
        ws.cell(r, 7).number_format = "0%"
        ws.cell(r, 10).font = Font(bold=True, color=COR_STATUS.get(t["status"], "000000"))
        if t["resumo"]:
            for c in ws[r]:
                c.font = Font(bold=True)
    for i, w in enumerate([26, 7, 46, 12, 12, 10, 9, 18, 11, 14, 16, 8, 10, 30, 12], 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = "D2"
    ws.auto_filter.ref = f"A1:{get_column_letter(len(cab))}{max(2, ws.max_row)}"

    g = wb.create_sheet("Gantt")
    per = _periodos(tarefas)
    g.append(["EDT", "Tarefa"] + [p[0] for p in per])
    for c in g[1]:
        c.font = Font(bold=True, color="FFFFFF")
        c.fill = PatternFill("solid", fgColor="1F2937")
        c.alignment = Alignment(horizontal="center", text_rotation=90 if per else 0)
    for t in tarefas:
        g.append([t["wbs"], ("  " * t["nivel"]) + t["nome"]] + [""] * len(per))
        r = g.max_row
        for j, (_, a, b) in enumerate(per):
            if _cobre(t, a, b):
                cor = "7F1D1D" if t["critica"] else COR_STATUS.get(t["status"], "9AA3AF")
                g.cell(r, 3 + j).fill = PatternFill("solid", fgColor=cor)
                if t["marco"]:
                    g.cell(r, 3 + j).value = "◆"
                    g.cell(r, 3 + j).font = Font(color="FFFFFF")
    g.column_dimensions["A"].width = 7
    g.column_dimensions["B"].width = 44
    for j in range(len(per)):
        g.column_dimensions[get_column_letter(3 + j)].width = 4.5
    g.freeze_panes = "C2"
    g.row_dimensions[1].height = 42
    _abas_completas(wb, dados, projeto_id, projs, tarefas)
    n = wb.create_sheet("Legenda")
    n.append(["Cor", "Significado"])
    for k, v in (("concluido", "Concluído"), ("em_andamento", "Em andamento"), ("atrasado", "Atrasado"),
                 ("planejado", "Planejado")):
        n.append(["", v]); n.cell(n.max_row, 1).fill = PatternFill("solid", fgColor=COR_STATUS[k])
    n.append(["", "Caminho crítico"]); n.cell(n.max_row, 1).fill = PatternFill("solid", fgColor="7F1D1D")
    n.append([]); n.append(["Gerado em", date.today().strftime("%d/%m/%Y")])
    n.column_dimensions["B"].width = 26
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _abas_completas(wb, dados: dict, projeto_id, projs: dict, tarefas: list[dict]) -> None:
    """Abas que permitem reimportar o arquivo sem perder nada: projetos, recursos, alocações, calendário, histórico."""
    from openpyxl.styles import Alignment, Font, PatternFill

    def aba(nome, cab):
        w = wb.create_sheet(nome)
        w.append(cab)
        for c in w[1]:
            c.font = Font(bold=True, color="FFFFFF")
            c.fill = PatternFill("solid", fgColor="1F2937")
            c.alignment = Alignment(horizontal="center", wrap_text=True)
        for i in range(1, len(cab) + 1):
            w.column_dimensions[chr(64 + i)].width = 22
        w.freeze_panes = "A2"
        return w

    sel = [p for pid, p in projs.items() if not projeto_id or pid == projeto_id]
    w = aba("Projetos", ["Projeto", "Cliente", "Responsável", "Início", "Fim previsto", "Status"])
    for p in sel:
        w.append([p["nome"], p.get("cliente") or "", p.get("responsavel") or "",
                  date.fromisoformat(p["data_inicio"]) if p.get("data_inicio") else None,
                  date.fromisoformat(p["data_fim_prevista"]) if p.get("data_fim_prevista") else None,
                  p.get("status_manual") or "planejado"])
        w.cell(w.max_row, 4).number_format = w.cell(w.max_row, 5).number_format = "dd/mm/yyyy"

    w = aba("Recursos", ["Recurso", "Tipo", "Capacidade (%)"])
    for r in dados.get("recursos", []):
        w.append([r["nome"], r["tipo"], r["capacidade"]])

    w = aba("Alocações", ["Projeto", "EDT", "Recurso", "% de dedicação"])
    for t in tarefas:
        for a in t.get("alocacoes", []):
            w.append([projs[t["projeto_id"]]["nome"], t["wbs"], a["nome"], a["percentual"]])

    w = aba("Calendário", ["Tipo", "Valor", "Dia de trabalho?", "Descrição"])
    cal = dados.get("calendario") or {}
    w.append(["semana", ",".join(map(str, cal.get("dias_semana", [0, 1, 2, 3, 4]))), "", "0=segunda … 6=domingo"])
    w.append(["horas", ",".join(f"{x:g}" for x in cal.get("horas_semana", [8, 8, 8, 8, 8, 0, 0])), "", "horas de trabalho de segunda a domingo"])
    for x in cal.get("excecoes", []):
        w.append(["excecao", x["data"], "Sim" if x["util"] else "Não", x.get("descricao") or ""])

    w = aba("Histórico", ["Projeto", "EDT", "Tarefa", "Quando", "Usuário", "Campo", "De", "Para"])
    wbs = {t["id"]: t["wbs"] for t in dados["tarefas"]}
    for h in dados.get("historico", []):
        if h["projeto_id"] in projs and (not projeto_id or h["projeto_id"] == projeto_id):
            w.append([projs[h["projeto_id"]]["nome"], wbs.get(h["tarefa_id"], ""), h["tarefa_nome"] or "",
                      h["quando"], h["usuario"], h["campo"], h["valor_antigo"], h["valor_novo"]])


# ------------------------------------------------------------------ PDF
def para_pdf(dados: dict, projeto_id=None) -> bytes:
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.platypus import PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

    projs, tarefas = _tarefas_do_projeto(dados, projeto_id)
    por_id = {t["id"]: t for t in dados["tarefas"]}
    est = getSampleStyleSheet()
    pequeno = est["BodyText"].clone("p", fontSize=7, leading=8.5)
    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=landscape(A4), leftMargin=24, rightMargin=24, topMargin=28, bottomMargin=28,
                            title="Cronograma")
    hoje = date.today().strftime("%d/%m/%Y")
    hist = []
    for pid in [p for p in projs if not projeto_id or p == projeto_id]:
        ts = [t for t in tarefas if t["projeto_id"] == pid]
        p = projs[pid]
        hist.append(Paragraph(f"<b>{escape(p['nome'])}</b> — {escape(p['cliente'] or '')}", est["Heading2"]))
        hist.append(Paragraph(
            f"Responsável: {escape(p['responsavel'] or '—')} &nbsp;|&nbsp; Início: {_br(p['inicio_real'])} &nbsp;|&nbsp; "
            f"Fim calculado: {_br(p['fim_calculado'])} &nbsp;|&nbsp; Fim previsto: {_br(p['data_fim_prevista'])} "
            f"&nbsp;|&nbsp; Progresso: {p['progresso']}% &nbsp;|&nbsp; Status: {STATUS_TXT.get(p['status'], p['status'])} "
            f"&nbsp;|&nbsp; Emitido em {hoje}", pequeno))
        hist.append(Spacer(1, 6))
        if not ts:
            hist.append(Paragraph("Sem tarefas.", pequeno)); hist.append(PageBreak()); continue
        per = _periodos(ts, 24)
        cab = ["EDT", "Tarefa", "Início", "Fim", "Dur", "%", "Resp.", "Pred."] + [x[0] for x in per]
        linhas = [cab]
        estilos = [
            ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#1F2937")), ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
            ("FONTSIZE", (0, 0), (-1, -1), 6.5), ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ("GRID", (0, 0), (7, -1), 0.25, colors.HexColor("#CBD5E1")),
            ("LINEBELOW", (8, 0), (-1, -1), 0.15, colors.HexColor("#E5E7EB")),
            ("TOPPADDING", (0, 0), (-1, -1), 1.5), ("BOTTOMPADDING", (0, 0), (-1, -1), 1.5),
        ]
        for n, t in enumerate(ts, 1):
            nome = ("   " * t["nivel"]) + ("◆ " if t["marco"] else "") + t["nome"]
            linhas.append([t["wbs"], nome[:58], _br(t["data_inicio"])[:-5], _br(t["data_fim"])[:-5], t["duracao"],
                           f"{t['percentual']}%", (t["responsavel"] or "")[:12], _pred_txt(t, por_id)[:14]] + [""] * len(per))
            if t["resumo"]:
                estilos.append(("FONTNAME", (0, n), (7, n), "Helvetica-Bold"))
            for j, (_, a, b) in enumerate(per):
                if _cobre(t, a, b):
                    cor = "#7F1D1D" if t["critica"] else "#" + COR_STATUS.get(t["status"], "9AA3AF")
                    estilos.append(("BACKGROUND", (8 + j, n), (8 + j, n), colors.HexColor(cor)))
        larg = [26, 200, 32, 32, 20, 26, 55, 46] + [max(9, 470 / len(per))] * len(per)
        tab = Table(linhas, colWidths=larg, repeatRows=1)
        tab.setStyle(TableStyle(estilos))
        hist.append(tab)
        hist.append(Spacer(1, 6))
        hist.append(Paragraph("Cores: verde = concluído · azul = em andamento · vermelho = atrasado · cinza = planejado · "
                              "vinho = caminho crítico · ◆ = marco", pequeno))
        hist.append(PageBreak())
    if hist and isinstance(hist[-1], PageBreak):
        hist.pop()
    doc.build(hist or [Paragraph("Sem dados.", est["BodyText"])])
    return buf.getvalue()


# ------------------------------------------------------------------ MS Project (MSPDI)
def _dur_pt(dias: int) -> str:
    return f"PT{dias * 8}H0M0S"


def para_msproject_xml(dados: dict, projeto_id) -> bytes:
    """Exporta um projeto no XML do MS Project (experimental). Inclui recursos, alocações e responsável (Texto1)."""
    projs, tarefas = _tarefas_do_projeto(dados, projeto_id)
    if projeto_id not in projs:
        raise ValueError("Projeto não encontrado.")
    p = projs[projeto_id]
    uid = {t["id"]: n for n, t in enumerate(tarefas, 1)}
    nomes_rec = sorted({a["nome"] for t in tarefas for a in t.get("alocacoes", [])})
    ruid = {n: k for k, n in enumerate(nomes_rec, 1)}
    info = {r["nome"]: r for r in dados.get("recursos", [])}
    prio = {"baixa": 300, "media": 500, "alta": 700, "urgente": 900}
    out = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
           '<Project xmlns="http://schemas.microsoft.com/project">',
           f"<Name>{escape(p['nome'])}</Name><Title>{escape(p['nome'])}</Title>",
           f"<Subject>Fim previsto: {p['data_fim_prevista'] or ''}</Subject>",
           f"<Company>{escape(p.get('cliente') or '')}</Company><Manager>{escape(p.get('responsavel') or '')}</Manager>",
           "<ScheduleFromStart>1</ScheduleFromStart>",
           f"<StartDate>{p['inicio_real'] or p['data_inicio']}T08:00:00</StartDate>",
           f"<FinishDate>{p['fim_calculado'] or p['data_fim_prevista']}T17:00:00</FinishDate>",
           "<MinutesPerDay>480</MinutesPerDay><MinutesPerWeek>2400</MinutesPerWeek><DaysPerMonth>20</DaysPerMonth>",
           "<ExtendedAttributes><ExtendedAttribute><FieldID>188743731</FieldID><FieldName>Text1</FieldName>"
           "<Alias>Responsável</Alias></ExtendedAttribute></ExtendedAttributes>",
           "<Tasks>"]
    for t in tarefas:
        out.append(
            f"<Task><UID>{uid[t['id']]}</UID><ID>{uid[t['id']]}</ID><Name>{escape(t['nome'])}</Name>"
            f"<WBS>{t['wbs']}</WBS><OutlineNumber>{t['wbs']}</OutlineNumber><OutlineLevel>{t['nivel'] + 1}</OutlineLevel>"
            f"<Priority>{prio.get(t['prioridade'], 500)}</Priority>"
            f"<Start>{t['data_inicio']}T08:00:00</Start><Finish>{t['data_fim']}T{'08' if t['marco'] else '17'}:00:00</Finish>"
            f"<Duration>{_dur_pt(t['duracao'])}</Duration><DurationFormat>7</DurationFormat>"
            f"<PercentComplete>{t['percentual']}</PercentComplete>"
            f"<Milestone>{int(t['marco'])}</Milestone><Summary>{int(t['resumo'])}</Summary><Critical>{int(t['critica'])}</Critical>"
            f"<Notes>{escape(t['notas'] or '')}</Notes>"
        )
        if t.get("responsavel"):
            out.append(f"<ExtendedAttribute><FieldID>188743731</FieldID><Value>{escape(t['responsavel'])}</Value></ExtendedAttribute>")
        for d in t["predecessoras"]:
            if d["predecessora_id"] in uid:
                out.append(f"<PredecessorLink><PredecessorUID>{uid[d['predecessora_id']]}</PredecessorUID>"
                           f"<Type>1</Type><LinkLag>{d['lag'] * 4800}</LinkLag><LagFormat>7</LagFormat></PredecessorLink>")
        out.append("</Task>")
    out.append("</Tasks><Resources>")
    for n, k in ruid.items():
        r = info.get(n, {})
        out.append(f"<Resource><UID>{k}</UID><ID>{k}</ID><Name>{escape(n)}</Name><Type>1</Type>"
                   f"<Group>{escape(r.get('tipo', 'pessoa'))}</Group><MaxUnits>{r.get('capacidade', 100) / 100:g}</MaxUnits></Resource>")
    out.append("</Resources><Assignments>")
    a_uid = 0
    for t in tarefas:
        for a in t.get("alocacoes", []):
            a_uid += 1
            out.append(f"<Assignment><UID>{a_uid}</UID><TaskUID>{uid[t['id']]}</TaskUID>"
                       f"<ResourceUID>{ruid[a['nome']]}</ResourceUID><Units>{a['percentual'] / 100:g}</Units></Assignment>")
    out.append("</Assignments></Project>")
    return "\n".join(out).encode("utf-8")
