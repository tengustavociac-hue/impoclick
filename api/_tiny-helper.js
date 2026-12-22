const { supabaseAdmin } = require('./_ml-helper');

// Tiny ERP (v2, legado) — bem mais simples que Shopee/Amazon/ML: um token
// fixo por conta, colado pelo usuário na tela, sem OAuth nenhum. Usado só
// pra pré-preencher o custo de produto que já apareceu em algum marketplace
// (não é fonte de SKU — ver custos-produto.js).
//
// PENDENTE DE VERIFICAÇÃO: a documentação oficial do Tiny v2 mudou de lugar
// (ajuda.olist.com/kb/api e tiny.com.br/ajuda/api redirecionam pra páginas
// que não existem mais) e não achei uma página confiável pra confirmar ao
// certo os nomes de campo da resposta. O que está aqui é o formato mais
// comum desse endpoint, bem antigo e usado há anos — mas só fica 100%
// confirmado no primeiro teste real com o token do usuário. Por isso
// `extrairProdutosDaResposta` e `extrairCustoDaResposta` guardam o JSON cru
// em `bruto` quando não acham o campo esperado, em vez de só falhar calado.
const TINY_BASE = 'https://api.tiny.com.br/api2';

async function obterToken(userId) {
    const { data: perfil, error } = await supabaseAdmin
        .from('profiles')
        .select('tiny_api_token')
        .eq('id', userId)
        .maybeSingle();
    if (error) throw new Error('Erro ao ler o token do Tiny: ' + error.message);
    const token = perfil && (perfil.tiny_api_token || '').trim();
    if (!token) return null;
    return token;
}

async function tinyFetch(userId, endpoint, params) {
    const token = await obterToken(userId);
    if (!token) return { conectado: false };

    const qs = new URLSearchParams({ token, formato: 'json', ...params });
    const resp = await fetch(`${TINY_BASE}/${endpoint}?${qs.toString()}`);
    if (!resp.ok) throw new Error(`Tiny respondeu ${resp.status} em ${endpoint}.`);
    const data = await resp.json();

    const retorno = data && data.retorno;
    if (!retorno) throw new Error(`Resposta do Tiny em ${endpoint} veio num formato inesperado: ${JSON.stringify(data).slice(0, 300)}`);
    // status_processamento: "1" erro de processamento, "2" nenhum registro
    // encontrado (não é erro de verdade), "3" ok.
    if (retorno.status === 'Erro' && retorno.status_processamento !== '2') {
        const motivo = Array.isArray(retorno.erros) ? retorno.erros.map((e) => e.erro).join('; ') : 'erro desconhecido';
        throw new Error(`Tiny recusou a chamada em ${endpoint}: ${motivo}`);
    }
    return { conectado: true, retorno };
}

// Normaliza um produto do Tiny (list ou detail) pros campos que a gente usa.
// Tenta mais de um nome de campo porque não deu pra confirmar com certeza
// qual a resposta real do v2 vai usar (ver nota no topo do arquivo).
function normalizarProdutoTiny(p) {
    if (!p) return null;
    const sku = p.codigo || p.sku || null;
    const custoBruto = p.preco_custo ?? p.precoCusto ?? p.preco_de_custo ?? null;
    const custo = custoBruto != null && custoBruto !== '' ? Number(String(custoBruto).replace(',', '.')) : null;
    return {
        id: p.id || null,
        sku,
        nome: p.nome || p.descricao || null,
        situacao: p.situacao || null,
        custo: Number.isFinite(custo) ? custo : null,
    };
}

module.exports = { tinyFetch, obterToken, normalizarProdutoTiny, TINY_BASE };
