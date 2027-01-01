// @ts-check
/**
 * Painel da Shopee: visão líquida (vendas, pedidos, margem já descontando
 * tarifa/imposto/custo/ads), gasto com anúncios por produto e cadastro de
 * custo — mesmo recorte enxuto do painel da Amazon, por pedido do usuário
 * (sem resumo de 30 dias, lista de produtos ou avaliações nesta tela).
 *
 * Conexão (OAuth) fica em Configurações → Integrações, não aqui — ver
 * api/_shopee-helper.js e a memória do projeto.
 */
import { Card, Button, Alert, EmptyState, DataTable, Input, Select, Badge, SegmentedControl, h } from './design-system/components/index.js';

// 5 opções (7/15/30/60/90) — Select, não SegmentedControl, que é só até 4
// opções (ver design-system/components/forms/SegmentedControl.js).
const PERIODOS_MARGEM_SHOPEE = [7, 15, 30, 60, 90];

/**
 * @typedef {{ id: string, nome: string | null, sku: string | null, unidades: number, pedidos: number,
 *   receita: number, precoMedioUn: number | null, taxaMediaUn: number | null, taxasTotal: number | null,
 *   taxaParcial: boolean, taxasPorTipo: { tipo: string, valorUn: number }[],
 *   adsGasto: number | null, adsGastoUn: number | null, adsRateado: boolean,
 *   adsCliques: number | null, adsImpressoes: number | null, adsGmv: number | null, moeda: string | null,
 *   link: string | null }} ItemMargemShopee
 */

// Exportado (junto com abrir/resumoLiquidoMargem) pro painel consolidado da
// página inicial (home-resumo.js) reusar a MESMA busca/conta.
export const estado = {
  /** @type {{ connected: boolean, motivo?: string, shopName?: string } | null} */
  status: null,
  margem: {
    carregando: false,
    carregouUmaVez: false,
    // Período escolhido no seletor da tela (7/15/30/60/90) — pedido do
    // usuário, no mesmo molde do painel do Mercado Livre e da Amazon.
    dias: 30,
    /** @type {string | null} */
    erro: null,
    /** @type {ItemMargemShopee[]} */
    itens: [],
    pedidosAnalisados: 0,
    pedidosComErro: 0,
    cortado: false,
    /** @type {Record<string, any>} Somas do resumo pré-calculado, por produto. */
    bruto: {},
    /** @type {Record<string, any>} Gasto de anúncios por produto. */
    adsPorItem: {},
    // Pré-cálculo de 90 dias em segundo plano ainda não rodou nenhuma vez
    // (ver handleMargemCron em api/ml-status.js) — fica true enquanto a tela
    // espera o cron terminar e ainda não tem nenhum resumo completo pra
    // mostrar.
    calculandoEmSegundoPlano: false,
    /** @type {{ disponivel: boolean, motivo: string | null, campanhas: number, campanhasComGasto: number, comItemId: number, gastoLoja: number | null } | null} */
    ads: null,
    /** @type {string | null} Produto aberto no modal de detalhamento. */
    detalheId: null,
  },
  /** @type {Record<string, number>} Custo cadastrado por produto — mesma tabela ml_item_costs do ML/Amazon, chave prefixada "shp:". */
  custos: {},
  custosCarregados: false,
  impostoPct: 0,
  // Estado aberto/fechado do <details> "Cadastrar custo por produto" — igual
  // ao painel da Amazon, desenhar() reconstrói o DOM inteiro a cada chamada
  // (ex.: a cada custo salvo), o que resetaria um <details open> nativo.
  ui: { custoAberto: false, filtroMargem: '', faixaMargem: '' },
};

/** @param {string} path @param {number} [timeoutMs] */
async function shopeeApiFetch(path, timeoutMs) {
  const api = /** @type {any} */ (window).mlApiFetch;
  if (typeof api !== 'function') return null;
  return await api(path, timeoutMs);
}

// ── Formatação ────────────────────────────────────────────────────────

/** @param {number} v */
const num = (v) => (Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** @param {number | null | undefined} v @param {string | null | undefined} moeda */
const dinheiro = (v, moeda) => (v == null ? '—' : (moeda === 'BRL' || !moeda ? 'R$ ' : moeda + ' ') + num(v));

// ── Dados ────────────────────────────────────────────────────────────

async function buscarStatus() {
  const r = await shopeeApiFetch('/api/ml-status?provider=shopee', 10000);
  const status = r || { connected: false, motivo: 'falha_rede' };
  estado.status = status;
  desenhar();
  if (status.connected) {
    // buscarMargem() dispara sozinho (sem esperar clique em "Calcular
    // margem") pra visão líquida já aparecer ao abrir a aba — mesmo
    // comportamento do painel da Amazon. buscarCustos roda dentro dela.
    await buscarMargem();
  }
}

// Prefixo pra reaproveitar a tabela ml_item_costs do Mercado Livre sem um
// item_id da Shopee colidir com um MLB ou com um SKU da Amazon ("amz:") —
// ver AGENTS.md: "Custo do produto e imposto são compartilhados entre telas".
const CHAVE_CUSTO = (/** @type {string} */ itemId) => 'shp:' + itemId;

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

/** @param {string} itemId @param {string} texto */
async function salvarCusto(itemId, texto) {
  const chave = CHAVE_CUSTO(itemId);
  const valor = String(texto).trim() === '' ? null : lerNumero(texto);
  if (valor == null && String(texto).trim() !== '') return;
  if (valor == null) delete estado.custos[chave]; else estado.custos[chave] = valor;
  desenhar();
  const db = /** @type {any} */ (window).db;
  if (db && typeof db.saveItemCost === 'function') await db.saveItemCost(chave, valor);
}

/** @param {number} pct */
async function salvarImposto(pct) {
  const db = /** @type {any} */ (window).db;
  if (db && typeof db.saveAdsTax === 'function') await db.saveAdsTax(pct);
}

// Junta uma fatia nas somas já acumuladas. Tudo aqui é soma, nunca média:
// as médias saem em derivarItensMargem(), no fim.
/** @param {any[]} itens */
function mesclarBrutoMargem(itens) {
  for (const it of itens) {
    const atual = estado.margem.bruto[it.id] || {
      id: it.id, nome: null, sku: null, link: null, unidades: 0, unidadesComTaxa: 0,
      receita: 0, taxas: 0, porTipo: {}, pedidos: 0, moeda: null,
    };
    atual.nome = atual.nome || it.nome;
    atual.sku = atual.sku || it.sku;
    atual.link = atual.link || it.link;
    atual.unidades += it.unidades || 0;
    atual.unidadesComTaxa += it.unidadesComTaxa || 0;
    atual.receita += it.receita || 0;
    atual.taxas += it.taxas || 0;
    atual.pedidos += it.pedidos || 0;
    atual.moeda = atual.moeda || it.moeda;
    for (const [tipo, valor] of Object.entries(it.porTipo || {})) {
      atual.porTipo[tipo] = (atual.porTipo[tipo] || 0) + Number(valor);
    }
    estado.margem.bruto[it.id] = atual;
  }
}

// Transforma as somas acumuladas no formato que a tela consome.
/** @returns {ItemMargemShopee[]} */
function derivarItensMargem() {
  return Object.values(estado.margem.bruto).map((it) => {
    const a = estado.margem.adsPorItem[it.id] || null;
    const temTaxa = it.unidadesComTaxa > 0;
    return {
      id: it.id,
      nome: it.nome,
      sku: it.sku,
      link: it.link,
      unidades: it.unidades,
      pedidos: it.pedidos,
      receita: Math.round(it.receita * 100) / 100,
      precoMedioUn: it.unidades > 0 ? it.receita / it.unidades : null,
      // Média sobre as unidades cuja tarifa foi de fato lida.
      taxaMediaUn: temTaxa ? it.taxas / it.unidadesComTaxa : null,
      taxasTotal: temTaxa ? Math.round(it.taxas * 100) / 100 : null,
      taxasPorTipo: temTaxa
        ? Object.entries(it.porTipo)
          .map(([tipo, valor]) => ({ tipo, valorUn: Number(valor) / it.unidadesComTaxa }))
          .sort((x, y) => y.valorUn - x.valorUn)
        : [],
      taxaParcial: temTaxa && it.unidadesComTaxa < it.unidades,
      adsGasto: a ? Math.round(a.gasto * 100) / 100 : (estado.margem.ads && estado.margem.ads.disponivel ? 0 : null),
      // Pedido do usuário: o líquido tem que vir sempre com Ads descontado,
      // nunca escondido — mesmo com o período ainda carregando. Com a
      // varredura pela metade, dividir o gasto do período pelas unidades já
      // lidas pode inflar levemente o custo por unidade; por isso o item
      // some marcado como amostra incompleta (ver resumoLiquidoMargem), não
      // porque o Ads ficou de fora.
      adsGastoUn: a && it.unidades > 0 ? a.gasto / it.unidades : null,
      adsRateado: a ? !!a.rateado : false,
      adsCliques: a ? Math.round(a.cliques) : null,
      adsImpressoes: a ? Math.round(a.impressoes) : null,
      adsGmv: a ? Math.round(a.gmv * 100) / 100 : null,
      moeda: it.moeda,
    };
  }).sort((a, b) => b.receita - a.receita || (b.adsGasto || 0) - (a.adsGasto || 0));
}

// Busca por nome ou SKU na tabela "Margem por produto" — mesmo pedido já
// atendido no painel da Amazon, pra achar um produto numa lista longa sem
// precisar rolar tudo ou decorar o SKU exato.
/** @returns {ItemMargemShopee[]} */
function itensMargemFiltrados() {
  const termo = estado.ui.filtroMargem.trim().toLowerCase();
  const faixa = LIMIAR_FAIXA_MARGEM[estado.ui.faixaMargem];
  return estado.margem.itens.filter((it) => {
    if (termo && !((it.nome || '').toLowerCase().includes(termo)
      || (it.sku || '').toLowerCase().includes(termo)
      || it.id.toLowerCase().includes(termo))) return false;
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
function trocarPeriodoShopee(dias) {
  if (dias === estado.margem.dias) return;
  estado.margem.dias = dias;
  return buscarMargem();
}

// Exportado só pro seletor de período da Visão Geral (home-resumo.js).
export { trocarPeriodoShopee as trocarPeriodo };

// Lê o resumo pré-calculado em segundo plano por um cron (a cada 15 min, ver
// handleMargemCron/cicloMargemCronShopee em api/ml-status.js) em vez de
// recalcular ao vivo toda vez que a aba abre — a Shopee cobra uma chamada de
// escrow POR PEDIDO, o que já tinha levado a conta a precisar de várias
// rodadas automáticas e, às vezes, a travar no meio. Qualquer período (7 a
// 90 dias) é um recorte instantâneo do mesmo cache de 90 dias.
async function buscarMargem() {
  if (!estado.custosCarregados) await buscarCustos();
  estado.margem.carregando = true;
  estado.margem.erro = null;
  desenhar();

  const cache = await shopeeApiFetch(`/api/ml-status?provider=shopee&action=margem-cache&dias=${estado.margem.dias}`, 15000);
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
  estado.margem.bruto = {};
  mesclarBrutoMargem(cache.resumo.itens || []);
  estado.margem.ads = cache.resumo.ads || null;
  estado.margem.adsPorItem = cache.resumo.adsPorItem || {};
  estado.margem.pedidosAnalisados = cache.resumo.pedidosAnalisados || 0;
  estado.margem.pedidosComErro = cache.resumo.pedidosComErro || 0;
  estado.margem.cortado = !!cache.resumo.cortado;
  estado.margem.itens = derivarItensMargem();
  desenhar();
}

// ── Tela ─────────────────────────────────────────────────────────────

// ── Margem por produto ───────────────────────────────────────────────
// O que sobra de cada unidade vendida: preço médio real menos a tarifa da
// Shopee, o gasto com anúncio daquele produto, o imposto sobre a venda e o
// custo do produto. Mesma conta das outras telas (ver AGENTS.md), com o
// gasto de ads diluído pelas unidades vendidas no período — é assim que uma
// despesa de campanha vira custo por unidade.
/** @param {ItemMargemShopee} it */
function contaMargemItem(it) {
  const custoUn = estado.custos[CHAVE_CUSTO(it.id)];
  const preco = it.precoMedioUn;
  if (it.taxaMediaUn == null || custoUn == null || preco == null || preco <= 0) return null;
  const imposto = preco * (estado.impostoPct / 100);
  // Separa o antes e o depois de Ads: o modal mostra os dois, e a visão
  // geral usa sempre o depois (lucroUn) — pedido do usuário, que não quer
  // o Ads escondido só porque o período ainda está carregando.
  const lucroPreAdsUn = preco - it.taxaMediaUn - imposto - custoUn;
  // adsGastoUn já vem do servidor dividido pelas unidades do MESMO período
  // de 30 dias, então não precisa normalizar como na Amazon.
  const adsUn = it.adsGastoUn || 0;
  const lucroUn = lucroPreAdsUn - adsUn;
  return {
    lucroUn, lucroPct: lucroUn / preco, imposto, custoUn,
    lucroPreAdsUn, lucroPreAdsPct: lucroPreAdsUn / preco,
    adsUn, gastoAdsPeriodo: it.adsGasto || 0,
  };
}

// Agrega a margem de todos os produtos com custo cadastrado: é o que
// alimenta o card de visão geral no topo.
export function resumoLiquidoMargem() {
  const vendasTotais = estado.margem.itens.reduce((s, it) => s + it.unidades, 0);
  const linhas = [];
  for (const it of estado.margem.itens) {
    const c = contaMargemItem(it);
    if (!c) continue;
    // Tarifa parcial ou período cortado: o custo por unidade do Ads pode
    // estar levemente inflado (gasto do período inteiro / unidades ainda
    // parciais) — por isso o asterisco de amostra incompleta. Mas o número
    // mostrado é sempre o líquido JÁ com Ads descontado: o usuário não quer
    // o Ads escondido só porque o período ainda está carregando.
    const amostraIncompleta = (estado.margem.cortado || it.taxaParcial) && c.gastoAdsPeriodo > 0;
    const lucroUn = c.lucroUn;
    const lucroPct = c.lucroPct;
    linhas.push({ id: it.id, nome: it.nome || it.id, link: it.link, unidades: it.unidades, moeda: it.moeda, lucroTotal: lucroUn * it.unidades, lucroUn, lucroPct, amostraIncompleta });
  }
  const liquidoTotal = linhas.reduce((s, l) => s + l.lucroTotal, 0);
  const noPrejuizo = linhas.filter((l) => l.lucroTotal < 0).length;
  const gastoAdsTotal = estado.margem.itens.reduce((s, it) => s + (it.adsGasto || 0), 0);
  // Conta só quem FICARIA na lista se tivesse custo: produto sem tarifa
  // calculada (não vendeu no período, ou o extrato não foi lido) está de
  // fora por outro motivo, e chamá-lo de "sem custo" manda o vendedor
  // preencher um campo que não resolveria nada.
  const semCustoCount = estado.margem.itens.filter((it) =>
    it.taxaMediaUn != null && (it.precoMedioUn || 0) > 0 && estado.custos[CHAVE_CUSTO(it.id)] == null).length;
  // Média simples das margens (%) de cada produto — não ponderada por venda —
  // pra dar uma noção rápida de "quantos % eu tô recebendo em média".
  const pctMedia = linhas.length ? linhas.reduce((s, l) => s + l.lucroPct, 0) / linhas.length : null;
  return {
    vendasTotais, linhas, liquidoTotal, noPrejuizo, gastoAdsTotal, semCustoCount, pctMedia,
    moeda: (linhas[0] && linhas[0].moeda) || null,
  };
}

/** @param {string} rotulo @param {string} valor @param {string} [cor] @param {string} [nota] */
function cartaoNumero(rotulo, valor, cor, nota) {
  return Card({ compact: true, children: [
    h('div', { className: 'shp-num-rotulo' }, rotulo),
    h('div', { className: 'shp-num-valor', style: cor ? { color: cor } : undefined }, valor),
    nota && h('p', { className: 'shp-num-nota' }, nota),
  ] });
}

// Nome de cada tarifa do extrato da Shopee (order_income) em português. O
// que não estiver aqui aparece com o nome cru do campo em vez de sumir: uma
// tarifa nova da Shopee tem que ficar visível na conta, não silenciosa.
/** @type {Record<string, string>} */
const SHOPEE_TAXA_ROTULO = {
  commission_fee: 'Comissão da Shopee',
  service_fee: 'Taxa de serviço',
  seller_transaction_fee: 'Taxa de transação',
  credit_card_transaction_fee: 'Taxa de cartão',
  seller_order_processing_fee: 'Taxa de processamento do pedido',
  order_ams_commission_fee: 'Comissão de afiliado (AMS)',
  ams_commission_fee: 'Comissão de afiliado (por item)',
  pay_per_sale: 'Taxa por venda (pay per sale)',
  ads_escrow_top_up_fee_or_technical_support_fee: 'Taxa técnica / recarga de anúncios',
  campaign_fee: 'Taxa de campanha',
  fbs_fee: 'Taxa do FBS',
  sspl_fee: 'Taxa do programa SSPL',
};

/** Margem sobre o preço de venda, sem o "+" que o pct() do resumo usa:
 * aqui é um percentual de margem, não uma variação contra o período anterior.
 * @param {number | null | undefined} v */
const margemPct = (v) => (v == null ? '—' : `${(v * 100).toFixed(1).replace('.', ',')}%`);

/** @param {string} label @param {string} valor @param {{ forte?: boolean, total?: boolean, cor?: string, sufixo?: string }} [opts] */
function linhaDetalhe(label, valor, opts = {}) {
  return h('div', { className: 'shp-linha-modal' + (opts.total ? ' is-total' : '') },
    h('span', { className: opts.forte ? 'shp-linha-forte' : undefined }, label),
    h('span', { className: 'shp-linha-valor' + (opts.forte ? ' is-forte' : ''), style: opts.cor ? { color: opts.cor } : undefined },
      valor,
      opts.sufixo && h('span', { className: 'shp-linha-margem' }, opts.sufixo)));
}

// Pílula "carregando" em cima dos cardzinhos, igual aos painéis do ML e da
// Amazon — avisa sem precisar olhar o estado do botão "Continuar" lá embaixo.
function avisoCarregandoShopee() {
  return estado.margem.carregando ? Badge({ tone: 'accent', icon: 'refresh', children: 'Ainda estamos carregando…' }) : null;
}

function seletorPeriodoShopee() {
  return Select({
    options: PERIODOS_MARGEM_SHOPEE.map((d) => ({ value: String(d), label: d + ' dias' })),
    value: String(estado.margem.dias),
    on: { change: (e) => trocarPeriodoShopee(Number(/** @type {HTMLSelectElement} */ (e.target).value)) },
  });
}

function acaoVisaoGeralShopee() {
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: '0.5rem' } },
    avisoCarregandoShopee(), seletorPeriodoShopee());
}

// Card de topo: 4 números + lista ordenada (pior primeiro) com barra
// divergente por produto — responde "estou perdendo dinheiro?" sem obrigar a
// ler a tabela linha por linha. Mesmo desenho do painel da Amazon.
function blocoVisaoLiquida() {
  const m = estado.margem;
  if (m.erro) {
    return Card({ eyebrow: 'Shopee · visão geral', action: acaoVisaoGeralShopee(), children: h('div', {},
      Alert({ tone: 'danger', title: 'Erro ao calcular', children: m.erro }),
      Button({ variant: 'outline', size: 'sm', children: 'Tentar de novo', on: { click: () => buscarMargem() } })) });
  }
  // Cache do cron ainda sem um resumo completo pra esse período — sem isto,
  // caía no "Nenhuma venda" abaixo (m.itens vazio de antes), que parecia
  // dizer que não teve venda nenhuma em vez de "ainda calculando".
  if (m.calculandoEmSegundoPlano) {
    return Card({ eyebrow: 'Shopee · visão geral', action: acaoVisaoGeralShopee(), children: h('div', {},
      h('p', { className: 'shp-sub' }, 'Calculando os 90 dias completos em segundo plano… Isso roda sozinho a cada 15 minutos. Volte em alguns minutos e clique em Atualizar.'),
      Button({ variant: 'outline', size: 'sm', children: 'Atualizar', on: { click: () => buscarMargem() } })) });
  }
  if (!m.carregouUmaVez || (m.carregando && !m.itens.length)) {
    return Card({ eyebrow: 'Shopee · visão geral', action: acaoVisaoGeralShopee(), children: h('p', { className: 'shp-sub' }, `Somando tarifas e gasto com anúncios dos últimos ${m.dias} dias…`) });
  }
  if (!m.itens.length) {
    return Card({
      eyebrow: 'Shopee · visão geral',
      title: 'Quanto está sobrando líquido',
      action: acaoVisaoGeralShopee(),
      children: EmptyState({ icon: 'calculate', title: `Nenhuma venda nos últimos ${m.dias} dias`, children: 'Sem vendas recentes não há preço nem tarifa real pra calcular.' }),
    });
  }

  const r = resumoLiquidoMargem();
  if (!r.linhas.length) {
    return Card({
      eyebrow: 'Shopee · visão geral',
      title: 'Quanto está sobrando líquido',
      action: acaoVisaoGeralShopee(),
      children: EmptyState({
        icon: 'calculate',
        title: 'Cadastre o custo dos produtos',
        children: 'Abra "Cadastrar custo por produto" abaixo e preencha o custo de cada um pra ver aqui o líquido real, já descontando tarifa, imposto e anúncios.',
      }),
    });
  }

  const maxAbs = Math.max(...r.linhas.map((l) => Math.abs(l.lucroTotal)), 1);
  // Ordena pela PORCENTAGEM de margem (não pelo total nem pelo R$ por
  // unidade) — pedido do usuário: quem está com a menor margem % fica
  // primeiro, e a lista segue crescente até a maior margem % lá embaixo.
  const ordenado = [...r.linhas].sort((a, b) => a.lucroPct - b.lucroPct);
  const temAmostraIncompleta = ordenado.some((l) => l.amostraIncompleta);

  const lista = h('div', { className: 'shp-liquido-lista' }, ordenado.map((l) => {
    const positivo = l.lucroTotal >= 0;
    const largura = Math.max(2, Math.round((Math.abs(l.lucroTotal) / maxAbs) * 50));
    const nomeTag = l.link
      // Clicar no nome abre o anúncio de verdade na Shopee; o valor abre o
      // detalhamento. Dois elementos clicáveis, não um só — <a> dentro de
      // <button> seria HTML inválido.
      ? h('a', { className: 'shp-liquido-nome', attrs: { href: l.link, target: '_blank', rel: 'noopener noreferrer', title: 'Abrir anúncio na Shopee' } },
        l.nome, h('span', { className: 'shp-liquido-vendas' }, l.unidades + ' venda(s)'))
      : h('span', { className: 'shp-liquido-nome' }, l.nome, h('span', { className: 'shp-liquido-vendas' }, l.unidades + ' venda(s)'));
    return h('div', { className: 'shp-liquido-item' },
      nomeTag,
      h('button', {
        className: 'shp-liquido-valor is-' + (positivo ? 'positivo' : 'negativo'),
        attrs: { type: 'button', 'aria-label': `Ver detalhamento do líquido de ${l.nome}` },
        on: { click: () => { estado.margem.detalheId = l.id; desenhar(); } },
      },
        (positivo ? '+ ' : '− ') + dinheiro(Math.abs(l.lucroTotal), l.moeda) + (l.amostraIncompleta ? ' *' : ''),
        // Margem % por unidade ao lado do total: o total diz o tamanho do
        // ganho (ou do rombo), a margem diz se o produto se paga. Um item
        // pode somar muito por vender muito e ainda assim dar prejuízo
        // unitário — são perguntas diferentes.
        h('span', { className: 'shp-liquido-margem' }, margemPct(l.lucroPct) + ' por unidade')),
      h('div', { className: 'shp-liquido-trilha' },
        h('div', { className: 'shp-liquido-meio' }),
        h('div', { className: 'shp-liquido-barra is-' + (positivo ? 'positivo' : 'negativo'), style: { width: largura + '%' } })));
  }));

  return Card({
    eyebrow: 'Shopee · visão geral',
    title: `Quanto está sobrando líquido (${m.dias} dias)`,
    action: acaoVisaoGeralShopee(),
    children: [
      h('div', { className: 'shp-numeros' },
        cartaoNumero('Vendas', String(r.vendasTotais)),
        cartaoNumero('Pedidos', String(m.pedidosAnalisados)),
        cartaoNumero('Líquido total', (r.liquidoTotal >= 0 ? '+ ' : '− ') + dinheiro(Math.abs(r.liquidoTotal), r.moeda), r.liquidoTotal >= 0 ? 'var(--success)' : 'var(--danger)'),
        cartaoNumero('Porcentagem média', r.pctMedia != null ? `${(r.pctMedia * 100).toFixed(1).replace('.', ',')}%` : '—', r.pctMedia != null && r.pctMedia < 0 ? 'var(--danger)' : undefined),
        cartaoNumero('No prejuízo', `${r.noPrejuizo} de ${r.linhas.length}`, r.noPrejuizo > 0 ? 'var(--danger)' : 'var(--success)')),
      lista,
      h('p', { className: 'shp-nota' }, 'Clique em um produto pra ver o detalhamento completo (preço, tarifa, imposto, custo e anúncios).'),
      r.semCustoCount > 0 && h('p', { className: 'shp-nota' },
        `${r.semCustoCount} produto(s) sem custo cadastrado ficaram de fora dessa conta — preencha em "Cadastrar custo por produto" abaixo.`),
      temAmostraIncompleta && h('p', { className: 'shp-nota is-alerta' },
        m.carregando
          ? `* o gasto com anúncios entra quando a varredura dos ${m.dias} dias terminar — ratear agora, sobre unidades parciais, inflaria o custo.`
          : '* faltou carregar parte dos pedidos do período, então o gasto com anúncios ainda não entrou. Clique em "Continuar" abaixo para fechar a conta.'),
    ],
  });
}

function modalDetalheMargem() {
  const id = estado.margem.detalheId;
  if (!id) return null;
  const it = estado.margem.itens.find((x) => x.id === id);
  if (!it) return null;

  const fechar = () => { estado.margem.detalheId = null; desenhar(); };
  const linhasTaxa = (it.taxasPorTipo || []).map((t) =>
    linhaDetalhe(SHOPEE_TAXA_ROTULO[t.tipo] || t.tipo, dinheiro(t.valorUn, it.moeda)));
  const custoUn = estado.custos[CHAVE_CUSTO(it.id)];
  const c = contaMargemItem(it);
  const imposto = c ? c.imposto : (it.precoMedioUn != null ? it.precoMedioUn * (estado.impostoPct / 100) : null);

  const temAds = !!c && c.gastoAdsPeriodo > 0;
  const amostraIncompleta = (estado.margem.cortado || it.taxaParcial) && temAds;
  const lucroFinal = c ? (amostraIncompleta ? c.lucroPreAdsUn : c.lucroUn) : null;
  const lucroPositivo = lucroFinal != null && lucroFinal >= 0;

  const cartao = h('div', { className: 'modal-card', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'shp-detalhe-titulo' } },
    h('div', { className: 'modal-header' },
      h('h3', { attrs: { id: 'shp-detalhe-titulo' } }, 'Líquido detalhado · ' + (it.nome || it.id)),
      h('button', { className: 'modal-close-btn', attrs: { type: 'button', 'aria-label': 'Fechar' }, on: { click: fechar } }, '×')),
    h('p', { className: 'shp-modal-intro' },
      `Preço e tarifas são médias reais por unidade vendida nos últimos ${estado.margem.dias} dias, somadas do extrato de cada pedido (escrow).`),
    linhasTaxa.length > 0 && h('div', { className: 'shp-modal-bloco' },
      ...linhasTaxa,
      linhaDetalhe('Total de tarifas Shopee', dinheiro(it.taxaMediaUn, it.moeda), { forte: true, total: true })),
    h('div', {},
      it.precoMedioUn != null && linhaDetalhe('Preço médio de venda', dinheiro(it.precoMedioUn, it.moeda)),
      linhaDetalhe('(−) Tarifa Shopee', dinheiro(it.taxaMediaUn, it.moeda)),
      imposto != null && linhaDetalhe('(−) Imposto sobre a venda (' + num(estado.impostoPct) + '%)', dinheiro(imposto, it.moeda)),
      linhaDetalhe('(−) Custo do produto', custoUn != null ? dinheiro(custoUn, it.moeda) : '—'),
      c && linhaDetalhe(temAds ? '= Líquido antes de anúncios' : 'Líquido', dinheiro(c.lucroPreAdsUn, it.moeda),
        { forte: !temAds, total: !temAds, sufixo: margemPct(c.lucroPreAdsPct), cor: !temAds ? (lucroPositivo ? 'var(--success)' : 'var(--danger)') : undefined }),
      temAds && linhaDetalhe('(−) Gasto com anúncios (rateado por unidade)', dinheiro(c.adsUn, it.moeda)),
      temAds && linhaDetalhe(amostraIncompleta ? 'Líquido final (com anúncios) — provisório' : 'Líquido final (com anúncios)', dinheiro(c.lucroUn, it.moeda),
        { forte: true, total: true, sufixo: margemPct(c.lucroPct), cor: lucroPositivo ? 'var(--success)' : 'var(--danger)' })),
    it.taxaParcial && h('p', { className: 'shp-nota is-alerta' },
      'A tarifa deste produto é a média de parte das vendas: alguns pedidos do período não tiveram o extrato lido a tempo. Recalcule para completar.'),
    temAds && h('p', { className: 'shp-nota' },
      `Nos últimos ${estado.margem.dias} dias esse produto consumiu ${dinheiro(c.gastoAdsPeriodo, it.moeda)} em anúncios`
      + (it.adsGmv ? `, com ${dinheiro(it.adsGmv, it.moeda)} em vendas atribuídas` : '')
      + (it.adsCliques ? ` e ${it.adsCliques.toLocaleString('pt-BR')} clique(s)` : '') + '.'),
    it.adsRateado && h('p', { className: 'shp-nota' },
      'O gasto veio de uma campanha automática com vários produtos. A Shopee não informa quanto saiu de cada um, então o valor foi dividido em partes iguais.'),
    h('p', { className: 'shp-nota' },
      'Imposto e custo usam os valores de "Cadastrar custo por produto" — mude lá para atualizar aqui também.'));

  const fundo = h('div', { className: 'modal-overlay', attrs: { id: 'shp-detalhe-margem' } }, cartao);
  fundo.addEventListener('click', (e) => { if (e.target === fundo) fechar(); });
  return fundo;
}

/** @param {ItemMargemShopee} it */
function celulaProduto(it) {
  return h('div', {},
    h('strong', {}, it.nome || it.id),
    h('div', { className: 'shp-sub' }, it.sku ? `SKU ${it.sku}` : `ID ${it.id}`));
}

/** @param {ItemMargemShopee} it */
function celulaTaxa(it) {
  if (it.taxaMediaUn == null) return h('span', { className: 'shp-sub' }, '—');
  // Clicável igual ao painel da Amazon: a tarifa é a linha que mais gera
  // dúvida, e o detalhamento por tipo responde no mesmo clique.
  return h('div', {},
    h('button', {
      className: 'shp-link-btn',
      attrs: { type: 'button', 'aria-label': 'Ver detalhamento das tarifas de ' + (it.nome || it.id) },
      on: { click: () => { estado.margem.detalheId = it.id; desenhar(); } },
    }, dinheiro(it.taxaMediaUn, it.moeda)),
    it.taxaParcial && h('div', { className: 'shp-sub' }, 'média de parte das vendas'));
}

/** @param {ItemMargemShopee} it */
function celulaAds(it) {
  if (it.adsGasto == null) return h('span', { className: 'shp-sub' }, 'Sem acesso');
  if (it.adsGasto === 0) return h('span', { className: 'shp-sub' }, 'Sem anúncio');
  return h('div', {},
    h('strong', {}, dinheiro(it.adsGasto, it.moeda)),
    it.adsGastoUn != null && h('div', { className: 'shp-sub' }, `${dinheiro(it.adsGastoUn, it.moeda)} / unidade`),
    it.adsRateado && h('div', { className: 'shp-sub' }, 'rateado entre produtos da campanha'));
}

/** @param {ItemMargemShopee} it */
function celulaCustoMargem(it) {
  const custoUn = estado.custos[CHAVE_CUSTO(it.id)];
  const campoCusto = Input({
    type: 'text',
    placeholder: 'Digite o custo',
    value: custoUn != null ? num(custoUn) : '',
    attrs: { inputmode: 'decimal', 'aria-label': 'Custo do produto, em reais, de ' + (it.nome || it.id) },
    on: {
      change: (e) => salvarCusto(it.id, /** @type {HTMLInputElement} */ (e.target).value),
      keydown: (e) => { if (/** @type {KeyboardEvent} */ (e).key === 'Enter') /** @type {HTMLInputElement} */ (e.target).blur(); },
    },
  });

  if (it.unidades === 0) {
    return h('div', {}, campoCusto, h('span', { className: 'shp-sub' }, 'Não vendeu no período — o gasto com anúncio é prejuízo direto'));
  }
  if (it.taxaMediaUn == null) {
    return h('div', {}, campoCusto, h('span', { className: 'shp-sub' }, 'Sem tarifa calculada'));
  }
  const c = contaMargemItem(it);
  if (!c) return h('div', {}, campoCusto, h('span', { className: 'shp-sub' }, 'Digite o custo para ver a margem'));
  const lucro = c.lucroUn >= 0;
  return h('div', {}, campoCusto,
    h('strong', { className: lucro ? 'shp-lucro' : 'shp-prejuizo' },
      `${lucro ? 'Lucro' : 'Prejuízo'}: ${dinheiro(Math.abs(c.lucroUn), it.moeda)} (${(c.lucroPct * 100).toFixed(1).replace('.', ',')}%)`));
}

function blocoMargem() {
  const m = estado.margem;
  const campoImposto = Input({
    type: 'text',
    value: num(estado.impostoPct),
    attrs: { inputmode: 'decimal', 'aria-label': 'Alíquota de imposto sobre a venda, em porcentagem' },
    on: {
      change: (e) => {
        const v = lerNumero(/** @type {HTMLInputElement} */ (e.target).value);
        if (v == null || v >= 100) return;
        estado.impostoPct = v;
        desenhar();
        salvarImposto(v);
      },
    },
  });

  const cabecalho = h('div', { className: 'shp-margem-topo' },
    h('label', { className: 'shp-sub' }, 'Imposto sobre a venda (%)'),
    campoImposto,
    h('span', { className: 'shp-nota' }, 'Mesmo valor usado no Catálogos e no Patrocinados do Mercado Livre.'));

  let corpo;
  if (m.calculandoEmSegundoPlano) {
    corpo = h('div', {},
      h('p', { className: 'shp-sub' }, 'Calculando os 90 dias completos em segundo plano… Isso roda sozinho a cada 15 minutos. Volte em alguns minutos e clique em Atualizar.'),
      Button({ variant: 'outline', size: 'sm', children: 'Atualizar', disabled: m.carregando, on: { click: () => buscarMargem() } }));
  } else if (m.carregando && !m.carregouUmaVez) {
    corpo = h('p', { className: 'shp-sub' }, 'Calculando…');
  } else if (m.erro) {
    corpo = h('div', {},
      Alert({ tone: 'danger', title: 'Erro ao calcular a margem', children: m.erro }),
      h('div', { className: 'shp-margem-acao' },
        Button({ variant: 'outline', size: 'sm', children: 'Tentar de novo', on: { click: () => buscarMargem() } })));
  } else if (!m.itens.length) {
    corpo = EmptyState({
      icon: 'inventory_2',
      title: 'Nenhum produto com venda ou anúncio no período',
      children: `Quando houver vendas ou campanhas ativas nos últimos ${m.dias} dias, cada produto aparece aqui com a margem calculada.`,
    });
  } else {
    corpo = h('div', {},
      m.ads && !m.ads.disponivel && Alert({
        tone: 'warning', title: 'Gasto com anúncios indisponível',
        children: 'A loja não liberou o módulo de Anúncios na Shopee Open Platform, então a margem abaixo ainda não desconta o custo de ADS. O resto do cálculo (tarifa, imposto e custo) está completo.',
      }),
      m.cortado && Alert({
        tone: 'warning', title: 'Amostra parcial',
        children: 'O cron em segundo plano ainda está completando os 90 dias — os números abaixo cobrem só o que já foi processado. Tente de novo em instantes.',
      }),
      h('div', { className: 'shp-filtro-margem' }, seletorFaixaMargem()),
      Input({
        type: 'search',
        placeholder: 'Buscar por nome ou SKU…',
        value: estado.ui.filtroMargem,
        attrs: { 'aria-label': 'Buscar produto por nome ou SKU' },
        // change (não input): desenhar() troca o DOM inteiro a cada chamada;
        // um redesenho por tecla tiraria o foco do campo a cada letra.
        on: {
          change: (e) => { estado.ui.filtroMargem = /** @type {HTMLInputElement} */ (e.target).value; desenhar(); },
          keydown: (e) => { if (/** @type {KeyboardEvent} */ (e).key === 'Enter') /** @type {HTMLInputElement} */ (e.target).blur(); },
        },
      }),
      itensMargemFiltrados().length
        ? DataTable({
            columns: [
              { key: 'produto', label: 'Produto', primary: true, render: celulaProduto },
              { key: 'unidades', label: 'Unidades', align: 'right', render: (/** @type {ItemMargemShopee} */ it) => it.unidades.toLocaleString('pt-BR') },
              { key: 'preco', label: 'Preço médio', align: 'right', render: (/** @type {ItemMargemShopee} */ it) => dinheiro(it.precoMedioUn, it.moeda) },
              { key: 'taxa', label: 'Tarifa Shopee (un.)', align: 'right', render: celulaTaxa },
              { key: 'ads', label: 'Gasto com ADS', align: 'right', render: celulaAds },
              { key: 'custo', label: 'Custo do produto / margem', render: celulaCustoMargem },
            ],
            rows: itensMargemFiltrados(),
          })
        : h('p', { className: 'shp-sub' },
            estado.ui.filtroMargem
              ? `Nenhum produto encontrado para "${estado.ui.filtroMargem}".`
              : 'Nenhum produto nessa faixa de margem.'),
      h('div', { className: 'shp-margem-acao' },
        h('span', { className: 'shp-sub' },
          `${m.pedidosAnalisados} pedido(s) analisado(s)`
          + (m.pedidosComErro ? `, ${m.pedidosComErro} com erro` : '')
          + (m.ads && m.ads.disponivel ? ` · ${m.ads.campanhasComGasto} campanha(s) com gasto` : '')
          + (m.cortado ? ' · período ainda incompleto' : ' · período completo')),
        h('span', { className: 'shp-margem-botoes' },
          Button({ variant: 'outline', size: 'sm', children: 'Recalcular', disabled: m.carregando, on: { click: () => buscarMargem() } }))));
  }

  // Recolhido por padrão, igual ao painel da Amazon: o card "Quanto está
  // sobrando líquido" lá em cima já responde a pergunta do dia a dia, e
  // cadastrar custo é ação pontual, não algo que precisa ficar sempre aberto.
  return Card({
    compact: true,
    eyebrow: 'Shopee · margem',
    children: h('details', {
      className: 'shp-detalhe',
      attrs: { open: estado.ui.custoAberto },
      on: { toggle: (e) => { estado.ui.custoAberto = /** @type {HTMLDetailsElement} */ (e.target).open; } },
    },
      h('summary', {}, 'Cadastrar custo por produto'),
      h('div', { className: 'shp-detalhe-corpo' }, cabecalho, corpo)),
  });
}

// Gasto com anúncios por produto — equivalente ao bloco "Gasto por produto
// anunciado" do painel da Amazon. Os dados vêm junto com a margem, numa
// chamada só, então não há busca separada aqui.
function blocoAnunciosShopee() {
  const m = estado.margem;
  if (!m.carregouUmaVez || m.carregando) return null;

  if (m.ads && !m.ads.disponivel) {
    return Card({
      eyebrow: 'Shopee · anúncios',
      children: EmptyState({
        icon: 'ads_click',
        title: 'Gasto com anúncios indisponível',
        children: 'A loja não tem o módulo de Anúncios liberado na Shopee Open Platform. A margem acima está calculada sem o custo de anúncios — tarifa, imposto e custo do produto seguem corretos.',
      }),
    });
  }

  const comAds = m.itens.filter((it) => (it.adsGasto || 0) > 0);
  if (!comAds.length) {
    const a = m.ads;
    // A loja gastou com anúncios, mas nenhuma campanha veio ligada a um
    // produto: isso é falha de leitura, não ausência de anúncio, e dizer
    // "nenhum produto com gasto" aqui seria mentira.
    if (a && (a.gastoLoja || 0) > 0) {
      return Card({
        eyebrow: 'Shopee · anúncios',
        children: Alert({
          tone: 'warning',
          title: `A loja gastou ${dinheiro(a.gastoLoja, 'BRL')} em anúncios, mas não consegui ligar esse gasto aos produtos`,
          children: 'A Shopee informou o total da loja, porém não devolveu nenhuma campanha por produto. Até isso ser resolvido, a margem abaixo não desconta o custo de anúncios.',
        }),
      });
    }
    return Card({
      eyebrow: 'Shopee · anúncios',
      children: EmptyState({
        icon: 'ads_click',
        title: `Nenhum gasto com anúncios nos últimos ${m.dias} dias`,
        children: a && a.campanhas > 0
          ? `${a.campanhas} campanha(s) encontrada(s), nenhuma com gasto no período.`
          : 'Nenhuma campanha ativa foi encontrada nesta loja. Quando houver gasto, cada produto aparece aqui.',
      }),
    });
  }

  const totalGasto = comAds.reduce((s, it) => s + (it.adsGasto || 0), 0);
  const totalGmv = comAds.reduce((s, it) => s + (it.adsGmv || 0), 0);

  return Card({
    eyebrow: 'Shopee · anúncios' + (m.ads ? ` · ${m.ads.campanhasComGasto} campanha(s) com gasto` : ''),
    title: `Gasto por produto anunciado (${m.dias} dias)`,
    children: h('div', {},
      h('div', { className: 'shp-numeros' },
        cartaoNumero('Gasto total', dinheiro(totalGasto, 'BRL')),
        cartaoNumero('Vendas atribuídas', dinheiro(totalGmv, 'BRL')),
        cartaoNumero('Retorno', totalGasto > 0 ? (totalGmv / totalGasto).toFixed(2).replace('.', ',') + 'x' : '—',
          totalGmv >= totalGasto ? 'var(--success)' : 'var(--danger)',
          'Vendas atribuídas ÷ gasto')),
      DataTable({
        columns: [
          { key: 'produto', label: 'Produto', primary: true, render: celulaProduto },
          { key: 'impressoes', label: 'Impressões', align: 'right', render: (/** @type {ItemMargemShopee} */ it) => (it.adsImpressoes || 0).toLocaleString('pt-BR') },
          { key: 'cliques', label: 'Cliques', align: 'right', render: (/** @type {ItemMargemShopee} */ it) => (it.adsCliques || 0).toLocaleString('pt-BR') },
          { key: 'gasto', label: 'Gasto', align: 'right', render: (/** @type {ItemMargemShopee} */ it) => dinheiro(it.adsGasto, it.moeda) },
          { key: 'gmv', label: 'Vendas atribuídas', align: 'right', render: (/** @type {ItemMargemShopee} */ it) => dinheiro(it.adsGmv, it.moeda) },
          { key: 'resultado', label: 'Vendas − gasto', align: 'right', render: celulaResultadoAds },
        ],
        rows: [...comAds].sort((a, b) => (b.adsGasto || 0) - (a.adsGasto || 0)),
      })),
  });
}

/** @param {ItemMargemShopee} it */
function celulaResultadoAds(it) {
  const resultado = (it.adsGmv || 0) - (it.adsGasto || 0);
  return h('strong', { className: resultado >= 0 ? 'shp-lucro' : 'shp-prejuizo' }, dinheiro(resultado, it.moeda));
}

function blocoStatus() {
  if (estado.status == null) {
    return Card({ children: h('p', { style: { color: 'var(--text-muted)' } }, 'Verificando conexão com a Shopee…') });
  }
  if (!estado.status.connected) {
    return Card({
      children: EmptyState({
        icon: 'storefront',
        title: 'Shopee não conectada',
        children: 'Conecte em Configurações → Integrações → "Shopee" para ver pedidos, produtos, margem e avaliações.',
      }),
    });
  }
  return null;
}

// Barrinha de topo com o botão Atualizar, mesmo molde do painel do Mercado
// Livre e da Amazon (ver topo em ml-painel.js) — pedido do usuário pra
// deixar os três painéis com a mesma cara.
function topoShopee() {
  const carregando = estado.margem.carregando;
  return h('div', { className: 'shp-topo' },
    h('div', {},
      h('h2', { className: 'shp-h' }, 'Painel da Shopee'),
      h('p', { className: 'shp-topo-sub' }, 'Quanto sobra líquido por produto, depois de tarifa, imposto, custo e Ads.')),
    h('div', { className: 'shp-acoes' },
      Button({ variant: 'outline', iconLeft: 'refresh', children: carregando ? 'Atualizando…' : 'Atualizar',
        disabled: carregando, on: { click: () => { buscarMargem(); } } })));
}

function tela() {
  if (estado.status && !estado.status.connected) return h('div', { className: 'shp-grid' }, blocoStatus());
  if (estado.status == null) return h('div', { className: 'shp-grid' }, blocoStatus());
  // Mesma ordem do painel da Amazon: a resposta primeiro (visão líquida),
  // depois o que explica (anúncios), e por último a ação pontual (cadastrar
  // custo) — sem resumo de 30 dias, lista de produtos nem avaliações, por
  // pedido do usuário.
  return h('div', { className: 'shp-grid' },
    topoShopee(), blocoVisaoLiquida(), blocoAnunciosShopee(), blocoMargem(),
    modalDetalheMargem());
}

function desenhar() {
  const raiz = document.getElementById('shopee-painel-raiz');
  if (!raiz) return;
  try {
    raiz.replaceChildren(tela());
  } catch (e) {
    console.error('[Impoclick] falha ao desenhar o painel da Shopee:', e);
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
    await buscarStatus();
  }
}

document.addEventListener('impoclick:tela', (e) => {
  const d = /** @type {CustomEvent<{ id: string }>} */ (e).detail;
  if (d && d.id === 'view-shopee-painel') abrir();
});

document.addEventListener('click', (e) => {
  const alvo = e.target;
  if (alvo instanceof Element && alvo.closest('[data-view="view-shopee-painel"]')) setTimeout(abrir, 0);
});

desenhar();
