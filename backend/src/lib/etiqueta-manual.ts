// Etiqueta de pedido MANUAL do Bling (balcao/OLX): junta pedido, nota fiscal e remetente e manda desenhar (etiqueta-manual-pdf.ts).
// Se o frete foi comprado no Melhor Envio, a pagina 1 e' a etiqueta deles; senao, a nossa de enderecamento.
// Endereco do destinatario: entrega do pedido -> destinatario da NF -> cadastro do contato no Bling.
import { prisma } from './prisma';
import { getConfiguracaoGeral } from './configuracoes-gerais';
import { acharEnvioME, acharEnvioMEPorCliente, arquivoEtiquetaME, conectadoME } from './melhorenvio';
import { DadosNota, Endereco, formatarCep, gerarPdfEtiquetaManual, linhasRemetente } from './etiqueta-manual-pdf';

const txt = (v: any) => String(v ?? '').trim();
const digitos = (v: any) => txt(v).replace(/\D/g, '');

const entidades = (v: string) => v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const bloco = (xml: string, tag: string) => new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1] || '';
const campo = (xml: string, tag: string) => entidades(bloco(xml, tag).trim());
const dataBr = (v: string) => { const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2}:\d{2}))?/.exec(txt(v)); return m ? `${m[3]}/${m[2]}/${m[1]}${m[4] ? ` ${m[4]}` : ''}` : txt(v); };

const completo = (e: Endereco) => !!(e.logradouro && e.cidade && e.uf && digitos(e.cep).length === 8);
const enderecoJson = (nome: string, a: any): Endereco => ({
  nome, logradouro: txt(a?.endereco), numero: txt(a?.numero), complemento: txt(a?.complemento), bairro: txt(a?.bairro),
  cidade: txt(a?.municipio), uf: txt(a?.uf), cep: txt(a?.cep),
});
const enderecoXml = (nome: string, x: string): Endereco => ({
  nome, logradouro: campo(x, 'xLgr'), numero: campo(x, 'nro'), complemento: campo(x, 'xCpl'), bairro: campo(x, 'xBairro'),
  cidade: campo(x, 'xMun'), uf: campo(x, 'UF'), cep: campo(x, 'CEP'),
});

const linhasEnderecoDest = (e: Endereco) => [
  [[e.logradouro, e.numero].filter(Boolean).join(', '), e.complemento, e.bairro].filter(Boolean).join(' - '),
  [e.cep ? formatarCep(e.cep) : '', e.cidade].filter(Boolean).join(' - '),
];

// JPEG da etiqueta sem as margens brancas, para ocupar a pagina 100x150 inteira.
async function aparar(imagem: Buffer): Promise<Buffer> {
  try {
    const lib: any = await import('jimp');
    const Jimp = lib?.Jimp || lib?.default?.Jimp || lib?.default || lib;
    const img = Jimp.fromBuffer ? await Jimp.fromBuffer(imagem) : await Jimp.read(imagem);
    img.autocrop();
    return img.getBuffer ? await img.getBuffer('image/jpeg') : await img.getBufferAsync('image/jpeg');
  } catch { return imagem; }
}

// Arquivo do envio: jpeg (cabe na 100x150); se nao vier, o PDF original.
async function baixarDoMelhorEnvio(id: string) {
  const nada = { imagem: null as Buffer | null, pdf: null as Buffer | null };
  try {
    const arquivo = await arquivoEtiquetaME(id, 'jpeg');
    if (arquivo.subarray(0, 4).toString('latin1') === '%PDF') return { ...nada, pdf: arquivo };
    return { ...nada, imagem: await aparar(arquivo) };
  } catch {
    return { ...nada, pdf: await arquivoEtiquetaME(id, 'pdf') };
  }
}

// Melhor Envio achado so com nome/CEP/data do pedido gravados aqui (null = nao achou la); o Bling so entra para a DANFE.
export async function etiquetaSoMelhorEnvio(pedidoId: string, pedidoNum: string, avisos: string[], xmlNota?: string) {
  try {
    if (!(await conectadoME())) return null;
    const [p] = await prisma.$queryRawUnsafe<Array<{ clienteNome: string | null; entregaCep: string | null; data: string | null }>>(
      `SELECT "clienteNome", "entregaCep", "data"::text AS data FROM "BlingPedido" WHERE "id" = $1::bigint`, pedidoId,
    );
    if (!p) return null;
    const envio = await acharEnvioMEPorCliente({ nome: txt(p.clienteNome), cep: txt(p.entregaCep), desde: txt(p.data) });
    if (!envio) return null;
    const arq = await baixarDoMelhorEnvio(String(envio.id));
    const { nota, motivo } = xmlNota ? await lerNotaXml(pedidoId, xmlNota) : await notaDoBling(pedidoId, avisos);
    const faltaNota = nota ? '' : motivo;
    const vazio = { nome: '', logradouro: '', numero: '', complemento: '', bairro: '', cidade: '', uf: '', cep: '' };
    const dados = { pedidoNum, remetente: { nome: '', linhas: [] }, destinatario: vazio, nota };
    if (arq.pdf) {
      const pdfs = [{ nome: pedidoNum, pdf: arq.pdf }];
      if (nota) pdfs.push({ nome: `${pedidoNum}-danfe`, pdf: await gerarPdfEtiquetaManual({ ...dados, somenteDanfe: true }) });
      return { pdfs, faltaNota };
    }
    const pdf = await gerarPdfEtiquetaManual({ ...dados, imagemEtiqueta: arq.imagem });
    return { pdfs: [{ nome: pedidoNum, pdf }], faltaNota };
  } catch (e: any) {
    if (xmlNota && /XML/.test(String(e?.message))) throw e; // XML errado volta para a tela
    avisos.push(`Pedido ${pedidoNum}: Melhor Envio - ${e?.message || e}`);
    return null;
  }
}

// DANFE simplificada (100x150) do pedido, para ir junto da etiqueta dos Correios; null se nao houver nota autorizada
export async function danfeSimplificadaPdf(pedidoId: string, pedidoNum: string, avisos: string[]): Promise<Buffer | null> {
  const { nota } = await notaDoBling(pedidoId, avisos);
  if (!nota) return null;
  const vazio = { nome: '', logradouro: '', numero: '', complemento: '', bairro: '', cidade: '', uf: '', cep: '' };
  return gerarPdfEtiquetaManual({ pedidoNum, remetente: { nome: '', linhas: [] }, destinatario: vazio, nota, somenteDanfe: true });
}

// Etiqueta comprada no Melhor Envio para este pedido (jpeg; se nao vier, o PDF original). Falha aqui nunca impede a nossa etiqueta.
async function etiquetaDoMelhorEnvio(p: { chave?: string; nfNumero?: string; documento?: string; cep?: string }, pedidoNum: string, avisos: string[]) {
  const nada = { imagem: null as Buffer | null, pdf: null as Buffer | null };
  try {
    if (!(await conectadoME())) return nada;
    const envio = await acharEnvioME(p);
    if (!envio) return nada; // sem frete comprado la: sai a nossa etiqueta, sem mensagem
    return await baixarDoMelhorEnvio(String(envio.id));
  } catch (e: any) {
    avisos.push(`Pedido ${pedidoNum}: Melhor Envio - ${e?.message || e} (se a etiqueta ainda nao foi gerada, gere no site). Saiu a nossa etiqueta.`);
    return nada;
  }
}

// Nota fiscal do pedido: so vale autorizada (com protocolo no XML, ou situacao Autorizada/DANFE emitida no Bling).
async function lerNota(blingReq: (p: string) => Promise<any>, nfId: number, avisos: string[]) {
  const nf: any = (await blingReq(`/nfe/${nfId}`))?.data;
  if (!nf) return null;
  const situacao = Number(nf.situacao?.id ?? nf.situacao ?? 0);
  let xml = '';
  const link = txt(nf.xml);
  if (link.startsWith('<')) xml = link;
  else if (/^https:\/\//i.test(link)) {
    try { xml = await (await fetch(link, { signal: AbortSignal.timeout(20000) })).text(); }
    catch (e: any) { avisos.push(`Nao consegui baixar o XML da NF ${txt(nf.numero)}: ${e?.message || e}`); }
  }
  const prot = bloco(xml, 'infProt');
  const autorizada = (campo(prot, 'cStat') === '100' || campo(prot, 'cStat') === '150' || situacao === 5 || situacao === 6) && situacao !== 2;
  const chave = digitos(nf.chaveAcesso) || digitos(campo(prot, 'chNFe'));
  if (!autorizada || chave.length !== 44) return { nota: null as DadosNota | null, xml: '', nf, motivo: `NF ${txt(nf.numero) || nfId} ainda nao autorizada` };

  return { nota: (await montarNota(nf, xml, chave, nfId)) as DadosNota | null, xml, nf, motivo: '' };
}

async function montarNota(nf: any, xml: string, chave: string, nfId: number): Promise<DadosNota> {
  const prot = bloco(xml, 'infProt');
  const emit = bloco(xml, 'emit');
  const dest = bloco(xml, 'dest');
  const geral: any = await getConfiguracaoGeral();
  const anexos: any = geral.empresaAnexos || {};
  const nota: DadosNota = {
    numero: String(Number(txt(nf.numero)) || txt(nf.numero)),
    serie: txt(nf.serie) || campo(bloco(xml, 'ide'), 'serie') || '1',
    emissao: dataBr(campo(bloco(xml, 'ide'), 'dhEmi') || txt(nf.dataEmissao)).slice(0, 10),
    chave,
    protocolo: campo(prot, 'nProt'),
    protocoloData: dataBr(campo(prot, 'dhRecbto')),
    emitNome: campo(emit, 'xNome') || txt(geral.empresaRazaoSocial),
    emitCnpj: campo(emit, 'CNPJ') || digitos(geral.empresaCnpj),
    emitIe: campo(emit, 'IE') || txt(anexos?.__dadosEmpresa?.inscricaoEstadual),
    emitUf: campo(bloco(emit, 'enderEmit'), 'UF'),
    destNome: campo(dest, 'xNome') || txt(nf.contato?.nome),
    destUf: campo(bloco(dest, 'enderDest'), 'UF') || txt(nf.contato?.endereco?.uf),
    destDoc: campo(dest, 'CNPJ') || campo(dest, 'CPF') || digitos(nf.contato?.numeroDocumento),
    destIe: campo(dest, 'IE') || txt(nf.contato?.ie),
    destEndereco: linhasEnderecoDest(bloco(dest, 'enderDest') ? enderecoXml('', bloco(dest, 'enderDest')) : enderecoJson('', nf.contato?.endereco)),
    valor: Number(campo(bloco(xml, 'ICMSTot'), 'vNF') || nf.valorNota) || null,
    operacao: campo(bloco(xml, 'ide'), 'tpNF') || '1',
  };
  return nota;
}

// XML importado na tela (quando o Bling nao entrega a nota): precisa ser NF-e autorizada e do cliente deste pedido.
async function lerNotaXml(pedidoId: string, xml: string) {
  const prot = bloco(xml, 'infProt');
  const chave = digitos(campo(prot, 'chNFe'));
  if (chave.length !== 44 || !['100', '150'].includes(campo(prot, 'cStat'))) throw new Error('o arquivo nao e o XML de uma NF-e autorizada');
  const dest = bloco(xml, 'dest');
  const [p] = await prisma.$queryRawUnsafe<Array<{ clienteNome: string | null; entregaCep: string | null }>>(
    `SELECT "clienteNome", "entregaCep" FROM "BlingPedido" WHERE "id" = $1::bigint`, pedidoId,
  );
  const primeiro = (v: any) => txt(v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/\s+/)[0];
  const cepXml = digitos(campo(bloco(dest, 'enderDest'), 'CEP'));
  const outroCep = digitos(p?.entregaCep).length === 8 && cepXml !== digitos(p?.entregaCep);
  const outroNome = !!txt(p?.clienteNome) && primeiro(campo(dest, 'xNome')) !== primeiro(p?.clienteNome);
  if (outroCep && outroNome) throw new Error(`esse XML e de outro cliente (${campo(dest, 'xNome')})`);
  return { nota: (await montarNota({}, xml, chave, 0)) as DadosNota | null, xml, nf: null as any, motivo: '' };
}

// Nota do pedido direto do Bling; sem ela volta o motivo.
export async function notaDoBling(pedidoId: string, avisos: string[]): Promise<{ nota: DadosNota | null; motivo: string }> {
  try {
    const { blingReq } = await import('../routes/bling');
    const pedido: any = (await blingReq(`/pedidos/vendas/${pedidoId}`) as any)?.data;
    const nfId = Math.max(0, Number(pedido?.notaFiscal?.id || 0));
    if (!nfId) return { nota: null, motivo: 'pedido sem nota fiscal vinculada no Bling' };
    const lida = await lerNota(blingReq as any, nfId, avisos);
    return { nota: lida?.nota || null, motivo: lida?.nota ? '' : lida?.motivo || 'nota fiscal nao lida' };
  } catch (e: any) {
    return { nota: null, motivo: `erro no Bling: ${txt(e?.message || e).slice(0, 120)}` };
  }
}

// Remetente: o endereco do cadastro da empresa (quando tem CEP); senao o endereco do emitente da NF.
async function lerRemetente(xml: string) {
  const geral: any = await getConfiguracaoGeral();
  const emit = bloco(xml, 'emit');
  const nome = txt(geral.empresaRazaoSocial) || campo(emit, 'xNome') || 'ANB PARTS LTDA';
  const cadastro = txt(geral.empresaEnderecoCompleto);
  if (/\d{5}-?\s?\d{3}/.test(cadastro)) return { nome, linhas: linhasRemetente(cadastro) };
  const e = enderecoXml(nome, bloco(emit, 'enderEmit'));
  if (completo(e)) {
    return { nome, linhas: [[e.logradouro, e.numero, e.complemento].filter(Boolean).join(', '), e.bairro, `${e.cidade} - ${e.uf}  CEP ${formatarCep(e.cep)}`] };
  }
  return { nome, linhas: linhasRemetente(cadastro) };
}

export async function etiquetaPedidoManual(pedidoId: string, pedidoNumLocal: string, xmlNota?: string) {
  const { blingReq } = await import('../routes/bling');
  const avisos: string[] = [];
  let pedido: any;
  try { pedido = (await blingReq(`/pedidos/vendas/${pedidoId}`) as any)?.data; }
  catch (e: any) { throw new Error(`nao consegui ler o pedido no Bling (id ${pedidoId}): ${e?.message || e}`); }
  if (!pedido?.id) throw new Error('Pedido nao encontrado no Bling.');
  const pedidoNum = txt(pedido.numero) || pedidoNumLocal;

  const nfId = Math.max(0, Number(pedido.notaFiscal?.id || 0)); // o Bling manda -1 quando nao ha nota
  // falha na nota nao impede a etiqueta (o Melhor Envio ainda e' achado pelo documento/CEP do cliente)
  let lida: Awaited<ReturnType<typeof lerNota>> = null;
  if (xmlNota) lida = await lerNotaXml(pedidoId, xmlNota);
  else if (nfId) {
    try { lida = await lerNota(blingReq as any, nfId, avisos); }
    catch (e: any) { avisos.push(`Pedido ${pedidoNum}: nao consegui ler a nota fiscal no Bling (id ${nfId}): ${e?.message || e}`); }
  }
  const nota = lida?.nota || null;
  if (!nota) avisos.push(`Pedido ${pedidoNum}: ${lida?.motivo || (nfId ? 'nota fiscal nao lida' : 'sem nota fiscal')} - saiu so a etiqueta de endereco (sem nota, os Correios exigem a DC-e).`);
  else if (!nota.protocolo) avisos.push(`Pedido ${pedidoNum}: a DANFE saiu sem o protocolo de autorizacao (XML indisponivel).`);

  const nome = txt(pedido.transporte?.etiqueta?.nome) || txt(pedido.contato?.nome) || nota?.destNome || '';
  let destinatario = enderecoJson(nome, pedido.transporte?.etiqueta);
  if (!completo(destinatario) && lida?.xml) destinatario = enderecoXml(nome, bloco(bloco(lida.xml, 'dest'), 'enderDest'));
  if (!completo(destinatario) && lida?.nf) destinatario = enderecoJson(nome, lida.nf.contato?.endereco);
  if (!completo(destinatario) && pedido.contato?.id) {
    try {
      const c: any = (await blingReq(`/contatos/${pedido.contato.id}`) as any)?.data;
      destinatario = enderecoJson(nome, c?.endereco?.geral || c?.endereco);
    } catch (e: any) { avisos.push(`Pedido ${pedidoNum}: nao consegui ler o cadastro do cliente no Bling (${e?.message || e}).`); }
  }
  const me = await etiquetaDoMelhorEnvio({
    chave: nota?.chave, nfNumero: nota?.numero, documento: nota?.destDoc || txt(pedido.contato?.numeroDocumento), cep: destinatario.cep,
  }, pedidoNum, avisos);
  if (!me.imagem && !me.pdf && !completo(destinatario)) throw new Error('Pedido sem endereco completo do cliente (preencha o endereco de entrega no Bling).');

  const dados = { pedidoNum, remetente: await lerRemetente(lida?.xml || ''), destinatario, nota };
  const faltaNota = nota ? '' : lida?.motivo || (nfId ? 'erro ao ler a nota fiscal no Bling' : 'pedido sem nota fiscal vinculada no Bling');
  // etiqueta do Melhor Envio so em PDF: vai como veio, e a DANFE em um arquivo separado
  if (me.pdf) {
    const pdfs = [{ nome: pedidoNum, pdf: me.pdf }];
    if (nota) pdfs.push({ nome: `${pedidoNum}-danfe`, pdf: await gerarPdfEtiquetaManual({ ...dados, somenteDanfe: true }) });
    return { pdfs, pedidoNum, avisos, faltaNota };
  }
  const pdf = await gerarPdfEtiquetaManual({ ...dados, imagemEtiqueta: me.imagem });
  return { pdfs: [{ nome: pedidoNum, pdf }], pedidoNum, avisos, faltaNota };
}

// Dados do pedido para a pre-postagem dos Correios: destinatario (entrega -> NF -> cadastro do contato) e chave da NF-e (se houver).
export async function dadosPostagemDoPedido(pedidoId: string, avisos: string[], aceitarIncompleto = false) {
  const { blingReq } = await import('../routes/bling');
  let pedido: any;
  try { pedido = (await blingReq(`/pedidos/vendas/${pedidoId}`) as any)?.data; }
  catch (e: any) { throw new Error(`nao consegui ler o pedido no Bling (id ${pedidoId}): ${e?.message || e}`); }
  if (!pedido?.id) throw new Error('Pedido nao encontrado no Bling.');
  const nfId = Math.max(0, Number(pedido.notaFiscal?.id || 0));
  let lida: Awaited<ReturnType<typeof lerNota>> = null;
  if (nfId) {
    try { lida = await lerNota(blingReq as any, nfId, avisos); }
    catch (e: any) { avisos.push(`nao consegui ler a nota fiscal no Bling (id ${nfId}): ${e?.message || e}`); }
  }
  const nome = txt(pedido.transporte?.etiqueta?.nome) || txt(pedido.contato?.nome) || lida?.nota?.destNome || '';
  let destinatario = enderecoJson(nome, pedido.transporte?.etiqueta);
  if (!completo(destinatario) && lida?.xml) destinatario = enderecoXml(nome, bloco(bloco(lida.xml, 'dest'), 'enderDest'));
  if (!completo(destinatario) && lida?.nf) destinatario = enderecoJson(nome, lida.nf.contato?.endereco);
  let contato: any = null;
  if (pedido.contato?.id) {
    try { contato = (await blingReq(`/contatos/${pedido.contato.id}`) as any)?.data; } catch { /* segue sem o cadastro do contato */ }
  }
  if (!completo(destinatario) && contato) destinatario = enderecoJson(nome, contato?.endereco?.geral || contato?.endereco);
  // na conferencia da etiqueta o endereco pode vir incompleto: o usuario preenche na tela
  if (!aceitarIncompleto && !completo(destinatario)) throw new Error('Pedido sem endereco completo do cliente (preencha o endereco de entrega no Bling).');
  const bruto = digitos(contato?.celular || contato?.telefone);
  const fone = bruto.length > 11 ? bruto.replace(/^55/, '') : bruto; // tira o DDI
  return {
    pedidoNum: txt(pedido.numero), destinatario,
    documento: digitos(lida?.nota?.destDoc || pedido.contato?.numeroDocumento || contato?.numeroDocumento),
    email: txt(contato?.email), telefone: fone.length >= 10 ? { ddd: fone.slice(0, 2), numero: fone.slice(2) } : null,
    chaveNFe: digitos(lida?.nota?.chave), numeroNF: txt(lida?.nota?.numero),
  };
}
