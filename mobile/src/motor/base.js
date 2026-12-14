/* Base do motor: erros, datas ISO (aritmética em UTC) e utilitários que imitam o Python.
   Formato duplo: <script> no navegador (globalThis.GestorMod.base) ou require() no Node. */
(function (g) {
  'use strict';
  const MOD = (g.GestorMod = g.GestorMod || {});

  class ErroNegocio extends Error {
    constructor(msg, status = 400) { super(msg); this.name = 'ErroNegocio'; this.status = status; }
  }
  /** Equivalente ao ValueError do Python (ex.: data fora do calendário). */
  class ValueError extends Error {
    constructor(msg) { super(msg); this.name = 'ValueError'; }
  }
  class CicloDependencias extends ValueError {
    constructor(ids) {
      super('As dependências formam um ciclo (tarefas: ' + ids.join(', ') + ').');
      this.name = 'CicloDependencias';
      this.ids = ids.slice();
    }
  }

  // ---------------------------------------------------------------- datas
  const MS_DIA = 86400000;
  const pad = (n, w) => String(n).padStart(w, '0');

  /** 'AAAA-MM-DD' -> nº de dias desde 1970-01-01 (UTC) ou null se inválida. */
  function diaNum(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    if (!m) return null;
    const a = +m[1], me = +m[2], d = +m[3];
    if (a < 1) return null;
    const dt = new Date(0);
    dt.setUTCFullYear(a, me - 1, d);
    if (dt.getUTCFullYear() !== a || dt.getUTCMonth() !== me - 1 || dt.getUTCDate() !== d) return null;
    return Math.round(dt.getTime() / MS_DIA);
  }
  function numIso(n) {
    const dt = new Date(n * MS_DIA);
    return pad(dt.getUTCFullYear(), 4) + '-' + pad(dt.getUTCMonth() + 1, 2) + '-' + pad(dt.getUTCDate(), 2);
  }
  /** 0 = segunda … 6 = domingo (como date.weekday()). */
  const diaSemana = (n) => (((n + 3) % 7) + 7) % 7;
  /** Data local do aparelho como 'AAAA-MM-DD'. */
  function hojeLocalIso() {
    const d = new Date();
    return pad(d.getFullYear(), 4) + '-' + pad(d.getMonth() + 1, 2) + '-' + pad(d.getDate(), 2);
  }
  /** now().isoformat(timespec='seconds') (hora local). */
  function agoraIso() {
    const d = new Date();
    return pad(d.getFullYear(), 4) + '-' + pad(d.getMonth() + 1, 2) + '-' + pad(d.getDate(), 2) + 'T' +
      pad(d.getHours(), 2) + ':' + pad(d.getMinutes(), 2) + ':' + pad(d.getSeconds(), 2);
  }
  const brData = (n) => { const s = numIso(n); return s.slice(8, 10) + '/' + s.slice(5, 7) + '/' + s.slice(0, 4); };

  // ---------------------------------------------------------------- Python-isms
  /** round() do Python 3: arredonda metade para o par. */
  function pyRound(x) {
    const f = Math.floor(x), d = x - f;
    if (d < 0.5) return f;
    if (d > 0.5) return f + 1;
    return f % 2 === 0 ? f : f + 1;
  }
  /** round(x, 1) do Python. */
  function pyRound1(x) {
    const q = x * 4;
    if (Number.isInteger(q) && Math.abs(q % 2) === 1) {         // empate exato (x = k/4, k ímpar)
      const t = x * 10, lo = Math.floor(t);
      return (lo % 2 === 0 ? lo : lo + 1) / 10;
    }
    return Number(x.toFixed(1));
  }
  /** str(v) do Python para os valores que passam pelo histórico. */
  function pyStr(v) {
    if (v === null || v === undefined) return 'None';
    if (v === true) return 'True';
    if (v === false) return 'False';
    return String(v);
  }
  /** repr(v) do Python (strings e números). */
  function pyRepr(v) {
    if (typeof v === 'string') {
      const aspa = v.includes("'") && !v.includes('"') ? '"' : "'";
      let s = v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
      if (aspa === "'") s = s.replace(/'/g, "\\'");
      return aspa + s + aspa;
    }
    return pyStr(v);
  }
  /** Truthiness do Python (listas/objetos vazios são falsos). */
  function verdade(v) {
    if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'object') return Object.keys(v).length > 0;
    return true;
  }
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  /** Ordenação de tuplas/arrays estilo Python. */
  function cmpTupla(a, b) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = cmp(a[i], b[i]);
      if (c) return c;
    }
    return a.length - b.length;
  }

  MOD.base = {
    ErroNegocio, ValueError, CicloDependencias, MS_DIA,
    diaNum, numIso, diaSemana, hojeLocalIso, agoraIso, brData,
    pyRound, pyRound1, pyStr, pyRepr, verdade, cmp, cmpTupla,
  };
  if (typeof module === 'object' && module.exports) module.exports = MOD.base;
})(globalThis);
