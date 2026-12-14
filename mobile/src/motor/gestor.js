/* Motor local do Gestor de Projetos: roteador REST (porte de main.py) + persistência + snapshot.
   API pública:  Gestor.iniciar({SQL, armazenamento})  Gestor.chamar(metodo, caminho, corpo, cabecalhos)
                 Gestor.aoEvento(fn)  Gestor.emitir(tipo, dados, {silencioso})  Gestor.exportarSnapshot()
                 Gestor.importarSnapshot(snap)  Gestor.salvarAgora()  Gestor.definirHoje('AAAA-MM-DD') */
(function (g) {
  'use strict';
  const MOD = (g.GestorMod = g.GestorMod || {});
  const rq = (n) => (typeof require === 'function' ? require('./' + n + '.js') : MOD[n]);
  const B = rq('base'), { Banco, TABELAS } = rq('banco'), S = rq('servico'), demo = rq('demo'), ev = rq('eventos');
  const { ErroNegocio, CicloDependencias, diaNum, numIso } = B;

  const MSG_DESKTOP = 'Disponível apenas no programa do computador.';

  // ================================================================== validação (equivalente aos modelos Pydantic)
  class Falha { constructor(msg, tipo) { this.msg = msg; this.tipo = tipo; } }
  const falha = (msg, tipo) => new Falha(msg, tipo);

  function cInt(v) {
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'number') return Number.isSafeInteger(v) ? v
      : falha(Number.isFinite(v) && !Number.isInteger(v) ? 'Input should be a valid integer, got a number with a fractional part' : 'Input should be a valid integer', 'int_parsing');
    if (typeof v === 'string') {
      const t = v.trim();
      if (/^[+-]?\d+(\.0*)?$/.test(t)) { const n = parseInt(t, 10); if (Number.isSafeInteger(n)) return n; }
      return falha('Input should be a valid integer, unable to parse string as an integer', 'int_parsing');
    }
    return falha('Input should be a valid integer', 'int_type');
  }
  function cBool(v) {
    if (typeof v === 'boolean') return v;
    if (v === 0 || v === 1) return v === 1;
    if (typeof v === 'string') {
      const t = v.trim().toLowerCase();
      if (['0', 'off', 'f', 'false', 'n', 'no'].includes(t)) return false;
      if (['1', 'on', 't', 'true', 'y', 'yes'].includes(t)) return true;
    }
    return falha('Input should be a valid boolean, unable to interpret input', 'bool_parsing');
  }
  const cStr = (v) => (typeof v === 'string' ? v : falha('Input should be a valid string', 'string_type'));

  /** Tipos: 'str' | 'int' | 'bool' | ['lit', ...valores] | {lista: tipo} | {obj: esquema}. */
  function converter(tipo, v, loc, erros) {
    let r;
    if (tipo === 'str') r = cStr(v);
    else if (tipo === 'int') r = cInt(v);
    else if (tipo === 'bool') r = cBool(v);
    else if (tipo === 'num') r = (typeof v === 'number' && Number.isFinite(v)) ? v : falha('Input should be a valid number', 'float_type');
    else if (Array.isArray(tipo)) {
      r = tipo.slice(1).includes(v) ? v : falha('Input should be ' + tipo.slice(1).map((x) => "'" + x + "'").join(', '), 'literal_error');
    } else if (tipo.lista) {
      if (!Array.isArray(v)) r = falha('Input should be a valid list', 'list_type');
      else {
        r = v.map((x, i) => converter(tipo.lista, x, loc.concat([i]), erros));
        return r;
      }
    } else if (tipo.obj) {
      return validarObj(tipo.obj, v, loc, erros);
    }
    if (r instanceof Falha) { erros.push({ type: r.tipo, loc, msg: r.msg, input: v }); return undefined; }
    return r;
  }
  /** esquema: { campo: {t: tipo, req?: true, nulo?: bool} }  — só os campos presentes entram no resultado (exclude_unset). */
  function validarObj(esquema, corpo, loc, erros) {
    if (corpo === null || typeof corpo !== 'object' || Array.isArray(corpo)) {
      erros.push({ type: 'model_attributes_type', loc, msg: 'Input should be a valid dictionary or object to extract fields from', input: corpo });
      return undefined;
    }
    const out = {};
    for (const [campo, def] of Object.entries(esquema)) {
      if (!(campo in corpo)) {
        if (def.req) erros.push({ type: 'missing', loc: loc.concat([campo]), msg: 'Field required', input: corpo });
        continue;
      }
      const v = corpo[campo];
      if (v === null && def.nulo !== false) { out[campo] = null; continue; }
      const r = converter(def.t, v, loc.concat([campo]), erros);
      if (r !== undefined) out[campo] = r;
    }
    return out;
  }

  const Prioridade = ['lit', 'baixa', 'media', 'alta', 'urgente'];
  const StatusTarefa = ['lit', 'planejado', 'em_andamento', 'concluido', 'atrasado'];
  const MODELOS = {
    ProjetoIn: {
      nome: { t: 'str' }, cliente: { t: 'str' }, data_inicio: { t: 'str' }, data_fim_prevista: { t: 'str' },
      status: { t: ['lit', 'planejado', 'em_andamento', 'concluido', 'atrasado'] }, responsavel: { t: 'str' },
    },
    LigacaoIn: { predecessora_id: { t: 'int', req: true, nulo: false }, lag: { t: 'int', nulo: false } },
    AlocacaoIn: { recurso_id: { t: 'int' }, nome: { t: 'str' }, percentual: { t: 'int', nulo: false } },
    ProgressoIn: { percentual: { t: 'int', req: true, nulo: false } },
    MoverIn: { direcao: { t: ['lit', 'cima', 'baixo', 'recuar', 'avancar'], req: true, nulo: false } },
    RecursoIn: { nome: { t: 'str' }, tipo: { t: ['lit', 'pessoa', 'equipe', 'equipamento'] }, capacidade: { t: 'int' } },
    SemanaIn: { dias: { t: { lista: 'int' }, req: true, nulo: false } },
    ApontamentoIn: { data: { t: 'str' }, horas: { t: 'num' , req: true, nulo: false }, recurso: { t: 'str' }, nota: { t: 'str' } },
    DuplicarIn: { nome: { t: 'str' }, data_inicio: { t: 'str' } },
    HorasIn: { horas: { t: { lista: 'num' }, req: true, nulo: false } },
    ExcecaoIn: { data: { t: 'str', req: true, nulo: false }, util: { t: 'bool', req: true, nulo: false }, descricao: { t: 'str', nulo: false } },
  };
  MODELOS.TarefaIn = {
    nome: { t: 'str' }, projeto_id: { t: 'int' }, pai_id: { t: 'int' }, data_inicio: { t: 'str' }, data_fim: { t: 'str' },
    duracao: { t: 'int' }, percentual: { t: 'int' }, responsavel: { t: 'str' }, prioridade: { t: Prioridade }, status: { t: StatusTarefa },
    marco: { t: 'bool' }, notas: { t: 'str' },
    predecessoras: { t: { lista: { obj: MODELOS.LigacaoIn } } }, alocacoes: { t: { lista: { obj: MODELOS.AlocacaoIn } } },
  };

  // ================================================================== utilidades HTTP
  function unquote(s) {
    return String(s).replace(/(%[0-9a-fA-F]{2})+/g, (m) => {
      const bytes = m.slice(1).split('%').map((h) => parseInt(h, 16));
      return new TextDecoder('utf-8').decode(Uint8Array.from(bytes));
    });
  }
  function usuarioDa(h) {
    const v = unquote(h['x-usuario'] || '').trim();
    return Array.from(v).slice(0, 60).join('') || 'anônimo';
  }
  const minusculas = (h) => {
    const o = {};
    if (h && typeof h.forEach === 'function' && !Array.isArray(h) && typeof h.get === 'function') h.forEach((v, k) => { o[String(k).toLowerCase()] = v; });
    else if (Array.isArray(h)) for (const [k, v] of h) o[String(k).toLowerCase()] = v;
    else if (h) for (const k of Object.keys(h)) o[k.toLowerCase()] = h[k];
    return o;
  };
  function parseQuery(qs) {
    const q = {};
    if (!qs) return q;
    for (const par of qs.split('&')) {
      if (!par) continue;
      const i = par.indexOf('=');
      const dec = (x) => { try { return decodeURIComponent(x.replace(/\+/g, ' ')); } catch (e) { return unquote(x.replace(/\+/g, ' ')); } };
      q[dec(i < 0 ? par : par.slice(0, i))] = i < 0 ? '' : dec(par.slice(i + 1));      // o último valor vence
    }
    return q;
  }
  const resp = (status, json) => ({ status, json });
  const erro422 = (erros) => resp(422, { detail: erros });

  // ================================================================== rotas
  /** Esquema de query: { nome: {t, padrao?} } — ausente => padrão (null se opcional). */
  const rotas = [];
  function rota(metodo, caminho, op, h) {
    const nomes = [];
    const re = new RegExp('^' + caminho.replace(/\{(\w+)\}/g, (_, n) => { nomes.push(n); return '([^/]+)'; }) + '$');
    rotas.push({ metodo, re, nomes, ints: op.ints || [], query: op.query || {}, body: op.body || null, escrita: !!op.escrita, status: op.status || 200, h });
  }
  const Q = {
    projeto_id: { t: 'int', padrao: null }, responsavel: { t: 'str', padrao: null }, status: { t: 'str', padrao: null },
    prazo: { t: ['lit', 'atrasadas', '7', '30'], padrao: null }, q: { t: 'str', padrao: null },
  };

  rota('GET', '/api/projetos', {}, (c) => S.ganttData(c.conn).projetos);
  rota('POST', '/api/projetos/{pid}/baseline', { ints: ['pid'], escrita: true, status: 201 }, (c) => S.salvarBaseline(c.conn, c.p.pid, c.usuario));
  rota('DELETE', '/api/projetos/{pid}/baseline', { ints: ['pid'], escrita: true }, (c) => S.limparBaseline(c.conn, c.p.pid, c.usuario));
  rota('GET', '/api/apontamentos', { query: { tarefa_id: { t: 'int', padrao: null }, projeto_id: { t: 'int', padrao: null }, desde: { t: 'str', padrao: null } } },
    (c) => S.listarApontamentos(c.conn, c.q.tarefa_id, c.q.projeto_id, c.q.desde));
  rota('POST', '/api/tarefas/{tid}/apontamentos', { ints: ['tid'], body: 'ApontamentoIn', escrita: true, status: 201 }, (c) => S.registrarApontamento(c.conn, c.p.tid, c.dados, c.usuario));
  rota('DELETE', '/api/apontamentos/{aid}', { ints: ['aid'], escrita: true }, (c) => { S.excluirApontamento(c.conn, c.p.aid, c.usuario); return { ok: true }; });
  rota('POST', '/api/projetos/{pid}/duplicar', { ints: ['pid'], body: 'DuplicarIn', escrita: true, status: 201 }, (c) => S.duplicarProjeto(c.conn, c.p.pid, c.dados, c.usuario));
  rota('POST', '/api/projetos', { body: 'ProjetoIn', escrita: true, status: 201 }, (c) => S.criarProjeto(c.conn, c.dados, c.usuario));
  rota('PATCH', '/api/projetos/{pid}', { ints: ['pid'], body: 'ProjetoIn', escrita: true }, (c) => S.atualizarProjeto(c.conn, c.p.pid, c.dados, c.usuario));
  rota('DELETE', '/api/projetos/{pid}', { ints: ['pid'], escrita: true }, (c) => { S.excluirProjeto(c.conn, c.p.pid, c.usuario); return { ok: true }; });
  rota('GET', '/api/projetos/{pid}/caminho-critico', { ints: ['pid'], escrita: true }, (c) => S.calcularCaminhoCritico(c.conn, c.p.pid));
  rota('POST', '/api/projetos/{pid}/compactar', { ints: ['pid'], escrita: true }, (c) => ({ afetadas: S.compactarProjeto(c.conn, c.p.pid, c.usuario) }));

  rota('GET', '/api/tarefas', { query: Q }, (c) => S.listarTarefas(c.conn, null, c.q.projeto_id, c.q.responsavel, c.q.status, c.q.prazo, c.q.q));
  rota('POST', '/api/tarefas', { body: 'TarefaIn', escrita: true, status: 201 }, (c) => S.criarTarefa(c.conn, c.dados, c.usuario));
  rota('PATCH', '/api/tarefas/{tid}', { ints: ['tid'], body: 'TarefaIn', escrita: true }, (c) => S.atualizarTarefa(c.conn, c.p.tid, c.dados, c.usuario));
  rota('PUT', '/api/tarefas/{tid}/progresso', { ints: ['tid'], body: 'ProgressoIn', escrita: true }, (c) => S.atualizarProgresso(c.conn, c.p.tid, c.dados.percentual, c.usuario));
  rota('POST', '/api/tarefas/{tid}/mover', { ints: ['tid'], body: 'MoverIn', escrita: true }, (c) => S.moverTarefa(c.conn, c.p.tid, c.dados.direcao, c.usuario));
  rota('DELETE', '/api/tarefas/{tid}', { ints: ['tid'], escrita: true }, (c) => { S.excluirTarefa(c.conn, c.p.tid, c.usuario); return { ok: true }; });
  rota('GET', '/api/tarefas/{tid}/historico', { ints: ['tid'], query: { limite: { t: 'int', padrao: 200 } } },
    (c) => S.historico(c.conn, c.p.tid, null, c.q.limite));
  rota('GET', '/api/historico', { query: { projeto_id: { t: 'int', padrao: null }, limite: { t: 'int', padrao: 200 } } },
    (c) => S.historico(c.conn, null, c.q.projeto_id, c.q.limite));

  rota('GET', '/api/gantt-data', { query: { projeto_id: { t: 'int', padrao: null } } }, (c) => S.ganttData(c.conn, c.q.projeto_id));
  rota('GET', '/api/dashboard', {}, (c) => S.dashboard(c.conn));
  rota('GET', '/api/alertas', { query: { dias: { t: 'int', padrao: 3 } } }, (c) => S.verificarAtrasos(c.conn, null, c.q.dias));

  rota('GET', '/api/recursos', {}, (c) => ({ recursos: S.listarRecursos(c.conn), carga: S.cargaTrabalho(c.conn) }));
  rota('GET', '/api/recursos/agenda', { query: { inicio: { t: 'str', padrao: null }, dias: { t: 'int', padrao: 42 } } },
    (c) => S.agendaRecursos(c.conn, c.q.inicio, c.q.dias));

  class Previa extends Error { constructor(r) { super('previa'); this.resultado = r; } }
  rota('POST', '/api/recursos/nivelar', { query: { aplicar: { t: 'bool', padrao: false } } }, (c) => {
    let r;
    try {
      c.transacao(() => {
        r = S.nivelarRecursos(c.conn, c.usuario);
        if (!c.q.aplicar) throw new Previa(r);          // força o rollback: nada é gravado
      });
    } catch (e) {
      if (e instanceof Previa) return Object.assign({ aplicado: false }, e.resultado);
      throw e;
    }
    if (r.tarefas.length) c.conn.eventos.emitir('tarefa_movida', { usuario: c.usuario });
    return Object.assign({ aplicado: true }, r);
  });
  rota('POST', '/api/recursos', { body: 'RecursoIn', escrita: true, status: 201 }, (c) => S.criarRecurso(c.conn, c.dados));
  rota('PATCH', '/api/recursos/{rid}', { ints: ['rid'], body: 'RecursoIn', escrita: true }, (c) => S.atualizarRecurso(c.conn, c.p.rid, c.dados));
  rota('DELETE', '/api/recursos/{rid}', { ints: ['rid'], escrita: true }, (c) => { S.excluirRecurso(c.conn, c.p.rid); return { ok: true }; });

  rota('GET', '/api/calendario', {}, (c) => S.obterCalendario(c.conn));
  rota('PUT', '/api/calendario/semana', { body: 'SemanaIn', escrita: true }, (c) => S.definirDiasSemana(c.conn, c.dados.dias));
  rota('PUT', '/api/calendario/horas', { body: 'HorasIn', escrita: true }, (c) => S.definirHorasSemana(c.conn, c.dados.horas));
  rota('POST', '/api/calendario/excecoes', { body: 'ExcecaoIn', escrita: true, status: 201 },
    (c) => S.definirExcecao(c.conn, c.dados.data, c.dados.util, 'descricao' in c.dados ? c.dados.descricao : ''));
  rota('DELETE', '/api/calendario/excecoes/{data}', { escrita: true }, (c) => S.removerExcecao(c.conn, c.p.data));

  rota('POST', '/api/demo', { escrita: true, status: 201 }, (c) => {
    const pid = demo.carregarDemo(c.conn, c.usuario);
    c.depois(() => c.conn.eventos.emitir('projeto_criado', { projeto_id: pid, usuario: c.usuario }));
    return { projeto_id: pid };
  });

  // ================================================================== instância do motor
  function criar() {
    const inst = {};
    let banco = null, armazenamento = null, timer = null, cadeia = Promise.resolve(), vigiaTimer = null, ultimoAlerta = null;
    const corretor = new ev.Corretor();
    let hojeIni = null;

    const pronto = () => { if (!banco) throw new Error('Gestor não iniciado: chame Gestor.iniciar() antes.'); return banco; };

    // ---------------------------------------------------------- persistência
    function agendarSalvar() {
      if (!armazenamento) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; inst.salvarAgora().catch((e) => console.error('Falha ao salvar o banco:', e)); }, 500);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
    inst.salvarAgora = function () {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!banco || !armazenamento) return cadeia;
      cadeia = cadeia.catch(() => {}).then(() => armazenamento.salvar(banco.exportar()));
      return cadeia;
    };

    // ---------------------------------------------------------- transações
    function transacao(fn) {
      const conn = pronto();
      if (conn.emTransacao) return fn();                 // aninhada (nivelar preview) — usa a externa
      conn.begin();
      corretor.reter();
      try {
        const r = fn();
        conn.commit();
        corretor.liberar();
        agendarSalvar();
        return r;
      } catch (e) {
        conn.rollback();
        corretor.descartar();
        throw e;
      }
    }
    // ---------------------------------------------------------- API
    inst.iniciar = async function (opcoes) {
      const { SQL, armazenamento: arm } = opcoes || {};
      if (!SQL) throw new Error('Gestor.iniciar: informe o módulo sql.js em { SQL }.');
      armazenamento = arm || null;
      const bytes = armazenamento ? await armazenamento.carregar() : null;
      if (banco) banco.fechar();
      banco = new Banco(SQL, bytes);
      banco.eventos = corretor;
      banco.hoje = hojeIni;
      if (opcoes.hoje) inst.definirHoje(opcoes.hoje);
      if (vigiaTimer) { clearInterval(vigiaTimer); vigiaTimer = null; }
      if (opcoes.vigia !== false && typeof setInterval === 'function') {
        vigiaTimer = setInterval(() => inst.verificarAlertas(), 60000);
        if (vigiaTimer && typeof vigiaTimer.unref === 'function') vigiaTimer.unref();
      }
      return inst;
    };
    inst.fechar = async function () {
      if (vigiaTimer) { clearInterval(vigiaTimer); vigiaTimer = null; }
      if (timer) await inst.salvarAgora();
      if (banco) { banco.fechar(); banco = null; }
    };
    inst.definirHoje = function (iso) {
      if (iso === null || iso === undefined || iso === '') hojeIni = null;
      else {
        const n = diaNum(String(iso));
        if (n === null) throw new Error('Data inválida para definirHoje: ' + iso);
        hojeIni = n;
      }
      if (banco) banco.hoje = hojeIni;
    };
    inst.aoEvento = (fn) => corretor.assinar(fn);
    /** Emite um evento. { silencioso: true } => não deve ser tratado como alteração de dados (sincronização). */
    inst.emitir = (tipo, dados, opc) => corretor.emitir(tipo, dados, opc && opc.silencioso ? { silencioso: true } : undefined);
    inst.bytes = () => pronto().exportar();

    /** Equivalente ao vigia do servidor: avisa (via evento) quando muda o conjunto de atrasadas. */
    inst.verificarAlertas = function () {
      try {
        const al = S.verificarAtrasos(pronto());
        const chave = al.hoje + '|' + al.atrasadas.map((t) => t.id).join(',');
        if (ultimoAlerta !== null && chave !== ultimoAlerta) {
          corretor.emitir('alertas', { atrasadas: al.atrasadas.length, usuario: 'sistema' }, { silencioso: true });
        }
        ultimoAlerta = chave;
      } catch (e) { /* nunca derrubar o vigia */ }
    };

    inst.chamar = async function (metodo, caminho, corpo, cabecalhos) {
      metodo = String(metodo || 'GET').toUpperCase();
      const cab = minusculas(cabecalhos);
      const i = String(caminho).indexOf('?');
      let path = i < 0 ? String(caminho) : String(caminho).slice(0, i);
      const query = parseQuery(i < 0 ? '' : String(caminho).slice(i + 1));
      path = path.replace(/^[a-z]+:\/\/[^/]+/i, '');

      if (!banco && !path.startsWith('/api/sync')) return resp(503, { detail: 'Motor local não iniciado.' });

      // --- módulos externos / não portados
      if (path.startsWith('/api/sync/') || path === '/api/sync') {
        const sync = g.GestorSync;
        if (sync && typeof sync.tratar === 'function') {
          let c = corpo;
          if (typeof c === 'string') { try { c = c === '' ? undefined : JSON.parse(c); } catch (e) { /* mantém texto */ } }
          try { return await sync.tratar(metodo, path, query, c, cab); }
          catch (e) { return resp(500, { detail: String((e && e.message) || e) }); }
        }
        return resp(404, { detail: 'Not Found' });
      }
      if (path === '/api/importar' || path.startsWith('/api/exportar/')) return resp(501, { detail: MSG_DESKTOP });
      if (!path.startsWith('/api/')) return resp(404, { detail: 'Not Found' });

      // --- roteamento
      let achou = null;
      for (const r of rotas) {
        const m = r.re.exec(path);
        if (!m) continue;
        if (r.metodo === metodo || (metodo === 'HEAD' && r.metodo === 'GET')) { achou = { r, m }; break; }
      }
      if (!achou) {
        // o servidor monta os arquivos estáticos em "/": GET desconhecido => 404; qualquer outro método => 405
        return metodo === 'GET' || metodo === 'HEAD' ? resp(404, { detail: 'Not Found' }) : resp(405, { detail: 'Method Not Allowed' });
      }
      const { r, m } = achou;

      // --- validação (caminho, query, corpo)
      const erros = [], p = {};
      r.nomes.forEach((n, k) => {
        let v = decodeURIComponent(m[k + 1].replace(/%(?![0-9a-fA-F]{2})/g, '%25'));
        if (r.ints.includes(n)) {
          const x = cInt(v);
          if (x instanceof Falha) erros.push({ type: x.tipo, loc: ['path', n], msg: x.msg, input: v });
          else v = x;
        }
        p[n] = v;
      });
      const q = {};
      for (const [n, def] of Object.entries(r.query)) {
        if (!(n in query)) { q[n] = def.padrao; continue; }
        const x = converter(def.t, query[n], ['query', n], erros);
        q[n] = x === undefined ? def.padrao : x;
      }
      let dados = null;
      if (r.body) {
        let c = corpo;
        if (c === undefined || c === null || c === '') erros.push({ type: 'missing', loc: ['body'], msg: 'Field required', input: null });
        else {
          if (typeof c === 'string') {
            try { c = JSON.parse(c); } catch (e) { erros.push({ type: 'json_invalid', loc: ['body', 0], msg: 'JSON decode error', input: {} }); c = undefined; }
          }
          if (c !== undefined) dados = validarObj(MODELOS[r.body], c, ['body'], erros);
        }
      }
      if (erros.length) return erro422(erros);

      // --- execução
      try {
        const conn = pronto();
        const usuario = usuarioDa(cab);
        const depois = [];
        const ctx = { conn, p, q, dados, usuario, depois: (f) => depois.push(f), transacao };
        let json;
        if (r.escrita) {
          json = transacao(() => r.h(ctx));
          depois.forEach((f) => f());
        } else json = r.h(ctx);
        return resp(r.status, JSON.parse(JSON.stringify(json)));
      } catch (e) {
        if (e instanceof ErroNegocio) return resp(e.status, { detail: e.message });
        if (e instanceof CicloDependencias) return resp(409, { detail: e.message });
        if (typeof console !== 'undefined') console.error('Erro interno em', metodo, path, e);
        return resp(500, { detail: 'Internal Server Error' });
      }
    };

    // ---------------------------------------------------------- snapshot (sincronização)
    inst.exportarSnapshot = function () {
      const conn = pronto();
      const tabelas = {};
      for (const t of TABELAS) {
        if (t === 'config') continue;
        tabelas[t] = conn.all('SELECT * FROM ' + t + ' ORDER BY ' + ({ calendario_excecoes: 'data', baselines: 'tarefa_id' }[t] || 'id'));
      }
      tabelas.config = conn.all("SELECT chave, valor FROM config WHERE chave IN ('dias_semana','horas_semana') ORDER BY chave").map((c) => ({ chave: c.chave, valor: c.valor }));
      return { formato: 1, tabelas };
    };

    inst.importarSnapshot = async function (snap) {
      const conn = pronto();
      if (!snap || snap.formato !== 1 || !snap.tabelas || typeof snap.tabelas !== 'object') throw new Error('Snapshot inválido (formato esperado: 1).');
      const T = snap.tabelas;
      for (const t of TABELAS) if (T[t] !== undefined && !Array.isArray(T[t])) throw new Error('Snapshot inválido: tabela ' + t + ' deve ser uma lista.');
      conn.begin();
      try {
        conn.db.exec('PRAGMA defer_foreign_keys = ON');
        for (const t of ['apontamentos', 'baselines', 'alocacoes', 'dependencias', 'historico', 'tarefas', 'recursos', 'projetos', 'calendario_excecoes', 'config']) conn.run('DELETE FROM ' + t);
        conn.run("DELETE FROM sqlite_sequence WHERE name IN ('apontamentos','alocacoes','dependencias','historico','tarefas','recursos','projetos')");
        for (const t of ['projetos', 'recursos', 'tarefas', 'dependencias', 'alocacoes', 'historico', 'calendario_excecoes', 'baselines', 'apontamentos']) {
          const colunas = conn.all('PRAGMA table_info(' + t + ')').map((c) => c.name);
          for (const linha of (T[t] || [])) {
            const ks = colunas.filter((c) => linha[c] !== undefined);
            conn.run('INSERT INTO ' + t + ' (' + ks.join(', ') + ') VALUES (' + ks.map(() => '?').join(', ') + ')', ks.map((c) => linha[c]));
          }
        }
        for (const c of (T.config || [])) {
          if (c.chave === 'dias_semana' || c.chave === 'horas_semana') conn.run('INSERT OR REPLACE INTO config (chave, valor) VALUES (?, ?)', [c.chave, String(c.valor)]);
        }
        const falhas = conn.all('PRAGMA foreign_key_check');
        if (falhas.length) throw new Error('Snapshot inconsistente: referência inválida em ' + falhas[0].table + '.');
        conn.commit();
      } catch (e) {
        conn.rollback();
        throw e;
      }
      await inst.salvarAgora();
      corretor.emitir('recalculo', {}, { silencioso: true });
    };

    return inst;
  }

  const Gestor = criar();
  Gestor.criar = criar;
  Gestor.ESQUEMA = rq('banco').ESQUEMA;
  MOD.gestor = Gestor;
  g.Gestor = Gestor;
  if (typeof module === 'object' && module.exports) module.exports = Gestor;
})(globalThis);
