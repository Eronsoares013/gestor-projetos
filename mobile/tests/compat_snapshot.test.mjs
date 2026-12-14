// O snapshot gerado pelo programa do computador (Python) tem de ser aceito pelo motor JS e produzir os mesmos dados.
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
const ler = (f) => JSON.parse(readFileSync(path.join(aqui, 'fixtures', f), 'utf8'));
const V = new Set(['criado_em', 'atualizado_em', 'quando']);
const limpar = (v) => Array.isArray(v) ? v.map(limpar) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().filter((k) => !V.has(k)).map((k) => [k, limpar(v[k])])) : v;

test('snapshot do Python -> motor JS: mesmos dados e mesmo snapshot de volta', async () => {
  const m = Gestor.criar();
  await m.iniciar({ SQL: await initSqlJs(), vigia: false, hoje: '2026-10-05' });
  await m.importarSnapshot(ler('snapshot_python.json'));
  assert.deepEqual(limpar((await m.chamar('GET', '/api/gantt-data', undefined, {})).json), limpar(ler('gantt_python.json')));
  assert.deepEqual((await m.exportarSnapshot()).tabelas, ler('snapshot_python.json').tabelas);
  const nova = await m.chamar('POST', '/api/tarefas', { projeto_id: 1, nome: 'Nova', data_inicio: '2026-10-05' }, {});
  assert.equal(nova.json.id, 43);                                         // próximo id = maior + 1, como no Python
});
