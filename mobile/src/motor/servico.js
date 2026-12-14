/* Regras de negócio (porte de servico.py): projetos, tarefas, dependências, recursos, CPM, alertas.
   Todas as funções recebem `conn` (Banco). Datas internas = nº de dias UTC; no banco/JSON = 'AAAA-MM-DD'. */
(function (g) {
  'use strict';
  const MOD = (g.GestorMod = g.GestorMod || {});
  const rq = (n) => (typeof require === 'function' ? require('./' + n + '.js') : MOD[n]);
  const B = rq('base'), { Calendario } = rq('calendario'), cpm = rq('cpm'), eventos = rq('eventos');
  const { ErroNegocio, ValueError, diaNum, numIso, diaSemana, hojeLocalIso, pyRound, pyRound1, pyStr, pyRepr, verdade, cmp, cmpTupla } = B;

  const PRIORIDADES = ['baixa', 'media', 'alta', 'urgente'];
  const STATUS_BASE = ['planejado', 'em_andamento', 'concluido'];
  const TIPOS_RECURSO = ['pessoa', 'equipe', 'equipamento'];
  const publicar = (conn, t, d) => conn.eventos.publicar(t, d);

  // ---------------------------------------------------------------- utilidades
  /** "Hoje": fixado em conn.hoje (nº de dia; como GESTOR_HOJE no Python) ou a data local do aparelho. */
  const hojePadrao = (conn) => (conn && conn.hoje !== null && conn.hoje !== undefined ? conn.hoje : diaNum(hojeLocalIso()));

  const nulo = (v) => v === null || v === undefined;
  const iso = (n) => numIso(n);
  const get = (o, k) => (o && o[k] !== undefined ? o[k] : null);
  const ou = (...xs) => { for (const x of xs) if (verdade(x)) return x; return xs[xs.length - 1]; };

  function diasSemanaCfg(conn) {
    const r = conn.get("SELECT valor FROM config WHERE chave='dias_semana'");
    let dias = [];
    if (r) {
      const partes = String(r.valor).split(',').filter((x) => x !== '');
      if (partes.every((x) => /^\s*[+-]?\d+\s*$/.test(x))) dias = [...new Set(partes.map((x) => parseInt(x, 10)))].sort((a, b) => a - b);
    }
    return dias.length ? dias : [0, 1, 2, 3, 4];
  }
  /** Horas de cada dia da semana (0=segunda … 6=domingo); dia fora de dias_semana = 0. */
  function horasSemana(conn) {
    const dias = diasSemanaCfg(conn);
    const r = conn.get("SELECT valor FROM config WHERE chave='horas_semana'");
    let guard = [];
    if (r) {
      guard = String(r.valor).split(',').map((x) => Number(x));
      if (guard.some((x) => !Number.isFinite(x))) guard = [];
    }
    if (guard.length !== 7) guard = [8, 8, 8, 8, 8, 8, 8];
    return guard.map((h, i) => (dias.includes(i) ? (h > 0 ? h : 8) : 0));
  }
  function _horasDoDia(d, cal, horas) {
    if (!cal.ehUtil(d)) return 0;
    const h = horas[diaSemana(d)];
    return h > 0 ? h : Math.max(...horas);
  }
  function horasEntre(cal, horas, ini, fim) {
    let total = 0;
    for (let d = ini; d <= fim; d++) total += _horasDoDia(d, cal, horas);
    return Math.round(total * 100) / 100;
  }
  function calendario(conn) {
    const exc = conn.all('SELECT data, util FROM calendario_excecoes ORDER BY data').map((r) => [r.data, !!r.util]);
    return Calendario.obter(diasSemanaCfg(conn), exc);
  }
  /** _d: 'AAAA-MM-DD' (ou prefixo de 10 caracteres) -> nº de dia, null se vazio; ErroNegocio se inválido. */
  function _d(txt) {
    if (nulo(txt) || txt === '') return null;
    const n = diaNum(String(txt).slice(0, 10));
    if (n === null) throw new ErroNegocio('Data inválida: ' + pyRepr(txt) + ' (use AAAA-MM-DD).');
    return n;
  }
  function _hist(conn, tarefa, usuario, campo, antigo, novo) {
    if (pyStr(antigo) === pyStr(novo)) return;
    conn.run(
      'INSERT INTO historico (tarefa_id, tarefa_nome, projeto_id, usuario, campo, valor_antigo, valor_novo) VALUES (?,?,?,?,?,?,?)',
      [tarefa.id, tarefa.nome, tarefa.projeto_id, usuario, campo, nulo(antigo) ? null : pyStr(antigo), nulo(novo) ? null : pyStr(novo)]);
  }
  function _tarefa(conn, tid) {
    const r = conn.get('SELECT * FROM tarefas WHERE id=?', [tid]);
    if (!r) throw new ErroNegocio('Tarefa não encontrada.', 404);
    return r;
  }
  function _projeto(conn, pid) {
    const r = conn.get('SELECT * FROM projetos WHERE id=?', [pid]);
    if (!r) throw new ErroNegocio('Projeto não encontrado.', 404);
    return r;
  }
  const _temFilhos = (conn, tid) => !!conn.get('SELECT 1 x FROM tarefas WHERE pai_id=? LIMIT 1', [tid]);
  function _prioridade(v) {
    if (!PRIORIDADES.includes(v)) throw new ErroNegocio('Prioridade inválida: ' + pyRepr(v) + '. Use ' + PRIORIDADES.join(', ') + '.');
    return v;
  }
  const strip = (s) => String(s).trim();

  // ---------------------------------------------------------------- projetos
  function criarProjeto(conn, dados, usuario = 'sistema') {
    const nome = strip(ou(dados.nome, ''));
    if (!nome) throw new ErroNegocio('Informe o nome do projeto.');
    const ini = _d(dados.data_inicio), fim = _d(dados.data_fim_prevista);
    if (ini !== null && fim !== null && fim < ini) throw new ErroNegocio('A data fim prevista não pode ser anterior ao início.');
    const { lastId: pid } = conn.run(
      'INSERT INTO projetos (nome, cliente, data_inicio, data_fim_prevista, status, responsavel) VALUES (?,?,?,?,?,?)',
      [nome, ou(dados.cliente, ''), ini === null ? null : iso(ini), fim === null ? null : iso(fim),
        ou(dados.status, 'planejado'), ou(dados.responsavel, '')]);
    publicar(conn, 'projeto_criado', { projeto_id: pid, usuario });
    return { id: pid };
  }

  function duplicarProjeto(conn, pid, dados, usuario = 'sistema') {
    const p = _projeto(conn, pid);
    const nome = strip(ou(dados.nome, '')) || (p.nome + ' (cópia)');
    const novoIni = _d(dados.data_inicio);
    const tarefas = conn.all('SELECT * FROM tarefas WHERE projeto_id=? ORDER BY id', [pid]);
    const cal = calendario(conn);
    let iniAnt = _d(p.data_inicio);
    if (iniAnt === null && tarefas.length) iniAnt = Math.min(...tarefas.map((t) => diaNum(t.data_inicio)));
    let desl = 0;
    if (novoIni !== null && iniAnt !== null) {
      try { desl = cal.indice(novoIni) - cal.indice(iniAnt); } catch (e) { desl = 0; }
    }
    const mover = (d) => {
      if (d === null || !desl) return d;
      try { return cal.data(cal.indice(d) + desl); } catch (e) { return d; }
    };
    const fimPrev = _d(p.data_fim_prevista);
    const base = novoIni !== null ? novoIni : iniAnt;
    const fimNovo = mover(fimPrev);
    const { lastId: novo } = conn.run(
      'INSERT INTO projetos (nome, cliente, data_inicio, data_fim_prevista, status, responsavel) VALUES (?,?,?,?,?,?)',
      [nome, p.cliente, base === null ? null : iso(base), fimNovo === null ? null : iso(fimNovo), 'planejado', p.responsavel]);
    const ids = new Map();
    for (const t of tarefas) {
      const di = mover(diaNum(t.data_inicio)), df = mover(diaNum(t.data_fim));
      const { lastId } = conn.run(
        'INSERT INTO tarefas (projeto_id, nome, data_inicio, data_fim, duracao, percentual, responsavel, prioridade, status, marco, ordem, notas, resumo) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [novo, t.nome, iso(di), iso(df), t.duracao, 0, t.responsavel, t.prioridade, 'planejado', t.marco, t.ordem, t.notas, t.resumo]);
      ids.set(t.id, lastId);
    }
    for (const t of tarefas) if (ids.has(t.pai_id)) conn.run('UPDATE tarefas SET pai_id=? WHERE id=?', [ids.get(t.pai_id), ids.get(t.id)]);
    for (const d of conn.all('SELECT * FROM dependencias WHERE tarefa_id IN (SELECT id FROM tarefas WHERE projeto_id=?)', [pid])) {
      if (ids.has(d.predecessora_id)) conn.run('INSERT INTO dependencias (tarefa_id, predecessora_id, tipo, lag) VALUES (?,?,?,?)', [ids.get(d.tarefa_id), ids.get(d.predecessora_id), d.tipo, d.lag]);
    }
    for (const a of conn.all('SELECT * FROM alocacoes WHERE tarefa_id IN (SELECT id FROM tarefas WHERE projeto_id=?)', [pid])) {
      conn.run('INSERT INTO alocacoes (tarefa_id, recurso_id, percentual) VALUES (?,?,?)', [ids.get(a.tarefa_id), a.recurso_id, a.percentual]);
    }
    recalcular(conn, novo, usuario);
    publicar(conn, 'projeto_criado', { projeto_id: novo, usuario });
    return { id: novo, tarefas: ids.size };
  }

  function atualizarProjeto(conn, pid, dados, usuario = 'sistema') {
    const atual = _projeto(conn, pid);
    const campos = {};
    for (const k of ['nome', 'cliente', 'responsavel', 'status']) {
      if (k in dados && !nulo(dados[k])) campos[k] = strip(dados[k]);
    }
    if ('nome' in campos && !campos.nome) throw new ErroNegocio('Informe o nome do projeto.');
    for (const k of ['data_inicio', 'data_fim_prevista']) {
      if (k in dados) { const d = _d(dados[k]); campos[k] = d === null ? null : iso(d); }
    }
    const ini = 'data_inicio' in campos ? campos.data_inicio : atual.data_inicio;
    const fim = 'data_fim_prevista' in campos ? campos.data_fim_prevista : atual.data_fim_prevista;
    if (ini && fim && fim < ini) throw new ErroNegocio('A data fim prevista não pode ser anterior ao início.');
    const ks = Object.keys(campos);
    if (ks.length) conn.run('UPDATE projetos SET ' + ks.map((k) => k + '=?').join(', ') + ' WHERE id=?', [...ks.map((k) => campos[k]), pid]);
    publicar(conn, 'projeto_atualizado', { projeto_id: pid, usuario });
    return { id: pid };
  }

  function excluirProjeto(conn, pid, usuario = 'sistema') {
    _projeto(conn, pid);
    conn.run('DELETE FROM projetos WHERE id=?', [pid]);
    publicar(conn, 'projeto_excluido', { projeto_id: pid, usuario });
  }

  // ---------------------------------------------------------------- recálculo
  /** Reagenda todo o projeto; retorna os ids das folhas cujas datas mudaram. */
  function recalcular(conn, projetoId, usuario = 'sistema (dependência)', compactar = false) {
    const cal = calendario(conn);
    const rows = conn.all('SELECT * FROM tarefas WHERE projeto_id=?', [projetoId]);
    if (!rows.length) return [];
    const deps = conn.all(
      'SELECT d.* FROM dependencias d JOIN tarefas t ON t.id=d.tarefa_id WHERE t.projeto_id=?', [projetoId]
    ).map((d) => [d.predecessora_id, d.tarefa_id, d.lag]);
    const entrada = rows.map((r) => {
      const i = cal.indice(diaNum(r.data_inicio));
      return { id: r.id, pai_id: r.pai_id, projeto_id: projetoId, S: r.marco ? i + 1 : i, dur: r.duracao,
        marco: !!r.marco, percentual: r.percentual };
    });
    const res = cpm.agendar(entrada, deps, compactar);

    const mudou = [];
    for (const r of rows) {
      const x = res.get(r.id);
      const ini = iso(cal.data(x.ia)), fim = iso(cal.data(x.ib));
      let dur = r.marco ? 0 : (x.resumo ? x.dur : r.duracao);
      if (x.resumo) dur = x.dur;
      const pct = x.resumo ? x.percentual : r.percentual;
      const novo = [ini, fim, dur, pct, x.folga, x.critica ? 1 : 0, x.resumo ? 1 : 0];
      const velho = [r.data_inicio, r.data_fim, r.duracao, r.percentual, r.folga, r.critica, r.resumo];
      if (novo.every((v, k) => v === velho[k])) continue;
      conn.run(
        "UPDATE tarefas SET data_inicio=?, data_fim=?, duracao=?, percentual=?, folga=?, critica=?, resumo=?, atualizado_em=datetime('now','localtime') WHERE id=?",
        [...novo, r.id]);
      if (!x.resumo && (ini !== r.data_inicio || fim !== r.data_fim)) {
        _hist(conn, r, usuario, 'data_inicio', r.data_inicio, ini);
        _hist(conn, r, usuario, 'data_fim', r.data_fim, fim);
        mudou.push(r.id);
      }
    }
    return mudou;
  }

  function calcularCaminhoCritico(conn, projetoId) {
    _projeto(conn, projetoId);
    recalcular(conn, projetoId);
    const rows = conn.all('SELECT * FROM tarefas WHERE projeto_id=? AND critica=1 AND resumo=0 ORDER BY data_inicio, id', [projetoId]);
    const todas = conn.get('SELECT MIN(data_inicio) i, MAX(data_fim) f FROM tarefas WHERE projeto_id=? AND resumo=0', [projetoId]);
    const cal = calendario(conn);
    let dur = null;
    if (todas.i) dur = cal.diasUteisEntre(diaNum(todas.i), diaNum(todas.f));
    return { projeto_id: projetoId, tarefas: rows.map((r) => r.id), nomes: rows.map((r) => r.nome),
      inicio: todas.i, fim: todas.f, duracao_dias_uteis: dur };
  }

  function compactarProjeto(conn, projetoId, usuario) {
    _projeto(conn, projetoId);
    const mudou = recalcular(conn, projetoId, usuario + ' (compactar)', true);
    publicar(conn, 'recalculo', { projeto_id: projetoId, usuario, afetadas: mudou });
    return mudou;
  }

  // ---------------------------------------------------------------- tarefas
  /** Retorna [inicio, fim, duracao] (dias) ou lança ErroNegocio. */
  function _resolverDatas(cal, marco, inicio, fim, duracao) {
    try {
      const ini = cal.utilAPartir(inicio);
      if (marco) return [ini, ini, 0];
      if (fim !== null) {
        return [ini, fim >= ini ? cal.data(cal.indiceAnterior(fim)) : ini, cal.diasUteisEntre(ini, fim)];
      }
      const d = Math.max(1, Math.trunc(Number(ou(duracao, 1))));
      return [ini, cal.fimPorDuracao(ini, d), d];
    } catch (e) {
      if (e instanceof ValueError) throw new ErroNegocio(e.message);
      throw e;
    }
  }
  function _statusPorPct(pct, statusPedido, atual) {
    if (pct >= 100) return 'concluido';
    if (pct > 0) return 'em_andamento';
    if (statusPedido === 'planejado' || statusPedido === 'em_andamento') return statusPedido;
    return atual !== 'concluido' ? atual : 'planejado';
  }
  function _num(v) {
    if (nulo(v) || typeof v === 'object') return NaN;
    if (typeof v === 'string' && v.trim() === '') return NaN;
    return Number(v);
  }
  function _pct(v) {
    const f = _num(v);
    if (!Number.isFinite(f)) throw new ErroNegocio('Percentual inválido.');
    const p = pyRound(f);
    if (!(p >= 0 && p <= 100)) throw new ErroNegocio('O percentual deve estar entre 0 e 100.');
    return p;
  }
  function _capacidade(v) {
    const f = _num(v);
    if (!Number.isFinite(f)) throw new ErroNegocio('Capacidade inválida.');
    const c = pyRound(f);
    if (!(c >= 1 && c <= 1000)) throw new ErroNegocio('A capacidade deve estar entre 1 e 1000 (%).');
    return c;
  }
  function _proximaOrdem(conn, projetoId, paiId) {
    return conn.get('SELECT COALESCE(MAX(ordem),0)+1 n FROM tarefas WHERE projeto_id=? AND pai_id IS ?', [projetoId, paiId]).n;
  }
  function _virarResumo(conn, pai, usuario) {
    if (pai.marco) throw new ErroNegocio('Um marco não pode ter subtarefas.');
    const n = conn.run('DELETE FROM dependencias WHERE tarefa_id=? OR predecessora_id=?', [pai.id, pai.id]).changes;
    if (n) _hist(conn, pai, usuario, 'predecessoras', '(com dependências)', '(virou resumo — removidas)');
    conn.run('DELETE FROM alocacoes WHERE tarefa_id=?', [pai.id]);
  }

  function criarTarefa(conn, dados, usuario = 'sistema') {
    const nome = strip(ou(dados.nome, ''));
    if (!nome) throw new ErroNegocio('Informe o nome da tarefa.');
    let pai = null, projetoId;
    const paiId = dados.pai_id;
    if (verdade(paiId)) {
      pai = _tarefa(conn, paiId);
      projetoId = pai.projeto_id;
      if (verdade(dados.projeto_id) && dados.projeto_id !== projetoId) throw new ErroNegocio('A tarefa pai pertence a outro projeto.');
    } else {
      projetoId = dados.projeto_id;
      if (!verdade(projetoId)) throw new ErroNegocio('Informe o projeto da tarefa.');
    }
    const proj = _projeto(conn, projetoId);
    const cal = calendario(conn);

    const marco = verdade(dados.marco);
    let inicio = _d(dados.data_inicio);
    if (inicio === null && pai) inicio = _d(pai.data_inicio);
    if (inicio === null) inicio = _d(proj.data_inicio);
    if (inicio === null) inicio = hojePadrao(conn);
    const duracao = dados.duracao;
    let fimPedido = (nulo(duracao) || duracao === '') ? _d(dados.data_fim) : null;
    const [ini, fim, dur] = _resolverDatas(cal, marco, inicio, fimPedido, duracao);

    let pct = _pct(ou(dados.percentual, 0));
    if (marco && pct !== 0 && pct !== 100) pct = pct >= 50 ? 100 : 0;
    const status = _statusPorPct(pct, dados.status, 'planejado');
    const prio = _prioridade(ou(dados.prioridade, 'media'));

    if (pai) _virarResumo(conn, pai, usuario);
    const { lastId: tid } = conn.run(
      'INSERT INTO tarefas (projeto_id, pai_id, nome, data_inicio, data_fim, duracao, percentual, responsavel, prioridade, status, marco, ordem, notas) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [projetoId, verdade(paiId) ? paiId : null, nome, iso(ini), iso(fim), dur, pct, strip(ou(dados.responsavel, '')), prio, status,
        marco ? 1 : 0, _proximaOrdem(conn, projetoId, verdade(paiId) ? paiId : null), ou(dados.notas, '')]);
    const t = _tarefa(conn, tid);
    _hist(conn, t, usuario, 'criada', null, nome);
    if (verdade(dados.predecessoras)) definirPredecessoras(conn, tid, dados.predecessoras, usuario, false);
    if (verdade(dados.alocacoes)) definirAlocacoes(conn, tid, dados.alocacoes, usuario, false);
    const afetadas = recalcular(conn, projetoId);
    publicar(conn, 'tarefa_criada', { tarefa_id: tid, projeto_id: projetoId, usuario, nome, afetadas });
    return { id: tid, afetadas };
  }

  function atualizarTarefa(conn, tid, dados, usuario = 'sistema') {
    const t = _tarefa(conn, tid);
    const resumo = _temFilhos(conn, tid);
    const cal = calendario(conn);
    const upd = {};

    if ('nome' in dados) {
      const nome = strip(ou(dados.nome, ''));
      if (!nome) throw new ErroNegocio('Informe o nome da tarefa.');
      upd.nome = nome;
    }
    if ('responsavel' in dados) upd.responsavel = strip(ou(dados.responsavel, ''));
    if ('notas' in dados) upd.notas = ou(dados.notas, '');
    if ('prioridade' in dados) upd.prioridade = _prioridade(dados.prioridade);

    const tocouDatas = ['data_inicio', 'data_fim', 'duracao', 'marco'].some((k) => k in dados);
    const tocouProg = 'percentual' in dados || 'status' in dados;
    if (resumo && (tocouDatas || tocouProg)) {
      throw new ErroNegocio('Tarefa-resumo: datas e progresso são calculados a partir das subtarefas. Edite as subtarefas.');
    }

    let inicioPedido = null;
    if (tocouDatas) {
      const marco = 'marco' in dados ? verdade(dados.marco) : !!t.marco;
      let inicio = _d(dados.data_inicio);
      if (inicio === null) inicio = diaNum(t.data_inicio);
      inicioPedido = inicio;
      let fim = 'data_fim' in dados ? _d(dados.data_fim) : null;
      let dur = 'duracao' in dados ? dados.duracao : null;
      const fimAtual = diaNum(t.data_fim);
      // prioridade: fim alterado > duração alterada > mantém duração
      if (fim !== null && fim !== fimAtual) {
        dur = null;
      } else {
        fim = null;
        if (nulo(dur) || dur === '' || Math.trunc(Number(dur)) === t.duracao) dur = !(t.marco && !marco) ? t.duracao : 1;
        else dur = Math.trunc(Number(dur));
      }
      if (marco && !t.marco) dur = 0;
      const [ini, fimc, d] = _resolverDatas(cal, marco, inicio, fim, dur);
      upd.data_inicio = iso(ini); upd.data_fim = iso(fimc); upd.duracao = d; upd.marco = marco ? 1 : 0;
      if (marco && t.percentual !== 0 && t.percentual !== 100) upd.percentual = 0;
    }

    if (tocouProg) {
      let pct = 'percentual' in dados ? _pct(dados.percentual) : t.percentual;
      let status = get(dados, 'status');
      if (status === 'atrasado') status = null;
      if (status !== null && !STATUS_BASE.includes(status)) throw new ErroNegocio('Status inválido: ' + pyRepr(status) + '.');
      if (!('percentual' in dados) && verdade(status)) {
        // movimento no Kanban: o status manda no percentual
        if (status === 'concluido') pct = 100;
        else if (status === 'planejado') pct = 0;
        else if (status === 'em_andamento' && (pct === 0 || pct === 100)) pct = t.percentual === 0 ? 0 : 90;
      }
      if ('percentual' in dados && t.marco) pct = pct >= 50 ? 100 : 0;
      upd.percentual = pct;
      upd.status = _statusPorPct(pct, status, t.status);
    }

    const ks = Object.keys(upd);
    for (const k of ks) _hist(conn, t, usuario, k, t[k], upd[k]);
    if (ks.length) {
      conn.run("UPDATE tarefas SET " + ks.map((k) => k + '=?').join(', ') + ", atualizado_em=datetime('now','localtime') WHERE id=?",
        [...ks.map((k) => upd[k]), tid]);
    }
    if ('predecessoras' in dados && !nulo(dados.predecessoras)) {
      if (resumo) throw new ErroNegocio('Tarefa-resumo não pode ter predecessoras; ligue as subtarefas.');
      definirPredecessoras(conn, tid, dados.predecessoras, usuario);
    }
    if ('alocacoes' in dados && !nulo(dados.alocacoes)) definirAlocacoes(conn, tid, dados.alocacoes, usuario);

    if ('projeto_id' in dados && !nulo(dados.projeto_id) && dados.projeto_id !== t.projeto_id) {
      throw new ErroNegocio('Para trocar de projeto, crie a tarefa no projeto de destino.');
    }

    const afetadas = recalcular(conn, t.projeto_id).filter((a) => a !== tid);
    const novo = _tarefa(conn, tid);
    const ajustada = inicioPedido !== null && novo.data_inicio !== iso(cal.utilAPartir(inicioPedido));

    let tipo;
    if (upd.percentual === 100 && t.percentual !== 100) tipo = 'tarefa_concluida';
    else if (tocouDatas || afetadas.length) tipo = 'tarefa_movida';
    else tipo = 'tarefa_atualizada';
    publicar(conn, tipo, { tarefa_id: tid, projeto_id: t.projeto_id, usuario, nome: novo.nome, afetadas });
    return { id: tid, afetadas, ajustada_por_dependencia: ajustada };
  }

  const atualizarProgresso = (conn, tid, percentual, usuario = 'sistema') => atualizarTarefa(conn, tid, { percentual }, usuario);

  // ---------------------------------------------------------------- linha de base e apontamentos
  function salvarBaseline(conn, pid, usuario = 'sistema') {
    _projeto(conn, pid);
    conn.run('DELETE FROM baselines WHERE projeto_id=?', [pid]);
    conn.run('INSERT INTO baselines (tarefa_id, projeto_id, inicio, fim, duracao) SELECT id, projeto_id, data_inicio, data_fim, duracao FROM tarefas WHERE projeto_id=?', [pid]);
    const n = conn.get('SELECT COUNT(*) n FROM baselines WHERE projeto_id=?', [pid]).n;
    publicar(conn, 'recalculo', { projeto_id: pid, usuario, afetadas: [] });
    return { tarefas: n };
  }
  function limparBaseline(conn, pid, usuario = 'sistema') {
    _projeto(conn, pid);
    conn.run('DELETE FROM baselines WHERE projeto_id=?', [pid]);
    publicar(conn, 'recalculo', { projeto_id: pid, usuario, afetadas: [] });
    return { ok: true };
  }
  function registrarApontamento(conn, tid, dados, usuario = 'sistema') {
    const t = _tarefa(conn, tid);
    if (t.resumo || t.marco) throw new ErroNegocio('Aponte horas em uma tarefa (não em resumo ou marco).');
    let d = _d(dados.data);
    if (d === null) d = hojePadrao(conn);
    const n = _num(dados.horas);
    if (!Number.isFinite(n)) throw new ErroNegocio('Informe as horas trabalhadas.');
    const h = Math.round(n * 100) / 100;
    if (!(h > 0 && h <= 24)) throw new ErroNegocio('As horas devem estar entre 0 e 24.');
    const { lastId } = conn.run('INSERT INTO apontamentos (tarefa_id, data, horas, recurso, nota) VALUES (?,?,?,?,?)',
      [tid, iso(d), h, strip(ou(dados.recurso, '')), strip(ou(dados.nota, ''))]);
    _hist(conn, t, usuario, 'horas_apontadas', null, h + ' h em ' + iso(d));
    publicar(conn, 'recalculo', { projeto_id: t.projeto_id, usuario, afetadas: [] });
    return { id: lastId };
  }
  function excluirApontamento(conn, aid, usuario = 'sistema') {
    const a = conn.get('SELECT * FROM apontamentos WHERE id=?', [aid]);
    if (!a) throw new ErroNegocio('Apontamento não encontrado.', 404);
    const t = _tarefa(conn, a.tarefa_id);
    conn.run('DELETE FROM apontamentos WHERE id=?', [aid]);
    _hist(conn, t, usuario, 'horas_removidas', a.horas + ' h em ' + a.data, null);
    publicar(conn, 'recalculo', { projeto_id: t.projeto_id, usuario, afetadas: [] });
  }
  function listarApontamentos(conn, tarefaId = null, projetoId = null, desde = null) {
    const where = [], args = [];
    if (verdade(tarefaId)) { where.push('a.tarefa_id=?'); args.push(tarefaId); }
    if (verdade(projetoId)) { where.push('t.projeto_id=?'); args.push(projetoId); }
    if (verdade(desde)) { where.push('a.data>=?'); args.push(desde); }
    return conn.all('SELECT a.id, a.tarefa_id, t.nome AS tarefa, t.projeto_id, a.data, a.horas, a.recurso, a.nota FROM apontamentos a JOIN tarefas t ON t.id=a.tarefa_id'
      + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY a.data DESC, a.id DESC', args);
  }

  function excluirTarefa(conn, tid, usuario = 'sistema') {
    const t = _tarefa(conn, tid);
    _hist(conn, t, usuario, 'excluida', t.nome, null);
    conn.run('DELETE FROM tarefas WHERE id=?', [tid]);
    const afetadas = recalcular(conn, t.projeto_id);
    publicar(conn, 'tarefa_excluida', { tarefa_id: tid, projeto_id: t.projeto_id, usuario, nome: t.nome, afetadas });
  }

  /** cima | baixo | recuar (vira filha da irmã anterior) | avancar (sobe um nível). */
  function moverTarefa(conn, tid, direcao, usuario = 'sistema') {
    const t = _tarefa(conn, tid);
    const pid = t.projeto_id;
    const irmas = (pai) => conn.all('SELECT id FROM tarefas WHERE projeto_id=? AND pai_id IS ? ORDER BY ordem, id', [pid, pai]).map((r) => r.id);
    const gravar = (ids) => ids.forEach((i, n) => conn.run('UPDATE tarefas SET ordem=? WHERE id=?', [n + 1, i]));

    const lista = irmas(t.pai_id);
    const pos = lista.indexOf(tid);
    if (direcao === 'cima' || direcao === 'baixo') {
      const alvo = direcao === 'cima' ? pos - 1 : pos + 1;
      if (alvo >= 0 && alvo < lista.length) {
        [lista[pos], lista[alvo]] = [lista[alvo], lista[pos]];
        gravar(lista);
      }
    } else if (direcao === 'recuar') {
      if (pos === 0) throw new ErroNegocio('Não há tarefa anterior no mesmo nível para receber esta como subtarefa.');
      const novoPai = _tarefa(conn, lista[pos - 1]);
      _virarResumo(conn, novoPai, usuario);
      lista.splice(pos, 1);
      gravar(lista);
      conn.run('UPDATE tarefas SET pai_id=?, ordem=? WHERE id=?', [novoPai.id, _proximaOrdem(conn, pid, novoPai.id), tid]);
      _hist(conn, t, usuario, 'pai', t.pai_id, novoPai.id);
    } else if (direcao === 'avancar') {
      if (t.pai_id === null) throw new ErroNegocio('A tarefa já está no nível mais alto.');
      const pai = _tarefa(conn, t.pai_id);
      const avos = irmas(pai.pai_id);
      avos.splice(avos.indexOf(pai.id) + 1, 0, tid);
      conn.run('UPDATE tarefas SET pai_id=? WHERE id=?', [pai.pai_id, tid]);
      gravar(avos);
      gravar(irmas(pai.id).filter((i) => i !== tid));
      _hist(conn, t, usuario, 'pai', t.pai_id, pai.pai_id);
    } else {
      throw new ErroNegocio('Direção inválida.');
    }
    const afetadas = recalcular(conn, pid);
    publicar(conn, 'tarefa_movida', { tarefa_id: tid, projeto_id: pid, usuario, nome: t.nome, afetadas });
    return { id: tid };
  }

  // ---------------------------------------------------------------- dependências e recursos
  function definirPredecessoras(conn, tid, lista, usuario = 'sistema', registrar = true) {
    const t = _tarefa(conn, tid);
    if (_temFilhos(conn, tid)) throw new ErroNegocio('Tarefa-resumo não pode ter predecessoras; ligue as subtarefas.');
    const antigas = conn.all('SELECT predecessora_id p, lag FROM dependencias WHERE tarefa_id=? ORDER BY predecessora_id', [tid]);
    const outras = conn.all(
      'SELECT d.* FROM dependencias d JOIN tarefas x ON x.id=d.tarefa_id WHERE x.projeto_id=? AND d.tarefa_id<>?',
      [t.projeto_id, tid]).map((d) => [d.predecessora_id, d.tarefa_id]);
    const novas = new Map();                                   // predecessora -> lag (ordem de inserção)
    for (const item of lista) {
      const pid = Math.trunc(Number('predecessora_id' in item ? item.predecessora_id : item.id));
      const lag = Math.trunc(Number(ou(item.lag, 0)));
      const p = _tarefa(conn, pid);
      if (p.projeto_id !== t.projeto_id) throw new ErroNegocio('Predecessora de outro projeto não é permitida.');
      if (_temFilhos(conn, pid)) throw new ErroNegocio("'" + p.nome + "' é tarefa-resumo; ligue uma de suas subtarefas.");
      if (cpm.criaCiclo(outras.concat([...novas.keys()].map((k) => [k, tid])), pid, tid) || pid === tid) {
        throw new ErroNegocio("Dependência circular: '" + p.nome + "' já depende (direta ou indiretamente) de '" + t.nome + "'.", 409);
      }
      novas.set(pid, lag);
    }
    conn.run('DELETE FROM dependencias WHERE tarefa_id=?', [tid]);
    for (const [pid, lag] of novas) {
      conn.run("INSERT INTO dependencias (tarefa_id, predecessora_id, tipo, lag) VALUES (?,?,'FS',?)", [tid, pid, lag]);
    }
    if (registrar) {
      const fmt = (xs) => xs.map(([p, l]) => p + (l ? (l > 0 ? '+' : '-') + Math.abs(l) : '')).join(', ') || '(nenhuma)';
      _hist(conn, t, usuario, 'predecessoras', fmt(antigas.map((a) => [a.p, a.lag])), fmt([...novas]));
    }
  }

  function definirAlocacoes(conn, tid, lista, usuario = 'sistema', registrar = true) {
    const t = _tarefa(conn, tid);
    const antigas = conn.all('SELECT r.nome, a.percentual FROM alocacoes a JOIN recursos r ON r.id=a.recurso_id WHERE a.tarefa_id=? ORDER BY r.nome', [tid]);
    const novas = new Map();
    for (const item of lista) {
      let rid = item.recurso_id;
      if (!verdade(rid) && verdade(item.nome)) {
        const r = conn.get('SELECT id FROM recursos WHERE nome=?', [strip(item.nome)]);
        rid = r ? r.id : criarRecurso(conn, { nome: item.nome }).id;
      }
      if (!verdade(rid) || !conn.get('SELECT 1 x FROM recursos WHERE id=?', [rid])) throw new ErroNegocio('Recurso não encontrado.', 404);
      const p = _pct('percentual' in item ? item.percentual : 100);
      if (p === 0) continue;
      novas.set(Math.trunc(Number(rid)), p);
    }
    conn.run('DELETE FROM alocacoes WHERE tarefa_id=?', [tid]);
    for (const [rid, p] of novas) conn.run('INSERT INTO alocacoes (tarefa_id, recurso_id, percentual) VALUES (?,?,?)', [tid, rid, p]);
    if (registrar) {
      const nomes = new Map(conn.all('SELECT id, nome FROM recursos').map((r) => [r.id, r.nome]));
      const fmt = (xs) => xs.map(([n, p]) => n + ' ' + p + '%').join(', ') || '(nenhum)';
      _hist(conn, t, usuario, 'recursos', fmt(antigas.map((a) => [a.nome, a.percentual])),
        fmt([...novas].map(([r, p]) => [nomes.get(r), p]).sort(cmpTupla)));
    }
  }

  function criarRecurso(conn, dados) {
    const nome = strip(ou(dados.nome, ''));
    if (!nome) throw new ErroNegocio('Informe o nome do recurso.');
    if (conn.get('SELECT 1 x FROM recursos WHERE nome=?', [nome])) throw new ErroNegocio('Já existe um recurso com esse nome.', 409);
    const cap = _capacidade('capacidade' in dados ? dados.capacidade : 100);
    const tipo = TIPOS_RECURSO.includes(dados.tipo) ? dados.tipo : 'pessoa';
    const { lastId } = conn.run('INSERT INTO recursos (nome, tipo, capacidade) VALUES (?,?,?)', [nome, tipo, cap]);
    publicar(conn, 'recurso_alterado');
    return { id: lastId };
  }

  function atualizarRecurso(conn, rid, dados) {
    if (!conn.get('SELECT 1 x FROM recursos WHERE id=?', [rid])) throw new ErroNegocio('Recurso não encontrado.', 404);
    const campos = {};
    if (verdade(dados.nome)) campos.nome = strip(dados.nome);
    if ('capacidade' in dados) campos.capacidade = _capacidade(dados.capacidade);
    if (TIPOS_RECURSO.includes(dados.tipo)) campos.tipo = dados.tipo;
    const ks = Object.keys(campos);
    if (ks.length) {
      try {
        conn.run('UPDATE recursos SET ' + ks.map((k) => k + '=?').join(', ') + ' WHERE id=?', [...ks.map((k) => campos[k]), rid]);
      } catch (e) {
        if (/UNIQUE|constraint/i.test(String(e && e.message))) throw new ErroNegocio('Já existe um recurso com esse nome.', 409);
        throw e;
      }
    }
    publicar(conn, 'recurso_alterado');
    return { id: rid };
  }

  function excluirRecurso(conn, rid) {
    conn.run('DELETE FROM recursos WHERE id=?', [rid]);
    publicar(conn, 'recurso_alterado');
  }

  const listarRecursos = (conn) => conn.all('SELECT * FROM recursos ORDER BY nome');

  // ---------------------------------------------------------------- calendário do usuário
  function obterCalendario(conn) {
    return {
      dias_semana: diasSemanaCfg(conn),
      horas_semana: horasSemana(conn),
      excecoes: conn.all('SELECT * FROM calendario_excecoes ORDER BY data').map((r) => ({ data: r.data, util: !!r.util, descricao: r.descricao })),
    };
  }
  function _recalcularTodos(conn) {
    for (const p of conn.all('SELECT id FROM projetos')) recalcular(conn, p.id, 'sistema (calendário)');
    publicar(conn, 'recalculo');
  }
  function definirDiasSemana(conn, dias) {
    let limpo;
    try {
      limpo = [...new Set(dias.map((d) => {
        const n = _num(d);
        if (!Number.isFinite(n)) throw new TypeError('x');
        return Math.trunc(n);
      }))].sort((a, b) => a - b);
    } catch (e) { throw new ErroNegocio('Dias da semana inválidos.'); }
    if (!limpo.length || limpo.some((d) => d < 0 || d > 6)) throw new ErroNegocio('Marque ao menos um dia da semana (0=segunda … 6=domingo).');
    conn.run("INSERT OR REPLACE INTO config (chave, valor) VALUES ('dias_semana', ?)", [limpo.join(',')]);
    _recalcularTodos(conn);
    return obterCalendario(conn);
  }
  function definirHorasSemana(conn, horas) {
    let h;
    try {
      h = horas.map((x) => {
        const n = _num(x);
        if (!Number.isFinite(n)) throw new TypeError('x');
        return Math.round(n * 100) / 100;
      });
    } catch (e) { throw new ErroNegocio('Horas inválidas.'); }
    if (h.length !== 7 || h.some((x) => x < 0 || x > 24)) throw new ErroNegocio('Informe as horas (0 a 24) de cada dia da semana, de segunda a domingo.');
    const dias = [];
    h.forEach((x, i) => { if (x > 0) dias.push(i); });
    if (!dias.length) throw new ErroNegocio('Pelo menos um dia da semana precisa ter horas de trabalho.');
    conn.run("INSERT OR REPLACE INTO config (chave, valor) VALUES ('horas_semana', ?)", [h.join(',')]);
    conn.run("INSERT OR REPLACE INTO config (chave, valor) VALUES ('dias_semana', ?)", [dias.join(',')]);
    _recalcularTodos(conn);
    return obterCalendario(conn);
  }
  function definirExcecao(conn, data, util, descricao = '') {
    const d = _d(data);
    if (d === null) throw new ErroNegocio('Informe a data.');
    conn.run('INSERT OR REPLACE INTO calendario_excecoes (data, util, descricao) VALUES (?,?,?)', [iso(d), util ? 1 : 0, descricao || '']);
    _recalcularTodos(conn);
    return obterCalendario(conn);
  }
  function removerExcecao(conn, data) {
    conn.run('DELETE FROM calendario_excecoes WHERE data=?', [data]);
    _recalcularTodos(conn);
    return obterCalendario(conn);
  }

  // ---------------------------------------------------------------- consultas
  function _statusEfetivo(status, pct, dataFim, hoje) {
    if (pct >= 100) return 'concluido';
    if (dataFim < iso(hoje)) return 'atrasado';
    return status;
  }
  const _mapa = (m, k) => { let v = m.get(k); if (!v) { v = []; m.set(k, v); } return v; };
  function _alocPorTarefa(conn) {
    const aloc = new Map();
    for (const a of conn.all('SELECT a.tarefa_id, r.nome, a.percentual FROM alocacoes a JOIN recursos r ON r.id=a.recurso_id')) {
      _mapa(aloc, a.tarefa_id).push([a.nome, a.percentual]);
    }
    return aloc;
  }
  const _alvos = (aloc, t) => aloc.get(t.id) || (t.responsavel ? [[t.responsavel, 100]] : []);

  /** Carga por pessoa/recurso e tarefas em sobrecarga. */
  function _carga(conn) {
    const cal = calendario(conn);
    const cap = new Map(conn.all('SELECT nome, capacidade FROM recursos').map((r) => [r.nome, r.capacidade]));
    const aloc = _alocPorTarefa(conn);
    const tarefas = conn.all('SELECT id, data_inicio, data_fim, responsavel, marco, duracao FROM tarefas WHERE resumo=0 AND percentual<100 AND marco=0');
    const dias = new Map(), porTarefa = new Map(), abertas = new Map(), diasPessoa = new Map();
    for (const t of tarefas) {
      const alvos = _alvos(aloc, t);
      if (!alvos.length) continue;
      const ia = cal.indice(diaNum(t.data_inicio));
      const ib = cal.indiceAnterior(diaNum(t.data_fim));
      for (const [nome, p] of alvos) {
        abertas.set(nome, (abertas.get(nome) || 0) + 1);
        diasPessoa.set(nome, (diasPessoa.get(nome) || 0) + (ib - ia + 1) * p / 100);
        _mapa(porTarefa, nome).push([t.id, ia, ib]);
        if (!dias.has(nome)) dias.set(nome, new Map());
        const m = dias.get(nome);
        for (let i = ia; i <= ib; i++) m.set(i, (m.get(i) || 0) + p);
      }
    }
    const pessoas = [], tarefasSobre = new Set();
    for (const nome of [...abertas.keys()].sort(cmp)) {
      const c = cap.has(nome) ? cap.get(nome) : 100;
      const mapa = dias.get(nome) || new Map();
      const sobre = new Set([...mapa].filter(([, v]) => v > c).map(([i]) => i));
      for (const [tid, ia, ib] of porTarefa.get(nome)) {
        for (let i = ia; i <= ib; i++) if (sobre.has(i)) { tarefasSobre.add(tid); break; }
      }
      const janelas = [];
      let atual = null;
      for (const i of [...sobre].sort((a, b) => a - b)) {
        if (atual && atual.fim_i === i - 1 && atual.total === mapa.get(i)) atual.fim_i = i;
        else { atual = { ini_i: i, fim_i: i, total: mapa.get(i) }; janelas.push(atual); }
      }
      pessoas.push({
        nome, capacidade: c, tarefas_abertas: abertas.get(nome),
        dias_pessoa: pyRound1(diasPessoa.get(nome)),
        pico_pct: mapa.size ? Math.max(...mapa.values()) : 0,
        dias_sobrecarga: sobre.size,
        sobrecargas: janelas.slice(0, 20).map((j) => ({ inicio: iso(cal.data(j.ini_i)), fim: iso(cal.data(j.fim_i)), total_pct: j.total })),
      });
    }
    return { pessoas, tarefas_sobrecarregadas: tarefasSobre };
  }

  /** Onde cada recurso está a cada dia, e se há conflito. */
  function agendaRecursos(conn, inicio = null, dias = 42, hoje = null) {
    hoje = hoje === null ? hojePadrao(conn) : hoje;
    const cal = calendario(conn);
    let ini = _d(inicio);
    const hs = horasSemana(conn);
    if (ini === null) ini = hoje - diaSemana(hoje);
    dias = Math.max(7, Math.min(Math.trunc(dias), 120));
    const datas = Array.from({ length: dias }, (_, i) => ini + i);
    const cap = new Map(conn.all('SELECT nome, capacidade, tipo FROM recursos').map((r) => [r.nome, [r.capacidade, r.tipo]]));
    const proj = new Map(conn.all('SELECT id, nome FROM projetos').map((p) => [p.id, p.nome]));
    const aloc = _alocPorTarefa(conn);
    const porNome = new Map();
    for (const t of conn.all('SELECT id, nome, projeto_id, data_inicio, data_fim, responsavel FROM tarefas WHERE resumo=0 AND marco=0 AND percentual<100')) {
      const alvos = _alvos(aloc, t);
      const ti = diaNum(t.data_inicio), tf = diaNum(t.data_fim);
      for (const [nome, p] of alvos) {
        datas.forEach((d, k) => {
          if (ti <= d && d <= tf && cal.ehUtil(d)) {
            if (!porNome.has(nome)) porNome.set(nome, datas.map(() => []));
            porNome.get(nome)[k].push({ tarefa_id: t.id, tarefa: t.nome, projeto_id: t.projeto_id, projeto: proj.get(t.projeto_id) || '', pct: p });
          }
        });
      }
    }
    const recursos = [];
    const nomes = [...new Set([...porNome.keys(), ...cap.keys()])];
    const chave = (n) => [(cap.has(n) ? cap.get(n)[1] : 'z') !== 'equipamento' ? 1 : 0, n.toLowerCase()];
    nomes.sort((a, b) => cmpTupla(chave(a), chave(b)));
    for (const nome of nomes) {
      const [c, tipo] = cap.has(nome) ? cap.get(nome) : [100, 'pessoa'];
      const celulas = (porNome.has(nome) ? porNome.get(nome) : datas.map(() => [])).map((itens) => {
        const total = itens.reduce((a, i) => a + i.pct, 0);
        return { total, conflito: total > c, itens };
      });
      recursos.push({ nome, tipo, capacidade: c, celulas, dias_conflito: celulas.filter((x) => x.conflito).length });
    }
    return {
      inicio: iso(ini), hoje: iso(hoje),
      dias: datas.map((d) => ({ data: iso(d), util: cal.ehUtil(d), horas: _horasDoDia(d, cal, hs) })),
      projetos: [...proj].sort((a, b) => a[0] - b[0]).map(([id, nome]) => ({ id, nome })),
      recursos,
    };
  }

  const cargaTrabalho = (conn) => _carga(conn).pessoas;

  /** Tarefas em ordem de árvore (EDT), com predecessoras, alocações e status efetivo. */
  function listarTarefas(conn, hoje = null, projetoId = null, responsavel = null, status = null, prazo = null, q = null) {
    hoje = hoje === null ? hojePadrao(conn) : hoje;
    const where = [], args = [];
    if (verdade(projetoId)) { where.push('projeto_id=?'); args.push(projetoId); }
    const rows = conn.all('SELECT * FROM tarefas ' + (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY projeto_id, ordem, id', args);
    const deps = new Map();
    for (const d of conn.all('SELECT * FROM dependencias')) _mapa(deps, d.tarefa_id).push({ predecessora_id: d.predecessora_id, lag: d.lag, tipo: d.tipo });
    const aloc = new Map();
    for (const a of conn.all('SELECT a.tarefa_id, a.recurso_id, r.nome, a.percentual FROM alocacoes a JOIN recursos r ON r.id=a.recurso_id')) {
      _mapa(aloc, a.tarefa_id).push({ recurso_id: a.recurso_id, nome: a.nome, percentual: a.percentual });
    }
    const sobre = _carga(conn).tarefas_sobrecarregadas;
    const calH = calendario(conn), horasH = horasSemana(conn);
    const base = new Map(conn.all('SELECT * FROM baselines').map((b) => [b.tarefa_id, b]));
    const real = new Map(conn.all('SELECT tarefa_id, SUM(horas) h FROM apontamentos GROUP BY tarefa_id').map((a) => [a.tarefa_id, a.h]));
    const varDias = (atual, antes) => calH.indiceAnterior(diaNum(atual)) - calH.indiceAnterior(diaNum(antes));
    const r2 = (v) => Math.round(v * 100) / 100;

    const filhos = new Map();
    const ch = (p, pai) => p + '|' + (pai === null ? '' : pai);
    for (const r of rows) _mapa(filhos, ch(r.projeto_id, r.pai_id)).push(r);
    const saida = [];
    const visitar = (pj, pai, nivel, prefixo) => {
      (filhos.get(ch(pj, pai)) || []).forEach((r, n0) => {
        const wbs = prefixo + (n0 + 1);
        const d = Object.assign({}, r, {
          marco: !!r.marco, critica: !!r.critica, resumo: !!r.resumo, wbs, nivel,
          predecessoras: deps.get(r.id) || [], alocacoes: aloc.get(r.id) || [], sobrecarga: sobre.has(r.id),
          status_base: r.status,
        });
        const bl = base.get(r.id);
        d.base_inicio = bl ? bl.inicio : null; d.base_fim = bl ? bl.fim : null;
        d.var_inicio = bl ? varDias(r.data_inicio, bl.inicio) : null;
        d.var_fim = bl ? varDias(r.data_fim, bl.fim) : null;
        saida.push(d);
        const idx = saida.length - 1;
        visitar(pj, r.id, nivel + 1, wbs + '.');
        if (filhos.has(ch(pj, r.id))) {
          const sub = saida.slice(idx + 1).filter((x) => x.nivel === nivel + 1);
          d.status = _statusResumo(d.percentual, sub.map((x) => x.status));
          d.atraso_dias = 0;
          d.horas = Math.round(sub.reduce((a, x) => a + x.horas, 0) * 100) / 100;
          d.horas_realizadas = r2(sub.reduce((a, x) => a + x.horas_realizadas, 0));
        } else {
          d.horas_realizadas = r2(real.get(r.id) || 0);
          d.horas = r.marco ? 0 : horasEntre(calH, horasH, diaNum(r.data_inicio), diaNum(r.data_fim));
          d.status = _statusEfetivo(r.status, r.percentual, r.data_fim, hoje);
          d.atraso_dias = d.status === 'atrasado' ? hoje - diaNum(r.data_fim) : 0;
        }
      });
    };
    for (const pj of [...new Set(rows.map((r) => r.projeto_id))].sort((a, b) => a - b)) visitar(pj, null, 0, '');

    const passa = (t) => {
      if (verdade(responsavel) && t.responsavel !== responsavel && !t.alocacoes.some((a) => a.nome === responsavel)) return false;
      if (verdade(status) && t.status !== status) return false;
      if (verdade(q) && !t.nome.toLowerCase().includes(q.toLowerCase())) return false;
      if (verdade(prazo)) {
        if (t.percentual >= 100) return false;
        const fim = diaNum(t.data_fim);
        if (prazo === 'atrasadas' && !(fim < hoje)) return false;
        if ((prazo === '7' || prazo === '30') && !(hoje <= fim && fim <= hoje + parseInt(prazo, 10))) return false;
      }
      return true;
    };
    return saida.filter(passa);
  }

  function _statusResumo(pct, filhos) {
    if (pct >= 100) return 'concluido';
    if (filhos.includes('atrasado')) return 'atrasado';
    if (pct > 0 || filhos.includes('em_andamento') || filhos.includes('concluido')) return 'em_andamento';
    return 'planejado';
  }

  /** Alertas: atrasadas (fim < hoje e < 100%) e as que vencem em até `diasAlerta` dias. */
  function verificarAtrasos(conn, hoje = null, diasAlerta = 3) {
    hoje = hoje === null ? hojePadrao(conn) : hoje;
    const proj = new Map(conn.all('SELECT id, nome FROM projetos').map((p) => [p.id, p.nome]));
    const atrasadas = [], vencendo = [];
    for (const t of listarTarefas(conn, hoje)) {
      if (t.resumo || t.percentual >= 100) continue;
      const item = { id: t.id, nome: t.nome, projeto_id: t.projeto_id, projeto: proj.get(t.projeto_id) || '',
        responsavel: t.responsavel, data_fim: t.data_fim, percentual: t.percentual, marco: t.marco,
        prioridade: t.prioridade, critica: t.critica };
      const fim = diaNum(t.data_fim);
      if (fim < hoje) { item.atraso_dias = hoje - fim; atrasadas.push(item); }
      else if (fim <= hoje + diasAlerta) { item.dias_restantes = fim - hoje; vencendo.push(item); }
    }
    atrasadas.sort((a, b) => (b.atraso_dias - a.atraso_dias) || cmp(a.nome, b.nome));
    vencendo.sort((a, b) => (a.dias_restantes - b.dias_restantes) || cmp(a.nome, b.nome));
    return { hoje: iso(hoje), atrasadas, vencendo };
  }

  function _resumoProjetos(conn, tarefas) {
    const saida = [];
    for (const p of conn.all('SELECT * FROM projetos ORDER BY id')) {
      const folhas = tarefas.filter((t) => t.projeto_id === p.id && !t.resumo);
      const d = Object.assign({}, p);
      d.n_tarefas = folhas.length;
      d.n_atrasadas = folhas.filter((t) => t.status === 'atrasado').length;
      d.n_concluidas = folhas.filter((t) => t.status === 'concluido').length;
      const peso = folhas.reduce((a, t) => a + t.duracao, 0);
      d.progresso = peso ? pyRound(folhas.reduce((a, t) => a + t.duracao * t.percentual, 0) / peso)
        : (folhas.length ? pyRound(folhas.reduce((a, t) => a + t.percentual, 0) / folhas.length) : 0);
      d.inicio_real = folhas.length ? folhas.map((t) => t.data_inicio).reduce((a, b) => (b < a ? b : a)) : null;
      d.fim_calculado = folhas.length ? folhas.map((t) => t.data_fim).reduce((a, b) => (b > a ? b : a)) : null;
      d.desvio_dias = null;
      if (d.fim_calculado && p.data_fim_prevista) d.desvio_dias = diaNum(d.fim_calculado) - diaNum(p.data_fim_prevista);
      if (folhas.length) {
        if (folhas.every((t) => t.percentual >= 100)) d.status = 'concluido';
        else if (d.n_atrasadas || (d.desvio_dias || 0) > 0) d.status = 'atrasado';
        else if (folhas.some((t) => t.percentual > 0 || t.status === 'em_andamento')) d.status = 'em_andamento';
        else d.status = 'planejado';
      }
      d.status_manual = p.status;
      saida.push(d);
    }
    return saida;
  }

  function ganttData(conn, projetoId = null, hoje = null) {
    hoje = hoje === null ? hojePadrao(conn) : hoje;
    const todas = listarTarefas(conn, hoje);
    const projetos = _resumoProjetos(conn, todas);
    const tarefas = todas.filter((t) => !verdade(projetoId) || t.projeto_id === projetoId);
    const ligacoes = [];
    for (const t of tarefas) for (const p of t.predecessoras) ligacoes.push({ de: p.predecessora_id, para: t.id, lag: p.lag, tipo: p.tipo });
    return { hoje: iso(hoje), projetos, tarefas, ligacoes, recursos: listarRecursos(conn),
      calendario: obterCalendario(conn), alertas: verificarAtrasos(conn, hoje) };
  }

  function dashboard(conn, hoje = null) {
    hoje = hoje === null ? hojePadrao(conn) : hoje;
    const todas = listarTarefas(conn, hoje);
    const folhas = todas.filter((t) => !t.resumo);
    const projetos = _resumoProjetos(conn, todas);
    const al = verificarAtrasos(conn, hoje, 7);
    const nomes = new Map(projetos.map((p) => [p.id, p.nome]));
    const marcos = folhas.filter((t) => t.marco && t.percentual < 100 && diaNum(t.data_fim) <= hoje + 90)
      .map((t) => ({ id: t.id, nome: t.nome, projeto: nomes.get(t.projeto_id), data: t.data_fim, dias: diaNum(t.data_fim) - hoje, critica: t.critica }));
    marcos.sort((a, b) => cmp(a.data, b.data));
    const cont = (s) => folhas.filter((t) => t.status === s).length;
    const peso = folhas.reduce((a, t) => a + t.duracao, 0);
    return {
      hoje: iso(hoje),
      resumo: {
        projetos: projetos.length, tarefas: folhas.length,
        concluidas: cont('concluido'), em_andamento: cont('em_andamento'), planejadas: cont('planejado'), atrasadas: cont('atrasado'),
        criticas_abertas: folhas.filter((t) => t.critica).length,
        progresso_geral: peso ? pyRound(folhas.reduce((a, t) => a + t.duracao * t.percentual, 0) / peso) : 0,
      },
      projetos, atrasadas: al.atrasadas.slice(0, 30), vencendo: al.vencendo,
      proximos_marcos: marcos.slice(0, 15), carga: cargaTrabalho(conn),
    };
  }

  function historico(conn, tarefaId = null, projetoId = null, limite = 200) {
    const where = [], args = [];
    if (verdade(tarefaId)) { where.push('tarefa_id=?'); args.push(tarefaId); }
    if (verdade(projetoId)) { where.push('projeto_id=?'); args.push(projetoId); }
    const sql = 'SELECT * FROM historico' + (where.length ? ' WHERE ' + where.join(' AND ') : '');
    return conn.all(sql + ' ORDER BY id DESC LIMIT ?', [...args, Math.min(limite, 1000)]);
  }
  const historicoCompleto = (conn) => conn.all('SELECT * FROM historico ORDER BY id');

  // ---------------------------------------------------------------- nivelamento de recursos
  function _conflitosRecursos(conn, cal) {
    const cap = new Map(conn.all('SELECT nome, capacidade FROM recursos').map((r) => [r.nome, r.capacidade]));
    const aloc = _alocPorTarefa(conn);
    const mapa = new Map();
    for (const t of conn.all('SELECT id, projeto_id, data_inicio, data_fim, responsavel, percentual FROM tarefas WHERE resumo=0 AND marco=0 AND percentual<100')) {
      const alvos = _alvos(aloc, t);
      const ia = cal.indice(diaNum(t.data_inicio));
      const ib = cal.indiceAnterior(diaNum(t.data_fim));
      for (const [nome, p] of alvos) {
        for (let i = ia; i <= ib; i++) {
          const k = nome + '\u0000' + i;
          if (!mapa.has(k)) mapa.set(k, { recurso: nome, idx: i, itens: [] });
          mapa.get(k).itens.push({ tid: t.id, pid: t.projeto_id, pct: p, ia, ib, feito: t.percentual });
        }
      }
    }
    const out = [];
    for (const c of mapa.values()) {
      if (c.itens.reduce((a, x) => a + x.pct, 0) > (cap.has(c.recurso) ? cap.get(c.recurso) : 100)) out.push(c);
    }
    out.sort((a, b) => (a.idx - b.idx) || cmp(a.recurso, b.recurso));
    return out;
  }

  function nivelarRecursos(conn, usuario = 'sistema (nivelamento)', limite = 500) {
    const cal = calendario(conn);
    const ordem = new Map(conn.all('SELECT id FROM projetos ORDER BY data_inicio, id').map((p, k) => [p.id, k]));
    const nomes = new Map(conn.all('SELECT id, nome FROM projetos').map((p) => [p.id, p.nome]));
    const antes = _conflitosRecursos(conn, cal).length;
    const original = new Map(conn.all('SELECT id, data_inicio, data_fim FROM tarefas WHERE resumo=0').map((t) => [t.id, [t.data_inicio, t.data_fim]]));
    const movidas = new Set();
    const ignorar = new Set();
    const semSolucao = [];
    let terminou = false;
    for (let it = 0; it < limite; it++) {
      const pend = _conflitosRecursos(conn, cal).filter((c) => !ignorar.has(c.recurso + '\u0000' + c.idx));
      if (!pend.length) { terminou = true; break; }
      const c = pend[0];
      const itens = c.itens;
      const candidatas = itens.filter((x) => x.feito === 0);
      if (!candidatas.length || itens.length < 2) {
        ignorar.add(c.recurso + '\u0000' + c.idx);
        semSolucao.push({ recurso: c.recurso, data: iso(cal.data(c.idx)), motivo: 'todas as tarefas em conflito já foram iniciadas' });
        continue;
      }
      const chave = (x) => [ordem.has(x.pid) ? ordem.get(x.pid) : 0, x.ia, x.tid];
      let perdedora = candidatas[0];
      for (const x of candidatas) if (cmpTupla(chave(x), chave(perdedora)) > 0) perdedora = x;
      const outros = itens.filter((x) => x.tid !== perdedora.tid);
      const novoIdx = Math.min(...outros.map((x) => x.ib)) + 1;
      const nova = cal.data(novoIdx);
      const antiga = _tarefa(conn, perdedora.tid);
      if (iso(nova) <= antiga.data_inicio) {
        ignorar.add(c.recurso + '\u0000' + c.idx);
        semSolucao.push({ recurso: c.recurso, data: iso(cal.data(c.idx)), motivo: 'não foi possível adiar a tarefa' });
        continue;
      }
      atualizarTarefa(conn, perdedora.tid, { data_inicio: iso(nova) }, usuario);
      movidas.add(perdedora.tid);
    }
    if (!terminou) semSolucao.push({ recurso: '', data: '', motivo: 'limite de iterações atingido' });

    const mudou = [];
    for (const t of conn.all('SELECT id, nome, projeto_id, data_inicio, data_fim FROM tarefas WHERE resumo=0')) {
      const [ini0, fim0] = original.has(t.id) ? original.get(t.id) : [t.data_inicio, t.data_fim];
      if (ini0 !== t.data_inicio || fim0 !== t.data_fim) {
        mudou.push({ tarefa_id: t.id, tarefa: t.nome, projeto_id: t.projeto_id, projeto: nomes.get(t.projeto_id) || '',
          de_inicio: ini0, de_fim: fim0, para_inicio: t.data_inicio, para_fim: t.data_fim, direta: movidas.has(t.id) });
      }
    }
    mudou.sort((a, b) => (a.projeto_id - b.projeto_id) || cmp(a.para_inicio, b.para_inicio));
    const fins = conn.all('SELECT id, nome, data_fim_prevista FROM projetos ORDER BY id').map((p) => ({
      projeto_id: p.id, projeto: p.nome,
      fim_calculado: conn.get('SELECT MAX(data_fim) f FROM tarefas WHERE projeto_id=? AND resumo=0', [p.id]).f,
      fim_previsto: p.data_fim_prevista,
    }));
    return { conflitos_antes: antes, conflitos_depois: _conflitosRecursos(conn, cal).length, tarefas: mudou, sem_solucao: semSolucao, projetos: fins };
  }

  MOD.servico = {
    PRIORIDADES, STATUS_BASE, TIPOS_RECURSO, ErroNegocio,
    hojePadrao, diasSemana: diasSemanaCfg, calendario,
    criarProjeto, duplicarProjeto, atualizarProjeto, excluirProjeto, recalcular, calcularCaminhoCritico, compactarProjeto,
    criarTarefa, atualizarTarefa, atualizarProgresso, excluirTarefa, moverTarefa,
    definirPredecessoras, definirAlocacoes, criarRecurso, atualizarRecurso, excluirRecurso, listarRecursos,
    salvarBaseline, limparBaseline, registrarApontamento, excluirApontamento, listarApontamentos, obterCalendario, definirDiasSemana, definirHorasSemana, horasSemana, definirExcecao, removerExcecao,
    agendaRecursos, cargaTrabalho, listarTarefas, verificarAtrasos, ganttData, dashboard,
    historico, historicoCompleto, nivelarRecursos,
  };
  if (typeof module === 'object' && module.exports) module.exports = MOD.servico;
})(globalThis);
