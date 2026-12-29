// Etiqueta de transporte (PDF 100x150 mm para a impressora termica), gerada a partir dos pedidos selecionados no
// Relatorio de Separacao - PDF. Shopee (API da Shopee, ZPL -> PDF), Mercado Livre (/shipment_labels, PDF do proprio ML)
// e pedido manual ou da Nuvemshop (etiqueta nossa de postagem + DANFE simplificada). Mercado Livre com frete por nossa conta segue o caminho do manual.
import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { listarEtiquetaTransporteLog, lerEtiquetaTransporteLog } from '../lib/etiqueta-transporte-log';
import { magaluReqBruto } from '../lib/magalu-api';
import { diagnosticoEtiquetaShopee, etiquetaMagalu, etiquetaMercadoLivre, etiquetaShopee } from '../lib/etiqueta-transporte';
import { etiquetaPedidoManual, etiquetaSoMelhorEnvio } from '../lib/etiqueta-manual';
import { dadosPostagemDoPedido, danfeSimplificadaPdf } from '../lib/etiqueta-manual';
import { calcularFreteME } from '../lib/melhorenvio';
import { etiquetaCorreios100x150 } from '../lib/correios-pdf';
import { avisoToken, cancelarPrePostagem, cancelarPrePostagemPorId, consultarStatusPrePostagem, listarPrePostagens, cotarCorreios, criarPrePostagemComEtiqueta, prePostagemAtiva, salvarPrePostagem, baixarRotuloPrePostagem, guardarPdfPrePostagem, cancelarPorCodigo, rastrearObjeto, etiquetaDeIda, prazoMaximoEntrega } from '../lib/correios-api';
import { getConfiguracaoGeral } from '../lib/configuracoes-gerais';

export const etiquetasTransporteRouter = Router();

// "Numero loja virtual" do pedido no Bling = order_sn da Shopee. Se a base local nao tem, le o detalhe do pedido (local, depois Bling).
async function numeroLojaDoPedido(id: string, gravado: string | null): Promise<string> {
  const direto = String(gravado || '').trim();
  if (direto) return direto;
  try {
    const lib: any = await import('../lib/bling-pedidos');
    const d = await lib.lerDetalheLocal(id);
    const v = String(d?.numeroLoja || d?.numeroPedidoLoja || '').trim();
    if (v) return v;
  } catch { /* segue para o Bling */ }
  try {
    const bling: any = await import('./bling');
    const r = await bling.blingReq(`/pedidos/vendas/${id}`);
    return String(r?.data?.numeroLoja || r?.data?.numeroPedidoLoja || '').trim();
  } catch { return ''; }
}

const ehShopee = (canal: any) => /shopee|shoppe/i.test(String(canal || ''));
const ehML = (canal: any) => /mercado\s*livre|mercadolivre|meli/i.test(String(canal || ''));
const ehMagalu = (canal: any) => /magalu|magazine/i.test(String(canal || ''));
const ehNuvemshop = (canal: any) => /nuvem|tiendanube/i.test(String(canal || '')); // loja propria: a etiqueta e' a nossa (Melhor Envio / Correios), igual ao manual

// POST /etiquetas-transporte/pedidos { pedidoIds: number[] }
// Cada pedido e' resolvido pelo seu marketplace (Shopee / Mercado Livre / Magalu); sai 1 PDF por pedido.
// -> { ok, arquivos:[{canal,pedidoNum,pdfBase64,total}], pdfBase64 (1o arquivo), total, ignorados:[{pedidoNum,motivo}], falhas:[{pedidoNum,orderSn,motivo}], avisos:[] }
etiquetasTransporteRouter.post('/pedidos', async (req, res, next) => {
  try {
    const ids: string[] = Array.isArray(req.body?.pedidoIds) ? req.body.pedidoIds.map((x: any) => String(Number(x) || '')).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ ok: false, error: 'Selecione ao menos um pedido.' });

    // XML da NF importado na tela (por id do pedido) e "gerar sem DANFE" para o que ficar faltando
    const xmls: Record<string, string> = req.body?.xmls || {};
    const semDanfe = !!req.body?.semDanfe;

    const rows = await prisma.$queryRawUnsafe<Array<{ id: string; numero: string | null; numeroLoja: string | null; canal: string | null; clienteNome: string | null }>>(
      `SELECT "id"::text AS id, "numero", "numeroLoja", "canal", "clienteNome" FROM "BlingPedido" WHERE "id" = ANY($1::bigint[])`, ids,
    );
    const porId = new Map(rows.map((r) => [String(r.id), r]));

    const ignorados: { pedidoNum: string; motivo: string }[] = [];
    const shopeePorSn = new Map<string, string>(); // order_sn -> numero do pedido no sistema
    const mlPorRef = new Map<string, string>();    // id do pedido no ML -> numero do pedido no sistema
    const manuais: { id: string; pedidoNum: string; origem?: string }[] = [];
    const jaCorreios = new Map<string, { pedidoNum: string; pdfBase64: string }>(); // pedidos com etiqueta Correios ativa: reimprime a que ja geramos
    const idPorRefML = new Map<string, string>();  // id do pedido no ML -> id do pedido no Bling
    const magaluPorCodigo = new Map<string, string>(); // codigo do pedido no Magalu -> numero do pedido no sistema
    for (const id of ids) {
      const r = porId.get(id);
      const num = r?.numero || id;
      if (!r) { ignorados.push({ pedidoNum: num, motivo: 'Pedido nao encontrado na base local (atualize a lista).' }); continue; }
      const guardada = await prePostagemAtiva(id, true).catch(() => null);
      // com pre-postagem ativa nunca cai em outra etiqueta: se a dos Correios ainda nao saiu, tenta buscar agora
      if (guardada) {
        try { jaCorreios.set(id, { pedidoNum: num, pdfBase64: await etiquetaGuardada(id, num, guardada, []) }); }
        catch (e: any) { ignorados.push({ pedidoNum: num, motivo: String(e?.message || e) }); }
        continue;
      }
      if (!String(r.canal || '').trim() || /^manual$/i.test(String(r.canal).trim()) || ehNuvemshop(r.canal)) { manuais.push({ id, pedidoNum: num }); continue; }
      const shopee = ehShopee(r.canal);
      const ml = ehML(r.canal);
      const magalu = ehMagalu(r.canal);
      if (!shopee && !ml && !magalu) { ignorados.push({ pedidoNum: num, motivo: `Canal ${r.canal || 'desconhecido'}: etiqueta disponivel so para Shopee, Mercado Livre, Magalu e pedido manual.` }); continue; }
      const sn = await numeroLojaDoPedido(id, r.numeroLoja);
      if (!sn) { ignorados.push({ pedidoNum: num, motivo: 'Pedido sem o numero da loja (id do pedido no marketplace).' }); continue; }
      (shopee ? shopeePorSn : ml ? mlPorRef : magaluPorCodigo).set(sn, num);
      if (ml) idPorRefML.set(sn, id);
    }
    if (!shopeePorSn.size && !mlPorRef.size && !magaluPorCodigo.size && !manuais.length && !jaCorreios.size) {
      return res.status(400).json({ ok: false, error: 'Nenhum dos pedidos selecionados e da Shopee, do Mercado Livre, do Magalu (ou falta o numero da loja) ou manual.', ignorados });
    }

    const falhas: { pedidoNum: string; orderSn: string; motivo: string }[] = [];
    const avisos: string[] = [];
    const erros: string[] = [];

    // 1 PDF por pedido (nao agrupa): cada pedido e' resolvido sozinho no seu marketplace.
    const arquivosPedido: { canal: string; pedidoNum: string; pdfBase64: string; total: number }[] = [];
    jaCorreios.forEach((v) => arquivosPedido.push({ canal: 'Correios', pedidoNum: v.pedidoNum, pdfBase64: v.pdfBase64, total: 1 }));
    for (const [sn, pedidoNum] of Array.from(mlPorRef.entries())) {
      try {
        const r = await etiquetaMercadoLivre([sn]);
        // frete por nossa conta: Melhor Envio se o frete foi comprado la, senao a nossa etiqueta (mesmo caminho do manual)
        if (r.porNossaConta.length) manuais.push({ id: idPorRefML.get(sn)!, pedidoNum, origem: 'Mercado Livre (frete por nossa conta)' });
        for (const x of r.falhas) falhas.push({ pedidoNum, orderSn: x.orderSn, motivo: `Mercado Livre: ${x.motivo}` });
        if (r.resultado) { arquivosPedido.push({ canal: 'Mercado Livre', pedidoNum, pdfBase64: r.resultado.pdf.toString('base64'), total: 1 }); avisos.push(...r.resultado.avisos); }
      } catch (e: any) { falhas.push({ pedidoNum, orderSn: sn, motivo: `Mercado Livre: ${e?.message || e}` }); }
    }
    const precisaXml: { pedidoId: string; pedidoNum: string; cliente: string; motivo: string }[] = [];
    for (const m of manuais) {
      const pendente = (motivo: string) => precisaXml.push({ pedidoId: m.id, pedidoNum: m.pedidoNum, cliente: porId.get(m.id)?.clienteNome || '', motivo });
      try {
        const xml = xmls[m.id];
        // ML com frete nosso: primeiro o que ja esta no Melhor Envio; senao, o caminho do manual
        const r = (m.origem ? await etiquetaSoMelhorEnvio(m.id, m.pedidoNum, avisos, xml) : null) || await etiquetaPedidoManual(m.id, m.pedidoNum, xml);
        if (r.faltaNota && !semDanfe) { pendente(r.faltaNota); continue; }
        r.pdfs.forEach((a, i) => arquivosPedido.push({ canal: 'Manual', pedidoNum: a.nome, pdfBase64: a.pdf.toString('base64'), total: i === 0 ? 1 : 0 }));
        if ('avisos' in r) avisos.push(...(r as any).avisos.filter((t: string) => !avisos.includes(t)));
      } catch (e: any) {
        const msg = String(e?.message || e);
        if (xmls[m.id] && /XML/.test(msg)) pendente(msg);
        else falhas.push({ pedidoNum: m.pedidoNum, orderSn: m.id, motivo: `${m.origem || 'Manual'}: ${msg}` });
      }
    }
    // falta nota: a tela pede os XMLs antes de gerar o PDF
    if (precisaXml.length) return res.json({ ok: true, precisaXml, arquivos: [], total: 0 });
    for (const [sn, pedidoNum] of Array.from(shopeePorSn.entries())) {
      try {
        const r = await etiquetaShopee([sn]);
        for (const x of r.falhas) falhas.push({ pedidoNum, orderSn: x.orderSn, motivo: `Shopee: ${x.motivo}` });
        if (r.resultado) { arquivosPedido.push({ canal: 'Shopee', pedidoNum, pdfBase64: r.resultado.pdf.toString('base64'), total: 1 }); avisos.push(...r.resultado.avisos); }
      } catch (e: any) { falhas.push({ pedidoNum, orderSn: sn, motivo: `Shopee: ${e?.message || e}` }); }
    }
    for (const [codigo, pedidoNum] of Array.from(magaluPorCodigo.entries())) {
      try {
        const r = await etiquetaMagalu(codigo);
        arquivosPedido.push({ canal: 'Magalu', pedidoNum, pdfBase64: r.pdf.toString('base64'), total: 1 });
      } catch (e: any) { falhas.push({ pedidoNum, orderSn: codigo, motivo: `Magalu: ${e?.message || e}` }); }
    }
    const arquivos = arquivosPedido;

    if (!arquivos.length) {
      return res.status(502).json({ ok: false, error: erros.join(' | ') || 'Nenhuma etiqueta foi gerada.', falhas, ignorados });
    }
    for (const e of erros) avisos.push(`Nao gerado - ${e}`);
    res.json({
      ok: true,
      arquivos,
      pdfBase64: arquivos[0].pdfBase64,
      total: arquivos.reduce((t, a) => t + a.total, 0),
      ignorados, falhas, avisos,
    });
  } catch (e: any) {
    res.status(502).json({ ok: false, error: String(e?.message || e) });
  }
});

// ---- Cotacao de frete de 1 pedido (Melhor Envio + Correios PAC/SEDEX) e etiqueta Correios por pre-postagem ----
const tx = (v: any) => String(v ?? '').trim();
const dg = (v: any) => tx(v).replace(/\D/g, '');
const num = (v: any) => { const n = Number(String(v ?? '').replace(',', '.')); return Number.isFinite(n) ? n : 0; };

// Endereco da empresa (cadastro em linhas: "Rua X, 123", "Bairro: y", "Cidade/Estado: Z - SP", "CEP: 00000-000")
async function remetenteEmpresa() {
  const geral: any = await getConfiguracaoGeral();
  const linhas = tx(geral.empresaEnderecoCompleto).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const tira = (l: string) => l.replace(/^(endere[cç]o|bair{1,2}o|cidade\s*\/\s*estado|cidade|cep)\s*:\s*/i, '');
  const cepLinha = linhas.find((l) => /\d{5}-?\s?\d{3}/.test(l)) || '';
  const cep = dg(/\d{5}-?\s?\d{3}/.exec(cepLinha)?.[0]);
  const [logr = '', numero = 'S/N', ...resto] = tira(linhas[0] || '').split(',').map((x) => x.trim());
  const bairro = tira(linhas.find((l) => /^bair{1,2}o\s*:/i.test(l)) || linhas[1] || '');
  const cidadeUf = tira(linhas.find((l) => /^cidade/i.test(l)) || linhas[2] || '');
  const mUf = /[-\/,]\s*([A-Za-z]{2})\s*$/.exec(cidadeUf);
  return {
    nome: tx(geral.empresaRazaoSocial) || 'ANB PARTS LTDA', cnpj: dg(geral.empresaCnpj), cep,
    logradouro: logr, numero: numero || 'S/N', complemento: resto.join(', '), bairro,
    cidade: tx(cidadeUf.replace(/[-\/,]\s*[A-Za-z]{2}\s*$/, '')), uf: (mUf?.[1] || '').toUpperCase(),
  };
}

const baseSku = (v: any) => tx(v).toUpperCase().replace(/-\d+$/, '');

async function itensDoPedido(pedidoId: string) {
  const itens = await prisma.$queryRawUnsafe<any[]>(`SELECT "sku","descricao","quantidade","valor","total" FROM "BlingPedidoItem" WHERE "pedidoId"=$1::bigint ORDER BY "id"`, pedidoId);
  const bases = Array.from(new Set(itens.map((i) => baseSku(i.sku)).filter(Boolean)));
  const pecas = bases.length
    ? await prisma.$queryRawUnsafe<any[]>(`SELECT UPPER("idPeca") AS "idPeca", COALESCE(NULLIF("pesoBruto",0), "pesoLiquido") AS "peso","largura","altura","profundidade" FROM "Peca" WHERE UPPER("idPeca") = ANY($1::text[])`, bases)
    : [];
  const porSku = new Map(pecas.map((p) => [String(p.idPeca), p]));
  return itens.map((i) => {
    const p = porSku.get(baseSku(i.sku));
    return {
      sku: tx(i.sku), descricao: tx(i.descricao), quantidade: Math.max(1, num(i.quantidade) || 1), valor: num(i.valor),
      pesoKg: p ? num(p.peso) : 0, alturaCm: p ? num(p.altura) : 0, larguraCm: p ? num(p.largura) : 0, comprimentoCm: p ? num(p.profundidade) : 0, encontrado: !!p,
    };
  });
}

// pacote sugerido: soma dos pesos, maior largura/comprimento e alturas empilhadas
function pacoteSugerido(itens: Awaited<ReturnType<typeof itensDoPedido>>) {
  return {
    pesoKg: Math.round(itens.reduce((t, i) => t + i.pesoKg * i.quantidade, 0) * 1000) / 1000,
    alturaCm: Math.ceil(itens.reduce((t, i) => t + i.alturaCm * i.quantidade, 0)),
    larguraCm: Math.ceil(itens.reduce((m, i) => Math.max(m, i.larguraCm), 0)),
    comprimentoCm: Math.ceil(itens.reduce((m, i) => Math.max(m, i.comprimentoCm), 0)),
  };
}

const lerPacote = (b: any) => ({
  pesoKg: num(b?.pesoKg), alturaCm: num(b?.alturaCm), larguraCm: num(b?.larguraCm), comprimentoCm: num(b?.comprimentoCm),
});
const pacoteValido = (p: ReturnType<typeof lerPacote>) => p.pesoKg > 0 && p.alturaCm > 0 && p.larguraCm > 0 && p.comprimentoCm > 0;

async function cepDestinoDoPedido(pedidoId: string) {
  const [p] = await prisma.$queryRawUnsafe<any[]>(`SELECT "numero","clienteNome","entregaCep","totalProdutos","canal" FROM "BlingPedido" WHERE "id"=$1::bigint`, pedidoId);
  if (!p) throw new Error('Pedido nao encontrado na base local (atualize a lista).');
  let cep = dg(p.entregaCep);
  if (cep.length !== 8) cep = dg((await dadosPostagemDoPedido(pedidoId, [])).destinatario.cep);
  return { pedidoNum: tx(p.numero), cliente: tx(p.clienteNome), cepDestino: cep, valor: num(p.totalProdutos), canal: tx(p.canal) };
}

// POST /etiquetas-transporte/cotacao/dados { pedidoId } -> itens do pedido com peso/medidas do cadastro + pacote sugerido (a tela deixa editar)
etiquetasTransporteRouter.post('/cotacao/dados', async (req, res) => {
  try {
    const pedidoId = String(Number(req.body?.pedidoId) || '');
    if (!pedidoId) return res.status(400).json({ ok: false, error: 'Informe o pedido.' });
    const ped = await cepDestinoDoPedido(pedidoId);
    const itens = await itensDoPedido(pedidoId);
    const origem = await remetenteEmpresa();
    const ativa = await prePostagemAtiva(pedidoId);
    res.json({ ok: true, ...ped, cepOrigem: origem.cep, itens, pacote: pacoteSugerido(itens), correiosAtiva: ativa });
  } catch (e: any) { res.status(502).json({ ok: false, error: String(e?.message || e) }); }
});

// POST /etiquetas-transporte/cotacao { pedidoId, pacote, valorDeclarado } -> precos Melhor Envio (por transportadora) e Correios (PAC/SEDEX do contrato)
etiquetasTransporteRouter.post('/cotacao', async (req, res) => {
  try {
    const pedidoId = String(Number(req.body?.pedidoId) || '');
    const pacote = lerPacote(req.body?.pacote);
    if (!pedidoId) return res.status(400).json({ ok: false, error: 'Informe o pedido.' });
    if (!pacoteValido(pacote)) return res.status(400).json({ ok: false, error: 'Preencha peso, altura, largura e comprimento (maiores que zero).' });
    const ped = await cepDestinoDoPedido(pedidoId);
    const origem = await remetenteEmpresa();
    if (origem.cep.length !== 8) return res.status(400).json({ ok: false, error: 'CEP da empresa nao encontrado no cadastro (Empresa > Dados Empresa > endereco completo).' });
    if (ped.cepDestino.length !== 8) return res.status(400).json({ ok: false, error: 'Pedido sem CEP de entrega.' });
    const valor = num(req.body?.valorDeclarado) || ped.valor;
    const [me, correios] = await Promise.all([
      calcularFreteME({ cepOrigem: origem.cep, cepDestino: ped.cepDestino, ...pacote, valorSegurado: valor })
        .then((opcoes) => ({ opcoes, erro: '' })).catch((e: any) => ({ opcoes: [] as any[], erro: String(e?.message || e) })),
      cotarCorreios({ cepOrigem: origem.cep, cepDestino: ped.cepDestino, pacote, valorDeclarado: valor })
        .then((opcoes) => ({ opcoes, erro: '' })).catch((e: any) => ({ opcoes: [] as any[], erro: String(e?.message || e) })),
    ]);
    res.json({ ok: true, cepOrigem: origem.cep, cepDestino: ped.cepDestino, melhorEnvio: me, correios: { ...correios, aviso: avisoToken } });
  } catch (e: any) { res.status(502).json({ ok: false, error: String(e?.message || e) }); }
});

// padrao da nossa impressora: etiqueta 100x150 + DANFE simplificada (se o recorte falhar, segue o PDF original dos Correios)
async function formatarEtiquetaCorreios(pedidoId: string, pedidoNum: string, original: Buffer, avisos: string[]): Promise<Buffer> {
  try {
    const danfe = await danfeSimplificadaPdf(pedidoId, pedidoNum, avisos).catch((e: any) => { avisos.push(`DANFE simplificada nao gerada: ${e?.message || e}`); return null; });
    if (!danfe) avisos.push('Sem DANFE simplificada nesta etiqueta (pedido sem nota autorizada lida). Sem nota, os Correios exigem a DC-e.');
    return await etiquetaCorreios100x150(original, danfe);
  } catch (e: any) {
    avisos.push(`Nao consegui ajustar a etiqueta para 100x150 (${e?.message || e}); saiu o PDF original dos Correios.`);
    return original;
  }
}

// PDF guardado; se a pre-postagem foi criada sem etiqueta (ainda estava "Pendente"), busca nos Correios agora e guarda
async function etiquetaGuardada(pedidoId: string, pedidoNum: string, reg: any, avisos: string[]): Promise<string> {
  if (reg.pdfBase64) return String(reg.pdfBase64);
  let original: Buffer;
  try { original = await baixarRotuloPrePostagem(String(reg.idPrePostagem)); }
  catch (e: any) { throw new Error(`Etiqueta Correios (objeto ${reg.codigoObjeto || '?'}) ainda nao liberada: ${e?.message || e}`); }
  const pdf = await formatarEtiquetaCorreios(pedidoId, pedidoNum, original, avisos);
  await guardarPdfPrePostagem(Number(reg.id), pdf);
  return pdf.toString('base64');
}

// Limites de tamanho que os Correios aceitam em cada campo do endereco
const enderecoCorreios = (d: any) => ({
  nome: tx(d?.nome).slice(0, 50), cep: dg(d?.cep), logradouro: tx(d?.logradouro).slice(0, 50), numero: tx(d?.numero).slice(0, 6),
  complemento: tx(d?.complemento).slice(0, 30), bairro: tx(d?.bairro).slice(0, 30), cidade: tx(d?.cidade).slice(0, 30), uf: tx(d?.uf).toUpperCase().slice(0, 2),
});

// POST /etiquetas-transporte/correios/destinatario { pedidoId } -> endereco lido do Bling, para conferir/ajustar antes de gerar
etiquetasTransporteRouter.post('/correios/destinatario', async (req, res) => {
  try {
    const pedidoId = String(Number(req.body?.pedidoId) || '');
    if (!pedidoId) return res.status(400).json({ ok: false, error: 'Informe o pedido.' });
    const dados = await dadosPostagemDoPedido(pedidoId, [], true);
    res.json({ ok: true, destinatario: enderecoCorreios(dados.destinatario) });
  } catch (e: any) { res.status(502).json({ ok: false, error: String(e?.message || e) }); }
});

// POST /etiquetas-transporte/correios/gerar { pedidoId, servico:'PAC'|'SEDEX', pacote } -> cria a pre-postagem (contrato ANB) e devolve a etiqueta em PDF
etiquetasTransporteRouter.post('/correios/gerar', async (req, res) => {
  try {
    const pedidoId = String(Number(req.body?.pedidoId) || '');
    const rotulo = tx(req.body?.servico).toUpperCase();
    const pacote = lerPacote(req.body?.pacote);
    if (!pedidoId || !['PAC', 'SEDEX'].includes(rotulo)) return res.status(400).json({ ok: false, error: 'Informe o pedido e o servico (PAC ou SEDEX).' });
    if (!pacoteValido(pacote)) return res.status(400).json({ ok: false, error: 'Preencha peso, altura, largura e comprimento (maiores que zero).' });
    if (await prePostagemAtiva(pedidoId)) return res.status(409).json({ ok: false, error: 'Este pedido ja tem etiqueta Correios gerada. Reimprima ou cancele a pre-postagem antes de gerar outra.' });
    const avisos: string[] = [];
    // endereco conferido/ajustado na tela (vale so para esta etiqueta; nao altera o Bling)
    const ajustado = req.body?.destinatario ? enderecoCorreios(req.body.destinatario) : null;
    if (ajustado && (!ajustado.nome || ajustado.cep.length !== 8 || !ajustado.logradouro || !ajustado.bairro || !ajustado.cidade || ajustado.uf.length !== 2)) {
      return res.status(400).json({ ok: false, error: 'Preencha nome, CEP (8 digitos), logradouro, bairro, cidade e UF do destinatario.' });
    }
    const [dados, itens, origem] = await Promise.all([dadosPostagemDoPedido(pedidoId, avisos, !!ajustado), itensDoPedido(pedidoId), remetenteEmpresa()]);
    if (ajustado) dados.destinatario = ajustado;
    if (origem.cep.length !== 8 || !origem.logradouro || !origem.cidade || !origem.uf) return res.status(400).json({ ok: false, error: 'Endereco da empresa incompleto no cadastro (Empresa > Dados Empresa > endereco completo).' });
    const valor = num(req.body?.valorDeclarado) || itens.reduce((t, i) => t + i.valor * i.quantidade, 0);
    // codigo do servico no contrato (mesma busca da cotacao)
    const cot = await cotarCorreios({ cepOrigem: origem.cep, cepDestino: dg(dados.destinatario.cep), pacote, valorDeclarado: valor });
    const opcao = cot.find((o) => o.servico === rotulo);
    if (!opcao?.codigo) return res.status(400).json({ ok: false, error: opcao?.erro || `${rotulo} nao encontrado no contrato.` });
    const d = dados.destinatario;
    const doc = dados.documento;
    const corpo: any = {
      remetente: {
        nome: origem.nome, ...(origem.cnpj.length === 14 ? { cpfCnpj: origem.cnpj } : {}),
        endereco: { cep: origem.cep, logradouro: origem.logradouro.slice(0, 50), numero: origem.numero.slice(0, 6), ...(origem.complemento ? { complemento: origem.complemento.slice(0, 30) } : {}), bairro: origem.bairro.slice(0, 30), cidade: origem.cidade.slice(0, 30), uf: origem.uf },
      },
      destinatario: {
        nome: d.nome.slice(0, 50), ...(doc.length === 11 || doc.length === 14 ? { cpfCnpj: doc } : {}), ...(dados.email ? { email: dados.email.slice(0, 255) } : {}),
        ...(dados.telefone ? { dddCelular: dados.telefone.ddd, celular: dados.telefone.numero.slice(-9) } : {}),
        endereco: { cep: dg(d.cep), logradouro: d.logradouro.slice(0, 50), numero: (d.numero || 'S/N').slice(0, 6), ...(d.complemento ? { complemento: d.complemento.slice(0, 30) } : {}), bairro: d.bairro.slice(0, 30), cidade: d.cidade.slice(0, 30), uf: d.uf },
      },
      codigoServico: opcao.codigo,
      pesoInformado: String(Math.max(1, Math.round(pacote.pesoKg * 1000))),
      codigoFormatoObjetoInformado: '2',
      alturaInformada: String(Math.max(2, Math.ceil(pacote.alturaCm))), larguraInformada: String(Math.max(11, Math.ceil(pacote.larguraCm))), comprimentoInformado: String(Math.max(16, Math.ceil(pacote.comprimentoCm))),
      itensDeclaracaoConteudo: (itens.length ? itens : [{ descricao: 'Pecas para motocicleta', quantidade: 1, valor }]).map((i) => ({
        conteudo: (tx(i.descricao) || 'Peca para motocicleta').slice(0, 60).padEnd(2, ' '), quantidade: String(Math.max(1, Math.round(i.quantidade))), valor: Math.max(0.01, i.valor).toFixed(2),
      })),
      cienteObjetoNaoProibido: '1',
      ...(dados.chaveNFe.length === 44 ? { chaveNFe: dados.chaveNFe } : {}), ...(dados.numeroNF ? { numeroNotaFiscal: dg(dados.numeroNF).slice(0, 12) } : {}),
      pedidoExternoOrigem: tx(dados.pedidoNum).slice(0, 25), canalExternoOrigem: 'SISTEMAANB',
    };
    const r = await criarPrePostagemComEtiqueta(corpo);
    const pdfFinal = r.pdf ? await formatarEtiquetaCorreios(pedidoId, dados.pedidoNum, r.pdf, avisos) : null;
    if (!pdfFinal) avisos.push(`Os Correios ainda nao liberaram a etiqueta (${r.erroEtiqueta}). A pre-postagem ficou registrada: NAO gere outra, use Reimprimir em alguns minutos.`);
    await salvarPrePostagem({ pedidoId, pedidoNum: dados.pedidoNum, servico: rotulo, preco: opcao.preco, idPrePostagem: r.id, codigoObjeto: r.codigoObjeto, pdf: pdfFinal }).catch((e: any) => avisos.push(`A etiqueta foi gerada, mas nao consegui registrar no sistema (${e?.message || e}). Guarde o PDF e o codigo do objeto.`));
    // sem etiqueta: cancela a pre-postagem para nao ficar solta no contrato (o registro fica no historico como cancelada)
    if (!pdfFinal) {
      const cancelou = await cancelarPrePostagem(pedidoId).catch(() => cancelarPorCodigo(r.id)).then(() => true).catch(() => false);
      const objeto = `objeto ${r.codigoObjeto || '?'}, pre-postagem ${r.id}`;
      if (cancelou) return res.status(502).json({ ok: false, error: `Os Correios nao liberaram a etiqueta (${r.erroEtiqueta}). A pre-postagem foi cancelada automaticamente (${objeto}). Pode tentar gerar de novo.` });
      avisos.push(`Tambem nao consegui cancelar automaticamente (${objeto}). Use Reimprimir em alguns minutos, ou cancele na aba Etiquetas Correios.`);
    }
    res.json({ ok: true, pedidoNum: dados.pedidoNum, servico: rotulo, codigoObjeto: r.codigoObjeto, idPrePostagem: r.id, pdfBase64: pdfFinal ? pdfFinal.toString('base64') : null, etiquetaPendente: !pdfFinal, avisos, preco: opcao.preco });
  } catch (e: any) { res.status(502).json({ ok: false, error: String(e?.message || e) }); }
});

// POST /etiquetas-transporte/correios/reimprimir { pedidoId } -> PDF guardado da etiqueta Correios ativa
etiquetasTransporteRouter.post('/correios/reimprimir', async (req, res) => {
  try {
    const pedidoId = String(Number(req.body?.pedidoId) || '');
    const ativa = pedidoId ? await prePostagemAtiva(pedidoId, true) : null;
    if (!ativa) return res.status(404).json({ ok: false, error: 'Este pedido nao tem etiqueta Correios guardada.' });
    res.json({ ok: true, pedidoNum: ativa.pedidoNum, codigoObjeto: ativa.codigoObjeto, pdfBase64: await etiquetaGuardada(pedidoId, ativa.pedidoNum, ativa, []) });
  } catch (e: any) { res.status(502).json({ ok: false, error: String(e?.message || e) }); }
});

// POST /etiquetas-transporte/correios/cancelar { pedidoId } -> cancela a pre-postagem no Correios; o pedido volta ao fluxo normal (Melhor Envio / manual)
etiquetasTransporteRouter.post('/correios/cancelar', async (req, res) => {
  try {
    const pedidoId = String(Number(req.body?.pedidoId) || '');
    if (!pedidoId) return res.status(400).json({ ok: false, error: 'Informe o pedido.' });
    res.json({ ok: true, ...(await cancelarPrePostagem(pedidoId)) });
  } catch (e: any) { res.status(502).json({ ok: false, error: String(e?.message || e) }); }
});

// Aba "Etiquetas Correios": lista, status no Correios, cancelamento e reimpressao por registro
etiquetasTransporteRouter.get('/correios/lista', async (_req, res) => {
  try { res.json({ ok: true, itens: await listarPrePostagens() }); }
  catch (e: any) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
});
etiquetasTransporteRouter.post('/correios/rastreio', async (req, res) => {
  try {
    const codigo = String(req.body?.codigo || '').replace(/\s/g, '').toUpperCase();
    if (!/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(codigo)) return res.status(400).json({ ok: false, error: 'Codigo de objeto invalido.' });
    const rastro = await rastrearObjeto(codigo);
    // sem previsao no rastreio: usa a data maxima da API de prazo, a partir da postagem
    let previsaoPeloPrazo = false;
    const postado = rastro.eventos.find((e) => /objeto postado/i.test(e.descricao));
    if (!rastro.previsao && !rastro.entregue && postado) {
      try {
        const [etq] = await prisma.$queryRawUnsafe<any[]>(`SELECT "pedidoId","servico",COALESCE("tipo",'ida') AS tipo FROM "CorreiosPrePostagem" WHERE "codigoObjeto"=$1 ORDER BY "id" DESC LIMIT 1`, codigo);
        if (etq) {
          const cliente = (await cepDestinoDoPedido(String(etq.pedidoId))).cepDestino;
          const empresa = (await remetenteEmpresa()).cep;
          const reversa = etq.tipo === 'reversa';
          rastro.previsao = await prazoMaximoEntrega({ cepOrigem: reversa ? cliente : empresa, cepDestino: reversa ? empresa : cliente, servico: String(etq.servico || ''), postadoEm: postado.quando });
          previsaoPeloPrazo = !!rastro.previsao;
        }
      } catch { /* sem a previsao o historico continua valendo */ }
    }
    res.json({ ok: true, ...rastro, previsaoPeloPrazo });
  } catch (e: any) { res.status(502).json({ ok: false, error: String(e?.message || e) }); }
});
etiquetasTransporteRouter.post('/correios/status', async (req, res) => {
  try { res.json({ ok: true, ...(await consultarStatusPrePostagem(Number(req.body?.id) || 0)) }); }
  catch (e: any) { res.status(502).json({ ok: false, error: String(e?.message || e) }); }
});
etiquetasTransporteRouter.post('/correios/cancelar-registro', async (req, res) => {
  try { res.json({ ok: true, ...(await cancelarPrePostagemPorId(Number(req.body?.id) || 0)) }); }
  catch (e: any) { res.status(502).json({ ok: false, error: String(e?.message || e) }); }
});
etiquetasTransporteRouter.post('/correios/cancelar-codigo', async (req, res) => {
  try { res.json({ ok: true, ...(await cancelarPorCodigo(String(req.body?.codigo || ''))) }); }
  catch (e: any) { res.status(502).json({ ok: false, error: String(e?.message || e) }); }
});
etiquetasTransporteRouter.post('/correios/reimprimir-registro', async (req, res) => {
  try {
    const id = Number(req.body?.id) || 0;
    const [r] = await prisma.$queryRawUnsafe<any[]>(`SELECT "id","pedidoId","pedidoNum","codigoObjeto","idPrePostagem","status","pdfBase64","tipo" FROM "CorreiosPrePostagem" WHERE "id"=$1`, id);
    if (!r || (!r.pdfBase64 && r.status !== 'ativa')) return res.status(404).json({ ok: false, error: 'PDF desta etiqueta nao esta guardado.' });
    // a reversa e' impressa pelo cliente: sai no formato original dos Correios, sem DANFE
    const pdfBase64 = r.tipo === 'reversa' && !r.pdfBase64
      ? (await baixarRotuloPrePostagem(String(r.idPrePostagem))).toString('base64')
      : await etiquetaGuardada(String(r.pedidoId), r.pedidoNum, r, []);
    res.json({ ok: true, pedidoNum: r.pedidoNum, codigoObjeto: r.codigoObjeto, pdfBase64 });
  } catch (e: any) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
});

// POST /etiquetas-transporte/shopee/diagnostico { orderSn } — o que a Shopee responde sobre os documentos desse pedido
etiquetasTransporteRouter.post('/shopee/diagnostico', async (req, res) => {
  try {
    const sn = String(req.body?.orderSn || '').trim();
    if (!sn) return res.status(400).json({ ok: false, error: 'Informe o orderSn.' });
    res.json({ ok: true, ...(await diagnosticoEtiquetaShopee(sn)) });
  } catch (e: any) {
    res.status(502).json({ ok: false, error: String(e?.message || e) });
  }
});

// Registro interno do que os marketplaces devolveram (para analise posterior)
// GET /etiquetas-transporte/log                -> lista (sem os arquivos)
// GET /etiquetas-transporte/log/:id/bruto      -> arquivo original devolvido pelo marketplace (.txt/.zip/.pdf)
// GET /etiquetas-transporte/log/:id/pdf        -> PDF gerado pelo sistema
// GET /etiquetas-transporte/log/:id/detalhes   -> respostas/parametros registrados (JSON)
etiquetasTransporteRouter.get('/log', async (_req, res) => {
  try { res.json({ ok: true, itens: await listarEtiquetaTransporteLog() }); }
  catch (e: any) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
});
etiquetasTransporteRouter.get('/log/:id/:parte', async (req, res) => {
  try {
    const r = await lerEtiquetaTransporteLog(Number(req.params.id));
    if (!r) return res.status(404).json({ ok: false, error: 'Registro nao encontrado.' });
    const parte = req.params.parte;
    if (parte === 'detalhes') return res.json({ ok: true, canal: r.canal, referencias: r.referencias, tipoDocumento: r.tipoDocumento, formatoOrigem: r.formatoOrigem, detalhes: r.detalhes ? JSON.parse(r.detalhes) : null });
    const b64 = parte === 'pdf' ? r.pdfBase64 : parte === 'bruto' ? r.brutoBase64 : null;
    if (!b64) return res.status(404).json({ ok: false, error: 'Esse registro nao tem essa parte.' });
    const nome = parte === 'pdf' ? `etiqueta-${r.id}.pdf` : (r.brutoNome || `bruto-${r.id}.bin`);
    res.setHeader('Content-Type', /\.pdf$/i.test(nome) ? 'application/pdf' : 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${nome}"`);
    res.send(Buffer.from(b64, 'base64'));
  } catch (e: any) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
});

// GET /etiquetas-transporte/magalu/diagnostico?pedido=683 (sem ?pedido usa o ultimo pedido Magalu)
// So LEITURA: mostra a entrega como o Magalu devolve (sem os dados do comprador), para achar os codigos que a Smart Label pede,
// e chama a Smart Label com corpo VAZIO (nao gera etiqueta) so para ver se a permissao esta liberada.
const DADOS_DO_COMPRADOR = /^(customer|buyer|recipient|receiver|contact|contacts|phone|phones|email|document|documents|address|addresses|billing)$/i;
const semComprador = (v: any): any => {
  if (Array.isArray(v)) return v.map(semComprador);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, DADOS_DO_COMPRADOR.test(k) ? '(oculto)' : semComprador(x)]));
};
etiquetasTransporteRouter.get('/magalu/diagnostico', async (req, res) => {
  try {
    const numero = String(req.query.pedido || '').trim();
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string; numero: string | null; numeroLoja: string | null }>>(
      numero
        ? `SELECT "id"::text AS id, "numero", "numeroLoja" FROM "BlingPedido" WHERE "numero"::text = $1`
        : `SELECT "id"::text AS id, "numero", "numeroLoja" FROM "BlingPedido" WHERE "canal" ILIKE '%magalu%' ORDER BY "id" DESC`,
      ...(numero ? [numero] : []),
    );
    const pedido = rows[0];
    if (!pedido) return res.status(404).json({ ok: false, error: 'Pedido Magalu nao encontrado.' });
    const codigo = await numeroLojaDoPedido(pedido.id, pedido.numeroLoja);

    const chamar = async (path: string, init?: { method?: string; body?: any; hostOverride?: string }) => {
      try {
        const r = await magaluReqBruto(path, init);
        const texto = r.buffer.toString('utf8');
        let corpo: any = texto.slice(0, 3000);
        try { corpo = semComprador(JSON.parse(texto)); } catch { /* nao e JSON */ }
        return { status: r.status, corpo };
      } catch (e: any) { return { erro: String(e?.message || e) }; }
    };

    res.json({
      ok: true,
      pedido: pedido.numero,
      codigoMagalu: codigo,
      pedidoMagalu: codigo ? await chamar(`/seller/v1/orders/${encodeURIComponent(codigo)}`) : null,
      smartLabelPermissao: await chamar('/logistic/smart-label/v1/labels/generate', { method: 'POST', body: {}, hostOverride: 'https://services.magalu.com' }),
    });
  } catch (e: any) {
    res.status(502).json({ ok: false, error: String(e?.message || e) });
  }
});

// ---- Logistica Reversa (PAC REVERSO do contrato): so para envio ja entregue ----
const SERVICO_PAC_REVERSO = '03301';

async function idaEntregue(id: number) {
  const ida = await etiquetaDeIda(id);
  const rastro = await rastrearObjeto(ida.codigoObjeto);
  if (!rastro.entregue) throw new Error(`O objeto ${ida.codigoObjeto} ainda nao consta como entregue (${rastro.ultimoEvento}).`);
  return { ida, entrega: rastro.ultimoEvento };
}

// POST /etiquetas-transporte/correios/reversa/dados { id } -> cliente, itens e pacote para conferir na tela
etiquetasTransporteRouter.post('/correios/reversa/dados', async (req, res) => {
  try {
    const { ida, entrega } = await idaEntregue(Number(req.body?.id) || 0);
    const [dados, itens] = await Promise.all([dadosPostagemDoPedido(String(ida.pedidoId), []), itensDoPedido(String(ida.pedidoId))]);
    res.json({ ok: true, pedidoNum: ida.pedidoNum, codigoIda: ida.codigoObjeto, entrega, cliente: dados.destinatario, email: dados.email, itens, pacote: pacoteSugerido(itens), dias: 15 });
  } catch (e: any) { res.status(502).json({ ok: false, error: String(e?.message || e) }); }
});

// POST /etiquetas-transporte/correios/reversa/gerar { id, email, itens: [posicoes], pacote, dias }
etiquetasTransporteRouter.post('/correios/reversa/gerar', async (req, res) => {
  try {
    const email = tx(req.body?.email).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ ok: false, error: 'Informe o e-mail do cliente (os Correios exigem na reversa).' });
    const pacote = lerPacote(req.body?.pacote);
    if (!pacoteValido(pacote)) return res.status(400).json({ ok: false, error: 'Preencha peso, altura, largura e comprimento (maiores que zero).' });
    const dias = Math.floor(num(req.body?.dias));
    if (dias < 1 || dias > 90) return res.status(400).json({ ok: false, error: 'Informe o prazo para postar, de 1 a 90 dias.' });
    const { ida } = await idaEntregue(Number(req.body?.id) || 0);
    const pedidoId = String(ida.pedidoId);
    const [dados, todos, anb] = await Promise.all([dadosPostagemDoPedido(pedidoId, []), itensDoPedido(pedidoId), remetenteEmpresa()]);
    if (anb.cep.length !== 8 || !anb.logradouro || !anb.cidade || !anb.uf) return res.status(400).json({ ok: false, error: 'Endereco da empresa incompleto no cadastro (Empresa > Dados Empresa > endereco completo).' });
    const escolhidos = new Set<number>(Array.isArray(req.body?.itens) ? req.body.itens.map(Number) : []);
    const itens = todos.filter((_, i) => escolhidos.has(i));
    if (!itens.length) return res.status(400).json({ ok: false, error: 'Marque pelo menos um item que vai voltar.' });
    const endereco = (e: { cep: string; logradouro: string; numero: string; complemento?: string; bairro: string; cidade: string; uf: string }) => ({
      cep: dg(e.cep), logradouro: e.logradouro.slice(0, 50), numero: (e.numero || 'S/N').slice(0, 6), ...(e.complemento ? { complemento: e.complemento.slice(0, 30) } : {}), bairro: e.bairro.slice(0, 30), cidade: e.cidade.slice(0, 30), uf: e.uf,
    });
    const d = dados.destinatario;
    const doc = dados.documento;
    // data limite no horario de Brasilia, dd/MM/aaaa
    const validade = new Date(Date.now() + dias * 86400000).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric' });
    const corpo: any = {
      remetente: {
        nome: d.nome.slice(0, 50), ...(doc.length === 11 || doc.length === 14 ? { cpfCnpj: doc } : {}), email: email.slice(0, 255),
        ...(dados.telefone ? { dddCelular: dados.telefone.ddd, celular: dados.telefone.numero.slice(-9) } : {}), endereco: endereco(d),
      },
      destinatario: { nome: anb.nome.slice(0, 50), ...(anb.cnpj.length === 14 ? { cpfCnpj: anb.cnpj } : {}), endereco: endereco(anb) },
      codigoServico: SERVICO_PAC_REVERSO,
      logisticaReversa: 'S', dataValidadeLogReversa: validade, codigoObjetoIda: ida.codigoObjeto,
      pesoInformado: String(Math.max(1, Math.round(pacote.pesoKg * 1000))),
      codigoFormatoObjetoInformado: '2',
      alturaInformada: String(Math.max(2, Math.ceil(pacote.alturaCm))), larguraInformada: String(Math.max(11, Math.ceil(pacote.larguraCm))), comprimentoInformado: String(Math.max(16, Math.ceil(pacote.comprimentoCm))),
      itensDeclaracaoConteudo: itens.map((i) => ({
        conteudo: (tx(i.descricao) || 'Peca para motocicleta').slice(0, 60).padEnd(2, ' '), quantidade: String(Math.max(1, Math.round(i.quantidade))), valor: Math.max(0.01, i.valor).toFixed(2),
      })),
      cienteObjetoNaoProibido: '1',
      pedidoExternoOrigem: tx(dados.pedidoNum).slice(0, 25), canalExternoOrigem: 'SISTEMAANB',
    };
    const r = await criarPrePostagemComEtiqueta(corpo);
    const avisos: string[] = [];
    await salvarPrePostagem({ pedidoId, pedidoNum: ida.pedidoNum, servico: 'PAC', preco: null, idPrePostagem: r.id, codigoObjeto: r.codigoObjeto, pdf: r.pdf, tipo: 'reversa', idaId: ida.id, validade })
      .catch((e: any) => avisos.push(`A reversa foi criada, mas nao consegui registrar no sistema (${e?.message || e}). Guarde o PDF e o codigo do objeto.`));
    // mesma regra da ida: sem etiqueta, cancela para nao ficar solta no contrato
    if (!r.pdf) {
      const cancelou = await cancelarPorCodigo(r.id).then(() => true).catch(() => false);
      const objeto = `objeto ${r.codigoObjeto || '?'}, pre-postagem ${r.id}`;
      if (cancelou) return res.status(502).json({ ok: false, error: `Os Correios nao liberaram a etiqueta da reversa (${r.erroEtiqueta}). Ela foi cancelada automaticamente (${objeto}).` });
      avisos.push(`Os Correios nao liberaram a etiqueta (${r.erroEtiqueta}) e nao consegui cancelar (${objeto}). Use Reimprimir em alguns minutos, ou cancele na lista.`);
    }
    res.json({ ok: true, pedidoNum: ida.pedidoNum, codigoObjeto: r.codigoObjeto, validade, pdfBase64: r.pdf ? r.pdf.toString('base64') : null, avisos });
  } catch (e: any) { res.status(502).json({ ok: false, error: String(e?.message || e) }); }
});
