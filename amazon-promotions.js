// @ts-check
/**
 * Monitoramento de promoções da Amazon — mesma ideia da aba "Promoções" do
 * Mercado Livre: mostrar o que está em vigor e o que já terminou, pra saber
 * quando criar a próxima. Usa a SP-API Promotions (versão 2025-12-01, nova
 * em 2026) via api/ml-status.js?provider=amazon&action=promocoes.
 *
 * Essa API tem limite de chamada bem baixo (0.1 req/s, rajada de só 4) — por
 * isso não há recarregamento automático por intervalo, só ao abrir a aba ou
 * clicar em "Atualizar".
 */
import { Card, Badge, Button, Alert, EmptyState, DataTable, h } from './design-system/components/index.js';

/**
 * @typedef {{ id: string, titulo: string, tipo: string | null, tipoRotulo: string,
 *   status: string, statusRotulo: string, inicio: string | null, fim: string | null }} PromocaoAmazon
 */

/** @typedef {{ asin: string, sku: string | null }} ItemDaPromocao */
/** @typedef {{ buscando: boolean, erro: string | null, itens: ItemDaPromocao[], cortado: boolean }} CacheItensPromocao */

const estado = {
  /** @type {{ connected: boolean, motivo?: string, error?: string } | null} */
  status: null,
  carregando: false,
  carregouUmaVez: false,
  /** @type {PromocaoAmazon[]} */
  itens: [],
  cortado: false,
  /** @type {string | null} */
  erro: null,
  /** @type {Set<string>} */
  expandido: new Set(),
  /** @type {Record<string, CacheItensPromocao>} */
  itensPorPromocao: {},
};

/** @type {Record<string, 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'secondary'>} */
const AMP_PROMO_BADGE_TOM = {
  RUNNING: 'success',
  UPCOMING: 'accent',
  PROCESSING: 'warning',
  CANCELLING: 'warning',
  EXPIRED: 'neutral',
  CANCELLED: 'neutral',
  FAILED: 'danger',
};

/** @param {string} path @param {number} [timeoutMs] */
async function amazonApiFetch(path, timeoutMs) {
  const api = /** @type {any} */ (window).mlApiFetch;
  if (typeof api !== 'function') return null;
  return await api(path, timeoutMs);
}

/** @param {string | null} iso */
function dataCurta(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('pt-BR');
}

const AMP_PROMO_AVISO_DIAS = 3;

/** @param {string | null} iso @returns {number | null} dias até a data, ou null se inválida/passada */
function diasAte(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  const dias = Math.ceil((d.getTime() - Date.now()) / 86400000);
  return dias >= 0 ? dias : null;
}

/** @param {PromocaoAmazon} p */
function terminandoEmBreve(p) {
  if (p.status !== 'RUNNING') return false;
  const dias = diasAte(p.fim);
  return dias != null && dias <= AMP_PROMO_AVISO_DIAS;
}

// ── Dados ────────────────────────────────────────────────────────────

async function buscarStatus() {
  const r = await amazonApiFetch('/api/ml-status?provider=amazon', 10000);
  const status = r || { connected: false, motivo: 'falha_rede' };
  estado.status = status;
  desenhar();
  if (status.connected) await buscarPromocoes();
}

async function buscarPromocoes() {
  estado.carregando = true;
  estado.erro = null;
  desenhar();
  const r = await amazonApiFetch('/api/ml-status?provider=amazon&action=promocoes', 25000);
  estado.carregando = false;
  estado.carregouUmaVez = true;
  if (!r) {
    estado.erro = 'Não foi possível carregar as promoções agora. Tente de novo em instantes.';
  } else if (r.error) {
    estado.erro = r.error;
  } else {
    estado.itens = r.itens || [];
    estado.cortado = !!r.cortado;
  }
  desenhar();
}

/** @param {string} promotionId */
async function buscarItensPromocao(promotionId) {
  estado.itensPorPromocao[promotionId] = { buscando: true, erro: null, itens: [], cortado: false };
  desenhar();
  const r = await amazonApiFetch(`/api/ml-status?provider=amazon&action=promocao-itens&promotionId=${encodeURIComponent(promotionId)}`, 20000);
  if (!r) {
    estado.itensPorPromocao[promotionId] = { buscando: false, erro: 'Não foi possível buscar os produtos agora. Tente de novo.', itens: [], cortado: false };
  } else if (r.error) {
    estado.itensPorPromocao[promotionId] = { buscando: false, erro: r.error, itens: [], cortado: false };
  } else {
    estado.itensPorPromocao[promotionId] = { buscando: false, erro: null, itens: r.itens || [], cortado: !!r.cortado };
  }
  desenhar();
}

/** @param {string} promotionId */
function alternarItensPromocao(promotionId) {
  if (estado.expandido.has(promotionId)) {
    estado.expandido.delete(promotionId);
    desenhar();
    return;
  }
  estado.expandido.add(promotionId);
  if (estado.itensPorPromocao[promotionId]) desenhar();
  else buscarItensPromocao(promotionId);
}

// ── Tela ─────────────────────────────────────────────────────────────

function blocoConexao() {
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
    /** @type {Record<string, string>} */
    const mensagens = {
      expirado: 'O acesso à sua conta da Amazon expirou ou foi revogado. É preciso autoautorizar o app de novo no Seller Central e salvar um novo token.',
      falha_rede: 'Não foi possível falar com o servidor agora. Tente recarregar a página (F5).',
    };
    return Card({
      children: Alert({
        tone: 'danger',
        title: 'Não foi possível verificar a conexão com a Amazon',
        children: mensagens[motivo || ''] || (estado.status.error || 'Tente recarregar a página (F5). Se persistir, me avise.') + ' (motivo: ' + motivo + ')',
      }),
    });
  }
  return null;
}

/** @param {string} rotulo @param {string} valor @param {string} [cor] */
function cartaoNumero(rotulo, valor, cor) {
  return Card({ compact: true, children: [
    h('div', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', fontWeight: '600' } }, rotulo),
    h('div', { style: { fontSize: '1.4rem', fontWeight: '700', color: cor || 'var(--text-title)', marginTop: '0.2rem' } }, valor),
  ] });
}

/** @param {PromocaoAmazon} p */
function celulaStatus(p) {
  return Badge({ tone: AMP_PROMO_BADGE_TOM[p.status] || 'neutral', children: p.statusRotulo });
}

/** @param {string} promotionId */
function blocoItensPromocao(promotionId) {
  const cache = estado.itensPorPromocao[promotionId];
  const estiloLinha = { marginTop: '0.4rem', fontSize: '0.8rem' };
  if (!cache || cache.buscando) return h('div', { style: { ...estiloLinha, color: 'var(--text-muted)' } }, 'Buscando produtos…');
  if (cache.erro) return h('div', { style: { ...estiloLinha, color: 'var(--danger)' } }, cache.erro);
  if (!cache.itens.length) return h('div', { style: { ...estiloLinha, color: 'var(--text-muted)' } }, 'Nenhum produto encontrado para essa promoção.');
  return h('div', { style: { ...estiloLinha, display: 'flex', flexWrap: 'wrap', gap: '0.4rem', alignItems: 'center' } },
    cache.itens.map((it) => h('a', {
      attrs: { href: `https://www.amazon.com.br/dp/${encodeURIComponent(it.asin)}`, target: '_blank', rel: 'noopener' },
    }, it.sku || it.asin)),
    cache.cortado && h('span', { style: { color: 'var(--text-muted)' } }, '(lista parcial)'));
}

/** @param {PromocaoAmazon} p */
function celulaTitulo(p) {
  const aberto = estado.expandido.has(p.id);
  return h('div', {},
    h('button', {
      style: { background: 'none', border: 'none', padding: '0', cursor: 'pointer', textAlign: 'left', font: 'inherit', color: 'inherit' },
      attrs: { type: 'button', 'aria-expanded': String(aberto) },
      on: { click: () => alternarItensPromocao(p.id) },
    }, h('strong', {}, p.titulo)),
    h('div', { style: { color: 'var(--text-muted)', fontSize: '0.8rem' } }, p.tipoRotulo),
    aberto && blocoItensPromocao(p.id));
}

function blocoPromocoes() {
  if (!estado.status || !estado.status.connected) return null;

  if (estado.erro) {
    const permissao = /403|Pricing|Product Listing/i.test(estado.erro);
    return Card({
      eyebrow: 'Amazon · Promoções',
      children: h('div', {},
        Alert({ tone: 'danger', title: permissao ? 'Acesso à API de Promoções não autorizado' : 'Erro ao carregar as promoções', children: estado.erro }),
        h('div', { style: { marginTop: '0.75rem' } },
          Button({ variant: 'outline', size: 'sm', children: 'Tentar de novo', disabled: estado.carregando, on: { click: () => buscarPromocoes() } }))),
    });
  }

  if (!estado.carregouUmaVez || estado.carregando) {
    return Card({ eyebrow: 'Amazon · Promoções', children: h('p', { style: { color: 'var(--text-muted)' } }, 'Buscando promoções…') });
  }

  if (!estado.itens.length) {
    return Card({
      eyebrow: 'Amazon · Promoções',
      children: EmptyState({
        icon: 'local_offer',
        title: 'Nenhuma promoção encontrada',
        children: 'Quando você criar uma promoção (cupom, desconto de preço, deal ou compre-e-ganhe) no Seller Central, ela aparece aqui — em vigor ou terminada.',
      }),
    });
  }

  const emVigor = estado.itens.filter((p) => p.status === 'RUNNING').length;
  const terminadas = estado.itens.filter((p) => p.status === 'EXPIRED' || p.status === 'CANCELLED').length;
  const agendadas = estado.itens.filter((p) => p.status === 'UPCOMING' || p.status === 'PROCESSING').length;
  const avisos = estado.itens.filter(terminandoEmBreve);

  /** @type {Record<string, number>} */
  const AMP_PROMO_PESO_ORDEM = { RUNNING: 0, UPCOMING: 1, PROCESSING: 1, CANCELLING: 2, EXPIRED: 3, CANCELLED: 3, FAILED: 3 };
  /** @param {PromocaoAmazon} p */
  const fimOrdenavel = (p) => {
    const d = p.fim ? new Date(p.fim).getTime() : NaN;
    return isNaN(d) ? Infinity : d;
  };
  const ordenado = [...estado.itens].sort((a, b) => {
    const pesoA = AMP_PROMO_PESO_ORDEM[a.status] ?? 9;
    const pesoB = AMP_PROMO_PESO_ORDEM[b.status] ?? 9;
    if (pesoA !== pesoB) return pesoA - pesoB;
    // Dentro das terminadas (peso 3), a mais recente fica logo depois das em
    // vigor — quem terminou hoje/ontem primeiro, quem terminou há mais tempo
    // lá embaixo. Nos outros grupos (em vigor, agendadas) continua crescente
    // por data de fim, pra destacar quem termina mais cedo.
    return pesoA === 3 ? fimOrdenavel(b) - fimOrdenavel(a) : fimOrdenavel(a) - fimOrdenavel(b);
  });

  return Card({
    eyebrow: 'Amazon · Promoções',
    title: 'Promoções em vigor e terminadas',
    children: h('div', {},
      avisos.length > 0 && Alert({
        tone: 'warning',
        title: avisos.length === 1 ? '1 promoção terminando em breve' : `${avisos.length} promoções terminando em breve`,
        children: avisos.map((p) => `${p.titulo} (termina em ${diasAte(p.fim)} dia(s))`).join(' · '),
        style: { marginBottom: '1rem' },
      }),
      h('div', { className: 'amp-numeros' },
        cartaoNumero('Em vigor', String(emVigor), 'var(--success)'),
        cartaoNumero('Agendadas', String(agendadas)),
        cartaoNumero('Terminadas', String(terminadas))),
      DataTable({
        columns: [
          { key: 'titulo', label: 'Promoção', primary: true, render: celulaTitulo },
          { key: 'status', label: 'Status', render: celulaStatus },
          { key: 'inicio', label: 'Início', align: 'right', render: (/** @type {PromocaoAmazon} */ p) => dataCurta(p.inicio) },
          {
            key: 'fim', label: 'Termina em', align: 'right',
            render: (/** @type {PromocaoAmazon} */ p) => terminandoEmBreve(p)
              ? h('div', {}, h('div', {}, dataCurta(p.fim)), h('div', { style: { color: 'var(--warning)', fontSize: '0.78rem', fontWeight: '600' } }, `${diasAte(p.fim)} dia(s)`))
              : dataCurta(p.fim),
          },
        ],
        rows: ordenado,
      }),
      h('p', { style: { color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '0.5rem' } },
        'Clique no nome de uma promoção para ver os produtos dela, com link direto para a página de cada um na Amazon.'),
      h('div', { style: { marginTop: '1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' } },
        h('span', { style: { color: 'var(--text-muted)', fontSize: '0.85rem' } },
          estado.cortado ? 'Lista pode estar incompleta — a Amazon limita quantas páginas dá pra buscar por vez.' : `${estado.itens.length} promoção(ões) no total.`),
        Button({ variant: 'outline', size: 'sm', children: 'Atualizar', disabled: estado.carregando, on: { click: () => buscarPromocoes() } }))),
  });
}

function tela() {
  return h('div', { className: 'amp-grid' }, blocoConexao(), blocoPromocoes());
}

function desenhar() {
  const raiz = document.getElementById('amazon-promotions-raiz');
  if (!raiz) return;
  try {
    raiz.replaceChildren(tela());
  } catch (e) {
    console.error('[Impoclick] falha ao desenhar o monitoramento de promoções da Amazon:', e);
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
  if (d && d.id === 'view-amazon-promotions') abrir();
});

document.addEventListener('click', (e) => {
  const alvo = e.target;
  if (alvo instanceof Element && alvo.closest('[data-view="view-amazon-promotions"]')) setTimeout(abrir, 0);
});
