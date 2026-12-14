// Testes unitários do motor (calendário, CPM, rotas, eventos, persistência e snapshot).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const initSqlJs = require('sql.js');
const Gestor = require('../src/motor/gestor.js');
const base = require('../src/motor/base.js');
const { Calendario } = require('../src/motor/calendario.js');
const cpm = require('../src/motor/cpm.js');

const SQL = await initSqlJs();
const D = base.diaNum;
async function novo(extra = {}) {
  const m = Gestor.criar();
  await m.iniciar({ SQL, vigia: false, hoje: '2026-10-05', ...extra });
  return m;
}
const ok = async (m, met, url, corpo, h) => { const r = await m.chamar(met, url, corpo, h); assert.ok(r.status < 300, `${met} ${url} -> ${r.status} ${JSON.stringify(r.json)}`); return r.json; };

test('datas: ida e volta, dia da semana e rejeição de datas inválidas', () => {
  assert.equal(base.numIso(D('2026-10-05')), '2026-10-05');
  assert.equal(base.diaSemana(D('2026-10-05')), 0);   // segunda
  assert.equal(base.diaSemana(D('2026-10-11')), 6);   // domingo
  assert.equal(D('2026-02-30'), null);
  assert.equal(D('2025-03-01') - D('2024-03-01'), 365);
  assert.equal(D('2024-03-01') - D('2023-03-01'), 366);                   // 2024 é bissexto
  assert.equal(D('2026-10-25') - D('2026-10-24'), 1);                     // virada do horário de verão não afeta (UTC)
});

test('round estilo Python (metade para o par)', () => {
  assert.deepEqual([0.5, 1.5, 2.5, 3.5, -0.5, 2.4, 2.6].map(base.pyRound), [0, 2, 2, 4, 0, 2, 3].map((x) => x));
  assert.equal(base.pyRound1(0.25), 0.2);
  assert.equal(base.pyRound1(0.75), 0.8);
  assert.equal(base.pyRound1(1.34), 1.3);
});

test('calendário: soma de dias úteis, fim de semana, exceções e limites', () => {
  const sem = Calendario.obter([0, 1, 2, 3, 4], []);
  const sex = D('2026-10-09');
  assert.equal(sem.data(sem.indice(sex) + 1), D('2026-10-12'));                     // sexta + 1 útil = segunda
  assert.equal(sem.utilAPartir(D('2026-10-10')), D('2026-10-12'));                   // sábado -> segunda
  assert.equal(sem.data(sem.indiceAnterior(D('2026-10-11'))), sex);                  // domingo -> sexta anterior
  assert.equal(sem.fimPorDuracao(D('2026-10-05'), 5), sex);
  assert.equal(sem.diasUteisEntre(D('2026-10-05'), D('2026-10-16')), 10);
  assert.throws(() => sem.diasUteisEntre(D('2026-10-06'), D('2026-10-05')), /anterior/);
  assert.throws(() => sem.indice(D('2010-01-01')), /fora do intervalo/);
  const exc = Calendario.obter([0, 1, 2, 3, 4], [['2026-10-12', false], ['2026-10-10', true]]);
  assert.equal(exc.utilAPartir(D('2026-10-10')), D('2026-10-10'));                   // sábado trabalhado
  assert.equal(exc.data(exc.indice(D('2026-10-12'))), D('2026-10-13'));              // folga empurra
  assert.throws(() => new Calendario([]), /ao menos um dia/);
});

test('cpm: caminho crítico, folga, resumo e ciclo', () => {
  const t = (id, S, dur, extra = {}) => ({ id, pai_id: null, projeto_id: 1, S, dur, marco: false, percentual: 0, ...extra });
  const res = cpm.agendar([t(1, 0, 2), t(2, 0, 5), t(3, 0, 1), t(4, 0, 0, { marco: true })], [[1, 2, 0], [2, 4, 0], [3, 4, 0]]);
  assert.deepEqual(cpm.caminhoCritico(res), [1, 2, 4]);
  assert.equal(res.get(3).folga, 6);
  assert.equal(res.get(2).S, 2);
  const r2 = cpm.agendar([t(1, 0, 2, { pai_id: 9 }), t(2, 4, 3, { pai_id: 9 }), t(9, 0, 1)], []);
  assert.equal(r2.get(9).resumo, true); assert.equal(r2.get(9).dur, 7);
  assert.throws(() => cpm.agendar([t(1, 0, 1), t(2, 0, 1)], [[1, 2, 0], [2, 1, 0]]), /ciclo/);
  assert.equal(cpm.criaCiclo([[1, 2], [2, 3]], 3, 1), true);
  assert.equal(cpm.criaCiclo([[1, 2], [2, 3]], 1, 3), false);
  const comp = cpm.agendar([t(1, 0, 2), t(2, 9, 1)], [[1, 2, 0]], true);
  assert.equal(comp.get(2).S, 2);                                                    // compactar puxa para o mais cedo
});

test('API: cascata de datas, X-Usuario (URL-encoded) no histórico e erros no formato do FastAPI', async () => {
  const m = await novo();
  const h = { 'X-Usuario': 'Jos%C3%A9%20Ara%C3%BAjo' };
  const { id: p } = await ok(m, 'POST', '/api/projetos', { nome: 'P', data_inicio: '2026-10-05' }, h);
  const a = (await ok(m, 'POST', '/api/tarefas', { projeto_id: p, nome: 'A', duracao: 3 }, h)).id;
  const b = (await ok(m, 'POST', '/api/tarefas', { projeto_id: p, nome: 'B', duracao: 2, predecessoras: [{ predecessora_id: a }] }, h)).id;
  let r = await ok(m, 'PATCH', `/api/tarefas/${a}`, { duracao: 5 }, h);
  assert.deepEqual(r.afetadas, [b]);
  const tb = (await ok(m, 'GET', '/api/tarefas')).find((t) => t.id === b);
  assert.deepEqual([tb.data_inicio, tb.data_fim], ['2026-10-12', '2026-10-13']);
  const hist = await ok(m, 'GET', `/api/tarefas/${a}/historico`);
  assert.ok(hist.every((x) => x.usuario === 'José Araújo'));
  const ciclo = await m.chamar('PATCH', `/api/tarefas/${a}`, { predecessoras: [{ predecessora_id: b }] });
  assert.equal(ciclo.status, 409); assert.match(ciclo.json.detail, /circular/);
  const v = await m.chamar('POST', '/api/projetos', { nome: 7 });
  assert.equal(v.status, 422); assert.ok(Array.isArray(v.json.detail) && v.json.detail[0].msg);
  assert.equal((await m.chamar('POST', '/api/projetos', '{x')).status, 422);
  assert.equal((await m.chamar('GET', '/api/tarefas/abc/historico')).status, 422);
  assert.equal((await m.chamar('GET', '/api/nada')).status, 404);
  assert.equal((await m.chamar('DELETE', '/api/dashboard')).status, 405);
  // corpo como string JSON também é aceito (é o que o fetch entrega)
  assert.equal((await m.chamar('POST', '/api/recursos', JSON.stringify({ nome: 'Ana' }))).status, 201);
  assert.equal((await m.chamar('get', '/api/recursos?x=1')).status, 200);
});

test('rotas não portadas: exportar/importar => 501; sync delega ao GestorSync ou 404', async () => {
  const m = await novo();
  for (const [met, url] of [['GET', '/api/exportar/xlsx'], ['GET', '/api/exportar/pdf?projeto_id=1'], ['GET', '/api/exportar/xml'], ['POST', '/api/importar']]) {
    const r = await m.chamar(met, url, undefined, {});
    assert.equal(r.status, 501, url);
    assert.deepEqual(r.json, { detail: 'Disponível apenas no programa do computador.' });
  }
  assert.equal((await m.chamar('GET', '/api/sync/estado')).status, 404);
  let visto = null;
  globalThis.GestorSync = { tratar: async (...a) => { visto = a; return { status: 202, json: { oi: 1 } }; } };
  try {
    const r = await m.chamar('POST', '/api/sync/enviar?x=1&y=a%20b', '{"a":1}', { 'X-Foo': 'bar' });
    assert.deepEqual(r, { status: 202, json: { oi: 1 } });
    assert.deepEqual(visto.slice(0, 4), ['POST', '/api/sync/enviar', { x: '1', y: 'a b' }, { a: 1 }]);
    assert.equal(visto[4]['x-foo'], 'bar');
  } finally { delete globalThis.GestorSync; }
});

test('eventos: entregues após o commit; prévia do nivelamento e erros não emitem', async () => {
  const m = await novo();
  const vistos = [];
  const cancelar = m.aoEvento((e) => vistos.push(e));
  await ok(m, 'POST', '/api/projetos', { nome: 'P' }, { 'X-Usuario': 'Zé' });
  assert.equal(vistos.length, 1);
  assert.equal(vistos[0].tipo, 'projeto_criado');
  assert.equal(vistos[0].usuario, 'Zé');
  assert.match(vistos[0].quando, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
  assert.ok(vistos[0].id > 0 && !vistos[0].silencioso);
  await m.chamar('POST', '/api/tarefas', { projeto_id: 1, nome: '' });                // erro => nada
  assert.equal(vistos.length, 1);
  await ok(m, 'POST', '/api/demo');
  const antes = vistos.length;
  await ok(m, 'POST', '/api/recursos/nivelar');                                       // simulação
  assert.equal(vistos.length, antes);
  await ok(m, 'POST', '/api/recursos/nivelar?aplicar=true');
  assert.ok(vistos.slice(antes).some((e) => e.tipo === 'tarefa_movida'));
  m.emitir('recalculo', {}, { silencioso: true });
  assert.equal(vistos.at(-1).silencioso, true);
  cancelar();
  const n = vistos.length;
  await ok(m, 'POST', '/api/recursos', { nome: 'X' });
  assert.equal(vistos.length, n);
});

test('persistência: debounce, salvarAgora, recarga dos bytes e chaves estrangeiras após exportar', async () => {
  let guardado = null, salvos = 0;
  const arm = { carregar: async () => guardado, salvar: async (b) => { guardado = b; salvos++; } };
  const m = await novo({ armazenamento: arm });
  await ok(m, 'POST', '/api/projetos', { nome: 'Persistente', data_inicio: '2026-10-05' });
  await ok(m, 'POST', '/api/tarefas', { projeto_id: 1, nome: 'T' });
  await ok(m, 'GET', '/api/gantt-data');                                              // leitura não salva
  assert.equal(salvos, 0);
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(salvos, 1);                                                            // duas escritas -> um só salvamento
  await ok(m, 'POST', '/api/recursos', { nome: 'R' });
  await m.salvarAgora();
  assert.equal(salvos, 2);
  const m2 = await novo({ armazenamento: arm });
  const g = await ok(m2, 'GET', '/api/gantt-data');
  assert.equal(g.projetos[0].nome, 'Persistente'); assert.equal(g.recursos[0].nome, 'R');
  await ok(m2, 'DELETE', '/api/projetos/1');                                          // cascata exige foreign_keys=ON após export
  assert.deepEqual(await ok(m2, 'GET', '/api/tarefas'), []);
  await m.salvarAgora(); await m2.fechar(); await m.fechar();
});

test('snapshot: formato, ida e volta (gantt-data idêntico), ids preservados e rollback em erro', async () => {
  const a = await novo();
  await ok(a, 'POST', '/api/demo', undefined, { 'X-Usuario': 'Ana' });
  await ok(a, 'PUT', '/api/calendario/semana', { dias: [0, 1, 2, 3, 4, 5] });
  await ok(a, 'POST', '/api/calendario/excecoes', { data: '2026-10-12', util: false, descricao: 'f' });
  const snap = a.exportarSnapshot();
  assert.equal(snap.formato, 1);
  assert.deepEqual(Object.keys(snap.tabelas).sort(), ['alocacoes', 'apontamentos', 'baselines', 'calendario_excecoes', 'config', 'dependencias', 'historico', 'projetos', 'recursos', 'tarefas']);
  assert.deepEqual(snap.tabelas.config, [{ chave: 'dias_semana', valor: '0,1,2,3,4,5' }]);
  assert.ok(snap.tabelas.tarefas[0].criado_em && 'folga' in snap.tabelas.tarefas[0] && 'pai_id' in snap.tabelas.tarefas[0]);
  assert.equal(snap.tabelas.tarefas.length, 42);

  const b = await novo();
  await ok(b, 'POST', '/api/projetos', { nome: 'Lixo que será substituído' });
  const eventos = [];
  b.aoEvento((e) => eventos.push(e));
  await b.importarSnapshot(JSON.parse(JSON.stringify(snap)));
  assert.equal(eventos.length, 1); assert.equal(eventos[0].tipo, 'recalculo'); assert.equal(eventos[0].silencioso, true);
  assert.deepEqual((await b.chamar('GET', '/api/gantt-data')).json, (await a.chamar('GET', '/api/gantt-data')).json);
  assert.deepEqual((await b.chamar('GET', '/api/historico?limite=1000')).json, (await a.chamar('GET', '/api/historico?limite=1000')).json);
  assert.deepEqual(b.exportarSnapshot(), snap);
  const novoId = (await ok(b, 'POST', '/api/projetos', { nome: 'Depois' })).id;
  assert.equal(novoId, 4);                                                            // autoincremento segue o maior id importado

  // inválido: formato errado, referência quebrada => lança e não altera nada
  const antes = JSON.stringify(b.exportarSnapshot());
  await assert.rejects(() => b.importarSnapshot({ formato: 2, tabelas: {} }), /formato/);
  const ruim = JSON.parse(JSON.stringify(snap));
  ruim.tabelas.tarefas[3].projeto_id = 999;
  await assert.rejects(() => b.importarSnapshot(ruim));
  assert.equal(JSON.stringify(b.exportarSnapshot()), antes);
  assert.equal((await b.chamar('GET', '/api/dashboard')).status, 200);               // motor segue utilizável
});

test('definirHoje: afeta atrasos; vigia emite "alertas" silencioso quando muda o conjunto', async () => {
  const m = await novo();
  await ok(m, 'POST', '/api/demo');
  assert.equal((await ok(m, 'GET', '/api/alertas')).atrasadas.length, 0);
  const vistos = [];
  m.aoEvento((e) => vistos.push(e));
  m.verificarAlertas();                                                               // primeira leitura só memoriza
  m.definirHoje('2026-10-20');
  assert.ok((await ok(m, 'GET', '/api/alertas')).atrasadas.length > 0);
  m.verificarAlertas();
  assert.equal(vistos.length, 1);
  assert.equal(vistos[0].tipo, 'alertas'); assert.equal(vistos[0].silencioso, true); assert.equal(vistos[0].usuario, 'sistema');
  m.verificarAlertas();
  assert.equal(vistos.length, 1);
  assert.throws(() => m.definirHoje('2026-02-31'));
});

test('chamar antes de iniciar devolve 503', async () => {
  const r = await Gestor.criar().chamar('GET', '/api/projetos');
  assert.equal(r.status, 503); assert.match(r.json.detail, /não iniciado/i);
});
