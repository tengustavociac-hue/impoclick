// @ts-check
/**
 * Monitoramento de devoluções e cancelamentos da Amazon.
 *
 * A pergunta que esta tela responde não é "quantas devoluções eu tive" — é
 * "a Amazon descontou certo?". Por isso o centro da tela é a CONFERÊNCIA:
 * para cada pedido devolvido, o que a Amazon cobrou na venda, o que ela
 * devolveu no estorno, e quanto ficou retido.
 *
 * Como a conferência sabe o que ESPERAR sem uma tabela de taxas:
 * ChargeType e FeeType são string livre na SP-API (conferido no schema
 * oficial financesV0.json: nenhum dos dois tem enum), então não dá pra cravar
 * que a comissão se chama "Commission" nem que a tarifa de logística se chama
 * "FBAPerUnitFulfillmentFee". Em vez de adivinhar nomes, a tela APRENDE com a
 * própria conta: mede, entre todos os estornos do período, com que frequência
 * cada tarifa volta. Tarifa que volta quase sempre é devolvível — se num
 * pedido específico ela não voltou, isso é dinheiro na mesa, e a evidência é
 * o padrão da própria conta, não uma regra que eu inventei.
 *
 * O que NÃO é verificável daqui: a Amazon não publica a regra de retenção.
 * As fontes que encontrei (blogs de e-commerce, não documentação oficial)
 * falam em 20% da comissão limitado a R$ 10 por item. Por isso esses dois
 * números são CAMPOS EDITÁVEIS na tela, marcados como premissa do vendedor —
 * nunca como regra confirmada da Amazon. A aritmética é dos dados reais; só
 * o limite de tolerância é palpite, e é um palpite visível.
 */
import { Card, Badge, Button, Alert, EmptyState, DataTable, Input, h } from './design-system/components/index.js';

/** @typedef {{ principal: number, frete: number, imposto: number, outros: Record<string, number>, taxas: Record<string, number>, taxaTotal: number, unidades: number, itens: Record<string, { sku: string, unidades: number, principal: number }> }} LadoPedido */
/** @typedef {{ pedido: string, dataVenda: string | null, dataEstorno: string | null, moeda: string | null, venda: LadoPedido, estorno: LadoPedido, ajustes: any[], taxasServico: any[] }} PedidoDevolvido */
/** @typedef {{ canal: string, pedido: string, data: string | null, sku: string | null, asin: string | null, nome: string | null, quantidade: number, motivo: string | null, estado: string | null, status: string | null, comentario: string | null, fretePagoPor: string | null, freteCusto: number | null, reembolsado: number | null, naPolitica: string | null, safetReembolso: number | null }} LinhaRelatorio */

const DEVOL_MAX_FATIAS = 12;

const estado = {
  /** @type {{ connected: boolean, motivo?: string, error?: string } | null} */
  status: null,
  dias: 30,
  // Premissa do vendedor, não regra confirmada da Amazon — ver cabeçalho.
  retencaoEsperadaPct: 20,
  tetoRetencaoItem: 10,
  devolucoes: {
    carregando: false,
    carregouUmaVez: false,
    /** @type {PedidoDevolvido[]} */
    pedidos: [],
    /** @type {any} */
    soltos: null,
    /** @type {string | null} */
    nextToken: null,
    cortado: false,
    paginas: 0,
    /** @type {string | null} */
    erro: null,
  },
  cancelamentos: {
    carregando: false,
    carregouUmaVez: false,
    /** @type {any[]} */
    pedidos: [],
    /** @type {string | null} */
    erro: null,
  },
  /** @type {Record<string, { carregando: boolean, status: string | null, pronto: boolean, itens: LinhaRelatorio[], erro: string | null, geradoEm: string | null }>} */
  relatorios: {
    fba: { carregando: false, status: null, pronto: false, itens: [], erro: null, geradoEm: null },
    mfn: { carregando: false, status: null, pronto: false, itens: [], erro: null, geradoEm: null },
  },
  /** @type {string | null} */
  detalhePedido: null,
};

// ── Formatação ────────────────────────────────────────────────────────

/** @param {number} v */
const num = (v) => (Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** @param {number | null | undefined} v @param {string | null | undefined} moeda */
const dinheiro = (v, moeda) => (v == null ? '—' : (moeda === 'USD' ? 'US$ ' : 'R$ ') + num(Math.abs(v)));
/** @param {number | null | undefined} v */
const pct = (v) => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(1).replace('.', ',')}%`);

/** @param {string | null} iso */
function dataCurta(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' });
}

// Os dois helpers do app.js devolvem o JSON JÁ CONVERTIDO, não um Response:
// não existe `.ok` nem `.json()` no retorno. A variante ComErro é a que
// preserva a mensagem do servidor (mlApiFetch vira null em qualquer resposta
// não-ok), e esta tela depende disso — é por ela que chega, por exemplo, o
// aviso de que falta rodar a migração do banco.
/** @param {string} path @param {number} [timeoutMs] @returns {Promise<any>} */
async function amazonApiFetch(path, timeoutMs) {
  const w = /** @type {any} */ (window);
  const api = w.mlApiFetchComErro || w.mlApiFetch;
  if (typeof api !== 'function') return { error: 'Sessão não inicializada. Recarregue a página (F5).' };
  const dados = await api(path, timeoutMs);
  if (dados == null) return { error: 'O servidor não respondeu. Verifique sua conexão e tente de novo.' };
  return dados;
}

// Rótulos em português das tarifas que a Amazon manda com nome em inglês.
// Tarifa que não estiver aqui aparece com o nome cru da API, de propósito:
// some da tela é pior do que aparecer feio, porque sumir esconde dinheiro.
/** @type {Record<string, string>} */
const AMZ_TARIFA_ROTULO = {
  Commission: 'Comissão de venda',
  RefundCommission: 'Tarifa de reembolso',
  ReferralFee: 'Comissão de indicação',
  VariableClosingFee: 'Tarifa de fechamento variável',
  FixedClosingFee: 'Tarifa de fechamento fixa',
  FBAPerUnitFulfillmentFee: 'Logística FBA (por unidade)',
  FBAPerOrderFulfillmentFee: 'Logística FBA (por pedido)',
  FBAWeightBasedFee: 'Logística FBA (por peso)',
  FBATransportationFee: 'Transporte FBA',
  ShippingChargeback: 'Estorno de frete',
  ShippingHB: 'Frete',
  GiftwrapChargeback: 'Estorno de embrulho',
  SalesTaxCollectionFee: 'Tarifa de recolhimento de imposto',
  MFNPostageFee: 'Postagem (envio próprio)',
};
/** @param {string} tipo */
const rotuloTarifa = (tipo) => AMZ_TARIFA_ROTULO[tipo] || tipo;

// Quem a Amazon diz que paga o frete da devolução. Valores vêm da coluna
// "Label to be paid by" do relatório; o que não for reconhecido aparece cru.
/** @type {Record<string, string>} */
const AMZ_FRETE_PAGO_POR = {
  Amazon: 'Amazon',
  Seller: 'Você',
  Buyer: 'Cliente',
  Customer: 'Cliente',
};

// ── Conferência ───────────────────────────────────────────────────────

/**
 * Mede, entre os estornos do período, com que frequência cada tarifa volta.
 * É isto que substitui uma tabela de taxas fixa: a classificação sai do
 * comportamento real da conta, então vale para FBA, envio próprio, tarifa
 * nova ou marketplace diferente, sem depender do nome da tarifa.
 * @param {PedidoDevolvido[]} pedidos
 */
export function classificarTarifas(pedidos) {
  /** @type {Record<string, { tipo: string, cobradaEm: number, devolvidaEm: number, cobrado: number, devolvido: number }>} */
  const porTipo = {};
  /** @param {string} t */
  const garantir = (t) => (porTipo[t] || (porTipo[t] = { tipo: t, cobradaEm: 0, devolvidaEm: 0, cobrado: 0, devolvido: 0 }));

  for (const p of pedidos) {
    for (const [t, v] of Object.entries(p.venda.taxas || {})) {
      if (v <= 0) continue;
      const r = garantir(t);
      r.cobradaEm++;
      r.cobrado += v;
      if ((p.estorno.taxas || {})[t] > 0) r.devolvidaEm++;
    }
    for (const [t, v] of Object.entries(p.estorno.taxas || {})) {
      if (v <= 0) continue;
      garantir(t).devolvido += v;
    }
  }

  /** @type {Record<string, { tipo: string, cobradaEm: number, devolvidaEm: number, cobrado: number, devolvido: number, frequencia: number, devolvivel: boolean }>} */
  const resultado = {};
  for (const r of Object.values(porTipo)) {
    const freq = r.cobradaEm > 0 ? r.devolvidaEm / r.cobradaEm : 0;
    resultado[r.tipo] = {
      ...r,
      frequencia: freq,
      // Metade como corte: com poucos pedidos a frequência é grosseira, e
      // "volta na maioria das vezes" já basta pra dizer que a tarifa é
      // devolvível. Tarifa cobrada uma vez só e nunca devolvida fica como
      // não-devolvível — sem amostra, não acuso a Amazon de nada.
      devolvivel: freq >= 0.5,
    };
  }
  return resultado;
}

/**
 * Confere um pedido devolvido contra o que a própria conta mostra ser o
 * normal. Devolve os números da conta e um veredito.
 * @param {PedidoDevolvido} p
 * @param {Record<string, any>} tarifas
 * @param {number} retencaoEsperadaPct
 * @param {number} tetoRetencaoItem
 */
export function conferirPedido(p, tarifas, retencaoEsperadaPct, tetoRetencaoItem) {
  const venda = p.venda || {};
  const estorno = p.estorno || {};
  const reembolsoCliente = (estorno.principal || 0) + (estorno.frete || 0) + (estorno.imposto || 0);

  // Estorno parcial devolve tarifa proporcional. Sem a venda original no
  // período (estorno de venda mais antiga que a janela) não há proporção
  // possível — e aí a tela diz isso, em vez de fingir uma conta.
  const temVenda = (venda.principal || 0) > 0;
  const fracao = temVenda ? Math.min(1, (estorno.principal || 0) / venda.principal) : null;

  /** @type {Array<{ tipo: string, cobrado: number, esperado: number, devolvido: number, retido: number, retidoPct: number | null, devolvivel: boolean, naoVoltou: boolean }>} */
  const linhas = [];
  let retidoDevolvivel = 0;
  let esperadoDevolvivel = 0;

  const tipos = new Set([...Object.keys(venda.taxas || {}), ...Object.keys(estorno.taxas || {})]);
  for (const tipo of tipos) {
    const cobrado = (venda.taxas || {})[tipo] || 0;
    const devolvido = (estorno.taxas || {})[tipo] || 0;
    const info = tarifas[tipo] || { devolvivel: devolvido > 0, frequencia: devolvido > 0 ? 1 : 0 };
    // O esperado é o proporcional ao que foi estornado, não o valor cheio:
    // num estorno de metade do pedido, voltar metade da comissão está certo.
    const esperado = fracao == null ? devolvido : cobrado * fracao;
    const retido = esperado - devolvido;
    linhas.push({
      tipo, cobrado, esperado, devolvido, retido,
      retidoPct: esperado > 0 ? retido / esperado : null,
      devolvivel: !!info.devolvivel,
      // "Não voltou nada, mas nesta conta essa tarifa costuma voltar" é o
      // achado mais forte da tela: é dinheiro na mesa, apontado pelo padrão
      // da própria conta.
      naoVoltou: !!info.devolvivel && cobrado > 0 && devolvido === 0,
    });
    if (info.devolvivel) {
      retidoDevolvivel += retido;
      esperadoDevolvivel += esperado;
    }
  }
  linhas.sort((a, b) => b.retido - a.retido);

  const retidoPctDevolvivel = esperadoDevolvivel > 0 ? retidoDevolvivel / esperadoDevolvivel : null;
  const unidades = estorno.unidades || 1;
  // Teto de retenção: o menor entre "percentual esperado" e "teto por item".
  const tetoPercentual = esperadoDevolvivel * (retencaoEsperadaPct / 100);
  const tetoAbsoluto = tetoRetencaoItem * unidades;
  const retidoEsperadoMax = Math.min(tetoPercentual, tetoAbsoluto);
  const excesso = retidoDevolvivel - retidoEsperadoMax;

  const reembolsouDemais = temVenda && estorno.principal > venda.principal * 1.01;
  const nenhumaVoltou = esperadoDevolvivel > 0 && retidoDevolvivel >= esperadoDevolvivel * 0.999;
  const tarifasNaoVoltaram = linhas.filter((l) => l.naoVoltou);

  /** @type {'sem_venda' | 'reembolso_maior' | 'nada_devolvido' | 'retencao_alta' | 'confere'} */
  let veredito;
  if (!temVenda) veredito = 'sem_venda';
  else if (reembolsouDemais) veredito = 'reembolso_maior';
  else if (nenhumaVoltou) veredito = 'nada_devolvido';
  // Centavo de arredondamento não é divergência: a Amazon arredonda por item
  // e a nossa proporção é calculada sobre o total do pedido.
  else if (excesso > 0.01) veredito = 'retencao_alta';
  else veredito = 'confere';

  return {
    reembolsoCliente,
    fracao,
    temVenda,
    linhas,
    retidoDevolvivel,
    esperadoDevolvivel,
    retidoPctDevolvivel,
    retidoEsperadoMax,
    excesso,
    unidades,
    tarifasNaoVoltaram,
    veredito,
    // "Dinheiro na mesa": o que, pela própria conta, deveria ter voltado e
    // não voltou. É o número que responde "estou perdendo dinheiro?".
    naMesa: Math.max(0, excesso),
  };
}

/** @type {Record<string, { tom: 'success' | 'warning' | 'danger' | 'neutral', rotulo: string }>} */
const DEVOL_VEREDITO = {
  confere: { tom: 'success', rotulo: 'Confere' },
  retencao_alta: { tom: 'danger', rotulo: 'Reteve a mais' },
  nada_devolvido: { tom: 'danger', rotulo: 'Nada devolvido' },
  reembolso_maior: { tom: 'danger', rotulo: 'Reembolso > venda' },
  sem_venda: { tom: 'neutral', rotulo: 'Venda fora do período' },
};

/** Junta a conferência de todos os pedidos num resumo só. */
function resumoConferencia() {
  const d = estado.devolucoes;
  const tarifas = classificarTarifas(d.pedidos);
  const linhas = d.pedidos.map((p) => ({
    pedido: p,
    c: conferirPedido(p, tarifas, estado.retencaoEsperadaPct, estado.tetoRetencaoItem),
  }));
  const reembolsado = linhas.reduce((s, l) => s + l.c.reembolsoCliente, 0);
  const retido = linhas.reduce((s, l) => s + l.c.retidoDevolvivel, 0);
  const naMesa = linhas.reduce((s, l) => s + l.c.naMesa, 0);
  const divergentes = linhas.filter((l) => l.c.veredito !== 'confere' && l.c.veredito !== 'sem_venda').length;
  const semVenda = linhas.filter((l) => l.c.veredito === 'sem_venda').length;
  const moeda = (d.pedidos[0] && d.pedidos[0].moeda) || null;
  return { tarifas, linhas, reembolsado, retido, naMesa, divergentes, semVenda, moeda };
}

// ── Chamadas ──────────────────────────────────────────────────────────

async function buscarStatus() {
  try {
    const r = await amazonApiFetch('/api/ml-status?provider=amazon', 10000);
    estado.status = r.error ? { connected: false, error: r.error } : r;
  } catch (e) {
    estado.status = { connected: false, error: e instanceof Error ? e.message : String(e) };
  }
  desenhar();
  if (estado.status && estado.status.connected) {
    buscarDevolucoes(true);
    buscarCancelamentos();
  }
}

/** @param {boolean} [reiniciar] */
async function buscarDevolucoes(reiniciar) {
  const d = estado.devolucoes;
  if (d.carregando) return;
  if (reiniciar) {
    d.pedidos = [];
    d.nextToken = null;
    d.cortado = false;
    d.paginas = 0;
  }
  d.carregando = true;
  d.erro = null;
  d.carregouUmaVez = true;
  desenhar();

  try {
    for (let fatia = 0; fatia < DEVOL_MAX_FATIAS; fatia++) {
      const params = new URLSearchParams({ provider: 'amazon', action: 'devolucoes', dias: String(estado.dias) });
      if (d.nextToken) params.set('nextToken', d.nextToken);
      const dados = await amazonApiFetch(`/api/ml-status?${params.toString()}`, 60000);
      if (dados.error) throw new Error(dados.error);

      // Pedido pode aparecer em mais de uma fatia (venda numa página, estorno
      // noutra): mescla por id em vez de concatenar, senão o mesmo pedido
      // entraria duas vezes e dobraria o total.
      const porId = new Map(d.pedidos.map((p) => [p.pedido, p]));
      for (const novo of dados.pedidos || []) {
        const antigo = porId.get(novo.pedido);
        if (!antigo) { porId.set(novo.pedido, novo); continue; }
        porId.set(novo.pedido, mesclarPedido(antigo, novo));
      }
      d.pedidos = [...porId.values()];
      if (dados.soltos) d.soltos = mesclarSoltos(d.soltos, dados.soltos);
      d.paginas += dados.paginas || 0;
      d.nextToken = dados.nextToken || null;
      d.cortado = !!dados.cortado;
      desenhar();
      if (!d.cortado) break;
    }
  } catch (e) {
    d.erro = e instanceof Error ? e.message : String(e);
  } finally {
    d.carregando = false;
    desenhar();
  }
}

/** Soma os dois lados de um pedido que veio repartido entre fatias. */
/** @param {any} a @param {any} b */
function mesclarPedido(a, b) {
  /** @param {any} x @param {any} y */
  const somarLado = (x, y) => {
    const r = { ...x };
    r.principal = (x.principal || 0) + (y.principal || 0);
    r.frete = (x.frete || 0) + (y.frete || 0);
    r.imposto = (x.imposto || 0) + (y.imposto || 0);
    r.taxaTotal = (x.taxaTotal || 0) + (y.taxaTotal || 0);
    r.unidades = (x.unidades || 0) + (y.unidades || 0);
    r.taxas = { ...x.taxas };
    for (const [t, v] of Object.entries(y.taxas || {})) r.taxas[t] = (r.taxas[t] || 0) + v;
    r.outros = { ...x.outros };
    for (const [t, v] of Object.entries(y.outros || {})) r.outros[t] = (r.outros[t] || 0) + v;
    r.itens = { ...x.itens };
    for (const [sku, it] of Object.entries(y.itens || {})) {
      const j = /** @type {any} */ (it);
      r.itens[sku] = r.itens[sku]
        ? { sku, unidades: r.itens[sku].unidades + j.unidades, principal: r.itens[sku].principal + j.principal }
        : j;
    }
    return r;
  };
  return {
    ...a,
    dataVenda: a.dataVenda || b.dataVenda,
    dataEstorno: a.dataEstorno || b.dataEstorno,
    moeda: a.moeda || b.moeda,
    venda: somarLado(a.venda || {}, b.venda || {}),
    estorno: somarLado(a.estorno || {}, b.estorno || {}),
    ajustes: [...(a.ajustes || []), ...(b.ajustes || [])],
    taxasServico: [...(a.taxasServico || []), ...(b.taxasServico || [])],
  };
}

/** @param {any} a @param {any} b */
function mesclarSoltos(a, b) {
  if (!a) return b;
  if (!b) return a;
  return { pedido: '__soltos', ajustes: [...(a.ajustes || []), ...(b.ajustes || [])], taxasServico: [...(a.taxasServico || []), ...(b.taxasServico || [])] };
}

async function buscarCancelamentos() {
  const c = estado.cancelamentos;
  if (c.carregando) return;
  c.carregando = true;
  c.erro = null;
  c.carregouUmaVez = true;
  desenhar();
  try {
    const dados = await amazonApiFetch(`/api/ml-status?provider=amazon&action=cancelamentos&dias=${estado.dias}`, 45000);
    if (dados.error) throw new Error(dados.error);
    c.pedidos = dados.pedidos || [];
  } catch (e) {
    c.erro = e instanceof Error ? e.message : String(e);
  } finally {
    c.carregando = false;
    desenhar();
  }
}

/** @param {'fba' | 'mfn'} tipo @param {boolean} [novo] */
async function buscarRelatorio(tipo, novo) {
  const r0 = estado.relatorios[tipo];
  if (r0.carregando) return;
  r0.carregando = true;
  r0.erro = null;
  desenhar();
  try {
    const params = new URLSearchParams({ provider: 'amazon', action: 'devolucoes-relatorio', tipo, dias: String(Math.min(estado.dias, 60)) });
    if (novo) params.set('novo', '1');
    const dados = await amazonApiFetch(`/api/ml-status?${params.toString()}`, 60000);
    if (dados.error) throw new Error(dados.error);
    r0.status = dados.status || null;
    r0.pronto = !!dados.pronto;
    r0.geradoEm = dados.geradoEm || null;
    if (Array.isArray(dados.itens)) r0.itens = dados.itens;
  } catch (e) {
    r0.erro = e instanceof Error ? e.message : String(e);
  } finally {
    r0.carregando = false;
    desenhar();
  }
}

// ── Tela ──────────────────────────────────────────────────────────────

/** @param {string} rotulo @param {string} valor @param {string} [cor] @param {string} [nota] */
function cartaoNumero(rotulo, valor, cor, nota) {
  return Card({ compact: true, children: [
    h('div', { className: 'amd-cartao-rotulo' }, rotulo),
    h('div', { className: 'amd-cartao-valor', style: cor ? { color: cor } : undefined }, valor),
    nota && h('p', { className: 'amd-cartao-nota' }, nota),
  ] });
}

function blocoPremissas() {
  const campoPct = Input({
    label: 'Retenção esperada da comissão (%)',
    type: 'text',
    value: num(estado.retencaoEsperadaPct),
    attrs: { inputmode: 'decimal' },
    on: { change: (e) => {
      const v = Number(String(/** @type {HTMLInputElement} */ (e.target).value).replace(',', '.'));
      if (Number.isFinite(v) && v >= 0 && v < 100) { estado.retencaoEsperadaPct = v; desenhar(); }
    } },
  });
  const campoTeto = Input({
    label: 'Teto de retenção por item (R$)',
    type: 'text',
    value: num(estado.tetoRetencaoItem),
    attrs: { inputmode: 'decimal' },
    on: { change: (e) => {
      const v = Number(String(/** @type {HTMLInputElement} */ (e.target).value).replace(',', '.'));
      if (Number.isFinite(v) && v >= 0) { estado.tetoRetencaoItem = v; desenhar(); }
    } },
  });
  return h('details', { className: 'amd-detalhe' },
    h('summary', {}, 'Ajustar a regra de retenção usada na conferência'),
    h('div', { className: 'amd-detalhe-corpo' },
      Alert({ tone: 'info', title: 'Estes dois números são premissa sua, não regra confirmada da Amazon', children:
        'A Amazon não publica a regra de retenção na documentação da API. As fontes que encontrei (blogs de e-commerce, não documentação oficial) falam em 20% da comissão, limitado a R$ 10 por item — é o padrão que deixei aqui. Todo o resto da tela sai dos valores reais da sua conta; só este limite é suposição. Se você souber a regra do seu contrato, mude aqui.' }),
      h('div', { className: 'amd-premissas' }, campoPct, campoTeto)));
}

function blocoResumo() {
  const d = estado.devolucoes;
  if (d.erro) {
    return Card({ eyebrow: 'Amazon · devoluções', children: h('div', {},
      Alert({ tone: 'danger', title: 'Erro ao conferir as devoluções', children: d.erro }),
      Button({ variant: 'outline', size: 'sm', children: 'Tentar de novo', on: { click: () => buscarDevolucoes(true) } })) });
  }
  if (!d.carregouUmaVez || (d.carregando && !d.pedidos.length)) {
    return Card({ eyebrow: 'Amazon · devoluções', children: h('p', { className: 'amd-muted' }, 'Lendo os eventos financeiros da Amazon e conferindo os estornos…') });
  }
  if (!d.pedidos.length) {
    return Card({
      eyebrow: 'Amazon · devoluções',
      title: 'Nenhuma devolução no período',
      children: EmptyState({ icon: 'check', title: `Nenhum estorno nos últimos ${estado.dias} dias`, children: 'Nada para conferir — nenhum pedido teve dinheiro devolvido nesse período.' }),
    });
  }

  const r = resumoConferencia();
  const cancel = estado.cancelamentos;

  return Card({
    eyebrow: 'Amazon · devoluções',
    title: `Conferência das devoluções (${estado.dias} dias)`,
    children: [
      h('div', { className: 'amd-numeros' },
        cartaoNumero('Devoluções', String(d.pedidos.length), undefined, d.cortado ? 'ainda lendo o período' : undefined),
        cartaoNumero('Cancelamentos', cancel.carregando ? '…' : String(cancel.pedidos.length), undefined, 'sem dinheiro movimentado'),
        cartaoNumero('Reembolsado ao cliente', dinheiro(r.reembolsado, r.moeda)),
        cartaoNumero('Retido pela Amazon', dinheiro(r.retido, r.moeda), r.retido > 0 ? 'var(--warning)' : undefined, 'das tarifas que costumam voltar'),
        cartaoNumero('Dinheiro na mesa', dinheiro(r.naMesa, r.moeda), r.naMesa > 0.01 ? 'var(--danger)' : 'var(--success)', 'retido acima do esperado'),
        cartaoNumero('A conferir', `${r.divergentes} de ${d.pedidos.length}`, r.divergentes > 0 ? 'var(--danger)' : 'var(--success)')),
      r.semVenda > 0 && h('p', { className: 'amd-nota' },
        `${r.semVenda} estorno(s) são de vendas anteriores a esse período — dá pra ver o valor devolvido, mas não dá pra conferir contra a venda original sem aumentar a janela.`),
      d.cortado && h('p', { className: 'amd-nota is-alerta' },
        'Ainda faltam eventos do período. A leitura continua sozinha; se parar antes de terminar, use "Continuar lendo" abaixo.'),
      blocoPremissas(),
    ],
  });
}

function blocoConferencia() {
  const d = estado.devolucoes;
  if (!d.pedidos.length) return null;
  const r = resumoConferencia();

  // Pior primeiro: quem tem mais dinheiro na mesa aparece no topo, que é a
  // ordem útil pra abrir caso na Amazon.
  const ordenado = [...r.linhas].sort((a, b) => {
    if (b.c.naMesa !== a.c.naMesa) return b.c.naMesa - a.c.naMesa;
    return b.c.retidoDevolvivel - a.c.retidoDevolvivel;
  });

  return Card({
    eyebrow: 'Amazon · conferência',
    title: 'Pedido a pedido: o que a Amazon cobrou, devolveu e reteve',
    children: [
      h('p', { className: 'amd-muted' },
        'Clique num pedido para ver o detalhamento tarifa por tarifa. A coluna "Retido" é o que a Amazon ficou das tarifas que, nesta sua conta, costumam voltar no estorno.'),
      DataTable({
        columns: [
          { key: 'pedido', label: 'Pedido', primary: true },
          { key: 'data', label: 'Estorno' },
          { key: 'reembolso', label: 'Devolvido ao cliente', align: 'right' },
          { key: 'retido', label: 'Retido pela Amazon', align: 'right' },
          { key: 'namesa', label: 'Na mesa', align: 'right' },
          { key: 'veredito', label: 'Conferência' },
        ],
        rows: ordenado.map(({ pedido: p, c }) => {
          const v = DEVOL_VEREDITO[c.veredito];
          return {
            pedido: h('button', {
              className: 'amd-link',
              attrs: { type: 'button', 'aria-label': `Ver o detalhamento do pedido ${p.pedido}` },
              on: { click: () => { estado.detalhePedido = p.pedido; desenhar(); } },
            }, p.pedido),
            data: dataCurta(p.dataEstorno),
            reembolso: dinheiro(c.reembolsoCliente, p.moeda),
            retido: h('span', {},
              dinheiro(c.retidoDevolvivel, p.moeda),
              c.retidoPctDevolvivel != null && h('span', { className: 'amd-sub' }, pct(c.retidoPctDevolvivel))),
            namesa: c.naMesa > 0.01
              ? h('span', { className: 'amd-namesa' }, dinheiro(c.naMesa, p.moeda))
              : '—',
            veredito: Badge({ tone: v.tom, children: v.rotulo }),
          };
        }),
      }),
      d.cortado && Button({ variant: 'outline', size: 'sm', children: 'Continuar lendo o período', disabled: d.carregando, on: { click: () => buscarDevolucoes(false) } }),
    ],
  });
}

function blocoTarifas() {
  const d = estado.devolucoes;
  if (!d.pedidos.length) return null;
  const tarifas = Object.values(classificarTarifas(d.pedidos));
  if (!tarifas.length) return null;
  tarifas.sort((a, b) => b.cobrado - a.cobrado);
  const moeda = (d.pedidos[0] && d.pedidos[0].moeda) || null;

  return Card({
    eyebrow: 'Amazon · tarifas',
    title: 'Quais tarifas voltam no estorno, nesta sua conta',
    children: [
      h('p', { className: 'amd-muted' },
        'A Amazon não documenta quais tarifas são devolvidas. Esta tabela mede isso nos seus próprios estornos: é ela que define o que a conferência acima espera de volta.'),
      DataTable({
        columns: [
          { key: 'tarifa', label: 'Tarifa', primary: true },
          { key: 'freq', label: 'Voltou em', align: 'right' },
          { key: 'cobrado', label: 'Cobrado nas vendas', align: 'right' },
          { key: 'devolvido', label: 'Devolvido nos estornos', align: 'right' },
          { key: 'classe', label: 'Tratada como' },
        ],
        rows: tarifas.map((t) => ({
          tarifa: h('span', {}, rotuloTarifa(t.tipo), t.tipo !== rotuloTarifa(t.tipo) && h('span', { className: 'amd-sub' }, t.tipo)),
          freq: `${t.devolvidaEm} de ${t.cobradaEm}`,
          cobrado: dinheiro(t.cobrado, moeda),
          devolvido: dinheiro(t.devolvido, moeda),
          classe: t.devolvivel
            ? Badge({ tone: 'success', children: 'Devolvível' })
            : Badge({ tone: 'neutral', children: 'Não volta' }),
        })),
      }),
    ],
  });
}

/** @param {'fba' | 'mfn'} tipo */
function blocoRelatorio(tipo) {
  const r = estado.relatorios[tipo];
  const titulo = tipo === 'fba' ? 'Motivos das devoluções FBA' : 'Motivos das devoluções de envio próprio';
  const explicacao = tipo === 'fba'
    ? 'Itens que voltaram para um centro de distribuição da Amazon, com o motivo e o estado em que chegaram.'
    : 'Devoluções de pedidos que você mesmo enviou — esta é a fonte que diz quem paga o frete da volta.';

  if (r.erro) {
    return Card({ eyebrow: 'Amazon · motivos', title: titulo, children: h('div', {},
      Alert({ tone: 'danger', title: 'Erro no relatório', children: r.erro }),
      Button({ variant: 'outline', size: 'sm', children: 'Pedir de novo', disabled: r.carregando, on: { click: () => buscarRelatorio(tipo, true) } })) });
  }

  if (!r.pronto) {
    const esperando = r.status === 'IN_QUEUE' || r.status === 'IN_PROGRESS';
    return Card({ eyebrow: 'Amazon · motivos', title: titulo, children: h('div', {},
      h('p', { className: 'amd-muted' }, explicacao),
      esperando
        ? h('div', {},
            h('p', { className: 'amd-muted' }, 'A Amazon está gerando o relatório. Costuma levar de alguns segundos a poucos minutos.'),
            Button({ variant: 'outline', size: 'sm', children: 'Verificar se ficou pronto', disabled: r.carregando, on: { click: () => buscarRelatorio(tipo) } }))
        : Button({ variant: 'primary', size: 'sm', children: 'Pedir o relatório à Amazon', disabled: r.carregando, on: { click: () => buscarRelatorio(tipo, true) } })) });
  }

  if (!r.itens.length) {
    return Card({ eyebrow: 'Amazon · motivos', title: titulo, children: h('div', {},
      EmptyState({ icon: 'check', title: 'Nenhuma devolução nesse canal', children: explicacao }),
      Button({ variant: 'outline', size: 'sm', children: 'Atualizar', disabled: r.carregando, on: { click: () => buscarRelatorio(tipo, true) } })) });
  }

  // Ranking de motivos: é o que mostra ONDE está o problema, em vez de só
  // quanto ele custou.
  /** @type {Record<string, number>} */
  const porMotivo = {};
  /** @type {Record<string, number>} */
  const porFrete = {};
  for (const it of r.itens) {
    const m = it.motivo || 'Sem motivo informado';
    porMotivo[m] = (porMotivo[m] || 0) + (it.quantidade || 1);
    if (it.fretePagoPor) {
      const q = AMZ_FRETE_PAGO_POR[it.fretePagoPor] || it.fretePagoPor;
      porFrete[q] = (porFrete[q] || 0) + (it.quantidade || 1);
    }
  }
  const motivos = Object.entries(porMotivo).sort((a, b) => b[1] - a[1]);
  const maiorMotivo = motivos.length ? motivos[0][1] : 1;
  const fretes = Object.entries(porFrete).sort((a, b) => b[1] - a[1]);
  const custoFrete = r.itens.reduce((s, it) => s + (it.freteCusto || 0), 0);

  return Card({
    eyebrow: 'Amazon · motivos',
    title: titulo,
    children: [
      h('p', { className: 'amd-muted' }, explicacao + (r.geradoEm ? ` Relatório gerado em ${dataCurta(r.geradoEm)}.` : '')),
      h('div', { className: 'amd-motivos' }, motivos.map(([motivo, qtd]) => h('div', { className: 'amd-motivo' },
        h('span', { className: 'amd-motivo-nome' }, motivo, h('span', { className: 'amd-sub' }, `${qtd} item(ns)`)),
        h('div', { className: 'amd-motivo-trilha' },
          h('div', { className: 'amd-motivo-barra', style: { width: Math.max(2, Math.round((qtd / maiorMotivo) * 100)) + '%' } }))))),
      fretes.length > 0 && h('div', { className: 'amd-frete' },
        h('h4', {}, 'Quem pagou o frete da devolução'),
        h('div', { className: 'amd-frete-lista' }, fretes.map(([quem, qtd]) =>
          h('span', { className: 'amd-frete-item' }, Badge({ tone: quem === 'Você' ? 'danger' : 'neutral', children: quem }), `${qtd} item(ns)`))),
        custoFrete > 0 && h('p', { className: 'amd-nota' }, `Custo total das etiquetas de devolução no período: ${dinheiro(custoFrete, 'BRL')}.`)),
      DataTable({
        columns: [
          { key: 'data', label: 'Data' },
          { key: 'produto', label: 'Produto', primary: true },
          { key: 'qtd', label: 'Qtd', align: 'right' },
          { key: 'motivo', label: 'Motivo' },
          { key: 'estado', label: 'Estado / resolução' },
          { key: 'frete', label: 'Frete pago por' },
        ],
        rows: r.itens.map((it) => ({
          data: dataCurta(it.data),
          produto: h('span', {}, it.nome || it.sku || it.pedido, h('span', { className: 'amd-sub' }, [it.sku, it.pedido].filter(Boolean).join(' · '))),
          qtd: String(it.quantidade || 1),
          motivo: it.motivo || '—',
          estado: it.estado || it.status || '—',
          frete: it.fretePagoPor ? (AMZ_FRETE_PAGO_POR[it.fretePagoPor] || it.fretePagoPor) : '—',
        })),
      }),
      Button({ variant: 'outline', size: 'sm', children: 'Atualizar relatório', disabled: r.carregando, on: { click: () => buscarRelatorio(tipo, true) } }),
    ],
  });
}

function blocoCancelamentos() {
  const c = estado.cancelamentos;
  if (c.erro) {
    return Card({ eyebrow: 'Amazon · cancelamentos', children: h('div', {},
      Alert({ tone: 'danger', title: 'Erro ao buscar cancelamentos', children: c.erro }),
      Button({ variant: 'outline', size: 'sm', children: 'Tentar de novo', on: { click: () => buscarCancelamentos() } })) });
  }
  if (!c.carregouUmaVez || c.carregando) {
    return Card({ eyebrow: 'Amazon · cancelamentos', children: h('p', { className: 'amd-muted' }, 'Buscando cancelamentos…') });
  }
  if (!c.pedidos.length) {
    return Card({ eyebrow: 'Amazon · cancelamentos', title: 'Cancelamentos', children:
      EmptyState({ icon: 'check', title: `Nenhum cancelamento nos últimos ${estado.dias} dias`, children: 'Pedido cancelado antes do envio não movimenta dinheiro — por isso ele fica separado das devoluções.' }) });
  }
  const total = c.pedidos.reduce((s, p) => s + (p.total || 0), 0);
  return Card({
    eyebrow: 'Amazon · cancelamentos',
    title: `Cancelamentos (${estado.dias} dias)`,
    children: [
      h('p', { className: 'amd-muted' },
        'Cancelamento normalmente acontece antes do envio: nada foi cobrado nem estornado, então não entra na conferência de tarifas acima. Fica aqui para você ver o volume e o valor que deixou de vender.'),
      h('div', { className: 'amd-numeros' },
        cartaoNumero('Pedidos cancelados', String(c.pedidos.length)),
        cartaoNumero('Valor que deixou de vender', dinheiro(total, c.pedidos[0] && c.pedidos[0].moeda))),
      DataTable({
        columns: [
          { key: 'pedido', label: 'Pedido', primary: true },
          { key: 'data', label: 'Data' },
          { key: 'canal', label: 'Envio' },
          { key: 'total', label: 'Valor', align: 'right' },
        ],
        rows: c.pedidos.map((p) => ({
          pedido: p.pedido,
          data: dataCurta(p.data),
          canal: p.canal === 'AFN' ? 'FBA' : p.canal === 'MFN' ? 'Você' : (p.canal || '—'),
          total: dinheiro(p.total, p.moeda),
        })),
      }),
    ],
  });
}

function modalDetalhe() {
  const id = estado.detalhePedido;
  if (!id) return null;
  const p = estado.devolucoes.pedidos.find((x) => x.pedido === id);
  if (!p) return null;
  const tarifas = classificarTarifas(estado.devolucoes.pedidos);
  const c = conferirPedido(p, tarifas, estado.retencaoEsperadaPct, estado.tetoRetencaoItem);
  const fechar = () => { estado.detalhePedido = null; desenhar(); };
  const v = DEVOL_VEREDITO[c.veredito];

  /** @param {string} label @param {string | Node} valor @param {{ forte?: boolean, total?: boolean, cor?: string }} [opts] */
  const linha = (label, valor, opts = {}) => h('div', { className: 'amd-linha' + (opts.total ? ' is-total' : '') },
    h('span', { className: opts.forte ? 'amd-linha-forte' : undefined }, label),
    h('span', { className: 'amd-linha-valor' + (opts.forte ? ' is-forte' : ''), style: opts.cor ? { color: opts.cor } : undefined }, valor));

  const cartao = h('div', { className: 'modal-card', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'amd-detalhe-titulo' } },
    h('div', { className: 'modal-header' },
      h('h3', { attrs: { id: 'amd-detalhe-titulo' } }, 'Devolução · ' + p.pedido),
      h('button', { className: 'modal-close-btn', attrs: { type: 'button', 'aria-label': 'Fechar' }, on: { click: fechar } }, '×')),
    h('p', { className: 'amd-modal-topo' },
      Badge({ tone: v.tom, children: v.rotulo }),
      c.fracao != null && c.fracao < 0.99 && h('span', { className: 'amd-sub' }, `estorno parcial: ${pct(c.fracao)} do pedido`)),

    h('div', { className: 'amd-modal-bloco' },
      h('h4', {}, 'O que aconteceu com o dinheiro'),
      linha('Venda original (produto)', dinheiro(p.venda.principal, p.moeda)),
      p.venda.frete > 0 && linha('Frete cobrado do cliente', dinheiro(p.venda.frete, p.moeda)),
      linha('Devolvido ao cliente', dinheiro(c.reembolsoCliente, p.moeda), { forte: true, total: true, cor: 'var(--danger)' })),

    h('div', { className: 'amd-modal-bloco' },
      h('h4', {}, 'Tarifa por tarifa'),
      h('p', { className: 'amd-muted' }, '"Esperado" é a tarifa cobrada na venda, proporcional ao que foi estornado.'),
      ...c.linhas.map((l) => h('div', { className: 'amd-tarifa' + (l.naoVoltou ? ' is-alerta' : '') },
        h('span', { className: 'amd-tarifa-nome' },
          rotuloTarifa(l.tipo),
          !l.devolvivel && h('span', { className: 'amd-sub' }, 'não costuma voltar nesta conta'),
          l.naoVoltou && h('span', { className: 'amd-sub is-alerta' }, 'costuma voltar, mas não voltou aqui')),
        h('span', { className: 'amd-tarifa-nums' },
          h('span', {}, 'cobrado ' + dinheiro(l.cobrado, p.moeda)),
          h('span', {}, 'esperado ' + dinheiro(l.esperado, p.moeda)),
          h('span', {}, 'voltou ' + dinheiro(l.devolvido, p.moeda)),
          h('span', { className: l.retido > 0.01 ? 'amd-namesa' : undefined }, 'retido ' + dinheiro(l.retido, p.moeda))))),
      linha('Retido das tarifas devolvíveis', dinheiro(c.retidoDevolvivel, p.moeda), { forte: true, total: true }),
      linha(`Máximo esperado (${num(estado.retencaoEsperadaPct)}% ou R$ ${num(estado.tetoRetencaoItem)} × ${c.unidades} item)`, dinheiro(c.retidoEsperadoMax, p.moeda)),
      linha('Diferença', (c.excesso > 0.01 ? '+ ' : '') + dinheiro(c.excesso, p.moeda),
        { forte: true, total: true, cor: c.excesso > 0.01 ? 'var(--danger)' : 'var(--success)' })),

    p.taxasServico.length > 0 && h('div', { className: 'amd-modal-bloco' },
      h('h4', {}, 'Outras tarifas cobradas neste pedido'),
      ...p.taxasServico.map((t) => linha(t.motivo || t.descricao || 'Tarifa de serviço', dinheiro(t.total, t.moeda)))),

    c.veredito === 'sem_venda' && Alert({ tone: 'warning', title: 'Venda original fora do período lido', children:
      'O estorno apareceu, mas a venda é mais antiga que a janela consultada — sem ela não dá pra saber quanto a Amazon tinha cobrado, e portanto não dá pra conferir. Aumente o período para incluir a data da venda.' }),
    c.veredito === 'reembolso_maior' && Alert({ tone: 'danger', title: 'O estorno foi maior que a venda', children:
      'O valor devolvido ao cliente passou do que ele pagou pelo produto. Isso pode ser um estorno em duplicidade, um ajuste manual ou uma cortesia lançada no mesmo pedido — vale abrir caso no Seller Central com este número de pedido.' }),
    c.tarifasNaoVoltaram.length > 0 && Alert({ tone: 'danger', title: 'Tarifa que costuma voltar e não voltou', children:
      `Nesta conta, ${c.tarifasNaoVoltaram.map((l) => rotuloTarifa(l.tipo)).join(', ')} volta na maioria dos estornos, mas neste pedido não voltou nada. Some ${dinheiro(c.tarifasNaoVoltaram.reduce((s, l) => s + l.esperado, 0), p.moeda)}.` }),

    h('p', { className: 'amd-modal-rodape' },
      'Todos os valores vêm dos eventos financeiros da própria Amazon (Finances API). O limite de retenção usado na comparação é o que está em "Ajustar a regra de retenção".'));

  const fundo = h('div', { className: 'modal-overlay', attrs: { id: 'amd-detalhe' } }, cartao);
  fundo.addEventListener('click', (e) => { if (e.target === fundo) fechar(); });
  return fundo;
}

function seletorPeriodo() {
  return h('div', { className: 'amd-periodo' },
    h('span', {}, 'Período:'),
    ...[30, 60, 90].map((d) => Button({
      variant: estado.dias === d ? 'primary' : 'outline',
      size: 'sm',
      children: `${d} dias`,
      on: { click: () => {
        if (estado.dias === d) return;
        estado.dias = d;
        buscarDevolucoes(true);
        buscarCancelamentos();
      } },
    })));
}

function tela() {
  const s = estado.status;
  if (!s) return Card({ eyebrow: 'Amazon', children: h('p', { className: 'amd-muted' }, 'Verificando a conexão com a Amazon…') });
  if (!s.connected) {
    return Card({
      eyebrow: 'Amazon',
      title: 'Conecte a Amazon para ver as devoluções',
      children: EmptyState({
        icon: 'link',
        title: s.motivo === 'expirado' ? 'A autorização da Amazon expirou' : 'Amazon não conectada',
        children: 'Vá em Configurações e conecte a conta da Amazon. Esta tela lê os eventos financeiros e os relatórios de devolução da sua conta de vendedor.',
      }),
    });
  }
  return h('div', { className: 'amd-grid' },
    seletorPeriodo(),
    blocoResumo(),
    blocoConferencia(),
    blocoTarifas(),
    blocoRelatorio('fba'),
    blocoRelatorio('mfn'),
    blocoCancelamentos(),
    modalDetalhe());
}

function desenhar() {
  const raiz = document.getElementById('amazon-devolucoes-raiz');
  if (!raiz) return;
  try {
    raiz.replaceChildren(tela());
  } catch (e) {
    console.error('[Impoclick] falha ao desenhar as devoluções da Amazon:', e);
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
    await buscarStatus();
  }
}

document.addEventListener('impoclick:tela', (e) => {
  const d = /** @type {CustomEvent<{ id: string }>} */ (e).detail;
  if (d && d.id === 'view-amazon-devolucoes') abrir();
});

document.addEventListener('click', (e) => {
  const alvo = e.target;
  if (alvo instanceof Element && alvo.closest('[data-view="view-amazon-devolucoes"]')) setTimeout(abrir, 0);
});
