// @ts-check
/**
 * Painel do Mercado Livre: visão geral enxuta, no mesmo molde do painel da
 * Amazon — quanto sobra líquido por anúncio (depois de comissão, frete,
 * imposto, custo e Ads) e o gasto com publicidade, sem gráfico, sem lista de
 * tarefas e sem reputação (removidos a pedido do usuário, que achou a versão
 * anterior poluída).
 *
 * Afiliados do Mercado Livre não tem API pública (confirmado por pesquisa) —
 * o custo vem de um relatório .xlsx importado manualmente (Vendas com
 * afiliados → Relatório de campanhas → Baixar relatório, provider=ml-afiliados
 * em api/ml-status.js). Vem com um bucket por dia de cada anúncio, igual ao
 * Ads, e é diluído em TODAS as vendas do produto no período escolhido (não só
 * as atribuídas a afiliado), mesma ideia já usada pra Ads.
 *
 * Os números da conta vêm de /api/ml-market?action=resumo-cache&dias=N: um
 * cron pré-calcula em segundo plano os 90 dias completos (todo pedido e todo
 * anúncio que vendeu, não só os 10 que mais venderam — não cabe num único
 * request de 60s, ver handleResumoCron em api/ml-market.js) com um bucket por
 * dia de cada item; qualquer período de 7 a 90 dias é um recorte instantâneo
 * desse cache (fatiarResumoCache), sem nova busca ao Mercado Livre — trocar
 * de período não demora. O gasto com Ads vem do mesmo cache que o painel de
 * Patrocinados usa (ml-reviews.js?resource=ads-painel) — período PRÓPRIO,
 * pode não bater com o período de vendas escolhido aqui; por isso o card de
 * Ads mostra o período real dele.
 */
import {
  Card, Button, Input, Select, Badge, Alert, EmptyState, DataTable, SegmentedControl, h,
} from './design-system/components/index.js';
// A conta de margem pós-ads é a mesma do painel de Patrocinados — importada
// em vez de duplicada, porque os dois são módulo ES.
import { contaDoAnuncio } from './patrocinados-regras.js';

/**
 * @typedef {{ dia: string, receita: number }} DiaDeVenda
 * @typedef {{ id: string, titulo: string, unidades: number, receita: number, visitas: number | null,
 *   conversao: number | null, full: boolean | null, freteGratis: boolean | null, estoque: number | null, link: string | null,
 *   precoMedio: number | null, comissaoUn: number | null, freteUn: number | null, freteAmostras: number,
 *   velocidade: number, diasDeEstoque: number | null }} ItemVendido
 * // completo: true só no resumo de 90 dias pré-calculado pelo cron (ver
 * // handleResumoCron em api/ml-market.js) — topItens tem TODOS os anúncios
 * // que venderam, não só os RESUMO_TOP_ITENS que mais venderam por receita.
 * @typedef {{
 *   versao?: number,
 *   periodo: { de: string, ate: string, dias: number },
 *   vendas: { receita: number, unidades: number, pedidos: number, ticket: number | null, topItens: ItemVendido[], parcial: boolean },
 *   completo?: boolean,
 * }} Resumo
 * @typedef {{ margemUn: number, margemPct: number, lucro: number }} ContaDoItem
 */

const CACHE = 'impoclick-ml-painel';
const PERIODO_GUARDADO = 'impoclick-ml-painel-dias';
// Precisa bater com RESUMO_VERSAO do servidor (api/ml-market.js): resumo
// guardado de um formato antigo é descartado em vez de renderizar pela metade.
const VERSAO = 3;
// 30 minutos: é um painel de acompanhamento, não tempo real, e cada carga faz
// várias consultas ao Mercado Livre.
const CACHE_MINUTOS = 30;
const PERIODOS = [7, 15, 30, 60, 90];

// Mesmo cache de 6h que o painel de Patrocinados mantém — só se LÊ aqui; se
// não existir ainda, buscarPainelAdsSeNecessario() pede uma vez.
const CACHE_ADS_PAINEL = 'impoclick-ads-painel';
const CACHE_HORAS_ADS = 6;

// Exportado (junto com abrir/resumoLiquidoMl) pro painel consolidado da
// página inicial (home-resumo.js) reusar a MESMA busca/conta.
/** @typedef {{ custo: number, unidades: number, pedidos: number }} DiaDeAfiliado
 * @typedef {{ custoTotal: number, unidadesAfiliado: number, pedidosAfiliado: number, porDia: Record<string, DiaDeAfiliado> }} AfiliadoPorItem
 */

/** @type {{ resumo: Resumo | null, em: number | null, carregando: boolean, erro: string | null,
 *   dias: number, custos: Record<string, number>, impostoPct: number, erroCustos: string | null, custosCarregados: boolean,
 *   calculandoEmSegundoPlano: boolean,
 *   ads: { carregando: boolean, painel: any | null, ordenar: { coluna: string, desc: boolean } },
 *   afiliados: { carregando: boolean, carregado: boolean, enviando: boolean, erro: string | null,
 *     porItem: Record<string, AfiliadoPorItem>, periodoInicio: string | null, periodoFim: string | null },
 *   ui: { custoAberto: boolean, anunciosAberto: boolean, detalheId: string | null, filtroMargem: string, faixaMargem: string } }} */
export const estado = {
  resumo: null, em: null, carregando: false, erro: null,
  dias: 30, custos: {}, impostoPct: 0, erroCustos: null, custosCarregados: false,
  // 90 dias não cabe num request síncrono (ver handleResumoCron em
  // api/ml-market.js): fica true enquanto a tela espera o cron terminar de
  // calcular e ainda não tem nenhum resumo completo pra mostrar.
  calculandoEmSegundoPlano: false,
  // Ordenação clicável da tabela "Ver gasto por anúncio" — mesmo pedido já
  // atendido no painel da Amazon, pra achar rápido o que está com ACOS alto
  // ou vendas no negativo sem rolar a lista toda.
  ads: { carregando: false, painel: null, ordenar: { coluna: 'resultado', desc: false } },
  // Sem API pública de Afiliados do ML: porItem vem do relatório .xlsx que o
  // usuário importa à mão (ver blocoUploadAfiliadosMl), guardado no servidor
  // em ml_afiliados_relatorio — carregado uma vez por abertura da tela.
  afiliados: { carregando: false, carregado: false, enviando: false, erro: null, porItem: {}, periodoInicio: null, periodoFim: null },
  ui: { custoAberto: false, anunciosAberto: false, detalheId: null, filtroMargem: '', faixaMargem: '' },
};

// ── Formatação ────────────────────────────────────────────────────────

/** @param {number} v @param {number} [casas] */
const num = (v, casas = 0) => (Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas });
/** @param {number | null} v */
const reais = (v) => (v == null ? '—' : 'R$ ' + num(v, 2));
/** @param {number} v */
const dinheiro = (v) => (v < -0.005 ? '−' : '') + 'R$ ' + num(Math.abs(v), 2);
// Margem SOBRE O PREÇO DE VENDA (o que sobra do que entrou) — mantém o sinal:
// prejuízo aparece como −12,4%, nunca em módulo.
/** @param {number | null | undefined} v */
const margemPct = (v) => (v == null ? '—' : `${(v * 100).toFixed(1).replace('.', ',').replace('-', '−')}%`);
/** @param {number} gasto @param {number} vendas */
const acos = (gasto, vendas) => (vendas > 0 ? num((gasto / vendas) * 100) + '%' : '—');
/** @param {string} iso "AAAA-MM-DD" */
const diaCurto = (iso) => iso.slice(8, 10) + '/' + iso.slice(5, 7);

const api = () => /** @type {any} */ (window).mlApiFetch;
const banco = () => /** @type {any} */ (window).db;

/** @param {string} texto */
function lerNumero(texto) {
  const v = Number(String(texto).replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(v) && v >= 0 ? v : null;
}

// ── Dados ─────────────────────────────────────────────────────────────

/** @param {number} dias */
function lerCache(dias) {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE + '-' + dias) || 'null');
    if (c && c.resumo && c.resumo.versao === VERSAO && Date.now() - c.em < CACHE_MINUTOS * 60000) return c;
  } catch { /* cache ilegível: busca de novo */ }
  return null;
}

async function buscar() {
  const chamar = api();
  if (typeof chamar !== 'function' || estado.carregando) return;
  const dias = estado.dias;
  estado.carregando = true;
  estado.erro = null;
  desenhar();

  // Qualquer período (7 a 90 dias) é um recorte do mesmo cache de 90 dias,
  // pré-calculado em segundo plano por um cron (ver handleResumoCache/
  // handleResumoCron/fatiarResumoCache em api/ml-market.js) — nenhum período
  // busca ao vivo no Mercado Livre, então nunca passa perto do limite de 60s
  // e trocar de período é instantâneo assim que o cache tiver rodado uma vez.
  const cache = await chamar('/api/ml-market?action=resumo-cache&dias=' + dias, 15000);
  estado.carregando = false;
  if (dias !== estado.dias) { buscar(); return; }
  if (!cache) {
    estado.erro = 'Não foi possível falar com o Mercado Livre agora. Tente atualizar em instantes.';
    desenhar();
    return;
  }
  if (!cache.pronto) {
    estado.calculandoEmSegundoPlano = true;
    estado.erro = cache.erro || null;
    desenhar();
    return;
  }
  estado.calculandoEmSegundoPlano = false;
  estado.resumo = cache.resumo;
  estado.em = cache.resumoEm ? Date.parse(cache.resumoEm) : Date.now();
  try { localStorage.setItem(CACHE + '-' + dias, JSON.stringify({ em: estado.em, resumo: cache.resumo })); } catch { /* sem armazenamento */ }
  desenhar();
}

/** Custo de cada produto e imposto: os mesmos do painel de Patrocinados. */
export async function carregarCustos() {
  const b = banco();
  if (estado.custosCarregados || !b || typeof b.getAdsMargemDados !== 'function') return;
  const r = await b.getAdsMargemDados();
  estado.custosCarregados = true;
  if (r.erro) {
    estado.erroCustos = r.erro;
    return;
  }
  // Mescla por cima do que já estava — nunca sobrescreve um custo que o
  // usuário já tenha editado localmente enquanto essa busca ainda rodava
  // (a tabela já aparece com o cache local antes dessa busca terminar).
  estado.custos = { ...r.dados.custos, ...estado.custos };
  if (r.dados.impostoPct != null) estado.impostoPct = r.dados.impostoPct;
  desenhar();
}

/** @param {string} itemId @param {string} texto */
async function salvarCusto(itemId, texto) {
  const vazio = String(texto).trim() === '';
  const valor = vazio ? null : lerNumero(texto);
  if (valor == null && !vazio) return;
  if (valor == null) delete estado.custos[itemId]; else estado.custos[itemId] = valor;
  desenhar();
  const b = banco();
  if (b && typeof b.saveItemCost === 'function') {
    const r = await b.saveItemCost(itemId, valor);
    if (r && r.erro) { estado.erroCustos = r.erro; desenhar(); }
  }
}

/** @param {string} texto */
async function salvarImposto(texto) {
  const v = lerNumero(texto);
  if (v == null || v >= 100) return;
  estado.impostoPct = v;
  desenhar();
  const b = banco();
  if (b && typeof b.saveAdsTax === 'function') await b.saveAdsTax(v);
}

/** @param {number} dias */
function trocarPeriodo(dias) {
  if (dias === estado.dias) return;
  estado.dias = dias;
  estado.calculandoEmSegundoPlano = false;
  try { localStorage.setItem(PERIODO_GUARDADO, String(dias)); } catch { /* sem armazenamento */ }
  const guardado = lerCache(dias);
  if (guardado) {
    estado.resumo = guardado.resumo;
    estado.em = guardado.em;
    desenhar();
    return;
  }
  // Sem cache desse período: some o resumo do outro, senão a tela mostraria
  // "últimos 30 dias" enquanto busca 90.
  estado.resumo = null;
  return buscar();
}

// Exportado só pro seletor de período da Visão Geral (home-resumo.js).
export { trocarPeriodo };

// ── Ads (Patrocinados) ───────────────────────────────────────────────
//
// Mesmo cache de 6h que o painel de Patrocinados mantém (buscarPainel em
// patrocinados.js) — aqui só se LÊ; se ainda não existir, pede uma vez.

/** @returns {any | null} */
function lerPainelAds() {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_ADS_PAINEL) || 'null');
    if (c && c.painel && Date.now() - c.em < CACHE_HORAS_ADS * 3600000) return c.painel;
  } catch { /* sem cache ou ilegível — trata como ainda não calculado */ }
  return null;
}

export async function buscarPainelAdsSeNecessario() {
  if (estado.ads.carregando || lerPainelAds()) { desenhar(); return; }
  const chamar = api();
  if (typeof chamar !== 'function') return;
  estado.ads.carregando = true;
  desenhar();
  // Até 60 s: o servidor lê anúncios, campanhas, pedidos e envios do ML.
  const r = await chamar('/api/ml-reviews?resource=ads-painel', 60000);
  estado.ads.carregando = false;
  if (r) {
    try { localStorage.setItem(CACHE_ADS_PAINEL, JSON.stringify({ em: Date.now(), painel: r })); } catch { /* sem armazenamento */ }
  }
  estado.ads.painel = lerPainelAds();
  desenhar();
}

// Conta sem Product Ads, ou nunca anunciou: não é erro.
const ADS_SEM_CAMPANHA = ['sem_publicidade', 'sem_anunciante'];

/** @returns {Map<string, any>} anúncio do painel de Ads, por itemId */
function mapaAnunciosAds() {
  const painel = lerPainelAds();
  const mapa = new Map();
  if (painel && painel.ok) for (const a of painel.anuncios || []) if (a.itemId) mapa.set(a.itemId, a);
  return mapa;
}

// ── Afiliados (sem API pública — importado via .xlsx) ────────────────

/** Igual api(), mas devolve { error } em vez de sumir com o motivo da falha
 * — upload de arquivo precisa mostrar POR QUE foi recusado. */
function apiComErro() {
  return /** @type {any} */ (window).mlApiFetchComErro;
}

export async function buscarAfiliadosSeNecessario() {
  if (estado.afiliados.carregando || estado.afiliados.carregado) return;
  const chamar = api();
  if (typeof chamar !== 'function') return;
  estado.afiliados.carregando = true;
  desenhar();
  const r = await chamar('/api/ml-status?provider=ml-afiliados', 15000);
  estado.afiliados.carregando = false;
  estado.afiliados.carregado = true;
  if (r && r.conectado) {
    estado.afiliados.porItem = r.porItem || {};
    estado.afiliados.periodoInicio = r.periodoInicio || null;
    estado.afiliados.periodoFim = r.periodoFim || null;
  }
  desenhar();
}

/** Soma o custo de afiliado de um anúncio só nos dias dentro do período de
 * vendas escolhido — mesma ideia do dia-a-dia já usado pros Ads/Shopee, pra
 * não diluir custo de um dia fora da janela que o usuário está vendo.
 * @param {string} itemId @param {string} de @param {string} ate @returns {number} */
function custoAfiliadoNoPeriodo(itemId, de, ate) {
  const dados = estado.afiliados.porItem[itemId];
  if (!dados) return 0;
  let soma = 0;
  for (const [dia, b] of Object.entries(dados.porDia)) {
    if (dia >= de && dia <= ate) soma += b.custo;
  }
  return soma;
}

/** @param {Event} e */
async function onArquivoAfiliadosMl(e) {
  const input = /** @type {HTMLInputElement} */ (e.target);
  const file = input.files && input.files[0];
  if (!file) return;

  estado.afiliados.erro = null;
  estado.afiliados.enviando = true;
  desenhar();

  const bytes = new Uint8Array(await file.arrayBuffer());
  let binario = '';
  const tamanhoBloco = 0x8000;
  for (let i = 0; i < bytes.length; i += tamanhoBloco) {
    binario += String.fromCharCode(.../** @type {any} */ (bytes.subarray(i, i + tamanhoBloco)));
  }
  const arquivoBase64 = btoa(binario);

  const chamar = apiComErro();
  const r = typeof chamar === 'function'
    ? await chamar('/api/ml-status?provider=ml-afiliados&action=upload', 30000, { method: 'POST', body: JSON.stringify({ arquivoBase64 }) })
    : { error: 'Sessão não inicializada. Recarregue a página (F5).' };

  estado.afiliados.enviando = false;
  input.value = '';
  if (!r || r.error || !r.ok) {
    estado.afiliados.erro = (r && r.error) || 'Não consegui importar esse arquivo agora. Tente de novo em instantes.';
    desenhar();
    return;
  }

  estado.afiliados.carregado = false;
  await buscarAfiliadosSeNecessario();
  desenhar();
}

function totalCustoAfiliados() {
  return Object.values(estado.afiliados.porItem).reduce((s, d) => s + d.custoTotal, 0);
}

function blocoUploadAfiliadosMl() {
  const idInput = 'mlp-afiliados-input';
  return h('div', { style: { marginTop: 'var(--space-3)' } },
    h('input', {
      attrs: { type: 'file', accept: '.xlsx', id: idInput },
      style: { display: 'none' },
      on: { change: onArquivoAfiliadosMl },
    }),
    Button({
      variant: 'outline', size: 'sm', iconLeft: 'upload_file',
      children: estado.afiliados.enviando ? 'Enviando…' : 'Importar relatório de Afiliados (.xlsx)',
      disabled: estado.afiliados.enviando,
      on: { click: () => { const el = document.getElementById(idInput); if (el instanceof HTMLInputElement) el.click(); } },
    }),
    h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: 'var(--space-2)' } },
      'Baixe em Vendas com afiliados → Relatório de campanhas → Baixar relatório, e importe esse arquivo aqui sempre que quiser atualizar.'));
}

function blocoAfiliadosMl() {
  const a = estado.afiliados;
  const temDados = Object.keys(a.porItem).length > 0;
  return Card({
    compact: true,
    eyebrow: 'Mercado Livre · Afiliados' + (temDados && a.periodoInicio && a.periodoFim ? ` · ${diaCurto(a.periodoInicio)} a ${diaCurto(a.periodoFim)}` : ''),
    children: h('div', {},
      temDados
        ? h('p', { style: { color: 'var(--text-muted)', fontSize: '0.85rem' } },
          `Custo com afiliados no período importado: ${reais(totalCustoAfiliados())} — já descontado, diluído entre todas as vendas de cada produto, no líquido acima.`)
        : h('p', { style: { color: 'var(--text-muted)', fontSize: '0.85rem' } },
          'O Mercado Livre não tem API pública para Afiliados. Importe o relatório de campanhas aqui pra descontar esse custo do líquido por anúncio.'),
      a.erro ? Alert({ tone: 'danger', title: 'Não consegui importar', children: a.erro }) : null,
      blocoUploadAfiliadosMl()),
  });
}

// ── Lucro por anúncio ─────────────────────────────────────────────────

/**
 * A mesma conta do painel de Patrocinados: preço − comissão − frete − imposto
 * − custo. É o lucro ANTES do gasto com anúncio.
 * @param {ItemVendido} i @returns {ContaDoItem | null}
 */
function contaDoItem(i) {
  const custo = estado.custos[i.id];
  if (custo == null || i.precoMedio == null || i.comissaoUn == null || !(i.precoMedio > 0)) return null;
  const imposto = i.precoMedio * (estado.impostoPct / 100);
  const margemUn = i.precoMedio - i.comissaoUn - (i.freteUn || 0) - imposto - custo;
  return { margemUn, margemPct: margemUn / i.precoMedio, lucro: margemUn * i.unidades };
}

// Junta o pré-Ads (contaDoItem, do período de vendas escolhido) com o pós-Ads
// (contaDoAnuncio, do período PRÓPRIO do painel de Ads) quando o item tiver
// anúncio patrocinado — mesma ideia do resumoLiquidoMargem() do painel da
// Amazon, mas sem a complicação de amostra parcial (o resumo do ML já vem
// completo, não paginado aos poucos).
/** @returns {{ vendasTotais: number, pedidos: number, linhas: Array<{ id: string, titulo: string, link: string | null, unidades: number, lucroTotal: number, lucroPct: number, temAds: boolean, temAfiliado: boolean }>, liquidoTotal: number, noPrejuizo: number, pctMedia: number | null, semCustoCount: number, semCustoTitulos: string[], temAlgumAds: boolean, temAlgumAfiliado: boolean }} */
export function resumoLiquidoMl() {
  const r = /** @type {Resumo} */ (estado.resumo);
  const mapaAds = mapaAnunciosAds();
  const linhas = [];
  const semCustoTitulos = [];
  let temAlgumAds = false;
  let temAlgumAfiliado = false;

  for (const i of r.vendas.topItens) {
    const c = contaDoItem(i);
    if (!c) { semCustoTitulos.push(i.titulo); continue; }
    const anuncio = mapaAds.get(i.id);
    let lucroTotal = c.lucro;
    let lucroPct = c.margemPct;
    let temAds = false;
    // Receita usada pra recalcular a % final — a mesma base do Ads quando
    // houver (período próprio do painel de Patrocinados), senão a receita do
    // item no período de vendas escolhido.
    let receitaBase = i.precoMedio != null ? i.precoMedio * i.unidades : 0;
    if (anuncio) {
      const contaAds = contaDoAnuncio(anuncio, { custoUn: estado.custos[i.id], impostoPct: estado.impostoPct, margemMinimaPct: 10 });
      if (contaAds.lucroPosAds != null && anuncio.metricas.investimento > 0) {
        lucroTotal = contaAds.lucroPosAds;
        lucroPct = contaAds.margemPosAdsPct != null ? contaAds.margemPosAdsPct : lucroPct;
        receitaBase = contaAds.receitaTotal;
        temAds = true;
        temAlgumAds = true;
      }
    }
    // Afiliados: mesma ideia do Ads — custo total do período diluído em TODAS
    // as vendas do produto, subtraído em bloco do lucro (não por unidade).
    let temAfiliado = false;
    const custoAfiliado = custoAfiliadoNoPeriodo(i.id, r.periodo.de, r.periodo.ate);
    if (custoAfiliado > 0) {
      lucroTotal -= custoAfiliado;
      if (receitaBase > 0) lucroPct = lucroTotal / receitaBase;
      temAfiliado = true;
      temAlgumAfiliado = true;
    }
    linhas.push({ id: i.id, titulo: i.titulo, link: i.link, unidades: i.unidades, lucroTotal, lucroPct, temAds, temAfiliado });
  }

  const liquidoTotal = linhas.reduce((s, l) => s + l.lucroTotal, 0);
  const noPrejuizo = linhas.filter((l) => l.lucroTotal < 0).length;
  // Média simples das margens (%) de cada produto — não ponderada por venda —
  // pra dar uma noção rápida de "quantos % eu tô recebendo em média".
  const pctMedia = linhas.length ? linhas.reduce((s, l) => s + l.lucroPct, 0) / linhas.length : null;
  return {
    vendasTotais: r.vendas.unidades, pedidos: r.vendas.pedidos, linhas, liquidoTotal, noPrejuizo, pctMedia,
    semCustoCount: semCustoTitulos.length, semCustoTitulos, temAlgumAds, temAlgumAfiliado,
  };
}

// ── Tela ─────────────────────────────────────────────────────────────

/** @param {string} rotulo @param {string} valor @param {string} [cor] @param {string} [nota] */
function cartaoNumero(rotulo, valor, cor, nota) {
  return Card({ compact: true, children: [
    h('div', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', fontWeight: '600' } }, rotulo),
    h('div', { style: { fontSize: '1.4rem', fontWeight: '700', color: cor || 'var(--text-title)', marginTop: '0.2rem' } }, valor),
    nota && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: '0.25rem' } }, nota),
  ] });
}

// Abre "Cadastrar custo por produto" e rola até lá — alvo do cartão "Custo
// pendente" abaixo, pra não deixar o aviso só na letra pequena do rodapé.
function abrirCadastroCusto() {
  estado.ui.custoAberto = true;
  desenhar();
  requestAnimationFrame(() => {
    const el = document.getElementById('mlp-cadastrar-custo');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

// Pílula "carregando" — pedido do usuário pra aparecer em cima dos cardzinhos
// da visão geral, não só no aviso lá no topo da página (que rola pra fora da
// vista quando a tabela é longa).
function avisoCarregandoMl() {
  if (estado.carregando) return Badge({ tone: 'accent', icon: 'refresh', children: 'Atualizando…' });
  if (estado.calculandoEmSegundoPlano) return Badge({ tone: 'accent', icon: 'refresh', children: 'Ainda estamos carregando…' });
  return null;
}

// Select, não SegmentedControl: 5 opções passa do teto de 4 do componente
// (ver design-system/components/forms/SegmentedControl.js). Só no canto do
// card de visão geral — não duplicar lá em cima, no cabeçalho da página.
function seletorPeriodoMl() {
  return Select({
    options: PERIODOS.map((d) => ({ value: String(d), label: d + ' dias' })),
    value: String(estado.dias),
    on: { change: (e) => trocarPeriodo(Number(/** @type {HTMLSelectElement} */ (e.target).value)) },
  });
}

function acaoVisaoGeralMl() {
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: '0.5rem' } },
    avisoCarregandoMl(), seletorPeriodoMl());
}

// Card de topo: resumo em números + lista ordenada (pior primeiro) com barra
// colorida por anúncio — mesma resposta visual que o painel da Amazon dá para
// "estou perdendo dinheiro?".
/** @param {Resumo} r */
function blocoVisaoLiquidaMl(r) {
  if (!r.vendas.topItens.length) {
    return Card({
      eyebrow: 'Mercado Livre · visão geral',
      title: 'Quanto está sobrando líquido',
      action: acaoVisaoGeralMl(),
      children: EmptyState({ icon: 'calculate', title: 'Nenhuma venda no período', children: 'Sem vendas não há preço nem comissão real para calcular.' }),
    });
  }

  const res = resumoLiquidoMl();
  if (!res.linhas.length) {
    return Card({
      eyebrow: 'Mercado Livre · visão geral',
      title: 'Quanto está sobrando líquido',
      action: acaoVisaoGeralMl(),
      children: EmptyState({
        icon: 'calculate',
        title: 'Cadastre o custo dos produtos',
        children: 'Abra "Cadastrar custo por produto" abaixo e preencha o custo de cada um pra ver aqui o líquido real, já descontando comissão, frete, imposto, Ads e Afiliados.',
      }),
    });
  }

  const maxAbs = Math.max(...res.linhas.map((l) => Math.abs(l.lucroTotal)), 1);
  // Ordena pela PORCENTAGEM de margem (não pelo total nem pelo R$ por
  // unidade) — pedido do usuário: quem está com a menor margem % fica
  // primeiro, e a lista segue crescente até a maior margem % lá embaixo.
  const ordenado = [...res.linhas].sort((a, b) => a.lucroPct - b.lucroPct);

  const lista = h('div', { className: 'amp-liquido-lista' }, ordenado.map((l) => {
    const positivo = l.lucroTotal >= 0;
    const largura = Math.max(2, Math.round((Math.abs(l.lucroTotal) / maxAbs) * 50));
    const nomeTag = l.link
      // Clicar no título abre o anúncio de verdade no Mercado Livre; o valor
      // abre o detalhamento. Dois elementos clicáveis, não um só — <a> dentro
      // de <button> seria HTML inválido.
      ? h('a', { className: 'amp-liquido-sku', attrs: { href: l.link, target: '_blank', rel: 'noopener noreferrer', title: 'Abrir anúncio no Mercado Livre' } },
        l.titulo, h('span', { className: 'amp-liquido-vendas' }, l.unidades + ' venda(s)'))
      : h('span', { className: 'amp-liquido-sku' }, l.titulo, h('span', { className: 'amp-liquido-vendas' }, l.unidades + ' venda(s)'));
    return h('div', { className: 'amp-liquido-item' },
      nomeTag,
      h('button', {
        className: 'amp-liquido-valor is-' + (positivo ? 'positivo' : 'negativo'),
        attrs: { type: 'button', 'aria-label': `Ver detalhamento do líquido de ${l.titulo}` },
        on: { click: () => { estado.ui.detalheId = l.id; desenhar(); } },
      },
        (positivo ? '+ ' : '− ') + reais(Math.abs(l.lucroTotal)) + (l.temAds ? ' *' : '') + (l.temAfiliado ? ' †' : ''),
        h('span', { className: 'amp-liquido-margem' }, margemPct(l.lucroPct) + ' por unidade')),
      h('div', { className: 'amp-liquido-trilha' },
        h('div', { className: 'amp-liquido-meio' }),
        h('div', { className: 'amp-liquido-barra is-' + (positivo ? 'positivo' : 'negativo'), style: { width: largura + '%' } })));
  }));

  return Card({
    eyebrow: 'Mercado Livre · visão geral',
    title: `Quanto está sobrando líquido (${r.periodo.dias} dias)`,
    action: acaoVisaoGeralMl(),
    children: [
      h('div', { className: 'amp-numeros' },
        cartaoNumero('Vendas', String(res.vendasTotais)),
        cartaoNumero('Pedidos', String(res.pedidos)),
        cartaoNumero('Líquido total', (res.liquidoTotal >= 0 ? '+ ' : '− ') + reais(Math.abs(res.liquidoTotal)), res.liquidoTotal >= 0 ? 'var(--success)' : 'var(--danger)'),
        cartaoNumero('Porcentagem média', res.pctMedia != null ? `${(res.pctMedia * 100).toFixed(1).replace('.', ',')}%` : '—', res.pctMedia != null && res.pctMedia < 0 ? 'var(--danger)' : undefined),
        cartaoNumero('No prejuízo', `${res.noPrejuizo} de ${res.linhas.length}`, res.noPrejuizo > 0 ? 'var(--danger)' : 'var(--success)'),
        // Só aparece quando falta custo — sem isso, um anúncio vendendo bem
        // (tipo o saco de pó) some da conta acima sem nenhum aviso visível.
        res.semCustoCount > 0 && Card({
          compact: true, interactive: true,
          attrs: { role: 'button', tabindex: '0', 'aria-label': 'Cadastrar custo dos produtos pendentes' },
          on: {
            click: abrirCadastroCusto,
            keydown: (e) => { if (/** @type {KeyboardEvent} */ (e).key === 'Enter') abrirCadastroCusto(); },
          },
          children: [
            h('div', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', fontWeight: '600' } }, 'Falta cadastro'),
            h('div', { style: { fontSize: '1.4rem', fontWeight: '700', color: 'var(--warning)', marginTop: '0.2rem' } }, String(res.semCustoCount)),
            h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: '0.25rem' } },
              `produto${res.semCustoCount > 1 ? 's' : ''} sem custo — clique pra cadastrar`),
          ],
        })),
      lista,
      h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: '0.75rem' } }, 'Clique em um anúncio pra ver o detalhamento completo (preço, comissão, frete, imposto, custo, Ads e Afiliados).'),
      // O cartão "Falta cadastro" acima já avisa o total; aqui vai o nome de
      // cada um, pra quem quiser saber qual produto cadastrar sem esperar
      // abrir "Cadastrar custo por produto" pra descobrir.
      res.semCustoCount > 0 && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: '0.35rem' } },
        `Sem custo cadastrado: ${res.semCustoTitulos.join(', ')}.`),
      res.temAlgumAds && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: '0.35rem' } },
        '* já descontando Ads, no período PRÓPRIO do painel de Patrocinados (pode não ser o mesmo período de vendas escolhido acima).'),
      res.temAlgumAfiliado && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: '0.35rem' } },
        '† já descontando o custo de Afiliados, diluído entre todas as vendas do produto no período escolhido acima.'),
    ],
  });
}

/** @param {string} label @param {string} valor @param {{ forte?: boolean, cor?: string, total?: boolean, sufixo?: string }} [opts] */
function linhaDetalhe(label, valor, opts = {}) {
  return h('div', { className: 'amp-linha-modal' + (opts.total ? ' is-total' : '') },
    h('span', { style: opts.forte ? { fontWeight: '700', color: 'var(--text-title)' } : undefined }, label),
    h('span', { style: { fontWeight: opts.forte ? '700' : '600', color: opts.cor || (opts.forte ? 'var(--text-title)' : 'var(--text-body)') } },
      valor,
      opts.sufixo && h('span', { className: 'amp-linha-margem' }, opts.sufixo)));
}

// Detalhamento completo do líquido por anúncio: preço, comissão, frete,
// imposto, custo e, quando houver anúncio patrocinado, o gasto com Ads e
// quanto da venda veio atribuída a ele.
function modalDetalheMl() {
  const id = estado.ui.detalheId;
  if (!id) return null;
  const r = /** @type {Resumo} */ (estado.resumo);
  const i = r.vendas.topItens.find((x) => x.id === id);
  if (!i) return null;

  const fechar = () => { estado.ui.detalheId = null; desenhar(); };
  const custoUn = estado.custos[i.id];
  const c = contaDoItem(i);
  const imposto = i.precoMedio != null ? i.precoMedio * (estado.impostoPct / 100) : null;

  const anuncio = mapaAnunciosAds().get(i.id);
  const contaAds = anuncio ? contaDoAnuncio(anuncio, { custoUn, impostoPct: estado.impostoPct, margemMinimaPct: 10 }) : null;
  const temAds = !!(contaAds && anuncio.metricas.investimento > 0);
  const adsUn = temAds ? (anuncio.metricas.unidadesAds > 0 ? anuncio.metricas.investimento / contaAds.unidadesTotais : 0) : 0;

  const custoAfiliadoTotal = custoAfiliadoNoPeriodo(i.id, r.periodo.de, r.periodo.ate);
  const temAfiliado = custoAfiliadoTotal > 0;
  const afiliadoUn = temAfiliado ? custoAfiliadoTotal / i.unidades : 0;
  const receitaBase = temAds ? contaAds.receitaTotal : (i.precoMedio != null ? i.precoMedio * i.unidades : 0);

  let lucroFinal = temAds ? contaAds.lucroPosAds : (c ? c.lucro : null);
  let pctFinal = temAds ? contaAds.margemPosAdsPct : (c ? c.margemPct : null);
  if (lucroFinal != null && temAfiliado) {
    lucroFinal -= custoAfiliadoTotal;
    if (receitaBase > 0) pctFinal = lucroFinal / receitaBase;
  }
  const lucroPositivo = lucroFinal != null && lucroFinal >= 0;
  const denominadorFinal = temAds ? Math.max(1, contaAds.unidadesTotais) : Math.max(1, i.unidades);
  const rotulosFinal = [temAds && 'Ads', temAfiliado && 'Afiliados'].filter(Boolean);
  const rotuloFinal = rotulosFinal.length ? `Líquido final (com ${rotulosFinal.join(' e ')})` : 'Líquido';

  const cartao = h('div', { className: 'modal-card', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'mlp-detalhe-titulo' } },
    h('div', { className: 'modal-header' },
      h('h3', { attrs: { id: 'mlp-detalhe-titulo' } }, i.titulo),
      h('button', { className: 'modal-close-btn', attrs: { type: 'button', 'aria-label': 'Fechar' }, on: { click: fechar } }, '×')),
    h('p', { style: { color: 'var(--text-muted)', fontSize: '0.85rem', marginBottom: '1rem' } },
      `Preço e taxas são médias reais das vendas dos últimos ${r.periodo.dias} dias.`),
    h('div', {},
      i.precoMedio != null && linhaDetalhe('Preço médio de venda', reais(i.precoMedio)),
      linhaDetalhe('(−) Comissão', reais(i.comissaoUn)),
      linhaDetalhe('(−) Frete', i.freteUn != null ? reais(i.freteUn) : 'não lido'),
      imposto != null && linhaDetalhe('(−) Imposto sobre a venda (' + num(estado.impostoPct) + '%)', reais(imposto)),
      linhaDetalhe('(−) Custo do produto', custoUn != null ? reais(custoUn) : '—'),
      c && linhaDetalhe((temAds || temAfiliado) ? '= Líquido antes de Ads/Afiliados' : 'Líquido', dinheiro(c.margemUn),
        { forte: !(temAds || temAfiliado), total: !(temAds || temAfiliado), sufixo: margemPct(c.margemPct), cor: (temAds || temAfiliado) ? undefined : (c.margemUn >= 0 ? 'var(--success)' : 'var(--danger)') }),
      temAds && linhaDetalhe('(−) Gasto com Ads (por unidade)', dinheiro(adsUn)),
      temAfiliado && linhaDetalhe('(−) Gasto com Afiliados (por unidade)', dinheiro(afiliadoUn)),
      (temAds || temAfiliado) && linhaDetalhe(rotuloFinal, dinheiro((lucroFinal || 0) / denominadorFinal),
        { forte: true, total: true, sufixo: margemPct(pctFinal), cor: lucroPositivo ? 'var(--success)' : 'var(--danger)' })),
    temAds && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.5rem' } },
      `Nesse anúncio, Ads investiu ${reais(anuncio.metricas.investimento)} e gerou ${reais(anuncio.metricas.receitaAds)} em vendas atribuídas — ACOS de ${acos(anuncio.metricas.investimento, anuncio.metricas.receitaAds)}, no período próprio do painel de Patrocinados.`),
    temAfiliado && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.5rem' } },
      `Custo de Afiliados no período de vendas escolhido: ${reais(custoAfiliadoTotal)}, diluído entre as ${i.unidades} venda(s) deste produto nesses dias.`),
    i.link && h('p', { style: { marginTop: '0.75rem' } },
      h('a', { className: 'mlp-link', attrs: { href: i.link, target: '_blank', rel: 'noopener' } }, 'Ver anúncio no Mercado Livre')),
    h('p', { style: { color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.5rem' } },
      'Imposto e custo usam os valores desta tela — mude em "Cadastrar custo por produto" abaixo para atualizar aqui também.'));

  const fundo = h('div', { className: 'modal-overlay', attrs: { id: 'mlp-detalhe' } }, cartao);
  fundo.addEventListener('click', (e) => { if (e.target === fundo) fechar(); });
  return fundo;
}

/** @param {ItemVendido} i */
function celulaCustoMl(i) {
  const custoUn = estado.custos[i.id];
  const campoCusto = Input({
    type: 'text',
    placeholder: 'Digite o custo',
    value: custoUn != null ? num(custoUn, 2) : '',
    className: 'mlp-custo',
    attrs: { inputmode: 'decimal', 'aria-label': 'Custo unitário, em reais, de ' + i.titulo },
    on: {
      change: (e) => salvarCusto(i.id, /** @type {HTMLInputElement} */ (e.target).value),
      keydown: (e) => { if (/** @type {KeyboardEvent} */ (e).key === 'Enter') /** @type {HTMLInputElement} */ (e.target).blur(); },
    },
  });

  const c = contaDoItem(i);
  if (!c) return h('div', {}, campoCusto, h('span', { style: { color: 'var(--text-muted)', fontSize: '0.8rem' } }, i.comissaoUn == null ? 'Sem comissão calculada' : 'Digite o custo para ver a margem'));

  const lucro = c.margemUn >= 0;
  return h('div', {}, campoCusto,
    h('button', {
      className: 'amp-taxa-link',
      attrs: { type: 'button', 'aria-label': 'Ver detalhamento completo do líquido de ' + i.titulo },
      on: { click: () => { estado.ui.detalheId = i.id; desenhar(); } },
      style: { color: lucro ? 'var(--success)' : 'var(--danger)', fontSize: '0.85rem', fontWeight: '600' },
    }, `${lucro ? 'Lucro' : 'Prejuízo'} líquido: ${reais(Math.abs(c.margemUn))} (${(c.margemPct * 100).toFixed(1).replace('.', ',')}%)`));
}

/** @param {ItemVendido} i */
function celulaComissaoMl(i) {
  if (i.comissaoUn == null) return '—';
  return h('button', {
    className: 'amp-taxa-link',
    attrs: { type: 'button', 'aria-label': 'Ver detalhamento completo do líquido de ' + i.titulo },
    on: { click: () => { estado.ui.detalheId = i.id; desenhar(); } },
  }, reais(i.comissaoUn + (i.freteUn || 0)));
}

// Busca por nome ou SKU na tabela "Cadastrar custo por produto" — mesmo
// pedido já atendido no painel da Amazon e do Shopee, pra achar um produto
// sem rolar a lista toda.
/** @param {Resumo} r @returns {ItemVendido[]} */
function itensMargemMlFiltrados(r) {
  const termo = estado.ui.filtroMargem.trim().toLowerCase();
  const faixa = LIMIAR_FAIXA_MARGEM[estado.ui.faixaMargem];
  return r.vendas.topItens.filter((i) => {
    if (termo && !((i.titulo || '').toLowerCase().includes(termo) || i.id.toLowerCase().includes(termo))) return false;
    if (faixa) {
      const m = margemFinalPctMl(i);
      if (m == null) return false;
      if (faixa.acima ? m < faixa.valor : m >= faixa.valor) return false;
    }
    return true;
  });
}

// Botão rápido pra achar quem está vendendo com pouca (ou nenhuma) margem, ou
// quem está saudável (> 20%) — sem precisar rolar a lista toda nem calcular
// na cabeça — mesmo recorte nos três painéis (ML, Amazon, Shopee). Usa a
// margem FINAL (já com Ads, quando o anúncio tiver investimento — mesma
// conta do modal de detalhe).
const FAIXAS_MARGEM = /** @type {const} */ ([
  { value: '', label: 'Todos' },
  { value: 'acima20', label: '> 20%' },
  { value: '10', label: '< 10%' },
  { value: 'prejuizo', label: 'Prejuízo' },
]);
/** @type {Record<string, { valor: number, acima?: boolean }>} */
const LIMIAR_FAIXA_MARGEM = { acima20: { valor: 0.20, acima: true }, 10: { valor: 0.10 }, prejuizo: { valor: 0 } };

/** @param {ItemVendido} i @returns {number | null} Margem líquida final (%) — mesma conta do modal de detalhe (já com Ads, quando houver). */
function margemFinalPctMl(i) {
  const c = contaDoItem(i);
  if (!c) return null;
  const custoUn = estado.custos[i.id];
  const anuncio = mapaAnunciosAds().get(i.id);
  const contaAds = anuncio ? contaDoAnuncio(anuncio, { custoUn, impostoPct: estado.impostoPct, margemMinimaPct: 10 }) : null;
  const temAds = !!(contaAds && anuncio.metricas.investimento > 0);
  return temAds ? contaAds.margemPosAdsPct : c.margemPct;
}

function seletorFaixaMargem() {
  return SegmentedControl({
    options: FAIXAS_MARGEM,
    value: estado.ui.faixaMargem,
    onChange: (v) => { estado.ui.faixaMargem = v; desenhar(); },
  });
}

/** @param {Resumo} r */
function blocoMargemMl(r) {
  const imposto = Input({
    label: 'Imposto sobre a venda (%)',
    type: 'text',
    value: num(estado.impostoPct, 2),
    className: 'mlp-imposto',
    attrs: { inputmode: 'decimal' },
    hint: 'O mesmo do painel de Patrocinados.',
    on: { change: (e) => salvarImposto(/** @type {HTMLInputElement} */ (e.target).value) },
  });

  const filtrados = itensMargemMlFiltrados(r);
  const busca = Input({
    type: 'search',
    placeholder: 'Buscar por nome ou SKU…',
    value: estado.ui.filtroMargem,
    attrs: { 'aria-label': 'Buscar produto por nome ou SKU' },
    on: {
      change: (e) => { estado.ui.filtroMargem = /** @type {HTMLInputElement} */ (e.target).value; desenhar(); },
      keydown: (e) => { if (/** @type {KeyboardEvent} */ (e).key === 'Enter') /** @type {HTMLInputElement} */ (e.target).blur(); },
    },
  });

  const corpo = !r.vendas.topItens.length
    ? EmptyState({ icon: 'calculate', title: 'Nenhuma venda no período', children: 'Sem vendas não há preço nem comissão real para calcular.' })
    : h('div', {},
        imposto,
        h('div', { className: 'mlp-filtro-margem' }, seletorFaixaMargem()),
        busca,
        filtrados.length
          ? DataTable({
              columns: [
                { key: 'titulo', label: 'Anúncio', primary: true, render: (/** @type {ItemVendido} */ i) => h('div', {},
                  i.link ? h('a', { className: 'mlp-link', attrs: { href: i.link, target: '_blank', rel: 'noopener' } }, i.titulo) : h('span', {}, i.titulo),
                  h('span', { className: 'mlp-celula-nota' }, i.id)) },
                { key: 'preco', label: 'Preço médio', align: 'right', render: (/** @type {ItemVendido} */ i) => reais(i.precoMedio) },
                { key: 'comissao', label: 'Comissão + frete (média)', align: 'right', render: celulaComissaoMl },
                { key: 'unidades', label: 'Unidades', align: 'right', render: (/** @type {ItemVendido} */ i) => String(i.unidades) },
                { key: 'custo', label: 'Custo do produto / margem', render: celulaCustoMl },
              ],
              rows: filtrados,
            })
          : h('p', { className: 'mlp-sub' },
              estado.ui.filtroMargem
                ? `Nenhum produto encontrado para "${estado.ui.filtroMargem}".`
                : 'Nenhum produto nessa faixa de margem.'),
        h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: '0.5rem' } },
          r.completo
            ? `Todos os ${r.vendas.topItens.length} anúncios que venderam no período.`
            : `Só os ${r.vendas.topItens.length} anúncios que mais venderam no período — não é o catálogo inteiro.`));

  // Recolhido por padrão, mesma ideia do painel da Amazon. O id é o alvo do
  // cartão "Falta cadastro" em blocoVisaoLiquidaMl — clicar nele abre e rola
  // até aqui, pra não precisar procurar a seção manualmente.
  return Card({
    compact: true,
    eyebrow: 'Mercado Livre · pedidos pagos',
    children: h('details', {
      className: 'mlp-detalhe',
      attrs: { id: 'mlp-cadastrar-custo', open: estado.ui.custoAberto },
      on: { toggle: (e) => { estado.ui.custoAberto = /** @type {HTMLDetailsElement} */ (e.target).open; } },
    },
      h('summary', {}, 'Cadastrar custo por produto'),
      h('div', { style: { marginTop: '1rem' } }, corpo)),
  });
}

/** @param {any} a */
function celulaResultadoAnuncioMl(a) {
  const resultado = a.metricas.receitaAds - a.metricas.investimento;
  return h('strong', { style: { color: resultado >= 0 ? 'var(--success)' : 'var(--danger)' } }, dinheiro(resultado));
}

// TACOS (gasto / vendas totais, com ou sem anúncio) em vez do ACOS (gasto /
// só as vendas atribuídas ao anúncio) — mesma distinção feita no painel da
// Amazon, pra não esconder que um anúncio caro pode estar puxando venda
// orgânica também.
/** @param {any} a @returns {number} */
function vendasTotaisAnuncioMl(a) {
  return a.metricas.receitaAds + a.metricas.receitaOrganica;
}

/** @param {any} a @param {string} coluna @returns {number} */
function valorOrdenarAnuncioMl(a, coluna) {
  switch (coluna) {
    case 'impressoes': return a.metricas.impressoes;
    case 'cliques': return a.metricas.cliques;
    case 'gasto': return a.metricas.investimento;
    case 'vendas': return a.metricas.receitaAds;
    case 'unidades': return a.metricas.unidadesAds;
    case 'acos': return a.metricas.receitaAds > 0 ? a.metricas.investimento / a.metricas.receitaAds : -Infinity;
    case 'tacos': { const v = vendasTotaisAnuncioMl(a); return v > 0 ? a.metricas.investimento / v : -Infinity; }
    case 'resultado': return a.metricas.receitaAds - a.metricas.investimento;
    default: return 0;
  }
}

// Clicar no cabeçalho ordena por aquela coluna — mesmo recurso do painel da
// Amazon, pra achar rápido quem está com ACOS alto ou vendas no negativo
// sem rolar a tabela inteira.
/** @param {string} coluna */
function alternarOrdemAnuncioMl(coluna) {
  const o = estado.ads.ordenar;
  estado.ads.ordenar = o.coluna === coluna ? { coluna, desc: !o.desc } : { coluna, desc: true };
  desenhar();
}

/** @param {string} texto @param {string} coluna */
function rotuloOrdenavelMl(texto, coluna) {
  const ativa = estado.ads.ordenar.coluna === coluna;
  const seta = ativa ? (estado.ads.ordenar.desc ? ' ↓' : ' ↑') : '';
  return h('button', {
    className: 'mlp-th-ordenar',
    attrs: { type: 'button', 'aria-label': 'Ordenar por ' + texto },
    on: { click: () => alternarOrdemAnuncioMl(coluna) },
  }, texto + seta);
}

function blocoAnunciosMl() {
  const painel = lerPainelAds();
  if (!painel && estado.ads.carregando) {
    return Card({ children: h('p', { style: { color: 'var(--text-muted)' } }, 'Verificando os seus anúncios patrocinados…') });
  }
  if (!painel) {
    return Card({ children: Button({ variant: 'outline', size: 'sm', children: 'Carregar gasto com Ads', on: { click: buscarPainelAdsSeNecessario } }) });
  }
  if (!painel.ok) {
    return Card({
      eyebrow: 'Mercado Ads',
      children: ADS_SEM_CAMPANHA.includes(painel.motivo)
        ? EmptyState({ icon: 'campaign', title: 'Publicidade não habilitada', children: painel.mensagem || 'Esta conta ainda não tem campanhas de Product Ads.' })
        : Alert({ tone: 'danger', title: 'Não foi possível carregar os anúncios patrocinados', children: painel.mensagem || '' }),
    });
  }

  const anuncios = painel.anuncios || [];
  if (!anuncios.length) {
    return Card({
      eyebrow: 'Mercado Ads',
      children: EmptyState({ icon: 'campaign', title: 'Nenhum anúncio patrocinado ativo', children: 'Quando você tiver campanhas de Product Ads, o gasto aparece aqui.' }),
    });
  }

  const totalGasto = anuncios.reduce((/** @type {number} */ s, /** @type {any} */ a) => s + a.metricas.investimento, 0);
  const totalVendas = anuncios.reduce((/** @type {number} */ s, /** @type {any} */ a) => s + a.metricas.receitaAds, 0);
  const periodo = painel.periodo;

  return Card({
    compact: true,
    eyebrow: 'Mercado Ads' + (periodo ? ` · ${periodo.dias} dias (${diaCurto(periodo.de)} a ${diaCurto(periodo.ate)})` : ''),
    children: h('div', {},
      h('p', { style: { color: 'var(--text-muted)', fontSize: '0.85rem' } },
        `Gasto com Ads: ${reais(totalGasto)} · vendas atribuídas: ${reais(totalVendas)} · ACOS geral: ${acos(totalGasto, totalVendas)}. Já descontado por anúncio no líquido acima.`),
      h('details', {
        className: 'mlp-detalhe',
        attrs: { open: estado.ui.anunciosAberto },
        on: { toggle: (e) => { estado.ui.anunciosAberto = /** @type {HTMLDetailsElement} */ (e.target).open; } },
      },
        h('summary', {}, 'Ver gasto por anúncio, ou ir ao Painel de Patrocinados'),
        h('div', { style: { marginTop: '1rem' } },
          DataTable({
            columns: [
              { key: 'titulo', label: 'Anúncio', primary: true, render: (/** @type {any} */ a) => h('div', {}, h('strong', {}, a.titulo), h('span', { className: 'mlp-celula-nota' }, a.itemId)) },
              { key: 'impressoes', label: rotuloOrdenavelMl('Impressões', 'impressoes'), align: 'right', render: (/** @type {any} */ a) => num(a.metricas.impressoes) },
              { key: 'cliques', label: rotuloOrdenavelMl('Cliques', 'cliques'), align: 'right', render: (/** @type {any} */ a) => num(a.metricas.cliques) },
              { key: 'gasto', label: rotuloOrdenavelMl('Gasto com ads', 'gasto'), align: 'right', render: (/** @type {any} */ a) => reais(a.metricas.investimento) },
              { key: 'vendas', label: rotuloOrdenavelMl('Vendas atribuídas', 'vendas'), align: 'right', render: (/** @type {any} */ a) => reais(a.metricas.receitaAds) },
              { key: 'unidades', label: rotuloOrdenavelMl('Unidades', 'unidades'), align: 'right', render: (/** @type {any} */ a) => num(a.metricas.unidadesAds) },
              { key: 'acos', label: rotuloOrdenavelMl('ACOS', 'acos'), align: 'right', render: (/** @type {any} */ a) => acos(a.metricas.investimento, a.metricas.receitaAds) },
              { key: 'tacos', label: rotuloOrdenavelMl('TACOS', 'tacos'), align: 'right', render: (/** @type {any} */ a) => acos(a.metricas.investimento, vendasTotaisAnuncioMl(a)) },
              { key: 'resultado', label: rotuloOrdenavelMl('Vendas − gasto', 'resultado'), align: 'right', render: celulaResultadoAnuncioMl },
            ],
            // Ordena pela coluna clicada (ver alternarOrdemAnuncioMl) — padrão
            // é "pior resultado primeiro" (vendas atribuídas − gasto, o mais
            // negativo no topo), mesmo padrão do painel da Amazon.
            rows: [...anuncios].sort((a, b) =>
              (valorOrdenarAnuncioMl(a, estado.ads.ordenar.coluna) - valorOrdenarAnuncioMl(b, estado.ads.ordenar.coluna))
              * (estado.ads.ordenar.desc ? -1 : 1)),
          }),
          h('p', { style: { marginTop: '1rem' } }, Button({ variant: 'outline', size: 'sm', children: 'Abrir Painel de Patrocinados completo', on: { click: () => irPara('view-ads') } }))))),
  });
}

/** Leva para outra aba do site, pelo próprio menu. @param {string} view */
function irPara(view) {
  const botao = document.querySelector('[data-view="' + view + '"]');
  if (botao instanceof HTMLElement) botao.click();
}

function tela() {
  const r = estado.resumo;
  const atualizado = estado.em ? new Date(estado.em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : null;

  if (r && r.versao !== VERSAO && !estado.carregando) setTimeout(buscar, 0);

  const topo = h('div', { className: 'mlp-topo' },
    h('div', {},
      h('h2', { className: 'mlp-h' }, 'Painel do Mercado Livre'),
      h('p', { className: 'mlp-sub' }, r
        ? 'Últimos ' + r.periodo.dias + ' dias, de ' + diaCurto(r.periodo.de) + ' a ' + diaCurto(r.periodo.ate)
          + (atualizado ? ' · dados das ' + atualizado : '')
        : 'Quanto sobra líquido por anúncio, depois de comissão, frete, imposto, custo, Ads e Afiliados.')),
    h('div', { className: 'mlp-acoes' },
      Button({ variant: 'outline', iconLeft: 'refresh', children: estado.carregando ? 'Atualizando…' : 'Atualizar',
        disabled: estado.carregando, on: { click: () => { buscar(); } } })));

  if (!r && estado.calculandoEmSegundoPlano) {
    return h('div', { className: 'mlp' }, topo, Card({ children: [
      h('div', { className: 'mlp-carregando' },
        h('span', { className: 'mlp-girando', attrs: { 'aria-hidden': 'true' } }),
        h('div', {},
          h('div', { className: 'mlp-tarefa' }, 'Calculando os 90 dias completos em segundo plano…'),
          h('p', { className: 'mlp-texto' }, 'Isso roda sozinho a cada 15 minutos e cobre todos os pedidos e anúncios dos últimos 90 dias — qualquer período (7 a 90 dias) sai desse mesmo cálculo. Volte em alguns minutos e clique em Atualizar.'))),
      Button({ variant: 'outline', iconLeft: 'refresh', children: 'Atualizar', on: { click: () => { buscar(); } } }),
    ] }));
  }
  if (estado.erro && !r) return h('div', { className: 'mlp' }, topo, Alert({ tone: 'danger', title: 'Não foi possível carregar o painel', children: estado.erro }));
  if (!r) {
    return h('div', { className: 'mlp' }, topo, Card({ children: [
      h('div', { className: 'mlp-carregando' },
        h('span', { className: 'mlp-girando', attrs: { 'aria-hidden': 'true' } }),
        h('div', {},
          h('div', { className: 'mlp-tarefa' }, estado.carregando ? 'Buscando os seus dados no Mercado Livre…' : 'Pronto para buscar os seus dados.'),
          h('p', { className: 'mlp-texto' }, 'A primeira busca leva até um minuto. Depois disso, fica guardado por '
            + CACHE_MINUTOS + ' minutos e abre na hora.'))),
      estado.carregando ? null : Button({ variant: 'outline', iconLeft: 'refresh', children: 'Buscar agora', on: { click: () => { buscar(); } } }),
    ] }));
  }

  return h('div', { className: 'mlp' },
    topo,
    estado.erro ? Alert({ tone: 'warning', title: 'Mostrando os últimos dados carregados', children: estado.erro }) : null,
    (!estado.erro && estado.calculandoEmSegundoPlano)
      ? Alert({ tone: 'info', title: 'Atualizando em segundo plano',
        children: 'Mostrando o último cálculo completo dos últimos 90 dias (de onde vem o recorte de ' + estado.dias + ' dias). Um novo está sendo calculado agora; clique em Atualizar daqui a pouco pra ver o mais recente.' })
      : null,
    r.vendas.parcial
      ? Alert({ tone: 'info', title: 'Muitos pedidos no período',
        children: 'A conta usou os pedidos mais recentes; os mais antigos podem ter ficado de fora. Escolha um período menor para ver tudo.' })
      : null,
    estado.erroCustos === 'sem_tabela'
      ? Alert({ tone: 'warning', title: 'Os custos ainda não podem ser guardados',
        children: 'Esta parte está sendo preparada. As vendas já funcionam; o lucro aparece quando os custos puderem ser salvos.' })
      : null,
    blocoVisaoLiquidaMl(r),
    blocoAnunciosMl(),
    blocoAfiliadosMl(),
    blocoMargemMl(r),
    modalDetalheMl());
}

function desenhar() {
  const raiz = document.getElementById('ml-painel-raiz');
  if (!raiz) return;
  try {
    raiz.replaceChildren(tela());
  } catch (e) {
    // Tela em branco é o pior desfecho possível: sem isso, um erro em um bloco
    // apagava o painel inteiro e nem o botão de atualizar sobrava.
    console.error('[Impoclick] falha ao desenhar o painel do Mercado Livre:', e);
    raiz.replaceChildren(Alert({
      tone: 'danger', title: 'O painel não conseguiu montar a tela',
      children: 'Recarregue a página (F5). Se continuar, me avise: ' + (e instanceof Error ? e.message : String(e)),
    }));
  }
}

export async function abrir() {
  const cache = lerCache(estado.dias);
  if (cache && !estado.resumo) {
    estado.resumo = cache.resumo;
    estado.em = cache.em;
  }
  desenhar();
  carregarCustos();
  buscarPainelAdsSeNecessario();
  buscarAfiliadosSeNecessario();
  if (!cache) await buscar();
}

// O período escolhido da última vez volta na próxima visita.
try {
  const guardado = Number(localStorage.getItem(PERIODO_GUARDADO));
  if (PERIODOS.includes(guardado)) estado.dias = guardado;
} catch { /* sem armazenamento */ }

document.addEventListener('impoclick:tela', (e) => {
  const d = /** @type {CustomEvent<{ id: string }>} */ (e).detail;
  if (d && d.id === 'view-ml-painel') abrir();
});

// Rede de segurança: o clique no item do menu também abre o painel. Se o
// evento de troca de tela não chegar (ordem de carga, versão antiga do app.js
// em cache), a tela ainda monta em vez de ficar em branco.
document.addEventListener('click', (e) => {
  const alvo = e.target;
  if (alvo instanceof Element && alvo.closest('[data-view="view-ml-painel"]')) setTimeout(abrir, 0);
});

// E o esqueleto (cabeçalho, aviso e botão) aparece assim que a página carrega,
// sem depender de evento nenhum.
desenhar();
