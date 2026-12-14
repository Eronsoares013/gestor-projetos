/* Shim de navegador: troca o servidor FastAPI pelo motor local.
   - fetch('/api/...')   -> Gestor.chamar(...)  (outras URLs seguem para o fetch original)
   - EventSource('/api/eventos') -> eventos do motor (mesmo formato do SSE do servidor)
   - links de exportação (/api/exportar/*) avisam que só existem no programa do computador. */
(function (g) {
  'use strict';
  if (g.__GestorShim) return;
  g.__GestorShim = true;

  const fetchOriginal = g.fetch ? g.fetch.bind(g) : null;
  const EventSourceOriginal = g.EventSource;
  const esperar = () => Promise.resolve(g.GestorPronto);

  /** Resolve a URL contra a página; devolve null se não for uma rota /api/ do mesmo origin. */
  function rotaLocal(url) {
    try {
      const u = new URL(String(url), g.location.href);
      if (u.origin !== g.location.origin || !u.pathname.startsWith('/api/')) return null;
      return u;
    } catch (e) { return null; }
  }

  function juntarCabecalhos(...fontes) {
    const o = {};
    for (const h of fontes) {
      if (!h) continue;
      if (typeof h.forEach === 'function' && !Array.isArray(h)) h.forEach((v, k) => { o[String(k).toLowerCase()] = v; });
      else if (Array.isArray(h)) for (const [k, v] of h) o[String(k).toLowerCase()] = v;
      else for (const k of Object.keys(h)) o[k.toLowerCase()] = h[k];
    }
    return o;
  }

  g.fetch = async function (input, init) {
    const ehRequest = typeof Request !== 'undefined' && input instanceof Request;
    const url = ehRequest ? input.url : (typeof URL !== 'undefined' && input instanceof URL ? input.href : input);
    const u = rotaLocal(url);
    if (!u) return fetchOriginal ? fetchOriginal(input, init) : Promise.reject(new TypeError('fetch indisponível'));
    init = init || {};
    const metodo = String(init.method || (ehRequest ? input.method : 'GET')).toUpperCase();
    const cab = juntarCabecalhos(ehRequest ? input.headers : null, init.headers);
    let corpo = init.body;
    if (corpo === undefined && ehRequest && metodo !== 'GET' && metodo !== 'HEAD') corpo = await input.clone().text();
    let r;
    try {
      await esperar();
      r = await g.Gestor.chamar(metodo, u.pathname + u.search, corpo === null ? undefined : corpo, cab);
    } catch (e) {
      r = { status: 500, json: { detail: String((e && e.message) || e) } };
    }
    return new Response(JSON.stringify(r.json), { status: r.status, headers: { 'Content-Type': 'application/json' } });
  };

  // ------------------------------------------------------------------ EventSource
  class EventSourceLocal extends EventTarget {
    constructor(url, config) {
      super();
      this.url = String(url);
      this.withCredentials = !!(config && config.withCredentials);
      this.readyState = 0;
      this.onopen = null; this.onmessage = null; this.onerror = null;
      this._desinscrever = null;
      this._fechado = false;
      esperar().then(() => {
        if (this._fechado) return;
        this.readyState = 1;
        this._disparar(new Event('open'));
        this._mensagem({ tipo: 'conectado' });                       // como o servidor: primeiro evento "conectado"
        this._desinscrever = g.Gestor.aoEvento((msg) => setTimeout(() => this._mensagem(msg), 0));
      }).catch(() => {
        if (!this._fechado) this._disparar(new Event('error'));
      });
    }
    _mensagem(obj) {
      if (this._fechado) return;
      this._disparar(new MessageEvent('message', {
        data: JSON.stringify(obj), lastEventId: obj.id !== undefined ? String(obj.id) : '', origin: g.location.origin,
      }));
    }
    _disparar(ev) {
      const manip = this['on' + ev.type];
      if (typeof manip === 'function') { try { manip.call(this, ev); } catch (e) { console.error(e); } }
      this.dispatchEvent(ev);
    }
    close() {
      this._fechado = true; this.readyState = 2;
      if (this._desinscrever) { this._desinscrever(); this._desinscrever = null; }
    }
  }
  EventSourceLocal.CONNECTING = 0; EventSourceLocal.OPEN = 1; EventSourceLocal.CLOSED = 2;
  EventSourceLocal.prototype.CONNECTING = 0; EventSourceLocal.prototype.OPEN = 1; EventSourceLocal.prototype.CLOSED = 2;

  g.EventSource = function EventSource(url, config) {
    const u = rotaLocal(url);
    if (u && u.pathname === '/api/eventos') return new EventSourceLocal(url, config);
    if (!EventSourceOriginal) throw new TypeError('EventSource indisponível');
    return new EventSourceOriginal(url, config);
  };
  g.EventSource.CONNECTING = 0; g.EventSource.OPEN = 1; g.EventSource.CLOSED = 2;
  g.EventSource.prototype = EventSourceLocal.prototype;

  // ------------------------------------------------------------------ exportação indisponível no aparelho
  if (g.document) {
    g.document.addEventListener('click', (e) => {
      const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!a) return;
      const u = rotaLocal(a.getAttribute('href'));
      if (!u || !u.pathname.startsWith('/api/exportar/')) return;
      e.preventDefault();
      const msg = 'Disponível apenas no programa do computador.';
      if (typeof g.toast === 'function') g.toast(msg, true); else g.alert(msg);
    }, true);
  }
})(typeof window !== 'undefined' ? window : globalThis);
