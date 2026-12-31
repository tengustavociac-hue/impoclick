const zlib = require('zlib');

// Leitor mínimo de .xlsx, só o suficiente pra ler o relatório de campanhas de
// afiliados do Mercado Livre (ver ml-painel.js). Não existe endpoint de API
// pra esse relatório — só dá pra baixar pelo painel do vendedor — por isso
// precisa ler o arquivo que o usuário importa. Em vez de puxar uma lib de
// terceiros (xlsx/exceljs são pesadas e o projeto evita dependências pra
// manter o limite de funções da Vercel), um .xlsx é só um .zip com XML dentro
// — dá pra ler com zlib (já embutido no Node) e um pouco de regex, sem
// dependência nova.

/** @param {Buffer} buf @returns {Map<string, Buffer>} nome do arquivo -> conteúdo já descomprimido */
function lerEntradasZip(buf) {
    // Fim do Central Directory (EOCD): assinatura PK\x05\x06, procurada de trás
    // pra frente porque pode ter um comentário de tamanho variável depois dela.
    const ASSINATURA_EOCD = 0x06054b50;
    let fimOffset = -1;
    for (let i = buf.length - 22; i >= 0; i--) {
        if (buf.readUInt32LE(i) === ASSINATURA_EOCD) { fimOffset = i; break; }
    }
    if (fimOffset === -1) throw new Error('arquivo não parece ser um .xlsx válido (zip sem EOCD)');

    const totalEntradas = buf.readUInt16LE(fimOffset + 10);
    const offsetCentral = buf.readUInt32LE(fimOffset + 16);

    const entradas = new Map();
    let ponteiro = offsetCentral;
    for (let i = 0; i < totalEntradas; i++) {
        const assinatura = buf.readUInt32LE(ponteiro);
        if (assinatura !== 0x02014b50) throw new Error('entrada central do zip corrompida');
        const metodoCompressao = buf.readUInt16LE(ponteiro + 10);
        const tamanhoComprimido = buf.readUInt32LE(ponteiro + 20);
        const tamanhoNome = buf.readUInt16LE(ponteiro + 28);
        const tamanhoExtra = buf.readUInt16LE(ponteiro + 30);
        const tamanhoComentario = buf.readUInt16LE(ponteiro + 32);
        const offsetLocal = buf.readUInt32LE(ponteiro + 42);
        const nome = buf.toString('utf8', ponteiro + 46, ponteiro + 46 + tamanhoNome);

        // O cabeçalho local repete (e às vezes diverge em tamanho) o campo
        // "extra" do central — por isso o início real dos dados só se sabe
        // lendo o cabeçalho local, não calculando a partir do central.
        const tamanhoNomeLocal = buf.readUInt16LE(offsetLocal + 26);
        const tamanhoExtraLocal = buf.readUInt16LE(offsetLocal + 28);
        const inicioDados = offsetLocal + 30 + tamanhoNomeLocal + tamanhoExtraLocal;
        const dadosComprimidos = buf.subarray(inicioDados, inicioDados + tamanhoComprimido);

        const conteudo = metodoCompressao === 0 ? Buffer.from(dadosComprimidos) : zlib.inflateRawSync(dadosComprimidos);
        entradas.set(nome, conteudo);

        ponteiro += 46 + tamanhoNome + tamanhoExtra + tamanhoComentario;
    }
    return entradas;
}

// Entidades XML que aparecem em texto de célula — set pequeno de propósito,
// é só o que o Excel/relatório do ML gera, não um parser de XML genérico.
function decodificarEntidadesXml(texto) {
    return texto
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, cod) => String.fromCodePoint(Number(cod)))
        .replace(/&amp;/g, '&');
}

/** @param {Buffer} xml @returns {string[]} string compartilhada, por índice */
function lerSharedStrings(xml) {
    const texto = xml.toString('utf8');
    const strings = [];
    // Cada <si> é uma string; sem runs de rich text no relatório do ML (só
    // <t>texto</t> simples, às vezes com xml:space="preserve" ou vazio <t/>).
    const regexSi = /<si>(.*?)<\/si>/gs;
    let m;
    while ((m = regexSi.exec(texto))) {
        const matchT = /<t[^>]*>(.*?)<\/t>|<t[^>]*\/>/s.exec(m[1]);
        strings.push(matchT && matchT[1] ? decodificarEntidadesXml(matchT[1]) : '');
    }
    return strings;
}

/** @param {string} ref ex: "C5" @returns {number} índice da coluna, 0-based */
function colunaDaRef(ref) {
    const letras = /^[A-Z]+/.exec(ref)[0];
    let col = 0;
    for (let i = 0; i < letras.length; i++) col = col * 26 + (letras.charCodeAt(i) - 64);
    return col - 1;
}

/** @param {Buffer} xml @param {string[]} sharedStrings @returns {Array<Array<string|number>>} */
function lerLinhasPlanilha(xml, sharedStrings) {
    const texto = xml.toString('utf8');
    const linhas = [];
    const regexRow = /<row[^>]*>(.*?)<\/row>/gs;
    let mRow;
    while ((mRow = regexRow.exec(texto))) {
        const linha = [];
        // O atributo "t" (tipo da célula) pode vir antes OU depois de outros
        // atributos (ex.: s="0") dentro de <c ...> — por isso o resto dos
        // atributos é capturado inteiro e o "t=" é procurado dentro dele
        // separadamente, em vez de tentar casar a ordem exata com uma regex só.
        const regexCell = /<c r="([A-Z]+\d+)"([^>]*)>(?:<v>(.*?)<\/v>)?<\/c>/gs;
        let mCell;
        while ((mCell = regexCell.exec(mRow[1]))) {
            const [, ref, atributos, valorBruto] = mCell;
            const mTipo = / t="(\w+)"/.exec(atributos);
            const tipo = mTipo ? mTipo[1] : null;
            const idx = colunaDaRef(ref);
            if (valorBruto == null || valorBruto === '') { linha[idx] = ''; continue; }
            linha[idx] = tipo === 's' ? (sharedStrings[Number(valorBruto)] || '') : Number(valorBruto);
        }
        linhas.push(linha);
    }
    return linhas;
}

/** @param {Map<string,Buffer>} entradas @param {string} nomeAba @returns {Buffer|null} */
function acharFolhaPorNome(entradas, nomeAba) {
    const workbook = (entradas.get('xl/workbook.xml') || Buffer.alloc(0)).toString('utf8');
    const regexSheet = /<sheet[^>]*name="([^"]*)"[^>]*r:id="(rId\d+)"/g;
    let m;
    let rId = null;
    while ((m = regexSheet.exec(workbook))) {
        if (decodificarEntidadesXml(m[1]) === nomeAba) { rId = m[2]; break; }
    }
    if (!rId) return null;

    const rels = (entradas.get('xl/_rels/workbook.xml.rels') || Buffer.alloc(0)).toString('utf8');
    const mRel = new RegExp(`<Relationship Id="${rId}"[^>]*Target="([^"]*)"`).exec(rels);
    if (!mRel) return null;

    return entradas.get('xl/' + mRel[1]) || null;
}

/**
 * Lê o relatório de campanhas de afiliados do Mercado Livre (aba "Relatório
 * de campanhas" + "Informação" pro período), exportado em
 * vendedores.mercadolivre.com.br/seller-affiliates/orders.
 * @param {string} base64 @returns {{ periodoInicio: string, periodoFim: string,
 *   linhas: Array<{ venda: string, data: string, idProduto: string, produto: string,
 *     categoria: string, unidades: number, afiliado: string, tipoCampanha: string,
 *     valorVenda: number, parceriaPct: number, tarifaPorUnidade: number }> }}
 */
function lerRelatorioAfiliadosMl(base64) {
    const buf = Buffer.from(base64, 'base64');
    const entradas = lerEntradasZip(buf);
    const sharedStrings = lerSharedStrings(entradas.get('xl/sharedStrings.xml') || Buffer.alloc(0));

    const folhaInfo = acharFolhaPorNome(entradas, 'Informação');
    const linhasInfo = folhaInfo ? lerLinhasPlanilha(folhaInfo, sharedStrings) : [];
    const campoInfo = (rotulo) => {
        const linha = linhasInfo.find((l) => l[0] === rotulo);
        return linha ? String(linha[1] || '') : null;
    };
    const periodoInicio = campoInfo('Início do período');
    const periodoFim = campoInfo('Fim do período');
    if (!periodoInicio || !periodoFim) throw new Error('não achei o período do relatório (aba "Informação")');

    const folhaCampanhas = acharFolhaPorNome(entradas, 'Relatório de campanhas');
    if (!folhaCampanhas) throw new Error('não achei a aba "Relatório de campanhas" no arquivo');
    const linhasBrutas = lerLinhasPlanilha(folhaCampanhas, sharedStrings);

    // Colunas fixas do relatório do ML, nessa ordem (ver _xlsx-helper.js no
    // histórico pra conferir contra o arquivo real se o ML mudar o layout):
    // Venda, Data, ID do produto, Produto, Categoria, Unidades, Afiliado,
    // Tipo de campanha, Valor da venda, Parceria (%), Tarifa por unidade.
    const linhas = linhasBrutas.slice(1).filter((l) => l[0]).map((l) => ({
        venda: String(l[0] || ''),
        data: String(l[1] || ''),
        idProduto: String(l[2] || ''),
        produto: String(l[3] || ''),
        categoria: String(l[4] || ''),
        unidades: Number(l[5]) || 0,
        afiliado: String(l[6] || ''),
        tipoCampanha: String(l[7] || ''),
        valorVenda: Number(l[8]) || 0,
        parceriaPct: Number(l[9]) || 0,
        tarifaPorUnidade: Number(l[10]) || 0,
    }));

    return { periodoInicio, periodoFim, linhas };
}

module.exports = { lerRelatorioAfiliadosMl };
