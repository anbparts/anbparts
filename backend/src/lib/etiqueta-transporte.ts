// Etiqueta de transporte (impressora termica 100x150 mm) — por enquanto SHOPEE.
// Fluxo da Shopee (v2.logistics): get_shipping_document_parameter -> create_shipping_document -> get_shipping_document_result
// (espera ficar READY) -> download_shipping_document. O arquivo baixado pode vir como PDF, ZPL (texto) ou ZIP; tudo vira PDF 100x150.
// O ZPL da Shopee e' um bitmap inteiro (~DGR + ^XG): decodificamos o bitmap e desenhamos numa pagina 100x150 mm, no mesmo
// formato da etiqueta do Mercado Livre (PDF 100x150).
import zlib from 'zlib';
import PDFDocument from 'pdfkit';
import { shopeeReq, shopeeReqArquivo } from './shopee-api';
import { registrarEtiquetaTransporte } from './etiqueta-transporte-log';
import { mercadoLivreReq, mercadoLivreReqArquivo } from './mercado-livre';
import { magaluReqBruto } from './magalu-api';

const MM = (mm: number) => mm * (72 / 25.4);
const PAGE_W = MM(100);
const PAGE_H = MM(150);

// ---------- ZPL (~DGR) -> PNG ----------
function crc32(buf: Buffer) {
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    let c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(tipo: string, dados: Buffer) {
  const len = Buffer.alloc(4); len.writeUInt32BE(dados.length);
  const td = Buffer.concat([Buffer.from(tipo, 'latin1'), dados]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
// bitmap 1 bit (bit 1 = preto na ZPL) -> PNG 1 bit em escala de cinza (0 = preto)
// Ampliado em ESCALA x (vizinho mais proximo): cada pixel da ZPL vira ESCALA x ESCALA pixels. Nao cria detalhe novo,
// mas evita que o leitor de PDF suavize/borre os pixels (bordas das letras e dos QR ficam nitidas ao dar zoom/imprimir).
const ESCALA = 4;
function bitmapParaPng(raw: Buffer, bytesPorLinha: number, altura: number) {
  const larguraSrc = bytesPorLinha * 8;
  const larguraDst = larguraSrc * ESCALA;
  const bplDst = Math.ceil(larguraDst / 8);
  const linhas: Buffer[] = [];
  for (let y = 0; y < altura; y++) {
    const l = Buffer.alloc(bplDst + 1, 0xff); // PNG: 1 = branco; filtro 0 no primeiro byte
    l[0] = 0;
    for (let x = 0; x < larguraSrc; x++) {
      const preto = ((raw[y * bytesPorLinha + (x >> 3)] || 0) >> (7 - (x & 7))) & 1; // ZPL: 1 = preto
      if (!preto) continue;
      for (let k = 0; k < ESCALA; k++) {
        const bx = x * ESCALA + k;
        l[1 + (bx >> 3)] &= ~(0x80 >> (bx & 7));
      }
    }
    for (let k = 0; k < ESCALA; k++) linhas.push(l);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(larguraDst, 0); ihdr.writeUInt32BE(altura * ESCALA, 4); ihdr[8] = 1; ihdr[9] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(Buffer.concat(linhas))), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Extrai todos os graficos "~DGR:nome,total,bytesPorLinha,dados" (dados em :Z64:, :B64: ou hex ASCII).
export function zplParaPngs(zpl: string): Buffer[] {
  const pngs: Buffer[] = [];
  const re = /~DG[RG]?:[^,]*,(\d+),(\d+),([^~^]*)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(zpl))) {
    const total = Number(m[1]);
    const bpl = Number(m[2]);
    const dados = m[3].trim();
    let raw: Buffer | null = null;
    try {
      const z64 = /^:Z64:([A-Za-z0-9+/=\s]+?)(?::[0-9A-Fa-f]{4})?$/.exec(dados);
      const b64 = /^:B64:([A-Za-z0-9+/=\s]+?)(?::[0-9A-Fa-f]{4})?$/.exec(dados);
      if (z64) raw = zlib.inflateSync(Buffer.from(z64[1].replace(/\s+/g, ''), 'base64'));
      else if (b64) raw = Buffer.from(b64[1].replace(/\s+/g, ''), 'base64');
      else if (/^[0-9A-Fa-f\s]+$/.test(dados)) raw = Buffer.from(dados.replace(/\s+/g, ''), 'hex');
    } catch { raw = null; }
    if (!raw || !bpl || !total) continue;
    const altura = Math.floor(Math.min(total, raw.length) / bpl);
    if (altura > 0) pngs.push(bitmapParaPng(raw, bpl, altura));
  }
  return pngs;
}

// Cada PNG vira uma pagina 100x150 mm (imagem ajustada a largura, sem margens)
export function pngsParaPdf100x150(pngs: Buffer[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [PAGE_W, PAGE_H], margin: 0, autoFirstPage: false, info: { Title: 'Etiqueta de transporte' } });
    const partes: Buffer[] = [];
    doc.on('data', (c: Buffer) => partes.push(c));
    doc.on('end', () => resolve(Buffer.concat(partes)));
    doc.on('error', reject);
    for (const png of pngs) {
      doc.addPage({ size: [PAGE_W, PAGE_H], margin: 0 });
      doc.image(png, 0, 0, { fit: [PAGE_W, PAGE_H], align: 'center' });
    }
    doc.end();
  });
}

// ---------- ZIP minimo (central directory; stored e deflate) ----------
function lerZip(buf: Buffer): { nome: string; dados: Buffer }[] {
  const out: { nome: string; dados: Buffer }[] = [];
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return out;
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < total; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const metodo = buf.readUInt16LE(p + 10);
    const tamComp = buf.readUInt32LE(p + 20);
    const tamNome = buf.readUInt16LE(p + 28);
    const tamExtra = buf.readUInt16LE(p + 30);
    const tamCom = buf.readUInt16LE(p + 32);
    const offLocal = buf.readUInt32LE(p + 42);
    const nome = buf.subarray(p + 46, p + 46 + tamNome).toString('utf8');
    const lhNome = buf.readUInt16LE(offLocal + 26);
    const lhExtra = buf.readUInt16LE(offLocal + 28);
    const ini = offLocal + 30 + lhNome + lhExtra;
    const comp = buf.subarray(ini, ini + tamComp);
    try {
      const dados = metodo === 0 ? comp : metodo === 8 ? zlib.inflateRawSync(comp) : null;
      if (dados && !nome.endsWith('/')) out.push({ nome, dados });
    } catch { /* entrada ilegivel: ignora */ }
    p += 46 + tamNome + tamExtra + tamCom;
  }
  return out;
}

type Arquivo = { nome: string; dados: Buffer };
const ehPdf = (b: Buffer) => b.subarray(0, 4).toString('latin1') === '%PDF';
const ehZip = (b: Buffer) => b[0] === 0x50 && b[1] === 0x4b;
const pareceZpl = (b: Buffer) => /~DG|\^XA/.test(b.subarray(0, 4000).toString('latin1'));

export type ResultadoEtiqueta = { pdf: Buffer; formatoOrigem: 'pdf' | 'zpl'; tipoDocumento: string; avisos: string[] };

// Normaliza o que a Shopee devolveu: PDF direto | ZPL | ZIP (ZPL + declaracao de conteudo em PDF)
export async function normalizarArquivo(arquivo: Buffer, tipoDocumento: string): Promise<ResultadoEtiqueta> {
  const arquivos: Arquivo[] = ehZip(arquivo) ? lerZip(arquivo) : [{ nome: 'arquivo', dados: arquivo }];
  const zpls = arquivos.filter((a) => pareceZpl(a.dados));
  const pngs = zpls.flatMap((a) => zplParaPngs(a.dados.toString('latin1')));
  if (pngs.length) return { pdf: await pngsParaPdf100x150(pngs), formatoOrigem: 'zpl', tipoDocumento, avisos: [] };
  const pdfs = arquivos.filter((a) => ehPdf(a.dados));
  const etiqueta = pdfs.find((a) => !/declara|content/i.test(a.nome)) || pdfs[0];
  if (etiqueta) return { pdf: etiqueta.dados, formatoOrigem: 'pdf', tipoDocumento, avisos: [] };
  throw new Error('A Shopee devolveu um arquivo em formato nao reconhecido (nem PDF nem ZPL).');
}

// Chamada Shopee que nao perde o result_list quando a Shopee responde erro geral ("All failed...")
async function chamarShopee(path: string, body: any, etapa: string): Promise<any> {
  try {
    return await shopeeReq(path, { method: 'POST', body });
  } catch (e: any) {
    const p = e?.payload;
    if (p?.response?.result_list) return p;
    const lista: any[] = p?.response?.result_list || [];
    const det = lista.map((it) => it.fail_message || it.fail_error).filter(Boolean).join('; ');
    throw new Error(`${etapa}: ${e?.message || e}${det ? ` (${det})` : ''}`);
  }
}
const motivoItem = (it: any, etapa: string) => `${etapa}: ${[it.fail_error, it.fail_message].filter(Boolean).join(' - ') || 'sem detalhe da Shopee'}`;

// Codigo de rastreio do pacote (a Shopee exige no create_shipping_document de varios canais; sem ele: logistics.tracking_number_invalid)
async function rastreioShopee(ref: { order_sn: string; package_number?: string }): Promise<string> {
  try {
    const q = `order_sn=${encodeURIComponent(ref.order_sn)}${ref.package_number ? `&package_number=${encodeURIComponent(ref.package_number)}` : ''}`;
    const p: any = await shopeeReq(`/api/v2/logistics/get_tracking_number?${q}`);
    return String(p?.response?.tracking_number || p?.response?.first_mile_tracking_number || '').trim();
  } catch { return ''; }
}

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TIPO_PREFERIDO = 'THERMAL_AIR_WAYBILL';

// Passo a passo da Shopee para varios pedidos de uma vez (a propria Shopee junta as etiquetas num arquivo so)
export async function etiquetaShopee(orderSns: string[], opts?: { tipo?: string }): Promise<{ resultado: ResultadoEtiqueta | null; falhas: { orderSn: string; motivo: string }[]; ignorados: string[] }> {
  const falhas: { orderSn: string; motivo: string }[] = [];
  const sns = Array.from(new Set(orderSns.map((s) => String(s || '').trim()).filter(Boolean)));
  if (!sns.length) return { resultado: null, falhas, ignorados: [] };

  // 1) tipos de documento disponiveis por pedido
  const param: any = await chamarShopee('/api/v2/logistics/get_shipping_document_parameter', { order_list: sns.map((order_sn) => ({ order_sn })) }, 'Consulta do documento');
  const lista: any[] = param?.response?.result_list || [];
  const porTipo = new Map<string, { order_sn: string; package_number?: string }[]>();
  for (const it of lista) {
    if (it.fail_error || it.fail_message) { falhas.push({ orderSn: it.order_sn, motivo: motivoItem(it, 'Consulta do documento') }); continue; }
    const selecionaveis: string[] = it.selectable_shipping_document_type || [];
    const tipo = opts?.tipo && selecionaveis.includes(opts.tipo) ? opts.tipo
      : selecionaveis.includes(TIPO_PREFERIDO) ? TIPO_PREFERIDO
      : String(it.suggest_shipping_document_type || selecionaveis[0] || '');
    if (!tipo) { falhas.push({ orderSn: it.order_sn, motivo: 'A Shopee nao informou tipo de documento para este pedido.' }); continue; }
    const ref: { order_sn: string; package_number?: string } = { order_sn: it.order_sn };
    if (it.package_number) ref.package_number = String(it.package_number);
    porTipo.set(tipo, [...(porTipo.get(tipo) || []), ref]);
  }
  for (const sn of sns) if (!lista.some((it) => it.order_sn === sn) && !falhas.some((f) => f.orderSn === sn)) falhas.push({ orderSn: sn, motivo: 'Pedido nao encontrado na Shopee.' });
  if (!porTipo.size) return { resultado: null, falhas, ignorados: [] };

  // 2) cria, espera ficar pronto e baixa (um arquivo por tipo de documento)
  const arquivos: { buf: Buffer; tipo: string }[] = [];
  for (const [tipo, refs] of Array.from(porTipo.entries())) {
    const orderList: any[] = [];
    for (const r of refs) {
      const tracking_number = await rastreioShopee(r);
      orderList.push({ ...r, ...(tracking_number ? { tracking_number } : {}), shipping_document_type: tipo });
    }
    const criado: any = await chamarShopee('/api/v2/logistics/create_shipping_document', { order_list: orderList }, 'Criacao do documento');
    const prontos: { order_sn: string; package_number?: string }[] = [];
    for (const it of criado?.response?.result_list || []) {
      if (it.fail_error || it.fail_message) falhas.push({ orderSn: it.order_sn, motivo: motivoItem(it, 'Criacao do documento') });
    }
    const falhouSn = new Set(falhas.map((f) => f.orderSn));
    for (const r of refs) if (!falhouSn.has(r.order_sn)) prontos.push(r);
    if (!prontos.length) continue;

    let pendentes = prontos.slice();
    const liberados: typeof prontos = [];
    for (let tentativa = 0; tentativa < 12 && pendentes.length; tentativa++) {
      const res: any = await chamarShopee('/api/v2/logistics/get_shipping_document_result', { order_list: pendentes.map((r) => ({ ...r, shipping_document_type: tipo })) }, 'Resultado do documento');
      const proximos: typeof prontos = [];
      for (const it of res?.response?.result_list || []) {
        const ref = pendentes.find((r) => r.order_sn === it.order_sn);
        if (!ref) continue;
        if (it.status === 'READY') liberados.push(ref);
        else if (it.status === 'FAILED') falhas.push({ orderSn: it.order_sn, motivo: motivoItem(it, 'Geracao do documento') });
        else proximos.push(ref);
      }
      pendentes = proximos;
      if (pendentes.length) await dormir(1500);
    }
    for (const r of pendentes) falhas.push({ orderSn: r.order_sn, motivo: 'A Shopee ainda esta processando o documento. Tente de novo em instantes.' });
    if (!liberados.length) continue;

    const baixado = await shopeeReqArquivo('/api/v2/logistics/download_shipping_document', {
      shipping_document_type: tipo,
      order_list: liberados.map((r) => ({ ...r })),
    });
    arquivos.push({ buf: baixado.buffer, tipo });
  }
  if (!arquivos.length) return { resultado: null, falhas, ignorados: [] };

  // 3) tudo vira PDF 100x150. ZPL de varios arquivos junta; PDFs nao da pra juntar aqui: usa o 1o e avisa
  const normalizados: ResultadoEtiqueta[] = [];
  const refsTodas = sns;
  for (const a of arquivos) {
    const nomeBruto = ehZip(a.buf) ? 'shopee.zip' : pareceZpl(a.buf) ? 'shopee.txt' : ehPdf(a.buf) ? 'shopee.pdf' : 'shopee.bin';
    try {
      const n = await normalizarArquivo(a.buf, a.tipo);
      normalizados.push(n);
      await registrarEtiquetaTransporte({ canal: 'Shopee', referencias: refsTodas, tipoDocumento: a.tipo, formatoOrigem: n.formatoOrigem, bruto: a.buf, brutoNome: nomeBruto, pdf: n.pdf, detalhes: { parametros: lista, falhas } });
    } catch (e: any) {
      await registrarEtiquetaTransporte({ canal: 'Shopee', referencias: refsTodas, tipoDocumento: a.tipo, formatoOrigem: 'erro', bruto: a.buf, brutoNome: nomeBruto, detalhes: { erro: String(e?.message || e), parametros: lista, falhas } });
      throw e;
    }
  }
  const todosZpl = normalizados.every((n) => n.formatoOrigem === 'zpl');
  if (normalizados.length === 1) return { resultado: normalizados[0], falhas, ignorados: [] };
  if (todosZpl) {
    const pngs: Buffer[] = [];
    for (const a of arquivos) {
      const arqs = ehZip(a.buf) ? lerZip(a.buf) : [{ nome: 'x', dados: a.buf }];
      for (const f of arqs) if (pareceZpl(f.dados)) pngs.push(...zplParaPngs(f.dados.toString('latin1')));
    }
    return { resultado: { pdf: await pngsParaPdf100x150(pngs), formatoOrigem: 'zpl', tipoDocumento: 'MISTO', avisos: [] }, falhas, ignorados: [] };
  }
  const primeiro = normalizados[0];
  primeiro.avisos.push(`A Shopee devolveu ${normalizados.length} arquivos em PDF (tipos diferentes); so o primeiro foi incluido. Gere os demais em outra rodada.`);
  return { resultado: primeiro, falhas, ignorados: [] };
}

// Diagnostico: devolve a resposta CRUA da Shopee (inclusive o result_list de erro) sem gerar nada
export async function diagnosticoEtiquetaShopee(orderSn: string) {
  const sn = String(orderSn).trim();
  const resposta = (async () => {
    try { return { ok: true, resposta: await shopeeReq('/api/v2/logistics/get_shipping_document_parameter', { method: 'POST', body: { order_list: [{ order_sn: sn }] } }) }; }
    catch (e: any) { return { ok: false, erro: String(e?.message || e), resposta: e?.payload || null }; }
  })();
  // dados do pedido na Shopee (status e pacotes) ajudam a entender por que o documento nao sai
  const detalhe = (async () => {
    try { return await shopeeReq(`/api/v2/order/get_order_detail?order_sn_list=${encodeURIComponent(sn)}&response_optional_fields=order_status,package_list,shipping_carrier`); }
    catch (e: any) { return { erro: String(e?.message || e), payload: e?.payload || null }; }
  })();
  return { orderSn: sn, documento: await resposta, pedido: await detalhe };
}

// ---------- Mercado Livre ----------
// "Numero loja virtual" do pedido no Bling = id do pedido (ou do pacote/carrinho) no ML. Caminho: pedido -> envio (shipping.id)
// -> GET /shipment_labels (PDF do proprio ML, ja no formato 100x150 com a pagina da DANFE simplificada).
async function envioDoPedidoML(ref: string): Promise<{ shipmentId: string; status: string; substatus: string; porNossaConta: boolean }> {
  let pedido: any;
  try { pedido = await mercadoLivreReq(`/orders/${encodeURIComponent(ref)}`); }
  catch {
    // pode ser o id do pacote (carrinho com varios itens): pega o primeiro pedido do pacote
    const pack: any = await mercadoLivreReq(`/packs/${encodeURIComponent(ref)}`);
    const oid = pack?.orders?.[0]?.id;
    if (!oid) throw new Error('pedido/pacote nao encontrado no Mercado Livre');
    pedido = await mercadoLivreReq(`/orders/${oid}`);
  }
  if (String(pedido?.status || '') === 'cancelled') throw new Error('pedido cancelado no Mercado Livre');
  const shipmentId = String(pedido?.shipping?.id || '').trim();
  if (!shipmentId) return { shipmentId: '', status: '', substatus: '', porNossaConta: true }; // combinar com o comprador
  const envio: any = await mercadoLivreReq(`/shipments/${shipmentId}`);
  // me2 = Mercado Envios (etiqueta do ML). me1 / custom / not_specified = o frete e' por nossa conta.
  const modo = String(envio?.mode || envio?.logistic?.mode || '').toLowerCase();
  return { shipmentId, status: String(envio?.status || ''), substatus: String(envio?.substatus || ''), porNossaConta: !!modo && modo !== 'me2' };
}

const baixarEtiquetasML = (ids: string[]) =>
  mercadoLivreReqArquivo(`/shipment_labels?shipment_ids=${ids.map(encodeURIComponent).join(',')}&response_type=pdf`);

// refs: ids dos pedidos no ML (numeroLoja do Bling). Devolve UM PDF com todas as etiquetas (o ML junta no mesmo arquivo).
// porNossaConta: pedidos do ML em que o frete e' nosso; quem chama gera a etiqueta como a do pedido manual.
export async function etiquetaMercadoLivre(refs: string[]): Promise<{ resultado: ResultadoEtiqueta | null; falhas: { orderSn: string; motivo: string }[]; porNossaConta: string[] }> {
  const porNossaConta: string[] = [];
  const falhas: { orderSn: string; motivo: string }[] = [];
  const avisos: string[] = [];
  const envios = new Map<string, string>(); // shipmentId -> ref
  for (const ref of refs) {
    try {
      const e = await envioDoPedidoML(ref);
      if (e.porNossaConta) { porNossaConta.push(ref); continue; }
      if (e.status !== 'ready_to_ship') {
        // ainda assim tenta: algumas etiquetas ja impressas continuam disponiveis em handling/shipped; o ML diz se nao der
        avisos.push(`Pedido ${ref}: envio ${e.status}${e.substatus ? '/' + e.substatus : ''} (o ML so libera etiqueta nova em ready_to_ship).`);
      }
      envios.set(e.shipmentId, ref);
    } catch (e: any) { falhas.push({ orderSn: ref, motivo: String(e?.message || e) }); }
  }
  if (!envios.size) return { resultado: null, falhas, porNossaConta };

  let ids = Array.from(envios.keys());
  let arq: { buffer: Buffer; contentType: string } | null = null;
  try { arq = await baixarEtiquetasML(ids); }
  catch (e: any) {
    if (ids.length === 1) { falhas.push({ orderSn: envios.get(ids[0])!, motivo: `Etiqueta ML: ${e?.message || e}` }); return { resultado: null, falhas, porNossaConta }; }
    // varios: descobre qual envio nao tem etiqueta e refaz com os demais
    const bons: string[] = [];
    for (const id of ids) {
      try { await baixarEtiquetasML([id]); bons.push(id); }
      catch (e2: any) { falhas.push({ orderSn: envios.get(id)!, motivo: `Etiqueta ML: ${e2?.message || e2}` }); }
    }
    if (!bons.length) return { resultado: null, falhas, porNossaConta };
    ids = bons;
    arq = await baixarEtiquetasML(ids);
  }
  if (!arq || !ehPdf(arq.buffer)) {
    falhas.push(...ids.map((id) => ({ orderSn: envios.get(id)!, motivo: 'O Mercado Livre devolveu um arquivo que nao e PDF.' })));
    return { resultado: null, falhas, porNossaConta };
  }
  await registrarEtiquetaTransporte({ canal: 'Mercado Livre', referencias: Array.from(envios.values()), tipoDocumento: 'ML_PDF', formatoOrigem: 'pdf', bruto: arq.buffer, brutoNome: 'ml.pdf', pdf: arq.buffer, detalhes: { envios: Array.from(envios.entries()), avisos, falhas } });
  return { resultado: { pdf: arq.buffer, formatoOrigem: 'pdf', tipoDocumento: 'ML_PDF', avisos }, falhas, porNossaConta };
}

// ---------- Magalu ----------
// POST /seller/v1/logistics/shipping-labels { channel, deliveries:[{id, branch}], label:{format,type} } -> link assinado do arquivo.
// Pede PDF "summary" (etiqueta + DANFE resumida): volta uma folha A4 com as duas lado a lado; o frontend recorta em 2 paginas 100x150.
async function magaluJson(path: string, init?: { method?: string; body?: any }): Promise<any> {
  const r = await magaluReqBruto(path, init);
  const texto = r.buffer.toString('utf8');
  if (r.status < 200 || r.status >= 300) throw new Error(`Magalu ${r.status}: ${texto.slice(0, 600)}`);
  return JSON.parse(texto);
}

const acharLink = (v: any): string => {
  if (!v || typeof v !== 'object') return '';
  if (typeof v.signed_url === 'string') return v.signed_url;
  for (const x of Object.values(v)) { const url = acharLink(x); if (url) return url; }
  return '';
};

export async function etiquetaMagalu(codigoPedido: string): Promise<{ pdf: Buffer }> {
  const pedido = await magaluJson(`/seller/v1/orders/${encodeURIComponent(codigoPedido)}`);
  const entregas = (Array.isArray(pedido?.deliveries) ? pedido.deliveries : []).filter((d: any) => d?.id && !/cancel/i.test(String(d.status || '')));
  if (!pedido?.channel?.id || !entregas.length) throw new Error('pedido sem entrega disponivel no Magalu');

  const corpo = {
    channel: { id: pedido.channel.id },
    deliveries: entregas.map((d: any) => ({
      id: d.id,
      ...(d.branch?.external_id ? { branch: { external_id: String(d.branch.external_id), name: String(d.branch.name || '') } } : {}),
    })),
    label: { format: 'pdf', type: 'summary' },
  };
  // A resposta pode ser um REDIRECIONAMENTO para o arquivo no storage: nao deixa o fetch reenviar o POST pra la, pega o endereco e baixa com GET.
  const r = await magaluReqBruto('/seller/v1/logistics/shipping-labels', { method: 'POST', body: corpo, redirect: 'manual' });
  const texto = r.buffer.toString('utf8');
  let link = r.status >= 300 && r.status < 400 ? r.location : '';
  let bruto: Buffer | null = null;
  if (!link && r.status >= 200 && r.status < 300) {
    if (ehPdf(r.buffer) || ehZip(r.buffer)) bruto = r.buffer;
    else {
      try { link = acharLink(JSON.parse(texto)); } catch { /* nao e JSON */ }
    }
  }
  if (!bruto) {
    if (!link) throw new Error(`Magalu ${r.status} ao gerar a etiqueta: ${texto.slice(0, 600)}`);
    const arquivo = await fetch(link);
    if (!arquivo.ok) {
      const detalhe = (await arquivo.text().catch(() => '')).slice(0, 400);
      throw new Error(`nao consegui baixar a etiqueta (gerar: ${r.status}; baixar: ${arquivo.status} em ${link.split('?')[0]}) ${detalhe}`);
    }
    bruto = Buffer.from(await arquivo.arrayBuffer());
  }
  const arquivos: Arquivo[] = ehZip(bruto) ? lerZip(bruto) : [{ nome: 'magalu.pdf', dados: bruto }];
  const pdf = arquivos.find((a) => ehPdf(a.dados))?.dados;
  await registrarEtiquetaTransporte({ canal: 'Magalu', referencias: entregas.map((d: any) => String(d.id)), tipoDocumento: 'MAGALU_PDF', formatoOrigem: 'pdf', bruto, brutoNome: ehZip(bruto) ? 'magalu.zip' : 'magalu.pdf', pdf: pdf || bruto, detalhes: { pedido: codigoPedido } });
  if (!pdf) throw new Error('o arquivo devolvido pelo Magalu nao e um PDF');
  return { pdf };
}
