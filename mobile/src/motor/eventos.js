/* Corretor de eventos em memória (porte de eventos.py). Durante uma transação os eventos ficam retidos
   e só são entregues no COMMIT (no ROLLBACK são descartados). */
(function (g) {
  'use strict';
  const MOD = (g.GestorMod = g.GestorMod || {});
  const B = typeof require === 'function' ? require('./base.js') : MOD.base;

  class Corretor {
    constructor() { this._assinantes = new Set(); this._seq = 0; this._retidos = null; }
    assinar(fn) { this._assinantes.add(fn); return () => this._assinantes.delete(fn); }
    get total() { return this._assinantes.size; }
    _montar(tipo, dados, extra) {
      return Object.assign({ id: ++this._seq, tipo, quando: B.agoraIso() }, dados || {}, extra || {});
    }
    _entregar(msg) {
      for (const fn of [...this._assinantes]) { try { fn(msg); } catch (e) { /* assinante com defeito não derruba os outros */ } }
    }
    /** Publica (ou retém, se houver transação aberta). `extra.silencioso` => não conta como alteração de dados. */
    publicar(tipo, dados, extra) {
      if (this._retidos) { this._retidos.push([tipo, dados, extra]); return null; }
      const msg = this._montar(tipo, dados, extra);
      this._entregar(msg);
      return msg;
    }
    /** Publicação imediata, ignorando retenção. */
    emitir(tipo, dados, extra) {
      const msg = this._montar(tipo, dados, extra);
      this._entregar(msg);
      return msg;
    }
    reter() { this._retidos = []; }
    liberar() {
      const l = this._retidos || [];
      this._retidos = null;
      for (const [t, d, e] of l) this.emitir(t, d, e);
    }
    descartar() { this._retidos = null; }
  }

  const corretor = new Corretor();
  MOD.eventos = { Corretor, corretor, publicar: (t, d) => corretor.publicar(t, d) };
  if (typeof module === 'object' && module.exports) module.exports = MOD.eventos;
})(globalThis);
