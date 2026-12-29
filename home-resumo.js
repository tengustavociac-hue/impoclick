// @ts-check
/**
 * Resumo consolidado (Mercado Livre + Shopee + Amazon) na página inicial —
 * pedido do usuário: vendas, pedidos, líquido total e quais produtos estão
 * no prejuízo, sem precisar abrir os três painéis separados. Reaproveita a
 * MESMA busca e conta de cada painel (import direto de abrir/
 * resumoLiquidoMargem/resumoLiquidoMl) — nunca duplica a lógica de taxa/
 * Ads/custo, só agrega o resultado já calculado por cada um.
 *
 * Diferente dos outros painéis, este NÃO se auto-monta ouvindo
 * 'impoclick:tela': a página inicial já tem um hook central em app.js
 * (renderHomeDashboard, chamado depois do login e ao clicar em "Início"),
 * então é ele quem chama window.__renderHomeResumo — evitar o listener
 * próprio evita buscar tudo duas vezes no mesmo clique.
 */
import { Badge, Card, EmptyState, Select, h } from './design-system/components/index.js';
import * as amazonPainel from './amazon-painel.js';
import * as shopeePainel from './shopee-painel.js';
import * as mlPainel from './ml-painel.js';

// Pedido do usuário: um seletor de período aqui também, em vez de ficar
// sempre travado em 30 dias — ao trocar, alinha as três plataformas na
// MESMA janela (ver trocarPeriodoHome), reaproveitando o trocarPeriodo
// exportado por cada painel.
const PERIODOS_VISAO_GERAL = [30, 60, 90];
let diasVisaoGeral = 30;

const num = (/** @type {number} */ v) => (Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** @param {number | null | undefined} v @param {string | null | undefined} [moeda] */
const dinheiro = (v, moeda) => (v == null ? '—' : (moeda === 'USD' ? 'US$ ' : 'R$ ') + num(v));

/** @typedef {{ plataforma: string, nome: string, link: string | null, unidades: number, lucroTotal: number, moeda: string | null }} LinhaConsolidada */
/** @typedef {{ plataforma: string, conectado: boolean, vendas: number, pedidos: number, liquido: number | null, noPrejuizo: number, total: number, linhas: LinhaConsolidada[] }} ResumoPlataforma */

let carregando = false;
let carregouUmaVez = false;
/** @type {string | null} */
let erro = null;

async function carregarTudo() {
  if (carregando) return;
  carregando = true;
  erro = null;
  desenhar();
  try {
    await Promise.all([
      amazonPainel.abrir(),
      shopeePainel.abrir(),
      mlPainel.abrir().then(() => mlPainel.carregarCustos()),
    ]);
    // Alinha as três na janela escolhida aqui — sem isto a Amazon podia ficar
    // na janela do último relatório de Ads importado (diasPeriodoAds, pode
    // ser 60/90 dias) enquanto Shopee e Mercado Livre ficavam sempre em 30,
    // misturando períodos diferentes sob o mesmo rótulo "(30 dias)".
    await Promise.all([
      amazonPainel.trocarPeriodo(diasVisaoGeral),
      shopeePainel.trocarPeriodo(diasVisaoGeral),
      mlPainel.trocarPeriodo(diasVisaoGeral),
    ]);
  } catch (e) {
    console.error('[Impoclick] falha ao montar o resumo consolidado:', e);
    erro = e instanceof Error ? e.message : String(e);
  } finally {
    carregando = false;
    carregouUmaVez = true;
    desenhar();
  }
}

/** @param {number} dias */
async function trocarPeriodoHome(dias) {
  if (dias === diasVisaoGeral) return;
  diasVisaoGeral = dias;
  carregando = true;
  erro = null;
  desenhar();
  try {
    await Promise.all([
      amazonPainel.trocarPeriodo(dias),
      shopeePainel.trocarPeriodo(dias),
      mlPainel.trocarPeriodo(dias),
    ]);
  } catch (e) {
    console.error('[Impoclick] falha ao trocar o período da visão geral:', e);
    erro = e instanceof Error ? e.message : String(e);
  } finally {
    carregando = false;
    desenhar();
  }
}

function seletorPeriodoHome() {
  return Select({
    options: PERIODOS_VISAO_GERAL.map((d) => ({ value: String(d), label: d + ' dias' })),
    value: String(diasVisaoGeral),
    on: { change: (e) => trocarPeriodoHome(Number(/** @type {HTMLSelectElement} */ (e.target).value)) },
  });
}

function acaoVisaoGeralHome() {
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: '0.5rem' } },
    carregando ? Badge({ tone: 'accent', icon: 'refresh', children: 'Atualizando…' }) : null,
    seletorPeriodoHome());
}

/** @returns {ResumoPlataforma | null} */
function dadosAmazon() {
  const st = amazonPainel.estado.status;
  if (st == null) return null;
  if (!st.connected) return { plataforma: 'Amazon', conectado: false, vendas: 0, pedidos: 0, liquido: null, noPrejuizo: 0, total: 0, linhas: [] };
  const r = amazonPainel.resumoLiquidoMargem();
  return {
    plataforma: 'Amazon', conectado: true,
    vendas: r.vendasTotais,
    pedidos: amazonPainel.estado.margem.pedidosAnalisados || 0,
    liquido: r.linhas.length ? r.liquidoTotal : null,
    noPrejuizo: r.noPrejuizo,
    total: r.linhas.length,
    linhas: r.linhas.map((l) => ({
      plataforma: 'Amazon',
      nome: /** @type {any} */ (l).nome || l.sku,
      link: l.asin ? `https://www.amazon.com.br/dp/${l.asin}` : null,
      unidades: l.unidades, lucroTotal: l.lucroTotal, moeda: l.moeda,
    })),
  };
}

/** @returns {ResumoPlataforma | null} */
function dadosShopee() {
  const st = shopeePainel.estado.status;
  if (st == null) return null;
  if (!st.connected) return { plataforma: 'Shopee', conectado: false, vendas: 0, pedidos: 0, liquido: null, noPrejuizo: 0, total: 0, linhas: [] };
  const r = shopeePainel.resumoLiquidoMargem();
  return {
    plataforma: 'Shopee', conectado: true,
    vendas: r.vendasTotais,
    pedidos: shopeePainel.estado.margem.pedidosAnalisados || 0,
    liquido: r.linhas.length ? r.liquidoTotal : null,
    noPrejuizo: r.noPrejuizo,
    total: r.linhas.length,
    linhas: r.linhas.map((l) => ({
      plataforma: 'Shopee', nome: /** @type {any} */ (l).nome, link: /** @type {any} */ (l).link,
      unidades: l.unidades, lucroTotal: l.lucroTotal, moeda: l.moeda,
    })),
  };
}

/** @returns {ResumoPlataforma | null} */
function dadosMl() {
  const e = mlPainel.estado;
  if (!e.resumo) return e.erro ? { plataforma: 'Mercado Livre', conectado: false, vendas: 0, pedidos: 0, liquido: null, noPrejuizo: 0, total: 0, linhas: [] } : null;
  const r = mlPainel.resumoLiquidoMl();
  return {
    plataforma: 'Mercado Livre', conectado: true,
    vendas: r.vendasTotais,
    pedidos: r.pedidos,
    liquido: r.linhas.length ? r.liquidoTotal : null,
    noPrejuizo: r.noPrejuizo,
    total: r.linhas.length,
    linhas: r.linhas.map((l) => ({
      plataforma: 'Mercado Livre', nome: l.titulo, link: l.link,
      unidades: l.unidades, lucroTotal: l.lucroTotal, moeda: 'BRL',
    })),
  };
}

function agregarTudo() {
  const partes = [dadosAmazon(), dadosShopee(), dadosMl()].filter(/** @returns {p is ResumoPlataforma} */ (p) => p != null);
  const vendas = partes.reduce((s, p) => s + p.vendas, 0);
  const pedidos = partes.reduce((s, p) => s + p.pedidos, 0);
  const comLiquido = partes.filter((p) => p.liquido != null);
  const liquido = comLiquido.length ? comLiquido.reduce((s, p) => s + (p.liquido || 0), 0) : null;
  const noPrejuizo = partes.reduce((s, p) => s + p.noPrejuizo, 0);
  const totalComCusto = partes.reduce((s, p) => s + p.total, 0);
  const linhas = partes.flatMap((p) => p.linhas);
  return { partes, vendas, pedidos, liquido, noPrejuizo, totalComCusto, linhas };
}

/** @param {string} rotulo @param {string} valor @param {string} [cor] */
function cartaoNumero(rotulo, valor, cor) {
  return Card({ compact: true, children: [
    h('div', { style: { color: 'var(--text-muted)', fontSize: '0.78rem', fontWeight: '600' } }, rotulo),
    h('div', { style: { fontSize: '1.4rem', fontWeight: '700', color: cor || 'var(--text-title)', marginTop: '0.2rem' } }, valor),
  ] });
}

function tela() {
  if (!carregouUmaVez) {
    return Card({ eyebrow: 'Vendas · visão geral', children: h('p', { style: { color: 'var(--text-muted)' } }, 'Calculando vendas e líquido do Mercado Livre, Shopee e Amazon…') });
  }
  if (erro) {
    return Card({ eyebrow: 'Vendas · visão geral', action: acaoVisaoGeralHome(), children: h('div', {},
      h('p', { style: { color: 'var(--danger)' } }, 'Não foi possível montar o resumo agora.'),
      h('button', { className: 'btn btn-secondary btn-sm', attrs: { type: 'button' }, on: { click: () => carregarTudo() } }, 'Tentar de novo')) });
  }

  const g = agregarTudo();
  if (!g.partes.some((p) => p.conectado)) {
    return Card({
      eyebrow: 'Vendas · visão geral',
      title: 'Mercado Livre, Shopee e Amazon',
      action: acaoVisaoGeralHome(),
      children: EmptyState({
        icon: 'calculate', title: 'Nenhuma conta conectada ainda',
        children: 'Conecte o Mercado Livre, a Shopee ou a Amazon em Configurações pra ver aqui o resumo de vendas e líquido das três.',
      }),
    });
  }

  const comLiquido = g.partes.filter((p) => p.liquido != null);
  const maxAbsPlataforma = Math.max(...comLiquido.map((p) => Math.abs(/** @type {number} */ (p.liquido))), 1);
  const barrasPlataforma = h('div', { className: 'amp-liquido-lista' }, g.partes.map((p) => {
    if (!p.conectado) {
      return h('div', { className: 'amp-liquido-item' },
        h('span', { className: 'amp-liquido-sku' }, p.plataforma),
        h('span', { className: 'amp-liquido-valor is-estatico', style: { color: 'var(--text-muted)' } }, 'Não conectado'));
    }
    const positivo = (p.liquido || 0) >= 0;
    const largura = p.liquido != null ? Math.max(2, Math.round((Math.abs(p.liquido) / maxAbsPlataforma) * 50)) : 0;
    return h('div', { className: 'amp-liquido-item' },
      h('span', { className: 'amp-liquido-sku' }, p.plataforma, h('span', { className: 'amp-liquido-vendas' }, p.vendas + ' venda(s)')),
      h('span', { className: 'amp-liquido-valor is-estatico is-' + (positivo ? 'positivo' : 'negativo') },
        p.liquido == null ? 'Sem custo cadastrado' : (positivo ? '+ ' : '− ') + dinheiro(Math.abs(p.liquido), 'BRL')),
      h('div', { className: 'amp-liquido-trilha' },
        h('div', { className: 'amp-liquido-meio' }),
        h('div', { className: 'amp-liquido-barra is-' + (positivo ? 'positivo' : 'negativo'), style: { width: largura + '%' } })));
  }));

  const piores = [...g.linhas].filter((l) => l.lucroTotal < 0).sort((a, b) => a.lucroTotal - b.lucroTotal).slice(0, 10);
  const maxAbsProduto = Math.max(...piores.map((l) => Math.abs(l.lucroTotal)), 1);
  const listaPiores = piores.length
    ? h('div', { className: 'amp-liquido-lista' }, piores.map((l) => {
      const largura = Math.max(2, Math.round((Math.abs(l.lucroTotal) / maxAbsProduto) * 50));
      const nomeTag = l.link
        ? h('a', { className: 'amp-liquido-sku', attrs: { href: l.link, target: '_blank', rel: 'noopener noreferrer', title: 'Abrir anúncio' } },
          l.nome, h('span', { className: 'amp-liquido-vendas' }, l.plataforma + ' · ' + l.unidades + ' venda(s)'))
        : h('span', { className: 'amp-liquido-sku' }, l.nome, h('span', { className: 'amp-liquido-vendas' }, l.plataforma + ' · ' + l.unidades + ' venda(s)'));
      return h('div', { className: 'amp-liquido-item' },
        nomeTag,
        h('span', { className: 'amp-liquido-valor is-estatico is-negativo' }, '− ' + dinheiro(Math.abs(l.lucroTotal), l.moeda)),
        h('div', { className: 'amp-liquido-trilha' },
          h('div', { className: 'amp-liquido-meio' }),
          h('div', { className: 'amp-liquido-barra is-negativo', style: { width: largura + '%' } })));
    }))
    : h('p', { style: { color: 'var(--text-muted)', fontSize: '0.85rem' } }, 'Nenhum produto no prejuízo entre os que já têm custo cadastrado.');

  return Card({
    eyebrow: 'Vendas · visão geral',
    title: `Mercado Livre, Shopee e Amazon juntos (${diasVisaoGeral} dias)`,
    action: acaoVisaoGeralHome(),
    children: [
      h('div', { className: 'amp-numeros' },
        cartaoNumero(`Vendas (${diasVisaoGeral}d)`, String(g.vendas)),
        cartaoNumero(`Pedidos (${diasVisaoGeral}d)`, String(g.pedidos)),
        cartaoNumero('Líquido total', g.liquido == null ? '—' : (g.liquido >= 0 ? '+ ' : '− ') + dinheiro(Math.abs(g.liquido), 'BRL'),
          g.liquido == null ? undefined : (g.liquido >= 0 ? 'var(--success)' : 'var(--danger)')),
        cartaoNumero('No prejuízo', `${g.noPrejuizo} de ${g.totalComCusto}`, g.noPrejuizo > 0 ? 'var(--danger)' : 'var(--success)')),
      h('h3', { style: { fontSize: '0.85rem', color: 'var(--text-muted)', margin: '1rem 0 0.4rem' } }, 'Líquido por plataforma'),
      barrasPlataforma,
      h('h3', { style: { fontSize: '0.85rem', color: 'var(--text-muted)', margin: '1rem 0 0.4rem' } }, 'Produtos no prejuízo (clique pra abrir o anúncio)'),
      listaPiores,
    ],
  });
}

function desenhar() {
  const raiz = document.getElementById('home-resumo-raiz');
  if (!raiz) return;
  try {
    raiz.replaceChildren(tela());
  } catch (e) {
    console.error('[Impoclick] falha ao desenhar o resumo consolidado:', e);
  }
}

async function abrir() {
  desenhar();
  await carregarTudo();
}

// Chamado por renderHomeDashboard() em app.js — não um listener próprio de
// 'impoclick:tela' (ver nota no topo do arquivo).
/** @type {any} */ (window).__renderHomeResumo = abrir;
