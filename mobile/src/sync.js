/* Sincronização do app do celular com o Google Drive (porte de backend/sincronizacao.py, modo “drive”).
   Mesmo protocolo do computador: um arquivo `gestor_dados.json` {formato, revisao, atualizado_em, dispositivo, tabelas}
   numa pasta “Gestor de Projetos”, escopo drive.file, login pelo fluxo “dispositivo” (código na tela). */
(function (g) {
  'use strict';
  const ARQUIVO = 'gestor_dados.json', PASTA_DRIVE = 'Gestor de Projetos';
  const ESCOPO = 'https://www.googleapis.com/auth/drive.file';

  class ErroSync extends Error { constructor(m) { super(m); this.name = 'ErroSync'; } }

  /** JSON canônico (chaves ordenadas) -> hash curto (cyrb53). Só serve para detectar “mudou ou não”. */
  function canonico(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(canonico).join(',') + ']';
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonico(v[k])).join(',') + '}';
  }
  function hashSnapshot(snap) {
    const s = canonico(snap.tabelas);
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16) + ':' + s.length;
  }
  const vazio = (snap) => { const t = snap.tabelas; return !(t.projetos.length || t.tarefas.length || t.recursos.length); };
  const agoraIso = () => { const d = new Date(), p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };

  /** deps: { Gestor, guardar:{ler(k), gravar(k,v|null)}, fetch, agora?, esperar?(ms,fn) } */
  function criar(deps) {
    const { Gestor } = deps;
    const f = (...a) => (deps.fetch || g.fetch).apply(g, a);
    const agora = deps.agora || (() => Date.now() / 1000);
    const cfg = {
      ler: (k, p = '') => { const v = deps.guardar.ler('sync_' + k); return v === null || v === undefined ? p : v; },
      gravar: (kv) => { for (const [k, v] of Object.entries(kv)) deps.guardar.gravar('sync_' + k, v === null || v === undefined ? null : String(v)); },
    };
    let aplicando = false, timer = null, sincronizando = false, login = null, cadeia = Promise.resolve();
    const serial = (fn) => { const r = cadeia.then(fn, fn); cadeia = r.catch(() => {}); return r; };   // uma rodada por vez

    // ------------------------------------------------------------ HTTP / Drive
    const mensagemErro = (j) => (j.error && typeof j.error === 'object') ? j.error.message : `${j.error}: ${j.error_description || ''}`;
    /** POST de formulário (login/renovação). No app usa o plugin HTTP nativo do Capacitor (não depende de CORS);
        no navegador e nos testes usa fetch. */
    async function postarForm(url, obj) {
      const C = g.Capacitor, nativo = C && C.Plugins && C.Plugins.CapacitorHttp;
      if (nativo && C.isNativePlatform && C.isNativePlatform()) {
        let r;
        try { r = await nativo.request({ url, method: 'POST', headers: FORM, data: obj }); }
        catch (e) { throw new ErroSync('Sem conexão com o Google (' + (e && e.message || e) + ').'); }
        let dados = r.data;
        if (typeof dados === 'string') { try { dados = JSON.parse(dados); } catch (e) { dados = {}; } }
        if (r.status >= 300) throw new ErroSync(`Google respondeu ${r.status}: ${mensagemErro(dados || {})}`);
        return dados || {};
      }
      return http('POST', url, { cab: FORM, corpo: form(obj) });
    }
    async function http(metodo, url, { corpo, cab, json = true } = {}) {
      let r;
      try { r = await f(url, { method: metodo, headers: cab || {}, body: corpo }); }
      catch (e) { throw new ErroSync('Sem conexão com o Google (' + (e && e.message || e) + ').'); }
      const txt = await r.text();
      if (!r.ok) {
        let msg;
        try { msg = mensagemErro(JSON.parse(txt)); }
        catch (e) { msg = txt.slice(0, 200); }
        throw new ErroSync(`Google respondeu ${r.status}: ${msg}`);
      }
      return json ? (txt ? JSON.parse(txt) : {}) : txt;
    }
    const form = (o) => Object.entries(o).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
    const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };

    async function token() {
      if (cfg.ler('access_token') && Number(cfg.ler('access_exp', 0)) - 60 > agora()) return cfg.ler('access_token');
      if (!cfg.ler('refresh_token')) throw new ErroSync('Conecte sua conta do Google primeiro.');
      const r = await postarForm('https://oauth2.googleapis.com/token', {
        client_id: cfg.ler('client_id'), client_secret: cfg.ler('client_secret'),
        refresh_token: cfg.ler('refresh_token'), grant_type: 'refresh_token' });
      cfg.gravar({ access_token: r.access_token, access_exp: agora() + Number(r.expires_in || 3600) });
      return r.access_token;
    }
    const api = async (metodo, url, opc = {}) => http(metodo, url, { ...opc, cab: { Authorization: 'Bearer ' + await token(), ...(opc.cab || {}) } });
    const achar = async (q) => (await api('GET', 'https://www.googleapis.com/drive/v3/files?' + form({
      q: q + ' and trashed=false', fields: 'files(id,name,createdTime)', orderBy: 'createdTime', pageSize: 10 }))).files || [];

    async function pasta() {
      let id = cfg.ler('pasta_id');
      if (id) return id;
      const a = await achar(`name='${PASTA_DRIVE}' and mimeType='application/vnd.google-apps.folder'`);
      id = a.length ? a[0].id : (await api('POST', 'https://www.googleapis.com/drive/v3/files', {
        cab: { 'Content-Type': 'application/json' }, corpo: JSON.stringify({ name: PASTA_DRIVE, mimeType: 'application/vnd.google-apps.folder' }) })).id;
      cfg.gravar({ pasta_id: id });
      return id;
    }
    async function arquivoId() {
      let id = cfg.ler('arquivo_id');
      if (id) return id;
      const a = await achar(`name='${ARQUIVO}' and '${await pasta()}' in parents`);
      if (!a.length) return null;
      cfg.gravar({ arquivo_id: a[0].id });
      return a[0].id;
    }
    const drive = {
      async ler() {
        const id = await arquivoId();
        if (!id) return null;
        try { return JSON.parse(await api('GET', `https://www.googleapis.com/drive/v3/files/${id}?alt=media`, { json: false })); }
        catch (e) { if (/ 404:/.test(e.message)) { cfg.gravar({ arquivo_id: null }); return null; } throw e; }
      },
      async gravar(env) {
        const corpo = JSON.stringify(env), id = await arquivoId();
        if (id) { await api('PATCH', `https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media`, { cab: { 'Content-Type': 'application/json' }, corpo }); return; }
        const lim = 'gestor' + Math.random().toString(16).slice(2);
        const meta = JSON.stringify({ name: ARQUIVO, parents: [await pasta()], mimeType: 'application/json' });
        const multi = `--${lim}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${lim}\r\nContent-Type: application/json\r\n\r\n${corpo}\r\n--${lim}--`;
        const novo = await api('POST', 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
          { cab: { 'Content-Type': `multipart/related; boundary=${lim}` }, corpo: multi });
        cfg.gravar({ arquivo_id: novo.id });
      },
    };

    // ------------------------------------------------------------ login (fluxo “dispositivo”)
    async function iniciarLogin() {
      if (!cfg.ler('client_id') || !cfg.ler('client_secret')) throw new ErroSync('Preencha o ID do cliente e o segredo do cliente (veja o guia) antes de conectar.');
      const r = await postarForm('https://oauth2.googleapis.com/device/code', { client_id: cfg.ler('client_id'), scope: ESCOPO });
      login = { device_code: r.device_code, intervalo: Number(r.interval || 5), expira: agora() + Number(r.expires_in || 1800) };
      return { codigo: r.user_code, url: r.verification_url || r.verification_uri, expira_em: Number(r.expires_in || 1800), intervalo: login.intervalo };
    }
    async function consultarLogin() {
      if (!login) return { estado: 'erro', msg: 'Nenhum login em andamento.' };
      if (agora() > login.expira) { login = null; return { estado: 'expirado', msg: 'O código expirou. Gere outro.' }; }
      let r;
      try {
        r = await postarForm('https://oauth2.googleapis.com/token', {
          client_id: cfg.ler('client_id'), client_secret: cfg.ler('client_secret'), device_code: login.device_code,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
      } catch (e) {
        if (/authorization_pending|slow_down/.test(e.message)) return { estado: 'pendente' };
        login = null; return { estado: 'erro', msg: e.message };
      }
      cfg.gravar({ refresh_token: r.refresh_token, access_token: r.access_token, access_exp: agora() + Number(r.expires_in || 3600), modo: 'drive', erro: null });
      login = null;
      return { estado: 'ok' };
    }

    // ------------------------------------------------------------ sincronização
    function dispositivo() {
      if (!cfg.ler('dispositivo')) cfg.gravar({ dispositivo: 'cel-' + Math.random().toString(16).slice(2, 8) });
      return cfg.ler('dispositivo');
    }
    async function aplicarRemoto(env) {
      aplicando = true;
      try {
        await Gestor.importarSnapshot(env);
        cfg.gravar({ revisao: env.revisao, hash: hashSnapshot(await Gestor.exportarSnapshot()), conflito: null, erro: null, ultimo: agoraIso() });
      } finally { aplicando = false; }
      if (deps.aoAtualizar) deps.aoAtualizar();
    }
    async function rodada(forcar) {
      const disp = dispositivo(), remoto = await drive.ler();
      const snap = await Gestor.exportarSnapshot(), h = hashSnapshot(snap);
      const base = Number(cfg.ler('revisao', 0)) || 0;
      const sujo = h !== cfg.ler('hash') && !(!cfg.ler('hash') && vazio(snap));
      const enviar = async (rev) => {
        await drive.gravar({ formato: 1, revisao: rev, atualizado_em: agoraIso(), dispositivo: disp, tabelas: snap.tabelas });
        cfg.gravar({ revisao: rev, hash: h, conflito: null, erro: null, ultimo: agoraIso() });
      };
      if (forcar === 'local') return enviar(Math.max(base, remoto ? Number(remoto.revisao) : 0) + 1);
      if (forcar === 'drive') { if (!remoto) throw new ErroSync('Não há dados no Drive para baixar.'); return aplicarRemoto(remoto); }
      if (!remoto) { if (!vazio(snap)) return enviar(base + 1); cfg.gravar({ erro: null, ultimo: agoraIso() }); return; }
      const rr = Number(remoto.revisao || 0);
      if (rr === base) { if (sujo) return enviar(rr + 1); cfg.gravar({ erro: null, conflito: null, ultimo: agoraIso() }); return; }
      if (rr > base) {
        if (!sujo) return aplicarRemoto(remoto);
        cfg.gravar({ conflito: JSON.stringify({ revisao: rr, atualizado_em: remoto.atualizado_em, dispositivo: remoto.dispositivo }), erro: null });
        return;
      }
      return enviar(base + 1);                    // o Drive voltou para uma revisão menor: este aparelho é a referência
    }
    function transporteOk() {
      if (cfg.ler('modo') !== 'drive') return false;
      if (!cfg.ler('refresh_token')) throw new ErroSync('Conecte sua conta do Google para sincronizar.');
      return true;
    }
    const sincronizar = () => serial(async () => {
      sincronizando = true;
      try { if (transporteOk()) await rodada(null); }
      catch (e) { cfg.gravar({ erro: e instanceof ErroSync ? e.message : 'Erro inesperado: ' + (e && e.message || e) }); }
      finally { sincronizando = false; }
      return estado();
    });
    const resolver = (usar) => serial(async () => {
      if (usar !== 'drive' && usar !== 'local') throw new ErroSync('Escolha “drive” ou “local”.');
      try { if (!transporteOk()) throw new ErroSync('A sincronização não está configurada.'); await rodada(usar); }
      catch (e) { if (!(e instanceof ErroSync)) throw e; cfg.gravar({ erro: e.message }); }
      return estado();
    });
    function configurar({ modo, client_id, client_secret }) {
      if (!['', 'nenhum', 'drive'].includes(modo)) throw new ErroSync('Modo inválido.');
      const kv = { modo: modo === 'drive' && cfg.ler('refresh_token') ? 'drive' : null, erro: null };
      if (client_id !== undefined && client_id !== null) kv.client_id = client_id.trim() || null;
      if (client_secret !== undefined && client_secret !== null) kv.client_secret = client_secret.trim() || null;
      cfg.gravar(kv);
      return estado();
    }
    function desconectar() {
      cfg.gravar({ modo: null, refresh_token: null, access_token: null, access_exp: null, arquivo_id: null, pasta_id: null, revisao: null, hash: null, conflito: null, erro: null });
      return estado();
    }
    async function estado() {
      const snap = await Gestor.exportarSnapshot(), modo = cfg.ler('modo');
      const sujo = hashSnapshot(snap) !== cfg.ler('hash') && !(!cfg.ler('hash') && vazio(snap));
      return {
        plataforma: 'mobile', modo: modo || 'nenhum', pasta: '', client_id: cfg.ler('client_id'), tem_segredo: !!cfg.ler('client_secret'),
        conectado: !!cfg.ler('refresh_token'), ultimo: cfg.ler('ultimo') || null, revisao: Number(cfg.ler('revisao', 0)) || 0,
        pendente_envio: !!modo && sujo, conflito: cfg.ler('conflito') ? JSON.parse(cfg.ler('conflito')) : null,
        erro: cfg.ler('erro') || null, sincronizando, dispositivo: cfg.ler('dispositivo'),
      };
    }

    // ------------------------------------------------------------ gatilhos
    function agendarEnvio(ms = 4000) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; sincronizar(); }, ms);
    }
    function ouvinte(msg) {
      if (aplicando || msg.silencioso || /^(sync|alertas|conectado)/.test(String(msg.tipo || ''))) return;
      if (cfg.ler('modo')) agendarEnvio();
    }
    function iniciar() {
      Gestor.aoEvento(ouvinte);
      sincronizar();                                                   // ao abrir: lê o Drive e se atualiza
      if (g.document && g.document.addEventListener)
        g.document.addEventListener('visibilitychange', () => { if (g.document.visibilityState === 'visible' && cfg.ler('modo')) sincronizar(); });
      if (g.setInterval) { const t = g.setInterval(() => { if (cfg.ler('modo')) sincronizar(); }, 120000); if (t && t.unref) t.unref(); }
    }

    /** Roteador chamado pelo shim para /api/sync/*. */
    async function tratar(metodo, caminho, query, corpo) {
      const ok = (json) => ({ status: 200, json });
      try {
        const rota = `${metodo} ${caminho}`;
        if (rota === 'GET /api/sync/status') return ok(await estado());
        if (rota === 'POST /api/sync/configurar') return ok(configurar(corpo || {}));
        if (rota === 'POST /api/sync/login') return ok(await iniciarLogin());
        if (rota === 'GET /api/sync/login') return ok(await consultarLogin());
        if (rota === 'POST /api/sync/agora') return ok(await sincronizar());
        if (rota === 'POST /api/sync/resolver') return ok(await resolver((corpo || {}).usar));
        if (rota === 'POST /api/sync/desconectar') return ok(desconectar());
        return { status: 404, json: { detail: 'Not Found' } };
      } catch (e) {
        if (e instanceof ErroSync) return { status: 400, json: { detail: e.message } };
        throw e;
      }
    }
    return { iniciar, tratar, sincronizar, resolver, estado, configurar, desconectar, agendarEnvio, iniciarLogin, consultarLogin, hashSnapshot };
  }

  const API = { criar, ErroSync, hashSnapshot };
  g.GestorSyncModulo = API;
  if (typeof module === 'object' && module.exports) module.exports = API;
})(globalThis);
