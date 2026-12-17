const crypto = require('crypto');
const { mlFetch, supabaseAdmin, getVerifiedUserId, requireAccess } = require('./_ml-helper');
const { amazonFetch, AMAZON_MARKETPLACE_ID } = require('./_amazon-helper');
const { conferirRelatorioGasto } = require('./_amazon-ads-helper');
const { shopeeFetch } = require('./_shopee-helper');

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

// Limites pra caber nos 60s da function (maxDuration no fim do arquivo) e não
// estourar o rate limit da Finances API: cada pedido custa uma chamada a
// financialEvents, igual ao "Ver taxas" — só que repetida pra todos os
// pedidos recentes de uma vez, em vez de um por clique.
//
// getFinancialEventsForOrder aceita rajada de ~30 e depois libera só 0,5
// req/s — rodar em paralelo (testado com 4 workers) só faz a rajada acabar
// mais rápido e o resto virar 429 (30% dos pedidos falhando, visto em
// produção). Sequencial, com pausa entre chamadas e um orçamento de TEMPO em
// vez de contagem fixa, aproveita melhor os 60s disponíveis.
const AMAZON_MARGEM_PEDIDOS_LIMITE = 300;
const AMAZON_MARGEM_ORCAMENTO_MS = 35000; // sobra ~25s de folga para o resto da function
const AMAZON_MARGEM_PAUSA_MS = 1100; // ~0,9 req/s de regime, abaixo do 1 req/s de rajada mas sem desperdiçar tempo

// Lista os pedidos elegíveis (enviados) dos últimos N dias, seguindo o
// NextToken internamente até o limite — diferente de handleAmazonPedidos, que
// devolve uma página por vez pra tela de pedidos paginar.
async function listarPedidosEnviados(userId, createdAfter, limite) {
    const pedidos = [];
    let nextToken = null;
    do {
        const params = new URLSearchParams({ MarketplaceIds: AMAZON_MARKETPLACE_ID });
        if (nextToken) params.set('NextToken', nextToken);
        else params.set('CreatedAfter', createdAfter);
        const resp = await amazonFetch(userId, `/orders/v0/orders?${params.toString()}`);
        if (!resp.ok) break;
        const data = await resp.json();
        const payload = data.payload || {};
        pedidos.push(...(payload.Orders || []));
        nextToken = payload.NextToken || null;
    } while (nextToken && pedidos.length < limite);
    // Só pedido que já foi de fato despachado tem ItemFeeList fechado na
    // Finances API — "Pending"/"Unshipped" ainda não geraram o evento de
    // embarque, e contar venda sem taxa puxaria a margem pra cima à toa.
    return pedidos
        .filter((o) => o.OrderStatus === 'Shipped' || o.OrderStatus === 'PartiallyShipped')
        .slice(0, limite);
}

// Margem por SKU dos últimos 30 dias: agrega preço e taxas REAIS de cada
// pedido (mesma Finances API do "Ver taxas", por item em vez de por pedido).
// Não existe um jeito de estimar a taxa de um anúncio sem venda — a API que
// faria isso (Product Fees API, getMyFeesEstimateForSKU) exige o escopo
// "Precificação", que não foi pedido no registro do app (ver
// api/_amazon-helper.js e a memória do projeto) — por isso só cobre quem já
// vendeu no período.
const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function handleAmazonMargem(req, res, userId) {
    const createdAfter = req.query.createdAfter || new Date(Date.now() - 30 * 86400000).toISOString();
    const pedidos = await listarPedidosEnviados(userId, createdAfter, AMAZON_MARGEM_PEDIDOS_LIMITE);

    const porSku = {};
    let pedidosComErro = 0;
    let pedidosProcessados = 0;
    let cortadoPorTempo = false;
    const inicio = Date.now();

    for (const pedido of pedidos) {
        if (Date.now() - inicio > AMAZON_MARGEM_ORCAMENTO_MS) { cortadoPorTempo = true; break; }
        try {
            let resp = await amazonFetch(userId, `/finances/v0/orders/${encodeURIComponent(pedido.AmazonOrderId)}/financialEvents`);
            // Rajada (~30 chamadas) esgotada: espera e tenta mais uma vez em vez
            // de descartar o pedido de cara — 429 aqui é esperado em contas com
            // muito volume, não um erro de verdade.
            if (resp.status === 429) {
                await esperar(AMAZON_MARGEM_PAUSA_MS);
                resp = await amazonFetch(userId, `/finances/v0/orders/${encodeURIComponent(pedido.AmazonOrderId)}/financialEvents`);
            }
            if (!resp.ok) { pedidosComErro++; continue; }
            pedidosProcessados++;
            const data = await resp.json();
            const shipments = (data.payload && data.payload.FinancialEvents && data.payload.FinancialEvents.ShipmentEventList) || [];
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
        } catch (e) {
            pedidosComErro++;
        }
    }

    const itens = Object.values(porSku)
        .map((it) => ({
            sku: it.sku,
            unidades: it.unidades,
            precoMedioUn: it.unidades > 0 ? it.receita / it.unidades : null,
            taxaMediaUn: it.unidades > 0 ? it.taxas / it.unidades : null,
            taxasPorTipo: Object.entries(it.porTipo)
                .map(([tipo, valor]) => ({ tipo, valorUn: it.unidades > 0 ? valor / it.unidades : null }))
                .sort((a, b) => b.valorUn - a.valorUn),
            moeda: it.moeda,
            pedidos: it.pedidos,
        }))
        .sort((a, b) => b.unidades - a.unidades);

    res.json({
        itens, pedidosAnalisados: pedidosProcessados, pedidosComErro,
        cortado: cortadoPorTempo || pedidos.length >= AMAZON_MARGEM_PEDIDOS_LIMITE,
    });
}

async function tratarAmazon(req, res) {
    if (req.method === 'POST') return await disconnectAmazon(req, res);

    if (req.query.action === 'pedidos' || req.query.action === 'pedidos-recentes' || req.query.action === 'financas' || req.query.action === 'margem') {
        const userId = await requireAccess(req, res);
        if (!userId) return;
        try {
            if (req.query.action === 'pedidos') return await handleAmazonPedidos(req, res, userId);
            if (req.query.action === 'pedidos-recentes') return await handleAmazonPedidosRecentes(req, res, userId);
            if (req.query.action === 'margem') return await handleAmazonMargem(req, res, userId);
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

        const resp = await shopeeFetch(userId, `/api/v2/order/get_order_list?${qs.toString()}`);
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
        const resp = await shopeeFetch(userId, `/api/v2/order/get_order_detail?${qs.toString()}`);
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

function somarTaxasShopee(renda) {
    if (!renda) return 0;
    let total = 0;
    for (const campo of SHOPEE_TAXAS_CAMPOS) total += Math.abs(numShopee(renda[campo]) || 0);

    // Comissão e serviço: o líquido do rebate quando a Shopee informa (BR),
    // senão o bruto.
    const comissaoLiquida = numShopee(renda.net_commission_fee);
    total += Math.abs(comissaoLiquida != null ? comissaoLiquida : (numShopee(renda.commission_fee) || 0));
    const servicoLiquido = numShopee(renda.net_service_fee);
    total += Math.abs(servicoLiquido != null ? servicoLiquido : (numShopee(renda.service_fee) || 0));

    return total;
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

// A Ads API da Shopee usa DD-MM-YYYY, e não epoch como o resto da API v2.
function dataAdsShopee(epochSeg) {
    const d = new Date(epochSeg * 1000);
    const dd = String(d.getUTCDate()).padStart(2, '0');
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    return `${dd}-${mm}-${d.getUTCFullYear()}`;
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
    if (campanhas.length === 0) return { disponivel: true, porItem: {}, campanhas: 0 };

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

    // Desempenho diário por campanha, somado no período.
    const start = dataAdsShopee(deSeg);
    const fim = dataAdsShopee(ateSeg);
    const porItem = {};
    let campanhasComGasto = 0;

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
                const itens = itensPorCampanha.get(String(c.campaign_id));
                if (!itens || itens.length === 0) continue;

                let gasto = 0;
                let cliques = 0;
                let impressoes = 0;
                let pedidosAds = 0;
                let gmv = 0;
                for (const m of c.metrics_list || []) {
                    gasto += Math.abs(numShopee(m.expense) || 0);
                    cliques += numShopee(m.clicks) || 0;
                    impressoes += numShopee(m.impression) || 0;
                    // broad_* inclui a venda indireta (comprou outro produto da
                    // loja depois do clique); é o número que a própria Shopee
                    // mostra como resultado da campanha.
                    pedidosAds += numShopee(m.broad_order) || 0;
                    gmv += numShopee(m.broad_gmv) || 0;
                }
                if (gasto === 0 && cliques === 0 && impressoes === 0) continue;
                campanhasComGasto += 1;

                const fatia = 1 / itens.length;
                for (const itemId of itens) {
                    if (!porItem[itemId]) {
                        porItem[itemId] = { gasto: 0, cliques: 0, impressoes: 0, pedidosAds: 0, gmv: 0, rateado: false, campanhas: 0 };
                    }
                    porItem[itemId].gasto += gasto * fatia;
                    porItem[itemId].cliques += cliques * fatia;
                    porItem[itemId].impressoes += impressoes * fatia;
                    porItem[itemId].pedidosAds += pedidosAds * fatia;
                    porItem[itemId].gmv += gmv * fatia;
                    porItem[itemId].campanhas += 1;
                    if (itens.length > 1) porItem[itemId].rateado = true;
                }
            }
        }
    }

    return { disponivel: true, porItem, nomePorItem, campanhas: campanhas.length, campanhasComGasto };
}

// ── Margem por produto ───────────────────────────────────────────────
// Mesma pergunta que handleAmazonMargem responde, com duas diferenças: a
// Shopee cobra as tarifas por PEDIDO (só ams_commission_fee é por item — ver
// somarTaxasShopee), então a taxa de cada produto sai rateada pela parte dele
// na receita do pedido; e aqui entra também o gasto com anúncios, que na aba
// da Amazon fica numa tabela à parte.
const SHOPEE_MARGEM_PEDIDOS_LIMITE = 300;
const SHOPEE_MARGEM_ORCAMENTO_MS = 38000; // sobra folga dentro dos 60s da function

async function handleShopeeMargem(req, res, userId) {
    const dias = Math.min(90, Math.max(7, numShopee(req.query.dias) || 30));
    const agora = Math.floor(Date.now() / 1000);
    const de = agora - dias * 86400;
    const inicio = Date.now();

    // Anúncios primeiro: são poucas chamadas e baratas, e se a loja não tiver
    // o módulo liberado a tela precisa saber disso pra avisar.
    const ads = await gastoAdsPorItemShopee(userId, de, agora);

    const orderSns = [];
    for (let fim = agora; fim > de; fim -= SHOPEE_JANELA_PEDIDOS_DIAS * 86400) {
        const inicioJanela = Math.max(de, fim - SHOPEE_JANELA_PEDIDOS_DIAS * 86400);
        orderSns.push(...(await listarPedidosShopee(userId, inicioJanela, fim)));
    }
    const unicos = [...new Set(orderSns)].slice(0, SHOPEE_MARGEM_PEDIDOS_LIMITE);
    const detalhes = await detalharPedidosShopee(userId, unicos);

    const CONTAM_COMO_VENDA = new Set(['READY_TO_SHIP', 'PROCESSED', 'SHIPPED', 'COMPLETED']);
    const vendas = detalhes.filter((o) => CONTAM_COMO_VENDA.has(o.order_status));

    const porItem = {};
    let pedidosProcessados = 0;
    let pedidosComErro = 0;
    let pedidosSemTaxa = 0;
    let cortadoPorTempo = false;

    const registrar = (itemId, nome) => {
        if (!porItem[itemId]) {
            // unidadesComTaxa é separado de unidades de propósito: quando o
            // orçamento de tempo corta a leitura de tarifas no meio, dividir a
            // tarifa parcial por TODAS as unidades daria uma taxa média baixa
            // demais — ou seja, uma margem boa demais pra ser verdade. A média
            // sai só sobre as unidades cuja tarifa foi realmente lida.
            porItem[itemId] = { id: itemId, nome: nome || null, unidades: 0, unidadesComTaxa: 0, receita: 0, taxas: 0, pedidos: 0, moeda: null, comTaxa: false };
        }
        if (nome && !porItem[itemId].nome) porItem[itemId].nome = nome;
        return porItem[itemId];
    };

    for (const o of vendas) {
        // Receita por item sai do próprio pedido (model_discounted_price é por
        // unidade, mesmo campo do resumo). O escrow serve só pro total de
        // tarifas do pedido: o discounted_price de lá é ora unitário, ora
        // subtotal, dependendo da quantidade — não dá pra confiar nele.
        const linhas = [];
        for (const it of o.item_list || []) {
            if (!it.item_id) continue;
            const qtd = numShopee(it.model_quantity_purchased) || 0;
            const precoUn = numShopee(it.model_discounted_price) ?? numShopee(it.model_original_price) ?? 0;
            linhas.push({ itemId: String(it.item_id), nome: it.item_name || null, qtd, receita: precoUn * qtd });
        }
        if (linhas.length === 0) continue;

        const receitaPedido = linhas.reduce((soma, l) => soma + l.receita, 0);

        let taxasPedido = null;
        let moedaPedido = o.currency || null;
        if (Date.now() - inicio > SHOPEE_MARGEM_ORCAMENTO_MS) {
            cortadoPorTempo = true;
        } else {
            try {
                const resp = await shopeeFetch(userId, `/api/v2/payment/get_escrow_detail?order_sn=${encodeURIComponent(o.order_sn)}`);
                if (resp.ok) {
                    const data = await resp.json();
                    if (!data.error) {
                        const renda = (data.response && data.response.order_income) || {};
                        taxasPedido = somarTaxasShopee(renda);
                        moedaPedido = renda.currency || moedaPedido;
                        // ams_commission_fee é a única tarifa por item: some
                        // direto no item certo em vez de ratear.
                        for (const it of renda.items || []) {
                            if (!it || !it.item_id) continue;
                            const extra = Math.abs(numShopee(it.ams_commission_fee) || 0);
                            if (extra > 0) registrar(String(it.item_id), it.item_name).taxas += extra;
                        }
                        pedidosProcessados += 1;
                    } else { pedidosComErro += 1; }
                } else { pedidosComErro += 1; }
            } catch (e) {
                pedidosComErro += 1;
            }
        }
        if (taxasPedido == null) pedidosSemTaxa += 1;

        for (const l of linhas) {
            const linha = registrar(l.itemId, l.nome);
            linha.unidades += l.qtd;
            linha.receita += l.receita;
            linha.pedidos += 1;
            linha.moeda = linha.moeda || moedaPedido;
            if (taxasPedido != null && receitaPedido > 0) {
                linha.taxas += taxasPedido * (l.receita / receitaPedido);
                linha.unidadesComTaxa += l.qtd;
                linha.comTaxa = true;
            }
        }
    }

    // Produto que só gastou com anúncio e não vendeu nada no período também
    // precisa aparecer: é prejuízo puro, e some se a lista sair só das vendas.
    for (const [itemId, dados] of Object.entries(ads.porItem || {})) {
        if (dados.gasto > 0 && !porItem[itemId]) {
            registrar(itemId, (ads.nomePorItem && ads.nomePorItem[itemId]) || null);
        }
    }

    // Nome de quem não veio nem da venda nem do anúncio automático.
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

    const itens = Object.values(porItem).map((it) => {
        const a = (ads.porItem && ads.porItem[it.id]) || null;
        const gastoAds = a ? Math.round(a.gasto * 100) / 100 : (ads.disponivel ? 0 : null);
        return {
            id: it.id,
            nome: it.nome,
            sku: it.sku || null,
            unidades: it.unidades,
            pedidos: it.pedidos,
            receita: Math.round(it.receita * 100) / 100,
            precoMedioUn: it.unidades > 0 ? it.receita / it.unidades : null,
            // Só afirma taxa quando veio de escrow de verdade; sem isso a tela
            // mostraria R$ 0 de tarifa e uma margem boa demais pra ser real.
            taxaMediaUn: it.comTaxa && it.unidadesComTaxa > 0 ? it.taxas / it.unidadesComTaxa : null,
            taxasTotal: it.comTaxa ? Math.round(it.taxas * 100) / 100 : null,
            // Avisa a tela quando a tarifa cobre só parte das vendas do produto.
            taxaParcial: it.comTaxa && it.unidadesComTaxa < it.unidades,
            adsGasto: gastoAds,
            adsGastoUn: a && it.unidades > 0 ? a.gasto / it.unidades : null,
            adsRateado: a ? !!a.rateado : false,
            adsCliques: a ? Math.round(a.cliques) : null,
            adsImpressoes: a ? Math.round(a.impressoes) : null,
            adsGmv: a ? Math.round(a.gmv * 100) / 100 : null,
            moeda: it.moeda,
        };
    }).sort((a, b) => b.receita - a.receita || (b.adsGasto || 0) - (a.adsGasto || 0));

    res.json({
        periodo: { dias },
        itens,
        pedidosAnalisados: pedidosProcessados,
        pedidosComErro,
        pedidosSemTaxa,
        cortado: cortadoPorTempo || unicos.length >= SHOPEE_MARGEM_PEDIDOS_LIMITE,
        ads: {
            disponivel: !!ads.disponivel,
            motivo: ads.motivo || null,
            campanhas: ads.campanhas || 0,
            campanhasComGasto: ads.campanhasComGasto || 0,
        },
    });
}

async function tratarShopee(req, res) {
    if (req.method === 'POST') {
        const userId = await getVerifiedUserId(req);
        if (!userId) return res.status(401).json({ connected: false, error: 'Sessão inválida ou expirada. Faça login novamente.' });
        return await disconnectShopee(req, res, userId);
    }

    if (['pedidos', 'produtos', 'financas', 'resumo', 'margem'].includes(req.query.action)) {
        const userId = await requireAccess(req, res);
        if (!userId) return;
        try {
            if (req.query.action === 'pedidos') return await handleShopeePedidos(req, res, userId);
            if (req.query.action === 'produtos') return await handleShopeeProdutos(req, res, userId);
            if (req.query.action === 'financas') return await handleShopeeFinancas(req, res, userId);
            if (req.query.action === 'margem') return await handleShopeeMargem(req, res, userId);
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

async function statusAmazonAds(req, res, userId) {
    const { data: perfil, error } = await supabaseAdmin
        .from('profiles')
        .select('amazon_ads_refresh_token, amazon_ads_relatorio_atualizado_em')
        .eq('id', userId)
        .maybeSingle();
    if (error) return res.status(500).json({ connected: false, error: error.message });
    if (!perfil || !perfil.amazon_ads_refresh_token) return res.json({ connected: false, motivo: 'nao_conectado' });
    res.json({ connected: true, relatorioAtualizadoEm: perfil.amazon_ads_relatorio_atualizado_em || null });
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

// GET  -> status da conexao com o Mercado Livre
// POST -> desconecta (apaga os tokens salvos)
// Junto num arquivo so porque o plano Hobby da Vercel limita a 12 funcoes
// serverless por deploy, e sao dois endpoints pequenos e relacionados.
module.exports = async (req, res) => {
    // Sem isso, o navegador pode validar a requisição com o servidor e receber
    // um 304 (Not Modified) sem corpo — e `!resp.ok` no front trata 304 como
    // falha, fazendo a tela achar que não está conectado mesmo estando.
    res.setHeader('Cache-Control', 'no-store');

    if (req.query && req.query.provider === 'shopee') {
        return await tratarShopee(req, res);
    }

    if (req.query && req.query.provider === 'amazon-ads') {
        return await tratarAmazonAds(req, res);
    }

    if (req.query && req.query.provider === 'amazon') {
        return await tratarAmazon(req, res);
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
