// Sincronização do celular com um Drive simulado (dois aparelhos).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { criar } = createRequire(import.meta.url)('../src/sync.js');

function driveFalso() {
  const d = { arquivos: new Map(), n: 0, pendentes: 1, renovacoes: 0, pasta: null, chamadas: [] };
  d.fetch = async (url, { method = 'GET', headers = {}, body } = {}) => {
    const u = new URL(url); d.chamadas.push(`${method} ${u.pathname}`);
    const resp = (status, obj) => ({ ok: status < 300, status, text: async () => (typeof obj === 'string' ? obj : JSON.stringify(obj)) });
    if (u.pathname === '/device/code') return resp(200, { device_code: 'dc', user_code: 'ABCD-EFGH', verification_url: 'https://google.com/device', expires_in: 600, interval: 5 });
    if (u.pathname === '/token') {
      const f = new URLSearchParams(body);
      if (f.get('grant_type') === 'refresh_token') { d.renovacoes++; return resp(200, { access_token: 'at' + d.renovacoes, expires_in: 3600 }); }
      if (d.pendentes) { d.pendentes--; return resp(428, { error: 'authorization_pending', error_description: 'Precondition required' }); }
      return resp(200, { access_token: 'at0', refresh_token: 'rt', expires_in: 3600 });
    }
    assert.match(headers.Authorization, /^Bearer at/);
    if (u.pathname === '/drive/v3/files' && method === 'GET') {
      const q = u.searchParams.get('q');
      if (q.includes("mimeType='application/vnd.google-apps.folder'")) return resp(200, { files: d.pasta ? [{ id: d.pasta }] : [] });
      return resp(200, { files: [...d.arquivos.keys()].map((id) => ({ id })) });
    }
    if (u.pathname === '/drive/v3/files' && method === 'POST') { d.pasta = 'pasta1'; return resp(200, { id: 'pasta1' }); }
    if (u.pathname === '/upload/drive/v3/files' && method === 'POST') {
      const corpo = body.split('Content-Type: application/json\r\n\r\n')[1].split('\r\n--')[0];
      const id = 'f' + (++d.n); d.arquivos.set(id, corpo); return resp(200, { id });
    }
    const m = u.pathname.match(/\/files\/(\w+)$/);
    if (m && method === 'PATCH') { d.arquivos.set(m[1], body); return resp(200, { id: m[1] }); }
    if (m && method === 'GET') return resp(200, d.arquivos.get(m[1]));
    throw new Error('rota inesperada ' + method + ' ' + url);
  };
  return d;
}

function aparelho(nome, drive, relogio) {
  const banco = { tabelas: { projetos: [], tarefas: [], recursos: [], dependencias: [], alocacoes: [], historico: [], calendario_excecoes: [], config: [] } };
  const mem = new Map(), ouvintes = [];
  let atualizou = 0;
  const Gestor = {
    exportarSnapshot: async () => ({ formato: 1, tabelas: JSON.parse(JSON.stringify(banco.tabelas)) }),
    importarSnapshot: async (s) => { if (s.formato !== 1) throw new Error('formato'); banco.tabelas = JSON.parse(JSON.stringify(s.tabelas)); },
    aoEvento: (fn) => ouvintes.push(fn),
  };
  const S = criar({ Gestor, fetch: drive.fetch, agora: () => relogio.t, aoAtualizar: () => atualizou++,
    guardar: { ler: (k) => (mem.has(k) ? mem.get(k) : null), gravar: (k, v) => (v === null ? mem.delete(k) : mem.set(k, v)) } });
  return { nome, Gestor, S, banco, ouvintes, mem, get atualizou() { return atualizou; },
    novoProjeto(n) { banco.tabelas.projetos.push({ id: banco.tabelas.projetos.length + 1, nome: n }); },
    nomes: () => banco.tabelas.projetos.map((p) => p.nome) };
}
async function conectar(ap, drive) {
  await ap.S.tratar('POST', '/api/sync/configurar', '', { modo: 'nenhum', client_id: 'cid', client_secret: 'seg' });
  const l = (await ap.S.tratar('POST', '/api/sync/login')).json; assert.equal(l.codigo, 'ABCD-EFGH');
  assert.equal((await ap.S.tratar('GET', '/api/sync/login')).json.estado, 'pendente');
  assert.equal((await ap.S.tratar('GET', '/api/sync/login')).json.estado, 'ok');
  drive.pendentes = 1;
}

test('login sem credenciais é recusado e o login conecta', async () => {
  const d = driveFalso(), r = { t: 1e6 }, a = aparelho('a', d, r);
  const e = await a.S.tratar('POST', '/api/sync/login');
  assert.equal(e.status, 400); assert.match(e.json.detail, /ID do cliente/);
  await conectar(a, d);
  const st = (await a.S.tratar('GET', '/api/sync/status')).json;
  assert.equal(st.conectado, true); assert.equal(st.modo, 'drive'); assert.equal(st.plataforma, 'mobile');
});

test('envia, baixa, renova token, detecta conflito e resolve', async () => {
  const d = driveFalso(), r = { t: 1e6 }, a = aparelho('a', d, r), b = aparelho('b', d, r);
  await conectar(a, d); await conectar(b, d);
  a.novoProjeto('Obra');
  let st = await a.S.sincronizar(); assert.equal(st.erro, null); assert.equal(st.revisao, 1); assert.equal(st.pendente_envio, false);
  assert.equal(JSON.parse(d.arquivos.get('f1')).revisao, 1);
  st = await b.S.sincronizar(); assert.equal(st.revisao, 1); assert.deepEqual(b.nomes(), ['Obra']); assert.equal(b.atualizou, 1);

  r.t += 7200;                                                    // token vencido → renova
  b.novoProjeto('Do celular'); assert.equal((await b.S.estado()).pendente_envio, true);
  st = await b.S.sincronizar(); assert.equal(st.revisao, 2); assert.ok(d.renovacoes >= 1);
  st = await a.S.sincronizar(); assert.equal(st.revisao, 2); assert.deepEqual(a.nomes(), ['Obra', 'Do celular']);

  a.novoProjeto('Só no A'); b.novoProjeto('Só no B');
  assert.equal((await b.S.sincronizar()).revisao, 3);
  st = await a.S.sincronizar();
  assert.equal(st.conflito.revisao, 3); assert.equal(st.pendente_envio, true); assert.ok(a.nomes().includes('Só no A'));
  st = (await a.S.tratar('POST', '/api/sync/resolver', '', { usar: 'drive' })).json;
  assert.equal(st.conflito, null); assert.deepEqual(a.nomes(), ['Obra', 'Do celular', 'Só no B']);

  a.novoProjeto('Local vence'); b.novoProjeto('Remoto perde'); await b.S.sincronizar();
  assert.ok((await a.S.sincronizar()).conflito);
  st = (await a.S.tratar('POST', '/api/sync/resolver', '', { usar: 'local' })).json;
  assert.equal(st.conflito, null); assert.equal(st.revisao, 5);
  await b.S.sincronizar(); assert.ok(b.nomes().includes('Local vence'));
});

test('alterações locais agendam o envio; eventos silenciosos e sync_* não', async () => {
  const d = driveFalso(), r = { t: 1e6 }, a = aparelho('a', d, r);
  await conectar(a, d);
  a.novoProjeto('X'); await a.S.sincronizar();                     // sincronizado: revisão 1
  a.S.iniciar(); await new Promise((x) => setTimeout(x, 20));       // ao abrir já sincroniza uma vez
  const ouv = a.ouvintes[0], antes = d.chamadas.length;
  ouv({ tipo: 'sync_atualizado' }); ouv({ tipo: 'recalculo', silencioso: true }); ouv({ tipo: 'alertas' });
  await new Promise((x) => setTimeout(x, 30));
  assert.equal(d.chamadas.length, antes, 'não deveria ter agendado envio');
  a.novoProjeto('Y'); a.S.agendarEnvio(5);
  await new Promise((x) => setTimeout(x, 60));
  assert.equal((await a.S.estado()).revisao, 2);
});

test('erros viram mensagem no estado, sem lançar', async () => {
  const d = driveFalso(), r = { t: 1e6 }, a = aparelho('a', d, r);
  await conectar(a, d);
  a.S.constructor; const ruim = criar({ Gestor: a.Gestor, fetch: async () => { throw new Error('offline'); }, agora: () => r.t,
    guardar: { ler: (k) => a.mem.get(k) ?? null, gravar: (k, v) => (v === null ? a.mem.delete(k) : a.mem.set(k, v)) } });
  const st = await ruim.sincronizar();
  assert.match(st.erro, /Sem conexão/);
  assert.equal((await ruim.tratar('POST', '/api/sync/resolver', '', { usar: 'xis' })).status, 400);
  assert.equal((await ruim.tratar('GET', '/api/sync/nada')).status, 404);
});

test('no app (Capacitor nativo) o login e a renovação usam o plugin HTTP, com o formulário como objeto', async () => {
  const d = driveFalso(), r = { t: 1e6 }, chamadas = [];
  globalThis.Capacitor = { isNativePlatform: () => true, Plugins: { CapacitorHttp: { request: async (o) => {
    chamadas.push(o);
    const res = await d.fetch(o.url, { method: o.method, headers: o.headers, body: new URLSearchParams(o.data).toString() });
    return { status: res.status, data: JSON.parse(await res.text()) };
  } } } };
  try {
    const a = aparelho('a', d, r);
    await conectar(a, d);
    assert.equal(chamadas.length, 3);                                            // device/code + 2 consultas
    assert.equal(typeof chamadas[0].data, 'object'); assert.equal(chamadas[0].data.scope, 'https://www.googleapis.com/auth/drive.file');
    a.novoProjeto('Obra'); r.t += 99999;                                         // token vencido: renova pelo plugin
    const st = await a.S.sincronizar(); assert.equal(st.erro, null); assert.equal(st.revisao, 1);
    assert.equal(chamadas[chamadas.length - 1].data.grant_type, 'refresh_token');
  } finally { delete globalThis.Capacitor; }
});
