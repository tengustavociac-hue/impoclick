// @ts-check
/**
 * Monitoramento de devoluções e cancelamentos do Mercado Livre.
 *
 * Mesma ideia da tela da Amazon, mas o que dá pra PROVAR aqui é diferente, e
 * a tela é honesta sobre isso.
 *
 * Na Amazon, os eventos financeiros trazem a venda e o estorno lado a lado,
 * então dá pra conferir tarifa por tarifa se o desconto veio certo. No
 * Mercado Livre não: o pedido mostra o que foi cobrado e o que foi estornado
 * ao comprador, mas o CRÉDITO da comissão não aparece no pedido — ele cai no
 * relatório de faturamento, que é outra integração. Então aqui a tela não
 * finge conferir a comissão: ela mostra o valor envolvido e diz claramente
 * que é número a conferir, não perda comprovada.
 *
 * O que ela PROVA, com campo documentado da API:
 *   - estorno feito sem o produto ter voltado   (o pior caso, e é verificável)
 *   - dinheiro ainda retido pelo ML             (status_money = retained)
 *   - estorno maior que o valor pago
 *   - produto que voltou inservível             (laudo da triagem)
 *   - a favor de quem o ML decidiu              (benefited)
 *   - quanto do frete da volta saiu de você     (/shipments/{id}/costs)
 */
import { Card, Badge, Button, Alert, EmptyState, DataTable, h } from './design-system/components/index.js';

/** @typedef {{ claimId: number, pedidoId: string | null, tipo: string, etapa: string, status: string, abertaEm: string | null, atualizadaEm: string | null, parcial: boolean, quantidadeReclamada: number | null, motivoId: string | null, motivoTexto: string | null, motivoTipo: string | null, resolucao: any, devolucao: any, dinheiro: { pago: number | null, estornado: number | null, comissao: number | null, frete: number | null, moeda: string | null }, itens: any[] }} ClaimMl */

const estado = {
  /** @type {{ connected: boolean, motivo?: string, error?: string } | null} */
  status: null,
  dias: 30,
  carregando: false,
  carregouUmaVez: false,
  /** @type {ClaimMl[]} */
  devolucoes: [],
  /** @type {ClaimMl[]} */
  cancelamentos: [],
  totalReclamacoes: 0,
  temMais: false,
  offset: 0,
  incompleto: false,
  /** @type {string | null} */
  erro: null,
  /** @type {number | null} */
  detalheClaim: null,
  /** @type {Record<string, { carregando: boolean, erro: string | null, dados: any }>} */
  detalhes: {},
};

// ── Formatação ────────────────────────────────────────────────────────

/** @param {number} v */
const num = (v) => (Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** @param {number | null | undefined} v @param {string | null | undefined} moeda */
const dinheiro = (v, moeda) => (v == null ? '—' : (moeda === 'USD' ? 'US$ ' : 'R$ ') + num(Math.abs(v)));

/** @param {string | null} iso */
function dataCurta(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' });
}

/** @param {string | null} iso */
function diasDesde(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  return Math.floor((Date.now() - d.getTime()) / 86400000);
}

/** @param {string} path @param {number} [timeoutMs] @returns {Promise<any>} */
async function mlApi(path, timeoutMs) {
  const w = /** @type {any} */ (window);
  const api = w.mlApiFetchComErro || w.mlApiFetch;
  if (typeof api !== 'function') return { error: 'Sessão não inicializada. Recarregue a página (F5).' };
  const dados = await api(path, timeoutMs);
  if (dados == null) return { error: 'O servidor não respondeu. Verifique sua conexão e tente de novo.' };
  return dados;
}

// Rótulos. O que não estiver mapeado aparece com o valor cru da API, de
// propósito: valor novo do ML some da tela é pior do que aparecer em inglês.
/** @type {Record<string, string>} */
const ML_STATUS_DEVOLUCAO = {
  pending: 'Aguardando envio', label_generated: 'Etiqueta gerada', scheduled: 'Coleta agendada',
  shipped: 'A caminho de você', pending_delivered: 'Entregando', delivered: 'Recebida por você',
  not_delivered: 'Não entregue', cancelled: 'Cancelada', expired: 'Expirada',
  failed: 'Falhou', return_to_buyer: 'Voltando ao comprador',
  pending_cancel: 'Cancelando', pending_expiration: 'Expirando', pending_failure: 'Falhando',
};
/** @type {Record<string, string>} */
const ML_STATUS_DINHEIRO = {
  retained: 'Retido pelo ML', refunded: 'Devolvido ao comprador', available: 'Liberado para você',
};
/** @type {Record<string, string>} */
const ML_SUBTIPO = {
  low_cost: 'Sem devolução física (low cost)', return_partial: 'Devolução parcial', return_total: 'Devolução total',
};
/** @type {Record<string, string>} */
const ML_CONDICAO_PRODUTO = {
  saleable: 'Em condição de venda', unsaleable: 'Sem condição de venda',
  discard: 'Descartado', missing: 'Não chegou para revisão',
};
/** @type {Record<string, string>} */
const ML_DESTINO_PRODUTO = { meli: 'Ficou com o Mercado Livre', buyer: 'Ficou com o comprador', seller: 'Voltou para você' };
/** @type {Record<string, string>} */
const ML_BENEFICIADO = { buyer: 'Comprador', seller: 'Você', both: 'Ambos', complainant: 'Comprador', respondent: 'Você' };
/** @type {Record<string, string>} */
const ML_TIPO_CLAIM = {
  mediations: 'Mediação', return: 'Devolução', returns: 'Devolução', fulfillment: 'Full',
  ml_case: 'Cancelado por atraso', cancel_sale: 'Cancelado por você',
  cancel_purchase: 'Cancelado pelo comprador', change: 'Troca', service: 'Serviço',
};
/** @param {Record<string, string>} mapa @param {string | null} v */
const rotulo = (mapa, v) => (v == null ? '—' : (mapa[v] || v));

// ── Veredito ──────────────────────────────────────────────────────────

// Status de devolução em que o produto JÁ está com o vendedor. Só esses
// contam como "recebi de volta" — o resto ainda está em trânsito, perdido,
// ou voltou para o comprador.
const ML_RECEBIDO = new Set(['delivered']);
// Status em que a devolução acabou sem o produto chegar.
const ML_NAO_CHEGOU = new Set(['not_delivered', 'expired', 'cancelled', 'failed', 'return_to_buyer']);

/**
 * Classifica uma devolução a partir SÓ dos campos da lista (sem as chamadas
 * sob demanda). Exportada para teste.
 * @param {ClaimMl} c
 */
export function conferirDevolucaoMl(c) {
  const d = c.devolucao;
  const estornado = c.dinheiro.estornado || 0;
  const pago = c.dinheiro.pago || 0;
  const comissao = c.dinheiro.comissao || 0;

  const statusDevolucao = d ? d.status : null;
  const statusDinheiro = d ? d.statusDinheiro : null;
  // low_cost é devolução SEM retorno físico, por decisão do próprio ML (o
  // frete custaria mais que o produto). Não é anomalia — tratar como
  // "estorno sem retorno" encheria a tela de alarme falso.
  const semRetornoFisico = d && d.subtipo === 'low_cost';
  const recebido = !!statusDevolucao && ML_RECEBIDO.has(statusDevolucao);
  const naoChegou = !!statusDevolucao && ML_NAO_CHEGOU.has(statusDevolucao);
  const emTransito = !!d && !recebido && !naoChegou;

  const diasAberta = diasDesde(c.abertaEm);

  /** @type {'estorno_sem_retorno' | 'estorno_maior' | 'dinheiro_retido' | 'low_cost' | 'em_andamento' | 'concluida' | 'sem_pedido'} */
  let veredito;
  if (!c.pedidoId || pago === 0) veredito = 'sem_pedido';
  else if (estornado > pago * 1.01) veredito = 'estorno_maior';
  // O caso que mais dói: dinheiro foi embora e o produto não voltou nem vai.
  else if (estornado > 0 && (naoChegou || (!d && c.status === 'closed'))) veredito = 'estorno_sem_retorno';
  else if (semRetornoFisico && estornado > 0) veredito = 'low_cost';
  else if (statusDinheiro === 'retained') veredito = 'dinheiro_retido';
  else if (c.status === 'opened' || emTransito) veredito = 'em_andamento';
  else veredito = 'concluida';

  // "Em risco" é o dinheiro que já saiu (ou está preso) sem contrapartida.
  // Não soma a comissão: o ML credita a comissão em estorno total, e esse
  // crédito aparece no faturamento, que esta tela não lê — contar como perda
  // seria inventar prejuízo.
  const emRisco = (veredito === 'estorno_sem_retorno' || veredito === 'estorno_maior' || veredito === 'low_cost')
    ? estornado
    : 0;

  return {
    veredito, estornado, pago, comissao,
    recebido, naoChegou, emTransito, semRetornoFisico,
    statusDevolucao, statusDinheiro, diasAberta, emRisco,
  };
}

/** @type {Record<string, { tom: 'success' | 'warning' | 'danger' | 'neutral' | 'accent', rotulo: string }>} */
const ML_VEREDITO = {
  estorno_sem_retorno: { tom: 'danger', rotulo: 'Estornou sem receber de volta' },
  estorno_maior: { tom: 'danger', rotulo: 'Estorno maior que a venda' },
  low_cost: { tom: 'warning', rotulo: 'Estorno sem retorno (low cost)' },
  dinheiro_retido: { tom: 'warning', rotulo: 'Dinheiro retido' },
  em_andamento: { tom: 'accent', rotulo: 'Em andamento' },
  concluida: { tom: 'success', rotulo: 'Concluída' },
  sem_pedido: { tom: 'neutral', rotulo: 'Sem pedido vinculado' },
};

function resumo() {
  const linhas = estado.devolucoes.map((c) => ({ c, v: conferirDevolucaoMl(c) }));
  const estornado = linhas.reduce((s, l) => s + l.v.estornado, 0);
  const comissao = linhas.reduce((s, l) => s + l.v.comissao, 0);
  const emRisco = linhas.reduce((s, l) => s + l.v.emRisco, 0);
  const retido = linhas.filter((l) => l.v.statusDinheiro === 'retained');
  const problemas = linhas.filter((l) => ['estorno_sem_retorno', 'estorno_maior'].includes(l.v.veredito)).length;
  const moeda = (estado.devolucoes[0] && estado.devolucoes[0].dinheiro.moeda) || 'BRL';
  return { linhas, estornado, comissao, emRisco, retido, problemas, moeda };
}

// ── Chamadas ──────────────────────────────────────────────────────────

async function buscarStatus() {
  const r = await mlApi('/api/ml-status', 10000);
  estado.status = r.error ? { connected: false, error: r.error } : r;
  desenhar();
  if (estado.status && estado.status.connected) await buscar(true);
}

/** @param {boolean} [reiniciar] */
async function buscar(reiniciar) {
  if (estado.carregando) return;
  if (reiniciar) {
    estado.devolucoes = [];
    estado.cancelamentos = [];
    estado.offset = 0;
  }
  estado.carregando = true;
  estado.erro = null;
  estado.carregouUmaVez = true;
  desenhar();
  try {
    const d = await mlApi(`/api/ml-status?provider=ml-devolucoes&dias=${estado.dias}&offset=${estado.offset}`, 60000);
    if (d.error) throw new Error(d.error);
    // Concatena por claimId: uma página nova nunca deve reintroduzir um claim
    // que já veio, senão os totais dobram.
    /** @type {ClaimMl[]} */
    const novasDevolucoes = d.devolucoes || [];
    /** @type {ClaimMl[]} */
    const novosCancelamentos = d.cancelamentos || [];
    const vistos = new Set(estado.devolucoes.map((x) => x.claimId));
    estado.devolucoes = [...estado.devolucoes, ...novasDevolucoes.filter((x) => !vistos.has(x.claimId))];
    const vistosC = new Set(estado.cancelamentos.map((x) => x.claimId));
    estado.cancelamentos = [...estado.cancelamentos, ...novosCancelamentos.filter((x) => !vistosC.has(x.claimId))];
    estado.totalReclamacoes = d.totalReclamacoes || 0;
    estado.temMais = !!d.temMais;
    estado.incompleto = !!d.incompleto;
    estado.offset = (d.offset || 0) + (d.limite || 50);
  } catch (e) {
    estado.erro = e instanceof Error ? e.message : String(e);
  } finally {
    estado.carregando = false;
    desenhar();
  }
}

/** @param {number} claimId */
async function buscarDetalhe(claimId) {
  const chave = String(claimId);
  const atual = estado.detalhes[chave];
  if (atual && (atual.carregando || atual.dados)) return;
  estado.detalhes[chave] = { carregando: true, erro: null, dados: null };
  desenhar();
  const d = await mlApi(`/api/ml-status?provider=ml-devolucoes&action=detalhe&claimId=${encodeURIComponent(chave)}`, 45000);
  estado.detalhes[chave] = d.error
    ? { carregando: false, erro: d.error, dados: null }
    : { carregando: false, erro: null, dados: d };
  desenhar();
}

// ── Tela ──────────────────────────────────────────────────────────────

/** @param {string} rot @param {string} valor @param {string} [cor] @param {string} [nota] */
function cartaoNumero(rot, valor, cor, nota) {
  return Card({ compact: true, children: [
    h('div', { className: 'mld-cartao-rotulo' }, rot),
    h('div', { className: 'mld-cartao-valor', style: cor ? { color: cor } : undefined }, valor),
    nota && h('p', { className: 'mld-cartao-nota' }, nota),
  ] });
}

function seletorPeriodo() {
  return h('div', { className: 'mld-periodo' },
    h('span', {}, 'Período:'),
    ...[30, 60, 90].map((d) => Button({
      variant: estado.dias === d ? 'primary' : 'outline',
      size: 'sm',
      children: `${d} dias`,
      on: { click: () => { if (estado.dias !== d) { estado.dias = d; buscar(true); } } },
    })));
}

function blocoResumo() {
  if (estado.erro) {
    return Card({ eyebrow: 'Mercado Livre · devoluções', children: h('div', {},
      Alert({ tone: 'danger', title: 'Erro ao buscar devoluções', children: estado.erro }),
      Button({ variant: 'outline', size: 'sm', children: 'Tentar de novo', on: { click: () => buscar(true) } })) });
  }
  if (!estado.carregouUmaVez || (estado.carregando && !estado.devolucoes.length)) {
    return Card({ eyebrow: 'Mercado Livre · devoluções', children: h('p', { className: 'mld-muted' }, 'Buscando reclamações e devoluções no Mercado Livre…') });
  }
  if (!estado.devolucoes.length && !estado.cancelamentos.length) {
    return Card({
      eyebrow: 'Mercado Livre · devoluções',
      title: 'Nenhuma devolução no período',
      children: EmptyState({ icon: 'check', title: `Nada nos últimos ${estado.dias} dias`, children: 'Nenhuma reclamação de devolução ou cancelamento foi aberta nesse período.' }),
    });
  }

  const r = resumo();
  return Card({
    eyebrow: 'Mercado Livre · devoluções',
    title: `Devoluções e cancelamentos (${estado.dias} dias)`,
    children: [
      h('div', { className: 'mld-numeros' },
        cartaoNumero('Devoluções', String(estado.devolucoes.length)),
        cartaoNumero('Cancelamentos', String(estado.cancelamentos.length)),
        cartaoNumero('Estornado ao comprador', dinheiro(r.estornado, r.moeda)),
        cartaoNumero('Dinheiro em risco', dinheiro(r.emRisco, r.moeda), r.emRisco > 0.01 ? 'var(--danger)' : 'var(--success)', 'estorno sem produto de volta'),
        cartaoNumero('Retido pelo ML', `${r.retido.length} caso(s)`, r.retido.length ? 'var(--warning)' : undefined, 'dinheiro ainda parado'),
        cartaoNumero('A conferir', String(r.problemas), r.problemas > 0 ? 'var(--danger)' : 'var(--success)')),
      Alert({ tone: 'info', title: 'Sobre a comissão', children:
        `A comissão envolvida nessas devoluções soma ${dinheiro(r.comissao, r.moeda)}. O Mercado Livre credita a comissão de volta nos estornos totais, mas esse crédito aparece no relatório de faturamento, não no pedido — então este é um valor a conferir no seu extrato, e não um prejuízo comprovado. O "Dinheiro em risco" acima não inclui a comissão, justamente por isso.` }),
      estado.incompleto && h('p', { className: 'mld-nota is-alerta' },
        'O tempo da consulta acabou antes de detalhar todas as devoluções — alguns campos podem estar vazios. Clique em "Carregar mais" ou reduza o período.'),
    ],
  });
}

function blocoLista() {
  if (!estado.devolucoes.length) return null;
  const r = resumo();
  // Pior primeiro: o que tem dinheiro em risco vai pro topo, que é onde o
  // vendedor precisa agir (abrir reclamação no ML tem prazo).
  const ordenado = [...r.linhas].sort((a, b) => {
    if (b.v.emRisco !== a.v.emRisco) return b.v.emRisco - a.v.emRisco;
    return (b.v.estornado) - (a.v.estornado);
  });

  return Card({
    eyebrow: 'Mercado Livre · conferência',
    title: 'Devolução a devolução',
    children: [
      h('p', { className: 'mld-muted' }, 'Clique numa devolução para ver o laudo da triagem, quem pagou o frete da volta e o histórico da reclamação.'),
      DataTable({
        columns: [
          { key: 'produto', label: 'Produto', primary: true },
          { key: 'aberta', label: 'Aberta' },
          { key: 'motivo', label: 'Motivo' },
          { key: 'devolucao', label: 'Devolução' },
          { key: 'estornado', label: 'Estornado', align: 'right' },
          { key: 'veredito', label: 'Situação' },
        ],
        rows: ordenado.map(({ c, v }) => {
          const vd = ML_VEREDITO[v.veredito];
          const item = c.itens[0];
          return {
            produto: h('button', {
              className: 'mld-link',
              attrs: { type: 'button', 'aria-label': `Ver detalhes da devolução ${c.claimId}` },
              on: { click: () => { estado.detalheClaim = c.claimId; buscarDetalhe(c.claimId); desenhar(); } },
            }, item ? (item.titulo || item.id) : `Reclamação ${c.claimId}`,
              h('span', { className: 'mld-sub' }, [item && item.sku, c.pedidoId && `pedido ${c.pedidoId}`].filter(Boolean).join(' · '))),
            aberta: h('span', {}, dataCurta(c.abertaEm),
              v.diasAberta != null && h('span', { className: 'mld-sub' }, `há ${v.diasAberta} dia(s)`)),
            motivo: h('span', {}, c.motivoTexto || rotulo(ML_TIPO_CLAIM, c.tipo),
              c.parcial && h('span', { className: 'mld-sub' }, 'parcial')),
            devolucao: c.devolucao
              ? h('span', {}, rotulo(ML_STATUS_DEVOLUCAO, v.statusDevolucao),
                  h('span', { className: 'mld-sub' }, rotulo(ML_STATUS_DINHEIRO, v.statusDinheiro)))
              : h('span', { className: 'mld-sub' }, 'sem devolução física'),
            estornado: v.estornado > 0
              ? h('span', { className: v.emRisco > 0 ? 'mld-risco' : undefined }, dinheiro(v.estornado, c.dinheiro.moeda))
              : '—',
            veredito: Badge({ tone: vd.tom, children: vd.rotulo }),
          };
        }),
      }),
      estado.temMais && Button({
        variant: 'outline', size: 'sm', disabled: estado.carregando,
        children: `Carregar mais (${estado.devolucoes.length + estado.cancelamentos.length} de ${estado.totalReclamacoes})`,
        on: { click: () => buscar(false) },
      }),
    ],
  });
}

function blocoMotivos() {
  if (!estado.devolucoes.length) return null;
  /** @type {Record<string, { qtd: number, valor: number }>} */
  const porMotivo = {};
  for (const c of estado.devolucoes) {
    const m = c.motivoTexto || rotulo(ML_TIPO_CLAIM, c.tipo) || 'Sem motivo informado';
    if (!porMotivo[m]) porMotivo[m] = { qtd: 0, valor: 0 };
    porMotivo[m].qtd++;
    porMotivo[m].valor += c.dinheiro.estornado || 0;
  }
  const lista = Object.entries(porMotivo).sort((a, b) => b[1].qtd - a[1].qtd);
  if (!lista.length) return null;
  const maior = lista[0][1].qtd;
  const moeda = (estado.devolucoes[0] && estado.devolucoes[0].dinheiro.moeda) || 'BRL';

  return Card({
    eyebrow: 'Mercado Livre · motivos',
    title: 'Por que estão devolvendo',
    children: [
      h('p', { className: 'mld-muted' }, 'O texto do motivo é o que o próprio Mercado Livre registra na reclamação. É aqui que aparece se o problema é do produto, do anúncio ou do envio.'),
      h('div', { className: 'mld-motivos' }, lista.map(([motivo, d]) => h('div', { className: 'mld-motivo' },
        h('span', { className: 'mld-motivo-nome' }, motivo,
          h('span', { className: 'mld-sub' }, `${d.qtd} caso(s) · ${dinheiro(d.valor, moeda)} estornado`)),
        h('div', { className: 'mld-motivo-trilha' },
          h('div', { className: 'mld-motivo-barra', style: { width: Math.max(2, Math.round((d.qtd / maior) * 100)) + '%' } }))))),
    ],
  });
}

function blocoCancelamentos() {
  if (!estado.cancelamentos.length) return null;
  const moeda = (estado.cancelamentos[0] && estado.cancelamentos[0].dinheiro.moeda) || 'BRL';
  const total = estado.cancelamentos.reduce((s, c) => s + (c.dinheiro.pago || 0), 0);
  return Card({
    eyebrow: 'Mercado Livre · cancelamentos',
    title: `Cancelamentos (${estado.dias} dias)`,
    children: [
      h('p', { className: 'mld-muted' }, 'Cancelamento é diferente de devolução: o produto não chegou a ir, ou foi interrompido no caminho. Fica separado para não inflar a conta de prejuízo das devoluções.'),
      h('div', { className: 'mld-numeros' },
        cartaoNumero('Cancelamentos', String(estado.cancelamentos.length)),
        cartaoNumero('Valor que deixou de vender', dinheiro(total, moeda))),
      DataTable({
        columns: [
          { key: 'produto', label: 'Produto', primary: true },
          { key: 'data', label: 'Data' },
          { key: 'quem', label: 'Cancelado por' },
          { key: 'valor', label: 'Valor', align: 'right' },
        ],
        rows: estado.cancelamentos.map((c) => {
          const item = c.itens[0];
          return {
            produto: h('span', {}, item ? (item.titulo || item.id) : `Reclamação ${c.claimId}`,
              c.pedidoId && h('span', { className: 'mld-sub' }, `pedido ${c.pedidoId}`)),
            data: dataCurta(c.abertaEm),
            quem: rotulo(ML_TIPO_CLAIM, c.tipo),
            valor: dinheiro(c.dinheiro.pago, c.dinheiro.moeda),
          };
        }),
      }),
    ],
  });
}

function modalDetalhe() {
  const id = estado.detalheClaim;
  if (id == null) return null;
  const c = estado.devolucoes.find((x) => x.claimId === id) || estado.cancelamentos.find((x) => x.claimId === id);
  if (!c) return null;
  const v = conferirDevolucaoMl(c);
  const det = estado.detalhes[String(id)];
  const fechar = () => { estado.detalheClaim = null; desenhar(); };
  const vd = ML_VEREDITO[v.veredito];

  /** @param {string} label @param {any} valor @param {{ forte?: boolean, total?: boolean, cor?: string }} [opts] */
  const linha = (label, valor, opts = {}) => h('div', { className: 'mld-linha' + (opts.total ? ' is-total' : '') },
    h('span', { className: opts.forte ? 'mld-linha-forte' : undefined }, label),
    h('span', { className: 'mld-linha-valor' + (opts.forte ? ' is-forte' : ''), style: opts.cor ? { color: opts.cor } : undefined }, valor));

  /** @type {any[] | null} */
  const laudo = (det && det.dados && det.dados.laudo) || null;
  /** @type {any[] | null} */
  const custos = (det && det.dados && det.dados.custosFrete) || null;
  const freteSeu = custos ? custos.reduce((soma, x) => soma + (x.vendedor || 0), 0) : null;

  const cartao = h('div', { className: 'modal-card', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'mld-titulo' } },
    h('div', { className: 'modal-header' },
      h('h3', { attrs: { id: 'mld-titulo' } }, (c.itens[0] && c.itens[0].titulo) || `Reclamação ${c.claimId}`),
      h('button', { className: 'modal-close-btn', attrs: { type: 'button', 'aria-label': 'Fechar' }, on: { click: fechar } }, '×')),
    h('p', { className: 'mld-modal-topo' },
      Badge({ tone: vd.tom, children: vd.rotulo }),
      c.pedidoId && h('span', { className: 'mld-sub' }, `pedido ${c.pedidoId} · reclamação ${c.claimId}`)),

    h('div', { className: 'mld-modal-bloco' },
      h('h4', {}, 'O dinheiro'),
      linha('O comprador pagou', dinheiro(c.dinheiro.pago, c.dinheiro.moeda)),
      linha('Estornado ao comprador', dinheiro(v.estornado, c.dinheiro.moeda), { cor: v.estornado > 0 ? 'var(--danger)' : undefined }),
      linha('Comissão cobrada na venda', dinheiro(c.dinheiro.comissao, c.dinheiro.moeda)),
      v.statusDinheiro && linha('Situação do dinheiro', rotulo(ML_STATUS_DINHEIRO, v.statusDinheiro), { forte: true, total: true })),

    c.devolucao && h('div', { className: 'mld-modal-bloco' },
      h('h4', {}, 'A devolução'),
      linha('Situação', rotulo(ML_STATUS_DEVOLUCAO, v.statusDevolucao)),
      c.devolucao.subtipo && linha('Tipo', rotulo(ML_SUBTIPO, c.devolucao.subtipo)),
      c.devolucao.reembolsaQuando && linha('O ML devolve o dinheiro', c.devolucao.reembolsaQuando === 'shipped' ? 'Quando o comprador posta' : c.devolucao.reembolsaQuando === 'delivered' ? '3 dias depois de você receber' : 'Não se aplica'),
      .../** @type {any[]} */ (c.devolucao.quantidades || []).map((q) => linha('Unidades devolvidas', `${q.devolvida} de ${q.total}`)),
      .../** @type {any[]} */ (c.devolucao.envios || []).map((e) => linha(
        e.tipo === 'return_from_triage' ? 'Envio após revisão do ML' : 'Envio da devolução',
        `${rotulo(ML_STATUS_DEVOLUCAO, e.status)} · destino ${e.destino === 'warehouse' ? 'depósito do ML' : 'você'}`))),

    // Carregado sob demanda: são 4 chamadas a mais no ML, caras pra lista toda.
    h('div', { className: 'mld-modal-bloco' },
      h('h4', {}, 'Laudo do Mercado Livre e frete da volta'),
      det && det.carregando && h('p', { className: 'mld-muted' }, 'Consultando o Mercado Livre…'),
      det && det.erro && Alert({ tone: 'warning', title: 'Não deu para carregar', children: det.erro }),
      laudo && laudo.length > 0 && h('div', {}, ...laudo.map((l) => h('div', { className: 'mld-laudo' },
        linha('Quem revisou', l.metodo === 'triage' ? 'Triagem do Mercado Livre' : 'Você'),
        l.condicaoProduto && linha('Como o produto chegou', rotulo(ML_CONDICAO_PRODUTO, l.condicaoProduto),
          { cor: ['unsaleable', 'discard', 'missing'].includes(l.condicaoProduto) ? 'var(--danger)' : undefined }),
        l.destinoProduto && linha('Para onde foi o produto', rotulo(ML_DESTINO_PRODUTO, l.destinoProduto)),
        l.beneficiado && linha('O ML decidiu a favor de', rotulo(ML_BENEFICIADO, l.beneficiado),
          { forte: true, cor: l.beneficiado === 'buyer' ? 'var(--danger)' : undefined }),
        l.faltando > 0 && linha('Unidades que não chegaram', String(l.faltando), { cor: 'var(--danger)' })))),
      laudo && laudo.length === 0 && h('p', { className: 'mld-muted' }, 'Esta devolução não passou pela triagem do Mercado Livre.'),
      custos && custos.length > 0 && h('div', {},
        ...custos.map((x) => linha(
          x.tipo === 'return_from_triage' ? 'Frete após revisão' : 'Frete da devolução',
          h('span', {}, dinheiro(x.bruto, c.dinheiro.moeda),
            x.vendedor != null && h('span', { className: 'mld-sub' }, `você paga ${dinheiro(x.vendedor, c.dinheiro.moeda)}`)))),
        freteSeu != null && linha('Frete que saiu de você', dinheiro(freteSeu, c.dinheiro.moeda),
          { forte: true, total: true, cor: freteSeu > 0 ? 'var(--danger)' : 'var(--success)' })),
      custos && custos.length === 0 && h('p', { className: 'mld-muted' }, 'Sem custo de frete registrado nesta devolução.')),

    c.resolucao && h('div', { className: 'mld-modal-bloco' },
      h('h4', {}, 'Como terminou'),
      c.resolucao.razao && linha('Resolução', c.resolucao.razao),
      c.resolucao.beneficiado.length > 0 && linha('A favor de',
        /** @type {string[]} */ (c.resolucao.beneficiado).map((b) => rotulo(ML_BENEFICIADO, b)).join(', '),
        { cor: c.resolucao.beneficiado.includes('complainant') ? 'var(--danger)' : undefined }),
      c.resolucao.fechadaPor && linha('Fechada por', rotulo(ML_BENEFICIADO, c.resolucao.fechadaPor)),
      c.resolucao.cobertura && linha('Cobertura do ML', 'Sim', { cor: 'var(--success)' })),

    det && det.dados && det.dados.reputacao && det.dados.reputacao.afeta === 'affected'
      && Alert({ tone: 'warning', title: 'Esta reclamação afeta sua reputação', children: 'O Mercado Livre contabilizou esta reclamação na sua métrica de reputação.' }),

    v.veredito === 'estorno_sem_retorno' && Alert({ tone: 'danger', title: 'Você estornou e o produto não voltou', children:
      'O dinheiro foi devolvido ao comprador e a devolução não chegou até você. Vale abrir um caso no Mercado Livre com este número de reclamação — há prazo para contestar.' }),
    v.veredito === 'low_cost' && Alert({ tone: 'warning', title: 'Devolução sem retorno físico (low cost)', children:
      'O Mercado Livre decidiu que trazer o produto de volta custaria mais que o próprio produto, então estornou o comprador sem exigir a devolução. Você não recebe o item.' }),

    h('p', { className: 'mld-modal-rodape' },
      'Valores vindos do pedido e da reclamação no Mercado Livre. A comissão mostrada é a cobrada na venda — o crédito dela, quando há estorno total, aparece no seu relatório de faturamento.'));

  const fundo = h('div', { className: 'modal-overlay', attrs: { id: 'mld-detalhe' } }, cartao);
  fundo.addEventListener('click', (e) => { if (e.target === fundo) fechar(); });
  return fundo;
}

function tela() {
  const s = estado.status;
  if (!s) return Card({ eyebrow: 'Mercado Livre', children: h('p', { className: 'mld-muted' }, 'Verificando a conexão…') });
  if (!s.connected) {
    return Card({
      eyebrow: 'Mercado Livre',
      title: 'Conecte o Mercado Livre para ver as devoluções',
      children: EmptyState({
        icon: 'link',
        title: 'Mercado Livre não conectado',
        children: 'Vá em Configurações e conecte sua conta. Esta tela lê as reclamações, devoluções e pedidos da sua conta de vendedor.',
      }),
    });
  }
  return h('div', { className: 'mld-grid' },
    seletorPeriodo(),
    blocoResumo(),
    blocoLista(),
    blocoMotivos(),
    blocoCancelamentos(),
    modalDetalhe());
}

function desenhar() {
  const raiz = document.getElementById('ml-devolucoes-raiz');
  if (!raiz) return;
  try {
    raiz.replaceChildren(tela());
  } catch (e) {
    console.error('[Impoclick] falha ao desenhar as devoluções do ML:', e);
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
  if (d && d.id === 'view-ml-devolucoes') abrir();
});

document.addEventListener('click', (e) => {
  const alvo = e.target;
  if (alvo instanceof Element && alvo.closest('[data-view="view-ml-devolucoes"]')) setTimeout(abrir, 0);
});
