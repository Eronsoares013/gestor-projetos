/* Inicialização no navegador/WebView: sql.js (WASM) + armazenamento em IndexedDB + motor.
   Define a Promise global window.GestorPronto; o app.js só é carregado depois dela. */
(function (g) {
  'use strict';

  /** Armazenamento do arquivo SQLite: IndexedDB ('gestor' / 'kv' / 'db'); cai para memória se indisponível. */
  function criarArmazenamento() {
    let memoria = null;
    const memo = { carregar: async () => memoria, salvar: async (b) => { memoria = b; }, tipo: 'memoria' };
    if (!g.indexedDB) return Promise.resolve(memo);
    return new Promise((resolve) => {
      let req;
      try { req = g.indexedDB.open('gestor', 1); } catch (e) { resolve(memo); return; }
      req.onupgradeneeded = () => { try { req.result.createObjectStore('kv'); } catch (e) { /* já existe */ } };
      req.onerror = req.onblocked = () => resolve(memo);
      req.onsuccess = () => {
        const idb = req.result;
        const tx = (modo, fn) => new Promise((ok, erro) => {
          const t = idb.transaction('kv', modo);
          const r = fn(t.objectStore('kv'));
          t.oncomplete = () => ok(r && r.result);
          t.onerror = t.onabort = () => erro(t.error || new Error('Falha no IndexedDB'));
        });
        resolve({
          tipo: 'indexeddb',
          async carregar() {
            try {
              const v = await tx('readonly', (s) => s.get('db'));
              return v ? (v instanceof Uint8Array ? v : new Uint8Array(v)) : null;
            } catch (e) { console.warn('Leitura do IndexedDB falhou; iniciando vazio.', e); return null; }
          },
          async salvar(bytes) { await tx('readwrite', (s) => s.put(bytes, 'db')); },
        });
      };
    });
  }

  g.GestorPronto = (async () => {
    if (typeof g.initSqlJs !== 'function') throw new Error('sql.js não carregado (vendor/sql-wasm.js).');
    const [SQL, armazenamento] = await Promise.all([
      g.initSqlJs({ locateFile: (f) => 'vendor/' + f }),
      criarArmazenamento(),
    ]);
    try { if (g.navigator && g.navigator.storage && g.navigator.storage.persist) g.navigator.storage.persist(); } catch (e) { /* opcional */ }
    await g.Gestor.iniciar({ SQL, armazenamento });
    const gravar = () => { g.Gestor.salvarAgora().catch((e) => console.error('Falha ao salvar:', e)); };
    g.addEventListener('pagehide', gravar);
    g.document.addEventListener('visibilitychange', () => { if (g.document.visibilityState === 'hidden') gravar(); });
    // sincronização com o Google Drive (mesmo protocolo do programa do computador)
    const ls = {
      ler: (k) => { try { return g.localStorage.getItem('gp_' + k); } catch (e) { return null; } },
      gravar: (k, v) => { try { v === null ? g.localStorage.removeItem('gp_' + k) : g.localStorage.setItem('gp_' + k, v); } catch (e) { /* sem armazenamento */ } },
    };
    g.GestorSync = g.GestorSyncModulo.criar({
      Gestor: g.Gestor, guardar: ls,
      aoAtualizar: () => g.Gestor.emitir('sync_atualizado', { usuario: 'sistema' }, { silencioso: true }),
    });
    g.GestorSync.iniciar();
    return g.Gestor;
  })();
  g.GestorPronto.catch((e) => console.error('Falha ao iniciar o motor local:', e));
})(window);
