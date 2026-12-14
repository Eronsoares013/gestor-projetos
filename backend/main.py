"""API REST + SSE + arquivos estáticos.  Execute:  python -m backend.main"""
from __future__ import annotations

import asyncio
import json
import sys
from contextlib import asynccontextmanager
from datetime import date
from pathlib import Path
from typing import Literal, Optional
from urllib.parse import unquote

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import cpm, db, demo, eventos, exportacao, importacao, servico, sincronizacao

if getattr(sys, "frozen", False):                      # empacotado com PyInstaller (.exe)
    FRONTEND = Path(sys._MEIPASS) / "frontend"
else:
    FRONTEND = Path(__file__).resolve().parent.parent / "frontend"

Prioridade = Literal["baixa", "media", "alta", "urgente"]
StatusTarefa = Literal["planejado", "em_andamento", "concluido", "atrasado"]


class ProjetoIn(BaseModel):
    nome: Optional[str] = None
    cliente: Optional[str] = None
    data_inicio: Optional[str] = None
    data_fim_prevista: Optional[str] = None
    status: Optional[Literal["planejado", "em_andamento", "concluido", "atrasado"]] = None
    responsavel: Optional[str] = None


class LigacaoIn(BaseModel):
    predecessora_id: int
    lag: int = 0


class AlocacaoIn(BaseModel):
    recurso_id: Optional[int] = None
    nome: Optional[str] = None
    percentual: int = 100


class TarefaIn(BaseModel):
    nome: Optional[str] = None
    projeto_id: Optional[int] = None
    pai_id: Optional[int] = None
    data_inicio: Optional[str] = None
    data_fim: Optional[str] = None
    duracao: Optional[int] = None
    percentual: Optional[int] = None
    responsavel: Optional[str] = None
    prioridade: Optional[Prioridade] = None
    status: Optional[StatusTarefa] = None
    marco: Optional[bool] = None
    notas: Optional[str] = None
    predecessoras: Optional[list[LigacaoIn]] = None
    alocacoes: Optional[list[AlocacaoIn]] = None


class ProgressoIn(BaseModel):
    percentual: int


class MoverIn(BaseModel):
    direcao: Literal["cima", "baixo", "recuar", "avancar"]


class RecursoIn(BaseModel):
    nome: Optional[str] = None
    tipo: Optional[Literal["pessoa", "equipe", "equipamento"]] = None
    capacidade: Optional[int] = None


class SemanaIn(BaseModel):
    dias: list[int]


class DuplicarIn(BaseModel):
    nome: Optional[str] = None
    data_inicio: Optional[str] = None


class ApontamentoIn(BaseModel):
    data: Optional[str] = None
    horas: float
    recurso: Optional[str] = None
    nota: Optional[str] = None


class HorasIn(BaseModel):
    horas: list[float]


class ExcecaoIn(BaseModel):
    data: str
    util: bool
    descricao: str = ""


def _dump(m: BaseModel) -> dict:
    d = m.model_dump(exclude_unset=True)
    return d


def usuario_da(request: Request) -> str:
    v = unquote(request.headers.get("x-usuario", "")).strip()
    return v[:60] or "anônimo"


async def _vigia_alertas(app: FastAPI):
    """A cada minuto confere o conjunto de atrasos (muda na virada do dia) e avisa via SSE."""
    ultimo = None
    while True:
        try:
            with db.leitura() as c:
                al = servico.verificar_atrasos(c)
            chave = (al["hoje"], tuple(t["id"] for t in al["atrasadas"]))
            if ultimo is not None and chave != ultimo:
                eventos.publicar("alertas", atrasadas=len(al["atrasadas"]), usuario="sistema")
            ultimo = chave
        except Exception:  # nunca derrubar o vigia
            pass
        await asyncio.sleep(60)


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.iniciar_banco()
    sincronizacao.iniciar()
    tarefa = asyncio.create_task(_vigia_alertas(app))
    yield
    tarefa.cancel()


app = FastAPI(title="Gestor de Projetos e Tarefas", version="1.0", lifespan=lifespan)


@app.exception_handler(servico.ErroNegocio)
async def _erro_negocio(request, exc: servico.ErroNegocio):
    return JSONResponse({"detail": str(exc)}, status_code=exc.status)


@app.exception_handler(sincronizacao.ErroSync)
async def _erro_sync(request, exc):
    return JSONResponse({"detail": str(exc)}, status_code=400)


@app.exception_handler(cpm.CicloDependencias)
async def _erro_ciclo(request, exc):
    return JSONResponse({"detail": str(exc)}, status_code=409)


# ------------------------------------------------------------------ projetos
@app.get("/api/projetos")
def api_projetos():
    with db.leitura() as c:
        return servico.gantt_data(c)["projetos"]


@app.post("/api/projetos", status_code=201)
def api_criar_projeto(body: ProjetoIn, request: Request):
    with db.transacao() as c:
        return servico.criar_projeto(c, _dump(body), usuario_da(request))


@app.post("/api/projetos/{pid}/duplicar", status_code=201)
def api_duplicar_projeto(pid: int, body: DuplicarIn, request: Request):
    with db.transacao() as c:
        return servico.duplicar_projeto(c, pid, _dump(body), usuario_da(request))


@app.post("/api/projetos/{pid}/baseline", status_code=201)
def api_salvar_baseline(pid: int, request: Request):
    with db.transacao() as c:
        return servico.salvar_baseline(c, pid, usuario_da(request))


@app.delete("/api/projetos/{pid}/baseline")
def api_limpar_baseline(pid: int, request: Request):
    with db.transacao() as c:
        return servico.limpar_baseline(c, pid, usuario_da(request))


@app.get("/api/apontamentos")
def api_apontamentos(tarefa_id: Optional[int] = None, projeto_id: Optional[int] = None, desde: Optional[str] = None):
    with db.leitura() as c:
        return servico.listar_apontamentos(c, tarefa_id, projeto_id, desde)


@app.post("/api/tarefas/{tid}/apontamentos", status_code=201)
def api_registrar_apontamento(tid: int, body: ApontamentoIn, request: Request):
    with db.transacao() as c:
        return servico.registrar_apontamento(c, tid, _dump(body), usuario_da(request))


@app.delete("/api/apontamentos/{aid}")
def api_excluir_apontamento(aid: int, request: Request):
    with db.transacao() as c:
        servico.excluir_apontamento(c, aid, usuario_da(request))
    return {"ok": True}


@app.patch("/api/projetos/{pid}")
def api_atualizar_projeto(pid: int, body: ProjetoIn, request: Request):
    with db.transacao() as c:
        return servico.atualizar_projeto(c, pid, _dump(body), usuario_da(request))


@app.delete("/api/projetos/{pid}")
def api_excluir_projeto(pid: int, request: Request):
    with db.transacao() as c:
        servico.excluir_projeto(c, pid, usuario_da(request))
    return {"ok": True}


@app.get("/api/projetos/{pid}/caminho-critico")
def api_caminho_critico(pid: int):
    with db.transacao() as c:
        return servico.calcular_caminho_critico(c, pid)


@app.post("/api/projetos/{pid}/compactar")
def api_compactar(pid: int, request: Request):
    with db.transacao() as c:
        return {"afetadas": servico.compactar_projeto(c, pid, usuario_da(request))}


# ------------------------------------------------------------------ tarefas
@app.get("/api/tarefas")
def api_tarefas(projeto_id: Optional[int] = None, responsavel: Optional[str] = None,
                status: Optional[str] = None, prazo: Optional[Literal["atrasadas", "7", "30"]] = None,
                q: Optional[str] = None):
    with db.leitura() as c:
        return servico.listar_tarefas(c, None, projeto_id, responsavel, status, prazo, q)


@app.post("/api/tarefas", status_code=201)
def api_criar_tarefa(body: TarefaIn, request: Request):
    with db.transacao() as c:
        return servico.criar_tarefa(c, _dump(body), usuario_da(request))


@app.patch("/api/tarefas/{tid}")
def api_atualizar_tarefa(tid: int, body: TarefaIn, request: Request):
    with db.transacao() as c:
        return servico.atualizar_tarefa(c, tid, _dump(body), usuario_da(request))


@app.put("/api/tarefas/{tid}/progresso")
def api_progresso(tid: int, body: ProgressoIn, request: Request):
    with db.transacao() as c:
        return servico.atualizar_progresso(c, tid, body.percentual, usuario_da(request))


@app.post("/api/tarefas/{tid}/mover")
def api_mover(tid: int, body: MoverIn, request: Request):
    with db.transacao() as c:
        return servico.mover_tarefa(c, tid, body.direcao, usuario_da(request))


@app.delete("/api/tarefas/{tid}")
def api_excluir_tarefa(tid: int, request: Request):
    with db.transacao() as c:
        servico.excluir_tarefa(c, tid, usuario_da(request))
    return {"ok": True}


@app.get("/api/tarefas/{tid}/historico")
def api_historico_tarefa(tid: int, limite: int = 200):
    with db.leitura() as c:
        return servico.historico(c, tarefa_id=tid, limite=limite)


@app.get("/api/historico")
def api_historico(projeto_id: Optional[int] = None, limite: int = 200):
    with db.leitura() as c:
        return servico.historico(c, projeto_id=projeto_id, limite=limite)


# ------------------------------------------------------------------ dados agregados
@app.get("/api/gantt-data")
def api_gantt(projeto_id: Optional[int] = None):
    with db.leitura() as c:
        return servico.gantt_data(c, projeto_id)


@app.get("/api/dashboard")
def api_dashboard():
    with db.leitura() as c:
        return servico.dashboard(c)


@app.get("/api/alertas")
def api_alertas(dias: int = 3):
    with db.leitura() as c:
        return servico.verificar_atrasos(c, dias_alerta=dias)


# ------------------------------------------------------------------ recursos e calendário
@app.get("/api/recursos")
def api_recursos():
    with db.leitura() as c:
        return {"recursos": servico.listar_recursos(c), "carga": servico.carga_trabalho(c)}


@app.get("/api/recursos/agenda")
def api_agenda(inicio: Optional[str] = None, dias: int = 42):
    with db.leitura() as c:
        return servico.agenda_recursos(c, inicio, dias)


class _Previa(Exception):
    def __init__(self, resultado):
        self.resultado = resultado


@app.post("/api/recursos/nivelar")
def api_nivelar(request: Request, aplicar: bool = False):
    """Resolve conflitos de recursos adiando tarefas da obra posterior. Sem `aplicar=true` é só simulação."""
    usuario = usuario_da(request)
    try:
        with db.transacao() as c:
            r = servico.nivelar_recursos(c, usuario)
            if not aplicar:
                raise _Previa(r)      # força o rollback: nada é gravado
    except _Previa as p:
        return {"aplicado": False, **p.resultado}
    if r["tarefas"]:
        eventos.publicar("tarefa_movida", usuario=usuario)
    return {"aplicado": True, **r}


@app.post("/api/recursos", status_code=201)
def api_criar_recurso(body: RecursoIn):
    with db.transacao() as c:
        return servico.criar_recurso(c, _dump(body))


@app.patch("/api/recursos/{rid}")
def api_atualizar_recurso(rid: int, body: RecursoIn):
    with db.transacao() as c:
        return servico.atualizar_recurso(c, rid, _dump(body))


@app.delete("/api/recursos/{rid}")
def api_excluir_recurso(rid: int):
    with db.transacao() as c:
        servico.excluir_recurso(c, rid)
    return {"ok": True}


@app.get("/api/calendario")
def api_calendario():
    with db.leitura() as c:
        return servico.obter_calendario(c)


@app.put("/api/calendario/semana")
def api_calendario_semana(body: SemanaIn):
    with db.transacao() as c:
        return servico.definir_dias_semana(c, body.dias)


@app.put("/api/calendario/horas")
def api_calendario_horas(body: HorasIn):
    with db.transacao() as c:
        return servico.definir_horas_semana(c, body.horas)


@app.post("/api/calendario/excecoes", status_code=201)
def api_calendario_excecao(body: ExcecaoIn):
    with db.transacao() as c:
        return servico.definir_excecao(c, body.data, body.util, body.descricao)


@app.delete("/api/calendario/excecoes/{data}")
def api_calendario_excecao_del(data: str):
    with db.transacao() as c:
        return servico.remover_excecao(c, data)


@app.post("/api/demo", status_code=201)
def api_demo(request: Request):
    with db.transacao() as c:
        pid = demo.carregar_demo(c, usuario_da(request))
    eventos.publicar("projeto_criado", projeto_id=pid, usuario=usuario_da(request))
    return {"projeto_id": pid}


# ------------------------------------------------------------------ sincronização (Google Drive)
class SyncConfigIn(BaseModel):
    modo: Literal["nenhum", "pasta", "drive"]
    pasta: Optional[str] = None
    client_id: Optional[str] = None
    client_secret: Optional[str] = None


class SyncResolverIn(BaseModel):
    usar: Literal["drive", "local"]


@app.get("/api/sync/status")
def api_sync_status():
    return sincronizacao.estado()


@app.post("/api/sync/configurar")
def api_sync_configurar(b: SyncConfigIn):
    return sincronizacao.configurar(b.modo, b.pasta, b.client_id, b.client_secret)


@app.post("/api/sync/login")
def api_sync_login():
    return sincronizacao.iniciar_login()


@app.get("/api/sync/login")
def api_sync_login_estado():
    return sincronizacao.consultar_login()


@app.post("/api/sync/agora")
def api_sync_agora():
    return sincronizacao.sincronizar("manual")


@app.post("/api/sync/resolver")
def api_sync_resolver(b: SyncResolverIn):
    return sincronizacao.resolver(b.usar)


@app.post("/api/sync/desconectar")
def api_sync_desconectar():
    return sincronizacao.desconectar()


# ------------------------------------------------------------------ importação
@app.post("/api/importar", status_code=201)
async def api_importar(request: Request):
    """Corpo = bytes do arquivo (.xlsx ou .xml); nome do arquivo em `X-Nome-Arquivo` (URL-encoded)."""
    from starlette.concurrency import run_in_threadpool
    nome = unquote(request.headers.get("x-nome-arquivo", ""))
    conteudo = await request.body()
    if not conteudo:
        raise servico.ErroNegocio("Arquivo vazio.")
    usuario = usuario_da(request)

    def _fazer():
        with db.transacao() as c:
            return importacao.importar(c, nome, conteudo, usuario)
    return await run_in_threadpool(_fazer)


# ------------------------------------------------------------------ exportação
@app.get("/api/exportar/{formato}")
def api_exportar(formato: Literal["xlsx", "pdf", "xml"], projeto_id: Optional[int] = None):
    with db.leitura() as c:
        dados = servico.gantt_data(c)
        if formato == "xlsx":
            dados["historico"] = servico.historico_completo(c)
    nome = f"cronograma_{date.today():%Y%m%d}"
    try:
        if formato == "xlsx":
            corpo, mt = exportacao.para_excel(dados, projeto_id), \
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        elif formato == "pdf":
            corpo, mt = exportacao.para_pdf(dados, projeto_id), "application/pdf"
        else:
            if not projeto_id:
                raise HTTPException(400, "Escolha um projeto para exportar em XML do MS Project.")
            corpo, mt = exportacao.para_msproject_xml(dados, projeto_id), "application/xml"
    except ImportError as e:
        raise HTTPException(501, f"Dependência ausente ({e.name}). Rode: pip install -r requirements.txt")
    except ValueError as e:
        raise HTTPException(404, str(e))
    return Response(corpo, media_type=mt,
                    headers={"Content-Disposition": f'attachment; filename="{nome}.{formato}"'})


# ------------------------------------------------------------------ SSE
@app.get("/api/eventos")
async def api_eventos(request: Request):
    fila = eventos.corretor.assinar()

    async def gerar():
        try:
            yield "retry: 3000\n\n"
            yield f"data: {json.dumps({'tipo': 'conectado'})}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    msg = await asyncio.wait_for(fila.get(), timeout=15)
                except asyncio.TimeoutError:
                    yield ": ping\n\n"
                    continue
                yield f"id: {msg['id']}\ndata: {json.dumps(msg, ensure_ascii=False)}\n\n"
        finally:
            eventos.corretor.cancelar(fila)

    return StreamingResponse(gerar(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ------------------------------------------------------------------ front-end (por último)
app.mount("/", StaticFiles(directory=FRONTEND, html=True), name="frontend")


def principal():  # pragma: no cover
    import argparse
    import threading
    import webbrowser

    import uvicorn

    ap = argparse.ArgumentParser()
    ap.add_argument("--porta", type=int, default=8765)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--sem-navegador", action="store_true")
    a = ap.parse_args()
    aberto = "localhost" if a.host in ("0.0.0.0", "::", "127.0.0.1") else a.host
    print(f"Gestor de Projetos em http://{aberto}:{a.porta}", flush=True)
    if not a.sem_navegador:
        threading.Timer(1.5, lambda: webbrowser.open(f"http://{aberto}:{a.porta}")).start()
    uvicorn.run(app, host=a.host, port=a.porta, log_level="warning")


if __name__ == "__main__":
    principal()
