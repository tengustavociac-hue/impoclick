const crypto = require('crypto');
const zlib = require('zlib');
const { mlFetch, itemsMultiget, supabaseAdmin, getVerifiedUserId, requireAccess } = require('./_ml-helper');
const { amazonFetch, AMAZON_MARKETPLACE_ID } = require('./_amazon-helper');
const { conferirRelatorioGasto } = require('./_amazon-ads-helper');
const { shopeeFetch, getShopeeToken } = require('./_shopee-helper');
const { tinyFetch, normalizarProdutoTiny } = require('./_tiny-helper');
const { lerRelatorioAfiliadosMl } = require('./_xlsx-helper');

// Amazon (?provider=amazon) mora aqui pelo mesmo motivo do comentário acima:
// teto de 12 funções da Vercel. Nada do Mercado Livre abaixo foi alterado —
// este branch sai antes de qualquer lógica do ML.
//
// GET  sem action        -> status da conexão (confirma o token chamando
//                            /sellers/v1/marketplaceParticipations, o único
//                            endpoint "leve" da SP-API que não exige filtro
//                            de pedido/produto nenhum)
// GET  action=pedidos     -> Orders API, paginado (nextToken)
// GET  action=financas    -> taxas cobradas pela Amazon num pedido (Finances
//                             API), para a margem pós-Amazon
// POST                    -> desconecta (apaga os tokens salvos)
async function statusAmazon(req, res) {
    const userId = await requireAccess(req, res, true);
    if (!userId) return;

    if (!supabaseAdmin) {
        return res.status(500).json({ connected: false, error: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY não configurados na Vercel.' });
    }
    const { data: perfil, error: erroPerfil } = await supabaseAdmin
        .from('profiles')
        .select('amazon_refresh_token')
        .eq('id', userId)
        .maybeSingle();
    if (erroPerfil) return res.status(500).json({ connected: false, error: erroPerfil.message });
    if (!perfil || !perfil.amazon_refresh_token) return res.json({ connected: false, motivo: 'nao_conectado' });

    try {
        const resp = await amazonFetch(userId, '/sellers/v1/marketplaceParticipations');
        if (resp.status === 401) return res.json({ connected: false, motivo: 'expirado' });
        if (!resp.ok) return res.status(resp.status).json({ connected: false });

        const data = await resp.json();
        const participacoes = Array.isArray(data.payload) ? data.payload : [];
        res.json({
            connected: true,
            marketplaces: participacoes.map((p) => ({
                marketplaceId: p.marketplace && p.marketplace.id,
                nome: p.marketplace && p.marketplace.name,
                participando: !!(p.participation && p.participation.isParticipating),
            })),
        });
    } catch (err) {
        const msg = (err && err.message) || '';
        if (/não conectada|Falha ao renovar token da Amazon/.test(msg)) {
            return res.json({ connected: false, motivo: 'expirado' });
        }
        res.status(500).json({ connected: false, error: msg });
    }
}

async function disconnectAmazon(req, res) {
    const userId = await getVerifiedUserId(req);
    if (!userId) return res.status(401).json({ connected: false, error: 'Sessão inválida ou expirada. Faça login novamente.' });
    if (!supabaseAdmin) {
        return res.status(500).json({ error: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY não configurados na Vercel.' });
    }
    try {
        const { error } = await supabaseAdmin
            .from('profiles')
            .update({
                amazon_access_token: null,
                amazon_refresh_token: null,
                amazon_token_expires_at: null,
                amazon_selling_partner_id: null,
            })
            .eq('id', userId);

        if (error) {
            console.error('Erro ao desconectar conta Amazon:', error);
            return res.status(500).json({ error: 'Erro ao desconectar a conta da Amazon.' });
        }
        return res.json({ disconnected: true });
    } catch (err) {
        console.error('Erro no amazon-disconnect:', err);
        return res.status(500).json({ error: err.message });
    }
}

// Pedidos dos últimos 30 dias por padrão (?createdAfter troca a janela).
// NextToken devolvido é repassado pelo chamador em ?nextToken para a página
// seguinte — sem looping aqui dentro: ao contrário do resumo do ML, ainda não
// sabemos o volume típico de pedidos Amazon do usuário, então não faz sentido
// arriscar estourar o tempo da função varrendo tudo de uma vez.
// A Amazon devolve sempre do pedido mais ANTIGO pro mais novo dentro da
// janela de CreatedAfter — testamos SortOrder=Descending de verdade (request
// real contra a conta) e o parâmetro não muda nada, a v0 do Orders API não
// respeita. Por isso o gráfico "pedidos por dia" usa handleAmazonPedidosRecentes
// (abaixo), que segue o NextToken até cobrir os últimos 14 dias de verdade,
// em vez de confiar só nesta primeira página.
async function handleAmazonPedidos(req, res, userId) {
    const params = new URLSearchParams({ MarketplaceIds: AMAZON_MARKETPLACE_ID });
    params.set('CreatedAfter', req.query.createdAfter || new Date(Date.now() - 30 * 86400000).toISOString());
    if (req.query.nextToken) params.set('NextToken', req.query.nextToken);

    const resp = await amazonFetch(userId, `/orders/v0/orders?${params.toString()}`);
    if (!resp.ok) return res.status(resp.status).json({ error: await resp.text() });

    const data = await resp.json();
    const payload = data.payload || {};
    const pedidos = (payload.Orders || []).map((o) => ({
        id: o.AmazonOrderId,
        status: o.OrderStatus,
        criadoEm: o.PurchaseDate,
        atualizadoEm: o.LastUpdateDate,
        total: o.OrderTotal ? Number(o.OrderTotal.Amount) : null,
        moeda: o.OrderTotal ? o.OrderTotal.CurrencyCode : null,
        canal: o.SalesChannel || null,
        itensEnviados: o.NumberOfItemsShipped != null ? o.NumberOfItemsShipped : null,
        itensPendentes: o.NumberOfItemsUnshipped != null ? o.NumberOfItemsUnshipped : null,
    }));

    res.json({ pedidos, nextToken: payload.NextToken || null });
}

const AMAZON_RECENTES_PEDIDOS_LIMITE = 600;

// Pedidos dos últimos N dias (?dias=, padrão 30), de verdade, pro resumo e
// pro gráfico do painel. Segue o NextToken até não sobrar mais página (a
// última sempre chega perto de "agora", já que não há CreatedBefore) ou até
// o teto de segurança — diferente de handleAmazonPedidos, que devolve só a
// primeira página (a mais antiga da janela) pra tabela paginar. O Orders API
// também tem rajada curta (visto em produção: 429 depois de poucas chamadas
// seguidas numa conta de volume alto) — por isso o retry único no 429 e o
// "cortado" sendo marcado também quando uma página no meio do loop falha,
// não só quando bate o teto de segurança.
async function handleAmazonPedidosRecentes(req, res, userId) {
    const dias = Math.min(90, Math.max(1, Number(req.query.dias) || 30));
    const createdAfter = new Date(Date.now() - dias * 86400000).toISOString();
    const brutos = [];
    let nextToken = null;
    let primeiraPaginaFalhou = false;
    let parouPorErro = false;
    do {
        const params = new URLSearchParams({ MarketplaceIds: AMAZON_MARKETPLACE_ID });
        if (nextToken) params.set('NextToken', nextToken);
        else params.set('CreatedAfter', createdAfter);
        let resp = await amazonFetch(userId, `/orders/v0/orders?${params.toString()}`);
        // Uma tentativa extra no 429 — o Orders API tem rajada curta, e sem
        // isso uma página no meio do loop já encerrava tudo antes da hora.
        if (resp.status === 429) {
            await new Promise((r) => setTimeout(r, 3000));
            resp = await amazonFetch(userId, `/orders/v0/orders?${params.toString()}`);
        }
        if (!resp.ok) { if (!nextToken) primeiraPaginaFalhou = true; else parouPorErro = true; break; }
        const data = await resp.json();
        const payload = data.payload || {};
        brutos.push(...(payload.Orders || []));
        nextToken = payload.NextToken || null;
    } while (nextToken && brutos.length < AMAZON_RECENTES_PEDIDOS_LIMITE);

    // Página 1 falhando (ex.: 429 de quota) não é "zero pedidos" — sem isso o
    // painel mostrava resumo vazio como se a conta não tivesse vendido nada.
    if (primeiraPaginaFalhou) return res.status(503).json({ error: 'Amazon indisponível ou quota excedida; tente de novo em instantes.' });

    const pedidos = brutos.map((o) => ({
        id: o.AmazonOrderId,
        status: o.OrderStatus,
        criadoEm: o.PurchaseDate,
        total: o.OrderTotal ? Number(o.OrderTotal.Amount) : null,
        moeda: o.OrderTotal ? o.OrderTotal.CurrencyCode : null,
    }));
    res.json({ pedidos, cortado: brutos.length >= AMAZON_RECENTES_PEDIDOS_LIMITE || parouPorErro });
}

// Taxas que a Amazon cobrou num pedido específico — o dado que falta para
// fechar a margem pós-Amazon (preço de venda já vem no /orders). O payload da
// Finances API tem MUITOS tipos de evento possíveis (reembolso, cupom,
// serviço...); somamos aqui só as tarifas por item vendido (ItemFeeList, a
// comissão + tarifa de armazenagem/logística do pedido) e devolvemos também o
// payload bruto, para o que ainda não cobrimos não ficar escondido.
//
// O valor do dinheiro vem em `CurrencyAmount` (não `Amount` — testado contra
// um pedido real: a chamada respondia 200 e `taxasCobradas` sempre dava 0
// porque o campo lido não existia na resposta).
async function handleAmazonFinancas(req, res, userId) {
    const orderId = req.query.orderId;
    if (!orderId) return res.status(400).json({ error: 'Parâmetro orderId é obrigatório.' });

    const resp = await amazonFetch(userId, `/finances/v0/orders/${encodeURIComponent(orderId)}/financialEvents`);
    if (!resp.ok) return res.status(resp.status).json({ error: await resp.text() });

    const data = await resp.json();
    const eventos = (data.payload && data.payload.FinancialEvents) || {};

    let taxas = 0;
    let moeda = null;
    (eventos.ShipmentEventList || []).forEach((shipment) => {
        (shipment.ShipmentItemList || []).forEach((item) => {
            (item.ItemFeeList || []).forEach((fee) => {
                if (fee.FeeAmount && typeof fee.FeeAmount.CurrencyAmount !== 'undefined') {
                    taxas += Math.abs(Number(fee.FeeAmount.CurrencyAmount) || 0);
                    moeda = moeda || fee.FeeAmount.CurrencyCode;
                }
            });
        });
    });

    res.json({ orderId, taxasCobradas: taxas, moeda, bruto: eventos });
}

// Limite pra caber nos 60s da function (maxDuration no fim do arquivo) e não
// estourar o rate limit da Finances API.
//
// ANTES, isso chamava /finances/v0/orders/{id}/financialEvents — uma chamada
// por PEDIDO (mesma API do "Ver taxas"). Com rajada de ~30 e depois só 0,5
// req/s, uma conta com algumas centenas de pedidos em 30 dias levava vários
// minutos (e vários cliques) pra completar. A Finances API tem um endpoint de
// LISTAGEM por período — /finances/v0/financialEvents (PostedAfter/
// PostedBefore) — que devolve até 100 pedidos EMBARCADOS por chamada, em vez
// de 1. Trocar pra esse endpoint derruba o número de chamadas em ~100x: uma
// conta de 300 pedidos/mês passa de ~300 chamadas pra ~3.
const AMAZON_MARGEM_ORCAMENTO_MS = 35000; // sobra ~25s de folga para o resto da function
const AMAZON_MARGEM_PAUSA_MS = 1100; // ~0,9 req/s de regime, abaixo do 1 req/s de rajada mas sem desperdiçar tempo
const AMAZON_MARGEM_RESULTADOS_POR_PAGINA = 100; // teto da própria API

// Margem por SKU dos últimos 30 dias: agrega preço e taxas REAIS de cada
// pedido embarcado no período (ShipmentEventList da Finances API, por item
// em vez de por pedido). Não existe um jeito de estimar a taxa de um anúncio
// sem venda — a API que faria isso (Product Fees API, getMyFeesEstimateForSKU)
// exige o escopo "Precificação", que não foi pedido no registro do app (ver
// api/_amazon-helper.js e a memória do projeto) — por isso só cobre quem já
// vendeu no período.
const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function handleAmazonMargem(req, res, userId) {
    // ?nextToken= retoma de onde a página anterior parou — sem isso, cada
    // clique em "Calcular margem" refazia a mesma primeira página de novo
    // (a Amazon sempre devolve do evento mais antigo pro mais novo dentro da
    // janela), e "Unidades (30d)" nunca completava o período de verdade.
    let nextToken = req.query.nextToken ? String(req.query.nextToken) : null;
    const primeiroToken = nextToken;

    const porSku = {};
    let eventosProcessados = 0;
    let paginasComErro = 0;
    let cortadoPorTempo = false;
    const inicio = Date.now();

    do {
        if (Date.now() - inicio > AMAZON_MARGEM_ORCAMENTO_MS) { cortadoPorTempo = true; break; }
        const params = new URLSearchParams({ MaxResultsPerPage: String(AMAZON_MARGEM_RESULTADOS_POR_PAGINA) });
        if (nextToken) {
            params.set('NextToken', nextToken);
        } else {
            params.set('PostedAfter', req.query.createdAfter || new Date(Date.now() - 30 * 86400000).toISOString());
            // A API rejeita PostedBefore muito colado em "agora" (consistência
            // eventual dos últimos minutos) — 2 min de folga evita 400 à toa.
            params.set('PostedBefore', new Date(Date.now() - 2 * 60000).toISOString());
        }

        let resp = await amazonFetch(userId, `/finances/v0/financialEvents?${params.toString()}`);
        // Rajada (~30 chamadas) esgotada: espera e tenta mais uma vez em vez
        // de desistir de cara — 429 aqui é esperado em contas com volume.
        if (resp.status === 429) {
            await esperar(AMAZON_MARGEM_PAUSA_MS);
            resp = await amazonFetch(userId, `/finances/v0/financialEvents?${params.toString()}`);
        }
        if (!resp.ok) {
            // 1ª página falhando é erro de verdade (token expirado, etc.) —
            // no meio da varredura, mantém o nextToken que já tínhamos pra
            // tentar essa mesma página nua próxima vez, em vez de perder o
            // lugar.
            if (nextToken === primeiroToken) return res.status(resp.status).json({ error: await resp.text() });
            paginasComErro++;
            break;
        }

        const data = await resp.json();
        const payload = data.payload || {};
        const shipments = (payload.FinancialEvents && payload.FinancialEvents.ShipmentEventList) || [];
        eventosProcessados += shipments.length;
        shipments.forEach((shipment) => {
            (shipment.ShipmentItemList || []).forEach((item) => {
                const sku = item.SellerSKU;
                if (!sku) return;
                const qtd = Number(item.QuantityShipped) || 1;
                // "Principal" é o preço do item vendido, sem frete nem
                // imposto cobrado do comprador — os outros ChargeType
                // (Tax, ShippingCharge...) não são receita do vendedor.
                const receitaItem = (item.ItemChargeList || [])
                    .filter((c) => c.ChargeType === 'Principal')
                    .reduce((soma, c) => soma + (Number(c.ChargeAmount && c.ChargeAmount.CurrencyAmount) || 0), 0);
                let taxasItem = 0;
                let moeda = null;
                const porTipoItem = {};
                (item.ItemFeeList || []).forEach((fee) => {
                    if (fee.FeeAmount && typeof fee.FeeAmount.CurrencyAmount !== 'undefined') {
                        const valor = Math.abs(Number(fee.FeeAmount.CurrencyAmount) || 0);
                        const tipo = fee.FeeType || 'Outra';
                        taxasItem += valor;
                        porTipoItem[tipo] = (porTipoItem[tipo] || 0) + valor;
                        moeda = moeda || fee.FeeAmount.CurrencyCode;
                    }
                });
                if (!porSku[sku]) porSku[sku] = { sku, unidades: 0, receita: 0, taxas: 0, porTipo: {}, moeda: null, pedidos: 0 };
                porSku[sku].unidades += qtd;
                porSku[sku].receita += receitaItem;
                porSku[sku].taxas += taxasItem;
                porSku[sku].moeda = porSku[sku].moeda || moeda;
                porSku[sku].pedidos += 1;
                Object.entries(porTipoItem).forEach(([tipo, valor]) => {
                    porSku[sku].porTipo[tipo] = (porSku[sku].porTipo[tipo] || 0) + valor;
                });
            });
        });

        nextToken = payload.NextToken || null;
        if (nextToken) await esperar(AMAZON_MARGEM_PAUSA_MS);
    } while (nextToken);

    // ASIN e nome do produto só existem no relatório de catálogo (cache em
    // profiles, gerado à parte em Custos de produto) — o Finances API não
    // devolve nenhum dos dois, só SKU. Sem relatório gerado ainda, o item
    // fica sem link e sem nome (não é erro).
    let asinPorSku = {};
    let tituloPorSku = {};
    try {
        const { data: perfilAsin } = await supabaseAdmin.from('profiles').select('amazon_catalog_items').eq('id', userId).maybeSingle();
        for (const it of (perfilAsin && perfilAsin.amazon_catalog_items) || []) {
            if (it.sku && it.asin) asinPorSku[it.sku] = it.asin;
            if (it.sku && it.titulo) tituloPorSku[it.sku] = it.titulo;
        }
    } catch (e) { /* sem cache, item fica sem link e sem nome */ }

    // Valores BRUTOS (somas, não médias por unidade) — o front acumula isso
    // de várias páginas (uma por nextToken) antes de derivar
    // precoMedioUn/taxaMediaUn, pra uma conta grande que precise de mais de
    // uma chamada ainda somar certo em vez de sobrescrever.
    const itens = Object.values(porSku)
        .map((it) => ({
            sku: it.sku,
            unidades: it.unidades,
            receita: it.receita,
            taxas: it.taxas,
            porTipo: it.porTipo,
            moeda: it.moeda,
            pedidos: it.pedidos,
            asin: asinPorSku[normalizarSkuAmazon(it.sku)] || null,
            titulo: tituloPorSku[normalizarSkuAmazon(it.sku)] || null,
        }))
        .sort((a, b) => b.unidades - a.unidades);

    res.json({
        itens, pedidosAnalisados: eventosProcessados, pedidosComErro: paginasComErro,
        proximoToken: nextToken,
        cortado: !!nextToken || cortadoPorTempo,
    });
}

// ── Margem da Amazon e da Shopee pré-calculada em segundo plano ─────────
//
// handleAmazonMargem/handleShopeeMargem (acima e abaixo) recalculam tudo do
// zero toda vez que a tela abre — na Amazon isso já leva até ~35s, e na
// Shopee (uma chamada de escrow POR PEDIDO) pode levar bem mais, com várias
// rodadas automáticas no front. Um cron (GitHub Actions a cada 15 min, ver
// handleMargemCron) roda o mesmo cálculo em segundo plano, guarda pronto
// numa tabela (margem_cache, uma linha por usuário e por plataforma — ver
// supabase/margem_cache.sql) e deixa cada item com um balde por dia
// (porDia), pro mesmo truque do Mercado Livre: qualquer período de 7 a 90
// dias é um recorte instantâneo do cache de 90 dias, sem reler a API de
// novo. action=margem-cache lê; se ainda não tiver nada pronto, a tela cai
// de volta no cálculo ao vivo de sempre.
const MARGEM_CRON_DIAS = 90;
const MARGEM_CRON_ORCAMENTO_GERAL_MS = 55000; // rodada inteira (Amazon + Shopee), dentro dos 60s da function
const MARGEM_CRON_ORCAMENTO_POR_USUARIO_MS = 25000; // por usuário, por tick — as duas plataformas dividem a mesma rodada
const MARGEM_CRON_REFRESH_MS = 20 * 60 * 1000; // não recomeça um resumo com menos de 20 min

/** Dia no calendário de Brasília ("AAAA-MM-DD"): o vendedor conta o dia dele. */
function diaBrasilia(quando) {
    return new Date(quando).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}
function somarDiasIso(dia, n) {
    return new Date(Date.parse(`${dia}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
}

async function lerMargemCache(userId, plataforma) {
    const { data, error } = await supabaseAdmin
        .from('margem_cache')
        .select('resumo, resumo_em, fase, progresso, erro')
        .eq('user_id', userId)
        .eq('plataforma', plataforma)
        .maybeSingle();
    if (error) throw new Error(error.message);
    return data;
}

async function salvarMargemCache(userId, plataforma, campos) {
    await supabaseAdmin.from('margem_cache').upsert({
        user_id: userId, plataforma, atualizado_em: new Date().toISOString(), ...campos,
    }, { onConflict: 'user_id,plataforma' });
}

/**
 * Um passo do pré-cálculo da margem da Amazon: igual ao handleAmazonMargem
 * de cima, mas paginando sozinho (sem depender da tela clicar "Continuar")
 * e guardando um balde por dia (porDia) em cada SKU, usando o PostedDate de
 * cada ShipmentEvent — é o que deixa fatiarMargemCacheAmazon recortar
 * qualquer período sem nova chamada à Finances API.
 */
async function cicloMargemCronAmazon(userId, orcamentoMs) {
    const inicioTick = Date.now();
    const linha = await lerMargemCache(userId, 'amazon');

    let progresso = linha && linha.fase ? linha.progresso : null;
    // progresso de ciclo começado ANTES desta correção (sem proximoDe ou sem
    // eventosPorDia) ainda carrega o NextToken antigo, já vencido, ou não tem
    // como recortar "Pedidos" pelo período — reaproveitar só o cursor e
    // manter os totais já somados em porSku contaria tudo em dobro ao
    // recomeçar da data original. Mais seguro descartar e reiniciar o ciclo
    // do zero (custo único, só pra quem está preso nesse formato antigo).
    if (progresso && (!progresso.proximoDe || !progresso.eventosPorDia)) progresso = null;
    if (!progresso) {
        if (linha && linha.resumo_em && Date.now() - new Date(linha.resumo_em).getTime() < MARGEM_CRON_REFRESH_MS) {
            return 'resumo ainda fresco, nada a fazer';
        }
        progresso = {
            porSku: {}, nextToken: null, eventosProcessados: 0, paginasComErro: 0, falhasConsecutivas: 0,
            ultimoPostedDate: null, eventosPorDia: {},
            de: new Date(Date.now() - MARGEM_CRON_DIAS * 86400000).toISOString(),
            ate: new Date(Date.now() - 2 * 60000).toISOString(),
        };
        progresso.proximoDe = progresso.de;
    }
    if (typeof progresso.falhasConsecutivas !== 'number') progresso.falhasConsecutivas = 0;

    // Retoma no PRÓXIMO ciclo do cron (até 15 min depois) pelo instante do
    // último evento confirmado, NUNCA pelo NextToken da Amazon — confirmado em
    // produção que esse token tem TTL curto (erro "Time to live (TTL) exceeded
    // of next token" ao reaproveitar um salvo num ciclo anterior), então
    // guardá-lo pra usar 15 min depois sempre falha. O próximo ciclo recomeça
    // do zero dali com PostedAfter/PostedBefore, sem token nenhum. Dentro do
    // MESMO ciclo (páginas seguidas, ~1s de intervalo) o NextToken continua
    // sendo usado normalmente — não dá tempo de expirar.
    const salvarPraProximoCiclo = async (erro) => {
        if (progresso.ultimoPostedDate) {
            progresso.proximoDe = new Date(new Date(progresso.ultimoPostedDate).getTime() + 1000).toISOString();
        }
        progresso.nextToken = null;
        await salvarMargemCache(userId, 'amazon', { fase: 'eventos', progresso, erro: erro || null });
    };

    let terminou = false;
    let desistiu = false;
    do {
        if (Date.now() - inicioTick > orcamentoMs) break;

        const params = new URLSearchParams({ MaxResultsPerPage: String(AMAZON_MARGEM_RESULTADOS_POR_PAGINA) });
        if (progresso.nextToken) params.set('NextToken', progresso.nextToken);
        else { params.set('PostedAfter', progresso.proximoDe); params.set('PostedBefore', progresso.ate); }

        let resp = await amazonFetch(userId, `/finances/v0/financialEvents?${params.toString()}`);
        if (resp.status === 429) {
            await esperar(AMAZON_MARGEM_PAUSA_MS);
            resp = await amazonFetch(userId, `/finances/v0/financialEvents?${params.toString()}`);
        }
        if (!resp.ok) {
            progresso.paginasComErro += 1;
            progresso.falhasConsecutivas += 1;
            const corpoErro = await resp.text();
            // Erro bem no início (nada ainda acumulado) é desconexão de
            // verdade — registra o erro e tenta de novo no próximo tick, sem
            // fechar um resumo vazio.
            if (progresso.eventosProcessados === 0 && !progresso.nextToken) {
                await salvarMargemCache(userId, 'amazon', { fase: 'eventos', progresso, erro: corpoErro });
                return 'erro na primeira página, tenta de novo no próximo ciclo';
            }
            if (progresso.falhasConsecutivas < 5) {
                await salvarPraProximoCiclo(corpoErro);
                return `erro no meio da varredura (${progresso.falhasConsecutivas}ª vez), tenta de novo a partir do último evento confirmado`;
            }
            // Mesma página falhando 5 ciclos seguidos: desiste do resto do
            // período pra não travar pra sempre, e fecha com o que já tem.
            desistiu = true;
            terminou = true;
            break;
        }
        progresso.falhasConsecutivas = 0;

        const data = await resp.json();
        const payload = data.payload || {};
        const shipments = (payload.FinancialEvents && payload.FinancialEvents.ShipmentEventList) || [];
        progresso.eventosProcessados += shipments.length;
        shipments.forEach((shipment) => {
            const dia = shipment.PostedDate ? diaBrasilia(shipment.PostedDate) : null;
            if (shipment.PostedDate && (!progresso.ultimoPostedDate || shipment.PostedDate > progresso.ultimoPostedDate)) {
                progresso.ultimoPostedDate = shipment.PostedDate;
            }
            // eventosPorDia é o total da conta inteira nesse dia (todos os
            // SKUs), pra "Pedidos" no resumo bater com o período escolhido —
            // eventosProcessados sozinho é só o total do ciclo de 90 dias
            // inteiro, nunca recortado por período.
            if (dia) progresso.eventosPorDia[dia] = (progresso.eventosPorDia[dia] || 0) + 1;
            (shipment.ShipmentItemList || []).forEach((item) => {
                const sku = item.SellerSKU;
                if (!sku) return;
                const qtd = Number(item.QuantityShipped) || 1;
                const receitaItem = (item.ItemChargeList || [])
                    .filter((c) => c.ChargeType === 'Principal')
                    .reduce((soma, c) => soma + (Number(c.ChargeAmount && c.ChargeAmount.CurrencyAmount) || 0), 0);
                let taxasItem = 0;
                let moeda = null;
                const porTipoItem = {};
                (item.ItemFeeList || []).forEach((fee) => {
                    if (fee.FeeAmount && typeof fee.FeeAmount.CurrencyAmount !== 'undefined') {
                        const valor = Math.abs(Number(fee.FeeAmount.CurrencyAmount) || 0);
                        const tipo = fee.FeeType || 'Outra';
                        taxasItem += valor;
                        porTipoItem[tipo] = (porTipoItem[tipo] || 0) + valor;
                        moeda = moeda || fee.FeeAmount.CurrencyCode;
                    }
                });
                if (!progresso.porSku[sku]) progresso.porSku[sku] = { sku, unidades: 0, receita: 0, taxas: 0, porTipo: {}, moeda: null, pedidos: 0, porDia: {} };
                const linha2 = progresso.porSku[sku];
                linha2.unidades += qtd;
                linha2.receita += receitaItem;
                linha2.taxas += taxasItem;
                linha2.moeda = linha2.moeda || moeda;
                linha2.pedidos += 1;
                Object.entries(porTipoItem).forEach(([tipo, valor]) => {
                    linha2.porTipo[tipo] = (linha2.porTipo[tipo] || 0) + valor;
                });
                if (dia) {
                    const bucket = linha2.porDia[dia] || (linha2.porDia[dia] = { unidades: 0, receita: 0, taxas: 0, porTipo: {}, pedidos: 0 });
                    bucket.unidades += qtd;
                    bucket.receita += receitaItem;
                    bucket.taxas += taxasItem;
                    bucket.pedidos += 1;
                    Object.entries(porTipoItem).forEach(([tipo, valor]) => {
                        bucket.porTipo[tipo] = (bucket.porTipo[tipo] || 0) + valor;
                    });
                }
            });
        });

        progresso.nextToken = payload.NextToken || null;
        if (!progresso.nextToken) { terminou = true; break; }
        await esperar(AMAZON_MARGEM_PAUSA_MS);
    } while (progresso.nextToken);

    if (!terminou) {
        await salvarPraProximoCiclo(null);
        return `parcial: ${progresso.eventosProcessados} evento(s), continua no próximo ciclo a partir do último evento confirmado`;
    }

    let asinPorSku = {};
    let tituloPorSku = {};
    try {
        const { data: perfilAsin } = await supabaseAdmin.from('profiles').select('amazon_catalog_items').eq('id', userId).maybeSingle();
        for (const it of (perfilAsin && perfilAsin.amazon_catalog_items) || []) {
            if (it.sku && it.asin) asinPorSku[it.sku] = it.asin;
            if (it.sku && it.titulo) tituloPorSku[it.sku] = it.titulo;
        }
    } catch (e) { /* sem cache, item fica sem link e sem nome */ }

    const itens = Object.values(progresso.porSku)
        .map((it) => ({
            sku: it.sku, unidades: it.unidades, receita: it.receita, taxas: it.taxas, porTipo: it.porTipo,
            moeda: it.moeda, pedidos: it.pedidos, porDia: it.porDia,
            asin: asinPorSku[normalizarSkuAmazon(it.sku)] || null,
            titulo: tituloPorSku[normalizarSkuAmazon(it.sku)] || null,
        }))
        .sort((a, b) => b.unidades - a.unidades);

    const resumoFinal = {
        periodo: { de: progresso.de, ate: progresso.ate, dias: MARGEM_CRON_DIAS },
        itens, pedidosAnalisados: progresso.eventosProcessados, pedidosComErro: progresso.paginasComErro,
        eventosPorDia: progresso.eventosPorDia,
        cortado: desistiu,
    };
    await salvarMargemCache(userId, 'amazon', { resumo: resumoFinal, resumo_em: new Date().toISOString(), fase: null, progresso: null, erro: null });
    return `resumo completo: ${itens.length} SKU(s), ${progresso.eventosProcessados} evento(s)`;
}

/**
 * Recorta o cache de 90 dias da Amazon pro período pedido, somando só os
 * dias que interessam de cada SKU (porDia) — mesma ideia do
 * fatiarResumoCache do Mercado Livre (ver api/ml-market.js).
 */
function fatiarMargemCacheAmazon(resumoCompleto, diasSolicitados) {
    if (diasSolicitados >= resumoCompleto.periodo.dias) return resumoCompleto;

    const ate = diaBrasilia(resumoCompleto.periodo.ate);
    const de = somarDiasIso(ate, -(diasSolicitados - 1));
    const dentroDoPeriodo = (dia) => dia >= de && dia <= ate;

    const itens = [];
    for (const it of resumoCompleto.itens) {
        let unidades = 0;
        let receita = 0;
        let taxas = 0;
        let pedidos = 0;
        const porTipo = {};
        for (const [dia, b] of Object.entries(it.porDia || {})) {
            if (!dentroDoPeriodo(dia)) continue;
            unidades += b.unidades;
            receita += b.receita;
            taxas += b.taxas;
            pedidos += b.pedidos || 0;
            Object.entries(b.porTipo || {}).forEach(([tipo, valor]) => {
                porTipo[tipo] = (porTipo[tipo] || 0) + valor;
            });
        }
        if (unidades <= 0) continue; // sem venda neste período menor — não aparece
        itens.push({ ...it, unidades, receita, taxas, porTipo, pedidos });
    }
    itens.sort((a, b) => b.unidades - a.unidades);

    // pedidosAnalisados do resumo completo é o total do ciclo de 90 dias
    // inteiro — sem isto, trocar de período nunca mudava esse número (ver
    // eventosPorDia, somado por dia junto com os SKUs acima).
    let pedidosAnalisados = 0;
    for (const [dia, n] of Object.entries(resumoCompleto.eventosPorDia || {})) {
        if (dentroDoPeriodo(dia)) pedidosAnalisados += n;
    }

    return {
        ...resumoCompleto,
        periodo: { de, ate, dias: diasSolicitados },
        itens, pedidosAnalisados,
    };
}

async function handleAmazonMargemCache(req, res, userId) {
    const linha = await lerMargemCache(userId, 'amazon');
    if (!linha || !linha.resumo) {
        return res.json({ pronto: false, calculando: !!(linha && linha.fase), erro: (linha && linha.erro) || null });
    }
    const dias = Math.min(90, Math.max(7, Number(req.query.dias) || linha.resumo.periodo.dias));
    res.json({
        pronto: true,
        resumo: fatiarMargemCacheAmazon(linha.resumo, dias),
        resumoEm: linha.resumo_em,
        calculando: !!linha.fase,
        erro: linha.erro || null,
    });
}

// Monitoramento de promoções (Selling Partner API Promotions, versão
// 2025-12-01) — mesma ideia da aba de promoções do Mercado Livre: mostrar o
// que está em vigor e o que já terminou, pra saber quando criar a próxima.
// A API é NOVA (lançada em 2026) e tem um limite de chamada bem baixo (visto
// na doc: 0.1 req/s, rajada de só 4) — por isso no máximo 2 páginas por
// clique aqui, nunca um loop até esgotar o cursor como no handleAmazonMargem.
const AMAZON_PROMO_STATUS_ROTULO = {
    RUNNING: 'Em vigor',
    UPCOMING: 'Agendada',
    PROCESSING: 'Processando',
    EXPIRED: 'Terminada',
    FAILED: 'Falhou',
    CANCELLING: 'Cancelando',
    CANCELLED: 'Cancelada',
};
const AMAZON_PROMO_TIPO_ROTULO = {
    DEAL: 'Oferta relâmpago (Deal)',
    COUPON: 'Cupom',
    PRICE_DISCOUNT: 'Desconto de preço',
    BASKET_BUILDING: 'Compre e ganhe (cesta)',
};

// ── Devoluções e cancelamentos do Mercado Livre ──────────────────────
//
// Mora aqui, e não em ml-market.js, por dois motivos: o teto de 12 funções da
// Vercel (nenhum arquivo novo em api/) e porque ml-market.js está sendo
// mexido em paralelo — este bloco é autocontido e não encosta em nada de lá.
//
// Endpoints usados (todos conferidos na doc oficial em 24/12/2026):
//   /post-purchase/v1/claims/search              lista as reclamações do vendedor
//   /post-purchase/v2/claims/{id}/returns        detalhe da devolução
//   /post-purchase/v1/claims/reasons/{reason}    texto legível do motivo
//   /post-purchase/v1/returns/{id}/reviews       laudo da triagem do ML
//   /orders/{id}                                 dinheiro: pago, estornado, comissão
//   /shipments/{id}/costs                        custo do frete da devolução
const ML_DEVOL_ORCAMENTO_MS = 35000;
const ML_DEVOL_LIMITE_PAGINA = 50; // doc: limit máx 100, default 30
const ML_DEVOL_CONCORRENCIA = 4;   // o ML limita rajada; 4 em paralelo é conservador

// A doc é explícita: data em range PRECISA de milissegundos, senão HTTP 400.
// `toISOString()` já devolve .000Z, então basta não reformatar.
/** @param {Date} d */
const isoMlComMs = (d) => d.toISOString();

/** Roda `tarefa` sobre `itens` com concorrência limitada, respeitando um prazo. */
async function emLotes(itens, tarefa, limite, prazoFim) {
    const saida = Array.from({ length: itens.length }, () => null);
    let proximo = 0;
    let estourou = false;
    const trabalhador = async () => {
        for (;;) {
            const i = proximo++;
            if (i >= itens.length) return;
            if (Date.now() > prazoFim) { estourou = true; return; }
            try {
                saida[i] = await tarefa(itens[i]);
            } catch (e) {
                saida[i] = null;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limite, itens.length) }, trabalhador));
    return { saida, estourou };
}

/** GET no ML que devolve o JSON ou null (sem derrubar a varredura inteira). */
async function jsonMlOuNulo(userId, caminho, rotulo) {
    try {
        const resp = await mlFetch(userId, caminho);
        if (!resp.ok) {
            console.log(`[ml-diag] ${rotulo} ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
            return null;
        }
        return await resp.json();
    } catch (e) {
        console.log(`[ml-diag] ${rotulo} falhou: ${e.message}`);
        return null;
    }
}

// O ML não é consistente aqui: a lista de campos da doc diz type "return",
// mas o exemplo de resposta da mesma página mostra "returns". Aceitar os dois
// é o que impede a tela de ficar vazia por causa de um "s".
const ML_TIPOS_DEVOLUCAO = new Set(['return', 'returns']);
const ML_TIPOS_CANCELAMENTO = new Set(['cancel_sale', 'cancel_purchase', 'ml_case']);

/** @param {any} c */
function claimEhDevolucao(c) {
    if (ML_TIPOS_DEVOLUCAO.has(c.type)) return true;
    return Array.isArray(c.related_entities) && c.related_entities.includes('return');
}

async function handleMlDevolucoes(req, res, userId) {
    const dias = Math.min(Math.max(Number(req.query.dias) || 30, 1), 180);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    // A doc trava offset + limit < 10000.
    if (offset + ML_DEVOL_LIMITE_PAGINA >= 10000) {
        return res.status(400).json({ error: 'Período longo demais para paginar no Mercado Livre (limite de 10 mil reclamações).' });
    }

    const { data: perfil } = await supabaseAdmin.from('profiles').select('ml_user_id').eq('id', userId).maybeSingle();
    const mlUserId = perfil && perfil.ml_user_id;
    if (!mlUserId) return res.status(400).json({ error: 'Conta do Mercado Livre não conectada.' });

    const ate = new Date(Date.now() - 60000);
    const de = new Date(Date.now() - dias * 86400000);
    const prazoFim = Date.now() + ML_DEVOL_ORCAMENTO_MS;

    // A busca do ML exige pelo menos um filtro "de verdade" e é chata sobre
    // quais contam. Mandar só players.user_id + players.role (que a doc
    // recomenda como base) foi recusado ao vivo com:
    //   400 bad_request_error / atLeastOneFilterProvided
    // A consulta que a própria doc marca como CORRETA inclui `status`, que é
    // filtro indiscutível — então é por status que se busca. São só dois
    // valores (opened/closed) e os dois importam: a reclamação FECHADA é
    // justamente a que já teve desfecho, que é o que esta tela confere.
    //
    // O `range` de data vai junto, mas numa segunda tentativa sem ele se o ML
    // reclamar: melhor trazer o período inteiro e filtrar aqui do que deixar
    // a tela vazia por causa de um parâmetro que o ML mudou de ideia sobre.
    const deMs = de.getTime();
    const ateMs = ate.getTime();

    /** @returns {Promise<{ claims: any[], total: number } | { erro: string, status: number }>} */
    const buscarPorStatus = async (statusClaim) => {
        const base = {
            'players.user_id': String(mlUserId),
            'players.role': 'respondent',
            status: statusClaim,
            limit: String(ML_DEVOL_LIMITE_PAGINA),
            offset: String(offset),
            sort: 'date_created:desc',
        };
        const comRange = new URLSearchParams({ ...base, range: `date_created:after:${isoMlComMs(de)},before:${isoMlComMs(ate)}` });
        const semRange = new URLSearchParams(base);

        for (const [variante, qs] of [['com range', comRange], ['sem range', semRange]]) {
            const resp = await mlFetch(userId, `/post-purchase/v1/claims/search?${qs.toString()}`);
            if (resp.ok) {
                const d = await resp.json();
                const lista = d.data || [];
                // Sem range, o corte de data é nosso. Com range, isto é inócuo.
                const noPeriodo = lista.filter((c) => {
                    const t = c.date_created ? new Date(c.date_created).getTime() : null;
                    return t == null || (t >= deMs && t <= ateMs);
                });
                console.log(`[ml-diag] claims/search ${statusClaim} (${variante}) ok: ${lista.length} vieram, ${noPeriodo.length} no período`);
                return { claims: noPeriodo, total: Number(d.paging && d.paging.total) || lista.length };
            }
            const texto = await resp.text();
            console.log(`[ml-diag] claims/search ${statusClaim} (${variante}) ${resp.status}: ${texto.slice(0, 300)}`);
            if (resp.status === 403) return { erro: 'O Mercado Livre recusou o acesso às reclamações (403). O aplicativo precisa da permissão de pós-venda (tópico "Post Purchase") habilitada em Minhas aplicações, em developers.mercadolivre.com.br.', status: 403 };
            // Só vale tentar de novo quando o problema é o filtro; o resto
            // (token, permissão) não melhora tirando o range.
            if (!/atLeastOneFilterProvided|invalid_query|invalid_params/i.test(texto)) {
                return { erro: `O Mercado Livre recusou a busca de reclamações: ${texto}`, status: resp.status };
            }
        }
        return { erro: 'O Mercado Livre recusou a busca de reclamações mesmo sem filtro de data. Isso costuma ser permissão de pós-venda faltando no aplicativo.', status: 400 };
    };

    const [abertas, fechadas] = await Promise.all([buscarPorStatus('opened'), buscarPorStatus('closed')]);
    // Só falha de verdade se as DUAS falharem: uma metade é melhor que nada,
    // e a tela avisa quando veio incompleta.
    if ('erro' in abertas && 'erro' in fechadas) {
        return res.status(abertas.status).json({ error: abertas.erro });
    }
    const claims = [
        ...('claims' in abertas ? abertas.claims : []),
        ...('claims' in fechadas ? fechadas.claims : []),
    ].sort((a, b) => String(b.date_created || '').localeCompare(String(a.date_created || '')));
    const totalGeral = ('total' in abertas ? abertas.total : 0) + ('total' in fechadas ? fechadas.total : 0);
    const paging = { total: totalGeral };
    const metadeFalhou = ('erro' in abertas) || ('erro' in fechadas);

    const devolucoes = claims.filter(claimEhDevolucao);
    const cancelamentos = claims.filter((c) => ML_TIPOS_CANCELAMENTO.has(c.type));

    // Detalhe da devolução: status do dinheiro, quantidades e envios.
    const r1 = await emLotes(devolucoes, async (c) =>
        await jsonMlOuNulo(userId, `/post-purchase/v2/claims/${c.id}/returns`, `returns ${c.id}`),
        ML_DEVOL_CONCORRENCIA, prazoFim);
    const retornoPorClaim = new Map();
    devolucoes.forEach((c, i) => { if (r1.saida[i]) retornoPorClaim.set(c.id, r1.saida[i]); });

    // Pedido: é de onde sai o dinheiro de verdade (pago, estornado, comissão).
    const idsPedido = [...new Set(claims
        .filter((c) => c.resource === 'order' && c.resource_id)
        .map((c) => String(c.resource_id)))];
    const r2 = await emLotes(idsPedido, async (id) =>
        await jsonMlOuNulo(userId, `/orders/${id}`, `order ${id}`),
        ML_DEVOL_CONCORRENCIA, prazoFim);
    const pedidoPorId = new Map();
    idsPedido.forEach((id, i) => { if (r2.saida[i]) pedidoPorId.set(id, r2.saida[i]); });

    // Motivo legível. Vários claims compartilham o mesmo reason_id, então a
    // consulta é por motivo DISTINTO — não por claim.
    const motivos = [...new Set(claims.map((c) => c.reason_id).filter(Boolean))];
    const r3 = await emLotes(motivos, async (rid) =>
        await jsonMlOuNulo(userId, `/post-purchase/v1/claims/reasons/${encodeURIComponent(rid)}`, `reason ${rid}`),
        ML_DEVOL_CONCORRENCIA, prazoFim);
    const motivoPorId = new Map();
    motivos.forEach((rid, i) => { if (r3.saida[i]) motivoPorId.set(rid, r3.saida[i]); });

    const montar = (c) => {
        const ret = retornoPorClaim.get(c.id) || null;
        const pedido = c.resource === 'order' ? (pedidoPorId.get(String(c.resource_id)) || null) : null;
        const motivo = motivoPorId.get(c.reason_id) || null;

        // Dinheiro: tudo do pedido, que é a fonte que o ML liquida de fato.
        let pago = null, estornado = null, comissao = null, moeda = null, frete = null;
        if (pedido) {
            moeda = pedido.currency_id || null;
            for (const pg of pedido.payments || []) {
                pago = (pago || 0) + (Number(pg.total_paid_amount) || 0);
                estornado = (estornado || 0) + (Number(pg.transaction_amount_refunded) || 0);
                comissao = (comissao || 0) + (Number(pg.marketplace_fee) || 0);
                frete = (frete || 0) + (Number(pg.shipping_cost) || 0);
            }
            // sale_fee por linha serve de reserva quando o pagamento não traz
            // marketplace_fee (acontece em pedido ainda não liquidado).
            if (!comissao) {
                comissao = (pedido.order_items || []).reduce(
                    (soma, l) => soma + (Number(l.sale_fee) || 0) * (Number(l.quantity) || 1), 0) || null;
            }
        }

        const itens = (pedido && pedido.order_items || []).map((l) => ({
            id: l.item && l.item.id,
            titulo: l.item && l.item.title,
            sku: (l.item && (l.item.seller_sku || l.item.seller_custom_field)) || null,
            quantidade: Number(l.quantity) || 1,
            precoUnit: Number(l.unit_price) || null,
            comissaoLinha: Number(l.sale_fee) || null,
        }));

        return {
            claimId: c.id,
            pedidoId: c.resource === 'order' ? String(c.resource_id) : null,
            tipo: c.type,
            etapa: c.stage,
            status: c.status,
            abertaEm: c.date_created || null,
            atualizadaEm: c.last_updated || null,
            parcial: c.quantity_type === 'partial',
            quantidadeReclamada: Number(c.claimed_quantity) || null,
            motivoId: c.reason_id || null,
            motivoTexto: motivo ? (motivo.detail || motivo.name || null) : null,
            motivoTipo: motivo && motivo.settings && Array.isArray(motivo.settings.rules_engine_triage)
                ? motivo.settings.rules_engine_triage[0] : null,
            resolucao: c.resolution ? {
                razao: c.resolution.reason || null,
                beneficiado: Array.isArray(c.resolution.benefited) ? c.resolution.benefited : [],
                fechadaPor: c.resolution.closed_by || null,
                cobertura: !!c.resolution.applied_coverage,
                data: c.resolution.date_created || null,
            } : null,
            devolucao: ret ? {
                id: ret.id,
                status: ret.status || null,
                statusDinheiro: ret.status_money || null,
                subtipo: ret.subtype || null,
                reembolsaQuando: ret.refund_at || null,
                criadaEm: ret.date_created || null,
                fechadaEm: ret.date_closed || null,
                revisaoIntermediaria: !!ret.intermediate_check,
                temLaudo: Array.isArray(ret.related_entities) && ret.related_entities.includes('reviews'),
                quantidades: (ret.orders || []).map((o) => ({
                    pedido: String(o.order_id), item: o.item_id,
                    total: Number(o.total_quantity) || null,
                    devolvida: Number(o.return_quantity) || null,
                    contexto: o.context_type || null,
                })),
                envios: (ret.shipments || []).map((e) => ({
                    id: e.shipment_id, status: e.status || null, tipo: e.type || null,
                    destino: (e.destination && e.destination.name) || null,
                })),
            } : null,
            dinheiro: { pago, estornado, comissao, frete, moeda },
            itens,
        };
    };

    res.json({
        periodo: { dias, de: isoMlComMs(de), ate: isoMlComMs(ate) },
        devolucoes: devolucoes.map(montar),
        cancelamentos: cancelamentos.map(montar),
        totalReclamacoes: Number(paging.total) || claims.length,
        offset,
        limite: ML_DEVOL_LIMITE_PAGINA,
        temMais: (Number(paging.total) || 0) > offset + claims.length,
        // `incompleto` avisa que o orçamento de tempo acabou antes de
        // enriquecer tudo: a lista veio, mas alguns detalhes estão nulos. É
        // diferente de "não existe" e a tela precisa saber distinguir.
        incompleto: r1.estourou || r2.estourou || r3.estourou || metadeFalhou,
    });
}

// Custo do frete da devolução e laudo da triagem: duas chamadas a mais por
// devolução, caras demais pra lista inteira. Ficam sob demanda, no detalhe.
async function handleMlDevolucaoDetalhe(req, res, userId) {
    const claimId = String(req.query.claimId || '').trim();
    if (!claimId) return res.status(400).json({ error: 'claimId não informado.' });

    const ret = await jsonMlOuNulo(userId, `/post-purchase/v2/claims/${encodeURIComponent(claimId)}/returns`, `returns ${claimId}`);
    const enviosIds = ret ? (ret.shipments || []).map((e) => e.shipment_id).filter(Boolean) : [];
    const prazoFim = Date.now() + 20000;

    const rc = await emLotes(enviosIds, async (id) =>
        await jsonMlOuNulo(userId, `/shipments/${id}/costs`, `costs ${id}`),
        ML_DEVOL_CONCORRENCIA, prazoFim);

    const custos = [];
    enviosIds.forEach((id, i) => {
        const c = rc.saida[i];
        if (!c) return;
        const env = (ret.shipments || []).find((e) => e.shipment_id === id) || {};
        // gross_amount é o custo cheio; receiver/sender dizem quanto cada
        // lado banca. É daqui que sai "quem pagou o frete da volta".
        custos.push({
            envio: id,
            tipo: env.type || null,
            destino: (env.destination && env.destination.name) || null,
            bruto: Number(c.gross_amount) || 0,
            vendedor: c.senders ? c.senders.reduce((s, x) => s + (Number(x.cost) || 0), 0)
                : (c.sender ? Number(c.sender.cost) || 0 : null),
            comprador: c.receiver ? Number(c.receiver.cost) || 0 : null,
        });
    });

    let laudo = null;
    if (ret && ret.id && Array.isArray(ret.related_entities) && ret.related_entities.includes('reviews')) {
        const rev = await jsonMlOuNulo(userId, `/post-purchase/v1/returns/${ret.id}/reviews`, `reviews ${ret.id}`);
        if (rev && Array.isArray(rev.reviews)) {
            laudo = rev.reviews.flatMap((r) => (r.resource_reviews || []).map((d) => ({
                metodo: r.method || null,
                etapa: d.stage || null,
                status: d.status || null,
                condicaoProduto: d.product_condition || null,
                destinoProduto: d.product_destination || null,
                motivo: d.reason_id || null,
                beneficiado: d.benefited || null,
                statusVendedor: d.seller_status || null,
                faltando: Number(d.missing_quantity) || 0,
            })));
        }
    }

    const historico = await jsonMlOuNulo(userId, `/post-purchase/v1/claims/${encodeURIComponent(claimId)}/actions-history`, `history ${claimId}`);
    const reputacao = await jsonMlOuNulo(userId, `/post-purchase/v1/claims/${encodeURIComponent(claimId)}/affects-reputation`, `reputacao ${claimId}`);

    res.json({
        claimId,
        custosFrete: custos,
        laudo,
        historico: Array.isArray(historico) ? historico.map((h) => ({
            acao: h.action_name, quem: h.player_role, etapa: h.claim_stage,
            status: h.claim_status, data: h.date_created,
        })) : null,
        reputacao: reputacao ? {
            afeta: reputacao.affects_reputation || null,
            temIncentivo: !!reputacao.has_incentive,
            prazo: reputacao.due_date || null,
        } : null,
    });
}

async function tratarMlDevolucoes(req, res) {
    const userId = await requireAccess(req, res);
    if (!userId) return;
    try {
        if (req.query.action === 'detalhe') return await handleMlDevolucaoDetalhe(req, res, userId);
        return await handleMlDevolucoes(req, res, userId);
    } catch (err) {
        console.error('[ml-diag] devoluções:', err);
        return res.status(500).json({ error: err.message });
    }
}

// ── Devoluções e cancelamentos da Amazon ─────────────────────────────
//
// O objetivo aqui não é só listar o que voltou: é CONFERIR se a Amazon
// descontou certo. Toda a conta sai dos eventos financeiros da própria
// Amazon, comparando a venda original contra o estorno dela.
//
// Por que comparar em vez de aplicar uma tabela de taxas: ChargeType e
// FeeType são string livre na SP-API (conferido no schema oficial
// financesV0.json — nenhum dos dois tem enum), então não dá pra cravar que a
// comissão se chama "Commission" neste marketplace. O que o schema garante é
// a ESTRUTURA: `ItemFeeList` é o que foi cobrado na venda e
// `ItemFeeAdjustmentList` é o que voltou no estorno, qualquer que seja o nome
// da tarifa. A conferência compara os dois por nome de tarifa, sem precisar
// conhecer os nomes de antemão — tarifa nova da Amazon entra sozinha.
const AMAZON_DEVOL_ORCAMENTO_MS = 35000;

// Soma uma lista de ChargeComponent/FeeComponent por tipo, em valor absoluto.
// Absoluto de propósito: o sinal na SP-API varia por tipo de evento e o schema
// não documenta a convenção (conferido). Quem diz a direção é a LISTA de onde
// o valor veio, não o sinal — `*List` é cobrança da venda, `*AdjustmentList` é
// ajuste do estorno. Guarda o sinal bruto à parte só pra diagnóstico.
/** @param {any[]} lista @param {'ChargeType'|'FeeType'} campoTipo @param {'ChargeAmount'|'FeeAmount'} campoValor */
function somarPorTipoAmazon(lista, campoTipo, campoValor) {
    const porTipo = {};
    let total = 0;
    let negativos = 0;
    let moeda = null;
    for (const c of lista || []) {
        const valorObj = c && c[campoValor];
        if (!valorObj || typeof valorObj.CurrencyAmount === 'undefined') continue;
        const bruto = Number(valorObj.CurrencyAmount) || 0;
        if (bruto === 0) continue;
        if (bruto < 0) negativos++;
        const tipo = (c && c[campoTipo]) || 'Outra';
        const v = Math.abs(bruto);
        porTipo[tipo] = (porTipo[tipo] || 0) + v;
        total += v;
        moeda = moeda || valorObj.CurrencyCode || null;
    }
    return { porTipo, total, negativos, moeda };
}

// ChargeType que representam o que o COMPRADOR pagou de produto, separado de
// frete e imposto — mesma distinção que handleAmazonMargem já faz com
// "Principal". Os nomes vêm da própria resposta; o que não for reconhecido
// cai em `outros` e aparece na tela com o nome cru, em vez de sumir da conta.
const AMAZON_CHARGE_FRETE = new Set(['ShippingCharge', 'ShippingChargeback']);
const AMAZON_CHARGE_IMPOSTO = new Set(['Tax', 'ShippingTax', 'GiftwrapTax', 'MarketplaceFacilitatorTax-Principal', 'MarketplaceFacilitatorTax-Shipping']);

/** Reparte as cobranças de um item em principal / frete / imposto / outros. */
function repartirCobrancasAmazon(lista) {
    const r = { principal: 0, frete: 0, imposto: 0, outros: {}, moeda: null };
    for (const c of lista || []) {
        const valorObj = c && c.ChargeAmount;
        if (!valorObj || typeof valorObj.CurrencyAmount === 'undefined') continue;
        const v = Math.abs(Number(valorObj.CurrencyAmount) || 0);
        if (v === 0) continue;
        r.moeda = r.moeda || valorObj.CurrencyCode || null;
        const tipo = c.ChargeType || 'Outra';
        if (tipo === 'Principal') r.principal += v;
        else if (AMAZON_CHARGE_FRETE.has(tipo)) r.frete += v;
        else if (AMAZON_CHARGE_IMPOSTO.has(tipo)) r.imposto += v;
        else r.outros[tipo] = (r.outros[tipo] || 0) + v;
    }
    return r;
}

/** Estrutura vazia de um lado (venda ou estorno) de um pedido. */
function ladoVazioAmazon() {
    return { principal: 0, frete: 0, imposto: 0, outros: {}, taxas: {}, taxaTotal: 0, unidades: 0, itens: {} };
}

/** Acumula um ShipmentEvent (venda OU estorno — a mesma forma serve aos dois). */
function acumularEventoAmazon(alvo, evento, sufixoLista) {
    const itens = evento[sufixoLista === 'Adjustment' ? 'ShipmentItemAdjustmentList' : 'ShipmentItemList'] || [];
    for (const item of itens) {
        const sku = item.SellerSKU || '(sem SKU)';
        const cobrancas = repartirCobrancasAmazon(item[sufixoLista === 'Adjustment' ? 'ItemChargeAdjustmentList' : 'ItemChargeList']);
        const taxas = somarPorTipoAmazon(item[sufixoLista === 'Adjustment' ? 'ItemFeeAdjustmentList' : 'ItemFeeList'], 'FeeType', 'FeeAmount');
        // QuantityShipped no estorno é a quantidade DEVOLVIDA (mesmo campo,
        // outro evento). Pode vir ausente: 1 é o palpite conservador, e a tela
        // mostra o valor em R$, que não depende dele.
        const qtd = Number(item.QuantityShipped) || 1;

        alvo.principal += cobrancas.principal;
        alvo.frete += cobrancas.frete;
        alvo.imposto += cobrancas.imposto;
        for (const [t, v] of Object.entries(cobrancas.outros)) alvo.outros[t] = (alvo.outros[t] || 0) + v;
        for (const [t, v] of Object.entries(taxas.porTipo)) alvo.taxas[t] = (alvo.taxas[t] || 0) + v;
        alvo.taxaTotal += taxas.total;
        alvo.unidades += qtd;
        if (!alvo.itens[sku]) alvo.itens[sku] = { sku, unidades: 0, principal: 0 };
        alvo.itens[sku].unidades += qtd;
        alvo.itens[sku].principal += cobrancas.principal;
        alvo.moeda = alvo.moeda || cobrancas.moeda || taxas.moeda || null;
    }
    // Taxas de nível de pedido (frete cobrado do vendedor, etc.) também contam
    // — ignorá-las subestimaria o que a Amazon reteve.
    const taxasPedido = somarPorTipoAmazon(
        [...(evento[sufixoLista === 'Adjustment' ? 'ShipmentFeeAdjustmentList' : 'ShipmentFeeList'] || []),
         ...(evento[sufixoLista === 'Adjustment' ? 'OrderFeeAdjustmentList' : 'OrderFeeList'] || [])],
        'FeeType', 'FeeAmount');
    for (const [t, v] of Object.entries(taxasPedido.porTipo)) alvo.taxas[t] = (alvo.taxas[t] || 0) + v;
    alvo.taxaTotal += taxasPedido.total;
    return taxasPedido.negativos;
}

async function handleAmazonDevolucoes(req, res, userId) {
    let nextToken = req.query.nextToken ? String(req.query.nextToken) : null;
    const primeiroToken = nextToken;
    const dias = Math.min(Math.max(Number(req.query.dias) || 30, 1), 180);
    const postedAfter = req.query.createdAfter || new Date(Date.now() - dias * 86400000).toISOString();

    /** @type {Record<string, any>} */
    const pedidos = {};
    const pedido = (id) => {
        if (!pedidos[id]) {
            pedidos[id] = {
                pedido: id, dataVenda: null, dataEstorno: null, moeda: null,
                venda: ladoVazioAmazon(), estorno: ladoVazioAmazon(),
                ajustes: [], taxasServico: [],
            };
        }
        return pedidos[id];
    };

    let paginas = 0;
    let paginasComErro = 0;
    let cortadoPorTempo = false;
    let sinaisNegativos = 0;
    let exemploEstorno = null;
    const inicio = Date.now();

    do {
        if (Date.now() - inicio > AMAZON_DEVOL_ORCAMENTO_MS) { cortadoPorTempo = true; break; }
        const params = new URLSearchParams({ MaxResultsPerPage: String(AMAZON_MARGEM_RESULTADOS_POR_PAGINA) });
        if (nextToken) {
            params.set('NextToken', nextToken);
        } else {
            params.set('PostedAfter', postedAfter);
            params.set('PostedBefore', new Date(Date.now() - 2 * 60000).toISOString());
        }

        let resp = await amazonFetch(userId, `/finances/v0/financialEvents?${params.toString()}`);
        if (resp.status === 429) {
            await esperar(AMAZON_MARGEM_PAUSA_MS);
            resp = await amazonFetch(userId, `/finances/v0/financialEvents?${params.toString()}`);
        }
        if (!resp.ok) {
            if (nextToken === primeiroToken) return res.status(resp.status).json({ error: await resp.text() });
            paginasComErro++;
            break;
        }
        paginas++;

        const data = await resp.json();
        const ev = (data.payload && data.payload.FinancialEvents) || {};

        // Venda original: precisa dela pra saber o que a Amazon tinha cobrado,
        // que é a base da conferência. Sem isso dá pra ver o estorno mas não
        // dá pra dizer se ele está certo.
        for (const e of ev.ShipmentEventList || []) {
            if (!e.AmazonOrderId) continue;
            const p = pedido(e.AmazonOrderId);
            p.dataVenda = p.dataVenda || e.PostedDate || null;
            sinaisNegativos += acumularEventoAmazon(p.venda, e, 'List');
            p.moeda = p.moeda || p.venda.moeda;
        }

        for (const e of ev.RefundEventList || []) {
            if (!e.AmazonOrderId) continue;
            const p = pedido(e.AmazonOrderId);
            p.dataEstorno = e.PostedDate || p.dataEstorno;
            sinaisNegativos += acumularEventoAmazon(p.estorno, e, 'Adjustment');
            p.moeda = p.moeda || p.estorno.moeda;
            // Primeiro estorno vira amostra no log: é a única forma de
            // conferir a convenção de sinal, que o schema não documenta.
            if (!exemploEstorno) exemploEstorno = JSON.stringify(e).slice(0, 700);
        }

        // Reembolsos da Amazon (item perdido/danificado, estorno de frete) —
        // é por aqui que entra dinheiro de volta que NÃO é estorno de venda.
        for (const e of ev.AdjustmentEventList || []) {
            const tipo = e.AdjustmentType || 'Outro';
            const valor = Math.abs(Number(e.AdjustmentAmount && e.AdjustmentAmount.CurrencyAmount) || 0);
            if (valor === 0) continue;
            const moeda = (e.AdjustmentAmount && e.AdjustmentAmount.CurrencyCode) || null;
            // AdjustmentEvent não tem AmazonOrderId: o pedido, quando existe,
            // vem nos itens. Sem pedido, entra na lista solta (ainda conta no
            // total — ignorar escondia dinheiro que entrou ou saiu).
            const idsItens = [...new Set((e.AdjustmentItemList || []).map((i) => i.SellerSKU).filter(Boolean))];
            const registro = { tipo, valor, moeda, data: e.PostedDate || null, skus: idsItens, sinal: Number(e.AdjustmentAmount && e.AdjustmentAmount.CurrencyAmount) || 0 };
            (pedidos.__soltos || (pedidos.__soltos = { pedido: '__soltos', ajustes: [], taxasServico: [] })).ajustes.push(registro);
        }

        for (const e of ev.ServiceFeeEventList || []) {
            const taxas = somarPorTipoAmazon(e.FeeList, 'FeeType', 'FeeAmount');
            if (taxas.total === 0) continue;
            const registro = { motivo: e.FeeReason || null, descricao: e.FeeDescription || null, sku: e.SellerSKU || null, porTipo: taxas.porTipo, total: taxas.total, moeda: taxas.moeda };
            if (e.AmazonOrderId) pedido(e.AmazonOrderId).taxasServico.push(registro);
            else (pedidos.__soltos || (pedidos.__soltos = { pedido: '__soltos', ajustes: [], taxasServico: [] })).taxasServico.push(registro);
        }

        nextToken = (data.payload && data.payload.NextToken) || null;
        if (nextToken) await esperar(AMAZON_MARGEM_PAUSA_MS);
    } while (nextToken);

    if (exemploEstorno) console.log(`[amazon-diag] exemplo de RefundEvent: ${exemploEstorno}`);
    if (sinaisNegativos) console.log(`[amazon-diag] ${sinaisNegativos} componente(s) de tarifa vieram negativos nesta varredura`);

    const soltos = pedidos.__soltos || null;
    delete pedidos.__soltos;

    // Só volta quem teve estorno: pedido sem estorno nenhum é venda normal e
    // não tem o que conferir aqui. A venda original dele continua tendo sido
    // lida (é o lado esquerdo da comparação de quem TEVE estorno).
    const comEstorno = Object.values(pedidos).filter((p) => p.estorno.principal > 0 || p.estorno.taxaTotal > 0 || p.estorno.frete > 0);

    res.json({
        periodo: { dias, de: postedAfter },
        pedidos: comEstorno,
        soltos,
        paginas,
        paginasComErro,
        nextToken: cortadoPorTempo ? nextToken : null,
        cortado: cortadoPorTempo && !!nextToken,
    });
}

// Cancelamentos vêm da Orders API, não do Finances: pedido cancelado antes do
// envio normalmente não gera evento financeiro nenhum (nada foi cobrado nem
// estornado). Separar os dois é o ponto — misturar cancelamento com devolução
// infla a "perda" com pedido que nunca movimentou dinheiro.
async function handleAmazonCancelamentos(req, res, userId) {
    const dias = Math.min(Math.max(Number(req.query.dias) || 30, 1), 180);
    const params = new URLSearchParams({
        MarketplaceIds: AMAZON_MARKETPLACE_ID,
        OrderStatuses: 'Canceled',
        CreatedAfter: req.query.createdAfter || new Date(Date.now() - dias * 86400000).toISOString(),
        MaxResultsPerPage: '100',
    });
    if (req.query.nextToken) {
        // Com NextToken a Orders API exige que os outros filtros NÃO venham
        // junto (400 CONFLICT) — só o token e o marketplace.
        params.delete('OrderStatuses');
        params.delete('CreatedAfter');
        params.delete('MaxResultsPerPage');
        params.set('NextToken', String(req.query.nextToken));
    }

    let resp = await amazonFetch(userId, `/orders/v0/orders?${params.toString()}`);
    if (resp.status === 429) {
        await esperar(AMAZON_MARGEM_PAUSA_MS);
        resp = await amazonFetch(userId, `/orders/v0/orders?${params.toString()}`);
    }
    if (!resp.ok) return res.status(resp.status).json({ error: await resp.text() });
    const data = await resp.json();
    const payload = data.payload || {};
    const pedidos = (payload.Orders || []).map((o) => ({
        pedido: o.AmazonOrderId,
        data: o.PurchaseDate || null,
        canal: o.FulfillmentChannel || null,
        itens: Number(o.NumberOfItemsUnshipped || 0) + Number(o.NumberOfItemsShipped || 0),
        total: o.OrderTotal ? Math.abs(Number(o.OrderTotal.Amount) || 0) : null,
        moeda: o.OrderTotal ? o.OrderTotal.CurrencyCode : null,
        statusEnvio: o.OrderStatus || null,
    }));
    res.json({ pedidos, nextToken: payload.NextToken || null, periodo: { dias } });
}

// O motivo da devolução e QUEM PAGA O FRETE DA VOLTA não existem no Finances
// API — só no relatório de devoluções, que é assíncrono (pede, espera a
// Amazon gerar, baixa). Mesmo fluxo do relatório de catálogo logo abaixo.
//
// São dois relatórios diferentes e a Amazon não os mistura (texto da própria
// doc: os relatórios MFN "do not include: FBA returns"):
//   fba -> GET_FBA_FULFILLMENT_CUSTOMER_RETURNS_DATA  (TSV, colunas hífen)
//   mfn -> GET_FLAT_FILE_RETURNS_DATA_BY_RETURN_DATE  (TSV, colunas por extenso)
// Quem vende pelos dois canais precisa dos dois; por isso o tipo é parâmetro
// e o estado de cada um fica guardado em separado.
const AMAZON_RELATORIOS_DEVOLUCAO = {
    fba: { reportType: 'GET_FBA_FULFILLMENT_CUSTOMER_RETURNS_DATA', rotulo: 'devoluções FBA' },
    mfn: { reportType: 'GET_FLAT_FILE_RETURNS_DATA_BY_RETURN_DATE', rotulo: 'devoluções enviadas por você' },
};

// Lê um TSV aceitando as duas grafias de cabeçalho. Procura por lista de
// nomes possíveis em vez de um nome só: a coluna do FBA é `order-id` e a do
// MFN é `Order ID`, e um relatório novo da Amazon pode trocar a grafia sem
// aviso. Coluna que não existir vira null, e o resto da linha continua válido.
function lerTsvDevolucoes(texto, tipo) {
    const linhas = texto.split('\n').filter((l) => l.trim());
    if (!linhas.length) return [];
    const cab = linhas[0].split('\t').map((c) => c.trim().toLowerCase());
    /** @param {string[]} nomes */
    const col = (nomes) => {
        for (const n of nomes) {
            const i = cab.indexOf(n.toLowerCase());
            if (i !== -1) return i;
        }
        return -1;
    };
    const iPedido = col(['order-id', 'order id']);
    const iData = col(['return-date', 'return request date', 'return-request-date']);
    const iSku = col(['sku', 'merchant sku', 'merchant-sku']);
    const iAsin = col(['asin']);
    const iNome = col(['product-name', 'item name', 'item-name']);
    const iQtd = col(['quantity', 'return quantity', 'return-quantity']);
    const iMotivo = col(['reason', 'return reason', 'return-reason']);
    const iEstado = col(['detailed-disposition', 'resolution']);
    const iStatus = col(['status', 'return request status']);
    const iComentario = col(['customer-comments', 'customer comments']);
    const iFretePagoPor = col(['label to be paid by', 'label-to-be-paid-by']);
    const iFreteCusto = col(['label cost', 'label-cost']);
    const iReembolsado = col(['refunded amount', 'refunded-amount']);
    const iNaPolitica = col(['in policy', 'in-policy']);
    const iSafetValor = col(['safet claim reimbursement amount']);

    if (iPedido === -1) {
        throw new Error(`O relatório de ${AMAZON_RELATORIOS_DEVOLUCAO[tipo].rotulo} veio sem coluna de pedido (colunas recebidas: ${linhas[0].trim()}).`);
    }

    const itens = [];
    for (let i = 1; i < linhas.length; i++) {
        const c = linhas[i].split('\t');
        const pegar = (idx) => (idx === -1 ? null : ((c[idx] || '').trim() || null));
        const numero = (idx) => {
            const v = pegar(idx);
            if (v == null) return null;
            // Relatório da Amazon em pt-BR troca o separador decimal.
            const n = Number(v.replace(/\./g, '').replace(',', '.'));
            return Number.isFinite(n) ? n : null;
        };
        const pedidoId = pegar(iPedido);
        if (!pedidoId) continue;
        itens.push({
            canal: tipo,
            pedido: pedidoId,
            data: pegar(iData),
            sku: pegar(iSku),
            asin: pegar(iAsin),
            nome: pegar(iNome),
            quantidade: numero(iQtd) || 1,
            motivo: pegar(iMotivo),
            estado: pegar(iEstado),
            status: pegar(iStatus),
            comentario: pegar(iComentario),
            fretePagoPor: pegar(iFretePagoPor),
            freteCusto: numero(iFreteCusto),
            reembolsado: numero(iReembolsado),
            naPolitica: pegar(iNaPolitica),
            safetReembolso: numero(iSafetValor),
        });
    }
    return itens;
}

async function handleAmazonDevolucoesRelatorio(req, res, userId) {
    const tipo = String(req.query.tipo || 'fba').toLowerCase();
    const cfg = AMAZON_RELATORIOS_DEVOLUCAO[tipo];
    if (!cfg) return res.status(400).json({ error: `Tipo de relatório desconhecido: ${tipo}.` });

    const { data: perfil, error: erroPerfil } = await supabaseAdmin
        .from('profiles').select('amazon_returns_reports').eq('id', userId).maybeSingle();
    if (erroPerfil) {
        // A coluna é nova (supabase/amazon_devolucoes.sql). Enquanto a migração
        // não rodar, este endpoint é o único que quebra — a conferência das
        // tarifas não depende dele. Dizer exatamente o que fazer é melhor do
        // que devolver o erro cru do Postgres, que não ajuda ninguém.
        const faltaColuna = /amazon_returns_reports|column .* does not exist/i.test(erroPerfil.message || '');
        if (faltaColuna) {
            return res.status(503).json({
                error: 'Falta rodar a migração do banco: abra o SQL Editor do Supabase e execute supabase/amazon_devolucoes.sql. Só o motivo das devoluções depende disso — a conferência das tarifas acima já funciona.',
                migracaoPendente: true,
            });
        }
        return res.status(500).json({ error: 'Erro ao ler o estado do relatório de devoluções: ' + erroPerfil.message });
    }

    const todos = (perfil && perfil.amazon_returns_reports) || {};
    const atual = todos[tipo] || {};
    const pedirNovo = req.query.novo === '1';
    const dias = Math.min(Math.max(Number(req.query.dias) || 30, 1), 60); // a doc limita a 60 dias por relatório

    const salvar = async (novoEstado) => {
        const mesclado = { ...todos, [tipo]: { ...atual, ...novoEstado } };
        await supabaseAdmin.from('profiles').update({ amazon_returns_reports: mesclado }).eq('id', userId);
    };

    if (!pedirNovo && atual.status === 'DONE' && Array.isArray(atual.itens)) {
        return res.json({ pronto: true, status: 'DONE', itens: atual.itens, geradoEm: atual.geradoEm || null, tipo });
    }

    if (pedirNovo) {
        const corpo = {
            reportType: cfg.reportType,
            marketplaceIds: [AMAZON_MARKETPLACE_ID],
            dataStartTime: new Date(Date.now() - dias * 86400000).toISOString(),
            dataEndTime: new Date(Date.now() - 2 * 60000).toISOString(),
        };
        const respCriar = await amazonFetch(userId, '/reports/2021-06-30/reports', { method: 'POST', body: JSON.stringify(corpo) });
        if (!respCriar.ok) {
            const texto = await respCriar.text();
            console.log(`[amazon-diag] falha ao pedir relatorio ${cfg.reportType}: ${respCriar.status} ${texto.slice(0, 300)}`);
            return res.status(respCriar.status).json({ error: `A Amazon recusou o pedido do relatório de ${cfg.rotulo}: ${texto}` });
        }
        const dataCriar = await respCriar.json();
        await salvar({ reportId: dataCriar.reportId, status: 'IN_QUEUE', pedidoEm: new Date().toISOString(), itens: null });
        return res.json({ pronto: false, status: 'IN_QUEUE', tipo });
    }

    if (!atual.reportId) return res.json({ pronto: false, status: null, tipo });
    if (atual.status === 'FATAL' || atual.status === 'CANCELLED') {
        return res.status(502).json({ error: `O último relatório de ${cfg.rotulo} falhou na Amazon. Clique para tentar de novo.`, status: atual.status, tipo });
    }

    const respStatus = await amazonFetch(userId, `/reports/2021-06-30/reports/${encodeURIComponent(atual.reportId)}`);
    if (!respStatus.ok) return res.status(respStatus.status).json({ error: `Falha ao verificar o relatório de ${cfg.rotulo}: ${await respStatus.text()}` });
    const dataStatus = await respStatus.json();
    const novoStatus = dataStatus.processingStatus;

    if (novoStatus === 'IN_QUEUE' || novoStatus === 'IN_PROGRESS') {
        await salvar({ status: novoStatus });
        return res.json({ pronto: false, status: novoStatus, pedidoEm: atual.pedidoEm || null, tipo });
    }
    if (novoStatus === 'FATAL' || novoStatus === 'CANCELLED') {
        await salvar({ status: novoStatus, reportId: null });
        return res.status(502).json({ error: `A Amazon não conseguiu gerar o relatório de ${cfg.rotulo} (${novoStatus}).`, tipo });
    }

    // DONE sem documento acontece quando não houve devolução nenhuma no
    // período — é resposta válida, não erro.
    if (!dataStatus.reportDocumentId) {
        await salvar({ status: 'DONE', itens: [], geradoEm: new Date().toISOString() });
        return res.json({ pronto: true, status: 'DONE', itens: [], geradoEm: new Date().toISOString(), tipo });
    }

    const respDoc = await amazonFetch(userId, `/reports/2021-06-30/documents/${encodeURIComponent(dataStatus.reportDocumentId)}`);
    if (!respDoc.ok) return res.status(respDoc.status).json({ error: `Falha ao obter o link do relatório de ${cfg.rotulo}: ${await respDoc.text()}` });
    const dataDoc = await respDoc.json();

    // URL pré-assinada do S3: fetch puro, sem os headers da SP-API (eles
    // invalidariam a assinatura) — mesmo cuidado do relatório de catálogo.
    const respArquivo = await fetch(dataDoc.url);
    if (!respArquivo.ok) return res.status(502).json({ error: `Falha ao baixar o relatório de ${cfg.rotulo} gerado pela Amazon.` });
    let buffer = Buffer.from(await respArquivo.arrayBuffer());
    if (dataDoc.compressionAlgorithm === 'GZIP') buffer = zlib.gunzipSync(buffer);
    const itens = lerTsvDevolucoes(buffer.toString('utf-8'), tipo);

    const geradoEm = new Date().toISOString();
    await salvar({ status: 'DONE', itens, geradoEm });
    res.json({ pronto: true, status: 'DONE', itens, geradoEm, tipo });
}

async function handleAmazonPromocoes(req, res, userId) {
    const params = new URLSearchParams({ marketplaceIds: AMAZON_MARKETPLACE_ID, limit: '100' });
    const brutas = [];
    let paginationToken = null;
    let paginas = 0;
    let erroPrimeiraPagina = null;
    do {
        if (paginationToken) params.set('paginationToken', paginationToken);
        const resp = await amazonFetch(userId, `/promotions/2025-12-01/promotions?${params.toString()}`);
        paginas++;
        if (!resp.ok) {
            const texto = await resp.text();
            // Role "Pricing"/"Product Listing" pode não estar autorizado no
            // Seller Central ainda pra esta API nova — 403 aqui normalmente é
            // isso, não token expirado (esse já seria tratado no amazonFetch).
            if (resp.status === 403) {
                return res.status(403).json({
                    error: 'A Amazon recusou o acesso à API de Promoções (403). O app precisa da permissão "Pricing" ou "Product Listing" no Seller Central — reautorize o app com esse acesso habilitado.',
                });
            }
            if (!paginas || !brutas.length) return res.status(resp.status).json({ error: texto });
            erroPrimeiraPagina = texto;
            break;
        }
        const data = await resp.json();
        brutas.push(...(data.promotions || []));
        paginationToken = (data.pagination && data.pagination.nextToken) || null;
    } while (paginationToken && paginas < 2);

    const itens = brutas.map((p) => ({
        id: p.promotionId,
        titulo: p.promotionTitle || p.promotionId,
        tipo: p.promotionType || null,
        tipoRotulo: AMAZON_PROMO_TIPO_ROTULO[p.promotionType] || p.promotionType || '—',
        status: p.status,
        statusRotulo: AMAZON_PROMO_STATUS_ROTULO[p.status] || p.status || '—',
        inicio: (p.schedule && p.schedule.startDate) || null,
        fim: (p.schedule && p.schedule.endDate) || null,
    }));

    res.json({ itens, cortado: !!paginationToken || !!erroPrimeiraPagina });
}

// Itens (ASIN/SKU) de uma promoção específica, pra linkar pro produto na
// Amazon. getPromotion com includedData=SELECTION já traz os itens junto —
// evita precisar de getSelection (que pede revisionId/selectionId à parte e
// tem um limite de chamada ainda mais curto: 0.1 req/s, rajada de só 2).
async function handleAmazonPromocaoItens(req, res, userId) {
    const promotionId = req.query.promotionId;
    if (!promotionId) return res.status(400).json({ error: 'Informe promotionId.' });

    const params = new URLSearchParams({ marketplaceIds: AMAZON_MARKETPLACE_ID, includedData: 'SELECTION' });
    const resp = await amazonFetch(userId, `/promotions/2025-12-01/promotions/${encodeURIComponent(String(promotionId))}?${params.toString()}`);
    if (!resp.ok) {
        const texto = await resp.text();
        if (resp.status === 403) {
            return res.status(403).json({ error: 'A Amazon recusou o acesso à API de Promoções (403). O app precisa da permissão "Pricing" ou "Product Listing" no Seller Central.' });
        }
        return res.status(resp.status).json({ error: texto });
    }
    const data = await resp.json();

    // A forma exata da resposta não foi 100% confirmada na documentação —
    // tenta os dois formatos mais prováveis antes de desistir, pra não
    // quebrar silenciosamente se a Amazon aninhar diferente do esperado.
    const selecao = (data.selection) || (data.promotion && data.promotion.selection) || null;
    const detalhes = selecao && selecao.selectionDetails;
    if (!detalhes || !Array.isArray(detalhes.items)) {
        console.error('[amazon-promo-itens] formato inesperado, chaves recebidas:', Object.keys(data || {}));
        return res.status(502).json({ error: 'A Amazon devolveu os itens da promoção num formato inesperado. Já registrei o ocorrido para ajustar.' });
    }

    const itens = detalhes.items.map((it) => ({ asin: it.asin || null, sku: it.sku || null })).filter((it) => it.asin);
    const cortado = !!(detalhes.pagination && detalhes.pagination.nextToken);
    res.json({ itens, cortado });
}

async function tratarAmazon(req, res) {
    if (req.method === 'POST') return await disconnectAmazon(req, res);

    if (req.query.action === 'pedidos' || req.query.action === 'pedidos-recentes' || req.query.action === 'financas' || req.query.action === 'margem' || req.query.action === 'margem-cache' || req.query.action === 'promocoes' || req.query.action === 'promocao-itens' || req.query.action === 'devolucoes' || req.query.action === 'cancelamentos' || req.query.action === 'devolucoes-relatorio') {
        const userId = await requireAccess(req, res);
        if (!userId) return;
        try {
            if (req.query.action === 'pedidos') return await handleAmazonPedidos(req, res, userId);
            if (req.query.action === 'pedidos-recentes') return await handleAmazonPedidosRecentes(req, res, userId);
            if (req.query.action === 'margem') return await handleAmazonMargem(req, res, userId);
            if (req.query.action === 'margem-cache') return await handleAmazonMargemCache(req, res, userId);
            if (req.query.action === 'promocoes') return await handleAmazonPromocoes(req, res, userId);
            if (req.query.action === 'promocao-itens') return await handleAmazonPromocaoItens(req, res, userId);
            if (req.query.action === 'devolucoes') return await handleAmazonDevolucoes(req, res, userId);
            if (req.query.action === 'cancelamentos') return await handleAmazonCancelamentos(req, res, userId);
            if (req.query.action === 'devolucoes-relatorio') return await handleAmazonDevolucoesRelatorio(req, res, userId);
            return await handleAmazonFinancas(req, res, userId);
        } catch (err) {
            return res.status(500).json({ error: err.message });
        }
    }

    return await statusAmazon(req, res);
}

// Status da conexão com a Shopee: confere de verdade (shop/get_shop_info é o
// endpoint mais leve que existe) em vez de só olhar se a coluna está
// preenchida — mesmo raciocínio da Amazon, token guardado não garante que a
// loja ainda está autorizada (o vendedor pode ter revogado do lado da Shopee).
async function statusShopee(req, res, userId) {
    if (!supabaseAdmin) return res.status(500).json({ connected: false, error: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY não configurados na Vercel.' });

    const { data: perfil, error: erroPerfil } = await supabaseAdmin
        .from('profiles')
        .select('shopee_access_token')
        .eq('id', userId)
        .maybeSingle();
    if (erroPerfil) return res.status(500).json({ connected: false, error: erroPerfil.message });
    if (!perfil || !perfil.shopee_access_token) return res.json({ connected: false, motivo: 'nao_conectado' });

    try {
        const resp = await shopeeFetch(userId, '/api/v2/shop/get_shop_info');
        if (!resp.ok) return res.json({ connected: false, motivo: 'expirado' });
        const data = await resp.json();
        if (data.error) return res.json({ connected: false, motivo: 'expirado' });
        res.json({ connected: true, shopName: data.shop_name || null, status: data.status || null });
    } catch (err) {
        const msg = (err && err.message) || '';
        if (/não conectada|Falha ao renovar token da Shopee/.test(msg)) {
            return res.json({ connected: false, motivo: 'expirado' });
        }
        res.status(500).json({ connected: false, error: msg });
    }
}

async function disconnectShopee(req, res, userId) {
    if (!supabaseAdmin) return res.status(500).json({ error: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY não configurados na Vercel.' });
    const { error } = await supabaseAdmin
        .from('profiles')
        .update({ shopee_shop_id: null, shopee_access_token: null, shopee_refresh_token: null, shopee_token_expires_at: null })
        .eq('id', userId);
    if (error) return res.status(500).json({ error: 'Erro ao desconectar a conta da Shopee.' });
    res.json({ disconnected: true });
}

// Converte para número ou null. Preço/estoque 0 são valores legítimos.
function numShopee(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

// A doc v2 da Shopee limita get_order_list a no máximo 15 dias por chamada
// (time_from/time_to). Em vez de arriscar um número errado, varremos o
// período pedido em janelas de 15 dias — se o limite real for outro (ou
// maior), isso continua funcionando, só faz menos chamadas.
const SHOPEE_JANELA_PEDIDOS_DIAS = 15;
const SHOPEE_PEDIDOS_PAGE_SIZE = 50;
// Teto de páginas por janela, para nunca estourar os 60s da function.
const SHOPEE_PEDIDOS_MAX_PAGINAS = 10;
// Lote máximo aceito por get_order_detail.
const SHOPEE_DETALHE_LOTE = 50;

// Pedidos da Shopee entre dois instantes (epoch segundos), já com o detalhe
// (total, status, itens) resolvido via get_order_detail em lotes de 50.
async function listarPedidosShopee(userId, deSeg, ateSeg) {
    const pedidos = [];
    let cursor = '';
    for (let pagina = 0; pagina < SHOPEE_PEDIDOS_MAX_PAGINAS; pagina += 1) {
        const qs = new URLSearchParams({
            time_range_field: 'create_time',
            time_from: String(deSeg),
            time_to: String(ateSeg),
            page_size: String(SHOPEE_PEDIDOS_PAGE_SIZE),
        });
        if (cursor) qs.set('cursor', cursor);

        // Falha de REDE (timeout do fetch, Shopee fora do ar) é tratada igual
        // a uma resposta não-ok: para a paginação e devolve o que já achou,
        // em vez de derrubar a chamada inteira — sem isso, uma Shopee lenta
        // nesta fase fazia o cálculo de margem inteiro falhar com "erro ao
        // calcular" toda vez, mesmo quando as fases seguintes funcionariam.
        let resp;
        try {
            resp = await shopeeFetch(userId, `/api/v2/order/get_order_list?${qs.toString()}`);
        } catch (e) {
            console.error(`[shopee-diag] get_order_list falhou (rede/timeout): ${e.message}`);
            break;
        }
        if (!resp.ok) {
            console.error(`[shopee-diag] get_order_list HTTP ${resp.status}: ${await resp.text()}`);
            break;
        }
        const data = await resp.json();
        if (data.error) {
            console.error(`[shopee-diag] get_order_list error=${data.error} message=${data.message}`);
            throw new Error(`Shopee recusou get_order_list: ${data.error} — ${data.message || ''}`);
        }
        console.log(`[shopee-diag] get_order_list ok: ${((data.response && data.response.order_list) || []).length} pedido(s) nesta página`);

        const lista = (data.response && data.response.order_list) || [];
        for (const o of lista) if (o.order_sn) pedidos.push(o.order_sn);

        if (!data.response || !data.response.more) break;
        cursor = data.response.next_cursor || '';
        if (!cursor) break;
    }
    return pedidos;
}

// response_optional_fields documentados: pedir só o que a tela usa, para a
// resposta vir mais leve.
const SHOPEE_CAMPOS_PEDIDO = 'order_status,total_amount,currency,create_time,update_time,item_list,buyer_username';

async function detalharPedidosShopee(userId, orderSnList) {
    const detalhes = [];
    for (let i = 0; i < orderSnList.length; i += SHOPEE_DETALHE_LOTE) {
        const lote = orderSnList.slice(i, i + SHOPEE_DETALHE_LOTE);
        const qs = new URLSearchParams({
            order_sn_list: lote.join(','),
            response_optional_fields: SHOPEE_CAMPOS_PEDIDO,
        });
        // Mesmo motivo do get_order_list: timeout de rede vira "pula este
        // lote", não "derruba a chamada inteira".
        let resp;
        try {
            resp = await shopeeFetch(userId, `/api/v2/order/get_order_detail?${qs.toString()}`);
        } catch (e) {
            console.error(`[shopee-diag] get_order_detail falhou (rede/timeout): ${e.message}`);
            continue;
        }
        if (!resp.ok) continue;
        const data = await resp.json();
        if (data.error) continue;
        detalhes.push(...((data.response && data.response.order_list) || []));
    }
    return detalhes;
}

// Pedidos dos últimos N dias (?dias=, padrão 30), mesmo formato de resposta
// que o bloco da Amazon usa (id/status/criadoEm/atualizadoEm/total/moeda),
// para o painel reaproveitar os mesmos componentes de tela.
async function handleShopeePedidos(req, res, userId) {
    const dias = Math.min(90, Math.max(1, numShopee(req.query.dias) || 30));
    const agora = Math.floor(Date.now() / 1000);
    const desde = agora - dias * 86400;

    const orderSns = [];
    for (let fim = agora; fim > desde; fim -= SHOPEE_JANELA_PEDIDOS_DIAS * 86400) {
        const inicioJanela = Math.max(desde, fim - SHOPEE_JANELA_PEDIDOS_DIAS * 86400);
        const sns = await listarPedidosShopee(userId, inicioJanela, fim);
        orderSns.push(...sns);
    }

    const unicos = [...new Set(orderSns)];
    const detalhes = await detalharPedidosShopee(userId, unicos);

    const STATUS_TRADUZIDO = {
        UNPAID: 'Aguardando pagamento',
        READY_TO_SHIP: 'Pronto para enviar',
        PROCESSED: 'Em processamento',
        SHIPPED: 'Enviado',
        COMPLETED: 'Concluído',
        CANCELLED: 'Cancelado',
        IN_CANCEL: 'Cancelamento em andamento',
        TO_RETURN: 'Em devolução',
    };

    const pedidos = detalhes
        .map((o) => ({
            id: o.order_sn,
            status: STATUS_TRADUZIDO[o.order_status] || o.order_status || '—',
            statusBruto: o.order_status || null,
            criadoEm: o.create_time ? new Date(o.create_time * 1000).toISOString() : null,
            atualizadoEm: o.update_time ? new Date(o.update_time * 1000).toISOString() : null,
            total: numShopee(o.total_amount),
            moeda: o.currency || null,
            canal: null,
            itens: (o.item_list || []).map((it) => ({
                itemId: it.item_id,
                nome: it.item_name || null,
                quantidade: numShopee(it.model_quantity_purchased) || 0,
            })),
        }))
        .sort((a, b) => new Date(b.criadoEm || 0) - new Date(a.criadoEm || 0));

    res.json({ pedidos, dias });
}

// Teto de produtos lidos por chamada — telas maiores pedem mais páginas na
// sequência (?offset=), igual à paginação do Mercado Livre.
const SHOPEE_PRODUTOS_PAGE_SIZE = 50;

async function handleShopeeProdutos(req, res, userId) {
    const offset = Math.max(0, numShopee(req.query.offset) || 0);

    const qsLista = new URLSearchParams({
        offset: String(offset),
        page_size: String(SHOPEE_PRODUTOS_PAGE_SIZE),
        item_status: 'NORMAL',
    });
    const respLista = await shopeeFetch(userId, `/api/v2/product/get_item_list?${qsLista.toString()}`);
    if (!respLista.ok) {
        const texto = await respLista.text();
        console.error(`[shopee-diag] get_item_list HTTP ${respLista.status}: ${texto}`);
        return res.status(respLista.status).json({ error: texto });
    }
    const dataLista = await respLista.json();
    if (dataLista.error) {
        console.error(`[shopee-diag] get_item_list error=${dataLista.error} message=${dataLista.message}`);
        return res.status(502).json({ error: `Shopee recusou get_item_list: ${dataLista.error} — ${dataLista.message || ''}` });
    }
    console.log(`[shopee-diag] get_item_list ok: total_count=${dataLista.response && dataLista.response.total_count} itens_nesta_pagina=${((dataLista.response && dataLista.response.item) || []).length}`);

    const itemIds = ((dataLista.response && dataLista.response.item) || []).map((i) => i.item_id).filter(Boolean);
    if (itemIds.length === 0) {
        return res.json({ produtos: [], total: (dataLista.response && dataLista.response.total_count) || 0, temMais: false, proximoOffset: null });
    }

    const qsInfo = new URLSearchParams({ item_id_list: itemIds.join(',') });
    const respInfo = await shopeeFetch(userId, `/api/v2/product/get_item_base_info?${qsInfo.toString()}`);
    if (!respInfo.ok) return res.status(respInfo.status).json({ error: await respInfo.text() });
    const dataInfo = await respInfo.json();
    if (dataInfo.error) return res.status(502).json({ error: `Shopee recusou get_item_base_info: ${dataInfo.error} — ${dataInfo.message || ''}` });

    const produtos = ((dataInfo.response && dataInfo.response.item_list) || []).map((it) => {
        const precos = Array.isArray(it.price_info) ? it.price_info[0] : null;
        const estoque = it.stock_info_v2 && it.stock_info_v2.summary_info;
        return {
            id: it.item_id,
            nome: it.item_name || null,
            sku: it.item_sku || null,
            imagem: (it.image && Array.isArray(it.image.image_url_list) && it.image.image_url_list[0]) || null,
            preco: precos ? numShopee(precos.current_price) : null,
            precoOriginal: precos ? numShopee(precos.original_price) : null,
            moeda: (precos && precos.currency) || null,
            estoque: estoque ? numShopee(estoque.total_available_stock) : null,
            status: it.item_status || null,
        };
    });

    res.json({
        produtos,
        total: (dataLista.response && dataLista.response.total_count) || produtos.length,
        temMais: !!(dataLista.response && dataLista.response.has_next_page),
        proximoOffset: dataLista.response && dataLista.response.has_next_page ? offset + SHOPEE_PRODUTOS_PAGE_SIZE : null,
    });
}

// Tudo que a Shopee desconta do vendedor num pedido, somado a partir do
// order_income do get_escrow_detail. A lista é maior que o óbvio
// (comissão + serviço) de propósito: numa loja brasileira entram também a
// taxa de processamento, a comissão de afiliado (AMS), o "pay per sale" e a
// taxa de campanha — deixar qualquer uma de fora infla a margem, que é
// justamente o número que o vendedor usa pra decidir preço.
//
// net_commission_fee / net_service_fee são os valores BR DEPOIS do rebate
// (seller_product_rebate): quando a Shopee devolve parte da comissão, é esse
// o custo real. Por isso eles têm prioridade sobre commission_fee/service_fee
// em vez de somar junto — somar os dois contaria a mesma tarifa duas vezes.
const SHOPEE_TAXAS_CAMPOS = [
    'seller_transaction_fee',
    'credit_card_transaction_fee',
    'seller_order_processing_fee',
    'order_ams_commission_fee',
    'pay_per_sale',
    'ads_escrow_top_up_fee_or_technical_support_fee',
    'campaign_fee',
    'fbs_fee',
    'sspl_fee',
];

// Quebra as tarifas do pedido por tipo, além do total. O detalhamento é o
// que a tela mostra ao abrir um produto: "comissão X, serviço Y, transação
// Z" responde POR QUE a margem está apertada, coisa que um total sozinho
// não diz.
function detalharTaxasShopee(renda) {
    const porTipo = {};
    if (!renda) return { total: 0, porTipo };

    let total = 0;
    const somar = (tipo, valor) => {
        const v = Math.abs(numShopee(valor) || 0);
        if (v === 0) return;
        porTipo[tipo] = (porTipo[tipo] || 0) + v;
        total += v;
    };

    for (const campo of SHOPEE_TAXAS_CAMPOS) somar(campo, renda[campo]);

    // Comissão e serviço: o líquido do rebate quando a Shopee informa (BR),
    // senão o bruto. O tipo guardado é sempre o nome "cru" do campo, pro
    // rótulo na tela não depender de a loja ter rebate ou não.
    const comissaoLiquida = numShopee(renda.net_commission_fee);
    somar('commission_fee', comissaoLiquida != null ? comissaoLiquida : renda.commission_fee);
    const servicoLiquido = numShopee(renda.net_service_fee);
    somar('service_fee', servicoLiquido != null ? servicoLiquido : renda.service_fee);

    return { total, porTipo };
}

function somarTaxasShopee(renda) {
    return detalharTaxasShopee(renda).total;
}

// Taxas cobradas pela Shopee num pedido específico (Payment API), a peça que
// falta para a margem pós-Shopee — mesmo papel de handleAmazonFinancas.
async function handleShopeeFinancas(req, res, userId) {
    const orderSn = req.query.orderSn;
    if (!orderSn) return res.status(400).json({ error: 'Parâmetro orderSn é obrigatório.' });

    const resp = await shopeeFetch(userId, `/api/v2/payment/get_escrow_detail?order_sn=${encodeURIComponent(orderSn)}`);
    if (!resp.ok) return res.status(resp.status).json({ error: await resp.text() });
    const data = await resp.json();
    if (data.error) return res.status(502).json({ error: `Shopee recusou get_escrow_detail: ${data.error} — ${data.message || ''}` });

    const renda = (data.response && data.response.order_income) || {};

    res.json({
        orderSn,
        taxasCobradas: Math.round(somarTaxasShopee(renda) * 100) / 100,
        moeda: renda.currency || null,
        bruto: renda,
    });
}

const SHOPEE_RESUMO_DIAS_PADRAO = 30;

// Resumo do período: faturamento, unidades, pedidos e os produtos que mais
// venderam — a mesma pergunta que o Painel do Mercado Livre responde, só que
// sem os recursos que a API da Shopee não tem (visitas, estoque-dias,
// clientes recorrentes). Taxas por produto saem por amostragem: 1
// get_escrow_detail por pedido do top de produtos, não de todos os pedidos —
// senão o período de 30 dias não cabe nos 60s da function.
const SHOPEE_RESUMO_TOP_PRODUTOS = 10;
const SHOPEE_RESUMO_AMOSTRAS_TAXA = 5;

async function handleShopeeResumo(req, res, userId) {
    const dias = Math.min(90, Math.max(7, numShopee(req.query.dias) || SHOPEE_RESUMO_DIAS_PADRAO));
    const agora = Math.floor(Date.now() / 1000);
    const de = agora - dias * 86400;
    const deAnterior = de - dias * 86400;

    const [orderSnsAtual, orderSnsAnterior] = await Promise.all([
        (async () => {
            const sns = [];
            for (let fim = agora; fim > de; fim -= SHOPEE_JANELA_PEDIDOS_DIAS * 86400) {
                const inicio = Math.max(de, fim - SHOPEE_JANELA_PEDIDOS_DIAS * 86400);
                sns.push(...(await listarPedidosShopee(userId, inicio, fim)));
            }
            return [...new Set(sns)];
        })(),
        (async () => {
            const sns = [];
            for (let fim = de; fim > deAnterior; fim -= SHOPEE_JANELA_PEDIDOS_DIAS * 86400) {
                const inicio = Math.max(deAnterior, fim - SHOPEE_JANELA_PEDIDOS_DIAS * 86400);
                sns.push(...(await listarPedidosShopee(userId, inicio, fim)));
            }
            return [...new Set(sns)];
        })(),
    ]);

    const [detalhesAtual, detalhesAnterior] = await Promise.all([
        detalharPedidosShopee(userId, orderSnsAtual),
        detalharPedidosShopee(userId, orderSnsAnterior),
    ]);

    // Só pedidos que de fato viraram venda (pagos ou já concluídos/enviados) —
    // cancelado/não pago não é faturamento.
    const CONTAM_COMO_VENDA = new Set(['READY_TO_SHIP', 'PROCESSED', 'SHIPPED', 'COMPLETED']);
    const somar = (detalhes) => {
        const porDia = new Map();
        const porProduto = new Map();
        let receita = 0;
        let unidades = 0;
        let pedidosValidos = 0;

        for (const o of detalhes) {
            if (!CONTAM_COMO_VENDA.has(o.order_status)) continue;
            pedidosValidos += 1;
            const totalPedido = numShopee(o.total_amount) || 0;
            receita += totalPedido;

            const dia = o.create_time ? new Date(o.create_time * 1000).toISOString().slice(0, 10) : null;
            if (dia) porDia.set(dia, (porDia.get(dia) || 0) + totalPedido);

            for (const it of o.item_list || []) {
                const qtd = numShopee(it.model_quantity_purchased) || 0;
                unidades += qtd;
                const precoUn = numShopee(it.model_discounted_price) ?? numShopee(it.model_original_price) ?? 0;
                if (!it.item_id) continue;
                const linha = porProduto.get(it.item_id) || { id: it.item_id, nome: it.item_name || it.item_id, unidades: 0, receita: 0, amostraOrderSns: [] };
                linha.unidades += qtd;
                linha.receita += precoUn * qtd;
                if (linha.amostraOrderSns.length < SHOPEE_RESUMO_AMOSTRAS_TAXA) linha.amostraOrderSns.push(o.order_sn);
                porProduto.set(it.item_id, linha);
            }
        }
        return { receita, unidades, pedidos: pedidosValidos, porDia, porProduto };
    };

    const atual = somar(detalhesAtual);
    const anterior = somar(detalhesAnterior);

    const topProdutos = [...atual.porProduto.values()].sort((a, b) => b.receita - a.receita).slice(0, SHOPEE_RESUMO_TOP_PRODUTOS);

    // Taxa média por produto, por amostragem dos pedidos que o venderam —
    // mesma ideia do "fretesDosItens" do Mercado Livre: mediana/ média de uma
    // amostra pequena, não exaustiva.
    await Promise.all(topProdutos.map(async (item) => {
        const amostras = [];
        for (const sn of item.amostraOrderSns) {
            try {
                const resp = await shopeeFetch(userId, `/api/v2/payment/get_escrow_detail?order_sn=${encodeURIComponent(sn)}`);
                if (!resp.ok) continue;
                const data = await resp.json();
                if (data.error) continue;
                const renda = (data.response && data.response.order_income) || {};
                const taxa = somarTaxasShopee(renda);
                if (taxa > 0) amostras.push(taxa);
            } catch (e) { /* amostra perdida não derruba o resumo */ }
        }
        item.taxaMediaPorPedido = amostras.length ? amostras.reduce((a, b) => a + b, 0) / amostras.length : null;
        delete item.amostraOrderSns;
    }));

    const serie = [];
    for (let i = 0; i < dias; i += 1) {
        const dia = new Date((de + i * 86400) * 1000).toISOString().slice(0, 10);
        serie.push({ dia, receita: atual.porDia.get(dia) || 0 });
    }

    const variacao = (agoraV, antesV) => (antesV > 0 ? (agoraV - antesV) / antesV : null);
    const ticketAtual = atual.pedidos > 0 ? atual.receita / atual.pedidos : null;

    res.json({
        periodo: { dias },
        vendas: {
            receita: Math.round(atual.receita * 100) / 100,
            unidades: atual.unidades,
            pedidos: atual.pedidos,
            ticket: ticketAtual,
            porDia: serie,
            topProdutos: topProdutos.map((p) => ({
                id: p.id, nome: p.nome, unidades: p.unidades,
                receita: Math.round(p.receita * 100) / 100,
                taxaMediaPorPedido: p.taxaMediaPorPedido,
            })),
        },
        comparacao: {
            receita: variacao(atual.receita, anterior.receita),
            unidades: variacao(atual.unidades, anterior.unidades),
            pedidos: variacao(atual.pedidos, anterior.pedidos),
        },
    });
}

// ── Anúncios da Shopee (Ads API) ─────────────────────────────────────
// Diferente da Amazon, aqui não precisa de cron: a Shopee responde o
// desempenho na hora, sem relatório assíncrono (ver amazon_ads_conexao.sql e
// _amazon-ads-helper.js, que existem só por causa disso). Em compensação, o
// gasto NÃO vem por produto: vem por campanha. Ligar um ao outro custa três
// chamadas — lista de campanhas, configuração (que carrega os item_id) e
// desempenho diário.
const SHOPEE_ADS_LOTE = 100; // teto documentado de campaign_id por chamada
const SHOPEE_ADS_MAX_CAMPANHAS = 300;

// A Ads API recusa intervalo acima de 1 mês: visto ao vivo em 21/12/2026,
// pedindo 30 dias corridos, com
// `ads.performance.error_date_range_too_long — Date range can't be longer
// than 1 month.` Como "1 mês" não é um número fixo de dias (e a contagem é
// inclusiva nas duas pontas), o período sai fatiado em janelas de 25 dias,
// bem abaixo do limite em qualquer mês.
const SHOPEE_ADS_JANELA_DIAS = 25;

function janelasAdsShopee(deSeg, ateSeg) {
    const janelas = [];
    let fim = ateSeg;
    // >= e não >: quando a última janela cai exatamente no primeiro dia do
    // período, `fim > deSeg` sairia do laço antes de cobri-lo.
    while (fim >= deSeg) {
        const inicio = Math.max(deSeg, fim - (SHOPEE_ADS_JANELA_DIAS - 1) * 86400);
        janelas.push([inicio, fim]);
        if (inicio <= deSeg) break;
        // Um dia antes do início desta janela: as datas da Shopee são
        // inclusivas nas duas pontas, então emendar em `inicio` contaria
        // aquele dia duas vezes e inflaria o gasto.
        fim = inicio - 86400;
    }
    return janelas;
}

// A Ads API da Shopee usa DD-MM-YYYY, e não epoch como o resto da API v2.
function dataAdsShopee(epochSeg) {
    const d = new Date(epochSeg * 1000);
    const dd = String(d.getUTCDate()).padStart(2, '0');
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    return `${dd}-${mm}-${d.getUTCFullYear()}`;
}
// Converte a data de volta pro formato AAAA-MM-DD usado nos baldes por dia
// (porDia) de pedidos — pra poder somar ads e pedidos pela MESMA chave de dia.
function dataAdsShopeeParaIso(ddmmaaaa) {
    const [dd, mm, aaaa] = ddmmaaaa.split('-');
    return `${aaaa}-${mm}-${dd}`;
}

// Chamada de Ads que devolve null (em vez de estourar) quando a loja não tem
// o módulo liberado: anúncio é opcional: a margem sem o gasto de ads ainda é
// útil, então uma recusa aqui não pode derrubar a tela inteira.
async function jsonAdsShopee(userId, path) {
    try {
        const resp = await shopeeFetch(userId, path);
        if (!resp.ok) {
            console.error(`[shopee-diag] ads ${path.split('?')[0]} HTTP ${resp.status}: ${await resp.text()}`);
            return null;
        }
        const data = await resp.json();
        if (data.error) {
            console.error(`[shopee-diag] ads ${path.split('?')[0]} error=${data.error} message=${data.message}`);
            return null;
        }
        // Log do corpo (truncado) também no sucesso: sem isso, uma resposta
        // 200 com lista vazia é indistinguível de uma chamada que nem
        // aconteceu — foi exatamente o que travou o diagnóstico na primeira
        // vez que a tela abriu sem gasto nenhum.
        console.log(`[shopee-diag] ads ${path.split('?')[0]} ok: ${JSON.stringify(data.response).slice(0, 400)}`);
        return data.response != null ? data.response : null;
    } catch (err) {
        console.error(`[shopee-diag] ads ${path.split('?')[0]} exceção: ${err.message}`);
        return null;
    }
}

// Gasto com anúncios no período, atribuído a cada item_id anunciado.
// `rateado` marca o produto cujo gasto veio de uma campanha automática com
// vários itens: a Shopee não diz quanto daquele gasto saiu de cada produto,
// então o valor é dividido em partes iguais e a tela avisa que é rateio, em
// vez de apresentar um número exato que não existe.
async function gastoAdsPorItemShopee(userId, deSeg, ateSeg) {
    const campanhas = [];
    let offset = 0;
    for (;;) {
        const r = await jsonAdsShopee(userId, `/api/v2/ads/get_product_level_campaign_id_list?ad_type=all&offset=${offset}&limit=${SHOPEE_ADS_LOTE}`);
        if (!r) return { disponivel: false, motivo: 'sem_acesso', porItem: {} };
        const lista = r.campaign_list || [];
        for (const c of lista) if (c && c.campaign_id) campanhas.push(String(c.campaign_id));
        if (!r.has_next_page || lista.length === 0 || campanhas.length >= SHOPEE_ADS_MAX_CAMPANHAS) break;
        offset += lista.length;
    }
    console.log(`[shopee-diag] ads campanhas encontradas: ${campanhas.length}`);

    // Nenhuma campanha de produto: confere o gasto da LOJA no mesmo período
    // antes de afirmar "sem anúncios". Se a loja gastou e nenhuma campanha
    // apareceu, o problema é de mapeamento (filtro/endpoint), não ausência
    // de anúncio — e a tela precisa dizer coisas diferentes nos dois casos.
    if (campanhas.length === 0) {
        let gastoLoja = 0;
        for (const [janelaDe, janelaAte] of janelasAdsShopee(deSeg, ateSeg)) {
            const r = await jsonAdsShopee(userId, `/api/v2/ads/get_all_cpc_ads_daily_performance?start_date=${dataAdsShopee(janelaDe)}&end_date=${dataAdsShopee(janelaAte)}`);
            for (const d of (Array.isArray(r) ? r : (r ? [r] : []))) {
                gastoLoja += Math.abs(numShopee(d && d.expense) || 0);
            }
        }
        console.log(`[shopee-diag] ads sem campanhas de produto; gasto da loja no período: ${gastoLoja}`);
        return { disponivel: true, porItem: {}, campanhas: 0, gastoLoja: Math.round(gastoLoja * 100) / 100 };
    }

    // Campanha → produtos anunciados. info_type 1 (comum, traz item_id_list) e
    // 4 (anúncio automático de produto, traz item_id + nome).
    const itensPorCampanha = new Map();
    const nomePorItem = {};
    for (let i = 0; i < campanhas.length; i += SHOPEE_ADS_LOTE) {
        const lote = campanhas.slice(i, i + SHOPEE_ADS_LOTE);
        const r = await jsonAdsShopee(userId, `/api/v2/ads/get_product_level_campaign_setting_info?info_type_list=1,4&campaign_id_list=${lote.join(',')}`);
        if (!r) continue;
        for (const c of r.campaign_list || []) {
            if (!c || !c.campaign_id) continue;
            const ids = new Set();
            for (const id of (c.common_info && c.common_info.item_id_list) || []) if (id) ids.add(String(id));
            for (const a of c.auto_product_ads_info || []) {
                if (!a || !a.item_id) continue;
                ids.add(String(a.item_id));
                if (a.product_name) nomePorItem[String(a.item_id)] = a.product_name;
            }
            if (ids.size > 0) itensPorCampanha.set(String(c.campaign_id), [...ids]);
        }
    }

    // Desempenho diário por campanha, somado no período. As métricas são
    // acumuladas POR CAMPANHA antes de ir pros produtos, porque o período
    // vem fatiado em janelas (ver janelasAdsShopee): a mesma campanha
    // aparece em mais de uma chamada e precisa somar, não sobrescrever.
    const porCampanha = new Map();

    for (const [janelaDe, janelaAte] of janelasAdsShopee(deSeg, ateSeg)) {
        const start = dataAdsShopee(janelaDe);
        const fim = dataAdsShopee(janelaAte);
        for (let i = 0; i < campanhas.length; i += SHOPEE_ADS_LOTE) {
            const lote = campanhas.slice(i, i + SHOPEE_ADS_LOTE);
            const r = await jsonAdsShopee(userId, `/api/v2/ads/get_product_campaign_daily_performance?start_date=${start}&end_date=${fim}&campaign_id_list=${lote.join(',')}`);
            if (!r) continue;
            // A resposta vem como lista (uma entrada por loja/região); aceitar
            // objeto solto também, pra não quebrar se a Shopee mudar o envelope.
            const blocos = Array.isArray(r) ? r : [r];
            for (const bloco of blocos) {
                for (const c of (bloco && bloco.campaign_list) || []) {
                    if (!c || !c.campaign_id) continue;
                    const chave = String(c.campaign_id);
                    if (!itensPorCampanha.has(chave)) continue;

                    const acc = porCampanha.get(chave) || { gasto: 0, cliques: 0, impressoes: 0, pedidosAds: 0, gmv: 0, porDia: {} };
                    for (const m of c.metrics_list || []) {
                        const gastoDia = Math.abs(numShopee(m.expense) || 0);
                        const cliquesDia = numShopee(m.clicks) || 0;
                        const impressoesDia = numShopee(m.impression) || 0;
                        // broad_* inclui a venda indireta (comprou outro produto
                        // da loja depois do clique); é o número que a própria
                        // Shopee mostra como resultado da campanha.
                        const pedidosAdsDia = numShopee(m.broad_order) || 0;
                        const gmvDia = numShopee(m.broad_gmv) || 0;
                        acc.gasto += gastoDia;
                        acc.cliques += cliquesDia;
                        acc.impressoes += impressoesDia;
                        acc.pedidosAds += pedidosAdsDia;
                        acc.gmv += gmvDia;
                        // Balde por dia (AAAA-MM-DD): sem isto, fatiar um período
                        // menor que o ciclo inteiro (ver fatiarMargemCacheShopee)
                        // só dava pra aproximar com uma fração linear do total de
                        // 90 dias — errado sempre que o ritmo de gasto mudou entre
                        // os meses (ex.: campanha mais forte em out/nov do que em
                        // dez inflava o valor de "30 dias" bem acima do real).
                        if (m.date) {
                            const dia = dataAdsShopeeParaIso(m.date);
                            const bd = acc.porDia[dia] || { gasto: 0, cliques: 0, impressoes: 0, pedidosAds: 0, gmv: 0 };
                            bd.gasto += gastoDia;
                            bd.cliques += cliquesDia;
                            bd.impressoes += impressoesDia;
                            bd.pedidosAds += pedidosAdsDia;
                            bd.gmv += gmvDia;
                            acc.porDia[dia] = bd;
                        }
                    }
                    porCampanha.set(chave, acc);
                }
            }
        }
    }

    const porItem = {};
    let campanhasComGasto = 0;

    for (const [chave, acc] of porCampanha) {
        if (acc.gasto === 0 && acc.cliques === 0 && acc.impressoes === 0) continue;
        const itens = itensPorCampanha.get(chave) || [];
        if (itens.length === 0) continue;
        campanhasComGasto += 1;

        const fatia = 1 / itens.length;
        for (const itemId of itens) {
            if (!porItem[itemId]) {
                porItem[itemId] = { gasto: 0, cliques: 0, impressoes: 0, pedidosAds: 0, gmv: 0, rateado: false, campanhas: 0, porDia: {} };
            }
            porItem[itemId].gasto += acc.gasto * fatia;
            porItem[itemId].cliques += acc.cliques * fatia;
            porItem[itemId].impressoes += acc.impressoes * fatia;
            porItem[itemId].pedidosAds += acc.pedidosAds * fatia;
            porItem[itemId].gmv += acc.gmv * fatia;
            porItem[itemId].campanhas += 1;
            if (itens.length > 1) porItem[itemId].rateado = true;
            for (const [dia, bd] of Object.entries(acc.porDia)) {
                const alvo = porItem[itemId].porDia[dia] || { gasto: 0, cliques: 0, impressoes: 0, pedidosAds: 0, gmv: 0 };
                alvo.gasto += bd.gasto * fatia;
                alvo.cliques += bd.cliques * fatia;
                alvo.impressoes += bd.impressoes * fatia;
                alvo.pedidosAds += bd.pedidosAds * fatia;
                alvo.gmv += bd.gmv * fatia;
                porItem[itemId].porDia[dia] = alvo;
            }
        }
    }

    console.log(`[shopee-diag] ads resumo: ${campanhas.length} campanha(s), ${itensPorCampanha.size} com item_id, ${campanhasComGasto} com gasto, ${Object.keys(porItem).length} produto(s) atribuído(s)`);
    return { disponivel: true, porItem, nomePorItem, campanhas: campanhas.length, campanhasComGasto, comItemId: itensPorCampanha.size };
}

// ── Margem por produto ───────────────────────────────────────────────
// Mesma pergunta que handleAmazonMargem responde, com duas diferenças: a
// Shopee cobra as tarifas por PEDIDO (só ams_commission_fee é por item — ver
// somarTaxasShopee), então a taxa de cada produto sai rateada pela parte dele
// na receita do pedido; e aqui entra também o gasto com anúncios, que na aba
// da Amazon fica numa tabela à parte.
const SHOPEE_MARGEM_ORCAMENTO_MS = 38000; // sobra folga dentro dos 60s da function

async function handleShopeeMargem(req, res, userId) {
    const dias = Math.min(90, Math.max(7, numShopee(req.query.dias) || 30));
    // Período FIXO entre as chamadas: a tela devolve o mesmo `de` em cada
    // continuação, senão a janela escorregaria a cada rodada e pedido perto
    // da borda entraria duas vezes (ou sumiria).
    const de = numShopee(req.query.de) || (Math.floor(Date.now() / 1000) - dias * 86400);
    const ate = numShopee(req.query.ate) || Math.floor(Date.now() / 1000);
    const primeiraChamada = !req.query.ate;
    const inicio = Date.now();

    // Anúncios só na primeira chamada: o gasto é do período inteiro, não da
    // fatia; buscar de novo a cada continuação só gastaria tempo e somaria
    // o mesmo valor várias vezes do lado da tela.
    const ads = primeiraChamada ? await gastoAdsPorItemShopee(userId, de, ate) : null;

    const orderSns = [];
    for (let fim = ate; fim > de; fim -= SHOPEE_JANELA_PEDIDOS_DIAS * 86400) {
        const inicioJanela = Math.max(de, fim - SHOPEE_JANELA_PEDIDOS_DIAS * 86400);
        orderSns.push(...(await listarPedidosShopee(userId, inicioJanela, fim)));
    }
    const detalhes = await detalharPedidosShopee(userId, [...new Set(orderSns)]);

    const CONTAM_COMO_VENDA = new Set(['READY_TO_SHIP', 'PROCESSED', 'SHIPPED', 'COMPLETED']);
    // Do mais novo pro mais antigo: a continuação retoma exatamente onde
    // esta parou, usando o create_time do último pedido processado.
    const vendas = detalhes
        .filter((o) => CONTAM_COMO_VENDA.has(o.order_status))
        .sort((a, b) => (numShopee(b.create_time) || 0) - (numShopee(a.create_time) || 0));

    const porItem = {};
    let pedidosProcessados = 0;
    let pedidosComErro = 0;
    let proximoAte = null;

    const registrar = (itemId, nome) => {
        if (!porItem[itemId]) {
            porItem[itemId] = { id: itemId, nome: nome || null, sku: null, unidades: 0, unidadesComTaxa: 0, receita: 0, taxas: 0, porTipo: {}, pedidos: 0, moeda: null };
        }
        if (nome && !porItem[itemId].nome) porItem[itemId].nome = nome;
        return porItem[itemId];
    };

    for (const o of vendas) {
        // Estourou o orçamento: PARA sem contar este pedido e marca onde
        // retomar. Contar a venda aqui e a tarifa só na próxima rodada é o
        // que produzia margem otimista demais — agora um pedido entra
        // inteiro (receita + tarifa) ou não entra.
        if (Date.now() - inicio > SHOPEE_MARGEM_ORCAMENTO_MS) {
            proximoAte = (numShopee(o.create_time) || de) + 1;
            break;
        }

        const linhasPedido = [];
        for (const it of o.item_list || []) {
            if (!it.item_id) continue;
            const qtd = numShopee(it.model_quantity_purchased) || 0;
            const precoUn = numShopee(it.model_discounted_price) ?? numShopee(it.model_original_price) ?? 0;
            linhasPedido.push({ itemId: String(it.item_id), nome: it.item_name || null, qtd, receita: precoUn * qtd });
        }
        if (linhasPedido.length === 0) continue;
        const receitaPedido = linhasPedido.reduce((soma, l) => soma + l.receita, 0);

        let taxasPedido = null;
        let taxasPorTipoPedido = null;
        let moedaPedido = o.currency || null;
        try {
            const resp = await shopeeFetch(userId, `/api/v2/payment/get_escrow_detail?order_sn=${encodeURIComponent(o.order_sn)}`);
            if (resp.ok) {
                const data = await resp.json();
                if (!data.error) {
                    const renda = (data.response && data.response.order_income) || {};
                    const detalhe = detalharTaxasShopee(renda);
                    taxasPedido = detalhe.total;
                    taxasPorTipoPedido = detalhe.porTipo;
                    moedaPedido = renda.currency || moedaPedido;
                    // ams_commission_fee é a única tarifa por item: soma
                    // direto no item certo em vez de ratear.
                    for (const it of renda.items || []) {
                        if (!it || !it.item_id) continue;
                        const extra = Math.abs(numShopee(it.ams_commission_fee) || 0);
                        if (extra > 0) {
                            const linha = registrar(String(it.item_id), it.item_name);
                            linha.taxas += extra;
                            linha.porTipo.ams_commission_fee = (linha.porTipo.ams_commission_fee || 0) + extra;
                        }
                    }
                    pedidosProcessados += 1;
                } else { pedidosComErro += 1; }
            } else { pedidosComErro += 1; }
        } catch (e) {
            pedidosComErro += 1;
        }

        for (const l of linhasPedido) {
            const linha = registrar(l.itemId, l.nome);
            linha.unidades += l.qtd;
            linha.receita += l.receita;
            linha.pedidos += 1;
            linha.moeda = linha.moeda || moedaPedido;
            if (taxasPedido != null && receitaPedido > 0) {
                const fatia = l.receita / receitaPedido;
                linha.taxas += taxasPedido * fatia;
                // Cada tipo é rateado pela MESMA fatia do total, senão a soma
                // do detalhamento não fecharia com a tarifa exibida.
                for (const [tipo, valor] of Object.entries(taxasPorTipoPedido || {})) {
                    linha.porTipo[tipo] = (linha.porTipo[tipo] || 0) + valor * fatia;
                }
                linha.unidadesComTaxa += l.qtd;
            }
        }
    }

    // Produto que só gastou com anúncio e não vendeu também precisa
    // aparecer: é prejuízo puro, e some se a lista sair só das vendas.
    if (ads) {
        for (const [itemId, dados] of Object.entries(ads.porItem || {})) {
            if (dados.gasto > 0 && !porItem[itemId]) registrar(itemId, (ads.nomePorItem && ads.nomePorItem[itemId]) || null);
        }
    }

    const semNome = Object.values(porItem).filter((p) => !p.nome).map((p) => p.id).slice(0, 50);
    if (semNome.length > 0) {
        try {
            const resp = await shopeeFetch(userId, `/api/v2/product/get_item_base_info?item_id_list=${semNome.join(',')}`);
            if (resp.ok) {
                const data = await resp.json();
                for (const it of (data.response && data.response.item_list) || []) {
                    if (it && it.item_id && porItem[String(it.item_id)]) {
                        porItem[String(it.item_id)].nome = it.item_name || porItem[String(it.item_id)].nome;
                        porItem[String(it.item_id)].sku = it.item_sku || null;
                    }
                }
            }
        } catch (e) { /* sem nome a tela mostra o id, não é motivo pra falhar */ }
    }

    console.log(`[shopee-diag] margem: ${vendas.length} venda(s) na fatia, ${pedidosProcessados} processado(s), proximoAte=${proximoAte}`);

    // Link pro anúncio na Shopee (pedido do usuário: clicar no nome abre a
    // página real do produto) — formato público da Shopee, não precisa de
    // chamada extra à API: só o shop_id, que já temos pra assinar as outras.
    let linkShopId = null;
    try { ({ shopId: linkShopId } = await getShopeeToken(userId)); } catch (e) { /* sem shop_id, item fica sem link */ }
    const itensComLink = Object.values(porItem).map((it) => ({
        ...it,
        link: linkShopId ? `https://shopee.com.br/product/${linkShopId}/${it.id}` : null,
    }));

    res.json({
        periodo: { dias, de, ate },
        // Valores BRUTOS (somas, não médias): a tela junta as fatias e só
        // então divide. Média de média daria número errado.
        itens: itensComLink,
        adsPorItem: ads ? ads.porItem : null,
        ads: ads ? {
            disponivel: !!ads.disponivel,
            motivo: ads.motivo || null,
            campanhas: ads.campanhas || 0,
            campanhasComGasto: ads.campanhasComGasto || 0,
            comItemId: ads.comItemId || 0,
            gastoLoja: ads.gastoLoja != null ? ads.gastoLoja : null,
        } : null,
        pedidosAnalisados: pedidosProcessados,
        pedidosComErro,
        proximoAte,
        cortado: proximoAte != null,
    });
}

/**
 * Um passo do pré-cálculo da margem da Shopee: mesma lógica do
 * handleShopeeMargem de cima (uma chamada de escrow por pedido, por isso o
 * orçamento de tempo), mas continuando sozinho entre ticks do cron — sem
 * depender da tela pedir "Continuar" — e guardando um balde por dia
 * (porDia) em cada produto, pelo create_time do pedido, pra
 * fatiarMargemCacheShopee recortar qualquer período sem reler a Shopee.
 */
async function cicloMargemCronShopee(userId, orcamentoMs) {
    const inicioTick = Date.now();
    const linha = await lerMargemCache(userId, 'shopee');

    let progresso = linha && linha.fase ? linha.progresso : null;
    // progresso de ciclo começado antes desta correção (sem pedidosPorDia)
    // não tem como recortar "Pedidos" pelo período escolhido — descarta e
    // reinicia o ciclo do zero (custo único), mesma ideia da migração já
    // feita pro NextToken da Amazon.
    if (progresso && !progresso.pedidosPorDia) progresso = null;
    if (!progresso) {
        if (linha && linha.resumo_em && Date.now() - new Date(linha.resumo_em).getTime() < MARGEM_CRON_REFRESH_MS) {
            return 'resumo ainda fresco, nada a fazer';
        }
        const ate = Math.floor(Date.now() / 1000);
        progresso = {
            porItem: {}, de: ate - MARGEM_CRON_DIAS * 86400, ate, proximoAte: ate,
            pedidosProcessados: 0, pedidosComErro: 0, adsBuscado: false, ads: null,
            pedidosPorDia: {},
        };
    }

    // Anúncios uma vez só por ciclo (não por tick): é uma busca pesada à
    // parte (campanhas → produtos → desempenho diário), e o gasto é do
    // período inteiro, não de uma fatia de pedidos.
    if (!progresso.adsBuscado) {
        try {
            progresso.ads = await gastoAdsPorItemShopee(userId, progresso.de, progresso.ate);
        } catch (e) { progresso.ads = null; }
        progresso.adsBuscado = true;
    }

    const CONTAM_COMO_VENDA = new Set(['READY_TO_SHIP', 'PROCESSED', 'SHIPPED', 'COMPLETED']);
    const registrar = (itemId, nome) => {
        if (!progresso.porItem[itemId]) {
            progresso.porItem[itemId] = { id: itemId, nome: nome || null, sku: null, unidades: 0, unidadesComTaxa: 0, receita: 0, taxas: 0, porTipo: {}, pedidos: 0, moeda: null, porDia: {} };
        }
        if (nome && !progresso.porItem[itemId].nome) progresso.porItem[itemId].nome = nome;
        return progresso.porItem[itemId];
    };
    const bucketDoDia = (linha2, dia) => {
        if (!dia) return null;
        return linha2.porDia[dia] || (linha2.porDia[dia] = { unidades: 0, receita: 0, taxas: 0, unidadesComTaxa: 0, pedidos: 0 });
    };

    let terminou = false;
    while (!terminou) {
        if (Date.now() - inicioTick > orcamentoMs) break;

        const fimJanela = progresso.proximoAte;
        const inicioJanela = Math.max(progresso.de, fimJanela - SHOPEE_JANELA_PEDIDOS_DIAS * 86400);
        const orderSns = await listarPedidosShopee(userId, inicioJanela, fimJanela);
        const detalhes = await detalharPedidosShopee(userId, [...new Set(orderSns)]);
        const vendas = detalhes
            .filter((o) => CONTAM_COMO_VENDA.has(o.order_status))
            .sort((a, b) => (numShopee(b.create_time) || 0) - (numShopee(a.create_time) || 0));

        let paradaPorOrcamento = false;
        for (const o of vendas) {
            if (Date.now() - inicioTick > orcamentoMs) {
                progresso.proximoAte = (numShopee(o.create_time) || inicioJanela) + 1;
                paradaPorOrcamento = true;
                break;
            }

            const dia = diaBrasilia((numShopee(o.create_time) || 0) * 1000);
            const linhasPedido = [];
            for (const it of o.item_list || []) {
                if (!it.item_id) continue;
                const qtd = numShopee(it.model_quantity_purchased) || 0;
                const precoUn = numShopee(it.model_discounted_price) ?? numShopee(it.model_original_price) ?? 0;
                linhasPedido.push({ itemId: String(it.item_id), nome: it.item_name || null, qtd, receita: precoUn * qtd });
            }
            if (linhasPedido.length === 0) continue;
            const receitaPedido = linhasPedido.reduce((soma, l) => soma + l.receita, 0);

            let taxasPedido = null;
            let taxasPorTipoPedido = null;
            let moedaPedido = o.currency || null;
            try {
                const resp = await shopeeFetch(userId, `/api/v2/payment/get_escrow_detail?order_sn=${encodeURIComponent(o.order_sn)}`);
                if (resp.ok) {
                    const data = await resp.json();
                    if (!data.error) {
                        const renda = (data.response && data.response.order_income) || {};
                        const detalhe = detalharTaxasShopee(renda);
                        taxasPedido = detalhe.total;
                        taxasPorTipoPedido = detalhe.porTipo;
                        moedaPedido = renda.currency || moedaPedido;
                        for (const it of renda.items || []) {
                            if (!it || !it.item_id) continue;
                            const extra = Math.abs(numShopee(it.ams_commission_fee) || 0);
                            if (extra > 0) {
                                const linha2 = registrar(String(it.item_id), it.item_name);
                                linha2.taxas += extra;
                                linha2.porTipo.ams_commission_fee = (linha2.porTipo.ams_commission_fee || 0) + extra;
                                const bucket = bucketDoDia(linha2, dia);
                                if (bucket) bucket.taxas += extra;
                            }
                        }
                        progresso.pedidosProcessados += 1;
                        progresso.pedidosPorDia[dia] = (progresso.pedidosPorDia[dia] || 0) + 1;
                    } else { progresso.pedidosComErro += 1; }
                } else { progresso.pedidosComErro += 1; }
            } catch (e) { progresso.pedidosComErro += 1; }

            for (const l of linhasPedido) {
                const linha2 = registrar(l.itemId, l.nome);
                linha2.unidades += l.qtd;
                linha2.receita += l.receita;
                linha2.pedidos += 1;
                linha2.moeda = linha2.moeda || moedaPedido;
                const bucket = bucketDoDia(linha2, dia);
                if (bucket) { bucket.unidades += l.qtd; bucket.receita += l.receita; bucket.pedidos += 1; }
                if (taxasPedido != null && receitaPedido > 0) {
                    const fatia = l.receita / receitaPedido;
                    const taxaFatia = taxasPedido * fatia;
                    linha2.taxas += taxaFatia;
                    for (const [tipo, valor] of Object.entries(taxasPorTipoPedido || {})) {
                        linha2.porTipo[tipo] = (linha2.porTipo[tipo] || 0) + valor * fatia;
                    }
                    linha2.unidadesComTaxa += l.qtd;
                    // bucket.taxas também precisa da tarifa principal, não só do
                    // ams_commission_fee somado mais abaixo — sem isto, qualquer
                    // período menor que o ciclo inteiro (recortado por porDia em
                    // fatiarMargemCacheShopee) saía quase sem tarifa nenhuma,
                    // inflando o líquido de 7/30/60 dias bem acima do real.
                    if (bucket) { bucket.unidadesComTaxa += l.qtd; bucket.taxas += taxaFatia; }
                }
            }
        }

        if (paradaPorOrcamento) break;
        // Esta janela fechou inteira: a próxima começa onde esta terminou.
        progresso.proximoAte = inicioJanela;
        if (progresso.proximoAte <= progresso.de) { terminou = true; break; }
    }

    if (!terminou) {
        await salvarMargemCache(userId, 'shopee', { fase: 'pedidos', progresso, erro: null });
        return `parcial: ${progresso.pedidosProcessados} pedido(s), continua no próximo ciclo`;
    }

    // Produto que só gastou com anúncio e não vendeu também precisa
    // aparecer: é prejuízo puro, e some se a lista sair só das vendas.
    if (progresso.ads) {
        for (const [itemId, dados] of Object.entries(progresso.ads.porItem || {})) {
            if (dados.gasto > 0 && !progresso.porItem[itemId]) registrar(itemId, (progresso.ads.nomePorItem && progresso.ads.nomePorItem[itemId]) || null);
        }
    }

    const semNome = Object.values(progresso.porItem).filter((p) => !p.nome).map((p) => p.id).slice(0, 50);
    if (semNome.length > 0) {
        try {
            const resp = await shopeeFetch(userId, `/api/v2/product/get_item_base_info?item_id_list=${semNome.join(',')}`);
            if (resp.ok) {
                const data = await resp.json();
                for (const it of (data.response && data.response.item_list) || []) {
                    if (it && it.item_id && progresso.porItem[String(it.item_id)]) {
                        progresso.porItem[String(it.item_id)].nome = it.item_name || progresso.porItem[String(it.item_id)].nome;
                        progresso.porItem[String(it.item_id)].sku = it.item_sku || null;
                    }
                }
            }
        } catch (e) { /* sem nome a tela mostra o id, não é motivo pra falhar */ }
    }

    let linkShopId = null;
    try { ({ shopId: linkShopId } = await getShopeeToken(userId)); } catch (e) { /* sem shop_id, item fica sem link */ }
    const itens = Object.values(progresso.porItem).map((it) => ({
        ...it,
        link: linkShopId ? `https://shopee.com.br/product/${linkShopId}/${it.id}` : null,
    }));

    const resumoFinal = {
        periodo: { de: progresso.de, ate: progresso.ate, dias: MARGEM_CRON_DIAS },
        itens,
        adsPorItem: progresso.ads ? progresso.ads.porItem : null,
        ads: progresso.ads ? {
            disponivel: !!progresso.ads.disponivel,
            motivo: progresso.ads.motivo || null,
            campanhas: progresso.ads.campanhas || 0,
            campanhasComGasto: progresso.ads.campanhasComGasto || 0,
            comItemId: progresso.ads.comItemId || 0,
            gastoLoja: progresso.ads.gastoLoja != null ? progresso.ads.gastoLoja : null,
        } : null,
        pedidosAnalisados: progresso.pedidosProcessados,
        pedidosComErro: progresso.pedidosComErro,
        pedidosPorDia: progresso.pedidosPorDia,
        cortado: false,
    };
    await salvarMargemCache(userId, 'shopee', { resumo: resumoFinal, resumo_em: new Date().toISOString(), fase: null, progresso: null, erro: null });
    return `resumo completo: ${itens.length} produto(s), ${progresso.pedidosProcessados} pedido(s)`;
}

/**
 * Recorta o cache de 90 dias da Shopee pro período pedido, somando só os
 * dias que interessam de cada produto (porDia) — mesma ideia do
 * fatiarMargemCacheAmazon. O gasto com anúncios não tem balde por dia (a
 * busca já é pesada o bastante só pra 90 dias inteiros — ver
 * cicloMargemCronShopee): é escalado proporcionalmente pela fração de dias
 * pedida, igual o fatorJanela que a Amazon já usa pro mesmo descompasso.
 */
function fatiarMargemCacheShopee(resumoCompleto, diasSolicitados) {
    if (diasSolicitados >= resumoCompleto.periodo.dias) return resumoCompleto;

    const ateIso = diaBrasilia(resumoCompleto.periodo.ate * 1000);
    const deIso = somarDiasIso(ateIso, -(diasSolicitados - 1));
    const dentroDoPeriodo = (dia) => dia >= deIso && dia <= ateIso;

    const itens = [];
    for (const it of resumoCompleto.itens) {
        let unidades = 0;
        let receita = 0;
        let taxas = 0;
        let unidadesComTaxa = 0;
        let pedidos = 0;
        for (const b of Object.entries(it.porDia || {}).filter(([dia]) => dentroDoPeriodo(dia)).map(([, v]) => v)) {
            unidades += b.unidades;
            receita += b.receita;
            taxas += b.taxas;
            unidadesComTaxa += b.unidadesComTaxa;
            pedidos += b.pedidos || 0;
        }
        if (unidades <= 0) continue; // sem venda neste período menor — não aparece
        // porTipo não tem balde por dia: rateia pela mesma fração das taxas
        // totais, só pra manter o detalhamento proporcional ao que sobrou.
        const fracaoTaxas = it.taxas > 0 ? taxas / it.taxas : 0;
        const porTipo = {};
        Object.entries(it.porTipo || {}).forEach(([tipo, valor]) => { porTipo[tipo] = valor * fracaoTaxas; });
        itens.push({ ...it, unidades, receita, taxas, unidadesComTaxa, porTipo, pedidos });
    }
    itens.sort((a, b) => b.unidades - a.unidades);

    // Fração linear do total de 90 dias — só serve de FALLBACK pra cache
    // salvo antes de 30/12/2026, que não tem o balde por dia do Ads ainda
    // (ver migração logo abaixo). Errado sempre que o ritmo de gasto muda
    // entre os meses, por isso o balde por dia é sempre preferido quando existe.
    const fracaoDias = diasSolicitados / resumoCompleto.periodo.dias;
    const adsPorItem = resumoCompleto.adsPorItem
        ? Object.fromEntries(Object.entries(resumoCompleto.adsPorItem).map(([id, a]) => {
            if (!a.porDia) {
                return [id, { ...a, gasto: a.gasto * fracaoDias, cliques: a.cliques * fracaoDias, impressoes: a.impressoes * fracaoDias, gmv: a.gmv * fracaoDias }];
            }
            let gasto = 0, cliques = 0, impressoes = 0, pedidosAds = 0, gmv = 0;
            for (const [dia, bd] of Object.entries(a.porDia)) {
                if (!dentroDoPeriodo(dia)) continue;
                gasto += bd.gasto; cliques += bd.cliques; impressoes += bd.impressoes; pedidosAds += bd.pedidosAds; gmv += bd.gmv;
            }
            return [id, { ...a, gasto, cliques, impressoes, pedidosAds, gmv }];
        }))
        : null;
    const ads = resumoCompleto.ads
        ? { ...resumoCompleto.ads, gastoLoja: resumoCompleto.ads.gastoLoja != null ? resumoCompleto.ads.gastoLoja * fracaoDias : null }
        : null;

    // pedidosAnalisados do resumo completo é o total do ciclo de 90 dias
    // inteiro — sem isto, trocar de período nunca mudava esse número (ver
    // pedidosPorDia, somado por dia junto com cada produto acima).
    let pedidosAnalisados = 0;
    for (const [dia, n] of Object.entries(resumoCompleto.pedidosPorDia || {})) {
        if (dentroDoPeriodo(dia)) pedidosAnalisados += n;
    }

    return {
        ...resumoCompleto,
        // de/ate continuam em epoch-segundos, mesmo formato que
        // handleShopeeMargem sempre devolveu (deIso/ateIso acima são só pra
        // bater com as chaves "AAAA-MM-DD" do porDia).
        periodo: { de: resumoCompleto.periodo.ate - diasSolicitados * 86400, ate: resumoCompleto.periodo.ate, dias: diasSolicitados },
        itens, adsPorItem, ads, pedidosAnalisados,
    };
}

async function handleShopeeMargemCache(req, res, userId) {
    const linha = await lerMargemCache(userId, 'shopee');
    if (!linha || !linha.resumo) {
        return res.json({ pronto: false, calculando: !!(linha && linha.fase), erro: (linha && linha.erro) || null });
    }
    const dias = Math.min(90, Math.max(7, Number(req.query.dias) || linha.resumo.periodo.dias));
    res.json({
        pronto: true,
        resumo: fatiarMargemCacheShopee(linha.resumo, dias),
        resumoEm: linha.resumo_em,
        calculando: !!linha.fase,
        erro: linha.erro || null,
    });
}

async function tratarShopee(req, res) {
    if (req.method === 'POST') {
        const userId = await getVerifiedUserId(req);
        if (!userId) return res.status(401).json({ connected: false, error: 'Sessão inválida ou expirada. Faça login novamente.' });
        return await disconnectShopee(req, res, userId);
    }

    if (['pedidos', 'produtos', 'financas', 'resumo', 'margem', 'margem-cache'].includes(req.query.action)) {
        const userId = await requireAccess(req, res);
        if (!userId) return;
        try {
            if (req.query.action === 'pedidos') return await handleShopeePedidos(req, res, userId);
            if (req.query.action === 'produtos') return await handleShopeeProdutos(req, res, userId);
            if (req.query.action === 'financas') return await handleShopeeFinancas(req, res, userId);
            if (req.query.action === 'margem') return await handleShopeeMargem(req, res, userId);
            if (req.query.action === 'margem-cache') return await handleShopeeMargemCache(req, res, userId);
            return await handleShopeeResumo(req, res, userId);
        } catch (err) {
            return res.status(500).json({ error: err.message });
        }
    }

    const userId = await requireAccess(req, res, true);
    if (!userId) return;
    return await statusShopee(req, res, userId);
}

function safeEqualAds(a, b) {
    const bufA = Buffer.from(String(a || ''), 'utf8');
    const bufB = Buffer.from(String(b || ''), 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

// "Conectado" aqui cobre dois caminhos: OAuth de verdade (amazon_ads_refresh_token)
// ou um relatório CSV enviado à mão (ver uploadCsvAmazonAds) — a Amazon rejeitou o
// pedido de acesso à Advertising API deste app (exige cadastro na Partner Network),
// então por enquanto o CSV é a única forma de ter esse dado sem a API. `fonte`
// diferencia os dois pro front mostrar o aviso certo.
async function statusAmazonAds(req, res, userId) {
    const { data: perfil, error } = await supabaseAdmin
        .from('profiles')
        .select('amazon_ads_refresh_token, amazon_ads_relatorio_atualizado_em')
        .eq('id', userId)
        .maybeSingle();
    if (error) return res.status(500).json({ connected: false, error: error.message });
    const temApi = !!(perfil && perfil.amazon_ads_refresh_token);
    const temRelatorio = !!(perfil && perfil.amazon_ads_relatorio_atualizado_em);
    if (!temApi && !temRelatorio) return res.json({ connected: false, motivo: 'nao_conectado' });
    res.json({
        connected: true,
        fonte: temApi ? 'api' : 'csv',
        relatorioAtualizadoEm: (perfil && perfil.amazon_ads_relatorio_atualizado_em) || null,
    });
}

// Upload manual do relatório de Sponsored Products (CSV exportado direto do
// Amazon Ads console) — o front já parseou o arquivo e manda linhas prontas.
// Mesma tabela/formato que o cron da API grava (amazon_ads_relatorio):
// sobrescreve tudo que havia antes, igual conferirRelatorioGasto faz.
async function uploadCsvAmazonAds(req, res, userId) {
    let body = req.body;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch (e) { body = {}; }
    }
    body = body || {};
    const linhasBrutas = Array.isArray(body.linhas) ? body.linhas : [];
    if (!linhasBrutas.length) return res.status(400).json({ error: 'Nenhuma linha recebida.' });
    if (linhasBrutas.length > 3000) return res.status(400).json({ error: 'Arquivo com mais de 3000 linhas — exporte um período menor.' });

    // O front tenta ler o período real da coluna "Intervalo de datas" do CSV
    // (relatório pode ser de 7/30/90 dias — não dá pra supor). Sem isso (ou
    // com algo fora do razoável), cai no mesmo padrão de 30 dias de antes.
    const dataValida = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
    let periodoInicio = body.periodoInicio;
    let periodoFim = body.periodoFim;
    const diasPeriodo = dataValida(periodoInicio) && dataValida(periodoFim)
        ? Math.round((new Date(periodoFim).getTime() - new Date(periodoInicio).getTime()) / 86400000) + 1
        : 0;
    if (!diasPeriodo || diasPeriodo < 1 || diasPeriodo > 400) {
        periodoInicio = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
        periodoFim = new Date().toISOString().slice(0, 10);
    }

    const linhas = linhasBrutas
        .map((l) => {
            const asin = String((l && l.asin) || '').trim().toUpperCase();
            if (!asin) return null;
            const campanha = l && l.campaignName ? String(l.campaignName).trim().slice(0, 200) : null;
            return {
                user_id: userId,
                asin: asin.slice(0, 20),
                sku: l && l.sku ? String(l.sku).trim().slice(0, 100) : null,
                // Campanha não tem um id numérico no CSV exportado — deriva um
                // id estável a partir do nome (ou do ASIN, se não houver nome)
                // só pra respeitar a chave primária (user_id, asin, campaign_id).
                campaign_id: 'csv-' + crypto.createHash('sha1').update(campanha || asin).digest('hex').slice(0, 16),
                campaign_name: campanha,
                impressoes: Math.max(0, Math.round(Number(l && l.impressoes) || 0)),
                cliques: Math.max(0, Math.round(Number(l && l.cliques) || 0)),
                gasto: Math.max(0, Number(l && l.gasto) || 0),
                vendas_atribuidas: Math.max(0, Number(l && l.vendasAtribuidas) || 0),
                pedidos_atribuidos: Math.max(0, Math.round(Number(l && l.pedidosAtribuidos) || 0)),
                periodo_inicio: periodoInicio,
                periodo_fim: periodoFim,
                atualizado_em: new Date().toISOString(),
            };
        })
        .filter(Boolean);

    if (!linhas.length) return res.status(400).json({ error: 'Nenhuma linha com ASIN válido encontrada no arquivo.' });

    // O mesmo ASIN+campanha pode aparecer em mais de uma linha do CSV (ex.: uma
    // por ad group) — soma antes de gravar, já que a chave primária é só por
    // ASIN+campanha, não por ad group.
    const porChave = new Map();
    for (const l of linhas) {
        const chave = `${l.asin}|${l.campaign_id}`;
        const atual = porChave.get(chave);
        if (!atual) { porChave.set(chave, l); continue; }
        atual.impressoes += l.impressoes;
        atual.cliques += l.cliques;
        atual.gasto += l.gasto;
        atual.vendas_atribuidas += l.vendas_atribuidas;
        atual.pedidos_atribuidos += l.pedidos_atribuidos;
        atual.sku = atual.sku || l.sku;
    }
    const linhasParaSalvar = [...porChave.values()];

    const { error: erroDelete } = await supabaseAdmin.from('amazon_ads_relatorio').delete().eq('user_id', userId);
    if (erroDelete) return res.status(500).json({ error: erroDelete.message });

    const { error: erroInsert } = await supabaseAdmin.from('amazon_ads_relatorio').insert(linhasParaSalvar);
    if (erroInsert) return res.status(500).json({ error: erroInsert.message });

    const { error: erroPerfil } = await supabaseAdmin
        .from('profiles')
        .update({ amazon_ads_relatorio_atualizado_em: new Date().toISOString() })
        .eq('id', userId);
    if (erroPerfil) return res.status(500).json({ error: erroPerfil.message });

    res.json({ ok: true, linhas: linhasParaSalvar.length });
}

async function dadosAmazonAds(req, res, userId) {
    const { data: linhas, error } = await supabaseAdmin
        .from('amazon_ads_relatorio')
        .select('*')
        .eq('user_id', userId)
        .order('gasto', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    res.json({ produtos: linhas || [] });
}

async function disconnectAmazonAds(req, res, userId) {
    const { error } = await supabaseAdmin
        .from('profiles')
        .update({
            amazon_ads_access_token: null,
            amazon_ads_refresh_token: null,
            amazon_ads_token_expires_at: null,
            amazon_ads_profile_id: null,
            amazon_ads_relatorio_pendente_id: null,
            amazon_ads_relatorio_pedido_em: null,
            amazon_ads_relatorio_atualizado_em: null,
        })
        .eq('id', userId);
    if (error) return res.status(500).json({ error: 'Erro ao desconectar os anúncios da Amazon.' });
    await supabaseAdmin.from('amazon_ads_relatorio').delete().eq('user_id', userId);
    res.json({ disconnected: true });
}

// Chamado pelo GitHub Actions (header x-cron-secret) 1x por dia — não precisa
// dos 15 min do ML, já que o relatório de anúncios é diário e cada rodada só
// confere/avança o estado (ver conferirRelatorioGasto). Varre todos os
// usuários com conexão de anúncios ativa.
async function cronAmazonAds(req, res) {
    const { data: perfis, error } = await supabaseAdmin
        .from('profiles')
        .select('id')
        .not('amazon_ads_refresh_token', 'is', null);
    if (error) return res.status(500).json({ error: error.message });

    const resultados = [];
    for (const perfil of perfis || []) {
        try {
            const msg = await conferirRelatorioGasto(perfil.id);
            resultados.push({ userId: perfil.id, ok: true, msg });
        } catch (err) {
            resultados.push({ userId: perfil.id, ok: false, erro: err.message });
        }
    }
    res.json({ checados: resultados.length, resultados });
}

async function tratarAmazonAds(req, res) {
    const cronSecret = req.headers['x-cron-secret'];
    if (cronSecret !== undefined) {
        if (!process.env.CRON_SECRET || !safeEqualAds(cronSecret, process.env.CRON_SECRET)) {
            return res.status(403).json({ error: 'Invalid cron secret.' });
        }
        if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
        return await cronAmazonAds(req, res);
    }

    if (req.method === 'POST' && req.query.action === 'upload-csv') {
        const userId = await requireAccess(req, res);
        if (!userId) return;
        return await uploadCsvAmazonAds(req, res, userId);
    }

    if (req.method === 'POST') {
        const userId = await getVerifiedUserId(req);
        if (!userId) return res.status(401).json({ connected: false, error: 'Sessão inválida ou expirada. Faça login novamente.' });
        return await disconnectAmazonAds(req, res, userId);
    }

    const userId = await requireAccess(req, res);
    if (!userId) return;

    if (req.query.action === 'dados') return await dadosAmazonAds(req, res, userId);
    return await statusAmazonAds(req, res, userId);
}

// ── Afiliados do Mercado Livre (custo por anúncio) ──────────────────────
// Sem API pública pro programa de Afiliados do ML (confirmado: não existe
// endpoint documentado nem de relatório nem de link) — o usuário baixa o
// relatório de campanhas (.xlsx) em vendedores.mercadolivre.com.br/seller-
// affiliates/orders e importa aqui. O custo é salvo por ANÚNCIO (item_id) e
// por DIA, pra poder recortar qualquer período sem reimportar — mesma
// técnica usada pro Ads da Shopee (ver gastoAdsPorItemShopee acima): uma
// fração linear do total inflaria/subestimaria sempre que o ritmo de vendas
// por afiliado mudasse entre os meses.

async function statusMlAfiliados(req, res, userId) {
    const { data: linhas, error } = await supabaseAdmin
        .from('ml_afiliados_relatorio')
        .select('item_id, custo_total, unidades_afiliado, pedidos_afiliado, por_dia, periodo_inicio, periodo_fim, atualizado_em')
        .eq('user_id', userId);
    if (error) return res.status(500).json({ error: error.message });
    if (!linhas || !linhas.length) return res.json({ conectado: false });

    const porItem = {};
    for (const l of linhas) {
        porItem[l.item_id] = {
            custoTotal: Number(l.custo_total) || 0,
            unidadesAfiliado: Number(l.unidades_afiliado) || 0,
            pedidosAfiliado: Number(l.pedidos_afiliado) || 0,
            porDia: l.por_dia || {},
        };
    }
    res.json({
        conectado: true,
        periodoInicio: linhas[0].periodo_inicio,
        periodoFim: linhas[0].periodo_fim,
        atualizadoEm: linhas[0].atualizado_em,
        porItem,
    });
}

// Upload manual do relatório de campanhas de Afiliados (.xlsx exportado do
// painel do ML) — o front manda o arquivo inteiro em base64 porque o parser
// (ver _xlsx-helper.js) roda aqui, não no navegador (evita puxar uma lib de
// terceiros só pro front ler .xlsx). Sobrescreve tudo que havia antes, igual
// o upload de CSV da Amazon Ads faz.
async function uploadMlAfiliados(req, res, userId) {
    let body = req.body;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch (e) { body = {}; }
    }
    body = body || {};
    const arquivoBase64 = body.arquivoBase64;
    if (!arquivoBase64 || typeof arquivoBase64 !== 'string') return res.status(400).json({ error: 'Nenhum arquivo recebido.' });
    // Bem acima do que um relatório de 90 dias gera (o de referência, com 416
    // vendas, tinha 30 KB) — só pra não deixar passar um upload sem limite.
    if (arquivoBase64.length > 10 * 1024 * 1024) return res.status(400).json({ error: 'Arquivo grande demais.' });

    let relatorio;
    try {
        relatorio = lerRelatorioAfiliadosMl(arquivoBase64);
    } catch (err) {
        return res.status(400).json({ error: 'Não consegui ler esse arquivo. Confira se é o relatório de campanhas (.xlsx) baixado em Vendas com afiliados > Relatório de campanhas.' });
    }
    if (!relatorio.linhas.length) return res.status(400).json({ error: 'O relatório não tem nenhuma venda de afiliado no período.' });

    const porItem = new Map();
    for (const l of relatorio.linhas) {
        if (!l.idProduto) continue;
        // o relatório de Afiliados traz o ID do produto sem o prefixo "MLB"
        // (ex: "3967093393"), mas os anúncios no resto do painel usam "MLB3967093393".
        const idItem = /^\d+$/.test(l.idProduto) ? ("MLB" + l.idProduto) : l.idProduto;
        const custo = l.unidades * l.tarifaPorUnidade;
        let acc = porItem.get(idItem);
        if (!acc) { acc = { custoTotal: 0, unidadesAfiliado: 0, pedidosAfiliado: 0, porDia: {} }; porItem.set(idItem, acc); }
        acc.custoTotal += custo;
        acc.unidadesAfiliado += l.unidades;
        acc.pedidosAfiliado += 1;
        const dia = l.data && /^\d{4}-\d{2}-\d{2}$/.test(l.data) ? l.data : null;
        if (dia) {
            const bd = acc.porDia[dia] || { custo: 0, unidades: 0, pedidos: 0 };
            bd.custo += custo; bd.unidades += l.unidades; bd.pedidos += 1;
            acc.porDia[dia] = bd;
        }
    }

    const linhasParaSalvar = [...porItem.entries()].map(([itemId, acc]) => ({
        user_id: userId,
        item_id: itemId,
        custo_total: acc.custoTotal,
        unidades_afiliado: acc.unidadesAfiliado,
        pedidos_afiliado: acc.pedidosAfiliado,
        por_dia: acc.porDia,
        periodo_inicio: relatorio.periodoInicio,
        periodo_fim: relatorio.periodoFim,
        atualizado_em: new Date().toISOString(),
    }));

    const { error: erroDelete } = await supabaseAdmin.from('ml_afiliados_relatorio').delete().eq('user_id', userId);
    if (erroDelete) return res.status(500).json({ error: erroDelete.message });
    const { error: erroInsert } = await supabaseAdmin.from('ml_afiliados_relatorio').insert(linhasParaSalvar);
    if (erroInsert) return res.status(500).json({ error: erroInsert.message });

    res.json({ ok: true, itens: linhasParaSalvar.length, vendas: relatorio.linhas.length });
}

async function tratarMlAfiliados(req, res) {
    if (req.method === 'POST' && req.query.action === 'upload') {
        const userId = await requireAccess(req, res);
        if (!userId) return;
        return await uploadMlAfiliados(req, res, userId);
    }
    if (req.method === 'DELETE') {
        const userId = await getVerifiedUserId(req);
        if (!userId) return res.status(401).json({ error: 'Sessão inválida ou expirada. Faça login novamente.' });
        const { error } = await supabaseAdmin.from('ml_afiliados_relatorio').delete().eq('user_id', userId);
        if (error) return res.status(500).json({ error: error.message });
        return res.json({ disconnected: true });
    }
    const userId = await requireAccess(req, res);
    if (!userId) return;
    return await statusMlAfiliados(req, res, userId);
}

// ── Custos de produto (tabela unificada por SKU) ────────────────────────
// Pedido do usuário: cadastrar o custo UMA vez por SKU e reusar em Amazon,
// Shopee e Mercado Livre, em vez de repetir por plataforma. O custo em si
// mora numa tabela nova (product_cost_by_sku) e é lido/salvo direto pelo
// Supabase client no navegador (ver supabase_client.js) — sem function
// aqui. O que PRECISA de backend é só coletar o SKU de cada plataforma
// (exige token OAuth do vendedor), por isso essas três ações moram aqui.
//
// Esta rota só LÊ cada marketplace pra listar SKU + título — não muda nada
// do que os outros painéis já fazem.

// A Amazon acrescenta "-FBA" no SKU de produtos enviados ao Full; o mesmo
// produto sem Full usa o SKU puro. Tirar o sufixo deixa as duas variações
// do mesmo produto caindo na mesma linha da tabela unificada.
function normalizarSkuAmazon(sku) {
    if (!sku) return null;
    return String(sku).trim().replace(/-FBA$/i, '').trim() || null;
}

async function handleCustosSkuMl(req, res, userId) {
    const { data: perfil } = await supabaseAdmin.from('profiles').select('ml_user_id').eq('id', userId).maybeSingle();
    const mlUserId = perfil && perfil.ml_user_id;
    if (!mlUserId) return res.json({ itens: [], cortado: false, proximoOffset: null });

    const offset = Math.max(0, Number(req.query.offset) || 0);
    const LIMITE = 100;
    const resp = await mlFetch(userId, `/users/${mlUserId}/items/search?status=active&limit=${LIMITE}&offset=${offset}`);
    if (!resp.ok) return res.status(resp.status).json({ error: await resp.text() });
    const data = await resp.json();
    const ids = data.results || [];
    const total = (data.paging && data.paging.total) || ids.length;
    if (!ids.length) return res.json({ itens: [], cortado: false, proximoOffset: null });

    const entradas = await itemsMultiget(userId, ids, 'id,title,attributes,available_quantity');
    // "Ativo e à venda" pro usuário quer dizer com estoque — item ML pode
    // continuar com status active mesmo zerado.
    const itens = entradas.filter((e) => e.code === 200 && e.body && Number(e.body.available_quantity) > 0).map((e) => {
        const atributos = Array.isArray(e.body.attributes) ? e.body.attributes : [];
        const skuAttr = atributos.find((a) => a.id === 'SELLER_SKU');
        return {
            idPlataforma: e.body.id,
            titulo: e.body.title || null,
            sku: (skuAttr && (skuAttr.value_name || skuAttr.value_id)) || null,
        };
    });
    const proximoOffset = offset + LIMITE < total ? offset + LIMITE : null;
    res.json({ itens, cortado: proximoOffset != null, proximoOffset });
}

const CUSTOS_SKU_SHOPEE_PAGE = 50;

async function handleCustosSkuShopee(req, res, userId) {
    const offset = Math.max(0, numShopee(req.query.offset) || 0);
    const qsLista = new URLSearchParams({ offset: String(offset), page_size: String(CUSTOS_SKU_SHOPEE_PAGE), item_status: 'NORMAL' });
    const respLista = await shopeeFetch(userId, `/api/v2/product/get_item_list?${qsLista.toString()}`);
    if (!respLista.ok) return res.status(respLista.status).json({ error: await respLista.text() });
    const dataLista = await respLista.json();
    if (dataLista.error) return res.status(502).json({ error: `Shopee recusou get_item_list: ${dataLista.error} — ${dataLista.message || ''}` });

    const itemIds = ((dataLista.response && dataLista.response.item) || []).map((i) => i.item_id).filter(Boolean);
    const temMais = !!(dataLista.response && dataLista.response.has_next_page);
    if (!itemIds.length) return res.json({ itens: [], cortado: false, proximoOffset: null });

    const qsInfo = new URLSearchParams({ item_id_list: itemIds.join(',') });
    const respInfo = await shopeeFetch(userId, `/api/v2/product/get_item_base_info?${qsInfo.toString()}`);
    if (!respInfo.ok) return res.status(respInfo.status).json({ error: await respInfo.text() });
    const dataInfo = await respInfo.json();
    if (dataInfo.error) return res.status(502).json({ error: `Shopee recusou get_item_base_info: ${dataInfo.error} — ${dataInfo.message || ''}` });

    // "Ativo e à venda" pro usuário quer dizer com estoque — a Shopee considera
    // NORMAL mesmo com estoque zerado (produto esgotado continua "ativo" lá).
    const itens = ((dataInfo.response && dataInfo.response.item_list) || [])
        .filter((it) => {
            const estoque = it.stock_info_v2 && it.stock_info_v2.summary_info;
            return !estoque || numShopee(estoque.total_available_stock) > 0;
        })
        .map((it) => ({
            idPlataforma: it.item_id,
            titulo: it.item_name || null,
            sku: it.item_sku || null,
        }));
    res.json({ itens, cortado: temMais, proximoOffset: temMais ? offset + CUSTOS_SKU_SHOPEE_PAGE : null });
}

// A primeira versão pegava o SKU dos pedidos recentes (igual à margem), mas
// isso enviesava pra FBA — produto Full tende a vender/aparecer primeiro nos
// pedidos recentes, empurrando os FBM pra trás, e um produto parado há mais
// de 30 dias nunca aparecia. Troquei pelo relatório de catálogo completo da
// Amazon (Reports API, GET_MERCHANT_LISTINGS_ALL_DATA) — traz TODO produto
// ativo, não só quem vendeu recentemente. É assíncrono e pode levar horas
// pra ficar pronto na primeira vez, então o estado (reportId, status, itens
// já prontos) fica salvo em profiles — sem isso, cada chamada esqueceria que
// já tinha um relatório em andamento e pediria outro à toa (createReport
// tem limite de 1 a cada 60s).
function parseRelatorioCatalogoAmazon(texto) {
    const linhas = texto.split(/\r?\n/).filter((l) => l.trim() !== '');
    if (!linhas.length) return [];
    const cabecalho = linhas[0].split('\t').map((c) => c.trim());
    const idx = (nome) => cabecalho.indexOf(nome);
    const iSku = idx('seller-sku');
    const iTitulo = idx('item-name');
    // asin1 é a coluna padrão desse relatório (All Listings Report) — usada
    // só pra montar o link "ver na Amazon" (pedido do usuário), já que o
    // Finances API (margem) não devolve ASIN, só SKU.
    const iAsin = idx('asin1');
    if (iSku === -1) {
        throw new Error(`Relatório de catálogo da Amazon veio num formato inesperado (colunas recebidas: ${cabecalho.join(', ')}).`);
    }

    const vistos = new Map();
    for (let i = 1; i < linhas.length; i++) {
        const campos = linhas[i].split('\t');
        // Guarda TODO SKU do relatório, ativo ou não: a visão geral da
        // Amazon (handleAmazonMargem) usa este cache pra achar o nome/ASIN de
        // qualquer produto que vendeu nos últimos 30 dias, mesmo um que hoje
        // esteja pausado ou sem estoque — filtrar aqui por "ativo e à venda"
        // (como antes) deixava esses produtos sem nome na visão geral, sem
        // jeito de recuperar depois (o relatório bruto já tinha sido descartado).
        const skuBruto = (campos[iSku] || '').trim();
        const skuNorm = normalizarSkuAmazon(skuBruto);
        if (!skuNorm || vistos.has(skuNorm)) continue;
        vistos.set(skuNorm, {
            idPlataforma: skuBruto,
            titulo: iTitulo !== -1 ? (campos[iTitulo] || null) : null,
            sku: skuNorm,
            asin: iAsin !== -1 ? ((campos[iAsin] || '').trim() || null) : null,
        });
    }
    return [...vistos.values()];
}

async function handleCustosSkuAmazon(req, res, userId) {
    const { data: perfil, error: erroPerfil } = await supabaseAdmin
        .from('profiles')
        .select('amazon_catalog_report_id, amazon_catalog_report_status, amazon_catalog_report_requested_at, amazon_catalog_items')
        .eq('id', userId)
        .maybeSingle();
    if (erroPerfil) return res.status(500).json({ error: 'Erro ao ler o estado do relatório da Amazon: ' + erroPerfil.message });

    const reportIdAtual = perfil && perfil.amazon_catalog_report_id;
    const statusAtual = perfil && perfil.amazon_catalog_report_status;
    const pedirNovo = req.query.novo === '1';

    // Já tem o catálogo pronto em cache e ninguém pediu atualizar.
    if (!pedirNovo && statusAtual === 'DONE' && Array.isArray(perfil.amazon_catalog_items)) {
        return res.json({ pronto: true, status: 'DONE', itens: perfil.amazon_catalog_items });
    }

    // Pedido explícito de (re)gerar o relatório.
    if (pedirNovo) {
        const respCriar = await amazonFetch(userId, '/reports/2021-06-30/reports', {
            method: 'POST',
            body: JSON.stringify({ reportType: 'GET_MERCHANT_LISTINGS_ALL_DATA', marketplaceIds: [AMAZON_MARKETPLACE_ID] }),
        });
        if (!respCriar.ok) return res.status(respCriar.status).json({ error: `Falha ao solicitar o relatório de catálogo da Amazon: ${await respCriar.text()}` });
        const dataCriar = await respCriar.json();
        const solicitadoEm = new Date().toISOString();
        await supabaseAdmin.from('profiles').update({
            amazon_catalog_report_id: dataCriar.reportId,
            amazon_catalog_report_status: 'IN_QUEUE',
            amazon_catalog_report_requested_at: solicitadoEm,
            amazon_catalog_items: null,
        }).eq('id', userId);
        return res.json({ pronto: false, status: 'IN_QUEUE', solicitadoEm });
    }

    // Sem relatório nenhum ainda e ninguém pediu um agora — não cria sozinho
    // (só quando o usuário clicar; checar status ao abrir a tela não deve ter
    // efeito colateral nenhum).
    if (!reportIdAtual) return res.json({ pronto: false, status: null });

    // Já tentou antes e falhou — não fica tentando de novo sozinho.
    if (statusAtual === 'FATAL' || statusAtual === 'CANCELLED') {
        return res.status(502).json({ error: 'O último relatório de catálogo da Amazon falhou. Clique para tentar de novo.', status: statusAtual });
    }

    // IN_QUEUE/IN_PROGRESS registrado — confere se avançou.
    const respStatus = await amazonFetch(userId, `/reports/2021-06-30/reports/${encodeURIComponent(reportIdAtual)}`);
    if (!respStatus.ok) return res.status(respStatus.status).json({ error: `Falha ao verificar o relatório da Amazon: ${await respStatus.text()}` });
    const dataStatus = await respStatus.json();
    const novoStatus = dataStatus.processingStatus;

    if (novoStatus === 'IN_QUEUE' || novoStatus === 'IN_PROGRESS') {
        await supabaseAdmin.from('profiles').update({ amazon_catalog_report_status: novoStatus }).eq('id', userId);
        return res.json({ pronto: false, status: novoStatus, solicitadoEm: perfil.amazon_catalog_report_requested_at });
    }
    if (novoStatus === 'FATAL' || novoStatus === 'CANCELLED') {
        await supabaseAdmin.from('profiles').update({ amazon_catalog_report_status: novoStatus, amazon_catalog_report_id: null }).eq('id', userId);
        return res.status(502).json({ error: `A Amazon não conseguiu gerar o relatório de catálogo (${novoStatus}). Clique de novo pra tentar outra vez.` });
    }

    // DONE: baixa o documento e extrai os SKUs.
    const respDoc = await amazonFetch(userId, `/reports/2021-06-30/documents/${encodeURIComponent(dataStatus.reportDocumentId)}`);
    if (!respDoc.ok) return res.status(respDoc.status).json({ error: `Falha ao obter o link do relatório da Amazon: ${await respDoc.text()}` });
    const dataDoc = await respDoc.json();

    // `url` é um link pré-assinado do S3 — chamar com fetch puro, sem os
    // headers da SP-API (eles invalidariam a assinatura da URL).
    const respArquivo = await fetch(dataDoc.url);
    if (!respArquivo.ok) return res.status(502).json({ error: 'Falha ao baixar o relatório de catálogo gerado pela Amazon.' });
    let buffer = Buffer.from(await respArquivo.arrayBuffer());
    if (dataDoc.compressionAlgorithm === 'GZIP') buffer = zlib.gunzipSync(buffer);
    const itens = parseRelatorioCatalogoAmazon(buffer.toString('utf-8'));

    await supabaseAdmin.from('profiles').update({ amazon_catalog_report_status: 'DONE', amazon_catalog_items: itens }).eq('id', userId);
    res.json({ pronto: true, status: 'DONE', itens });
}

// Tiny é diferente dos outros três: não entra como mais uma "plataforma" de
// onde vêm SKU novo (a tela não deve ganhar linha nova por causa do Tiny) —
// serve só pra pré-preencher o custo de SKU que o usuário já tem na tabela,
// vindo de Amazon/Shopee/ML. Por isso são duas ações separadas: conectar (só
// salva o token) e custo (recebe uma lista de SKU e devolve o custo de quem
// o Tiny conhecer).
async function handleTinyStatus(req, res, userId) {
    const { data: perfil, error } = await supabaseAdmin.from('profiles').select('tiny_api_token').eq('id', userId).maybeSingle();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ conectado: !!(perfil && perfil.tiny_api_token) });
}

async function handleTinyConectar(req, res, userId) {
    let body = req.body;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch (e) { body = {}; }
    }
    const token = String((body && body.token) || '').trim();
    if (!token) return res.status(400).json({ error: 'Token vazio.' });
    const { error } = await supabaseAdmin.from('profiles').update({ tiny_api_token: token }).eq('id', userId);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true });
}

async function handleTinyDesconectar(req, res, userId) {
    const { error } = await supabaseAdmin.from('profiles').update({ tiny_api_token: null }).eq('id', userId);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ok: true });
}

// Teto baixo de propósito: o Tiny v2 não documenta com clareza o limite de
// chamada por minuto (e a própria página oficial mudou de lugar), então é
// mais seguro ir devagar e deixar o usuário clicar "buscar mais" do que
// arriscar a conta levar bloqueio temporário.
const TINY_CUSTO_LOTE = 5;
const TINY_CUSTO_PAUSA_MS = 400;

async function handleTinyCusto(req, res, userId) {
    const skusPedidos = String(req.query.skus || '').split(',').map((s) => s.trim()).filter(Boolean);
    const offset = Math.max(0, Number(req.query.offset) || 0);
    if (!skusPedidos.length) return res.json({ resultados: [], processados: 0, proximoOffset: null, conectado: true });

    const lote = skusPedidos.slice(offset, offset + TINY_CUSTO_LOTE);
    if (!lote.length) return res.json({ resultados: [], processados: offset, proximoOffset: null, conectado: true });

    const resultados = [];
    // O Tiny bloqueia temporariamente por excesso de acessos ("API Bloqueada
    // - Excedido o número de acessos à API") quando muitos SKUs são buscados
    // seguidos — não é erro definitivo. Em vez de derrubar a importação
    // inteira (e perder o que já tinha dado certo neste lote), para aqui e
    // devolve `limitado: true` com o MESMO ponto pra retomar; quem chama
    // decide esperar um pouco e pedir de novo.
    let limitado = false;
    let feitos = 0;
    for (const sku of lote) {
        try {
            // produtos.pesquisa.php filtra por texto (nome OU código) — por
            // isso conferimos o `codigo` de cada resultado em vez de confiar
            // que o primeiro já é o certo.
            const busca = await tinyFetch(userId, 'produtos.pesquisa.php', { pesquisa: sku });
            if (!busca.conectado) return res.json({ resultados, processados: offset + feitos, proximoOffset: offset + feitos, conectado: false });

            const lista = (busca.retorno.produtos || []).map((p) => normalizarProdutoTiny(p.produto));
            const encontrado = lista.find((p) => p.sku && p.sku.trim().toUpperCase() === sku.trim().toUpperCase());
            if (encontrado) {
                let custo = encontrado.custo;
                if (custo == null && encontrado.id) {
                    await esperar(TINY_CUSTO_PAUSA_MS);
                    const detalhe = await tinyFetch(userId, 'produto.obter.php', { id: encontrado.id });
                    if (detalhe.conectado && detalhe.retorno.produto) {
                        custo = normalizarProdutoTiny(detalhe.retorno.produto).custo;
                    }
                }
                if (custo != null) resultados.push({ sku, custo });
            }
        } catch (e) {
            if (/excedido|bloquead/i.test(e.message || '')) { limitado = true; break; }
            throw e;
        }
        feitos += 1;
        await esperar(TINY_CUSTO_PAUSA_MS);
    }

    const processados = offset + feitos;
    const proximoOffset = limitado ? processados : (processados < skusPedidos.length ? processados : null);
    res.json({ resultados, processados, proximoOffset, conectado: true, limitado });
}

async function tratarCustosSku(req, res) {
    const userId = await requireAccess(req, res);
    if (!userId) return;
    try {
        if (req.query.action === 'ml') return await handleCustosSkuMl(req, res, userId);
        if (req.query.action === 'shopee') return await handleCustosSkuShopee(req, res, userId);
        if (req.query.action === 'amazon') return await handleCustosSkuAmazon(req, res, userId);
        if (req.query.action === 'tiny-status') return await handleTinyStatus(req, res, userId);
        if (req.query.action === 'tiny-conectar' && req.method === 'POST') return await handleTinyConectar(req, res, userId);
        if (req.query.action === 'tiny-desconectar' && req.method === 'POST') return await handleTinyDesconectar(req, res, userId);
        if (req.query.action === 'tiny-custo') return await handleTinyCusto(req, res, userId);
        return res.status(400).json({ error: 'action inválida. Use ml, shopee, amazon ou tiny.' });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
}

// Chamado pelo GitHub Actions a cada 15 min (x-cron-secret) — pré-calcula a
// margem da Amazon e da Shopee em segundo plano (ver cicloMargemCronAmazon/
// cicloMargemCronShopee acima), uma de cada vez, dividindo o mesmo orçamento
// de 55s. Um usuário que não termine num tick continua no próximo, 15 min
// depois — exatamente como o resumo de 90 dias do Mercado Livre.
async function handleMargemCron(res) {
    const inicio = Date.now();
    const resultados = [];

    const { data: perfisAmazon, error: erroAmazon } = await supabaseAdmin
        .from('profiles').select('id').not('amazon_refresh_token', 'is', null);
    if (erroAmazon) return res.status(500).json({ error: erroAmazon.message });
    for (const perfil of perfisAmazon || []) {
        if (Date.now() - inicio > MARGEM_CRON_ORCAMENTO_GERAL_MS) {
            resultados.push({ usuario: perfil.id.slice(0, 8), plataforma: 'amazon', status: 'pulado (tempo da rodada esgotado)' });
            continue;
        }
        try {
            const status = await cicloMargemCronAmazon(perfil.id, MARGEM_CRON_ORCAMENTO_POR_USUARIO_MS);
            resultados.push({ usuario: perfil.id.slice(0, 8), plataforma: 'amazon', status });
        } catch (err) {
            await salvarMargemCache(perfil.id, 'amazon', { erro: err.message });
            resultados.push({ usuario: perfil.id.slice(0, 8), plataforma: 'amazon', status: `erro: ${err.message}` });
        }
    }

    const { data: perfisShopee, error: erroShopee } = await supabaseAdmin
        .from('profiles').select('id').not('shopee_access_token', 'is', null);
    if (erroShopee) return res.status(500).json({ error: erroShopee.message });
    for (const perfil of perfisShopee || []) {
        if (Date.now() - inicio > MARGEM_CRON_ORCAMENTO_GERAL_MS) {
            resultados.push({ usuario: perfil.id.slice(0, 8), plataforma: 'shopee', status: 'pulado (tempo da rodada esgotado)' });
            continue;
        }
        try {
            const status = await cicloMargemCronShopee(perfil.id, MARGEM_CRON_ORCAMENTO_POR_USUARIO_MS);
            resultados.push({ usuario: perfil.id.slice(0, 8), plataforma: 'shopee', status });
        } catch (err) {
            await salvarMargemCache(perfil.id, 'shopee', { erro: err.message });
            resultados.push({ usuario: perfil.id.slice(0, 8), plataforma: 'shopee', status: `erro: ${err.message}` });
        }
    }

    res.json({ ok: true, resultados });
}

// GET  -> status da conexao com o Mercado Livre
// POST -> desconecta (apaga os tokens salvos)
// Junto num arquivo so porque o plano Hobby da Vercel limita a 12 funcoes
// serverless por deploy, e sao dois endpoints pequenos e relacionados.
module.exports = async (req, res) => {
    // Sem isso, o navegador pode validar a requisição com o servidor e receber
    // um 304 (Not Modified) sem corpo — e `!resp.ok` no front trata 304 como
    // falha, fazendo a tela achar que não está conectado mesmo estando.
    res.setHeader('Cache-Control', 'no-store');

    if (req.query && req.query.provider === 'margem-cron') {
        const cronSecret = req.headers['x-cron-secret'];
        if (!process.env.CRON_SECRET || !safeEqualAds(cronSecret, process.env.CRON_SECRET)) {
            return res.status(403).json({ error: 'Invalid cron secret.' });
        }
        if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
        return await handleMargemCron(res);
    }

    if (req.query && req.query.provider === 'shopee') {
        return await tratarShopee(req, res);
    }

    if (req.query && req.query.provider === 'amazon-ads') {
        return await tratarAmazonAds(req, res);
    }

    if (req.query && req.query.provider === 'ml-afiliados') {
        return await tratarMlAfiliados(req, res);
    }

    if (req.query && req.query.provider === 'amazon') {
        return await tratarAmazon(req, res);
    }

    if (req.query && req.query.provider === 'ml-devolucoes') {
        return await tratarMlDevolucoes(req, res);
    }

    if (req.query && req.query.provider === 'custos-sku') {
        return await tratarCustosSku(req, res);
    }

    // O POST (desconectar a conta do ML) exige só login: quem está com o plano
    // vencido continua podendo desfazer a conexão — é controle dos próprios
    // dados, não recurso pago. Já o GET consulta a API do ML e passa pela trava
    // de plano logo abaixo.
    if (req.method === 'POST') {
        const userId = await getVerifiedUserId(req);
        if (!userId) return res.status(401).json({ connected: false, error: 'Sessão inválida ou expirada. Faça login novamente.' });

        if (!supabaseAdmin) {
            return res.status(500).json({ error: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY não configurados na Vercel.' });
        }
        try {
            const { error } = await supabaseAdmin
                .from('profiles')
                .update({
                    ml_access_token: null,
                    ml_refresh_token: null,
                    ml_token_expires_at: null,
                    ml_user_id: null,
                })
                .eq('id', userId);

            if (error) {
                console.error('Erro ao desconectar conta ML:', error);
                return res.status(500).json({ error: 'Erro ao desconectar a conta do Mercado Livre.' });
            }

            return res.json({ disconnected: true });
        } catch (err) {
            console.error('Erro no ml-disconnect:', err);
            return res.status(500).json({ error: err.message });
        }
    }

    const userId = await requireAccess(req, res, true);
    if (!userId) return;

    // "Não conectado" é uma resposta, não um erro: as abas do Mercado Livre só
    // mostram o aviso de conectar com esta certeza. Falha do ML ou da rede
    // continua erro, e aí a tela não afirma nada — um vendedor conectado não
    // pode ver "conecte sua conta" por causa de uma instabilidade.
    // `motivo`: nao_conectado (nunca conectou ou desconectou) · expirado (o ML
    // encerrou a autorização; só reconectando).
    if (!supabaseAdmin) {
        return res.status(500).json({ connected: false, error: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY não configurados na Vercel.' });
    }
    const { data: perfil, error: erroPerfil } = await supabaseAdmin
        .from('profiles')
        .select('ml_access_token')
        .eq('id', userId)
        .maybeSingle();
    if (erroPerfil) return res.status(500).json({ connected: false, error: erroPerfil.message });
    if (!perfil || !perfil.ml_access_token) return res.json({ connected: false, motivo: 'nao_conectado' });

    try {
        const resp = await mlFetch(userId, '/users/me');
        // 401 mesmo depois da tentativa de renovar o token no mlFetch.
        if (resp.status === 401) return res.json({ connected: false, motivo: 'expirado' });
        if (!resp.ok) return res.status(resp.status).json({ connected: false });

        const data = await resp.json();
        res.json({
            connected: true,
            nickname: data.nickname,
            sellerLevel: data.seller_reputation ? data.seller_reputation.level_id : null,
            powerSellerStatus: data.seller_reputation ? data.seller_reputation.power_seller_status : null,
        });
    } catch (err) {
        // Renovação recusada pelo ML (400/401 no /oauth/token) ou sem refresh
        // token: o vendedor revogou o acesso ou a autorização venceu.
        const msg = (err && err.message) || '';
        if (/renovar token do Mercado Livre \((400|401)\)|Refresh token não encontrado/.test(msg)) {
            return res.json({ connected: false, motivo: 'expirado' });
        }
        res.status(500).json({ connected: false, error: msg });
    }
};

// O cron de anúncios da Amazon (?provider=amazon-ads com x-cron-secret) varre
// todos os usuários conectados em série — 60s (o padrão) é curto demais se
// a lista crescer.
module.exports.config = { maxDuration: 60 };
