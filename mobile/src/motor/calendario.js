/* Calendário de dias úteis (porte de calendario.py). Datas = nº de dias UTC; índices de dia útil inteiros. */
(function (g) {
  'use strict';
  const MOD = (g.GestorMod = g.GestorMod || {});
  const B = typeof require === 'function' ? require('./base.js') : MOD.base;
  const { ValueError, diaNum, numIso, diaSemana, brData } = B;

  const INICIO = diaNum('2015-01-01');
  const FIM = diaNum('2075-12-31');

  /** Primeiro índice i com dias[i] >= x. */
  function bisectLeft(a, x) {
    let lo = 0, hi = a.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; }
    return lo;
  }
  /** Primeiro índice i com dias[i] > x. */
  function bisectRight(a, x) {
    let lo = 0, hi = a.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (x < a[m]) hi = m; else lo = m + 1; }
    return lo;
  }

  class Calendario {
    /** diasSemana: 0=segunda … 6=domingo. excecoes: Map<diaNum, boolean> (true trabalha / false folga). */
    constructor(diasSemana = [0, 1, 2, 3, 4], excecoes = new Map()) {
      this.diasSemana = new Set(diasSemana);
      if (!this.diasSemana.size) throw new ValueError('Marque ao menos um dia da semana como dia de trabalho.');
      this.excecoes = new Map(excecoes);
      const dias = [];
      for (let d = INICIO; d <= FIM; d++) if (this.ehUtil(d)) dias.push(d);
      this._dias = Int32Array.from(dias);
    }

    /** Fábrica com cache (o calendário só muda quando o usuário o altera). */
    static obter(diasSemana, excecoes) {
      const chave = diasSemana.join(',') + '|' + excecoes.map(([d, u]) => d + ':' + (u ? 1 : 0)).join(',');
      const c = Calendario._cache;
      if (c.has(chave)) return c.get(chave);
      const mapa = new Map();
      for (const [d, u] of excecoes) {
        const n = diaNum(String(d).slice(0, 10));
        if (n === null) throw new ValueError('Invalid isoformat string: ' + JSON.stringify(d));
        mapa.set(n, !!u);
      }
      const cal = new Calendario(diasSemana, mapa);
      c.set(chave, cal);
      if (c.size > 8) c.delete(c.keys().next().value);
      return cal;
    }

    _checar(d) {
      if (!(INICIO <= d && d <= FIM)) {
        throw new ValueError('Data fora do intervalo suportado (' + brData(INICIO) + ' a ' + brData(FIM) + ').');
      }
    }
    ehUtil(d) {
      if (this.excecoes.has(d)) return this.excecoes.get(d);
      return this.diasSemana.has(diaSemana(d));
    }
    /** Índice do primeiro dia útil em ou depois de d. */
    indice(d) { this._checar(d); return bisectLeft(this._dias, d); }
    /** Índice do último dia útil em ou antes de d. */
    indiceAnterior(d) { this._checar(d); return Math.max(0, bisectRight(this._dias, d) - 1); }
    data(i) {
      if (i < 0 || i >= this._dias.length) throw new ValueError('Índice de dia útil fora do calendário.');
      return this._dias[i];
    }
    utilAPartir(d) { return this.data(this.indice(d)); }
    diasUteisEntre(inicio, fim) {
      if (fim < inicio) throw new ValueError('A data fim não pode ser anterior à data de início.');
      return Math.max(1, this.indiceAnterior(fim) - this.indice(inicio) + 1);
    }
    fimPorDuracao(inicio, duracao) { return this.data(this.indice(inicio) + Math.max(1, duracao) - 1); }
  }
  Calendario._cache = new Map();
  Calendario.INICIO = INICIO;
  Calendario.FIM = FIM;

  MOD.calendario = { Calendario, numIso };
  if (typeof module === 'object' && module.exports) module.exports = MOD.calendario;
})(globalThis);
