// @ts-check
/**
 * Painel da Amazon: pedidos/taxas (SP-API) e gasto com anúncios (Ads API) —
 * duas conexões independentes, cada uma com seu próprio card nesta tela.
 *
 * SP-API: app PRIVADO — só a conta principal do Impoclick está autoautorizada
 * (ver api/_amazon-helper.js e a memória do projeto). Por isso esse card não
 * tem botão de "Conectar": quem não está conectado só vê um aviso.
 *
 * Amazon Ads: conexão separada, com OAuth de redirect de verdade (botão
 * "Conectar" fica em Configurações → Integrações, não aqui — ver
 * api/_amazon-ads-helper.js). O gasto por produto vem de um relatório
 * ASSÍNCRONO da Amazon (pode levar até 3h a primeira vez) que um cron diário
 * busca e grava no banco; esta tela só LÊ o que já foi salvo, nunca pede o
 * relatório na hora do clique.
 *
 * Produtos/catálogo da Amazon (fora de anúncios) ficam de fora por enquanto —
 * a SP-API exige um fluxo assíncrono de relatório pra listar anúncios.
 */
import { Card, Button, Alert, EmptyState, DataTable, Input, Select, Badge, SegmentedControl, h } from './design-system/components/index.js';

// 5 opções (7/15/30/60/90) — Select, não SegmentedControl, que é só até 4
// opções (ver design-system/components/forms/SegmentedControl.js).
const PERIODOS_MARGEM = [7, 15, 30, 60, 90];

/**
 * @typedef {{ asin: string, sku: string | null, campaign_id: string, campaign_name: string | null,
 *   impressoes: number, cliques: number, gasto: number, vendas_atribuidas: number,
 *   pedidos_atribuidos: number, periodo_inicio: string, periodo_fim: string }} ProdutoAnunciado
 */

/**
 * @typedef {{ sku: string, unidades: number, precoMedioUn: number | null,
 *   taxaMediaUn: number | null, taxasPorTipo: Array<{ tipo: string, valorUn: number | null }>,
 *   moeda: string | null, pedidos: number, asin: string | null, titulo: string | null }} ItemMargem
 */

// Rótulos conhecidos de FeeType da Amazon (Finances API) — qualquer tipo que
// a Amazon mandar e não estiver aqui aparece com o próprio código, sem travar.
const AMAZON_FEE_TIPO_ROTULO = {
  Commission: 'Comissão da categoria',
  FBAPerUnitFulfillmentFee: 'Fulfillment do FBA (picking/packing/envio)',
  FBAPerOrderFulfillmentFee: 'Fulfillment do FBA (por pedido)',
  FBAWeightBasedFee: 'Fulfillment do FBA (por peso)',
  TechnologyFee: 'Taxa de tecnologia',
  GiftwrapFee: 'Embalagem para presente',
  GiftwrapChargeback: 'Estorno de embalagem para presente',
  VariableClosingFee: 'Taxa variável de fechamento',
  FixedClosingFee: 'Taxa fixa de fechamento',
  RefundCommission: 'Estorno de comissão (devolução)',
  DigitalServicesFee: 'Taxa de serviços digitais',
  ShippingChargeback: 'Estorno de frete',
};

// Exportado (junto com abrir/resumoLiquidoMargem) pro painel consolidado da
// página inicial (home-resumo.js) reusar a MESMA busca/conta — sem isso,
// o resumo geral duplicaria a lógica de taxas/Ads/custo e podia divergir
// do painel da Amazon.
export const estado = {
  /** @type {{ connected: boolean, motivo?: string, error?: string } | null} */
  status: null,
  ads: {
    /** @type {{ connected: boolean, motivo?: string, error?: string, fonte?: 'api' | 'csv', relatorioAtualizadoEm?: string | null } | null} */
    status: null,
    /** @type {ProdutoAnunciado[]} */
    produtos: [],
    /** @type {string | null} */
    erro: null,
    enviandoCsv: false,
    /** @type {string | null} Erro ao interpretar/enviar o CSV do relatório de anúncios. */
    erroCsv: null,
    // Ordenação clicável da tabela "Ver gasto por produto/campanha" — pedido
    // do usuário pra achar rápido o que está com ACOS alto ou vendas no
    // negativo sem precisar rolar a lista toda.
    ordenar: { coluna: 'resultado', desc: false },
  },
  margem: {
    carregando: false,
    carregouUmaVez: false,
    // Somas brutas por SKU do resumo pré-calculado (ver buscarMargem) —
    // "itens" (derivado, pra tela) é recalculado destas somas a cada leitura.
    /** @type {Record<string, { sku: string, unidades: number, receita: number, taxas: number, porTipo: Record<string, number>, moeda: string | null, pedidos: number }>} */
    bruto: {},
    /** @type {ItemMargem[]} */
    itens: [],
    pedidosAnalisados: 0,
    pedidosComErro: 0,
    cortado: false,
    // Pré-cálculo de 90 dias em segundo plano ainda não rodou nenhuma vez
    // (ver handleMargemCron em api/ml-status.js) — fica true enquanto a tela
    // espera o cron terminar e ainda não tem nenhum resumo completo pra
    // mostrar.
    calculandoEmSegundoPlano: false,
    // Janela de dias realmente usada na última leitura do cache — pedido do
    // usuário pra não ratear gasto de Ads de N dias por unidades de uma
    // janela diferente (ver buscarMargem/contaMargemItem).
    diasJanelaUsada: 30,
    // Período escolhido À MÃO no seletor da tela (7/15/30/60/90) — sobrepõe o
    // ajuste automático pela janela do relatório de Ads (diasPeriodoAds) até
    // o usuário escolher outro. null = segue o automático de sempre.
    /** @type {number | null} */
    diasEscolhidos: null,
    /** @type {string | null} */
    erro: null,
    /** @type {string | null} SKU com o detalhamento da taxa aberto no momento. */
    detalheSku: null,
  },
  /** @type {Record<string, number>} Custo cadastrado por SKU — mesma tabela ml_item_costs do ML/Patrocinados, chave prefixada "amz:" pra não colidir com um MLB. */
  custos: {},
  impostoPct: 0,
  custosCarregados: false,
  // Estado aberto/fechado dos <details> da tela — precisa ser lembrado à
  // parte porque desenhar() reconstrói o DOM inteiro a cada chamada (ex.: a
  // cada tecla salva um custo), o que resetaria qualquer <details open>
  // nativo pro estado fechado de novo.
  ui: { custoAberto: false, anunciosAberto: false, filtroMargem: '', faixaMargem: '' },
};

/** @param {string} path @param {number} [timeoutMs] @param {{ method?: string, body?: string }} [opts] */
async function amazonApiFetch(path, timeoutMs, opts) {
  const api = /** @type {any} */ (window).mlApiFetch;
  if (typeof api !== 'function') return null;
  return await api(path, timeoutMs, opts);
}

// ── Formatação ────────────────────────────────────────────────────────

/** @param {number} v */
const num = (v) => (Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** @param {number | null | undefined} v @param {string | null | undefined} moeda */
const dinheiro = (v, moeda) => (v == null ? '—' : (moeda === 'USD' ? 'US$ ' : 'R$ ') + num(v));
/** @param {number} gasto @param {number} vendas */
const acos = (gasto, vendas) => (vendas > 0 ? num((gasto / vendas) * 100) + '%' : '—');
// Margem SOBRE O PREÇO DE VENDA (o que sobra do que entrou), não markup sobre
// o custo: num produto de R$ 100 com R$ 60 de custo isto dá 40%, não 66,7%.
// Mantém o sinal: prejuízo aparece como -12,4%, nunca em módulo.
/** @param {number | null | undefined} v */
const margemPct = (v) => (v == null ? '—' : `${(v * 100).toFixed(1).replace('.', ',')}%`);
/** @param {string | null | undefined} iso */
function tempoRelativo(iso) {
  if (!iso) return null;
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (min < 60) return `há ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `há ${h}h`;
  return `há ${Math.round(h / 24)} dias`;
}

// ── Upload manual do relatório de anúncios (CSV) ────────────────────────
// A Amazon rejeitou nosso pedido de acesso à Advertising API (exige cadastro
// na Partner Network — ver memória do projeto), então por enquanto é a única
// forma de trazer o gasto por produto sem depender da API. O arquivo é o
// relatório de "Produto anunciado" (Sponsored Products) baixado direto do
// Amazon Ads console. Como nunca testamos contra um arquivo real, o
// reconhecimento de colunas é por palavra-chave (pt-BR e en-US) em vez de
// nome exato — e, se não achar nada, a mensagem de erro devolve os
// cabeçalhos encontrados pra eu conseguir ajustar os candidatos depois.

/** @param {string} s */
function normalizarCabecalho(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

/** @param {string | undefined} s */
function numeroFlexivel(s) {
  if (s == null) return 0;
  let t = String(s).trim().replace(/[^\d,.-]/g, '');
  if (!t) return 0;
  const iVirgula = t.lastIndexOf(',');
  const iPonto = t.lastIndexOf('.');
  if (iVirgula !== -1 && iPonto !== -1) {
    t = iVirgula > iPonto ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '');
  } else if (iVirgula !== -1) {
    t = t.replace(',', '.');
  }
  const n = parseFloat(t);
  return isNaN(n) ? 0 : n;
}

// Impressões/cliques/pedidos são sempre inteiros — diferente de gasto/vendas,
// um único separador aqui é sempre agrupamento de milhar (ex.: "1.234" ou
// "1,234" = 1234), nunca casa decimal. numeroFlexivel erraria esse caso porque
// não dá pra saber a casa decimal de um separador sozinho sem saber se o
// campo pode ter fração.
/** @param {string | undefined} s */
function numeroInteiro(s) {
  if (s == null) return 0;
  const digitos = String(s).replace(/[^\d]/g, '');
  return digitos ? parseInt(digitos, 10) : 0;
}

// Parser de CSV com aspas (campanha pode ter vírgula no nome) e delimitador
// detectado sozinho (`,` ou `;`, dependendo de onde a Amazon exportou).
/** @param {string} texto @returns {string[][]} */
function parseLinhasCsv(texto) {
  const semBom = String(texto || '').replace(/^﻿/, '');
  const primeiraLinha = semBom.slice(0, semBom.search(/\r?\n/) === -1 ? semBom.length : semBom.search(/\r?\n/));
  const delimitador = (primeiraLinha.split(';').length > primeiraLinha.split(',').length) ? ';' : ',';

  const linhas = /** @type {string[][]} */ ([]);
  let linhaAtual = /** @type {string[]} */ ([]);
  let campoAtual = '';
  let dentroDeAspas = false;
  for (let i = 0; i < semBom.length; i++) {
    const c = semBom[i];
    if (dentroDeAspas) {
      if (c === '"') {
        if (semBom[i + 1] === '"') { campoAtual += '"'; i++; } else dentroDeAspas = false;
      } else campoAtual += c;
    } else if (c === '"') {
      dentroDeAspas = true;
    } else if (c === delimitador) {
      linhaAtual.push(campoAtual); campoAtual = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && semBom[i + 1] === '\n') i++;
      linhaAtual.push(campoAtual); campoAtual = '';
      linhas.push(linhaAtual); linhaAtual = [];
    } else {
      campoAtual += c;
    }
  }
  if (campoAtual !== '' || linhaAtual.length) { linhaAtual.push(campoAtual); linhas.push(linhaAtual); }
  return linhas.filter((l) => l.some((c) => c.trim() !== ''));
}

// Meses abreviados em pt-BR, como a Amazon escreve em "Intervalo de datas"
// (ex.: "19 de set. de 2026 - 17 de dez. de 2026"). O relatório pode cobrir
// 7, 30 ou 90 dias — sem ler essa coluna, o sistema assumiria sempre 30 dias
// e o gasto de Ads ficaria inflado (ou diluído) por unidade vendida.
const MESES_PT_ABREV = { jan: 0, fev: 1, mar: 2, abr: 3, mai: 4, jun: 5, jul: 6, ago: 7, set: 8, out: 9, nov: 10, dez: 11 };

/** @param {string | undefined} texto @returns {{ inicio: string, fim: string, dias: number } | null} */
function parseIntervaloDatasAds(texto) {
  if (!texto) return null;
  const re = /(\d{1,2})\s*de\s*([a-zç]{3})\.?\s*de\s*(\d{4})/gi;
  const datas = [];
  let m;
  while (datas.length < 2 && (m = re.exec(texto))) {
    const mes = MESES_PT_ABREV[m[2].toLowerCase()];
    if (mes == null) continue;
    datas.push(new Date(Date.UTC(Number(m[3]), mes, Number(m[1]))));
  }
  if (datas.length !== 2) return null;
  const [inicio, fim] = datas;
  const dias = Math.round((fim.getTime() - inicio.getTime()) / 86400000) + 1;
  if (dias < 1 || dias > 400) return null;
  return { inicio: inicio.toISOString().slice(0, 10), fim: fim.toISOString().slice(0, 10), dias };
}

/** @type {Record<string, { exatos: string[], parciais: string[], excluir?: string[] }>} */
// Candidatos confirmados contra um relatório real (18/12/2026): a Amazon não usa
// "ASIN" nem "Pedidos" no cabeçalho — usa "Identificador do produto anunciado" e
// "Compras". "Custo total"/"Vendas"/"Compras" plain (sem qualificador) existem
// lado a lado com variantes "(promovidas)"/"(aura)"/"(clientes novos...)" que
// têm a mesma palavra — por isso essas entram como candidato EXATO (igualdade,
// não substring), pra nunca casar com a variante errada.
const CAMPOS_CSV_ADS = {
  intervaloDatas: { exatos: ['intervalo de datas', 'date range', 'reporting range'], parciais: ['intervalo de datas', 'date range'] },
  asin: {
    exatos: ['identificador do produto anunciado', 'advertised product id', 'asin anunciado', 'advertised asin', 'asin'],
    parciais: ['identificador do produto anunciado', 'asin'],
  },
  sku: { exatos: ['sku anunciado', 'advertised sku', 'sku'], parciais: ['sku'] },
  campaignName: { exatos: ['nome da campanha', 'campaign name'], parciais: ['campanha', 'campaign'] },
  impressoes: { exatos: ['impressoes', 'impressions'], parciais: ['impress'] },
  cliques: { exatos: ['cliques', 'clicks', 'cliques em anuncios'], parciais: ['clique', 'click'], excluir: ['ctr', 'custo', 'cost', 'cpc', '%'] },
  gasto: {
    exatos: ['custo total', 'custo', 'gasto', 'spend', 'cost'],
    parciais: ['custo', 'gasto', 'spend', 'cost'],
    excluir: ['clique', 'click', 'cpc', 'per click', 'por clique', 'compra'],
  },
  vendasAtribuidas: {
    exatos: ['vendas', 'vendas totais', 'total sales', 'vendas em 7 dias', 'sales'],
    parciais: ['venda', 'sales'],
    excluir: ['roas', 'acos', 'promov', 'aura', 'nova', 'novos'],
  },
  pedidosAtribuidos: {
    exatos: ['compras', 'pedidos em 7 dias (#)', 'pedidos totais', 'orders', 'pedidos'],
    parciais: ['compra', 'pedido', 'order'],
    excluir: ['custo', 'taxa', 'roas', 'promov', 'aura', 'nova', 'novos'],
  },
};

/** @param {string[]} cabecalhosNorm @param {{ exatos: string[], parciais: string[], excluir?: string[] }} spec */
function acharIndiceColuna(cabecalhosNorm, spec) {
  for (const cand of spec.exatos) {
    const i = cabecalhosNorm.indexOf(cand);
    if (i !== -1) return i;
  }
  const excluir = spec.excluir || [];
  for (let i = 0; i < cabecalhosNorm.length; i++) {
    const h = cabecalhosNorm[i];
    if (excluir.some((ex) => h.includes(ex))) continue;
    if (spec.parciais.some((p) => h.includes(p))) return i;
  }
  return -1;
}

/**
 * @param {string} texto
 * @returns {{ linhas: Array<{ asin: string, sku: string, campaignName: string, impressoes: number, cliques: number, gasto: number, vendasAtribuidas: number, pedidosAtribuidos: number }>, cabecalhos: string[], periodo: { inicio: string, fim: string, dias: number } | null }}
 */
function interpretarCsvAds(texto) {
  const linhasCsv = parseLinhasCsv(texto);
  const cabecalhos = linhasCsv[0] || [];
  if (linhasCsv.length < 2) return { linhas: [], cabecalhos, periodo: null };

  const cabecalhosNorm = cabecalhos.map(normalizarCabecalho);
  /** @type {Record<string, number>} */
  const indice = {};
  for (const campo of Object.keys(CAMPOS_CSV_ADS)) {
    indice[campo] = acharIndiceColuna(cabecalhosNorm, CAMPOS_CSV_ADS[campo]);
  }
  if (indice.asin === -1) return { linhas: [], cabecalhos, periodo: null };

  let periodo = null;
  const resultado = [];
  for (const cols of linhasCsv.slice(1)) {
    const asin = (cols[indice.asin] || '').trim();
    if (!asin) continue;
    if (!periodo && indice.intervaloDatas !== -1) periodo = parseIntervaloDatasAds(cols[indice.intervaloDatas]);
    resultado.push({
      asin,
      sku: indice.sku !== -1 ? (cols[indice.sku] || '').trim() : '',
      campaignName: indice.campaignName !== -1 ? (cols[indice.campaignName] || '').trim() : '',
      impressoes: indice.impressoes !== -1 ? numeroInteiro(cols[indice.impressoes]) : 0,
      cliques: indice.cliques !== -1 ? numeroInteiro(cols[indice.cliques]) : 0,
      gasto: indice.gasto !== -1 ? numeroFlexivel(cols[indice.gasto]) : 0,
      vendasAtribuidas: indice.vendasAtribuidas !== -1 ? numeroFlexivel(cols[indice.vendasAtribuidas]) : 0,
      pedidosAtribuidos: indice.pedidosAtribuidos !== -1 ? numeroInteiro(cols[indice.pedidosAtribuidos]) : 0,
    });
  }
  return { linhas: resultado, cabecalhos, periodo };
}

/** @param {Event} e */
async function onArquivoCsvAds(e) {
  const input = /** @type {HTMLInputElement} */ (e.target);
  const file = input.files && input.files[0];
  if (!file) return;

  estado.ads.erroCsv = null;
  const texto = await file.text();
  const { linhas, cabecalhos, periodo } = interpretarCsvAds(texto);

  if (!linhas.length) {
    estado.ads.erroCsv = cabecalhos.length
      ? 'Não reconheci as colunas do arquivo (preciso achar ao menos uma coluna de ASIN). Cabeçalhos encontrados: ' + cabecalhos.join(', ')
      : 'Não consegui ler esse arquivo como CSV. Confira se é o relatório certo.';
    input.value = '';
    desenhar();
    return;
  }

  estado.ads.enviandoCsv = true;
  desenhar();

  const corpo = { linhas };
  if (periodo) { corpo.periodoInicio = periodo.inicio; corpo.periodoFim = periodo.fim; }
  const r = await amazonApiFetch('/api/ml-status?provider=amazon-ads&action=upload-csv', 20000, {
    method: 'POST',
    body: JSON.stringify(corpo),
  });

  estado.ads.enviandoCsv = false;
  input.value = '';
  if (!r || !r.ok) {
    estado.ads.erroCsv = 'Não consegui enviar o arquivo agora. Tente de novo em instantes.';
    desenhar();
    return;
  }

  await buscarStatusAds();
  desenhar();
}

function blocoUploadCsvAds() {
  const idInput = 'amp-ads-csv-input';
  return h('div', { className: 'amp-ads-csv', style: { marginTop: 'var(--space-3)' } },
    h('input', {
      attrs: { type: 'file', accept: '.csv,text/csv', id: idInput },
      style: { display: 'none' },
      on: { change: onArquivoCsvAds },
    }),
    Button({
      variant: 'outline', size: 'sm', iconLeft: 'upload_file',
      children: estado.ads.enviandoCsv ? 'Enviando…' : 'Enviar relatório CSV da Amazon Ads',
      disabled: estado.ads.enviandoCsv,
      on: { click: () => { const el = document.getElementById(idInput); if (el instanceof HTMLInputElement) el.click(); } },
    }),
    h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: 'var(--space-2)' } },
      'Sem precisar da API: baixe o relatório "Produto anunciado" em Amazon Ads → Relatórios (Sponsored Products) e envie o CSV aqui.'),
    estado.ads.erroCsv && h('p', { style: { color: 'var(--danger)', fontSize: '0.8rem', marginTop: 'var(--space-2)' } }, estado.ads.erroCsv));
}

// ── Dados ────────────────────────────────────────────────────────────

async function buscarStatus() {
  const r = await amazonApiFetch('/api/ml-status?provider=amazon', 10000);
  estado.status = r || { connected: false, motivo: 'falha_rede' };
  desenhar();
}

async function buscarStatusAds() {
  const r = await amazonApiFetch('/api/ml-status?provider=amazon-ads', 10000);
  estado.ads.status = r || { connected: false, motivo: 'falha_rede' };
  desenhar();
  if (estado.ads.status.connected) await buscarProdutosAds();
}

async function buscarProdutosAds() {
  const r = await amazonApiFetch('/api/ml-status?provider=amazon-ads&action=dados', 15000);
  if (!r) {
    estado.ads.erro = 'Não foi possível carregar os dados de anúncios agora. Tente de novo em instantes.';
    desenhar();
    return;
  }
  estado.ads.erro = null;
  estado.ads.produtos = r.produtos || [];
  desenhar();
}

// Prefixo pra reaproveitar a mesma tabela ml_item_costs do Mercado Livre
// (Catálogos/Patrocinados) sem um SKU da Amazon colidir com um id MLB —
// ver AGENTS.md: "Custo do produto e imposto são compartilhados entre telas".
const CHAVE_CUSTO = (/** @type {string} */ sku) => 'amz:' + sku;

/** @param {string} texto */
function lerNumero(texto) {
  const v = Number(String(texto).replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(v) && v >= 0 ? v : null;
}

async function buscarCustos() {
  const db = /** @type {any} */ (window).db;
  if (!db || typeof db.getAdsMargemDados !== 'function') return;
  const r = await db.getAdsMargemDados();
  if (r.erro) return;
  // Mescla por cima do que já estava — nunca sobrescreve um custo que o
  // usuário já tenha editado localmente enquanto essa busca ainda rodava.
  estado.custos = { ...r.dados.custos, ...estado.custos };
  if (r.dados.impostoPct != null) estado.impostoPct = r.dados.impostoPct;
  estado.custosCarregados = true;
}

/** @param {string} sku @param {string} texto */
async function salvarCusto(sku, texto) {
  const chave = CHAVE_CUSTO(sku);
  const valor = String(texto).trim() === '' ? null : lerNumero(texto);
  if (valor == null && String(texto).trim() !== '') return;
  if (valor == null) delete estado.custos[chave]; else estado.custos[chave] = valor;
  desenhar();
  const db = /** @type {any} */ (window).db;
  if (db && typeof db.saveItemCost === 'function') await db.saveItemCost(chave, valor);
}

// Soma as somas BRUTAS de uma página nova (offset) às já acumuladas — nunca
// sobrescreve, senão cada clique em "continuar carregando" apagaria o que já
// tinha sido somado nas páginas anteriores.
/** @param {Array<{ sku: string, unidades: number, receita: number, taxas: number, porTipo: Record<string, number>, moeda: string | null, pedidos: number, asin: string | null, titulo: string | null }>} lote */
function mesclarBrutoMargem(lote) {
  for (const it of lote) {
    const atual = estado.margem.bruto[it.sku] || { sku: it.sku, unidades: 0, receita: 0, taxas: 0, porTipo: {}, moeda: null, pedidos: 0, asin: null, titulo: null };
    atual.unidades += it.unidades;
    atual.receita += it.receita;
    atual.taxas += it.taxas;
    atual.pedidos += it.pedidos;
    atual.moeda = atual.moeda || it.moeda;
    atual.asin = atual.asin || it.asin;
    atual.titulo = atual.titulo || it.titulo;
    Object.entries(it.porTipo || {}).forEach(([tipo, valor]) => {
      atual.porTipo[tipo] = (atual.porTipo[tipo] || 0) + valor;
    });
    estado.margem.bruto[it.sku] = atual;
  }
}

/** @returns {ItemMargem[]} */
function derivarItensMargem() {
  return Object.values(estado.margem.bruto)
    .map((it) => ({
      sku: it.sku,
      unidades: it.unidades,
      precoMedioUn: it.unidades > 0 ? it.receita / it.unidades : null,
      taxaMediaUn: it.unidades > 0 ? it.taxas / it.unidades : null,
      taxasPorTipo: Object.entries(it.porTipo)
        .map(([tipo, valor]) => ({ tipo, valorUn: it.unidades > 0 ? valor / it.unidades : null }))
        .sort((a, b) => (b.valorUn || 0) - (a.valorUn || 0)),
      moeda: it.moeda,
      pedidos: it.pedidos,
      asin: it.asin,
      titulo: it.titulo,
    }))
    .sort((a, b) => b.unidades - a.unidades);
}

// Busca por nome OU SKU na tabela "Margem por produto" (ver estado.ui.filtroMargem)
// — pedido do usuário depois de confundir dois SKUs quase iguais (mesmo título,
// um com "_FBA2" a mais no código) numa lista de 60+ produtos.
/** @returns {ItemMargem[]} */
function itensMargemFiltrados() {
  const termo = estado.ui.filtroMargem.trim().toLowerCase();
  const faixa = LIMIAR_FAIXA_MARGEM[estado.ui.faixaMargem];
  return estado.margem.itens.filter((it) => {
    if (termo && !(it.sku.toLowerCase().includes(termo) || (it.titulo || '').toLowerCase().includes(termo))) return false;
    if (faixa) {
      const c = contaMargemItem(it);
      if (!c) return false;
      if (faixa.acima ? c.lucroPct < faixa.valor : c.lucroPct >= faixa.valor) return false;
    }
    return true;
  });
}

// Botão rápido pra achar quem está vendendo com pouca (ou nenhuma) margem, ou
// quem está saudável (> 20%) — sem rolar a lista toda — mesmo recorte nos
// três painéis (ML, Amazon, Shopee). Usa a margem FINAL (já com Ads, quando
// houver gasto rateado).
const FAIXAS_MARGEM = /** @type {const} */ ([
  { value: '', label: 'Todos' },
  { value: 'acima20', label: '> 20%' },
  { value: '10', label: '< 10%' },
  { value: 'prejuizo', label: 'Prejuízo' },
]);
/** @type {Record<string, { valor: number, acima?: boolean }>} */
const LIMIAR_FAIXA_MARGEM = { acima20: { valor: 0.20, acima: true }, 10: { valor: 0.10 }, prejuizo: { valor: 0 } };

function seletorFaixaMargem() {
  return SegmentedControl({
    options: FAIXAS_MARGEM,
    value: estado.ui.faixaMargem,
    onChange: (v) => { estado.ui.faixaMargem = v; desenhar(); },
  });
}

/** @param {number} dias */
function trocarPeriodoMargem(dias) {
  if (dias === (estado.margem.diasEscolhidos ?? estado.margem.diasJanelaUsada)) return;
  estado.margem.diasEscolhidos = dias;
  return buscarMargem();
}

// Exportado só pro seletor de período da Visão Geral (home-resumo.js) —
// sem isto, a Página Inicial somava 30 dias de Shopee/ML contra a janela do
// último relatório de Ads importado na Amazon (diasPeriodoAds, pode ser
// 60/90), misturando períodos diferentes sob o mesmo rótulo.
export { trocarPeriodoMargem as trocarPeriodo };

// Lê o resumo pré-calculado em segundo plano por um cron (a cada 15 min, ver
// handleMargemCron/cicloMargemCronAmazon em api/ml-status.js) em vez de
// recalcular ao vivo toda vez que a aba abre — a Finances API paginada
// direto da tela já levou a conta a precisar de várias rodadas automáticas
// (até ~35s cada) numa conta grande. Qualquer período (7 a 90 dias) é um
// recorte instantâneo do mesmo cache de 90 dias.
async function buscarMargem() {
  if (!estado.custosCarregados) await buscarCustos();
  // Com um período escolhido à mão no seletor, ele manda — senão, mesmo
  // pedido de sempre: se já tem um relatório de Ads carregado cobrindo mais
  // que 30 dias, lê pedidos/unidades na MESMA janela, em vez de sempre
  // travar em 30 dias — ratear gasto de 90 dias por unidades de só 30 dias
  // infla o custo por unidade quando as vendas recentes caem (ex.: produto
  // fica sem estoque). Ver diasPeriodoAds() e contaMargemItem().
  const dias = estado.margem.diasEscolhidos != null
    ? estado.margem.diasEscolhidos
    : (estado.ads.produtos.length ? diasPeriodoAds() : 30);
  estado.margem.carregando = true;
  estado.margem.erro = null;
  desenhar();

  const cache = await amazonApiFetch(`/api/ml-status?provider=amazon&action=margem-cache&dias=${dias}`, 15000);
  estado.margem.carregando = false;
  estado.margem.carregouUmaVez = true;
  if (!cache) {
    estado.margem.erro = 'Não foi possível calcular a margem agora. Tente de novo em instantes.';
    desenhar();
    return;
  }
  if (!cache.pronto) {
    estado.margem.calculandoEmSegundoPlano = true;
    estado.margem.erro = cache.erro || null;
    desenhar();
    return;
  }
  estado.margem.calculandoEmSegundoPlano = false;
  estado.margem.diasJanelaUsada = dias;
  estado.margem.bruto = {};
  mesclarBrutoMargem(cache.resumo.itens || []);
  estado.margem.itens = derivarItensMargem();
  estado.margem.pedidosAnalisados = cache.resumo.pedidosAnalisados || 0;
  estado.margem.pedidosComErro = cache.resumo.pedidosComErro || 0;
  estado.margem.cortado = !!cache.resumo.cortado;
  desenhar();
}

// ── Tela ─────────────────────────────────────────────────────────────

function blocoSpApi() {
  if (estado.status == null) {
    return Card({ children: h('p', { style: { color: 'var(--text-muted)' } }, 'Verificando conexão com a Amazon…') });
  }

  if (!estado.status.connected) {
    const motivo = estado.status.motivo;
    if (motivo === 'nao_conectado') {
      return Card({
        children: EmptyState({
          icon: 'storefront',
          title: 'Conexão com a Amazon ainda não disponível para esta conta',
          children: 'Hoje a integração com a Amazon funciona só para a conta principal do Impoclick (app privado na SP-API). Em breve, qualquer usuário vai poder conectar a própria conta de vendedor da Amazon por aqui.',
        }),
      });
    }
    const mensagens = {
      expirado: 'O acesso à sua conta da Amazon expirou ou foi revogado. É preciso autoautorizar o app de novo no Seller Central e salvar um novo token.',
      falha_rede: 'Não foi possível falar com o servidor agora. Tente recarregar a página (F5).',
    };
    return Card({
      children: Alert({
        tone: 'danger',
        title: 'Não foi possível verificar a conexão com a Amazon',
        children: mensagens[motivo] || (estado.status.error || 'Tente recarregar a página (F5). Se persistir, me avise.') + ' (motivo: ' + motivo + ')',
      }),
    });
  }

  // Conectado: nada pra mostrar aqui — vendas, pedidos e líquido já estão
  // no card "Quanto está sobrando líquido" (blocoVisaoLiquida). A lista de
  // pedidos e o gráfico por dia saíram da tela por pedido do usuário ("não
  // quero muitas informações... quero algo enxuto"); buscarResumoPedidos
  // continua rodando em segundo plano só pra alimentar a dica de
  // cancelamento (gerarDicas).
  return null;
}

/** @param {ProdutoAnunciado} p */
function celulaResultadoAds(p) {
  const resultado = p.vendas_atribuidas - p.gasto;
  return h('strong', { style: { color: resultado >= 0 ? 'var(--success)' : 'var(--danger)' } }, dinheiro(resultado, 'BRL'));
}

// SKU é o elo entre a linha de ASIN+campanha (estado.ads.produtos, o que o
// relatório da Amazon Ads dá) e o item da margem (estado.margem.itens, o que
// a Finances API dá) — é de lá que vêm "unidades vendidas" e o TACOS pedidos
// nesta tabela, já que o relatório de Ads sozinho não sabe o total vendido.
/** @param {string | null | undefined} sku @returns {ItemMargem | undefined} */
function itemPorSkuAds(sku) {
  return sku ? estado.margem.itens.find((x) => x.sku === sku) : undefined;
}

/** @param {ProdutoAnunciado} p @param {string} coluna @returns {number} */
function valorOrdenarAds(p, coluna) {
  switch (coluna) {
    case 'impressoes': return p.impressoes;
    case 'cliques': return p.cliques;
    case 'gasto': return p.gasto;
    case 'vendas': return p.vendas_atribuidas;
    case 'acos': return p.vendas_atribuidas > 0 ? p.gasto / p.vendas_atribuidas : -Infinity;
    case 'resultado': return p.vendas_atribuidas - p.gasto;
    case 'unidades': { const it = itemPorSkuAds(p.sku); return it ? it.unidades : -Infinity; }
    case 'tacos': { const it = itemPorSkuAds(p.sku); const c = it && contaMargemItem(it); return c && c.tacos != null ? c.tacos : -Infinity; }
    default: return 0;
  }
}

// Clicar no cabeçalho ordena por aquela coluna — pedido do usuário pra achar
// rápido quem está com ACOS alto ou vendas no negativo, sem rolar a tabela
// inteira. 1º clique numa coluna nova = maior valor primeiro; clicar de novo
// na mesma coluna inverte.
/** @param {string} coluna */
function alternarOrdemAds(coluna) {
  const o = estado.ads.ordenar;
  estado.ads.ordenar = o.coluna === coluna ? { coluna, desc: !o.desc } : { coluna, desc: true };
  desenhar();
}

/** @param {string} texto @param {string} coluna */
function rotuloOrdenavel(texto, coluna) {
  const ativa = estado.ads.ordenar.coluna === coluna;
  const seta = ativa ? (estado.ads.ordenar.desc ? ' ↓' : ' ↑') : '';
  return h('button', {
    type: 'button', className: 'amp-th-ordenar',
    attrs: { 'aria-label': 'Ordenar por ' + texto },
    on: { click: () => alternarOrdemAds(coluna) },
  }, texto + seta);
}

function blocoAnuncios() {
  const status = estado.ads.status;
  if (status == null) {
    return Card({ children: h('p', { style: { color: 'var(--text-muted)' } }, 'Verificando conexão com os anúncios da Amazon…') });
  }

  if (!status.connected) {
    return Card({
      eyebrow: 'Amazon Ads',
      children: h('div', {},
        EmptyState({
          icon: 'ads_click',
          title: 'Anúncios da Amazon não conectados',
          children: 'Conecte em Configurações → Integrações → "Amazon Ads" para ver o gasto por produto e a margem depois dos anúncios — ou envie o relatório manualmente abaixo, sem precisar da API.',
        }),
        blocoUploadCsvAds()),
    });
  }

  if (!status.relatorioAtualizadoEm) {
    return Card({
      eyebrow: 'Amazon Ads',
      children: EmptyState({
        icon: 'hourglass_empty',
        title: 'Primeiro relatório sendo gerado',
        children: 'A Amazon pode levar algumas horas para liberar o primeiro relatório de gastos com anúncios depois de conectar. Volte mais tarde — os dados aparecem aqui sozinhos, sem precisar fazer nada.',
      }),
    });
  }

  const atualizado = tempoRelativo(status.relatorioAtualizadoEm);
  const legendaFonte = status.fonte === 'csv' ? ' · carregado manualmente via CSV' : '';
  if (!estado.ads.produtos.length) {
    return Card({
      eyebrow: 'Amazon Ads' + legendaFonte + (atualizado ? ` · atualizado ${atualizado}` : ''),
      children: h('div', {},
        EmptyState({
          icon: 'ads_click',
          title: `Nenhum produto anunciado (${rotuloPeriodoAds()})`,
          children: 'Quando suas campanhas de Sponsored Products tiverem gasto, os produtos aparecem aqui.',
        }),
        blocoUploadCsvAds()),
    });
  }

  // Resumo de 1 linha por padrão — a lista por produto/campanha saiu da
  // tela por pedido do usuário ("não quero lista de produtos por gasto
  // anunciado"), mas fica reachable atrás do "Ver gasto por produto" pra
  // quem quiser investigar uma campanha específica ou reenviar o CSV.
  const totalGasto = estado.ads.produtos.reduce((s, p) => s + p.gasto, 0);
  const totalVendas = estado.ads.produtos.reduce((s, p) => s + p.vendas_atribuidas, 0);
  return Card({
    compact: true,
    eyebrow: 'Amazon Ads · Sponsored Products' + legendaFonte + (atualizado ? ` · atualizado ${atualizado}` : ''),
    children: h('div', {},
      estado.ads.erro && Alert({ tone: 'danger', title: 'Erro ao carregar', children: estado.ads.erro }),
      h('p', { style: { color: 'var(--text-muted)', fontSize: '0.85rem' } },
        `Gasto com Ads (${rotuloPeriodoAds()}): ${dinheiro(totalGasto, 'BRL')} · vendas atribuídas: ${dinheiro(totalVendas, 'BRL')} · ACOS geral: ${acos(totalGasto, totalVendas)}. Já descontado por unidade no líquido de cada produto acima.`),
      h('details', {
        className: 'amp-detalhe',
        attrs: { open: estado.ui.anunciosAberto },
        on: { toggle: (e) => { estado.ui.anunciosAberto = /** @type {HTMLDetailsElement} */ (e.target).open; } },
      },
        h('summary', {}, 'Ver gasto por produto/campanha ou atualizar relatório'),
        h('div', { style: { marginTop: '1rem' } },
          DataTable({
            columns: [
              { key: 'asin', label: 'ASIN / SKU', primary: true, render: (/** @type {ProdutoAnunciado} */ p) => h('div', {}, h('strong', {}, p.asin), p.sku && h('div', { style: { color: 'var(--text-muted)', fontSize: '0.8rem' } }, p.sku)) },
              { key: 'campaign_name', label: 'Campanha', render: (/** @type {ProdutoAnunciado} */ p) => p.campaign_name || p.campaign_id },
              { key: 'impressoes', label: rotuloOrdenavel('Impressões', 'impressoes'), align: 'right', render: (/** @type {ProdutoAnunciado} */ p) => p.impressoes.toLocaleString('pt-BR') },
              { key: 'cliques', label: rotuloOrdenavel('Cliques', 'cliques'), align: 'right', render: (/** @type {ProdutoAnunciado} */ p) => p.cliques.toLocaleString('pt-BR') },
              { key: 'gasto', label: rotuloOrdenavel('Gasto com ads', 'gasto'), align: 'right', render: (/** @type {ProdutoAnunciado} */ p) => dinheiro(p.gasto, 'BRL') },
              { key: 'vendas', label: rotuloOrdenavel('Vendas atribuídas', 'vendas'), align: 'right', render: (/** @type {ProdutoAnunciado} */ p) => dinheiro(p.vendas_atribuidas, 'BRL') },
              { key: 'unidades', label: rotuloOrdenavel('Unidades vendidas', 'unidades'), align: 'right',
                render: (/** @type {ProdutoAnunciado} */ p) => { const it = itemPorSkuAds(p.sku); return it ? it.unidades.toLocaleString('pt-BR') : '—'; } },
              { key: 'acos', label: rotuloOrdenavel('ACOS', 'acos'), align: 'right', render: (/** @type {ProdutoAnunciado} */ p) => acos(p.gasto, p.vendas_atribuidas) },
              { key: 'tacos', label: rotuloOrdenavel('TACOS', 'tacos'), align: 'right',
                render: (/** @type {ProdutoAnunciado} */ p) => { const it = itemPorSkuAds(p.sku); const c = it && contaMargemItem(it); return c && c.tacos != null ? num(c.tacos * 100) + '%' : '—'; } },
              { key: 'resultado', label: rotuloOrdenavel('Vendas − gasto', 'resultado'), align: 'right', render: celulaResultadoAds },
            ],
            // Ordena pela coluna clicada (ver alternarOrdemAds) — padrão é
            // "pior resultado primeiro" (vendas atribuídas − gasto, o mais
            // negativo no topo), igual pedido antes do usuário.
            rows: [...estado.ads.produtos].sort((a, b) =>
              (valorOrdenarAds(a, estado.ads.ordenar.coluna) - valorOrdenarAds(b, estado.ads.ordenar.coluna))
              * (estado.ads.ordenar.desc ? -1 : 1)),
          }),
          h('div', { style: { marginTop: '1rem' } }, blocoUploadCsvAds())))),
  });
}

// Quantos dias o relatório de Ads carregado realmente cobre — a Amazon deixa
// baixar relatório de 7, 30 ou até 90 dias, e o CSV manual pode ser qualquer
// um desses (ver parseIntervaloDatasAds). Sem isso, ratear o gasto de um
// relatório de 90 dias pelas vendas de só 30 dias (Finances API) infla o
// custo de Ads por unidade em até 3x.
/** @returns {number} */
function diasPeriodoAds() {
  const p = estado.ads.produtos[0];
  if (!p || !p.periodo_inicio || !p.periodo_fim) return 30;
  const dias = Math.round((new Date(p.periodo_fim).getTime() - new Date(p.periodo_inicio).getTime()) / 86400000) + 1;
  return dias > 0 ? dias : 30;
}

/** @returns {string} */
function rotuloPeriodoAds() {
  const p = estado.ads.produtos[0];
  const dias = diasPeriodoAds();
  if (!p || !p.periodo_inicio || !p.periodo_fim || Math.abs(dias - 30) <= 1) return 'últimos 30 dias';
  const fmt = (/** @type {string} */ iso) => new Date(iso).toLocaleDateString('pt-BR', { timeZone: 'UTC' });
  return `${fmt(p.periodo_inicio)} a ${fmt(p.periodo_fim)} — ${dias} dias`;
}

// Rótulo da janela de pedidos/unidades que a Finances API realmente buscou
// (estado.margem.diasJanelaUsada) — igual a rotuloPeriodoAds() mas pro lado
// da margem, já que as duas janelas agora são escolhidas juntas (ver
// buscarMargem) mas podem ficar fora de sincronia até o usuário recalcular.
/** @returns {string} */
function rotuloJanelaMargem() {
  const dias = estado.margem.diasJanelaUsada;
  return Math.abs(dias - 30) <= 1 ? 'últimos 30 dias' : `últimos ${dias} dias`;
}

// Verdadeiro quando um relatório de Ads de N dias está carregado mas a
// margem ainda foi calculada com uma janela diferente (CSV de Ads trocado
// depois da última vez que "Calcular margem" rodou) — nesse caso o rateio de
// Ads por unidade mistura dois períodos e fica inflado ou subestimado.
//
// Com um período ESCOLHIDO À MÃO no seletor (diasEscolhidos), o descompasso
// deixa de ser acidente: o relatório de Ads da Amazon só vem em blocos fixos
// (7/30/90 dias) e o usuário pode legitimamente querer ver, por exemplo, o
// líquido de 7 dias usando o relatório de 90 que já tem carregado. contaMargemItem
// já escala o gasto proporcionalmente nesse caso (fatorJanela) — alarmar aqui
// seria avisar de algo que a própria conta já compensa.
/** @returns {boolean} */
function margemForaDeSincroniaComAds() {
  if (estado.margem.diasEscolhidos != null) return false;
  return estado.ads.produtos.length > 0 && Math.abs(diasPeriodoAds() - estado.margem.diasJanelaUsada) > 1;
}

// Verdadeiro quando o usuário ESCOLHEU à mão um período diferente do
// relatório de Ads carregado (ver margemForaDeSincroniaComAds acima, que só
// cobre o caso acidental). Nesse caso o gasto de Ads por unidade não vem de
// pedido real nenhum — é o total do relatório escalado proporcionalmente
// pela fração de dias (fatorJanela em contaMargemItem), o que só bate com a
// realidade se o ritmo de gasto for igual em todo o período do relatório.
// Pedido do usuário: avisar que esse número é estimado, não exato, e sugerir
// importar um relatório que já cubra o período certo.
/** @returns {boolean} */
function adsEstimadoPorFracaoDeJanela() {
  return estado.margem.diasEscolhidos != null && estado.ads.produtos.length > 0
    && Math.abs(diasPeriodoAds() - estado.margem.diasJanelaUsada) > 1;
}

// Gasto/vendas/pedidos de Ads somados por SKU (uma SKU pode ter mais de uma
// campanha) — usado pra ratear o gasto de anúncios por unidade vendida e pra
// mostrar, no detalhamento, quanto da venda daquele produto veio de anúncio.
/** @returns {Record<string, { gasto: number, vendas: number, pedidos: number }>} */
function adsResumoPorSku() {
  /** @type {Record<string, { gasto: number, vendas: number, pedidos: number }>} */
  const porSku = {};
  estado.ads.produtos.forEach((p) => {
    if (!p.sku) return;
    const atual = porSku[p.sku] || { gasto: 0, vendas: 0, pedidos: 0 };
    atual.gasto += p.gasto;
    atual.vendas += p.vendas_atribuidas;
    atual.pedidos += p.pedidos_atribuidos;
    porSku[p.sku] = atual;
  });
  return porSku;
}

// Preço médio, taxa média (ambos reais, de vendas de verdade), imposto sobre
// a venda, custo do produto digitado e, quando houver, o gasto com Ads
// rateado por unidade — o que sobra por unidade, líquido de tudo. Mesma
// conta do Catálogos → Calcular margem do Mercado Livre, com taxaMediaUn no
// lugar de comissão+frete (na Amazon os dois já vêm somados em ItemFeeList).
// lucroPreAdsUn/Pct é o lucro ANTES de descontar Ads (usado por quem precisa
// comparar o gasto de uma campanha contra o que o produto lucra por fora dela,
// sem descontar o mesmo gasto duas vezes).
/** @param {ItemMargem} it */
function contaMargemItem(it) {
  const custoUn = estado.custos[CHAVE_CUSTO(it.sku)];
  if (it.taxaMediaUn == null || custoUn == null || !(it.precoMedioUn > 0)) return null;
  const imposto = it.precoMedioUn * (estado.impostoPct / 100);
  const lucroPreAdsUn = it.precoMedioUn - it.taxaMediaUn - imposto - custoUn;
  const resumoAds = adsResumoPorSku()[it.sku] || { gasto: 0, vendas: 0, pedidos: 0 };
  // buscarMargem() TENTA buscar pedidos/unidades na mesma janela do relatório
  // de Ads (estado.margem.diasJanelaUsada), mas pode não conseguir — ex.: ao
  // abrir a aba, a margem dispara em paralelo com a busca do relatório de
  // Ads (ver abrir()) e pode começar antes dele terminar de carregar, caindo
  // de volta pra 30 dias mesmo com um relatório de 90 dias já salvo. Por
  // segurança, SEMPRE escala o gasto pra proporção da janela que a margem
  // realmente usou — quando as duas baterem (caso comum) o fator é 1 e não
  // muda nada; quando não baterem, evita ratear gasto de um período inteiro
  // por unidades de um período menor (o que já inflou o líquido antes).
  const fatorJanela = estado.margem.diasJanelaUsada / diasPeriodoAds();
  const gastoAdsNaJanela = resumoAds.gasto * fatorJanela;
  const adsUn = gastoAdsNaJanela > 0 && it.unidades > 0 ? gastoAdsNaJanela / it.unidades : 0;
  const lucroUn = lucroPreAdsUn - adsUn;
  // Vendas totais do SKU na mesma janela de dias das unidades (Finances API,
  // ver diasJanelaUsada) — inclui venda orgânica, não só a atribuída ao
  // clique do anúncio. TACOS (gasto de Ads ÷ venda total) é o que o usuário
  // pediu pra enxergar se o anúncio compensa olhando a loja inteira, não só
  // o ROAS do Ads.
  const vendasTotaisPeriodo = it.precoMedioUn * it.unidades;
  const tacos = vendasTotaisPeriodo > 0 ? gastoAdsNaJanela / vendasTotaisPeriodo : null;
  return {
    lucroUn, lucroPct: lucroUn / it.precoMedioUn, imposto,
    lucroPreAdsUn, lucroPreAdsPct: lucroPreAdsUn / it.precoMedioUn,
    adsUn, gastoAdsPeriodo: resumoAds.gasto, vendasAdsPeriodo: resumoAds.vendas, pedidosAdsPeriodo: resumoAds.pedidos,
    vendasTotaisPeriodo, tacos,
  };
}

// Visão geral do líquido real (receita − taxa Amazon − imposto − custo −
// Ads) só dos SKUs com custo cadastrado — junta tudo que o usuário pediu
// pra ver numa pergunta só: "estou perdendo dinheiro?". Quem ainda não tem
// custo cadastrado fica de fora da conta (sem custo não dá pra saber).
/** @returns {{ vendasTotais: number, linhas: Array<{ sku: string, unidades: number, moeda: string | null, lucroTotal: number, lucroPct: number, amostraIncompleta: boolean }>, liquidoTotal: number, noPrejuizo: number, pctMedia: number | null, semCustoCount: number, moeda: string | null }} */
export function resumoLiquidoMargem() {
  const vendasTotais = estado.margem.itens.reduce((s, it) => s + it.unidades, 0);
  const linhas = [];
  for (const it of estado.margem.itens) {
    const c = contaMargemItem(it);
    if (!c) continue;
    const amostraIncompleta = estado.margem.cortado && c.adsUn > 0;
    const lucroUn = amostraIncompleta ? c.lucroPreAdsUn : c.lucroUn;
    // Com amostra parcial o rateio de Ads ficaria inflado, então a margem
    // mostrada é a de antes de Ads — a mesma base do lucroUn acima.
    const lucroPct = amostraIncompleta ? c.lucroPreAdsPct : c.lucroPct;
    linhas.push({ sku: it.sku, nome: it.titulo || it.sku, unidades: it.unidades, moeda: it.moeda, lucroTotal: lucroUn * it.unidades, lucroPct, amostraIncompleta, asin: it.asin });
  }
  const liquidoTotal = linhas.reduce((s, l) => s + l.lucroTotal, 0);
  const noPrejuizo = linhas.filter((l) => l.lucroTotal < 0).length;
  // Média simples das margens (%) de cada produto — não ponderada por venda —
  // pra dar uma noção rápida de "quantos % eu tô recebendo em média".
  const pctMedia = linhas.length ? linhas.reduce((s, l) => s + l.lucroPct, 0) / linhas.length : null;
  return { vendasTotais, linhas, liquidoTotal, noPrejuizo, pctMedia, semCustoCount: estado.margem.itens.length - linhas.length, moeda: (linhas[0] && linhas[0].moeda) || null };
}

/** @param {string} rotulo @param {string} valor @param {string} [cor] @param {string} [nota] */
function cartaoNumero(rotulo, valor, cor, nota) {
  return Card({ compact: true, children: [
    h('div', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', fontWeight: '600' } }, rotulo),
    h('div', { style: { fontSize: '1.4rem', fontWeight: '700', color: cor || 'var(--text-title)', marginTop: '0.2rem' } }, valor),
    nota && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: '0.25rem' } }, nota),
  ] });
}

// Pílula "carregando" em cima dos cardzinhos, igual ao painel do ML — avisa
// sem precisar olhar o estado do botão "Calcular margem" lá embaixo.
function avisoCarregandoAmazon() {
  return estado.margem.carregando ? Badge({ tone: 'accent', icon: 'refresh', children: 'Ainda estamos carregando…' }) : null;
}

function seletorPeriodoAmazon() {
  const atual = estado.margem.diasEscolhidos ?? estado.margem.diasJanelaUsada;
  return Select({
    options: PERIODOS_MARGEM.map((d) => ({ value: String(d), label: d + ' dias' })),
    value: String(atual),
    on: { change: (e) => trocarPeriodoMargem(Number(/** @type {HTMLSelectElement} */ (e.target).value)) },
  });
}

function acaoVisaoGeralAmazon() {
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: '0.5rem' } },
    avisoCarregandoAmazon(), seletorPeriodoAmazon());
}

// Barrinha de topo com o botão Atualizar, mesmo molde do painel do Mercado
// Livre (ver topo em ml-painel.js) — pedido do usuário pra deixar os três
// painéis com a mesma cara.
function topoAmazon() {
  const carregando = estado.margem.carregando;
  return h('div', { className: 'amp-topo' },
    h('div', {},
      h('h2', { className: 'amp-h' }, 'Painel da Amazon'),
      h('p', { className: 'amp-topo-sub' }, 'Quanto sobra líquido por produto, depois de taxa, imposto, custo e Ads.')),
    h('div', { className: 'amp-acoes' },
      Button({ variant: 'outline', iconLeft: 'refresh', children: carregando ? 'Atualizando…' : 'Atualizar',
        disabled: carregando, on: { click: () => { buscarMargem(); } } })));
}

// Card de topo: resumo em 3 números + lista ordenada (pior primeiro) com
// barra colorida por produto — a resposta visual pra "estou perdendo
// dinheiro?" sem precisar ler a tabela detalhada linha por linha.
function blocoVisaoLiquida() {
  const m = estado.margem;
  if (m.erro) {
    return Card({ eyebrow: 'Amazon · visão geral', action: acaoVisaoGeralAmazon(), children: h('div', {},
      Alert({ tone: 'danger', title: 'Erro ao calcular', children: m.erro }),
      Button({ variant: 'outline', size: 'sm', children: 'Tentar de novo', on: { click: () => buscarMargem() } })) });
  }
  // Cache do cron ainda sem um resumo completo pra esse SKU/período — sem
  // isto, caía no "Nenhuma venda com SKU" abaixo (m.itens vazio de antes),
  // que parecia dizer que não teve venda nenhuma em vez de "ainda calculando".
  if (m.calculandoEmSegundoPlano) {
    return Card({ eyebrow: 'Amazon · visão geral', action: acaoVisaoGeralAmazon(), children: h('div', {},
      h('p', { style: { color: 'var(--text-muted)' } },
        'Calculando os 90 dias completos em segundo plano… Isso roda sozinho a cada 15 minutos. Volte em alguns minutos e clique em Atualizar.'),
      Button({ variant: 'outline', size: 'sm', children: 'Atualizar', on: { click: () => buscarMargem() } })) });
  }
  // Com buscarMargem() disparado sozinho ao abrir a aba (ver abrir()), essa
  // tela de espera só aparece de fato no primeiro segundo ou dois de uso.
  if (!m.carregouUmaVez || (m.carregando && !m.itens.length)) {
    return Card({ eyebrow: 'Amazon · visão geral', action: acaoVisaoGeralAmazon(), children: h('p', { style: { color: 'var(--text-muted)' } }, `Calculando vendas e líquido dos ${rotuloJanelaMargem()}…`) });
  }
  if (!m.itens.length) {
    return Card({
      eyebrow: 'Amazon · visão geral',
      title: 'Quanto está sobrando líquido',
      action: acaoVisaoGeralAmazon(),
      children: EmptyState({ icon: 'calculate', title: `Nenhuma venda com SKU nos ${rotuloJanelaMargem()}`, children: 'Sem vendas recentes não há preço nem taxa real pra calcular.' }),
    });
  }
  const r = resumoLiquidoMargem();

  if (!r.linhas.length) {
    return Card({
      eyebrow: 'Amazon · visão geral',
      title: 'Quanto está sobrando líquido',
      action: acaoVisaoGeralAmazon(),
      children: EmptyState({
        icon: 'calculate',
        title: 'Cadastre o custo dos produtos',
        children: 'Abra "Cadastrar custo por produto" abaixo e preencha o custo de cada um pra ver aqui o líquido real, já descontando taxa, imposto e Ads.',
      }),
    });
  }

  const maxAbs = Math.max(...r.linhas.map((l) => Math.abs(l.lucroTotal)), 1);
  // Ordena pela PORCENTAGEM de margem (não pelo total nem pelo R$ por
  // unidade) — pedido do usuário: quem está com a menor margem % fica
  // primeiro, e a lista segue crescente até a maior margem % lá embaixo.
  const ordenado = [...r.linhas].sort((a, b) => a.lucroPct - b.lucroPct);
  const temAmostraIncompleta = ordenado.some((l) => l.amostraIncompleta);

  const lista = h('div', { className: 'amp-liquido-lista' }, ordenado.map((l) => {
    const positivo = l.lucroTotal >= 0;
    const largura = Math.max(2, Math.round((Math.abs(l.lucroTotal) / maxAbs) * 50));
    const nomeTag = l.asin
      // Clicar no nome abre o anúncio de verdade na Amazon; o valor abre o
      // detalhamento. Dois elementos clicáveis, não um só — <a> dentro de
      // <button> seria HTML inválido.
      ? h('a', { className: 'amp-liquido-sku', attrs: { href: `https://www.amazon.com.br/dp/${l.asin}`, target: '_blank', rel: 'noopener noreferrer', title: 'Abrir anúncio na Amazon' } },
        l.nome, h('span', { className: 'amp-liquido-vendas' }, l.unidades + ' venda(s)'))
      : h('span', { className: 'amp-liquido-sku' }, l.nome, h('span', { className: 'amp-liquido-vendas' }, l.unidades + ' venda(s)'));
    return h('div', { className: 'amp-liquido-item' },
      nomeTag,
      h('button', {
        className: 'amp-liquido-valor is-' + (positivo ? 'positivo' : 'negativo'),
        attrs: { type: 'button', 'aria-label': `Ver detalhamento do líquido de ${l.sku}` },
        on: { click: () => { estado.margem.detalheSku = l.sku; desenhar(); } },
      },
        (positivo ? '+ ' : '− ') + dinheiro(Math.abs(l.lucroTotal), l.moeda) + (l.amostraIncompleta ? ' *' : ''),
        // O total em R$ diz o tamanho do ganho (ou do rombo); a margem diz se
        // o produto se paga. Um SKU pode somar muito por vender muito e ainda
        // assim perder dinheiro em cada venda — são perguntas diferentes.
        h('span', { className: 'amp-liquido-margem' }, margemPct(l.lucroPct) + ' por unidade')),
      h('div', { className: 'amp-liquido-trilha' },
        h('div', { className: 'amp-liquido-meio' }),
        h('div', { className: 'amp-liquido-barra is-' + (positivo ? 'positivo' : 'negativo'), style: { width: largura + '%' } })));
  }));

  const desalinhado = margemForaDeSincroniaComAds();
  const estimativaAds = !desalinhado && adsEstimadoPorFracaoDeJanela();

  return Card({
    eyebrow: 'Amazon · visão geral',
    title: `Quanto está sobrando líquido (${rotuloJanelaMargem()})`,
    action: acaoVisaoGeralAmazon(),
    children: [
      desalinhado && Alert({
        tone: 'warning',
        title: 'Períodos diferentes entre Ads e pedidos',
        children: `O relatório de Ads carregado cobre ${diasPeriodoAds()} dias, mas o líquido abaixo ainda está rateando com pedidos de ${rotuloJanelaMargem()}. `
          + 'Clique em "Recalcular margem" pra buscar os pedidos na mesma janela do relatório antes de confiar nesse número.',
      }),
      desalinhado && Button({ variant: 'outline', size: 'sm', children: 'Recalcular margem', on: { click: () => buscarMargem() } }),
      estimativaAds && Alert({
        tone: 'info',
        title: 'Gasto com Ads estimado',
        children: `O relatório de Ads carregado cobre ${diasPeriodoAds()} dias, mas você escolheu ver ${rotuloJanelaMargem()}. `
          + 'O valor de Ads abaixo é uma estimativa proporcional aos dias escolhidos, não o gasto real desse período. '
          + 'Pra ter o número exato, importe um relatório de Ads que cubra exatamente o período que você quer ver.',
      }),
      h('div', { className: 'amp-numeros' },
        cartaoNumero('Vendas', String(r.vendasTotais)),
        cartaoNumero('Pedidos', String(m.pedidosAnalisados)),
        cartaoNumero('Líquido total', (r.liquidoTotal >= 0 ? '+ ' : '− ') + dinheiro(Math.abs(r.liquidoTotal), r.moeda), r.liquidoTotal >= 0 ? 'var(--success)' : 'var(--danger)'),
        cartaoNumero('Porcentagem média', r.pctMedia != null ? `${(r.pctMedia * 100).toFixed(1).replace('.', ',')}%` : '—', r.pctMedia != null && r.pctMedia < 0 ? 'var(--danger)' : undefined),
        cartaoNumero('No prejuízo', `${r.noPrejuizo} de ${r.linhas.length}`, r.noPrejuizo > 0 ? 'var(--danger)' : 'var(--success)')),
      lista,
      h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: '0.75rem' } }, 'Clique em um produto pra ver o detalhamento completo (preço, taxa, imposto, custo e Ads).'),
      r.semCustoCount > 0 && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: '0.35rem' } },
        `${r.semCustoCount} produto(s) sem custo cadastrado ficaram de fora dessa conta — preencha em "Cadastrar custo por produto" abaixo.`),
      temAmostraIncompleta && h('p', { style: { color: 'var(--warning)', fontSize: '0.78rem', marginTop: '0.35rem' } },
        '* ainda sem o gasto de Ads descontado (amostra de pedidos incompleta) — clique em "Continuar carregando pedidos" na tabela abaixo.'),
    ],
  });
}

/** @param {ItemMargem} it */
function celulaCustoMargem(it) {
  const custoUn = estado.custos[CHAVE_CUSTO(it.sku)];
  const campoCusto = Input({
    type: 'text',
    placeholder: 'Digite o custo',
    value: custoUn != null ? num(custoUn) : '',
    attrs: { inputmode: 'decimal', 'aria-label': 'Custo do produto, em reais, de ' + it.sku },
    on: {
      change: (e) => salvarCusto(it.sku, /** @type {HTMLInputElement} */ (e.target).value),
      keydown: (e) => { if (/** @type {KeyboardEvent} */ (e).key === 'Enter') /** @type {HTMLInputElement} */ (e.target).blur(); },
    },
  });

  if (it.taxaMediaUn == null) {
    return h('div', {}, campoCusto, h('span', { style: { color: 'var(--text-muted)', fontSize: '0.8rem' } }, 'Sem taxa calculada'));
  }
  const c = contaMargemItem(it);
  if (!c) return h('div', {}, campoCusto, h('span', { style: { color: 'var(--text-muted)', fontSize: '0.8rem' } }, 'Digite o custo para ver a margem'));

  // "Unidades (30d)" vem de amostragem incremental (a Amazon libera a
  // Finances API devagar — ver buscarMargem/m.cortado): enquanto m.cortado
  // for true, esse número pode estar bem abaixo do total real do período, e
  // dividir o gasto de Ads por unidades incompletas infla o custo por
  // unidade (às vezes >10x). Por isso, enquanto a amostra não fechar, o
  // líquido COM Ads vira um aviso secundário, não o número em destaque. O
  // porquê completo (taxa, imposto, Ads por fora) fica só no modal de
  // detalhe pra não poluir cada linha da tabela — ver modalDetalheTaxa().
  const amostraIncompleta = estado.margem.cortado && c.adsUn > 0;
  const lucroDestaque = amostraIncompleta ? c.lucroPreAdsUn : c.lucroUn;
  const pctDestaque = amostraIncompleta ? c.lucroPreAdsPct : c.lucroPct;
  const lucro = lucroDestaque >= 0;
  return h('div', {}, campoCusto,
    h('button', {
      type: 'button',
      className: 'amp-taxa-link',
      attrs: { 'aria-label': 'Ver detalhamento completo do líquido de ' + it.sku },
      on: { click: () => { estado.margem.detalheSku = it.sku; desenhar(); } },
      style: { color: lucro ? 'var(--success)' : 'var(--danger)', fontSize: '0.85rem', fontWeight: '600' },
    }, `${lucro ? 'Lucro' : 'Prejuízo'} líquido: ${dinheiro(Math.abs(lucroDestaque), it.moeda)} (${(pctDestaque * 100).toFixed(1).replace('.', ',')}%)${amostraIncompleta ? ' *' : ''}`));
}

/** @param {ItemMargem} it */
function celulaTaxaMargem(it) {
  if (it.taxaMediaUn == null) return dinheiro(it.taxaMediaUn, it.moeda);
  return h('button', {
    type: 'button',
    className: 'amp-taxa-link',
    attrs: { 'aria-label': 'Ver detalhamento completo do líquido de ' + it.sku },
    on: { click: () => { estado.margem.detalheSku = it.sku; desenhar(); } },
  }, dinheiro(it.taxaMediaUn, it.moeda));
}

// Detalhamento completo do líquido por SKU: preço, taxa Amazon (por tipo),
// imposto, custo do produto, gasto com Ads rateado e, quando há Ads, quanto
// da venda daquele produto veio atribuída a anúncio — tudo no mesmo lugar
// pra responder "quanto sobra de verdade depois de todos os descontos".
// Linha label/valor em flex, não <table> — o .ic-table do design system tem
// min-width:640px, maior que o .modal-card (max-width:440px), e o excesso
// transbordava pra fora do card (confirmado por print do usuário: a tabela
// vazava por cima do blur do fundo, sem fundo branco nem borda).
/** @param {string} label @param {string} valor @param {{ forte?: boolean, cor?: string, total?: boolean, sufixo?: string }} [opts] */
function linhaDetalhe(label, valor, opts = {}) {
  return h('div', { className: 'amp-linha-modal' + (opts.total ? ' is-total' : '') },
    h('span', { style: opts.forte ? { fontWeight: '700', color: 'var(--text-title)' } : undefined }, label),
    h('span', { style: { fontWeight: opts.forte ? '700' : '600', color: opts.cor || (opts.forte ? 'var(--text-title)' : 'var(--text-body)') } },
      valor,
      // Sem cor própria: herda a do valor, pra margem negativa sair vermelha junto.
      opts.sufixo && h('span', { className: 'amp-linha-margem' }, opts.sufixo)));
}

function modalDetalheTaxa() {
  const sku = estado.margem.detalheSku;
  if (!sku) return null;
  const it = estado.margem.itens.find((x) => x.sku === sku);
  if (!it) return null;

  const fechar = () => { estado.margem.detalheSku = null; desenhar(); };
  const linhasTaxa = (it.taxasPorTipo || []).map((t) => linhaDetalhe(AMAZON_FEE_TIPO_ROTULO[t.tipo] || t.tipo, dinheiro(t.valorUn, it.moeda)));

  const custoUn = estado.custos[CHAVE_CUSTO(it.sku)];
  const c = contaMargemItem(it);
  // Imposto pedido pelo usuário direto nesta tela, em vez de só no rodapé
  // apontando pra tabela de margem — mesma alíquota de lá (estado.impostoPct).
  const imposto = c ? c.imposto : (it.precoMedioUn != null ? it.precoMedioUn * (estado.impostoPct / 100) : null);

  const temAds = !!c && c.gastoAdsPeriodo > 0;
  const amostraIncompleta = estado.margem.cortado && temAds;
  const lucroFinal = c ? (c.adsUn > 0 ? c.lucroUn : c.lucroPreAdsUn) : null;
  const lucroPositivo = lucroFinal != null && lucroFinal >= 0;

  const cartao = h('div', { className: 'modal-card', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'amp-detalhe-titulo' } },
    h('div', { className: 'modal-header' },
      h('h3', { attrs: { id: 'amp-detalhe-titulo' } }, 'Líquido detalhado · ' + (it.titulo || sku)),
      h('button', { type: 'button', className: 'modal-close-btn', attrs: { 'aria-label': 'Fechar' }, on: { click: fechar } }, '×')),
    h('p', { style: { color: 'var(--text-muted)', fontSize: '0.85rem', marginBottom: '1rem' } },
      `Preço e taxas são médias reais por unidade vendida nos ${rotuloJanelaMargem()} (Finances API).`),
    linhasTaxa.length > 0 && h('div', { style: { marginBottom: '1rem' } },
      ...linhasTaxa,
      linhaDetalhe('Total de taxas Amazon', dinheiro(it.taxaMediaUn, it.moeda), { forte: true, total: true })),
    h('div', {},
      it.precoMedioUn != null && linhaDetalhe('Preço médio de venda', dinheiro(it.precoMedioUn, it.moeda)),
      linhaDetalhe('(−) Taxa Amazon', dinheiro(it.taxaMediaUn, it.moeda)),
      imposto != null && linhaDetalhe('(−) Imposto sobre a venda (' + num(estado.impostoPct) + '%)', dinheiro(imposto, it.moeda)),
      linhaDetalhe('(−) Custo do produto', custoUn != null ? dinheiro(custoUn, it.moeda) : '—'),
      c && linhaDetalhe(temAds ? '= Líquido antes de Ads' : 'Líquido', dinheiro(c.lucroPreAdsUn, it.moeda),
        { forte: !temAds, total: !temAds, sufixo: margemPct(c.lucroPreAdsPct),
          cor: temAds ? undefined : (lucroPositivo ? 'var(--success)' : 'var(--danger)') }),
      temAds && linhaDetalhe('(−) Gasto com Ads (rateado por unidade)', dinheiro(c.adsUn, it.moeda)),
      temAds && linhaDetalhe(amostraIncompleta ? 'Líquido final (com Ads) — provisório' : 'Líquido final (com Ads)', dinheiro(c.lucroUn, it.moeda),
        { forte: true, total: true, sufixo: margemPct(c.lucroPct), cor: lucroPositivo ? 'var(--success)' : 'var(--danger)' })),
    amostraIncompleta && h('p', { style: { color: 'var(--warning)', fontSize: '0.8rem', marginTop: '1rem' } },
      `"Unidades" ainda é uma amostra parcial dos pedidos do período — clique em "Continuar carregando pedidos" até completar, senão o gasto de Ads rateado por unidade fica inflado.`),
    // Sem essa linha, "cadê o gasto de Ads desse produto?" parecia bug — era
    // só um SKU sem nenhuma campanha anunciando ele no período do relatório.
    !temAds && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.5rem' } },
      estado.ads.produtos.length === 0
        ? 'Nenhum relatório de Ads carregado ainda — envie o CSV em "Ver gasto por produto/campanha" pra ver o gasto de anúncio aqui também.'
        : `Sem gasto de Ads registrado pra esse SKU nos ${rotuloPeriodoAds()} do relatório carregado.`),
    temAds && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.5rem' } },
      `Nesse SKU, Ads gerou ${dinheiro(c.vendasAdsPeriodo, it.moeda)} em vendas atribuídas e ${c.pedidosAdsPeriodo} pedido(s) (${rotuloPeriodoAds()}) por ${dinheiro(c.gastoAdsPeriodo, it.moeda)} de gasto — ACOS de ${acos(c.gastoAdsPeriodo, c.vendasAdsPeriodo)}.`),
    // TACOS = gasto de Ads ÷ venda TOTAL do SKU (toda origem, não só o clique
    // do anúncio) — pedido pelo usuário pra ver se o anúncio compensa olhando
    // a loja inteira, já que parte de quem clica compra depois sem passar
    // pelo Ads de novo (não entra nas "vendas atribuídas" acima).
    temAds && c.vendasTotaisPeriodo > 0 && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.5rem' } },
      `Vendas totais do SKU nos ${rotuloJanelaMargem()} (toda origem, não só Ads): ${dinheiro(c.vendasTotaisPeriodo, it.moeda)} — TACOS (gasto de Ads ÷ venda total) de ${num((c.tacos || 0) * 100)}%.`),
    h('p', { style: { color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.5rem' } },
      'Taxa não inclui armazenagem mensal do FBA, cobrada à parte. Imposto e custo usam os valores desta tela "Margem por produto" — mude lá para atualizar aqui também.'));

  const fundo = h('div', { className: 'modal-overlay', attrs: { id: 'amp-detalhe-taxa' } }, cartao);
  fundo.addEventListener('click', (e) => { if (e.target === fundo) fechar(); });
  return fundo;
}

function blocoMargem() {
  const m = estado.margem;
  const imposto = Input({
    label: 'Imposto sobre a venda (%)',
    type: 'text',
    value: num(estado.impostoPct),
    attrs: { inputmode: 'decimal' },
    hint: 'Mesmo valor usado no Catálogos e no Patrocinados do Mercado Livre.',
    on: {
      change: async (e) => {
        const v = lerNumero(/** @type {HTMLInputElement} */ (e.target).value);
        if (v == null || v >= 100) return;
        estado.impostoPct = v;
        desenhar();
        const db = /** @type {any} */ (window).db;
        if (db && typeof db.saveAdsTax === 'function') await db.saveAdsTax(v);
      },
    },
  });

  const corpo = m.calculandoEmSegundoPlano
    ? h('div', {},
        h('p', { style: { color: 'var(--text-muted)' } },
          'Calculando os 90 dias completos em segundo plano… Isso roda sozinho a cada 15 minutos. Volte em alguns minutos e clique em Atualizar.'),
        Button({ variant: 'outline', size: 'sm', children: 'Atualizar', disabled: m.carregando, on: { click: () => buscarMargem() } }))
    : m.carregando && !m.carregouUmaVez
      ? h('p', { style: { color: 'var(--text-muted)' } }, 'Calculando…')
      : m.erro
        ? h('div', {}, Alert({ tone: 'danger', title: 'Erro ao calcular', children: m.erro }),
            Button({ variant: 'outline', size: 'sm', children: 'Tentar de novo', on: { click: () => buscarMargem() } }))
        : !m.itens.length
          ? EmptyState({ icon: 'calculate', title: `Nenhuma venda com SKU nos ${rotuloJanelaMargem()}`, children: 'Sem vendas recentes não há preço nem taxa real pra calcular.' })
          : h('div', {},
              h('p', { style: { color: 'var(--text-muted)', fontSize: '0.85rem' } },
                `${m.pedidosAnalisados} pedido(s) analisado(s) nos ${rotuloJanelaMargem()}` + (m.pedidosComErro ? `, ${m.pedidosComErro} página(s) com erro` : '')
                + (m.cortado ? ' — amostra parcial, o cron em segundo plano ainda está completando o período.' : '.')),
              imposto,
              h('div', { className: 'amp-filtro-margem' }, seletorFaixaMargem()),
              // Pedido do usuário: achar um produto na lista só pelo SKU é fácil
              // de confundir quando dois códigos quase iguais (ex.: um com "_FBA2"
              // a mais) são o mesmo anúncio em canais diferentes — filtra por
              // nome OU código, sem exigir a grafia exata.
              Input({
                type: 'search',
                placeholder: 'Buscar por nome ou SKU…',
                value: estado.ui.filtroMargem,
                attrs: { 'aria-label': 'Buscar produto por nome ou SKU' },
                // change (não input): desenhar() troca o DOM inteiro a cada
                // chamada, e um redesenho por tecla digitada tiraria o foco do
                // campo a cada letra. Enter aplica na hora, sem precisar clicar
                // fora — mesmo padrão do campo de custo logo abaixo.
                on: {
                  change: (e) => { estado.ui.filtroMargem = /** @type {HTMLInputElement} */ (e.target).value; desenhar(); },
                  keydown: (e) => { if (/** @type {KeyboardEvent} */ (e).key === 'Enter') /** @type {HTMLInputElement} */ (e.target).blur(); },
                },
              }),
              itensMargemFiltrados().length
                ? DataTable({
                    columns: [
                      { key: 'sku', label: 'SKU', primary: true },
                      { key: 'preco', label: 'Preço médio', align: 'right', render: (/** @type {ItemMargem} */ it) => dinheiro(it.precoMedioUn, it.moeda) },
                      { key: 'taxa', label: 'Taxa Amazon (média)', align: 'right', render: celulaTaxaMargem },
                      { key: 'unidades', label: 'Unidades', align: 'right', render: (/** @type {ItemMargem} */ it) => String(it.unidades) },
                      { key: 'custo', label: 'Custo do produto / margem', render: celulaCustoMargem },
                    ],
                    rows: itensMargemFiltrados(),
                  })
                : h('p', { style: { color: 'var(--text-muted)', fontSize: '0.85rem', marginTop: '0.5rem' } },
                    estado.ui.filtroMargem
                      ? `Nenhum produto encontrado para "${estado.ui.filtroMargem}".`
                      : 'Nenhum produto nessa faixa de margem.'),
              m.itens.some((it) => estado.custos[CHAVE_CUSTO(it.sku)] != null) && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: '0.5rem' } },
                m.cortado
                  ? '* amostra parcial — o cron em segundo plano ainda está completando os 90 dias, tente de novo em instantes.'
                  : '* já descontando Ads, no período PRÓPRIO do painel de Patrocinados (pode não ser o mesmo período de vendas escolhido acima).'),
              h('div', { style: { marginTop: '0.75rem' } },
                Button({ variant: 'outline', size: 'sm', children: 'Recalcular', disabled: m.carregando, on: { click: () => buscarMargem() } })));

  // Recolhido por padrão — "estou perdendo dinheiro?" já é respondido pelo
  // card "Quanto está sobrando líquido" acima; cadastrar custo é uma ação
  // pontual, não algo que precisa ficar sempre visível na tela.
  return Card({
    compact: true,
    eyebrow: 'Amazon · Finances API',
    children: h('details', {
      className: 'amp-detalhe',
      attrs: { open: estado.ui.custoAberto },
      on: { toggle: (e) => { estado.ui.custoAberto = /** @type {HTMLDetailsElement} */ (e.target).open; } },
    },
      h('summary', {}, 'Cadastrar custo por produto'),
      h('div', { style: { marginTop: '1rem' } }, corpo)),
  });
}

function tela() {
  return h('div', { className: 'amp-grid' }, topoAmazon(), blocoSpApi(), blocoVisaoLiquida(), blocoAnuncios(), blocoMargem(), modalDetalheTaxa());
}

function desenhar() {
  const raiz = document.getElementById('amazon-painel-raiz');
  if (!raiz) return;
  try {
    raiz.replaceChildren(tela());
  } catch (e) {
    console.error('[Impoclick] falha ao desenhar o painel da Amazon:', e);
    raiz.replaceChildren(Alert({
      tone: 'danger', title: 'O painel não conseguiu montar a tela',
      children: 'Recarregue a página (F5). Se continuar, me avise: ' + (e instanceof Error ? e.message : String(e)),
    }));
  }
}

let carregouUmaVez = false;
export async function abrir() {
  desenhar();
  if (!carregouUmaVez) {
    carregouUmaVez = true;
    // buscarMargem() dispara sozinho (sem esperar o clique em "Calcular
    // margem") pra vendas/pedidos/líquido já aparecerem ao abrir a aba —
    // pedido do usuário. Espera buscarStatusAds() terminar primeiro (rápido,
    // só lê o que o cron já salvou) pra decidir a janela de dias com o
    // relatório de Ads já carregado em estado.ads.produtos — senão cairia
    // sempre em 30 dias (ver contaMargemItem, que tem um fallback de escala
    // pra esse caso, mas o resultado fica mais preciso buscando a janela
    // certa desde o início).
    await Promise.all([buscarStatus(), buscarStatusAds()]);
    await buscarMargem();
  }
}

document.addEventListener('impoclick:tela', (e) => {
  const d = /** @type {CustomEvent<{ id: string }>} */ (e).detail;
  if (d && d.id === 'view-amazon-painel') abrir();
});

// Rede de segurança, mesmo motivo do ml-painel.js: o clique no item do menu
// também abre o painel, caso o evento de troca de tela não chegue.
document.addEventListener('click', (e) => {
  const alvo = e.target;
  if (alvo instanceof Element && alvo.closest('[data-view="view-amazon-painel"]')) setTimeout(abrir, 0);
});

desenhar();
