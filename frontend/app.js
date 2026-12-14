'use strict';
/* Gestor de Projetos e Tarefas — front-end em JavaScript puro.
   Uma única fonte de dados (/api/gantt-data) alimenta Gantt, Lista e Kanban;
   eventos SSE (/api/eventos) disparam recarga automática. */

// ------------------------------------------------------------------ utilidades
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* sem armazenamento */ } };

const D = s => new Date(s + 'T12:00:00Z');
const diasEntre = (a, b) => Math.round((D(b) - D(a)) / 864e5);
const somaDias = (iso, n) => new Date(D(iso).getTime() + n * 864e5).toISOString().slice(0, 10);
const br = iso => iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(2, 4)}` : '';
const brLongo = iso => iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '';
const segunda = iso => somaDias(iso, -((D(iso).getUTCDay() + 6) % 7));
const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

const ST_TXT = { planejado: 'Planejado', em_andamento: 'Em andamento', concluido: 'Concluído', atrasado: 'Atrasado' };
const PRIO_TXT = { baixa: 'Baixa', media: 'Média', alta: 'Alta', urgente: 'Urgente' };
const CAMPO_TXT = {
  criada: 'criação', excluida: 'exclusão', nome: 'nome', data_inicio: 'início', data_fim: 'fim', duracao: 'duração (dias úteis)',
  percentual: '% concluído', responsavel: 'responsável', prioridade: 'prioridade', status: 'status', marco: 'marco',
  notas: 'notas', predecessoras: 'predecessoras', recursos: 'recursos', pai: 'tarefa pai',
  horas_apontadas: 'horas apontadas', horas_removidas: 'horas removidas',
};

const S = {
  dados: null, dash: null, rec: null, fer: null, hist: null,
  view: lsGet('gp_view') || 'dashboard',
  filtros: { projeto: '', resp: '', status: '', prazo: '', q: '' },
  zoom: lsGet('gp_zoom') || 'dia',
  colapsados: new Set(), critico: true, usuario: lsGet('gp_usuario') || '',
  primeiraRolagem: true, pendente: false, byId: new Map(),
  baseline: lsGet('gp_base') !== '0', arrastar: lsGet('gp_arr') === '1',
};

// ------------------------------------------------------------------ API / toasts
async function api(metodo, url, corpo) {
  const r = await fetch(url, {
    method: metodo,
    headers: { 'Content-Type': 'application/json', 'X-Usuario': encodeURIComponent(S.usuario || 'anônimo') },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  if (!r.ok) {
    let msg = r.statusText;
    try {
      const j = await r.json();
      msg = typeof j.detail === 'string' ? j.detail : (j.detail || []).map(d => d.msg).join('; ');
    } catch { /* corpo vazio */ }
    throw new Error(msg);
  }
  return r.json();
}
function toast(msg, erro = false, ms = 4200) {
  const el = document.createElement('div');
  el.className = 'toast' + (erro ? ' err' : '');
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), erro ? ms + 2500 : ms);
}
async function tentar(fn) {
  try { return await fn(); } catch (e) { toast(e.message || String(e), true); await carregar(); }
}

let timerRecarga = null;
function agendarRecarga() { clearTimeout(timerRecarga); timerRecarga = setTimeout(carregar, 120); }

async function carregar() {
  S.dados = await api('GET', '/api/gantt-data');
  S.byId = new Map(S.dados.tarefas.map(t => [t.id, t]));
  S.exc = null;
  if (S.view === 'dashboard') S.dash = await api('GET', '/api/dashboard');
  if (S.view === 'recursos') { S.rec = await api('GET', '/api/recursos'); S.agenda = await api('GET', '/api/recursos/agenda?dias=42' + (S.agendaIni ? `&inicio=${S.agendaIni}` : '')); }
  if (S.view === 'historico') S.hist = await api('GET', '/api/historico' + (S.filtros.projeto ? `?projeto_id=${S.filtros.projeto}` : ''));
  atualizarAlertas();
  if (editandoInline()) { S.pendente = true; return; }
  render();
}
const editandoInline = () => !!document.activeElement?.closest?.('.tbl td.ed');

// ------------------------------------------------------------------ filtros
/** Dia com trabalho segundo o calendário do usuário (exceção vence a semana). */
function ehUtil(iso) {
  const c = S.dados.calendario;
  if (!S.exc) S.exc = new Map(c.excecoes.map(e => [e.data, e.util]));
  if (S.exc.has(iso)) return S.exc.get(iso);
  return c.dias_semana.includes((D(iso).getUTCDay() + 6) % 7);
}
const projeto = id => S.dados.projetos.find(p => p.id === id);
function temFiltro() { const f = S.filtros; return !!(f.resp || f.status || f.prazo || f.q); }

function filtradas() {
  const f = S.filtros, hoje = S.dados.hoje;
  return S.dados.tarefas.filter(t => {
    if (f.projeto && t.projeto_id != f.projeto) return false;
    if (f.resp && t.responsavel !== f.resp && !t.alocacoes.some(a => a.nome === f.resp)) return false;
    if (f.status && t.status !== f.status) return false;
    if (f.q && !t.nome.toLowerCase().includes(f.q.toLowerCase())) return false;
    if (f.prazo) {
      if (t.percentual >= 100) return false;
      if (f.prazo === 'atrasadas' && !(t.data_fim < hoje)) return false;
      if ((f.prazo === '7' || f.prazo === '30') && !(t.data_fim >= hoje && t.data_fim <= somaDias(hoje, +f.prazo))) return false;
    }
    return true;
  });
}

/** Linhas visíveis: cabeçalho de projeto + tarefas (respeitando filtros e recolhimento). */
function linhas() {
  const fl = filtradas(), rows = [];
  const oculta = t => {
    for (let p = t.pai_id; p; p = S.byId.get(p)?.pai_id) if (S.colapsados.has(p)) return true;
    return false;
  };
  for (const p of S.dados.projetos) {
    if (S.filtros.projeto && p.id != S.filtros.projeto) continue;
    const ts = fl.filter(t => t.projeto_id === p.id && !oculta(t));
    if (temFiltro() && !ts.length) continue;
    rows.push({ tipo: 'proj', p });
    ts.forEach(t => rows.push({ tipo: 't', t }));
  }
  return rows;
}

function responsaveis() {
  const s = new Set();
  S.dados.tarefas.forEach(t => { if (t.responsavel) s.add(t.responsavel); t.alocacoes.forEach(a => s.add(a.nome)); });
  S.dados.recursos.forEach(r => s.add(r.nome));
  return [...s].sort((a, b) => a.localeCompare(b, 'pt'));
}

function barraFiltros(extra = '') {
  const f = S.filtros;
  const opt = (v, t, sel) => `<option value="${esc(v)}"${String(sel) === String(v) ? ' selected' : ''}>${esc(t)}</option>`;
  return `<div class="filters" id="filtros">
    <select data-f="projeto" title="Projeto">${opt('', 'Todos os projetos', f.projeto)}${S.dados.projetos.map(p => opt(p.id, p.nome, f.projeto)).join('')}</select>
    <select data-f="resp" title="Responsável">${opt('', 'Todos os responsáveis', f.resp)}${responsaveis().map(r => opt(r, r, f.resp)).join('')}</select>
    <select data-f="status" title="Status">${opt('', 'Qualquer status', f.status)}${Object.entries(ST_TXT).map(([k, v]) => opt(k, v, f.status)).join('')}</select>
    <select data-f="prazo" title="Prazo">${opt('', 'Qualquer prazo', f.prazo)}${opt('atrasadas', 'Atrasadas', f.prazo)}${opt('7', 'Vencem em 7 dias', f.prazo)}${opt('30', 'Vencem em 30 dias', f.prazo)}</select>
    <input type="search" data-f="q" placeholder="Buscar tarefa…" value="${esc(f.q)}">
    ${temFiltro() ? '<button class="btn sm" id="limpar">Limpar</button>' : ''}
    <span class="spacer"></span>${extra}</div>`;
}
function filtrosCelular() {
  const f = $('#filtros'); if (!f || $('#btn-filtros')) return;
  const b = document.createElement('button'); b.className = 'btn' + (temFiltro() ? ' on' : ''); b.id = 'btn-filtros'; b.textContent = '☰ Filtros';
  b.onclick = () => f.classList.toggle('fx-open'); f.prepend(b);
}
function ligarFiltros() {
  filtrosCelular();
  $$('#filtros [data-f]').forEach(el => {
    el.addEventListener(el.tagName === 'INPUT' ? 'input' : 'change', () => {
      S.filtros[el.dataset.f] = el.value;
      if (el.dataset.f === 'q') { clearTimeout(ligarFiltros.t); ligarFiltros.t = setTimeout(() => renderPreservando(el), 180); return; }
      if (el.dataset.f === 'projeto' && S.view === 'historico') return carregar();
      render(); atualizarExport();
    });
  });
  $('#limpar')?.addEventListener('click', () => { Object.assign(S.filtros, { resp: '', status: '', prazo: '', q: '' }); render(); });
}
function renderPreservando(el) {
  const pos = el.selectionStart; render();
  const novo = $('#filtros [data-f=q]'); if (novo) { novo.focus(); novo.setSelectionRange(pos, pos); }
}

// ------------------------------------------------------------------ render geral
function render() {
  S.pendente = false;
  $$('#tabs .tab').forEach(b => b.classList.toggle('on', b.dataset.view === S.view));
  const main = $('#main');
  if (!S.dados.projetos.length && S.view !== 'recursos') {
    main.innerHTML = `<div class="hero card"><h2>Nenhum projeto ainda</h2>
      <p class="muted">Crie seu primeiro projeto ou carregue um cronograma de exemplo para conhecer o sistema.</p>
      <p><button class="btn primary" id="h-novo">+ Novo projeto</button> <button class="btn" id="h-demo">Carregar dados de exemplo</button></p></div>`;
    $('#h-novo').onclick = () => abrirProjeto();
    $('#h-demo').onclick = () => tentar(async () => { await api('POST', '/api/demo'); await carregar(); toast('Exemplo carregado.'); });
    atualizarExport(); return;
  }
  ({ dashboard: renderDashboard, gantt: renderGantt, lista: renderLista, kanban: renderKanban, recursos: renderRecursos, historico: renderHistorico }[S.view] || renderDashboard)();
  atualizarExport();
}

function acaoBotoes(quais) {
  const b = {
    proj: '<button class="btn" data-a="proj">+ Projeto</button>',
    tarefa: '<button class="btn primary" data-a="tarefa">+ Tarefa</button>',
    marco: '<button class="btn" data-a="marco">+ Marco</button>',
  };
  return quais.map(q => b[q]).join(' ');
}
function ligarAcoes() {
  const alvo = () => +S.filtros.projeto || S.dados.projetos[0]?.id;
  $$('[data-a]').forEach(el => el.addEventListener('click', () => {
    if (el.dataset.a === 'proj') abrirProjeto();
    else if (!alvo()) toast('Crie um projeto primeiro.', true);
    else abrirTarefa(null, { projeto_id: alvo(), marco: el.dataset.a === 'marco' });
  }));
}

// ------------------------------------------------------------------ Dashboard
function pillStatus(s) { return `<span class="pill ${s}">${ST_TXT[s] || s}</span>`; }

function renderDashboard() {
  const d = S.dash, r = d.resumo;
  const kpi = (v, l, cls = '') => `<div class="card kpi ${cls}"><div class="v">${v}</div><div class="l">${l}</div></div>`;
  const maxPico = Math.max(150, ...d.carga.map(p => Math.max(p.pico_pct, p.capacidade))) * 1.05;
  $('#main').innerHTML = `
    <div class="filters"><h2 style="margin:0;font-size:18px">Visão geral</h2><span class="spacer"></span><button class="btn ghost" id="db-demo" title="Três obras de montagem de transformador que dividem uma equipe e um caminhão">Carregar exemplo de obras</button>${acaoBotoes(['proj'])}</div>
    <div class="grid kpis">
      ${kpi(r.projetos, 'Projetos')}${kpi(r.tarefas, 'Tarefas')}${kpi(r.progresso_geral + '%', 'Progresso geral')}
      ${kpi(r.concluidas, 'Concluídas')}${kpi(r.em_andamento, 'Em andamento')}
      ${kpi(r.atrasadas, 'Atrasadas', r.atrasadas ? 'bad' : '')}${kpi(r.criticas_abertas, 'Críticas em aberto')}
    </div>
    <div class="grid cols-2">
      <div class="card"><h3>Progresso por projeto</h3>${d.projetos.map(p => `
        <div class="barrow" data-proj="${p.id}" style="cursor:pointer">
          <div><b>${esc(p.nome)}</b><div class="small muted">${esc(p.cliente || '')} · ${brLongo(p.inicio_real) || '—'} → ${brLongo(p.fim_calculado) || '—'}${p.desvio_dias > 0 ? ` · <span style="color:var(--st-atrasado)">+${p.desvio_dias}d vs. previsto</span>` : ''}</div></div>
          <div class="track" title="${p.progresso}%"><div class="fill" style="width:${p.progresso}%"></div></div>
          <div style="text-align:right"><b class="num">${p.progresso}%</b><br>${pillStatus(p.status)}</div>
        </div>`).join('') || '<div class="empty">Sem projetos.</div>'}</div>
      <div class="card"><h3>Tarefas atrasadas (${r.atrasadas})</h3>${d.atrasadas.length ? `<ul class="list-plain">${d.atrasadas.map(t => `
        <li data-tid="${t.id}"><span><b>${esc(t.nome)}</b> ${t.critica ? '<span class="crit-tag">CRÍTICA</span>' : ''}<div class="small muted">${esc(t.projeto)} · ${esc(t.responsavel || 'sem responsável')} · ${t.percentual}%</div></span>
        <span class="pill atrasado">${t.atraso_dias}d</span></li>`).join('')}</ul>` : '<div class="empty">Nenhuma tarefa atrasada. 🎉</div>'}</div>
      <div class="card"><h3>Próximos marcos</h3>${d.proximos_marcos.length ? `<ul class="list-plain">${d.proximos_marcos.map(m => `
        <li data-tid="${m.id}"><span>◆ <b>${esc(m.nome)}</b><div class="small muted">${esc(m.projeto)} · ${brLongo(m.data)}</div></span>
        <span class="pill ${m.dias < 0 ? 'atrasado' : m.dias <= 7 ? 'warn' : 'planejado'}">${m.dias < 0 ? `${-m.dias}d atrás` : m.dias === 0 ? 'hoje' : `em ${m.dias}d`}</span></li>`).join('')}</ul>` : '<div class="empty">Nenhum marco nos próximos 90 dias.</div>'}
        ${d.vencendo.length ? `<h3 style="margin-top:14px">Vencem em 7 dias (${d.vencendo.length})</h3><ul class="list-plain">${d.vencendo.map(t => `
        <li data-tid="${t.id}"><span>${esc(t.nome)}<div class="small muted">${esc(t.projeto)} · ${esc(t.responsavel || '—')}</div></span><span class="pill planejado">${t.dias_restantes === 0 ? 'hoje' : `em ${t.dias_restantes}d`}</span></li>`).join('')}</ul>` : ''}</div>
      <div class="card"><h3>Carga por recurso (pessoas, equipes, equipamentos)</h3>${d.carga.length ? d.carga.map(p => `
        <div class="barrow" style="grid-template-columns:minmax(90px,1fr) 3fr auto">
          <div><b>${esc(p.nome)}</b><div class="small muted">${p.tarefas_abertas} tarefa(s) · ${p.dias_pessoa} dias-pessoa</div></div>
          <div class="track" title="Pico ${p.pico_pct}% de ${p.capacidade}% disponíveis"><div class="fill ${p.pico_pct > p.capacidade ? 'over' : ''}" style="width:${Math.min(100, p.pico_pct / maxPico * 100)}%"></div><div class="cap-tick" style="left:${p.capacidade / maxPico * 100}%" title="Capacidade ${p.capacidade}%"></div></div>
          <div style="text-align:right" class="num">${p.pico_pct}%${p.dias_sobrecarga ? `<br><span class="pill warn">⚠ ${p.dias_sobrecarga}d sobrecarga</span>` : ''}</div>
        </div>`).join('') + '<div class="small muted" style="margin-top:6px">Barra = pico de alocação; traço = capacidade.</div>' : '<div class="empty">Atribua responsáveis ou recursos às tarefas.</div>'}</div>
    </div>`;
  ligarAcoes();
  $('#db-demo').onclick = () => tentar(async () => { await api('POST', '/api/demo'); await carregar(); toast('Exemplo de obras carregado. Veja a aba Recursos.'); });
  $$('[data-tid]').forEach(el => el.onclick = () => abrirTarefa(+el.dataset.tid));
  $$('[data-proj]').forEach(el => el.onclick = () => { S.filtros.projeto = el.dataset.proj; mudarView('gantt'); });
}

// ------------------------------------------------------------------ Gantt
function renderGantt() {
  const rows = linhas(), ROW = 34, hoje = S.dados.hoje;
  const Z = { dia: 30, semana: 11, mes: 3.2 }[S.zoom];
  const antes = $('.g-scroll');
  const pos = antes ? [antes.scrollLeft, antes.scrollTop] : null;

  let ini = hoje, fim = hoje;
  rows.forEach(r => {
    const a = r.tipo === 't' ? r.t.data_inicio : r.p.inicio_real, b = r.tipo === 't' ? r.t.data_fim : r.p.fim_calculado;
    if (a && a < ini) ini = a;
    if (b && b > fim) fim = b;
  });
  const temBase = rows.some(r => r.tipo === 't' && r.t.base_inicio);
  const verBase = S.baseline && temBase;
  if (verBase) rows.forEach(r => { if (r.tipo === 't' && r.t.base_inicio) { if (r.t.base_inicio < ini) ini = r.t.base_inicio; if (r.t.base_fim > fim) fim = r.t.base_fim; } });
  ini = segunda(somaDias(ini, -4)); fim = somaDias(fim, 24);
  // tabela à esquerda, como no MS Project: mais colunas conforme a largura da tela (celular em pé = só o nome)
  const largura = document.documentElement.clientWidth;
  const modo = largura >= 1100 ? 'full' : largura >= 720 ? 'mid' : 'min';
  const todas = {
    dur: ['Dur.', 46, t => t.marco ? '◆' : t.duracao + 'd'], ini: ['Início', 66, t => br(t.data_inicio)], fim: ['Término', 66, t => br(t.data_fim)],
    pct: ['%', 38, t => t.percentual + '%'], rec: ['Recursos', 120, t => t.alocacoes.length ? t.alocacoes.map(x => x.nome).join(', ') : (t.responsavel || '')],
    var: ['Var.', 46, t => t.var_fim === null || t.var_fim === undefined ? '' : (t.var_fim > 0 ? `<b style="color:var(--st-atrasado)">+${t.var_fim}d</b>` : t.var_fim < 0 ? `<b style="color:var(--st-concluido)">${t.var_fim}d</b>` : '0')],
  };
  const quais = { full: ['dur', 'ini', 'fim', 'pct', 'rec'], mid: ['dur', 'fim', 'pct'], min: [] }[modo].concat(verBase && modo !== 'min' ? ['var'] : []);
  const cols = quais.map(k => todas[k]);
  const nomeW = modo === 'full' ? 250 : modo === 'mid' ? 200 : (largura < 640 ? 170 : 220);
  const LW = nomeW + cols.reduce((s, c) => s + c[1], 0);
  const nDias = diasEntre(ini, fim) + 1, W = Math.max(Math.ceil(nDias * Z) + 240, document.documentElement.clientWidth - 32 - LW), H = Math.max(1, rows.length) * ROW;
  const x = iso => diasEntre(ini, iso) * Z;

  // cabeçalho
  let head = '', mesIni = 0, mesRot = '';
  for (let i = 0; i <= nDias; i++) {
    const iso = i < nDias ? somaDias(ini, i) : null, d = iso ? D(iso) : null;
    const rot = d ? `${MESES[d.getUTCMonth()]}/${String(d.getUTCFullYear()).slice(2)}` : '';
    if (rot !== mesRot) {
      if (mesRot) head += `<div class="m" style="left:${mesIni * Z}px;width:${(i - mesIni) * Z}px">${mesRot}</div>`;
      mesIni = i; mesRot = rot;
    }
    if (!d) break;
    const we = !ehUtil(iso);
    if (S.zoom === 'dia') head += `<div class="d ${we ? 'we' : ''} ${iso === hoje ? 'hoje' : ''}" style="left:${i * Z}px;width:${Z}px" title="${brLongo(iso)}">${d.getUTCDate()}</div>`;
    else if (S.zoom === 'semana' && d.getUTCDay() === 1) head += `<div class="d" style="left:${i * Z}px;width:${7 * Z}px">${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}</div>`;
  }

  // corpo SVG
  let g = '', sombras = '';
  if (Z >= 8) for (let i = 0; i < nDias; i++) {
    const iso = somaDias(ini, i);
    if (!ehUtil(iso)) sombras += `<rect x="${i * Z}" y="0" width="${Z}" height="${H}" fill="var(--shade)"/>`;
  }
  let linhasH = '';
  const pos_ = new Map();  // id -> geometria
  rows.forEach((r, i) => {
    const y = i * ROW;
    linhasH += `M0 ${y + ROW - .5}H${W}`;
    if (r.tipo === 'proj') {
      const p = r.p;
      g += `<rect x="0" y="${y}" width="${W}" height="${ROW}" fill="var(--shade)"/>`;
      if (p.inicio_real) {
        const x1 = x(p.inicio_real), x2 = x(p.fim_calculado) + Z;
        g += `<rect x="${x1}" y="${y + 12}" width="${Math.max(4, x2 - x1)}" height="10" rx="5" fill="var(--text)" opacity=".18"/>
              <rect x="${x1}" y="${y + 12}" width="${Math.max(4, (x2 - x1) * p.progresso / 100)}" height="10" rx="5" fill="var(--accent)"/>
              <text x="${x2 + 8}" y="${y + 21}">${p.progresso}%</text>`;
      }
      if (p.data_fim_prevista) {
        const xp = x(p.data_fim_prevista) + Z;
        g += `<line x1="${xp}" x2="${xp}" y1="${y + 5}" y2="${y + ROW - 5}" stroke="var(--st-atrasado)" stroke-width="2"><title>Fim previsto: ${brLongo(p.data_fim_prevista)}</title></line>`;
      }
      return;
    }
    const t = r.t, yc = y + ROW / 2;
    if (verBase && t.base_inicio && !t.marco) {
      const xb = x(t.base_inicio), wb = Math.max(4, (diasEntre(t.base_inicio, t.base_fim) + 1) * Z);
      g += `<rect class="base-bar" x="${xb}" y="${y + ROW - 7}" width="${wb}" height="4" rx="2"><title>Linha de base: ${brLongo(t.base_inicio)} → ${brLongo(t.base_fim)}</title></rect>`;
    }
    const tip = `${t.wbs} ${t.nome}\n${brLongo(t.data_inicio)} → ${brLongo(t.data_fim)} (${t.duracao} dias úteis${t.horas ? ' · ' + t.horas + ' h' : ''})\n${t.percentual}% · ${ST_TXT[t.status]}${t.responsavel ? '\nResp.: ' + t.responsavel : ''}\nFolga: ${t.folga ?? '—'} dia(s)${t.critica ? ' — CAMINHO CRÍTICO' : ''}`;
    const crit = S.critico && t.critica ? ' crit' : '';
    if (t.resumo) {
      const x1 = x(t.data_inicio), x2 = x(t.data_fim) + Z;
      g += `<g data-id="${t.id}" style="cursor:pointer"><title>${esc(tip)}</title>
        <rect class="sum-bar" x="${x1}" y="${y + 10}" width="${Math.max(4, x2 - x1)}" height="8" rx="1"/>
        <polygon class="sum-bar" points="${x1},${y + 18} ${x1 + 7},${y + 18} ${x1},${y + 25}"/><polygon class="sum-bar" points="${x2},${y + 18} ${x2 - 7},${y + 18} ${x2},${y + 25}"/>
        <rect x="${x1}" y="${y + 10}" width="${Math.max(4, (x2 - x1) * t.percentual / 100)}" height="8" fill="var(--accent)"/></g>
        <text x="${x2 + 8}" y="${y + 20}">${t.percentual}%</text>`;
      pos_.set(t.id, { xi: x1, xf: x2, yc });
    } else if (t.marco) {
      const cx = x(t.data_fim) + Z / 2;
      g += `<g class="bar-g" data-id="${t.id}" data-tipo="marco"><title>${esc(tip)}</title>
        <polygon class="bar ${t.status}${crit}" points="${cx},${yc - 10} ${cx + 10},${yc} ${cx},${yc + 10} ${cx - 10},${yc}"/></g>
        <text x="${cx + 16}" y="${yc + 4}">${esc(t.nome)}</text>`;
      pos_.set(t.id, { xi: cx - 10, xf: cx + 10, yc });
    } else {
      const x1 = x(t.data_inicio), w = Math.max(4, (diasEntre(t.data_inicio, t.data_fim) + 1) * Z);
      g += `<g class="bar-g" data-id="${t.id}" data-tipo="tarefa" data-x="${x1}" data-w="${w}"><title>${esc(tip)}</title>
        <rect class="bar ${t.status}${crit}" x="${x1}" y="${y + 7}" width="${w}" height="${ROW - 14}" rx="4"/>
        <rect class="prog" x="${x1}" y="${y + 7}" width="${w * t.percentual / 100}" height="${ROW - 14}" rx="4"/>
        <rect class="handle" x="${x1 + w - 6}" y="${y + 7}" width="8" height="${ROW - 14}"/></g>
        <text x="${x1 + w + 8}" y="${yc + 4}">${esc(t.nome)}${t.percentual ? ` · ${t.percentual}%` : ''}</text>`;
      pos_.set(t.id, { xi: x1, xf: x1 + w, yc });
    }
  });

  // dependências (FS)
  let deps = '';
  S.dados.ligacoes.forEach(l => {
    const a = pos_.get(l.de), b = pos_.get(l.para);
    if (!a || !b) return;
    const ta = S.byId.get(l.de), tb = S.byId.get(l.para);
    const c = S.critico && ta.critica && tb.critica ? ' crit' : '';
    const x1 = a.xf, y1 = a.yc, x2 = b.xi, y2 = b.yc, dir = y2 > y1 ? 1 : -1;
    const d = x2 >= x1 + 14
      ? `M${x1} ${y1}H${x1 + 7}V${y2}H${x2 - 1}`
      : `M${x1} ${y1}H${x1 + 7}V${y1 + dir * ROW / 2}H${x2 - 8}V${y2}H${x2 - 1}`;
    deps += `<path class="dep${c}" d="${d}"/><polygon class="dep-arrow${c}" points="${x2},${y2} ${x2 - 6},${y2 - 3.5} ${x2 - 6},${y2 + 3.5}"/>`;
  });
  const xh = x(hoje) + (Z >= 12 ? Z / 2 : 0);
  const hojeSvg = `<line class="today-line" x1="${xh}" x2="${xh}" y1="0" y2="${H}"/>`;

  const left = rows.map(r => r.tipo === 'proj'
    ? `<div class="g-lrow res" data-proj="${r.p.id}" title="Editar projeto"><span class="n">▣ ${esc(r.p.nome)}</span>${pillStatus(r.p.status)}</div>`
    : `<div class="g-lrow ${r.t.resumo ? 'res' : ''}" data-id="${r.t.id}" style="padding-left:${8 + r.t.nivel * 16}px">
        ${r.t.resumo ? `<span class="caret" data-caret="${r.t.id}">${S.colapsados.has(r.t.id) ? '▸' : '▾'}</span>` : '<span style="width:16px"></span>'}
        <span class="w">${r.t.wbs}</span><span class="n" title="${esc(r.t.nome)}">${r.t.marco ? '◆ ' : ''}${esc(r.t.nome)}</span>${r.t.sobrecarga ? '<span title="Recurso sobrecarregado">⚠</span>' : ''}${S.critico && r.t.critica ? '<span class="crit-tag" title="Caminho crítico">CR</span>' : ''}${cols.map(c => `<span class="c" style="width:${c[1]}px">${c[2](r.t)}</span>`).join('')}</div>`).join('');

  $('#main').innerHTML = barraFiltros(`
      <div class="seg" id="zoom">${['dia', 'semana', 'mes'].map(z => `<button data-z="${z}" class="${S.zoom === z ? 'on' : ''}">${{ dia: 'Dia', semana: 'Semana', mes: 'Mês' }[z]}</button>`).join('')}</div>
      <button class="btn ${S.critico ? 'on' : ''}" id="tg-crit" title="Destacar o caminho crítico">Caminho crítico</button>
      <button class="btn ${verBase ? 'on' : ''}" id="tg-base" title="${temBase ? 'Mostrar/ocultar a linha de base (barra cinza)' : 'Ainda não há linha de base. Selecione um projeto e use “Salvar linha de base”.'}">Linha de base</button>
      ${S.filtros.projeto ? '<button class="btn" id="salvar-base" title="Congela as datas atuais como o planejado original, para comparar com o realizado">📌 Salvar base</button>' : ''}
      ${S.filtros.projeto && temBase ? '<button class="btn" id="limpar-base">Limpar base</button>' : ''}
      ${window.matchMedia('(pointer:coarse)').matches ? `<button class="btn ${S.arrastar ? 'on' : ''}" id="tg-arr" title="Liga o arrasto das barras com o dedo (desligado, o dedo rola o gráfico)">✋ Mover</button>` : ''}
      ${S.filtros.projeto ? '<button class="btn" id="compactar" title="Puxa as tarefas com predecessoras para o mais cedo possível">Compactar (ASAP)</button>' : ''}
      <button class="btn" id="hoje-btn">Hoje</button>${acaoBotoes(['marco', 'tarefa', 'proj'])}`) + `
    <div class="g-scroll" style="--left-w:${LW}px;--tl-w:${W}px"><div class="g-grid">
      <div class="g-corner"><span style="flex:1;padding-left:8px">Tarefa</span>${cols.map(c => `<span class="c" style="width:${c[1]}px">${c[0]}</span>`).join('')}</div>
      <div class="g-head" style="width:${W}px"><div style="position:relative;width:${W}px;height:46px">${head}</div></div>
      <div class="g-left">${left || ''}</div>
      <svg class="g-svg ${(!window.matchMedia('(pointer:coarse)').matches || S.arrastar) ? 'drag-on' : ''}" id="svg" width="${W}" height="${H}">${sombras}<path d="${linhasH}" stroke="var(--line-soft)" fill="none"/>${hojeSvg}${deps}${g}
        <text class="today-tag" x="${xh + 4}" y="11">hoje</text></svg>
    </div></div>
    <div class="legend"><span><i style="background:var(--st-concluido)"></i>Concluído</span><span><i style="background:var(--st-andamento)"></i>Em andamento</span><span><i style="background:var(--st-atrasado)"></i>Atrasado</span><span><i style="background:var(--st-planejado)"></i>Planejado</span>
      <span><i style="border:2.5px solid var(--crit);background:none"></i>Caminho crítico</span><span>◆ Marco</span><span><i style="background:var(--st-atrasado);width:3px"></i>Fim previsto do projeto</span>${verBase ? '<span><i style="background:var(--base);height:5px;margin-top:4px"></i>Linha de base</span>' : ''}
      <span class="muted">Arraste a barra para mover · borda direita para mudar a duração · a linha tracejada é hoje</span></div>`;
  ligarFiltros(); ligarAcoes();
  $$('#zoom button').forEach(b => b.onclick = () => { S.zoom = b.dataset.z; lsSet('gp_zoom', S.zoom); S.primeiraRolagem = true; render(); });
  $('#tg-crit').onclick = () => { S.critico = !S.critico; render(); };
  $('#tg-base').onclick = () => { if (!temBase) return toast('Ainda não há linha de base. Selecione um projeto e toque em “Salvar base”.', true); S.baseline = !S.baseline; lsSet('gp_base', S.baseline ? '1' : '0'); render(); };
  $('#tg-arr')?.addEventListener('click', () => { S.arrastar = !S.arrastar; lsSet('gp_arr', S.arrastar ? '1' : '0'); render(); });
  $('#salvar-base')?.addEventListener('click', () => confirm(temBase ? 'Substituir a linha de base atual pelas datas de hoje?' : 'Salvar as datas atuais como linha de base (planejado original)?') &&
    tentar(async () => { const r = await api('POST', `/api/projetos/${S.filtros.projeto}/baseline`); S.baseline = true; lsSet('gp_base', '1'); await carregar(); toast(`Linha de base salva (${r.tarefas} tarefas).`); }));
  $('#limpar-base')?.addEventListener('click', () => confirm('Remover a linha de base deste projeto?') &&
    tentar(async () => { await api('DELETE', `/api/projetos/${S.filtros.projeto}/baseline`); await carregar(); toast('Linha de base removida.'); }));
  $('#compactar')?.addEventListener('click', () => confirm('Puxar as tarefas com predecessoras para o mais cedo possível? (Tarefas sem predecessoras não mudam.)') &&
    tentar(async () => { const r = await api('POST', `/api/projetos/${S.filtros.projeto}/compactar`); toast(`${r.afetadas.length} tarefa(s) reagendada(s).`); await carregar(); }));
  const sc = $('.g-scroll');
  const irHoje = () => { sc.scrollLeft = W + LW <= sc.clientWidth + 40 ? 0 : Math.max(0, xh - 180); };
  $('#hoje-btn').onclick = irHoje;
  if (pos && !S.primeiraRolagem) { sc.scrollLeft = pos[0]; sc.scrollTop = pos[1]; } else { irHoje(); S.primeiraRolagem = false; }
  $$('.g-lrow').forEach(el => el.onclick = e => {
    if (e.target.dataset.caret) { const id = +e.target.dataset.caret; S.colapsados.has(id) ? S.colapsados.delete(id) : S.colapsados.add(id); return render(); }
    el.dataset.proj ? abrirProjeto(+el.dataset.proj) : abrirTarefa(+el.dataset.id);
  });
  $$('#svg g[data-id]:not(.bar-g)').forEach(el => el.onclick = () => abrirTarefa(+el.dataset.id));
  ligarArraste($('#svg'), Z);
}

function ligarArraste(svg, Z) {
  let est = null, tip = null;
  const dicaTxt = (t, ini, fim) => `${brLongo(ini)} → ${brLongo(fim)}`;
  svg.addEventListener('pointerdown', e => {
    const g = e.target.closest('.bar-g'); if (!g || e.button) return;
    const t = S.byId.get(+g.dataset.id), modo = e.target.classList.contains('handle') ? 'resize' : 'move';
    est = { g, t, modo, x0: e.clientX, n: 0, w0: +g.dataset.w, rect: g.querySelector('rect.bar'), prog: g.querySelector('rect.prog'), hand: g.querySelector('.handle') };
    svg.setPointerCapture(e.pointerId); g.classList.add('dragging');
  });
  svg.addEventListener('pointermove', e => {
    if (!est) return;
    let n = Math.round((e.clientX - est.x0) / Z);
    const { t } = est;
    if (est.modo === 'resize') {
      n = Math.max(n, -diasEntre(t.data_inicio, t.data_fim));
      const w = est.w0 + n * Z;
      est.rect.setAttribute('width', w); est.prog?.setAttribute('width', w * t.percentual / 100); est.hand?.setAttribute('x', +est.g.dataset.x + w - 6);
    } else est.g.setAttribute('transform', `translate(${n * Z},0)`);
    est.n = n;
    if (!tip) { tip = document.createElement('div'); tip.className = 'drag-tip'; document.body.append(tip); }
    tip.style.left = e.clientX + 14 + 'px'; tip.style.top = e.clientY + 14 + 'px';
    tip.textContent = est.modo === 'resize' ? dicaTxt(t, t.data_inicio, somaDias(t.data_fim, n)) : dicaTxt(t, somaDias(t.data_inicio, n), somaDias(t.data_fim, n));
  });
  const fim = async e => {
    if (!est) return;
    const { t, modo, n, g } = est; est = null; tip?.remove(); tip = null; g.classList.remove('dragging');
    if (n === 0) { if (e.type === 'pointerup') abrirTarefa(t.id); return; }
    if (e.type === 'pointercancel') return render();
    await tentar(async () => {
      const r = await api('PATCH', `/api/tarefas/${t.id}`, modo === 'move' ? { data_inicio: somaDias(t.data_inicio, n) } : { data_fim: somaDias(t.data_fim, n) });
      if (r.ajustada_por_dependencia) toast('Data ajustada: a tarefa não pode começar antes do fim das predecessoras.');
      else if (r.afetadas.length) toast(`${r.afetadas.length} tarefa(s) dependente(s) reagendada(s).`);
      await carregar();
    });
  };
  svg.addEventListener('pointerup', fim); svg.addEventListener('pointercancel', fim);
}

// ------------------------------------------------------------------ Lista (planilha editável)
const predTxt = t => t.predecessoras.map(p => (S.byId.get(p.predecessora_id)?.wbs || '?') + (p.lag ? (p.lag > 0 ? '+' : '') + p.lag + 'd' : '')).join(', ');

function renderLista() {
  const rows = linhas();
  const th = ['EDT', 'Tarefa', 'Início', 'Fim', 'Dur.', '%', 'Horas (real/prev.)', 'Var. fim', 'Responsável', 'Prioridade', 'Status', 'Predecessoras', ''];
  const body = rows.map(r => {
    if (r.tipo === 'proj') return `<tr class="res"><td colspan="${th.length}"><b>▣ ${esc(r.p.nome)}</b> <span class="muted small">${esc(r.p.cliente || '')} · ${r.p.progresso}% · ${pillStatus(r.p.status).replace('pill', 'pill')}</span>
      <button class="btn sm ghost" data-editproj="${r.p.id}">editar</button> <button class="btn sm ghost" data-novatarefa="${r.p.id}">+ tarefa</button></td></tr>`;
    const t = r.t, ed = (campo, txt, extra = '') => `<td class="ed ${extra}" data-id="${t.id}" data-campo="${campo}">${txt}</td>`;
    const lock = t.resumo;
    return `<tr class="${t.resumo ? 'res' : ''} ${t.status === 'atrasado' ? 'late' : ''}" data-id="${t.id}">
      <td class="muted">${t.wbs}</td>
      <td style="padding-left:${8 + t.nivel * 18}px">${t.resumo ? `<span class="caret" data-caret="${t.id}">${S.colapsados.has(t.id) ? '▸' : '▾'}</span>` : '<span class="caret"></span>'}<span class="ed" data-id="${t.id}" data-campo="nome" style="cursor:text">${t.marco ? '◆ ' : ''}<span class="name" title="${esc(t.nome)}">${esc(t.nome)}</span></span>
        ${t.critica && S.critico ? '<span class="crit-tag" title="Caminho crítico (folga 0)"> CR</span>' : ''}${t.sobrecarga ? ' <span title="Recurso sobrecarregado">⚠</span>' : ''}</td>
      ${lock ? `<td>${br(t.data_inicio)}</td><td>${br(t.data_fim)}</td><td class="num">${t.duracao}</td><td class="num">${t.percentual}%</td>`
        : ed('data_inicio', br(t.data_inicio)) + (t.marco ? `<td>—</td><td class="num">marco</td>` : ed('data_fim', br(t.data_fim)) + ed('duracao', t.duracao, 'num')) + ed('percentual', t.percentual + '%', 'num')}
      <td class="num small" title="Horas apontadas / horas previstas pela jornada">${t.horas_realizadas || 0}/${t.horas ?? 0} h</td><td class="num small">${t.var_fim === null || t.var_fim === undefined ? '—' : (t.var_fim > 0 ? `<b style="color:var(--st-atrasado)">+${t.var_fim}d</b>` : t.var_fim < 0 ? `<b style="color:var(--st-concluido)">${t.var_fim}d</b>` : '0')}</td>
      ${ed('responsavel', esc(t.responsavel || '—'))}${ed('prioridade', `<span class="prio-${t.prioridade}">${PRIO_TXT[t.prioridade]}</span>`)}
      <td class="${lock ? '' : 'ed'}" data-id="${t.id}" data-campo="status">${pillStatus(t.status)}${t.atraso_dias ? ` <span class="small muted">${t.atraso_dias}d</span>` : ''}</td>
      <td class="muted small">${esc(predTxt(t))}</td>
      <td class="acts"><button class="icon-btn" data-mv="cima" data-id="${t.id}" title="Subir">▲</button><button class="icon-btn" data-mv="baixo" data-id="${t.id}" title="Descer">▼</button><button class="icon-btn" data-mv="avancar" data-id="${t.id}" title="Diminuir recuo">⇤</button><button class="icon-btn" data-mv="recuar" data-id="${t.id}" title="Tornar subtarefa da anterior">⇥</button><button class="icon-btn" data-sub="${t.id}" title="Nova subtarefa">＋</button><button class="icon-btn" data-open="${t.id}" title="Detalhes, predecessoras e histórico">✎</button></td></tr>`;
  }).join('');
  $('#main').innerHTML = barraFiltros(acaoBotoes(['marco', 'tarefa', 'proj'])) + `
    <div class="tbl-wrap"><table class="tbl"><thead><tr>${th.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${body || `<tr><td colspan="${th.length}" class="empty">Nenhuma tarefa com esses filtros.</td></tr>`}</tbody></table></div>
    <p class="small muted">Clique em uma célula para editar. Datas de tarefas com predecessoras nunca ficam antes do término delas. Tarefas-resumo (em negrito) são calculadas a partir das subtarefas.</p>`;
  ligarFiltros(); ligarAcoes();
  const tb = $('.tbl tbody');
  tb.onclick = e => {
    const c = e.target.closest('[data-caret]'); if (c) { const id = +c.dataset.caret; S.colapsados.has(id) ? S.colapsados.delete(id) : S.colapsados.add(id); return render(); }
    const mv = e.target.closest('[data-mv]'); if (mv) return tentar(async () => { await api('POST', `/api/tarefas/${mv.dataset.id}/mover`, { direcao: mv.dataset.mv }); await carregar(); });
    const sub = e.target.closest('[data-sub]'); if (sub) { const t = S.byId.get(+sub.dataset.sub); return abrirTarefa(null, { projeto_id: t.projeto_id, pai_id: t.id }); }
    const op = e.target.closest('[data-open]'); if (op) return abrirTarefa(+op.dataset.open);
    const ep = e.target.closest('[data-editproj]'); if (ep) return abrirProjeto(+ep.dataset.editproj);
    const nt = e.target.closest('[data-novatarefa]'); if (nt) return abrirTarefa(null, { projeto_id: +nt.dataset.novatarefa });
    const ed = e.target.closest('.ed'); if (ed && !ed.querySelector('input,select')) editarCelula(ed);
  };
}

function editarCelula(td) {
  const t = S.byId.get(+td.dataset.id), campo = td.dataset.campo;
  if (t.resumo && !['nome', 'responsavel', 'prioridade'].includes(campo)) return;
  const antigo = td.innerHTML;
  let el;
  const sel = (opts, atual) => { el = document.createElement('select'); el.innerHTML = opts.map(([v, l]) => `<option value="${v}"${v === atual ? ' selected' : ''}>${l}</option>`).join(''); };
  if (campo === 'prioridade') sel(Object.entries(PRIO_TXT), t.prioridade);
  else if (campo === 'status') sel([['planejado', 'Planejado'], ['em_andamento', 'Em andamento'], ['concluido', 'Concluído']], t.status_base);
  else {
    el = document.createElement('input');
    el.type = { data_inicio: 'date', data_fim: 'date', duracao: 'number', percentual: 'number' }[campo] || 'text';
    el.value = campo === 'percentual' || campo === 'duracao' ? t[campo] : (t[campo] ?? '');
    if (campo === 'percentual') { el.min = 0; el.max = 100; }
    if (campo === 'duracao') el.min = 1;
    if (campo === 'responsavel') { el.setAttribute('list', 'lista-resp'); }
  }
  td.innerHTML = ''; td.append(el);
  if (campo === 'responsavel' && !$('#lista-resp')) document.body.insertAdjacentHTML('beforeend', `<datalist id="lista-resp">${responsaveis().map(r => `<option value="${esc(r)}">`).join('')}</datalist>`);
  el.focus(); el.select?.();
  let feito = false;
  const fechar = async ok => {
    if (feito) return; feito = true;
    if (!ok || String(el.value) === String(campo === 'status' ? t.status_base : (t[campo] ?? ''))) { td.innerHTML = antigo; if (S.pendente) carregar(); return; }
    let v = el.value;
    if (campo === 'duracao' || campo === 'percentual') v = Number(v);
    await tentar(async () => {
      const r = await api('PATCH', `/api/tarefas/${t.id}`, { [campo]: v });
      if (r.ajustada_por_dependencia) toast('Data ajustada por dependência.');
      await carregar();
    });
  };
  el.addEventListener('keydown', e => { if (e.key === 'Enter') fechar(true); else if (e.key === 'Escape') fechar(false); });
  el.addEventListener('blur', () => fechar(true));
  if (el.tagName === 'SELECT') el.addEventListener('change', () => fechar(true));
}

// ------------------------------------------------------------------ Kanban
function renderKanban() {
  const ts = filtradas().filter(t => !t.resumo);
  const cols = [['planejado', 'A fazer'], ['em_andamento', 'Em andamento'], ['concluido', 'Concluído']];
  $('#main').innerHTML = barraFiltros(acaoBotoes(['marco', 'tarefa'])) + `<div class="kanban">${cols.map(([k, nome]) => {
    const lista = ts.filter(t => t.status_base === k).sort((a, b) => a.data_fim.localeCompare(b.data_fim));
    return `<div class="kcol" data-col="${k}"><h4><span>${nome}</span><span class="muted">${lista.length}</span></h4>${lista.map(t => `
      <div class="kcard ${t.status}" draggable="true" data-id="${t.id}">
        <div class="t">${t.marco ? '◆ ' : ''}${esc(t.nome)}</div>
        <div class="meta"><span>${esc(projeto(t.projeto_id)?.nome || '')}</span><span>·</span><span>${esc(t.responsavel || 'sem responsável')}</span></div>
        <div class="meta" style="margin-top:4px">${t.status === 'atrasado' ? `<span class="pill atrasado">${t.atraso_dias}d de atraso</span>` : `<span>até ${br(t.data_fim)}</span>`}
          <span class="prio-${t.prioridade}">${PRIO_TXT[t.prioridade]}</span>${t.critica && S.critico ? '<span class="crit-tag">CRÍTICA</span>' : ''}${t.sobrecarga ? '<span title="Recurso sobrecarregado">⚠</span>' : ''}</div>
        ${t.marco ? '' : `<div class="mini-track"><div style="width:${t.percentual}%"></div></div>`}</div>`).join('') || '<div class="empty small">Vazio</div>'}</div>`;
  }).join('')}</div><p class="small muted">Arraste os cartões entre as colunas. Concluído = 100%; A fazer = 0%.</p>`;
  ligarFiltros(); ligarAcoes();
  $$('.kcard').forEach(c => {
    c.onclick = () => abrirTarefa(+c.dataset.id);
    c.ondragstart = e => { e.dataTransfer.setData('text/plain', c.dataset.id); e.dataTransfer.effectAllowed = 'move'; };
  });
  $$('.kcol').forEach(col => {
    col.ondragover = e => { e.preventDefault(); col.classList.add('over'); };
    col.ondragleave = () => col.classList.remove('over');
    col.ondrop = e => {
      e.preventDefault(); col.classList.remove('over');
      const id = +e.dataTransfer.getData('text/plain'), t = S.byId.get(id);
      if (!t || t.status_base === col.dataset.col) return;
      tentar(async () => { await api('PATCH', `/api/tarefas/${id}`, { status: col.dataset.col }); await carregar(); });
    };
  });
}

// ------------------------------------------------------------------ Recursos e calendário
const COR_PROJ = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#4a3aa7', '#e34948'];
const ICONE_REC = { equipamento: '🚚', equipe: '👥', pessoa: '👤' };

/** Agenda dia a dia: em qual obra cada recurso está e onde há conflito. */
function htmlAgenda() {
  const a = S.agenda; if (!a) return '';
  const idx = new Map(a.projetos.map((p, i) => [p.id, i]));
  const letra = pid => String.fromCharCode(65 + (idx.get(pid) ?? 0));
  const cor = pid => COR_PROJ[(idx.get(pid) ?? 0) % COR_PROJ.length];
  const usados = new Set(a.recursos.flatMap(r => r.celulas.flatMap(c => c.itens.map(i => i.projeto_id))));
  const head = a.dias.map(d => {
    const dt = D(d.data), dow = (dt.getUTCDay() + 6) % 7;
    return `<th class="${d.util ? '' : 'nu'} ${d.data === a.hoje ? 'hj' : ''}" title="${brLongo(d.data)}">${dt.getUTCDate()}<br><span>${'STQQSSD'[dow]}</span></th>`;
  }).join('');
  const linhas = a.recursos.map(r => `<tr><th class="ag-nome" title="${esc(r.nome)}">${ICONE_REC[r.tipo] || ''} ${esc(r.nome)}${r.dias_conflito ? ` <span class="pill warn">⚠ ${r.dias_conflito}d</span>` : ''}</th>${r.celulas.map((c, k) => {
    const d = a.dias[k], projs = [...new Set(c.itens.map(i => i.projeto_id))];
    const tip = c.itens.map(i => `${i.projeto} — ${i.tarefa} (${i.pct}%)`).join('\n') + (c.conflito ? `\nCONFLITO: ${c.total}% alocado, capacidade ${r.capacidade}%` : '');
    return `<td class="${d.util ? '' : 'nu'} ${c.conflito ? 'x' : ''}" ${tip ? `title="${esc(tip)}"` : ''}>${projs.map(p => `<span class="ag-p" style="--c:${cor(p)}">${letra(p)}</span>`).join('')}</td>`;
  }).join('')}</tr>`).join('');
  return `<div class="card" style="margin-bottom:14px"><h3>Agenda dos recursos — onde cada um está a cada dia</h3>
    <div class="filters"><button class="btn sm" data-ag="-28">◀ 4 semanas</button><button class="btn sm" data-ag="hoje">Esta semana</button><button class="btn sm" data-ag="28">4 semanas ▶</button><span class="spacer"></span><button class="btn sm primary" id="ag-nivelar" title="Simula o adiamento das tarefas da obra posterior para eliminar os conflitos; você confirma antes de gravar">Resolver conflitos…</button>
      <span class="small muted">A partir de ${brLongo(a.inicio)} · cada letra é uma obra/projeto; célula vermelha = conflito (mais alocado do que a capacidade)</span></div>
    <div class="ag-wrap"><table class="ag"><thead><tr><th class="ag-nome"></th>${head}</tr></thead><tbody>${linhas}</tbody></table></div>
    <div class="legend">${a.projetos.filter(p => usados.has(p.id)).map(p => `<span><span class="ag-p" style="--c:${cor(p.id)}">${letra(p.id)}</span> ${esc(p.nome)}</span>`).join('')}</div></div>`;
}

function renderRecursos() {
  const cargaPor = Object.fromEntries(S.rec.carga.map(c => [c.nome, c]));
  $('#main').innerHTML = htmlAgenda() + `<div class="card" id="card-horas"><h3>Horas apontadas — últimos 30 dias</h3><div class="small muted">carregando…</div></div><div class="grid cols-2">
    <div class="card"><h3>Recursos (pessoas, equipes e equipamentos)</h3>
      <table class="hist-table"><thead><tr><th>Nome</th><th>Capacidade %</th><th>Tarefas</th><th>Pico</th><th>Sobrecarga</th><th></th></tr></thead><tbody>
      ${S.rec.recursos.map(r => { const c = cargaPor[r.nome]; return `<tr><td><b>${esc(r.nome)}</b> <span class="muted small">${r.tipo}</span></td>
        <td><input type="number" min="1" max="1000" value="${r.capacidade}" data-cap="${r.id}" style="width:74px"></td>
        <td class="num">${c?.tarefas_abertas ?? 0}</td><td class="num">${c?.pico_pct ?? 0}%</td>
        <td>${c?.dias_sobrecarga ? `<span class="pill warn">⚠ ${c.dias_sobrecarga}d</span>` : '—'}</td>
        <td><button class="icon-btn" data-delrec="${r.id}" title="Excluir">✕</button></td></tr>
        ${c?.sobrecargas?.length ? `<tr><td colspan="6" class="small muted">Sobrecarga: ${c.sobrecargas.map(s => `${br(s.inicio)}–${br(s.fim)} (${s.total_pct}%)`).join(' · ')}</td></tr>` : ''}`; }).join('') || '<tr><td colspan="6" class="empty">Nenhum recurso cadastrado.</td></tr>'}
      </tbody></table>
      <form id="f-rec" class="filters" style="margin-top:12px"><input name="nome" placeholder="Nome" required>
        <select name="tipo"><option value="pessoa">Pessoa</option><option value="equipe">Equipe</option><option value="equipamento">Equipamento (caminhão…)</option></select>
        <input name="capacidade" type="number" min="1" max="1000" value="100" style="width:90px" title="Capacidade %"><button class="btn primary">Adicionar</button></form>
      <p class="small muted">Uma tarefa sem recursos alocados conta o <b>responsável</b> com 100%. Sobrecarga = soma das alocações em um dia útil acima da capacidade (ex.: equipe de 2 pessoas = 200%).</p></div>
    <div class="card"><h3>Calendário de trabalho</h3>
      <div class="lbl">Jornada: horas de trabalho por dia da semana <span class="muted">(0 = sem trabalho)</span></div>
      <div class="filters" id="semana" style="margin:6px 0 6px">${['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'].map((n, i) => `<label class="small" style="display:inline-flex;flex-direction:column;gap:3px;align-items:center">${n}<input type="number" min="0" max="24" step="0.5" data-dia="${i}" value="${(S.dados.calendario.horas_semana || [])[i] ?? (S.dados.calendario.dias_semana.includes(i) ? 8 : 0)}" style="width:62px;text-align:center"></label>`).join('')}
        <button class="btn primary" id="salvar-horas" style="align-self:flex-end">Salvar jornada</button></div>
      <p class="small muted" style="margin:0 0 14px">Total na semana: <b>${((S.dados.calendario.horas_semana || []).reduce((x, y) => x + y, 0))} h</b>. Ex.: escala 5x2 = Seg–Sex 8 h e Sáb/Dom 0; sábado parcial = Sáb 4 h; escala 6x1 = Seg–Sáb com horas e Dom 0. Cada tarefa mostra as horas previstas somando a jornada dos dias dela.</p>
      <div class="lbl">Exceções por data (valem mais que a semana)</div>
      <ul class="list-plain">${S.dados.calendario.excecoes.map(e => `<li style="cursor:default"><span>${brLongo(e.data)} <span class="pill ${e.util ? 'em_andamento' : 'planejado'}">${e.util ? 'Dia trabalhado' : 'Folga / feriado'}</span> <span class="muted">${esc(e.descricao)}</span></span><button class="icon-btn" data-delexc="${e.data}" title="Remover">✕</button></li>`).join('') || '<li class="empty" style="cursor:default">Nenhuma exceção. Vale só a semana acima.</li>'}</ul>
      <form id="f-exc" class="filters" style="margin-top:12px"><input name="data" type="date" required>
        <select name="util"><option value="0">Folga / feriado</option><option value="1">Dia trabalhado</option></select>
        <input name="descricao" placeholder="Descrição (opcional)"><button class="btn primary">Adicionar</button></form>
      <p class="small muted">Você decide onde há trabalho: ligue o sábado na semana, ou marque só um sábado como “Dia trabalhado”, ou um dia útil como “Folga”. Ao mudar, todos os cronogramas são recalculados (durações contam apenas dias de trabalho).</p></div></div>`;
  if ($('#ag-nivelar')) $('#ag-nivelar').onclick = () => tentar(nivelarRecursos);
  $$('[data-ag]').forEach(b => b.onclick = () => {
    const base = S.agenda.inicio, hoje = S.dados.hoje;
    S.agendaIni = b.dataset.ag === 'hoje' ? null : somaDias(base, +b.dataset.ag);
    carregar();
  });
  $('#f-rec').onsubmit = e => { e.preventDefault(); const f = new FormData(e.target); tentar(async () => { await api('POST', '/api/recursos', { nome: f.get('nome'), tipo: f.get('tipo'), capacidade: +f.get('capacidade') }); await carregar(); }); };
  $('#f-exc').onsubmit = e => { e.preventDefault(); const f = new FormData(e.target); tentar(async () => { await api('POST', '/api/calendario/excecoes', { data: f.get('data'), util: f.get('util') === '1', descricao: f.get('descricao') }); await carregar(); toast('Cronogramas recalculados.'); }); };
  $$('[data-delexc]').forEach(b => b.onclick = () => tentar(async () => { await api('DELETE', `/api/calendario/excecoes/${b.dataset.delexc}`); await carregar(); toast('Cronogramas recalculados.'); }));
  $('#salvar-horas').onclick = () => tentar(async () => {
    const horas = [0, 1, 2, 3, 4, 5, 6].map(i => Number($(`#semana input[data-dia="${i}"]`).value) || 0);
    await api('PUT', '/api/calendario/horas', { horas });
    await carregar(); toast('Jornada salva. Cronogramas recalculados.');
  });
  api('GET', `/api/apontamentos?desde=${somaDias(S.dados.hoje, -30)}`).then(ap => {
    const el = $('#card-horas'); if (!el) return;
    const por = {}; ap.forEach(x => { const k = x.recurso || '(sem nome)'; por[k] = (por[k] || 0) + x.horas; });
    const tot = Object.values(por).reduce((s, v) => s + v, 0);
    el.innerHTML = `<h3>Horas apontadas — últimos 30 dias</h3>` + (ap.length
      ? `<table class="hist-table"><thead><tr><th>Quem</th><th>Horas</th></tr></thead><tbody>${Object.entries(por).sort((x, y) => y[1] - x[1]).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${Math.round(v * 100) / 100}</td></tr>`).join('')}<tr><td><b>Total</b></td><td class="num"><b>${Math.round(tot * 100) / 100}</b></td></tr></tbody></table>`
      : '<div class="small muted">Nenhuma hora apontada. Abra uma tarefa → aba Horas para apontar.</div>');
  }).catch(() => {});
  $$('[data-delrec]').forEach(b => b.onclick = () => confirm('Excluir este recurso e suas alocações?') && tentar(async () => { await api('DELETE', `/api/recursos/${b.dataset.delrec}`); await carregar(); }));
  $$('[data-cap]').forEach(i => i.onchange = () => tentar(async () => { await api('PATCH', `/api/recursos/${i.dataset.cap}`, { capacidade: +i.value }); await carregar(); }));
}

// ------------------------------------------------------------------ Histórico
function renderHistorico() {
  $('#main').innerHTML = barraFiltros().replace(/<select data-f="(resp|status|prazo)"[\s\S]*?<\/select>/g, '').replace(/<input type="search"[^>]*>/, '') + `
    <div class="tbl-wrap"><table class="hist-table" style="min-width:760px"><thead><tr><th>Quando</th><th>Quem</th><th>Tarefa</th><th>O quê</th><th>De</th><th>Para</th></tr></thead><tbody>
    ${S.hist.map(h => `<tr><td class="num">${esc(h.quando.slice(0, 16).replace('T', ' '))}</td><td>${esc(h.usuario)}</td><td>${esc(h.tarefa_nome || '—')}</td><td>${CAMPO_TXT[h.campo] || esc(h.campo)}</td><td class="muted">${esc(fmtHist(h.campo, h.valor_antigo))}</td><td>${esc(fmtHist(h.campo, h.valor_novo))}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">Sem alterações registradas.</td></tr>'}
    </tbody></table></div><p class="small muted">Últimas 200 alterações. Mudanças feitas por dependência aparecem como “sistema (dependência)”.</p>`;
  ligarFiltros();
}
function fmtHist(campo, v) {
  if (v == null || v === '') return '—';
  if (campo === 'data_inicio' || campo === 'data_fim') return brLongo(v);
  if (campo === 'percentual') return v + '%';
  if (campo === 'prioridade') return PRIO_TXT[v] || v;
  if (campo === 'status') return ST_TXT[v] || v;
  if (campo === 'marco') return v === '1' ? 'sim' : 'não';
  return v;
}

// ------------------------------------------------------------------ Modais
function fecharModal() { $('#modal-root').innerHTML = ''; document.removeEventListener('keydown', escModal); }
const escModal = e => { if (e.key === 'Escape') fecharModal(); };
function abrirModal(html) {
  $('#modal-root').innerHTML = `<div class="overlay" id="ov"><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`;
  $('#ov').addEventListener('mousedown', e => { if (e.target.id === 'ov') fecharModal(); });
  document.addEventListener('keydown', escModal);
  return $('.modal');
}

/** Simula o nivelamento de recursos e mostra o que mudaria; só grava se o usuário confirmar. */
async function nivelarRecursos() {
  const r = await api('POST', '/api/recursos/nivelar');
  if (!r.conflitos_antes) return toast('Nenhum conflito de recursos para resolver.');
  const linhas = r.tarefas.map(t => `<tr><td>${esc(t.projeto)}</td><td>${esc(t.tarefa)}${t.direta ? '' : ' <span class="small muted">(em cascata)</span>'}</td><td>${br(t.de_inicio)} → ${br(t.de_fim)}</td><td><b>${br(t.para_inicio)} → ${br(t.para_fim)}</b></td></tr>`).join('');
  const fins = r.projetos.map(p => `<li>${esc(p.projeto)}: fim calculado <b>${brLongo(p.fim_calculado)}</b>${p.fim_previsto && p.fim_calculado > p.fim_previsto ? ` <span class="pill warn">passa do previsto (${brLongo(p.fim_previsto)})</span>` : ''}</li>`).join('');
  const aviso = r.sem_solucao.length ? `<p class="small" style="color:var(--danger,#c0392b)">Sem solução automática: ${r.sem_solucao.map(x => esc(`${x.recurso} ${brLongo(x.data)} — ${x.motivo}`)).join('; ')}</p>` : '';
  const m = abrirModal(`<h2>Resolver conflitos de recursos</h2>
    <p class="small muted">Regra: a obra que começa primeiro mantém as datas; as tarefas da obra seguinte esperam o recurso ficar livre (tarefas já iniciadas não mudam). Conflitos: <b>${r.conflitos_antes}</b> → <b>${r.conflitos_depois}</b> dia(s)/recurso.</p>
    ${r.tarefas.length ? `<div style="max-height:45vh;overflow:auto"><table class="tbl nv" style="min-width:0"><thead><tr><th>Obra</th><th>Tarefa</th><th>Antes</th><th>Depois</th></tr></thead><tbody>${linhas}</tbody></table></div><ul class="small">${fins}</ul>` : '<p>Nada pôde ser movido automaticamente.</p>'}
    ${aviso}
    <div class="modal-foot" style="display:flex;gap:8px;margin-top:12px;justify-content:flex-end"><button class="btn" id="nv-cancel">Cancelar</button>${r.tarefas.length ? '<button class="btn primary" id="nv-ok">Aplicar mudanças</button>' : ''}</div>`);
  $('#nv-cancel').onclick = fecharModal;
  if ($('#nv-ok')) $('#nv-ok').onclick = () => tentar(async () => {
    await api('POST', '/api/recursos/nivelar?aplicar=true'); fecharModal(); await carregar();
    toast('Conflitos resolvidos. Ajuste no Gantt se quiser outra ordem.');
  });
}

/** Copia um projeto como modelo (tarefas, dependências, recursos), com andamento zerado e nova data de início. */
function duplicarProjeto(p) {
  const m = abrirModal(`<h2>Duplicar projeto</h2><form id="f-dup" class="form">
    <div class="field w6"><label>Nome da cópia *</label><input name="nome" required value="${esc(p.nome)} (cópia)"></div>
    <div class="field"><label>Novo início</label><input type="date" name="data_inicio" value="${p.data_inicio || S.dados.hoje}"></div>
    <div class="field w6 small muted">As datas das tarefas se deslocam junto, pelo calendário de trabalho. O andamento (%) volta a 0.</div>
    <div class="field w6 modal-foot" style="flex-direction:row"><button class="btn primary">Duplicar</button><button type="button" class="btn" id="cancelar">Cancelar</button></div></form>`);
  $('#cancelar', m).onclick = fecharModal;
  $('#f-dup', m).onsubmit = e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    tentar(async () => {
      const r = await api('POST', `/api/projetos/${p.id}/duplicar`, f);
      S.filtros.projeto = String(r.id); fecharModal(); await carregar(); toast(`Projeto duplicado (${r.tarefas} tarefas).`);
    });
  };
}

function abrirProjeto(id) {
  const p = id ? projeto(id) : {};
  const m = abrirModal(`<h2>${id ? 'Editar projeto' : 'Novo projeto'}</h2><form id="f-proj" class="form">
    <div class="field w6"><label>Nome *</label><input name="nome" required value="${esc(p.nome || '')}"></div>
    <div class="field"><label>Cliente</label><input name="cliente" value="${esc(p.cliente || '')}"></div>
    <div class="field"><label>Responsável</label><input name="responsavel" value="${esc(p.responsavel || '')}"></div>
    <div class="field"><label>Data de início</label><input type="date" name="data_inicio" value="${p.data_inicio || ''}"></div>
    <div class="field"><label>Data fim prevista</label><input type="date" name="data_fim_prevista" value="${p.data_fim_prevista || ''}"></div>
    ${id ? `<div class="field w6 small muted">Status atual: ${pillStatus(p.status)} — calculado pelas tarefas (atrasado se houver tarefa vencida ou se o fim calculado passar do previsto).${p.n_tarefas ? '' : ' Sem tarefas, vale o status manual abaixo.'}</div>
    ${p.n_tarefas ? '' : `<div class="field"><label>Status (manual)</label><select name="status">${Object.entries(ST_TXT).map(([k, v]) => `<option value="${k}"${p.status_manual === k ? ' selected' : ''}>${v}</option>`).join('')}</select></div>`}` : ''}
    <div class="field w6 modal-foot" style="flex-direction:row"><button class="btn primary">Salvar</button><button type="button" class="btn" id="cancelar">Cancelar</button>${id ? '<button type="button" class="btn" id="duplicar" title="Cria uma cópia do projeto (tarefas, dependências e recursos) com o andamento zerado, para reaproveitar como modelo">⧉ Duplicar</button>' : ''}<span class="spacer"></span>${id ? '<button type="button" class="btn danger" id="excluir">Excluir projeto</button>' : ''}</div></form>`);
  $('#cancelar', m).onclick = fecharModal;
  $('#duplicar', m)?.addEventListener('click', () => duplicarProjeto(p));
  $('#excluir', m)?.addEventListener('click', () => confirm(`Excluir o projeto "${p.nome}" e TODAS as suas tarefas?`) && tentar(async () => {
    await api('DELETE', `/api/projetos/${id}`); if (S.filtros.projeto == id) S.filtros.projeto = ''; fecharModal(); await carregar();
  }));
  $('#f-proj', m).onsubmit = e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    Object.keys(f).forEach(k => { if (f[k] === '' && k.startsWith('data')) f[k] = null; });
    tentar(async () => {
      const r = id ? await api('PATCH', `/api/projetos/${id}`, f) : await api('POST', '/api/projetos', f);
      if (!id) S.filtros.projeto = String(r.id);
      fecharModal(); await carregar();
    });
  };
}

function abrirTarefa(id, novo = {}) {
  const t = id ? S.byId.get(id) : null;
  if (id && !t) return;
  const pid = t ? t.projeto_id : novo.projeto_id;
  const pai = t ? S.byId.get(t.pai_id) : (novo.pai_id ? S.byId.get(novo.pai_id) : null);
  const lock = !!t?.resumo;
  const outras = S.dados.tarefas.filter(x => x.projeto_id === pid && !x.resumo && x.id !== id);
  const rec = S.dados.recursos;
  const v0 = t || { nome: '', data_inicio: pai?.data_inicio || ((projeto(pid)?.data_inicio || '') > S.dados.hoje ? projeto(pid).data_inicio : S.dados.hoje), duracao: novo.marco ? 0 : 1, percentual: 0, responsavel: '', prioridade: 'media', status_base: 'planejado', marco: !!novo.marco, notas: '', predecessoras: [], alocacoes: [] };
  const opts = (obj, sel) => Object.entries(obj).map(([k, v]) => `<option value="${k}"${k === sel ? ' selected' : ''}>${v}</option>`).join('');
  const m = abrirModal(`<h2>${t ? `Tarefa ${t.wbs}` : (novo.marco ? 'Novo marco' : pai ? `Nova subtarefa de “${esc(pai.nome)}”` : 'Nova tarefa')}
      <span class="small muted"> · ${esc(projeto(pid)?.nome || '')}</span></h2>
    ${t ? `<div class="seg" style="margin-bottom:10px"><button class="on" data-tab="det">Detalhes</button>${t.resumo || t.marco ? '' : '<button data-tab="horas">Horas</button>'}<button data-tab="hist">Histórico</button></div>` : ''}
    <div id="tab-det"><form id="f-tar" class="form">
      <div class="field w6"><label>Nome *</label><input name="nome" required value="${esc(v0.nome)}" autofocus></div>
      <div class="field"><label>Início</label><input type="date" name="inicio" value="${v0.data_inicio}" ${lock ? 'disabled' : ''}></div>
      <div class="field w2"><label>Fim</label><input type="date" name="fim" value="${v0.data_fim || ''}" ${lock || v0.marco ? 'disabled' : ''}></div>
      <div class="field w2"><label>Duração (dias úteis)</label><input type="number" min="1" name="dur" value="${v0.marco ? '' : v0.duracao}" ${lock || v0.marco ? 'disabled' : ''}></div>
      <div class="field w2"><label>% concluído</label><input type="number" min="0" max="100" name="pct" value="${v0.percentual}" ${lock ? 'disabled' : ''}></div>
      <div class="field w2"><label>Responsável</label><input name="resp" list="lista-resp2" value="${esc(v0.responsavel)}"><datalist id="lista-resp2">${responsaveis().map(r => `<option value="${esc(r)}">`).join('')}</datalist></div>
      <div class="field w2"><label>Prioridade</label><select name="prio">${opts(PRIO_TXT, v0.prioridade)}</select></div>
      <div class="field w2"><label>Status</label><select name="status" ${lock ? 'disabled' : ''}>${opts({ planejado: 'Planejado', em_andamento: 'Em andamento', concluido: 'Concluído' }, v0.status_base)}</select></div>
      <div class="field w6"><label style="display:flex;gap:6px;align-items:center"><input type="checkbox" name="marco" ${v0.marco ? 'checked' : ''} ${lock ? 'disabled' : ''}> Marco (evento sem duração: entrega, vistoria…)</label></div>
      <div class="field w6"><label>Notas</label><textarea name="notas" rows="2">${esc(v0.notas)}</textarea></div>
      <div class="field w6 sub-rows"><span class="lbl">Predecessoras (a tarefa só inicia depois do término delas)</span><div id="preds"></div>
        ${lock ? '<span class="small muted">Tarefa-resumo: ligue as subtarefas.</span>' : '<button type="button" class="btn sm" id="add-pred">+ predecessora</button>'}</div>
      <div class="field w6 sub-rows"><span class="lbl">Recursos alocados (% de dedicação)</span><div id="alocs"></div>
        ${lock ? '' : '<button type="button" class="btn sm" id="add-aloc">+ recurso</button>'}</div>
      <div class="field w6 modal-foot" style="flex-direction:row"><button class="btn primary">Salvar</button><button type="button" class="btn" id="cancelar">Cancelar</button><span class="spacer"></span>
        ${t ? `<span class="small muted">Horas previstas: ${t.horas ?? '—'} h · Folga: ${t.folga ?? '—'} dia(s) útil(eis)${t.critica ? ' · <b style="color:var(--crit)">caminho crítico</b>' : ''}</span> <button type="button" class="btn danger" id="excluir">Excluir</button>` : ''}</div>
    </form></div><div id="tab-horas" class="hidden"></div><div id="tab-hist" class="hidden"></div>`);

  const f = $('#f-tar', m);
  let ultimo = 'dur';
  const linhaPred = (p = {}) => {
    const d = document.createElement('div'); d.className = 'row';
    d.innerHTML = `<select>${outras.map(o => `<option value="${o.id}"${o.id === p.predecessora_id ? ' selected' : ''}>${o.wbs} — ${esc(o.nome)}</option>`).join('')}</select>
      <input type="number" value="${p.lag || 0}" title="Defasagem em dias úteis (negativa = antecipa)"><span class="small muted">dias</span><button type="button" class="icon-btn">✕</button>`;
    d.querySelector('button').onclick = () => d.remove(); return d;
  };
  const linhaAloc = (a = {}) => {
    const d = document.createElement('div'); d.className = 'row';
    d.innerHTML = `<select>${rec.map(r => `<option value="${r.id}"${r.id === a.recurso_id ? ' selected' : ''}>${esc(r.nome)}</option>`).join('')}</select>
      <input type="number" min="1" max="1000" value="${a.percentual ?? 100}"><span class="small muted">%</span><button type="button" class="icon-btn">✕</button>`;
    d.querySelector('button').onclick = () => d.remove(); return d;
  };
  v0.predecessoras.forEach(p => $('#preds', m).append(linhaPred(p)));
  v0.alocacoes.forEach(a => $('#alocs', m).append(linhaAloc(a)));
  $('#add-pred', m)?.addEventListener('click', () => outras.length ? $('#preds', m).append(linhaPred()) : toast('Não há outras tarefas neste projeto.', true));
  $('#add-aloc', m)?.addEventListener('click', () => rec.length ? $('#alocs', m).append(linhaAloc()) : toast('Cadastre recursos na aba Recursos (ou apenas informe o responsável).', true));
  f.fim.oninput = () => ultimo = 'fim'; f.dur.oninput = () => ultimo = 'dur';
  f.marco.onchange = () => { f.fim.disabled = f.dur.disabled = f.marco.checked; if (!f.marco.checked && !f.dur.value) f.dur.value = 1; };
  $('#cancelar', m).onclick = fecharModal;
  $('#excluir', m)?.addEventListener('click', () => confirm(`Excluir “${t.nome}”${t.resumo ? ' e todas as suas subtarefas' : ''}?`) && tentar(async () => { await api('DELETE', `/api/tarefas/${id}`); fecharModal(); await carregar(); }));

  const lerLista = (sel, a, b) => $$(`${sel} .row`, m).map(r => ({ [a]: +r.querySelector('select').value, [b]: +r.querySelector('input').value }));
  f.onsubmit = e => {
    e.preventDefault();
    const preds = lock ? null : lerLista('#preds', 'predecessora_id', 'lag');
    const alocs = lock ? null : lerLista('#alocs', 'recurso_id', 'percentual');
    const marco = f.marco.checked;
    const dados = {};
    const sets = (k, v, ant) => { if (!t || v !== ant) dados[k] = v; };
    sets('nome', f.nome.value.trim(), t?.nome);
    sets('responsavel', f.resp.value.trim(), t?.responsavel);
    sets('prioridade', f.prio.value, t?.prioridade);
    sets('notas', f.notas.value, t?.notas);
    if (!lock) {
      sets('marco', marco, t?.marco);
      if (!t || f.inicio.value !== t.data_inicio || marco !== t.marco) dados.data_inicio = f.inicio.value;
      if (!marco) {
        if (!t) { if (ultimo === 'fim' && f.fim.value) dados.data_fim = f.fim.value; else dados.duracao = +f.dur.value || 1; }
        else if (ultimo === 'fim' && f.fim.value !== t.data_fim) dados.data_fim = f.fim.value;
        else if (+f.dur.value !== t.duracao) dados.duracao = +f.dur.value;
      }
      const pct = +f.pct.value;
      if (!t || pct !== t.percentual) dados.percentual = pct;
      else if (f.status.value !== t?.status_base) dados.status = f.status.value;
      if (!t && !('percentual' in dados) && f.status.value !== 'planejado') dados.status = f.status.value;
      if (!t || JSON.stringify(preds) !== JSON.stringify(t.predecessoras.map(p => ({ predecessora_id: p.predecessora_id, lag: p.lag })))) dados.predecessoras = preds;
      if (!t || JSON.stringify(alocs) !== JSON.stringify(t.alocacoes.map(a => ({ recurso_id: a.recurso_id, percentual: a.percentual })))) dados.alocacoes = alocs;
    }
    tentar(async () => {
      if (t) { if (Object.keys(dados).length) { const r = await api('PATCH', `/api/tarefas/${id}`, dados); if (r.ajustada_por_dependencia) toast('Data ajustada: respeita o término das predecessoras.'); } }
      else await api('POST', '/api/tarefas', { ...dados, projeto_id: pid, pai_id: novo.pai_id || null });
      fecharModal(); await carregar();
    });
  };

  if (t) $$('[data-tab]', m).forEach(b => b.onclick = async () => {
    $$('[data-tab]', m).forEach(x => x.classList.toggle('on', x === b));
    $('#tab-det', m).classList.toggle('hidden', b.dataset.tab !== 'det');
    const h = $('#tab-hist', m); h.classList.toggle('hidden', b.dataset.tab !== 'hist');
    $('#tab-horas', m).classList.toggle('hidden', b.dataset.tab !== 'horas');
    if (b.dataset.tab === 'horas') abaHoras(t, $('#tab-horas', m));
    if (b.dataset.tab === 'hist') {
      const lista = await api('GET', `/api/tarefas/${id}/historico`);
      h.innerHTML = `<table class="hist-table"><thead><tr><th>Quando</th><th>Quem</th><th>O quê</th><th>De</th><th>Para</th></tr></thead><tbody>${lista.map(x =>
        `<tr><td class="num">${esc(x.quando.slice(0, 16))}</td><td>${esc(x.usuario)}</td><td>${CAMPO_TXT[x.campo] || esc(x.campo)}</td><td class="muted">${esc(fmtHist(x.campo, x.valor_antigo))}</td><td>${esc(fmtHist(x.campo, x.valor_novo))}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">Sem histórico.</td></tr>'}</tbody></table>`;
    }
  });
}

/** Aba "Horas" da tarefa: apontamento do que foi realmente trabalhado, por dia e por pessoa/equipe. */
async function abaHoras(t, el) {
  const lista = await api('GET', `/api/apontamentos?tarefa_id=${t.id}`);
  const total = lista.reduce((s, x) => s + x.horas, 0), prev = t.horas || 0;
  const pct = prev ? Math.round(total / prev * 100) : 0;
  el.innerHTML = `<p class="small">Previstas: <b>${prev} h</b> · Apontadas: <b>${Math.round(total * 100) / 100} h</b> ${prev ? `(<span style="color:${total > prev ? 'var(--st-atrasado)' : 'var(--st-concluido)'}">${pct}% do previsto</span>)` : ''}</p>
    <form id="f-apont" class="filters"><input type="date" name="data" value="${S.dados.hoje}" required>
      <input type="number" name="horas" min="0.25" max="24" step="0.25" placeholder="horas" required style="width:84px">
      <select name="recurso"><option value="">(quem?)</option>${S.dados.recursos.map(r => `<option>${esc(r.nome)}</option>`).join('')}</select>
      <input name="nota" placeholder="o que foi feito (opcional)" style="flex:1;min-width:140px"><button class="btn primary">Apontar</button></form>
    <table class="hist-table"><thead><tr><th>Dia</th><th>Horas</th><th>Quem</th><th>Nota</th><th></th></tr></thead><tbody>${lista.map(x =>
      `<tr><td class="num">${br(x.data)}</td><td class="num">${x.horas}</td><td>${esc(x.recurso || '—')}</td><td class="muted">${esc(x.nota || '')}</td><td><button class="icon-btn" data-delap="${x.id}" title="Remover">✕</button></td></tr>`).join('')
      || '<tr><td colspan="5" class="empty">Nenhuma hora apontada ainda.</td></tr>'}</tbody></table>`;
  $('#f-apont', el).onsubmit = e => {
    e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
    tentar(async () => { await api('POST', `/api/tarefas/${t.id}/apontamentos`, { data: f.data, horas: Number(f.horas), recurso: f.recurso, nota: f.nota }); await carregar(); abaHoras(S.byId.get(t.id) || t, el); toast('Horas apontadas.'); });
  };
  $$('[data-delap]', el).forEach(b => b.onclick = () => tentar(async () => { await api('DELETE', `/api/apontamentos/${b.dataset.delap}`); await carregar(); abaHoras(S.byId.get(t.id) || t, el); }));
}

// ------------------------------------------------------------------ alertas, exportação, navegação
function atualizarAlertas() {
  const a = S.dados.alertas, n = a.atrasadas.length;
  const b = $('#badge'); b.textContent = n; b.classList.toggle('hidden', !n);
  const item = (t, txt) => `<a class="alert-item" data-tid="${t.id}"><b>${esc(t.nome)}</b> ${t.critica ? '<span class="crit-tag">CRÍTICA</span>' : ''}<div class="small muted">${esc(t.projeto)} · ${esc(t.responsavel || 'sem responsável')} · ${txt}</div></a>`;
  $('#alertas-pop').innerHTML = (n ? `<div class="lbl" style="padding:4px 10px">Atrasadas (${n})</div>` + a.atrasadas.map(t => item(t, `<span style="color:var(--st-atrasado)">${t.atraso_dias} dia(s) de atraso</span>`)).join('') : '')
    + (a.vencendo.length ? `<div class="lbl" style="padding:8px 10px 4px">Vencem em até 3 dias (${a.vencendo.length})</div>` + a.vencendo.map(t => item(t, t.dias_restantes ? `em ${t.dias_restantes} dia(s)` : 'hoje')).join('') : '')
    || '<div class="empty" style="padding:10px">Nenhum alerta. Tudo em dia.</div>';
  $$('#alertas-pop [data-tid]').forEach(el => el.onclick = () => { $('#menu-alertas').open = false; abrirTarefa(+el.dataset.tid); });
}
function atualizarExport() {
  const q = S.filtros.projeto ? `?projeto_id=${S.filtros.projeto}` : '';
  $('#exp-xlsx').href = '/api/exportar/xlsx' + q; $('#exp-pdf').href = '/api/exportar/pdf' + q;
  $('#exp-xml').href = '/api/exportar/xml' + q;
}
function mudarView(v) {
  S.view = v; lsSet('gp_view', v); S.primeiraRolagem = true;
  carregar().catch(e => toast(e.message, true));
}

// ------------------------------------------------------------------ sincronização (Google Drive)
const SY = { st: null, login: null, links: null };
/** links.json é gerado pelo GitHub na publicação (endereços de download do .exe e do APK). Sem ele, os links ficam ocultos. */
async function carregarLinks() {
  try { const r = await fetch('links.json', { cache: 'no-store' }); if (r.ok) { const j = await r.json(); if (j && j.pagina) SY.links = j; } } catch { /* sem links */ }
  pintarLinks();
}
function pintarLinks() {
  const b = $('#btn-baixar'); if (!b) return;
  const mobile = SY.st && SY.st.plataforma === 'mobile';
  b.classList.toggle('hidden', !(SY.links && !mobile));
  if (SY.links) b.href = SY.links.apk;
}
async function syncStatus() {
  try { SY.st = await api('GET', '/api/sync/status'); } catch { return null; }
  const s = SY.st, b = $('#btn-sync');
  if (s.plataforma === 'mobile') document.body.classList.add('mobile');
  pintarLinks();
  const rot = s.modo === 'nenhum' ? 'Sincronizar' : s.conflito ? '⚠ Conflito' : s.erro ? 'Sem sincronia'
    : s.sincronizando ? 'Sincronizando…' : s.pendente_envio ? 'Enviando…' : 'Sincronizado';
  $('#sync-rot').textContent = rot;
  b.classList.toggle('warn', !!(s.conflito || s.erro));
  b.title = s.ultimo ? `Última sincronização: ${s.ultimo.replace('T', ' ')}` : 'Sincronizar com o Google Drive';
  return s;
}
const fmtQuando = iso => iso ? `${brLongo(iso.slice(0, 10))} ${iso.slice(11, 16)}` : '—';
async function abrirSync() {
  const s = await syncStatus() || {};
  const mobile = s.plataforma === 'mobile';
  const conf = s.conflito ? `<div class="sync-box alerta"><b>⚠ Conflito:</b> o Drive tem alterações novas (${fmtQuando(s.conflito.atualizado_em)}, de “${esc(s.conflito.dispositivo || '?')}”)
      e este aparelho também tem alterações que ainda não foram enviadas. Nada foi sobrescrito. Qual versão manter?
      <div class="sync-linha"><button class="btn" id="sy-drive">Usar a do Drive (descarta as deste aparelho)</button>
      <button class="btn" id="sy-local">Usar a deste aparelho (substitui o Drive)</button></div></div>` : '';
  const erro = s.erro ? `<div class="sync-box alerta small">${esc(s.erro)}</div>` : '';
  const drive = s.modo === 'drive' && s.conectado;
  abrirModal(`<h2>☁ Sincronização com o Google Drive</h2>
    <p class="small muted">Ao abrir, o app lê o Drive e se atualiza; depois de cada alteração, envia sozinho. O Drive guarda uma cópia na pasta “Gestor de Projetos”, que só este app enxerga.</p>
    ${conf}${erro}
    <div class="sync-box">
      <b>Estado:</b> ${s.modo === 'nenhum' ? 'desligada' : drive ? 'conectada ao Google Drive' : s.modo === 'pasta' ? 'usando uma pasta' : '—'}
      ${s.modo !== 'nenhum' ? `<div class="small muted">Última sincronização: ${fmtQuando(s.ultimo)} · revisão ${s.revisao}${s.pendente_envio ? ' · há alterações para enviar' : ''}</div>` : ''}
      ${s.modo !== 'nenhum' ? `<div class="sync-linha"><button class="btn primary" id="sy-agora">Sincronizar agora</button><button class="btn" id="sy-sair">Desconectar</button></div>` : ''}
    </div>
    ${drive ? '' : `<div class="sync-box"><b>Google Drive</b>
      <label>ID do cliente (OAuth)</label><input type="text" id="sy-cid" value="${esc(s.client_id || '')}" placeholder="123456-abc.apps.googleusercontent.com">
      <label>Segredo do cliente</label><input type="password" id="sy-sec" placeholder="${s.tem_segredo ? '•••••••• (já salvo)' : 'GOCSPX-…'}">
      <div class="small muted">Crie uma vez no Google Cloud (passo a passo no arquivo GUIA_APK_E_EXE.md) e use o mesmo ID e segredo no computador e no celular.</div>
      <div class="sync-linha"><button class="btn primary" id="sy-conectar">Conectar ao Google</button></div>
      <div id="sy-codigo"></div></div>`}
    <div class="sync-box"><b>${mobile ? '💻 Programa do computador' : '📱 Aplicativo do celular (Android)'}</b>
      ${SY.links ? `<div class="sync-linha"><a class="btn primary" href="${esc(mobile ? SY.links.exe : SY.links.apk)}" target="_blank" rel="noopener">Baixar ${mobile ? 'GestorProjetos.exe' : 'GestorProjetos.apk'}</a>
        <a class="btn" href="${esc(SY.links.pagina)}" target="_blank" rel="noopener">Todas as versões</a></div>`
        : '<div class="small muted">O link de download aparece depois que o projeto for publicado no GitHub (veja GUIA_APK_E_EXE.md).</div>'}
    </div>
    ${mobile ? '' : `<div class="sync-box"><b>Pasta do computador</b> <span class="small muted">(liga dois PCs; o celular não enxerga este modo)</span>
      <label>Caminho da pasta (ex.: G:\\Meu Drive\\GestorProjetos)</label><input type="text" id="sy-pasta" value="${esc(s.pasta || '')}">
      <div class="sync-linha"><button class="btn" id="sy-salvar-pasta">Usar esta pasta</button></div></div>`}
    <div class="sync-linha" style="justify-content:flex-end"><button class="btn" id="sy-fechar">Fechar</button></div>`);
  const refaz = async () => { await syncStatus(); await carregar(); abrirSync(); };
  $('#sy-fechar').onclick = fecharModal;
  $('#sy-agora')?.addEventListener('click', () => tentar(async () => { await api('POST', '/api/sync/agora'); await refaz(); }));
  $('#sy-sair')?.addEventListener('click', () => confirm('Desligar a sincronização neste aparelho? Os dados daqui continuam; o Drive não é apagado.') &&
    tentar(async () => { await api('POST', '/api/sync/desconectar'); await refaz(); }));
  $('#sy-drive')?.addEventListener('click', () => confirm('Substituir os dados deste aparelho pelos do Drive?') &&
    tentar(async () => { await api('POST', '/api/sync/resolver', { usar: 'drive' }); await refaz(); }));
  $('#sy-local')?.addEventListener('click', () => confirm('Substituir os dados do Drive pelos deste aparelho?') &&
    tentar(async () => { await api('POST', '/api/sync/resolver', { usar: 'local' }); await refaz(); }));
  $('#sy-salvar-pasta')?.addEventListener('click', () => tentar(async () => {
    await api('POST', '/api/sync/configurar', { modo: 'pasta', pasta: $('#sy-pasta').value });
    await api('POST', '/api/sync/agora'); await refaz();
  }));
  $('#sy-conectar')?.addEventListener('click', () => tentar(async () => {
    const cfg = { modo: 'nenhum', client_id: $('#sy-cid').value }; if ($('#sy-sec').value) cfg.client_secret = $('#sy-sec').value;
    await api('POST', '/api/sync/configurar', cfg);
    const l = await api('POST', '/api/sync/login');
    $('#sy-codigo').innerHTML = `<p>No navegador (pode ser em outro aparelho) abra <b>${esc(l.url)}</b> e digite o código:</p><div class="sync-cod">${esc(l.codigo)}</div>
      <p class="small muted">Entre com a sua conta Google e autorize. Esta janela detecta sozinha.</p>`;
    clearInterval(SY.login);
    SY.login = setInterval(async () => {
      if (!$('#sy-codigo')) return clearInterval(SY.login);
      try {
        const r = await api('GET', '/api/sync/login');
        if (r.estado === 'pendente') return;
        clearInterval(SY.login);
        if (r.estado === 'ok') { toast('Conectado ao Google Drive.'); await api('POST', '/api/sync/agora'); await refaz(); }
        else toast(r.msg || 'Não foi possível conectar.', true);
      } catch (e) { clearInterval(SY.login); toast(e.message, true); }
    }, Math.max(3, l.intervalo || 5) * 1000);
  }));
}

function conectarSSE() {
  const rot = $('#conexao'), marca = (ok, txt) => { rot.innerHTML = `<span class="dot ${ok ? 'on' : 'off'}"></span>${txt}`; };
  const es = new EventSource('/api/eventos');
  es.onopen = () => marca(true, 'ao vivo');
  es.onerror = () => marca(false, 'reconectando…');
  const verbo = { tarefa_criada: 'criou', tarefa_concluida: 'concluiu', tarefa_movida: 'reagendou', tarefa_atualizada: 'atualizou', tarefa_excluida: 'excluiu' };
  es.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.tipo === 'conectado') { carregar().catch(() => {}); return; }
    agendarRecarga();
    if (m.usuario && m.usuario !== S.usuario && m.usuario !== 'sistema' && verbo[m.tipo]) toast(`${m.usuario} ${verbo[m.tipo]} “${m.nome}”`);
    if (m.tipo === 'alertas') toast('Os alertas de prazo foram atualizados.');
    if (m.tipo === 'sync_atualizado') { toast('Dados atualizados a partir do Google Drive.'); syncStatus(); }
  };
}

function iniciar() {
  if (!S.usuario) { S.usuario = (prompt('Seu nome (aparece no histórico de alterações):', 'Eron') || 'anônimo').trim().slice(0, 60); lsSet('gp_usuario', S.usuario); }
  $('#usuario').textContent = S.usuario;
  $('#btn-usuario').onclick = () => {
    const n = prompt('Seu nome:', S.usuario); if (n?.trim()) { S.usuario = n.trim().slice(0, 60); lsSet('gp_usuario', S.usuario); $('#usuario').textContent = S.usuario; }
  };
  const tema = lsGet('gp_tema'); if (tema) document.documentElement.dataset.theme = tema;
  $('#btn-tema').onclick = () => {
    const escuro = matchMedia('(prefers-color-scheme: dark)').matches;
    const atual = document.documentElement.dataset.theme || (escuro ? 'dark' : 'light');
    const novo = atual === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = novo; lsSet('gp_tema', novo);
  };
  $$('#tabs .tab').forEach(b => b.onclick = () => mudarView(b.dataset.view));
  $('#btn-sync').onclick = abrirSync;
  carregarLinks(); syncStatus(); setInterval(syncStatus, 30000);
  $('#btn-importar').onclick = () => $('#arq-importar').click();
  $('#arq-importar').onchange = async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    await tentar(async () => {
      const r = await fetch('/api/importar', { method: 'POST', body: f, headers: {
        'Content-Type': 'application/octet-stream', 'X-Nome-Arquivo': encodeURIComponent(f.name), 'X-Usuario': encodeURIComponent(S.usuario || 'anônimo') } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof j.detail === 'string' ? j.detail : 'Falha ao importar.');
      await carregar();
      const av = j.avisos.filter(x => !x.startsWith('Recursos e aloca'));
      toast(`Importado: ${j.projetos.map(p => `${p.nome} (${p.tarefas} tarefas)`).join('; ')}${av.length ? ` — ${av.length} aviso(s): ${av[0]}` : ''}`, false, 8000);
    });
  };
  $('#exp-xml').onclick = e => { if (!S.filtros.projeto) { e.preventDefault(); toast('Selecione um projeto no filtro para exportar em XML do MS Project.', true); } };
  document.addEventListener('focusout', () => { if (S.pendente) setTimeout(() => { if (!editandoInline()) carregar(); }, 50); });
  carregar().then(conectarSSE).catch(e => { toast('Não foi possível carregar os dados: ' + e.message, true); conectarSSE(); });
}
iniciar();
