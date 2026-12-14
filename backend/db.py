"""Banco SQLite (arquivo único) — conexão, transações e esquema."""
from __future__ import annotations

import os
import sqlite3
import sys
import threading
from contextlib import contextmanager
from pathlib import Path

_LOCK = threading.RLock()  # serializa escritas (recálculo precisa ser atômico)

ESQUEMA = """
CREATE TABLE IF NOT EXISTS projetos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT NOT NULL,
    cliente TEXT DEFAULT '',
    data_inicio TEXT,
    data_fim_prevista TEXT,
    status TEXT NOT NULL DEFAULT 'planejado',
    responsavel TEXT DEFAULT '',
    criado_em TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS tarefas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    projeto_id INTEGER NOT NULL REFERENCES projetos(id) ON DELETE CASCADE,
    pai_id INTEGER REFERENCES tarefas(id) ON DELETE CASCADE,
    nome TEXT NOT NULL,
    data_inicio TEXT NOT NULL,
    data_fim TEXT NOT NULL,
    duracao INTEGER NOT NULL DEFAULT 1,          -- dias úteis (0 = marco)
    percentual INTEGER NOT NULL DEFAULT 0,
    responsavel TEXT DEFAULT '',
    prioridade TEXT NOT NULL DEFAULT 'media',
    status TEXT NOT NULL DEFAULT 'planejado',    -- planejado|em_andamento|concluido
    marco INTEGER NOT NULL DEFAULT 0,
    ordem INTEGER NOT NULL DEFAULT 0,
    notas TEXT DEFAULT '',
    folga INTEGER,
    critica INTEGER NOT NULL DEFAULT 0,
    resumo INTEGER NOT NULL DEFAULT 0,
    criado_em TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    atualizado_em TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_tarefas_projeto ON tarefas(projeto_id, pai_id, ordem);
CREATE TABLE IF NOT EXISTS dependencias (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tarefa_id INTEGER NOT NULL REFERENCES tarefas(id) ON DELETE CASCADE,        -- sucessora
    predecessora_id INTEGER NOT NULL REFERENCES tarefas(id) ON DELETE CASCADE,
    tipo TEXT NOT NULL DEFAULT 'FS',
    lag INTEGER NOT NULL DEFAULT 0,                                             -- dias úteis
    UNIQUE (tarefa_id, predecessora_id)
);
CREATE TABLE IF NOT EXISTS recursos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT NOT NULL UNIQUE,
    tipo TEXT NOT NULL DEFAULT 'pessoa',         -- pessoa|equipe
    capacidade INTEGER NOT NULL DEFAULT 100      -- % disponível
);
CREATE TABLE IF NOT EXISTS alocacoes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tarefa_id INTEGER NOT NULL REFERENCES tarefas(id) ON DELETE CASCADE,
    recurso_id INTEGER NOT NULL REFERENCES recursos(id) ON DELETE CASCADE,
    percentual INTEGER NOT NULL DEFAULT 100,
    UNIQUE (tarefa_id, recurso_id)
);
CREATE TABLE IF NOT EXISTS historico (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tarefa_id INTEGER,                            -- sem FK: o histórico sobrevive à exclusão
    tarefa_nome TEXT,
    projeto_id INTEGER,
    usuario TEXT NOT NULL,
    campo TEXT NOT NULL,
    valor_antigo TEXT,
    valor_novo TEXT,
    quando TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_hist_tarefa ON historico(tarefa_id, id);
CREATE TABLE IF NOT EXISTS calendario_excecoes (
    data TEXT PRIMARY KEY,
    util INTEGER NOT NULL,                       -- 0 = folga/feriado, 1 = dia trabalhado
    descricao TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS baselines (
    tarefa_id INTEGER PRIMARY KEY REFERENCES tarefas(id) ON DELETE CASCADE,
    projeto_id INTEGER NOT NULL REFERENCES projetos(id) ON DELETE CASCADE,
    inicio TEXT NOT NULL,
    fim TEXT NOT NULL,
    duracao INTEGER NOT NULL,
    salvo_em TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS apontamentos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tarefa_id INTEGER NOT NULL REFERENCES tarefas(id) ON DELETE CASCADE,
    data TEXT NOT NULL,
    horas REAL NOT NULL,
    recurso TEXT DEFAULT '',
    nota TEXT DEFAULT '',
    criado_em TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_apont_tarefa ON apontamentos(tarefa_id, data);
CREATE TABLE IF NOT EXISTS config (
    chave TEXT PRIMARY KEY,
    valor TEXT NOT NULL
);
"""


def caminho_db() -> Path:
    env = os.environ.get("GESTOR_DB")
    if env:
        return Path(env)
    if getattr(sys, "frozen", False):                  # .exe: os dados ficam numa pasta “dados” ao lado do programa
        return Path(sys.executable).resolve().parent / "dados" / "gestor.db"
    return Path(__file__).resolve().parent.parent / "dados" / "gestor.db"


def conectar() -> sqlite3.Connection:
    p = caminho_db()
    p.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(p, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    return conn


@contextmanager
def transacao():
    """Escrita: uma escrita por vez, commit/rollback automáticos."""
    with _LOCK:
        conn = conectar()
        try:
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()


@contextmanager
def leitura():
    conn = conectar()
    try:
        yield conn
    finally:
        conn.close()


def iniciar_banco() -> None:
    with transacao() as conn:
        conn.executescript(ESQUEMA)
        # migração da versão anterior (tabela `feriados` -> exceções de folga)
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='feriados'").fetchone():
            conn.execute("INSERT OR IGNORE INTO calendario_excecoes (data, util, descricao)"
                         " SELECT data, 0, descricao FROM feriados")
            conn.execute("DROP TABLE feriados")
