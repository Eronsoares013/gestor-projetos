// Testes de paridade: os mesmos passos de cenarios.json rodam no motor JS (sql.js) e são comparados ao dourado.json
// gerado pelo backend Python real (gerar_dourado.py).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const aqui = path.dirname(fileURLToPath(import.meta.url));
const initSqlJs = require('sql.js');
const Gestor = require('../src/motor/gestor.js');

const passos = JSON.parse(readFileSync(path.join(aqui, 'cenarios.json'), 'utf8'));
const dourado = JSON.parse(readFileSync(path.join(aqui, 'dourado.json'), 'utf8'));

const VOLATEIS = new Set(['criado_em', 'atualizado_em', 'quando']);
function limpar(v) {
  if (Array.isArray(v)) return v.map(limpar);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) if (!VOLATEIS.has(k)) o[k] = limpar(v[k]);
    return o;
  }
  return v;
}

test('dourado cobre todos os passos', () => assert.equal(dourado.length, passos.length));

test('paridade com o backend Python (todos os passos)', async () => {
  const SQL = await initSqlJs();
  let motor = null;
  const falhas = [];
  for (let i = 0; i < passos.length; i++) {
    const p = passos[i], d = dourado[i];
    if (p.reset) {
      if (motor) await motor.fechar();
      motor = Gestor.criar();
      await motor.iniciar({ SQL, vigia: false, hoje: p.hoje });
      continue;
    }
    if (p.hoje && !p.m) { motor.definirHoje(p.hoje); continue; }
    const corpo = p.bruto !== undefined ? p.bruto : p.corpo;
    const r = await motor.chamar(p.m, p.p, corpo, p.h || {});
    const rotulo = `#${i} ${p.m} ${p.p}`;
    if (r.status !== d.status) { falhas.push(`${rotulo}: status ${r.status} != ${d.status} (${JSON.stringify(r.json).slice(0, 200)})`); continue; }
    if (d.status === 422) continue;                                  // validação: compara só o status
    try { assert.deepEqual(limpar(r.json), limpar(d.json)); }
    catch (e) { falhas.push(`${rotulo}: ${String(e.message).split('\n').slice(0, 14).join('\n')}`); }
  }
  assert.equal(falhas.length, 0, `${falhas.length} passo(s) divergem:\n` + falhas.slice(0, 8).join('\n----\n'));
});
