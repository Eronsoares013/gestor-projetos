/* Camada de banco sobre sql.js (porte de db.py): esquema idêntico, helpers all/get/run e transações. */
(function (g) {
  'use strict';
  const MOD = (g.GestorMod = g.GestorMod || {});

  const ESQUEMA = `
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
`;

  const TABELAS = ['projetos', 'tarefas', 'dependencias', 'recursos', 'alocacoes', 'historico', 'calendario_excecoes', 'baselines', 'apontamentos', 'config'];

  const norm = (args) => (args || []).map((a) => (a === undefined ? null : typeof a === 'boolean' ? (a ? 1 : 0) : a));

  /** Equivalente à conexão sqlite3 do Python, sobre uma sql.js Database. */
  class Banco {
    constructor(SQL, bytes) {
      this.SQL = SQL;
      this.db = bytes && bytes.length ? new SQL.Database(bytes) : new SQL.Database();
      this.emTransacao = false;
      this.hoje = null;            // dia fixo (nº UTC) para testes; null = data local
      this.eventos = null;         // corretor de eventos da instância
      this._pragmas();
      this.db.exec(ESQUEMA);
      // migração da versão anterior (tabela `feriados` -> exceções de folga)
      if (this.get("SELECT 1 x FROM sqlite_master WHERE type='table' AND name='feriados'")) {
        this.run("INSERT OR IGNORE INTO calendario_excecoes (data, util, descricao) SELECT data, 0, descricao FROM feriados");
        this.run('DROP TABLE feriados');
      }
    }
    _pragmas() { this.db.exec('PRAGMA foreign_keys = ON'); }

    /** SELECT -> array de objetos (nomes de coluna). */
    all(sql, args) {
      const st = this.db.prepare(sql);
      try {
        st.bind(norm(args));
        const out = [];
        while (st.step()) out.push(st.getAsObject());
        return out;
      } finally { st.free(); }
    }
    get(sql, args) { const r = this.all(sql, args); return r.length ? r[0] : null; }
    /** Executa uma escrita. Retorna {changes, lastId}. */
    run(sql, args) {
      this.db.run(sql, norm(args));
      const changes = this.db.getRowsModified();
      const lastId = /^\s*(INSERT|REPLACE)/i.test(sql) ? this.get('SELECT last_insert_rowid() AS i').i : null;
      return { changes, lastId };
    }
    begin() { this.db.exec('BEGIN'); this.emTransacao = true; }
    commit() { this.db.exec('COMMIT'); this.emTransacao = false; }
    rollback() { if (this.emTransacao) { try { this.db.exec('ROLLBACK'); } catch (e) { /* já desfeita */ } this.emTransacao = false; } }
    /** Bytes do arquivo SQLite. (sql.js zera os PRAGMAs ao exportar; religamos as chaves estrangeiras.) */
    exportar() {
      const bytes = this.db.export();
      this._pragmas();
      return bytes;
    }
    fechar() { try { this.db.close(); } catch (e) { /* nada */ } }
  }

  MOD.banco = { Banco, ESQUEMA, TABELAS };
  if (typeof module === 'object' && module.exports) module.exports = MOD.banco;
})(globalThis);
