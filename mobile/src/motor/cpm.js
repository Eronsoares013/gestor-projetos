/* Agendamento e Caminho Crítico (porte de cpm.py) — lógica pura, em índices de dia útil. */
(function (g) {
  'use strict';
  const MOD = (g.GestorMod = g.GestorMod || {});
  const B = typeof require === 'function' ? require('./base.js') : MOD.base;
  const { CicloDependencias, pyRound } = B;

  const numAsc = (a, b) => a - b;
  const cmpSuc = (a, b) => (a[0] - b[0]) || (a[1] - b[1]);
  const lista = (m, k) => { let l = m.get(k); if (!l) { l = []; m.set(k, l); } return l; };

  /** True se adicionar a aresta pred -> suc criar um ciclo. deps: [[p, s, ...]] */
  function criaCiclo(deps, pred, suc) {
    if (pred === suc) return true;
    const adj = new Map();
    for (const d of deps) lista(adj, d[0]).push(d[1]);
    const pilha = [suc], visto = new Set();
    while (pilha.length) {
      const n = pilha.pop();
      if (n === pred) return true;
      if (visto.has(n)) continue;
      visto.add(n);
      for (const x of (adj.get(n) || [])) pilha.push(x);
    }
    return false;
  }

  /**
   * tarefas: {id, pai_id, projeto_id, S, dur, marco, percentual}; deps: [pred, suc, lag]
   * retorna Map id -> {ia, ib, S, F, dur, percentual, folga, critica, resumo}
   */
  function agendar(tarefas, deps, compactar = false) {
    const porId = new Map(tarefas.map((t) => [t.id, t]));
    const filhos = new Map();
    for (const t of tarefas) if (t.pai_id !== null && porId.has(t.pai_id)) lista(filhos, t.pai_id).push(t.id);
    const folhas = tarefas.filter((t) => !filhos.has(t.id)).map((t) => t.id);
    const ehFolha = new Set(folhas);

    const preds = new Map(), sucs = new Map();
    for (const [p, s, lag] of deps) {
      if (ehFolha.has(p) && ehFolha.has(s) && p !== s) {
        lista(preds, s).push([p, lag]);
        lista(sucs, p).push([s, lag]);
      }
    }
    const P = (i) => preds.get(i) || [];
    const Sc = (i) => sucs.get(i) || [];

    // ordenação topológica (Kahn), determinística
    const grau = new Map(folhas.map((i) => [i, P(i).length]));
    const fila = folhas.filter((i) => grau.get(i) === 0).sort(numAsc);
    const ordem = [];
    for (let h = 0; h < fila.length; h++) {
      const n = fila[h];
      ordem.push(n);
      for (const [s] of Sc(n).slice().sort(cmpSuc)) {
        grau.set(s, grau.get(s) - 1);
        if (grau.get(s) === 0) fila.push(s);
      }
    }
    if (ordem.length !== folhas.length) {
      const feitos = new Set(ordem);
      throw new CicloDependencias(folhas.filter((i) => !feitos.has(i)).sort(numAsc));
    }

    // passo para frente
    const S = new Map(), F = new Map(), dur = new Map();
    for (const i of ordem) {
      const t = porId.get(i);
      const d = t.marco ? 0 : Math.max(1, Math.trunc(t.dur));
      let s;
      if (compactar && P(i).length) {
        s = Math.max(...P(i).map(([p, lag]) => F.get(p) + lag));
      } else {
        s = t.S;
        for (const [p, lag] of P(i)) s = Math.max(s, F.get(p) + lag);
      }
      S.set(i, s); F.set(i, s + d); dur.set(i, d);
    }

    // passo para trás (por projeto)
    const fimProj = new Map();
    for (const i of folhas) {
      const pj = porId.get(i).projeto_id;
      fimProj.set(pj, Math.max(fimProj.get(pj) || 0, F.get(i)));
    }
    const LS = new Map(), folga = new Map();
    for (const i of ordem.slice().reverse()) {
      let lf = fimProj.get(porId.get(i).projeto_id) || 0;
      for (const [s, lag] of Sc(i)) lf = Math.min(lf, LS.get(s) - lag);
      LS.set(i, lf - dur.get(i));
      folga.set(i, LS.get(i) - S.get(i));
    }

    const res = new Map();
    for (const i of folhas) {
      const t = porId.get(i);
      const marco = dur.get(i) === 0;
      const ia = marco ? S.get(i) - 1 : S.get(i);
      const ib = marco ? S.get(i) - 1 : F.get(i) - 1;
      const pct = Math.trunc(t.percentual);
      res.set(i, {
        ia, ib, S: S.get(i), F: F.get(i), dur: dur.get(i), percentual: pct,
        folga: folga.get(i), critica: folga.get(i) <= 0 && pct < 100, resumo: false,
      });
    }

    // consolidação das tarefas-resumo (de baixo para cima)
    const profundidade = new Map();
    const prof = (i) => {
      if (!profundidade.has(i)) {
        const p = porId.get(i).pai_id;
        profundidade.set(i, p === null || !porId.has(p) ? 0 : prof(p) + 1);
      }
      return profundidade.get(i);
    };
    const memo = new Map();
    const folhasDe = (i) => {
      if (ehFolha.has(i)) return [i];
      if (!memo.has(i)) memo.set(i, filhos.get(i).flatMap(folhasDe));
      return memo.get(i);
    };
    const resumos = [...filhos.keys()];
    resumos.sort((a, b) => prof(b) - prof(a));           // estável, como sorted(..., reverse=True) em chave int
    for (const i of resumos) {
      const fl = folhasDe(i);
      const ia = Math.min(...fl.map((f) => res.get(f).ia));
      const ib = Math.max(...fl.map((f) => res.get(f).ib));
      const soma = fl.reduce((a, f) => a + res.get(f).dur, 0);
      let pct;
      if (soma > 0) pct = pyRound(fl.reduce((a, f) => a + res.get(f).dur * res.get(f).percentual, 0) / soma);
      else pct = pyRound(fl.reduce((a, f) => a + res.get(f).percentual, 0) / fl.length);
      res.set(i, {
        ia, ib, S: ia, F: ib + 1, dur: ib - ia + 1, percentual: pct,
        folga: Math.min(...fl.map((f) => res.get(f).folga)),
        critica: fl.some((f) => res.get(f).critica), resumo: true,
      });
    }
    return res;
  }

  function caminhoCritico(res) {
    const ids = [...res.entries()].filter(([, r]) => r.critica && !r.resumo).map(([i]) => i);
    return ids.sort((a, b) => (res.get(a).ia - res.get(b).ia) || (res.get(a).ib - res.get(b).ib) || (a - b));
  }

  MOD.cpm = { criaCiclo, agendar, caminhoCritico, CicloDependencias };
  if (typeof module === 'object' && module.exports) module.exports = MOD.cpm;
})(globalThis);
