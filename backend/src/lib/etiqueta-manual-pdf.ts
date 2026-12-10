// Desenho (PDF 100x150 mm) da etiqueta de pedido manual: pagina 1 = enderecamento (postagem nos Correios),
// pagina 2 = DANFE simplificada no modelo do Melhor Envio (sem os produtos). So desenha: os dados vem de etiqueta-manual.ts.
import PDFDocument from 'pdfkit';
const bwipjs: any = require('bwip-js');

const MM = (mm: number) => mm * (72 / 25.4);
const PAGE_W = MM(100);
const PAGE_H = MM(150);
const M = MM(4); // margem
const LARG = PAGE_W - M * 2;
const NORMAL = 'Helvetica';
const FORTE = 'Helvetica-Bold';

export type Endereco = { nome: string; logradouro: string; numero: string; complemento: string; bairro: string; cidade: string; uf: string; cep: string };
export type DadosNota = {
  numero: string; serie: string; emissao: string; chave: string; protocolo: string; protocoloData: string;
  emitNome: string; emitCnpj: string; emitIe: string; emitUf: string; destNome: string; destUf: string; destDoc: string; destIe: string; destEndereco: string[]; valor: number | null; operacao: string;
};
export type DadosEtiquetaManual = {
  pedidoNum: string;
  remetente: { nome: string; linhas: string[] };
  destinatario: Endereco;
  nota: DadosNota | null;
  imagemEtiqueta?: Buffer | null; // etiqueta pronta (Melhor Envio): substitui a nossa pagina de endereco
  somenteDanfe?: boolean;
};

export const formatarCep = (v: string) => { const d = String(v || '').replace(/\D/g, ''); return d.length === 8 ? `${d.slice(0, 5)}-${d.slice(5)}` : String(v || ''); };

// Code128 desenhado em vetor, com cada modulo num multiplo inteiro do ponto da impressora (203 dpi = 0,125 mm) para o leitor nao falhar.
function codigoDeBarras(doc: any, texto: string, y: number, altura: number, larguraMax: number, esquerda?: number) {
  const sbs: number[] = bwipjs.raw({ bcid: 'code128', text: texto })[0].sbs;
  const modulos = sbs.reduce((a, b) => a + b, 0);
  const ponto = MM(0.125);
  const pontos = Math.max(1, Math.min(4, Math.floor(larguraMax / (modulos * ponto))));
  const modulo = pontos * ponto;
  let x = esquerda ?? (PAGE_W - modulos * modulo) / 2;
  sbs.forEach((w, i) => {
    if (i % 2 === 0) doc.rect(x, y, w * modulo, altura).fill('#000');
    x += w * modulo;
  });
}

const linha = (doc: any, y: number) => doc.moveTo(M, y).lineTo(M + LARG, y).lineWidth(0.8).stroke('#000');
const moldura = (doc: any) => doc.rect(M, M, LARG, PAGE_H - M * 2).lineWidth(0.8).stroke('#000');

// escreve e devolve o y logo abaixo do texto
function escrever(doc: any, texto: string, x: number, y: number, o: { tam: number; forte?: boolean; largura?: number; alinhar?: string; cor?: string }) {
  doc.font(o.forte ? FORTE : NORMAL).fontSize(o.tam).fillColor(o.cor || '#000');
  const opts = { width: o.largura ?? LARG - MM(6), align: o.alinhar || 'left', lineGap: 1 };
  doc.text(texto, x, y, opts);
  return doc.y;
}

// Endereco da empresa digitado em varias linhas ("Bairro: x", "CEP: y"): tira os rotulos e junta em 2 linhas.
export function linhasRemetente(texto: string): string[] {
  const partes = String(texto || '').split(/\r?\n/).map((l) => {
    const t = l.trim();
    const cep = /^cep\s*:?\s*(.+)$/i.exec(t);
    return cep ? `CEP ${formatarCep(cep[1])}` : t.replace(/^(endere[cç]o|bair{1,2}o|cidade\s*\/\s*estado|cidade)\s*:\s*/i, '');
  }).filter(Boolean);
  return partes.length > 1 ? [partes[0], partes.slice(1).join(' - ')] : partes;
}

// nome digitado todo em minusculas sai com iniciais maiusculas
const nomeProprio = (v: string) => (v === v.toLowerCase() ? v.split(' ').map((w, i) => (i && /^(da|de|do|das|dos|e)$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ') : v);

function paginaEndereco(doc: any, d: DadosEtiquetaManual) {
  moldura(doc);
  const x = M + MM(5);
  const largura = LARG - MM(10);

  // topo: transportadora, pedido e NF
  escrever(doc, 'CORREIOS', x, M + MM(5), { tam: 14, forte: true, largura });
  escrever(doc, `Pedido ${d.pedidoNum}`, x, M + MM(3.6), { tam: 10, forte: true, largura, alinhar: 'right' });
  if (d.nota) escrever(doc, `NF ${d.nota.numero}`, x, M + MM(8.2), { tam: 9, largura, alinhar: 'right' });
  linha(doc, M + MM(15));

  // destinatario
  const p = d.destinatario;
  let y = escrever(doc, 'DESTINATÁRIO', x, M + MM(20), { tam: 8, forte: true, largura }) + MM(2.5);
  y = escrever(doc, nomeProprio(p.nome), x, y, { tam: 13, forte: true, largura }) + MM(2);
  const linhas = [[p.logradouro, p.numero || 'S/N'].filter(Boolean).join(', '), p.complemento, p.bairro].filter(Boolean);
  for (const l of linhas) y = escrever(doc, l, x, y, { tam: 11, largura }) + MM(0.9);
  y = escrever(doc, `${p.cidade} - ${p.uf}`, x, y, { tam: 11, largura }) + MM(4);
  y = escrever(doc, `CEP ${formatarCep(p.cep)}`, x, y, { tam: 16, forte: true, largura }) + MM(2.5);

  // codigo de barras do CEP logo abaixo dele, alinhado com o texto
  const cep = p.cep.replace(/\D/g, '');
  if (cep.length === 8) codigoDeBarras(doc, cep, y, MM(18), MM(50), x);

  // remetente no rodape
  linha(doc, M + MM(110));
  let r = escrever(doc, 'REMETENTE', x, M + MM(114), { tam: 8, forte: true, largura }) + MM(2);
  r = escrever(doc, d.remetente.nome, x, r, { tam: 10, forte: true, largura }) + MM(1.2);
  for (const l of d.remetente.linhas.filter(Boolean)) r = escrever(doc, l, x, r, { tam: 8.5, largura }) + MM(0.6);
}

const formatarDoc = (v: string) => {
  const d = String(v || '').replace(/\D/g, '');
  if (d.length === 14) return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  if (d.length === 11) return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  return String(v || '');
};

// "ROTULO: valor" com o rotulo em negrito; devolve o y abaixo
function rotulado(doc: any, rotulo: string, valor: string, x: number, y: number, largura: number) {
  doc.fillColor('#000').font(FORTE).fontSize(8.5).text(`${rotulo}: `, x, y, { width: largura, continued: true, lineGap: 1 });
  doc.font(NORMAL).text(valor || '-', { lineGap: 1 });
  return doc.y;
}

const vertical = (doc: any, x: number, y1: number, y2: number) => doc.moveTo(x, y1).lineTo(x, y2).lineWidth(0.8).stroke('#000');

function paginaDanfe(doc: any, n: DadosNota) {
  moldura(doc);
  const x = M + MM(2.5);
  const largura = LARG - MM(5);
  const centro = { largura, alinhar: 'center' };
  const Y = (mm: number) => M + MM(mm);

  escrever(doc, 'DANFE SIMPLIFICADO - ETIQUETA', x, Y(3.8), { tam: 12.5, forte: true, ...centro });
  linha(doc, Y(12));

  escrever(doc, 'CHAVE DE ACESSO', x, Y(14), { tam: 9.5, forte: true, largura });
  codigoDeBarras(doc, n.chave, Y(20), MM(18), LARG - MM(8));
  escrever(doc, n.chave, x, Y(39.5), { tam: 8.5, ...centro });
  linha(doc, Y(45));

  escrever(doc, 'PROTOCOLO DE AUTORIZAÇÃO DE USO', x, Y(47.5), { tam: 10, forte: true, ...centro });
  escrever(doc, `${n.protocolo} ${n.protocoloData.slice(0, 16)}`.trim() || '-', x, Y(52.5), { tam: 9, ...centro });
  linha(doc, Y(58));

  // emitente
  let y = rotulado(doc, 'NOME/RAZÃO SOCIAL', n.emitNome, x, Y(60.5), largura) + MM(1.5);
  rotulado(doc, 'CNPJ/CPF', formatarDoc(n.emitCnpj), x, y, MM(55));
  y = rotulado(doc, 'UF', n.emitUf, x + MM(62), y, MM(25)) + MM(1.5);
  rotulado(doc, 'IE', n.emitIe, x, y, largura);
  linha(doc, Y(78));

  // serie/numero | emissao | operacao
  vertical(doc, Y(0) + MM(30), Y(78), Y(95));
  vertical(doc, Y(0) + MM(61), Y(78), Y(95));
  rotulado(doc, 'SÉRIE', n.serie, x, Y(81), MM(26));
  rotulado(doc, 'Nº', n.numero, x, Y(87.5), MM(26));
  escrever(doc, 'EMISSÃO', M + MM(30), Y(81), { tam: 8.5, forte: true, largura: MM(31), alinhar: 'center' });
  escrever(doc, n.emissao, M + MM(30), Y(87.5), { tam: 9, largura: MM(31), alinhar: 'center' });
  escrever(doc, 'OPERAÇÃO', M + MM(61), Y(81), { tam: 8.5, forte: true, largura: MM(31), alinhar: 'center' });
  escrever(doc, '0 - ENTRADA\n1 - SAÍDA', M + MM(63.5), Y(86), { tam: 8, largura: MM(19) });
  doc.rect(M + MM(81.5), Y(85.5), MM(8), MM(7.5)).lineWidth(0.8).stroke('#000');
  escrever(doc, n.operacao || '1', M + MM(81.5), Y(87.3), { tam: 11, largura: MM(8), alinhar: 'center' });
  linha(doc, Y(95));

  // destinatario
  escrever(doc, 'DESTINATÁRIO', x, Y(97.5), { tam: 9.5, forte: true, ...centro });
  linha(doc, Y(103));
  let d = rotulado(doc, 'NOME/RAZÃO SOCIAL', n.destNome, x, Y(105.5), largura) + MM(1.2);
  rotulado(doc, 'CNPJ/CPF', formatarDoc(n.destDoc), x, d, MM(55));
  d = rotulado(doc, 'IE', n.destIe || 'N/I', x + MM(62), d, MM(27)) + MM(1.2);
  d = rotulado(doc, 'ENDEREÇO', n.destEndereco.filter(Boolean).join('\n'), x, d, largura) + MM(1.2);
  rotulado(doc, 'UF', n.destUf, x, d, largura);

  linha(doc, Y(132));
  escrever(doc, 'VALOR TOTAL DA NOTA FISCAL:', x, Y(135.5), { tam: 9, forte: true, largura });
  const valor = n.valor == null ? '-' : n.valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  escrever(doc, valor, x, Y(135.3), { tam: 10, largura, alinhar: 'right' });
}

export function gerarPdfEtiquetaManual(d: DadosEtiquetaManual): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [PAGE_W, PAGE_H], margin: 0, autoFirstPage: false, info: { Title: `Etiqueta pedido ${d.pedidoNum}` } });
    const partes: Buffer[] = [];
    doc.on('data', (c: Buffer) => partes.push(c));
    doc.on('end', () => resolve(Buffer.concat(partes)));
    doc.on('error', reject);
    try {
      if (!d.somenteDanfe) {
        doc.addPage({ size: [PAGE_W, PAGE_H], margin: 0 });
        if (d.imagemEtiqueta) doc.image(d.imagemEtiqueta, M, M, { fit: [LARG, PAGE_H - M * 2], align: 'center' });
        else paginaEndereco(doc, d);
      }
      if (d.nota) {
        doc.addPage({ size: [PAGE_W, PAGE_H], margin: 0 });
        paginaDanfe(doc, d.nota);
      }
      doc.end();
    } catch (e) { reject(e); }
  });
}
