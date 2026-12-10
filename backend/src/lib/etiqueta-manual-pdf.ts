// Desenho (PDF 100x150 mm) da etiqueta de pedido manual: pagina 1 = enderecamento (postagem nos Correios),
// pagina 2 = DANFE simplificada no modelo do Mercado Livre (sem os produtos). So desenha: os dados vem de etiqueta-manual.ts.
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
  emitNome: string; emitCnpj: string; emitIe: string; emitUf: string; destNome: string; destUf: string;
};
export type DadosEtiquetaManual = {
  pedidoNum: string;
  remetente: { nome: string; linhas: string[] };
  destinatario: Endereco;
  nota: DadosNota | null;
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

function paginaDanfe(doc: any, n: DadosNota) {
  moldura(doc);
  const x = M + MM(2.5);

  // caixa Saida / numero / emissao
  doc.rect(x, M + MM(2.5), MM(31), MM(15)).lineWidth(0.6).stroke('#000');
  escrever(doc, '1 - Saída', x + MM(2), M + MM(4.5), { tam: 8, largura: MM(28) });
  escrever(doc, `Número ${n.numero}/Série ${n.serie}`, x + MM(2), M + MM(8.5), { tam: 8, forte: true, largura: MM(28) });
  escrever(doc, `Emissão ${n.emissao}`, x + MM(2), M + MM(12.5), { tam: 8, largura: MM(28) });

  const xd = M + MM(35);
  const ld = LARG - MM(36);
  escrever(doc, 'Chave de acesso', xd, M + MM(3), { tam: 11, forte: true, largura: ld, alinhar: 'center' });
  escrever(doc, n.chave, xd, M + MM(8), { tam: 6.1, largura: ld, alinhar: 'center' });
  escrever(doc, 'Protocolo de Autorização de uso', xd, M + MM(11.5), { tam: 9, forte: true, largura: ld, alinhar: 'center' });
  escrever(doc, `${n.protocolo} ${n.protocoloData}`.trim() || '-', xd, M + MM(16), { tam: 8, largura: ld, alinhar: 'center' });

  codigoDeBarras(doc, n.chave, M + MM(23), MM(21), LARG - MM(8));
  escrever(doc, n.chave, x, M + MM(45.5), { tam: 8, alinhar: 'center', largura: LARG - MM(5) });
  linha(doc, M + MM(50));

  let y = M + MM(53);
  y = escrever(doc, `Remetente: ${n.emitNome}`, x, y, { tam: 9.5, forte: true }) + MM(2);
  escrever(doc, `CNPJ: ${n.emitCnpj}`, x, y, { tam: 6.5, forte: true, largura: MM(30) });
  escrever(doc, `INSCRIÇÃO ESTADUAL: ${n.emitIe}`, x + MM(31), y, { tam: 6.5, forte: true, largura: MM(48) });
  y = escrever(doc, `UF: ${n.emitUf}`, x + MM(80), y, { tam: 7, forte: true, largura: MM(12) }) + MM(4);
  y = escrever(doc, `DESTINATÁRIO: ${n.destNome}`, x, y, { tam: 9.5, forte: true }) + MM(1.5);
  y = escrever(doc, `UF: ${n.destUf}`, x + MM(80), y, { tam: 7, forte: true, largura: MM(12) }) + MM(1);
  escrever(doc, 'DANFE SIMPLIFICADO', x, y, { tam: 9.5, forte: true });

  linha(doc, M + MM(110));
  escrever(doc, 'DADOS ADICIONAIS', x, M + MM(113), { tam: 9.5, forte: true });
}

export function gerarPdfEtiquetaManual(d: DadosEtiquetaManual): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [PAGE_W, PAGE_H], margin: 0, autoFirstPage: false, info: { Title: `Etiqueta pedido ${d.pedidoNum}` } });
    const partes: Buffer[] = [];
    doc.on('data', (c: Buffer) => partes.push(c));
    doc.on('end', () => resolve(Buffer.concat(partes)));
    doc.on('error', reject);
    try {
      doc.addPage({ size: [PAGE_W, PAGE_H], margin: 0 });
      paginaEndereco(doc, d);
      if (d.nota) {
        doc.addPage({ size: [PAGE_W, PAGE_H], margin: 0 });
        paginaDanfe(doc, d.nota);
      }
      doc.end();
    } catch (e) { reject(e); }
  });
}
