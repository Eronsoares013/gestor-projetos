/* Exemplo (porte de demo.py): três obras de montagem de transformador que disputam equipe e caminhão. */
(function (g) {
  'use strict';
  const MOD = (g.GestorMod = g.GestorMod || {});
  const rq = (n) => (typeof require === 'function' ? require('./' + n + '.js') : MOD[n]);
  const B = rq('base'), s = rq('servico');
  const { ErroNegocio, numIso, diaSemana } = B;

  const EQUIPE = 'Equipe de Montagem', CAMINHAO = 'Caminhão Munck', ENG = 'Engenheiro responsável';

  // [nome da tarefa, duração em dias de trabalho, responsável, [[recurso, % de dedicação]]]
  const FASES = [
    ['1. Preparação da obra', [
      ['Mobilização e liberação de acesso', 1, ENG, [[ENG, 100]]],
      ['Conferência da base civil e da malha de aterramento', 1, ENG, [[ENG, 100], [EQUIPE, 50]]],
      ['Marco: obra liberada para montagem', 0, '', []],
    ]],
    ['2. Transporte e posicionamento', [
      ['Deslocar o caminhão munck até a obra', 1, 'Operador do caminhão', [[CAMINHAO, 100]]],
      ['Descarga e posicionamento do transformador', 1, EQUIPE, [[CAMINHAO, 100], [EQUIPE, 100]]],
    ]],
    ['3. Montagem', [
      ['Montagem de buchas, TCs e acessórios', 3, EQUIPE, [[EQUIPE, 100]]],
      ['Içamento e instalação de radiadores e conservador', 2, EQUIPE, [[CAMINHAO, 100], [EQUIPE, 100]]],
      ['Tratamento e enchimento com óleo isolante', 2, EQUIPE, [[EQUIPE, 100]]],
    ]],
    ['4. Comissionamento', [
      ['Ensaios elétricos pós-montagem', 2, ENG, [[ENG, 100]]],
      ['Marco: transformador pronto para energização', 0, '', []],
    ]],
  ];

  // [nome, cliente, dias de deslocamento do início a partir da segunda desta semana, progresso já feito {n: %}]
  const OBRAS = [
    ['Demo · UFV Alfa — montagem do trafo TR-01', 'Cliente Demo', 0, { 0: 100, 1: 50 }],
    ['Demo · UFV Beta — montagem do trafo TR-02', 'Cliente Demo', 7, {}],
    ['N°89-2026_Montagem Completa_EQUATORIAL MARANHÃO_Codó - MA', 'EQUATORIAL MARANHÃO', 21, {}],
  ];

  /** Segunda-feira desta semana (nº de dia); fim de semana => segunda seguinte. */
  function segundaDestaSemana(conn) {
    const hoje = s.hojePadrao(conn);
    const seg = hoje - diaSemana(hoje);
    return diaSemana(hoje) >= 5 ? seg + 7 : seg;
  }

  function carregarDemo(conn, usuario = 'demo') {
    if (conn.get('SELECT 1 x FROM projetos WHERE nome IN (?,?,?)', OBRAS.map((o) => o[0]))) {
      throw new ErroNegocio('O exemplo já está carregado (projetos “Demo · …” e “N°89-2026…”). Exclua-os para carregar de novo.', 409);
    }
    const rec = {};
    for (const [nome, tipo] of [[EQUIPE, 'equipe'], [CAMINHAO, 'equipamento'], [ENG, 'pessoa']]) {
      const r = conn.get('SELECT id FROM recursos WHERE nome=?', [nome]);
      rec[nome] = r ? r.id : s.criarRecurso(conn, { nome, tipo, capacidade: 100 }).id;
    }
    const base = segundaDestaSemana(conn);
    let primeiro = null;
    for (const [nomeObra, cliente, deslocamento, feito] of OBRAS) {
      const inicio = numIso(base + deslocamento);
      const pid = s.criarProjeto(conn, { nome: nomeObra, cliente, responsavel: ENG, data_inicio: inicio }, usuario).id;
      if (primeiro === null) primeiro = pid;
      let anterior = null, n = 0;
      for (const [fase, tarefas] of FASES) {
        const fid = s.criarTarefa(conn, { projeto_id: pid, nome: fase, data_inicio: inicio }, usuario).id;
        for (const [nome, dur, resp, alocs] of tarefas) {
          const dados = {
            projeto_id: pid, pai_id: fid, nome, responsavel: resp, marco: dur === 0, duracao: dur || null,
            data_inicio: inicio, percentual: feito[n] || 0,
            alocacoes: alocs.map(([r, p]) => ({ recurso_id: rec[r], percentual: p })),
          };
          if (anterior) dados.predecessoras = [{ predecessora_id: anterior }];
          if (dur === 0) delete dados.duracao;
          anterior = s.criarTarefa(conn, dados, usuario).id;
          n += 1;
        }
      }
      // fim previsto = fim calculado (o usuário ajusta depois)
      const fim = conn.get('SELECT MAX(data_fim) f FROM tarefas WHERE projeto_id=? AND resumo=0', [pid]).f;
      s.atualizarProjeto(conn, pid, { data_fim_prevista: fim }, usuario);
    }
    return primeiro;
  }

  MOD.demo = { carregarDemo, OBRAS, FASES };
  if (typeof module === 'object' && module.exports) module.exports = MOD.demo;
})(globalThis);
