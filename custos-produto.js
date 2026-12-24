// @ts-check
/**
 * Custos de produto (Precificação) — tabela unificada de custo por SKU,
 * pedida pelo usuário pra não precisar cadastrar o mesmo custo em Amazon,
 * Shopee e Mercado Livre separadamente. Só COLETA o SKU de cada plataforma
 * (leitura, nada muda nos outros painéis) e guarda o custo numa tabela nova
 * (product_cost_by_sku, lida/salva direto via supabase_client.js) — usar
 * esse custo dentro de cada painel é um passo futuro, não feito aqui ainda.
 */
import { Card, Button, Input, Badge, EmptyState, Alert, DataTable, h } from './design-system/components/index.js';

/** @typedef {{ idPlataforma: string, titulo: string | null, sku: string | null }} ItemPlataforma */
/** @typedef {{ sku: string, titulo: string | null, plataformas: Set<'amazon'|'shopee'|'ml'> }} LinhaUnificada */

const PLATAFORMA_ROTULO = { amazon: 'Amazon', shopee: 'Shopee', ml: 'Mercado Livre' };

const estado = {
  filtro: '',
  /** @type {Record<string, number>} */
  custos: {},
  custosCarregados: false,
  /** @type {string | null} */
  erroCustos: null,
  /** @type {Record<'amazon'|'shopee'|'ml', { buscando: boolean, erro: string | null, cortado: boolean, concluido: boolean, proximo: string | number | null, itens: ItemPlataforma[], skusVistos: Set<string> }>} */
  plataformas: {
    amazon: { buscando: false, erro: null, cortado: false, concluido: false, proximo: null, itens: [], skusVistos: new Set() },
    shopee: { buscando: false, erro: null, cortado: false, concluido: false, proximo: null, itens: [], skusVistos: new Set() },
    ml: { buscando: false, erro: null, cortado: false, concluido: false, proximo: null, itens: [], skusVistos: new Set() },
  },
  // A Amazon não pagina como ML/Shopee — é um relatório assíncrono (pode levar
  // horas), então o estado é "qual status está, desde quando" em vez de
  // "página X de Y".
  amazonRelatorio: {
    /** @type {'IN_QUEUE' | 'IN_PROGRESS' | 'DONE' | null} */
    status: null,
    /** @type {string | null} */
    solicitadoEm: null,
    verificando: false,
    /** @type {string | null} */
    erro: null,
  },
  // Tiny não traz SKU novo pra tabela — só pré-preenche o custo de SKU que
  // já veio de Amazon/Shopee/ML (ver handleTinyCusto no backend).
  tiny: {
    verificado: false,
    conectado: false,
    conectando: false,
    campoToken: '',
    /** @type {string | null} */
    erro: null,
    importando: false,
    // true enquanto espera o bloqueio temporário do Tiny (excesso de
    // acessos) passar, antes de tentar de novo o mesmo trecho.
    aguardando: false,
    processados: 0,
    total: 0,
    atualizados: 0,
  },
};

// Tiny bloqueia por um tempo depois de excesso de acessos — espera antes de
// tentar de novo o MESMO trecho, até um teto de tentativas (senão fica preso
// num laço pedindo pro usuário aguardar pra sempre).
const TINY_RETRY_ESPERA_MS = 25000;
const TINY_RETRY_MAX = 4;

/** @param {string} path @param {number} [timeoutMs] @param {{method?: string, body?: string}} [opts] */
async function apiFetch(path, timeoutMs, opts) {
  const api = /** @type {any} */ (window).mlApiFetch;
  if (typeof api !== 'function') return null;
  return await api(path, timeoutMs, opts);
}

// Igual a apiFetch, mas devolve { error: '...' } em vez de null quando a
// chamada falha — usado nos passos do Tiny, onde mostrar o motivo real (token
// inválido, Tiny fora do ar, etc.) é melhor do que um aviso genérico.
/** @param {string} path @param {number} [timeoutMs] @param {{method?: string, body?: string}} [opts] */
async function apiFetchComErro(path, timeoutMs, opts) {
  const api = /** @type {any} */ (window).mlApiFetchComErro;
  if (typeof api !== 'function') return { error: 'Recurso indisponível — atualize a página.' };
  return await api(path, timeoutMs, opts);
}

/** @param {string | null | undefined} s */
function normalizarSku(s) {
  if (!s) return null;
  const t = String(s).trim().toUpperCase();
  return t || null;
}

/** @param {number} v */
const num = (v) => (Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** @param {string} texto */
function lerNumero(texto) {
  const v = Number(String(texto).replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(v) && v >= 0 ? v : null;
}

// ── Dados ────────────────────────────────────────────────────────────

async function buscarCustos() {
  const db = /** @type {any} */ (window).db;
  if (!db || typeof db.getCustosPorSku !== 'function') return;
  const r = await db.getCustosPorSku();
  if (r.erro) { estado.erroCustos = r.erro; desenhar(); return; }
  estado.custos = (r.dados && r.dados.custos) || {};
  estado.custosCarregados = true;
  desenhar();
}

/** @param {string} sku @param {string} texto */
async function salvarCusto(sku, texto) {
  const vazio = String(texto).trim() === '';
  const valor = vazio ? null : lerNumero(texto);
  if (valor == null && !vazio) return;
  if (valor == null) delete estado.custos[sku]; else estado.custos[sku] = valor;
  desenhar();
  const db = /** @type {any} */ (window).db;
  if (db && typeof db.saveCustoPorSku === 'function') {
    const r = await db.saveCustoPorSku(sku, valor);
    if (r && r.erro) { estado.erroCustos = r.erro; desenhar(); }
  }
}

/** @param {string} iso */
function dataHora(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** @param {boolean} novo */
async function verificarAmazon(novo) {
  const r0 = estado.amazonRelatorio;
  r0.verificando = true;
  r0.erro = null;
  desenhar();
  const resp = await apiFetch(`/api/ml-status?provider=custos-sku&action=amazon${novo ? '&novo=1' : ''}`, 45000);
  const r = estado.amazonRelatorio;
  r.verificando = false;
  if (!resp) { r.erro = 'Não foi possível falar com o servidor agora. Tente de novo em instantes.'; desenhar(); return; }
  if (resp.error) {
    r.erro = resp.error;
    if (resp.status) r.status = resp.status === 'FATAL' || resp.status === 'CANCELLED' ? null : resp.status;
    desenhar();
    return;
  }
  r.status = resp.status;
  if (resp.solicitadoEm) r.solicitadoEm = resp.solicitadoEm;
  if (resp.pronto) {
    const p = estado.plataformas.amazon;
    p.itens = resp.itens || [];
    p.skusVistos = new Set(/** @type {string[]} */ (p.itens.map((it) => normalizarSku(it.sku)).filter((s) => s != null)));
    p.concluido = true;
  }
  desenhar();
}

const CPD_TETO_PAGINAS = 5;

/** @param {'shopee'|'ml'} plataforma */
async function buscarPlataforma(plataforma) {
  const p = estado.plataformas[plataforma];
  // Sem isso, clicar de novo depois que a busca já tinha terminado (proximo
  // null tanto no início quanto no fim) recomeçava da primeira página e
  // duplicava tudo em p.itens — o contador subia mas a tabela, que agrupa por
  // SKU, ficava igual (dava a impressão de "não atualiza").
  if (p.buscando || p.concluido) return;
  p.buscando = true;
  p.erro = null;
  desenhar();

  let paginas = 0;
  let proximo = p.proximo;
  try {
    do {
      const qs = proximo ? `&offset=${encodeURIComponent(String(proximo))}` : '';
      const r = await apiFetch(`/api/ml-status?provider=custos-sku&action=${plataforma}${qs}`, 45000);
      if (!r) { p.erro = 'Não foi possível buscar agora. Tente de novo em instantes.'; break; }
      if (r.error) { p.erro = r.error; break; }
      // A Amazon dedup só dentro de cada página de pedidos (ver comentário no
      // backend) — o mesmo SKU pode aparecer de novo numa página seguinte
      // (produto vendeu em vários pedidos). Sem isso aqui, "produto(s)
      // encontrado(s)" inflava a cada busca mesmo achando os mesmos SKUs.
      for (const it of (r.itens || [])) {
        const chave = normalizarSku(it.sku);
        if (chave && !p.skusVistos.has(chave)) { p.skusVistos.add(chave); p.itens.push(it); }
      }
      proximo = r.proximoOffset ?? null;
      p.cortado = !!r.cortado;
      paginas++;
    } while (proximo != null && paginas < CPD_TETO_PAGINAS);
  } finally {
    p.proximo = proximo;
    // Erro na primeira página (ou em qualquer retomada) não é "busca
    // concluída" — sem o `!p.erro` aqui, uma falha de rede na 1ª chamada
    // deixava p.cortado em false (nunca chegou a ser setado) e o catch virava
    // "concluído" com a tabela vazia, escondendo que a busca nem rodou.
    p.concluido = !p.erro && !p.cortado;
    p.buscando = false;
    desenhar();
  }
}

// ── Tiny (pré-preenche custo, não traz SKU novo) ────────────────────

async function verificarTiny() {
  const resp = await apiFetch('/api/ml-status?provider=custos-sku&action=tiny-status', 10000);
  estado.tiny.verificado = true;
  estado.tiny.conectado = !!(resp && resp.conectado);
  desenhar();
}

/** @param {string} token */
async function conectarTiny(token) {
  const limpo = token.trim();
  if (!limpo) return;
  estado.tiny.conectando = true;
  estado.tiny.erro = null;
  desenhar();
  const resp = await apiFetchComErro('/api/ml-status?provider=custos-sku&action=tiny-conectar', 10000, {
    method: 'POST', body: JSON.stringify({ token: limpo }),
  });
  estado.tiny.conectando = false;
  if (!resp || resp.error) {
    estado.tiny.erro = (resp && resp.error) || 'Não foi possível salvar o token agora. Tente de novo em instantes.';
    desenhar();
    return;
  }
  estado.tiny.conectado = true;
  estado.tiny.campoToken = '';
  desenhar();
}

async function desconectarTiny() {
  estado.tiny.conectando = true;
  desenhar();
  await apiFetch('/api/ml-status?provider=custos-sku&action=tiny-desconectar', 10000, { method: 'POST', body: '{}' });
  estado.tiny.conectando = false;
  estado.tiny.conectado = false;
  desenhar();
}

/** @param {string} sku @param {number} custo */
async function aplicarCustoTiny(sku, custo) {
  // Nunca sobrescreve um custo que o usuário já tem — o Tiny só preenche o
  // que está em branco (o próprio usuário avisou que o custo lá "está meio
  // desatualizado").
  if (estado.custos[sku] != null) return;
  estado.custos[sku] = custo;
  const db = /** @type {any} */ (window).db;
  if (db && typeof db.saveCustoPorSku === 'function') {
    const r = await db.saveCustoPorSku(sku, custo);
    if (r && r.erro) estado.erroCustos = r.erro;
  }
}

async function importarCustoTiny() {
  const semCusto = linhasUnificadas().filter((l) => estado.custos[l.sku] == null).map((l) => l.sku);
  if (!semCusto.length) return;
  estado.tiny.importando = true;
  estado.tiny.erro = null;
  estado.tiny.aguardando = false;
  estado.tiny.total = semCusto.length;
  estado.tiny.processados = 0;
  estado.tiny.atualizados = 0;
  desenhar();

  let offset = 0;
  let tentativasLimite = 0;
  try {
    do {
      const qs = new URLSearchParams({ skus: semCusto.join(','), offset: String(offset) });
      const r = await apiFetchComErro(`/api/ml-status?provider=custos-sku&action=tiny-custo&${qs.toString()}`, 45000);
      if (!r || r.error) { estado.tiny.erro = (r && r.error) || 'Não foi possível falar com o Tiny agora. Tente de novo em instantes.'; break; }
      if (!r.conectado) { estado.tiny.erro = 'Conexão com o Tiny perdida — reconecte o token.'; estado.tiny.conectado = false; break; }
      for (const res of (r.resultados || [])) {
        const sku = normalizarSku(res.sku);
        if (sku && Number.isFinite(res.custo)) { await aplicarCustoTiny(sku, res.custo); estado.tiny.atualizados++; }
      }
      estado.tiny.processados = r.processados;
      offset = r.proximoOffset;
      if (r.limitado) {
        // O Tiny recusa por excesso de acessos — não é erro definitivo:
        // espera um pouco e tenta de novo o MESMO trecho (proximoOffset já
        // aponta pra onde parou), até um teto de tentativas.
        tentativasLimite++;
        if (tentativasLimite > TINY_RETRY_MAX) {
          estado.tiny.erro = `O Tiny seguiu bloqueando por excesso de acessos mesmo depois de ${TINY_RETRY_MAX} tentativas — aguarde alguns minutos e clique em "Importar custo do Tiny" de novo (${estado.tiny.atualizados} custo(s) já preenchido(s) até agora).`;
          break;
        }
        estado.tiny.aguardando = true;
        desenhar();
        await new Promise((resolve) => setTimeout(resolve, TINY_RETRY_ESPERA_MS));
        estado.tiny.aguardando = false;
      } else {
        tentativasLimite = 0;
      }
      desenhar();
    } while (offset != null);
    // Terminou sem erro e sem achar nada: provavelmente nenhum SKU bateu com
    // o código cadastrado no Tiny (ou o custo lá está em branco) — sem isso o
    // botão volta ao normal sem dar nenhum sinal de que rodou.
    if (!estado.tiny.erro && estado.tiny.atualizados === 0) {
      estado.tiny.erro = 'Nenhum custo foi encontrado no Tiny para os SKUs buscados — confira se o código do produto lá é igual ao SKU do marketplace.';
    }
  } finally {
    estado.tiny.importando = false;
    estado.tiny.aguardando = false;
    desenhar();
  }
}

// ── Agrupamento ──────────────────────────────────────────────────────

/** @returns {LinhaUnificada[]} */
function linhasUnificadas() {
  /** @type {Map<string, LinhaUnificada>} */
  const porSku = new Map();
  for (const plataforma of /** @type {const} */ (['amazon', 'shopee', 'ml'])) {
    for (const it of estado.plataformas[plataforma].itens) {
      const sku = normalizarSku(it.sku);
      if (!sku) continue;
      const atual = porSku.get(sku) || { sku, titulo: null, plataformas: new Set() };
      atual.plataformas.add(plataforma);
      if (!atual.titulo && it.titulo) atual.titulo = it.titulo;
      porSku.set(sku, atual);
    }
  }
  return [...porSku.values()].sort((a, b) => {
    const semCustoA = estado.custos[a.sku] == null;
    const semCustoB = estado.custos[b.sku] == null;
    if (semCustoA !== semCustoB) return semCustoA ? -1 : 1;
    return a.sku.localeCompare(b.sku);
  });
}

// ── Tela ─────────────────────────────────────────────────────────────

/** @param {'shopee'|'ml'} plataforma */
function botaoBuscarPlataforma(plataforma) {
  const p = estado.plataformas[plataforma];
  const rotulo = PLATAFORMA_ROTULO[plataforma];
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '0.35rem' } },
    p.concluido
      ? Badge({ tone: 'success', icon: 'check_circle', children: `${rotulo}: busca concluída` })
      : Button({
        variant: p.itens.length ? 'outline' : 'primary', size: 'sm',
        children: p.buscando ? `Buscando ${rotulo}…` : (p.itens.length ? `Buscar mais da ${rotulo}` : `Buscar SKUs da ${rotulo}`),
        disabled: p.buscando,
        on: { click: () => buscarPlataforma(plataforma) },
      }),
    p.itens.length > 0 && h('span', { style: { fontSize: '0.78rem', color: 'var(--text-muted)' } },
      `${p.itens.length} produto(s) encontrado(s)`),
    p.erro && h('span', { style: { fontSize: '0.78rem', color: 'var(--danger)' } }, p.erro));
}

function blocoAmazon() {
  const p = estado.plataformas.amazon;
  const r = estado.amazonRelatorio;

  if (p.concluido) {
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '0.35rem' } },
      Badge({ tone: 'success', icon: 'check_circle', children: 'Amazon: catálogo completo carregado' }),
      h('span', { style: { fontSize: '0.78rem', color: 'var(--text-muted)' } }, `${p.itens.length} produto(s) encontrado(s)`),
      Button({
        variant: 'outline', size: 'sm',
        children: r.verificando ? 'Atualizando…' : 'Gerar relatório de novo',
        disabled: r.verificando,
        on: { click: () => verificarAmazon(true) },
      }));
  }

  if (r.status === 'IN_QUEUE' || r.status === 'IN_PROGRESS') {
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '0.35rem' } },
      Badge({ tone: 'warning', icon: 'hourglass_top', children: 'Amazon: relatório em andamento' }),
      h('span', { style: { fontSize: '0.78rem', color: 'var(--text-muted)' } },
        (r.solicitadoEm ? `Solicitado às ${dataHora(r.solicitadoEm)} — ` : '') + 'pode levar algumas horas na primeira vez.'),
      Button({
        variant: 'outline', size: 'sm',
        children: r.verificando ? 'Verificando…' : 'Verificar status',
        disabled: r.verificando,
        on: { click: () => verificarAmazon(false) },
      }));
  }

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '0.35rem' } },
    Button({
      variant: 'primary', size: 'sm',
      children: r.verificando ? 'Solicitando…' : 'Gerar relatório de catálogo da Amazon',
      disabled: r.verificando,
      on: { click: () => verificarAmazon(true) },
    }),
    r.erro && h('span', { style: { fontSize: '0.78rem', color: 'var(--danger)' } }, r.erro));
}

function blocoTiny() {
  const t = estado.tiny;
  if (!t.verificado) return null;

  if (!t.conectado) {
    return Card({
      compact: true,
      eyebrow: 'Opcional',
      title: 'Conectar o Tiny pra pré-preencher o custo',
      children: h('div', { style: { display: 'flex', flexDirection: 'column', gap: '0.6rem' } },
        h('p', { style: { color: 'var(--text-muted)', fontSize: '0.85rem' } },
          'Cole o token da API (v2) do Tiny — fica salvo só na sua conta. Ele não traz produto novo pra essa tabela, só ajuda a preencher o custo de quem já apareceu em algum marketplace.'),
        h('div', { style: { display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'flex-end' } },
          h('div', { style: { minWidth: '16rem', flex: '1' } }, Input({
            type: 'password',
            placeholder: 'Token da API do Tiny',
            value: t.campoToken,
            attrs: { 'aria-label': 'Token da API do Tiny' },
            on: {
              input: (e) => { t.campoToken = /** @type {HTMLInputElement} */ (e.target).value; },
              keydown: (e) => { if (/** @type {KeyboardEvent} */ (e).key === 'Enter') conectarTiny(t.campoToken); },
            },
          })),
          Button({
            variant: 'primary', size: 'sm',
            children: t.conectando ? 'Conectando…' : 'Conectar',
            disabled: t.conectando,
            on: { click: () => conectarTiny(t.campoToken) },
          })),
        t.erro && h('span', { style: { fontSize: '0.78rem', color: 'var(--danger)' } }, t.erro)),
    });
  }

  const todas = linhasUnificadas();
  const semCusto = todas.filter((l) => estado.custos[l.sku] == null).length;
  return Card({
    compact: true,
    eyebrow: 'Opcional',
    title: 'Tiny conectado',
    children: h('div', { style: { display: 'flex', flexDirection: 'column', gap: '0.5rem' } },
      h('div', { style: { display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' } },
        Badge({ tone: 'success', icon: 'check_circle', children: 'Conectado' }),
        Button({
          variant: 'primary', size: 'sm',
          children: t.aguardando ? 'Aguardando o Tiny liberar…' : t.importando ? `Importando… (${t.processados}/${t.total})` : 'Importar custo do Tiny',
          disabled: t.importando || semCusto === 0,
          on: { click: importarCustoTiny },
        }),
        Button({
          variant: 'outline', size: 'sm',
          children: 'Desconectar',
          disabled: t.conectando || t.importando,
          on: { click: desconectarTiny },
        })),
      todas.length === 0 && h('span', { style: { fontSize: '0.78rem', color: 'var(--text-muted)' } },
        'Primeiro busque os SKUs de Amazon, Shopee ou Mercado Livre acima — o Tiny só preenche custo de SKU que já apareceu na tabela.'),
      todas.length > 0 && semCusto === 0 && h('span', { style: { fontSize: '0.78rem', color: 'var(--text-muted)' } }, 'Nenhum SKU sem custo no momento.'),
      t.atualizados > 0 && h('span', { style: { fontSize: '0.78rem', color: 'var(--text-muted)' } },
        `${t.atualizados} custo(s) preenchido(s) pelo Tiny até agora.`),
      t.erro && h('span', { style: { fontSize: '0.78rem', color: 'var(--danger)' } }, t.erro)),
  });
}

/** @param {LinhaUnificada} l */
function celulaPlataformas(l) {
  return h('div', { style: { display: 'flex', gap: '0.3rem', flexWrap: 'wrap' } },
    [...l.plataformas].map((p) => Badge({ tone: 'neutral', children: PLATAFORMA_ROTULO[p] })));
}

/** @param {LinhaUnificada} l */
function celulaCusto(l) {
  const valor = estado.custos[l.sku];
  return Input({
    type: 'text',
    placeholder: 'Digite o custo',
    value: valor != null ? num(valor) : '',
    attrs: { inputmode: 'decimal', 'aria-label': 'Custo do produto, em reais, de ' + l.sku },
    on: {
      change: (e) => salvarCusto(l.sku, /** @type {HTMLInputElement} */ (e.target).value),
      keydown: (e) => { if (/** @type {KeyboardEvent} */ (e).key === 'Enter') /** @type {HTMLInputElement} */ (e.target).blur(); },
    },
  });
}

function campoBuscaSku() {
  return Input({
    type: 'search',
    id: 'cpd-busca-sku',
    placeholder: 'Pesquisar por SKU…',
    value: estado.filtro,
    attrs: { 'aria-label': 'Pesquisar por SKU' },
    on: { input: (e) => { estado.filtro = /** @type {HTMLInputElement} */ (e.target).value; desenhar(); } },
  });
}

function tela() {
  const todas = linhasUnificadas();
  const termo = estado.filtro.trim().toUpperCase();
  const linhas = termo
    ? todas.filter((l) => l.sku.includes(termo) || (l.titulo && l.titulo.toUpperCase().includes(termo)))
    : todas;
  const semCustoCount = linhas.filter((l) => estado.custos[l.sku] == null).length;

  return h('div', { className: 'cpd-grid' },
    Card({
      eyebrow: 'Precificação · Custos de produto',
      title: 'Custo unificado por SKU',
      children: h('div', {},
        h('p', { style: { color: 'var(--text-muted)', fontSize: '0.88rem', marginBottom: '1rem' } },
          'Busque os produtos de cada plataforma, cadastre o custo uma vez por SKU, e ele fica pronto pra usar em qualquer marketplace. Isso ainda não altera os painéis da Amazon, Shopee ou Mercado Livre — é só a coleta e o cadastro.'),
        estado.erroCustos && Alert({ tone: 'danger', title: 'Erro ao carregar/salvar custos', children: estado.erroCustos }),
        h('div', { style: { display: 'flex', gap: '1.5rem', flexWrap: 'wrap', marginBottom: '1.25rem' } },
          blocoAmazon(), botaoBuscarPlataforma('shopee'), botaoBuscarPlataforma('ml'))),
    }),
    blocoTiny(),
    todas.length > 0 && h('div', { style: { maxWidth: '20rem' } }, campoBuscaSku()),
    linhas.length === 0
      ? Card({
        children: EmptyState({
          icon: 'inventory_2',
          title: todas.length === 0 ? 'Nenhum produto buscado ainda' : 'Nenhum SKU encontrado para essa busca',
          children: todas.length === 0
            ? 'Clique em um dos botões acima pra trazer os SKUs de cada plataforma.'
            : 'Tente outro trecho do SKU ou do nome do produto.',
        }),
      })
      : Card({
        compact: true,
        children: h('div', {},
          DataTable({
            columns: [
              { key: 'sku', label: 'SKU', primary: true, render: (/** @type {LinhaUnificada} */ l) => h('div', {}, h('strong', {}, l.sku), l.titulo && h('div', { style: { color: 'var(--text-muted)', fontSize: '0.8rem' } }, l.titulo)) },
              { key: 'plataformas', label: 'Onde aparece', render: celulaPlataformas },
              { key: 'custo', label: 'Custo do produto', render: celulaCusto },
            ],
            rows: linhas,
          }),
          semCustoCount > 0 && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.82rem', marginTop: '0.75rem' } },
            `${semCustoCount} produto(s) sem custo cadastrado.`)),
      }),
  );
}

function desenhar() {
  const raiz = document.getElementById('custos-produto-raiz');
  if (!raiz) return;
  const ativo = document.activeElement;
  const restaurarBusca = ativo instanceof HTMLInputElement && ativo.id === 'cpd-busca-sku'
    ? ativo.selectionStart
    : null;
  try {
    raiz.replaceChildren(tela());
    if (restaurarBusca != null) {
      const campo = /** @type {HTMLInputElement | null} */ (document.getElementById('cpd-busca-sku'));
      if (campo) { campo.focus(); campo.setSelectionRange(restaurarBusca, restaurarBusca); }
    }
  } catch (e) {
    console.error('[Impoclick] falha ao desenhar Custos de produto:', e);
    raiz.replaceChildren(Alert({
      tone: 'danger', title: 'A tela não conseguiu montar',
      children: 'Recarregue a página (F5). Se continuar, me avise: ' + (e instanceof Error ? e.message : String(e)),
    }));
  }
}

let carregouUmaVez = false;
async function abrir() {
  desenhar();
  if (!carregouUmaVez) {
    carregouUmaVez = true;
    await buscarCustos();
    // Só checa o estado de um relatório que talvez já exista (recarregar a
    // página não devia perder o progresso) — não cria um novo sozinho.
    await verificarAmazon(false);
    await verificarTiny();
  }
}

document.addEventListener('impoclick:tela', (e) => {
  const d = /** @type {CustomEvent<{ id: string }>} */ (e).detail;
  if (d && d.id === 'view-product-costs') abrir();
});

document.addEventListener('click', (e) => {
  const alvo = e.target;
  if (alvo instanceof Element && alvo.closest('[data-view="view-product-costs"]')) setTimeout(abrir, 0);
});
