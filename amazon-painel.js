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
import { Card, Badge, Button, Alert, EmptyState, DataTable, Input, Stat, SparkBars, DonutMeter, Icon, h } from './design-system/components/index.js';

/**
 * @typedef {{ id: string, status: string, criadoEm: string, atualizadoEm: string,
 *   total: number | null, moeda: string | null, canal: string | null }} Pedido
 */

/** @typedef {{ id: string, status: string, criadoEm: string, total: number | null, moeda: string | null }} PedidoResumo */

/**
 * @typedef {{ asin: string, sku: string | null, campaign_id: string, campaign_name: string | null,
 *   impressoes: number, cliques: number, gasto: number, vendas_atribuidas: number,
 *   pedidos_atribuidos: number, periodo_inicio: string, periodo_fim: string }} ProdutoAnunciado
 */

/**
 * @typedef {{ sku: string, unidades: number, precoMedioUn: number | null,
 *   taxaMediaUn: number | null, taxasPorTipo: Array<{ tipo: string, valorUn: number | null }>,
 *   moeda: string | null, pedidos: number }} ItemMargem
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

const estado = {
  /** @type {{ connected: boolean, motivo?: string, error?: string } | null} */
  status: null,
  /** @type {Pedido[]} */
  pedidos: [],
  /** @type {string | null} */
  nextToken: null,
  carregando: false,
  /** @type {string | null} */
  erro: null,
  /** @type {Record<string, { carregando?: boolean, erro?: boolean, taxas?: number, moeda?: string | null }>} */
  taxasPorPedido: {},
  // Dataset separado da tabela paginada acima: a Amazon só devolve pedidos do
  // mais ANTIGO pro mais novo dentro da janela, então a 1ª página de 100 não
  // representa os pedidos mais recentes de verdade — isso aqui segue o
  // NextToken até cobrir os últimos AMP_DIAS_GRAFICO dias inteiros (ou um
  // teto de segurança), só pra resumo/gráfico/dicas.
  resumo: {
    carregando: false,
    carregouUmaVez: false,
    /** @type {PedidoResumo[]} */
    pedidos: [],
    cortado: false,
    /** @type {string | null} */
    erro: null,
  },
  ads: {
    /** @type {{ connected: boolean, motivo?: string, error?: string, relatorioAtualizadoEm?: string | null } | null} */
    status: null,
    /** @type {ProdutoAnunciado[]} */
    produtos: [],
    /** @type {string | null} */
    erro: null,
  },
  margem: {
    carregando: false,
    carregouUmaVez: false,
    /** @type {ItemMargem[]} */
    itens: [],
    pedidosAnalisados: 0,
    pedidosComErro: 0,
    cortado: false,
    /** @type {string | null} */
    erro: null,
    /** @type {string | null} SKU com o detalhamento da taxa aberto no momento. */
    detalheSku: null,
  },
  /** @type {Record<string, number>} Custo cadastrado por SKU — mesma tabela ml_item_costs do ML/Patrocinados, chave prefixada "amz:" pra não colidir com um MLB. */
  custos: {},
  impostoPct: 0,
  custosCarregados: false,
};

/** @param {string} path @param {number} [timeoutMs] */
async function amazonApiFetch(path, timeoutMs) {
  const api = /** @type {any} */ (window).mlApiFetch;
  if (typeof api !== 'function') return null;
  return await api(path, timeoutMs);
}

// ── Formatação ────────────────────────────────────────────────────────

/** @param {number} v */
const num = (v) => (Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** @param {number | null | undefined} v @param {string | null | undefined} moeda */
const dinheiro = (v, moeda) => (v == null ? '—' : (moeda === 'USD' ? 'US$ ' : 'R$ ') + num(v));
/** @param {string | null | undefined} iso */
const dataCurta = (iso) => (iso ? new Date(iso).toLocaleDateString('pt-BR') : '—');
/** @param {number} gasto @param {number} vendas */
const acos = (gasto, vendas) => (vendas > 0 ? num((gasto / vendas) * 100) + '%' : '—');
/** @param {string | null | undefined} iso */
function tempoRelativo(iso) {
  if (!iso) return null;
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (min < 60) return `há ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `há ${h}h`;
  return `há ${Math.round(h / 24)} dias`;
}

/** @type {Record<string, { rotulo: string, tom: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' }>} */
const STATUS_AMAZON = {
  Pending: { rotulo: 'Pendente', tom: 'warning' },
  Unshipped: { rotulo: 'Aguardando envio', tom: 'warning' },
  PartiallyShipped: { rotulo: 'Enviado parcialmente', tom: 'warning' },
  Shipped: { rotulo: 'Enviado', tom: 'success' },
  Canceled: { rotulo: 'Cancelado', tom: 'danger' },
  Unfulfillable: { rotulo: 'Não atendível', tom: 'danger' },
  InvoiceUnconfirmed: { rotulo: 'Nota fiscal pendente', tom: 'warning' },
  PendingAvailability: { rotulo: 'Pendente de disponibilidade', tom: 'neutral' },
};

/** @param {string} status */
function statusBadge(status) {
  const info = STATUS_AMAZON[status] || { rotulo: status || '—', tom: /** @type {const} */ ('neutral') };
  return Badge({ tone: info.tom, dot: true, children: info.rotulo });
}

// Pro resumo de pedidos agrupamos os ~8 status brutos da Amazon em 3 baldes
// de ESTADO (entregue / em andamento / problema) — é composição de estado,
// não identidade de categoria, por isso usa a paleta de status (sucesso/
// alerta/perigo), não as cores de gráfico var(--chart-n).
/** @param {string} status */
function baldeStatus(status) {
  if (status === 'Shipped') return 'ok';
  if (status === 'Canceled' || status === 'Unfulfillable') return 'erro';
  return 'andamento';
}
const AMP_BALDE_INFO = {
  ok: { rotulo: 'Enviados', cor: 'var(--success)' },
  andamento: { rotulo: 'Em andamento', cor: 'var(--warning)' },
  erro: { rotulo: 'Cancelados / com problema', cor: 'var(--danger)' },
};

const AMP_DIAS_GRAFICO = 14;
const AMP_DIA_MS = 86400000;
/** @param {string | Date} data */
const amChaveDia = (data) => new Date(data).toISOString().slice(0, 10);
/** @param {string} chave */
const amDiaCurto = (chave) => chave.slice(8, 10) + '/' + chave.slice(5, 7);

// Resumo + gráfico dos últimos AMP_DIAS_GRAFICO dias — antes disso a tela só
// listava cada pedido numa tabela enorme, sem dar nenhuma visão geral. Fica
// na mesma janela do gráfico (14 dias, não os 30 do título da seção) porque
// essa conta tem volume alto o bastante pra o teto de segurança de pedidos
// (AMAZON_RECENTES_PEDIDOS_LIMITE) não sobrar nem pra cobrir os últimos 14.
function resumoPedidos() {
  const pedidos = estado.resumo.pedidos;
  const validos = pedidos.filter((p) => p.status !== 'Canceled' && p.total != null);
  const faturamento = validos.reduce((s, p) => s + /** @type {number} */ (p.total), 0);
  const moeda = (validos[0] && validos[0].moeda) || (pedidos[0] && pedidos[0].moeda) || 'BRL';
  const cancelados = pedidos.filter((p) => p.status === 'Canceled').length;

  const dias = Array.from({ length: AMP_DIAS_GRAFICO },
    (_, i) => amChaveDia(new Date(Date.now() - (AMP_DIAS_GRAFICO - 1 - i) * AMP_DIA_MS)));
  const porDia = dias.map((d) => pedidos.filter((p) => p.criadoEm && amChaveDia(p.criadoEm) === d).length);

  /** @type {Record<'ok' | 'andamento' | 'erro', number>} */
  const porBalde = { ok: 0, andamento: 0, erro: 0 };
  pedidos.forEach((p) => { porBalde[baldeStatus(p.status)]++; });

  return {
    faturamento, moeda, totalPedidos: pedidos.length, cancelados,
    ticketMedio: validos.length ? faturamento / validos.length : null,
    dias, porDia, porBalde,
  };
}

function blocoResumoPedidos() {
  if (estado.resumo.carregando && !estado.resumo.carregouUmaVez) {
    return [Card({ compact: true, children: h('p', { style: { color: 'var(--text-muted)' } }, `Carregando resumo dos últimos ${AMP_DIAS_GRAFICO} dias…`) })];
  }
  if (estado.resumo.erro) {
    return [Card({ children: Alert({ tone: 'danger', title: 'Erro ao calcular o resumo', children: estado.resumo.erro }) })];
  }
  const r = resumoPedidos();
  if (!r.totalPedidos) return [];

  /** @param {string} rotulo @param {string} valor @param {string} [nota] */
  const cartao = (rotulo, valor, nota) => Card({ compact: true, children: [
    Stat({ label: rotulo, size: 'sm', value: valor }),
    nota && h('p', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: '0.25rem' } }, nota),
  ] });

  const baldes = /** @type {Array<'ok' | 'andamento' | 'erro'>} */ (['ok', 'andamento', 'erro'])
    .map((k) => ({ ...AMP_BALDE_INFO[k], valor: r.porBalde[k] }))
    .filter((b) => b.valor > 0);

  return [
    h('div', { className: 'amp-numeros' },
      cartao(`Faturamento (${AMP_DIAS_GRAFICO}d)`, dinheiro(r.faturamento, r.moeda), estado.resumo.cortado ? `Baseado nos primeiros ${r.totalPedidos} pedidos; há mais no período.` : undefined),
      cartao('Pedidos', String(r.totalPedidos)),
      cartao('Ticket médio', dinheiro(r.ticketMedio, r.moeda)),
      cartao('Cancelados', String(r.cancelados), r.totalPedidos ? Math.round((r.cancelados / r.totalPedidos) * 100) + '% dos pedidos' : undefined)),
    Card({
      eyebrow: 'Últimos ' + AMP_DIAS_GRAFICO + ' dias',
      title: 'Pedidos por dia',
      children: h('div', { className: 'amp-chart-row' },
        h('div', { className: 'amp-chart-col' },
          SparkBars({ data: r.porDia, labels: r.dias.map((d, i) => (i % 2 === 0 ? amDiaCurto(d) : '')) })),
        baldes.length > 0 && h('div', { className: 'amp-status-col' },
          DonutMeter({ segments: baldes.map((b) => ({ value: Math.round((b.valor / r.totalPedidos) * 100), color: b.cor })), size: 108, thickness: 18, value: String(r.totalPedidos), label: 'pedidos' }),
          h('ul', { className: 'amp-status-legenda' }, baldes.map((b) => h('li', {},
            h('span', { className: 'amp-status-cor', style: { background: b.cor } }),
            h('span', {}, b.rotulo), h('strong', {}, String(b.valor))))))),
    }),
  ];
}

// ── Dados ────────────────────────────────────────────────────────────

async function buscarStatus() {
  const r = await amazonApiFetch('/api/ml-status?provider=amazon', 10000);
  estado.status = r || { connected: false, motivo: 'falha_rede' };
  desenhar();
  if (estado.status.connected) await Promise.all([buscarPedidos(), buscarResumoPedidos()]);
}

// Pode levar alguns segundos a mais que buscarPedidos: segue várias páginas
// de pedidos pra cobrir os AMP_DIAS_GRAFICO dias inteiros, não só a primeira
// página (ver handleAmazonPedidosRecentes).
async function buscarResumoPedidos() {
  estado.resumo.carregando = true;
  desenhar();
  const r = await amazonApiFetch(`/api/ml-status?provider=amazon&action=pedidos-recentes&dias=${AMP_DIAS_GRAFICO}`, 30000);
  estado.resumo.carregando = false;
  estado.resumo.carregouUmaVez = true;
  if (r) {
    estado.resumo.erro = null;
    estado.resumo.pedidos = r.pedidos || [];
    estado.resumo.cortado = !!r.cortado;
  } else {
    estado.resumo.erro = 'Não foi possível calcular o resumo agora (a Amazon pode ter recusado por excesso de chamadas recentes). Recarregue a página em alguns instantes.';
  }
  desenhar();
}

/** @param {string} [nextToken] */
async function buscarPedidos(nextToken) {
  estado.carregando = true;
  estado.erro = null;
  desenhar();

  const qs = nextToken ? `&nextToken=${encodeURIComponent(nextToken)}` : '';
  const r = await amazonApiFetch(`/api/ml-status?provider=amazon&action=pedidos${qs}`, 20000);

  estado.carregando = false;
  if (!r) {
    estado.erro = 'Não foi possível carregar os pedidos da Amazon agora. Tente de novo em instantes.';
    desenhar();
    return;
  }
  estado.pedidos = nextToken ? [...estado.pedidos, ...(r.pedidos || [])] : (r.pedidos || []);
  estado.nextToken = r.nextToken || null;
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
  estado.custos = r.dados.custos || {};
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

async function buscarMargem() {
  if (!estado.custosCarregados) await buscarCustos();
  estado.margem.carregando = true;
  estado.margem.erro = null;
  desenhar();

  // Pode levar até ~35s: a Amazon libera só ~0,5 req/s na Finances API e cada
  // pedido dos últimos 30 dias custa uma chamada (ver api/ml-status.js,
  // handleAmazonMargem) — por isso o timeout aqui é bem maior que o resto da tela.
  const r = await amazonApiFetch('/api/ml-status?provider=amazon&action=margem', 50000);
  estado.margem.carregando = false;
  estado.margem.carregouUmaVez = true;
  if (!r) {
    estado.margem.erro = 'Não foi possível calcular a margem agora. Tente de novo em instantes.';
    desenhar();
    return;
  }
  estado.margem.itens = r.itens || [];
  estado.margem.pedidosAnalisados = r.pedidosAnalisados || 0;
  estado.margem.pedidosComErro = r.pedidosComErro || 0;
  estado.margem.cortado = !!r.cortado;
  desenhar();
}

/** @param {string} orderId */
async function verTaxas(orderId) {
  estado.taxasPorPedido[orderId] = { carregando: true };
  desenhar();

  const r = await amazonApiFetch(`/api/ml-status?provider=amazon&action=financas&orderId=${encodeURIComponent(orderId)}`, 15000);
  estado.taxasPorPedido[orderId] = r
    ? { taxas: r.taxasCobradas, moeda: r.moeda }
    : { erro: true };
  desenhar();
}

// ── Tela ─────────────────────────────────────────────────────────────

/** @param {Pedido} pedido */
function celulaTaxas(pedido) {
  const info = estado.taxasPorPedido[pedido.id];
  if (!info) {
    return Button({ variant: 'ghost', size: 'sm', children: 'Ver taxas', on: { click: () => verTaxas(pedido.id) } });
  }
  if (info.carregando) return h('span', { style: { color: 'var(--text-muted)' } }, 'Calculando…');
  if (info.erro) return h('span', { style: { color: 'var(--danger)' } }, 'Erro ao buscar taxas');

  const taxas = info.taxas || 0;
  const liquido = pedido.total != null ? pedido.total - taxas : null;
  return h('div', { className: 'amp-taxas-cel' },
    h('span', { style: { color: 'var(--text-muted)' } }, `Taxas: ${dinheiro(taxas, info.moeda)}`),
    liquido != null && h('strong', {}, `Líquido: ${dinheiro(liquido, info.moeda)}`));
}

// Fica fechado por padrão: a lista pedido-a-pedido é o que deixava a tela
// poluída — o resumo + gráfico acima já respondem a maioria das perguntas.
function blocoPedidos() {
  if (!estado.pedidos.length && !estado.carregando) {
    return EmptyState({
      icon: 'receipt_long',
      title: 'Nenhum pedido nos últimos 30 dias',
      children: 'Quando houver vendas na sua conta da Amazon, elas aparecem aqui.',
    });
  }

  return h('details', { className: 'amp-detalhe' },
    h('summary', {}, 'Ver todos os pedidos (' + estado.pedidos.length + (estado.nextToken ? '+' : '') + ')'),
    h('div', { style: { marginTop: '1rem' } },
      DataTable({
        columns: [
          { key: 'id', label: 'Pedido', primary: true },
          { key: 'criadoEm', label: 'Data', render: (/** @type {Pedido} */ p) => dataCurta(p.criadoEm) },
          { key: 'status', label: 'Status', render: (/** @type {Pedido} */ p) => statusBadge(p.status) },
          { key: 'total', label: 'Total', align: 'right', render: (/** @type {Pedido} */ p) => dinheiro(p.total, p.moeda) },
          { key: 'taxas', label: 'Taxas Amazon / líquido', render: celulaTaxas },
        ],
        rows: estado.pedidos,
      }),
      estado.nextToken && h('div', { style: { textAlign: 'center', marginTop: '1rem' } },
        Button({
          variant: 'outline', size: 'sm',
          children: estado.carregando ? 'Carregando…' : 'Carregar mais pedidos',
          disabled: estado.carregando,
          on: { click: () => buscarPedidos(estado.nextToken || undefined) },
        }))));
}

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

  return [
    ...blocoResumoPedidos(),
    Card({
      eyebrow: 'Amazon · Selling Partner API',
      title: 'Pedidos (últimos 30 dias)',
      children: h('div', {},
        estado.erro && Alert({ tone: 'danger', title: 'Erro ao carregar', children: estado.erro }),
        blocoPedidos()),
    }),
  ];
}

/** @param {ProdutoAnunciado} p */
function celulaResultadoAds(p) {
  const resultado = p.vendas_atribuidas - p.gasto;
  return h('strong', { style: { color: resultado >= 0 ? 'var(--success)' : 'var(--danger)' } }, dinheiro(resultado, 'BRL'));
}

function blocoAnuncios() {
  const status = estado.ads.status;
  if (status == null) {
    return Card({ children: h('p', { style: { color: 'var(--text-muted)' } }, 'Verificando conexão com os anúncios da Amazon…') });
  }

  if (!status.connected) {
    return Card({
      eyebrow: 'Amazon Ads',
      children: EmptyState({
        icon: 'ads_click',
        title: 'Anúncios da Amazon não conectados',
        children: 'Conecte em Configurações → Integrações → "Amazon Ads" para ver o gasto por produto e a margem depois dos anúncios.',
      }),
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
  if (!estado.ads.produtos.length) {
    return Card({
      eyebrow: 'Amazon Ads' + (atualizado ? ` · atualizado ${atualizado}` : ''),
      children: EmptyState({
        icon: 'ads_click',
        title: 'Nenhum produto anunciado nos últimos 30 dias',
        children: 'Quando suas campanhas de Sponsored Products tiverem gasto, os produtos aparecem aqui.',
      }),
    });
  }

  return Card({
    eyebrow: 'Amazon Ads · Sponsored Products' + (atualizado ? ` · atualizado ${atualizado}` : ''),
    title: 'Gasto por produto anunciado (últimos 30 dias)',
    children: h('div', {},
      estado.ads.erro && Alert({ tone: 'danger', title: 'Erro ao carregar', children: estado.ads.erro }),
      DataTable({
        columns: [
          { key: 'asin', label: 'ASIN / SKU', primary: true, render: (/** @type {ProdutoAnunciado} */ p) => h('div', {}, h('strong', {}, p.asin), p.sku && h('div', { style: { color: 'var(--text-muted)', fontSize: '0.8rem' } }, p.sku)) },
          { key: 'campaign_name', label: 'Campanha', render: (/** @type {ProdutoAnunciado} */ p) => p.campaign_name || p.campaign_id },
          { key: 'impressoes', label: 'Impressões', align: 'right', render: (/** @type {ProdutoAnunciado} */ p) => p.impressoes.toLocaleString('pt-BR') },
          { key: 'cliques', label: 'Cliques', align: 'right', render: (/** @type {ProdutoAnunciado} */ p) => p.cliques.toLocaleString('pt-BR') },
          { key: 'gasto', label: 'Gasto com ads', align: 'right', render: (/** @type {ProdutoAnunciado} */ p) => dinheiro(p.gasto, 'BRL') },
          { key: 'vendas', label: 'Vendas atribuídas', align: 'right', render: (/** @type {ProdutoAnunciado} */ p) => dinheiro(p.vendas_atribuidas, 'BRL') },
          { key: 'acos', label: 'ACOS', align: 'right', render: (/** @type {ProdutoAnunciado} */ p) => acos(p.gasto, p.vendas_atribuidas) },
          { key: 'resultado', label: 'Vendas − gasto', align: 'right', render: celulaResultadoAds },
        ],
        rows: estado.ads.produtos,
      })),
  });
}

// Preço médio, taxa média (ambos reais, de vendas de verdade), imposto sobre
// a venda e custo do produto digitado — o que sobra por unidade. Mesma conta
// do Catálogos → Calcular margem do Mercado Livre, com taxaMediaUn no lugar
// de comissão+frete (na Amazon os dois já vêm somados em ItemFeeList).
/** @param {ItemMargem} it */
function contaMargemItem(it) {
  const custoUn = estado.custos[CHAVE_CUSTO(it.sku)];
  if (it.taxaMediaUn == null || custoUn == null || !(it.precoMedioUn > 0)) return null;
  const imposto = it.precoMedioUn * (estado.impostoPct / 100);
  const lucroUn = it.precoMedioUn - it.taxaMediaUn - imposto - custoUn;
  return { lucroUn, lucroPct: lucroUn / it.precoMedioUn, imposto };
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
  const lucro = c.lucroUn >= 0;
  return h('div', {}, campoCusto,
    h('strong', { style: { color: lucro ? 'var(--success)' : 'var(--danger)', fontSize: '0.85rem' } },
      `${lucro ? 'Lucro' : 'Prejuízo'}: ${dinheiro(Math.abs(c.lucroUn), it.moeda)} (${(c.lucroPct * 100).toFixed(1)}%)`));
}

/** @param {ItemMargem} it */
function celulaTaxaMargem(it) {
  if (it.taxaMediaUn == null) return dinheiro(it.taxaMediaUn, it.moeda);
  return h('button', {
    type: 'button',
    className: 'amp-taxa-link',
    attrs: { 'aria-label': 'Ver de que é composta a taxa Amazon de ' + it.sku },
    on: { click: () => { estado.margem.detalheSku = it.sku; desenhar(); } },
  }, dinheiro(it.taxaMediaUn, it.moeda));
}

function modalDetalheTaxa() {
  const sku = estado.margem.detalheSku;
  if (!sku) return null;
  const it = estado.margem.itens.find((x) => x.sku === sku);
  if (!it) return null;

  const fechar = () => { estado.margem.detalheSku = null; desenhar(); };
  const linhas = (it.taxasPorTipo || []).map((t) => h('tr', {},
    h('td', {}, AMAZON_FEE_TIPO_ROTULO[t.tipo] || t.tipo),
    h('td', { className: 'is-num' }, dinheiro(t.valorUn, it.moeda))));

  // Imposto pedido pelo usuário direto nesta tela, em vez de só no rodapé
  // apontando pra tabela de margem — mesma alíquota de lá (estado.impostoPct).
  const imposto = it.precoMedioUn != null ? it.precoMedioUn * (estado.impostoPct / 100) : null;
  const totalDescontado = imposto != null && it.taxaMediaUn != null ? it.taxaMediaUn + imposto : null;

  const cartao = h('div', { className: 'modal-card', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'amp-detalhe-titulo' } },
    h('div', { className: 'modal-header' },
      h('h3', { attrs: { id: 'amp-detalhe-titulo' } }, 'Taxa Amazon · ' + sku),
      h('button', { type: 'button', className: 'modal-close-btn', attrs: { 'aria-label': 'Fechar' }, on: { click: fechar } }, '×')),
    h('p', { style: { color: 'var(--text-muted)', fontSize: '0.85rem', marginBottom: '1rem' } },
      'Média por unidade vendida nos últimos 30 dias, somando todas as tarifas que a Amazon cobrou nessas vendas (Finances API).'),
    h('table', { className: 'ic-table' },
      h('tbody', {}, ...linhas,
        h('tr', { className: 'amp-taxa-total' },
          h('td', {}, h('strong', {}, 'Total de taxas Amazon')),
          h('td', { className: 'is-num' }, h('strong', {}, dinheiro(it.taxaMediaUn, it.moeda)))),
        imposto != null && h('tr', {},
          h('td', {}, 'Imposto sobre a venda (' + num(estado.impostoPct) + '%)'),
          h('td', { className: 'is-num' }, dinheiro(imposto, it.moeda))),
        totalDescontado != null && h('tr', { className: 'amp-taxa-total' },
          h('td', {}, h('strong', {}, 'Total descontado (taxa + imposto)')),
          h('td', { className: 'is-num' }, h('strong', {}, dinheiro(totalDescontado, it.moeda)))))),
    h('p', { style: { color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '1rem' } },
      'Não inclui armazenagem mensal do FBA, cobrada à parte, fora de cada venda. O imposto usa a alíquota de "Margem por produto" logo abaixo — mude lá para atualizar aqui também.'));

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

  const corpo = !m.carregouUmaVez
    ? h('div', {},
        h('p', { style: { color: 'var(--text-muted)' } },
          'Soma o preço e as taxas reais de cada venda dos últimos 30 dias (Finances API) e agrupa por SKU — cobre só quem já vendeu nesse período, não o catálogo inteiro. Pode levar até meio minuto: a Amazon libera essas consultas devagar.'),
        Button({ variant: 'primary', children: 'Calcular margem', disabled: m.carregando, on: { click: () => buscarMargem() } }))
    : m.carregando
      ? h('p', { style: { color: 'var(--text-muted)' } }, 'Calculando… pode levar até meio minuto.')
      : m.erro
        ? h('div', {}, Alert({ tone: 'danger', title: 'Erro ao calcular', children: m.erro }),
            Button({ variant: 'outline', size: 'sm', children: 'Tentar de novo', on: { click: () => buscarMargem() } }))
        : !m.itens.length
          ? EmptyState({ icon: 'calculate', title: 'Nenhuma venda com SKU nos últimos 30 dias', children: 'Sem vendas recentes não há preço nem taxa real pra calcular.' })
          : h('div', {},
              h('p', { style: { color: 'var(--text-muted)', fontSize: '0.85rem' } },
                `${m.pedidosAnalisados} pedido(s) analisado(s)` + (m.pedidosComErro ? `, ${m.pedidosComErro} com erro` : '')
                + (m.cortado ? ' — ainda há mais pedidos no período; calcule de novo para ir completando.' : '.')),
              imposto,
              DataTable({
                columns: [
                  { key: 'sku', label: 'SKU', primary: true },
                  { key: 'preco', label: 'Preço médio', align: 'right', render: (/** @type {ItemMargem} */ it) => dinheiro(it.precoMedioUn, it.moeda) },
                  { key: 'taxa', label: 'Taxa Amazon (média)', align: 'right', render: celulaTaxaMargem },
                  { key: 'unidades', label: 'Unidades (30d)', align: 'right', render: (/** @type {ItemMargem} */ it) => String(it.unidades) },
                  { key: 'custo', label: 'Custo do produto / margem', render: celulaCustoMargem },
                ],
                rows: m.itens,
              }),
              h('div', { style: { marginTop: '0.75rem' } },
                Button({ variant: 'outline', size: 'sm', children: 'Recalcular', disabled: m.carregando, on: { click: () => buscarMargem() } })));

  return Card({
    eyebrow: 'Amazon · Finances API',
    title: 'Margem por produto (últimos 30 dias)',
    children: corpo,
  });
}

// ── Dicas ────────────────────────────────────────────────────────────
// Insights calculados em cima do que a própria tela já carregou (margem,
// anúncios, pedidos) — nenhuma chamada extra à Amazon.

const AMP_TOM_PESO = { danger: 0, warning: 1, info: 2, success: 3 };
const AMP_TOM_ICONE = { danger: 'error', warning: 'warning', info: 'lightbulb', success: 'check_circle' };

/** @typedef {{ tom: 'danger' | 'warning' | 'info' | 'success', titulo: string, texto: string }} Dica */

/** @returns {Dica[]} */
function gerarDicas() {
  /** @type {Dica[]} */
  const dicas = [];
  const itens = estado.margem.itens;
  if (!itens.length) return dicas;

  const comMargem = itens
    .map((it) => ({ it, m: contaMargemItem(it) }))
    .filter((x) => x.m != null);

  const prejuizo = comMargem.filter((x) => /** @type {any} */ (x.m).lucroUn < 0)
    .sort((a, b) => /** @type {any} */ (a.m).lucroUn - /** @type {any} */ (b.m).lucroUn);
  if (prejuizo.length) {
    const piores = prejuizo.slice(0, 3).map((x) => `${x.it.sku} (${dinheiro(/** @type {any} */ (x.m).lucroUn, x.it.moeda)}/un)`).join(', ');
    dicas.push({
      tom: 'danger',
      titulo: (prejuizo.length === 1 ? '1 produto está' : `${prejuizo.length} produtos estão`) + ' dando prejuízo real',
      texto: `Depois de taxa, imposto e custo, cada unidade vendida sai no vermelho: ${piores}`
        + (prejuizo.length > 3 ? ` e mais ${prejuizo.length - 3}.` : '.')
        + ' Considere subir o preço, revisar a modalidade de envio ou pausar o anúncio.',
    });
  }

  const apertada = comMargem.filter((x) => /** @type {any} */ (x.m).lucroUn >= 0 && /** @type {any} */ (x.m).lucroPct < 0.10)
    .sort((a, b) => /** @type {any} */ (a.m).lucroPct - /** @type {any} */ (b.m).lucroPct);
  if (apertada.length) {
    const piores = apertada.slice(0, 3).map((x) => `${x.it.sku} (${(/** @type {any} */ (x.m).lucroPct * 100).toFixed(1)}%)`).join(', ');
    dicas.push({
      tom: 'warning',
      titulo: (apertada.length === 1 ? '1 produto' : `${apertada.length} produtos`) + ' com margem abaixo de 10%',
      texto: `Qualquer promoção, aumento de taxa ou devolução já vira prejuízo: ${piores}`
        + (apertada.length > 3 ? ` e mais ${apertada.length - 3}.` : '.'),
    });
  }

  const taxaAlta = itens
    .filter((it) => it.taxaMediaUn != null && it.precoMedioUn != null && it.precoMedioUn > 0 && (it.taxaMediaUn / it.precoMedioUn) > 0.4)
    .sort((a, b) => (/** @type {number} */ (b.taxaMediaUn) / /** @type {number} */ (b.precoMedioUn)) - (/** @type {number} */ (a.taxaMediaUn) / /** @type {number} */ (a.precoMedioUn)));
  if (taxaAlta.length) {
    const piores = taxaAlta.slice(0, 3)
      .map((it) => `${it.sku} (${Math.round((/** @type {number} */ (it.taxaMediaUn) / /** @type {number} */ (it.precoMedioUn)) * 100)}%)`).join(', ');
    dicas.push({
      tom: 'warning',
      titulo: 'Taxa da Amazon acima de 40% do preço em ' + taxaAlta.length + (taxaAlta.length === 1 ? ' produto' : ' produtos'),
      texto: `${piores}. Clique no valor da taxa na tabela "Margem por produto" para ver se o maior peso é comissão (rever categoria/preço) ou fulfillment do FBA (rever peso/embalagem).`,
    });
  }

  const semCusto = itens.filter((it) => it.unidades >= 3 && estado.custos[CHAVE_CUSTO(it.sku)] == null);
  if (semCusto.length) {
    dicas.push({
      tom: 'info',
      titulo: `Falta o custo de ${semCusto.length} produto${semCusto.length > 1 ? 's' : ''} com venda recorrente`,
      texto: 'Sem custo cadastrado não dá pra saber se dão lucro de verdade: '
        + semCusto.slice(0, 5).map((it) => it.sku).join(', ') + (semCusto.length > 5 ? '…' : '.'),
    });
  }

  if (estado.ads.produtos.length) {
    /** @type {Record<string, { lucroUn: number, lucroPct: number }>} */
    const porSkuMargem = {};
    comMargem.forEach((x) => { if (x.it.sku) porSkuMargem[x.it.sku] = /** @type {any} */ (x.m); });
    const queimando = estado.ads.produtos
      .map((p) => {
        const m = p.sku ? porSkuMargem[p.sku] : null;
        if (!m || !(p.vendas_atribuidas > 0)) return null;
        const lucroAtribuido = p.vendas_atribuidas * m.lucroPct;
        return p.gasto > lucroAtribuido ? { p, lucroAtribuido } : null;
      })
      .filter((x) => x != null);
    if (queimando.length) {
      queimando.sort((a, b) => (/** @type {any} */ (b).p.gasto - /** @type {any} */ (b).lucroAtribuido) - (/** @type {any} */ (a).p.gasto - /** @type {any} */ (a).lucroAtribuido));
      const piores = queimando.slice(0, 3)
        .map((x) => `${/** @type {any} */ (x).p.sku || /** @type {any} */ (x).p.asin} (gastou ${dinheiro(/** @type {any} */ (x).p.gasto, 'BRL')}, lucro de ${dinheiro(/** @type {any} */ (x).lucroAtribuido, 'BRL')})`)
        .join('; ');
      dicas.push({
        tom: 'danger',
        titulo: 'Anúncio gastando mais do que o produto lucra em ' + queimando.length + (queimando.length === 1 ? ' campanha' : ' campanhas'),
        texto: `${piores}. Baixe o lance/orçamento dessas campanhas ou pause — hoje elas estão financiando a venda, não lucrando com ela.`,
      });
    }
  }

  const r = resumoPedidos();
  if (r.totalPedidos >= 5) {
    const pctCancel = r.cancelados / r.totalPedidos;
    if (pctCancel > 0.15) {
      dicas.push({
        tom: 'warning',
        titulo: `${Math.round(pctCancel * 100)}% dos pedidos foram cancelados`,
        texto: 'Acima do normal. Vale checar estoque desatualizado, endereço do centro de distribuição ou prazo de envio apertado — cancelamento em excesso também pesa contra a conta na Amazon.',
      });
    }
  }

  dicas.sort((a, b) => AMP_TOM_PESO[a.tom] - AMP_TOM_PESO[b.tom]);
  if (!dicas.length) {
    dicas.push({
      tom: 'success',
      titulo: 'Nenhum problema encontrado nos produtos analisados',
      texto: 'Margem, taxa da Amazon e cancelamento estão dentro do esperado para quem já tem custo cadastrado.',
    });
  }
  return dicas;
}

function blocoDicas() {
  if (!estado.margem.carregouUmaVez) {
    return Card({
      eyebrow: 'Dicas',
      title: 'Dicas para melhorar o resultado',
      children: EmptyState({
        icon: 'tips_and_updates',
        title: 'Calcule a margem para ver dicas personalizadas',
        children: 'As dicas cruzam preço, taxa, custo e (se conectado) o gasto com anúncios de cada produto — role até "Margem por produto" e clique em "Calcular margem".',
      }),
    });
  }
  const dicas = gerarDicas();
  if (!dicas.length) return null;

  return Card({
    eyebrow: 'Dicas',
    title: 'Dicas para melhorar o resultado',
    children: h('ul', { className: 'amp-dicas' }, dicas.map((d) => h('li', { className: 'amp-dica is-' + d.tom },
      Icon({ name: AMP_TOM_ICONE[d.tom] }),
      h('div', {}, h('strong', {}, d.titulo), h('p', {}, d.texto))))),
  });
}

function tela() {
  return h('div', { className: 'amp-grid' }, blocoSpApi(), blocoDicas(), blocoAnuncios(), blocoMargem(), modalDetalheTaxa());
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
async function abrir() {
  desenhar();
  if (!carregouUmaVez) {
    carregouUmaVez = true;
    await Promise.all([buscarStatus(), buscarStatusAds()]);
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
