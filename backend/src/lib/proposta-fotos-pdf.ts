// PDF so com as fotos de capa da proposta: SKU + titulo + foto de cada peca (A4, 2 colunas x 3 linhas por pagina).
import PDFDocument from 'pdfkit';
import { fotosPorCodigo } from './proposta-pdf';

const COR = '#1f2937';
const COR_SUAVE = '#6b7280';
const COR_LINHA = '#d1d5db';
const COR_DESTAQUE = '#0060c0';
const baseSku = (v: any) => String(v || '').trim().toUpperCase().replace(/-\d+$/, '');

export async function gerarPropostaFotosPdf(p: any): Promise<Buffer> {
  const itens: any[] = Array.isArray(p.itens) ? p.itens : [];
  const fotos = await fotosPorCodigo(itens.map((i) => i.codigo));

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 36, info: { Title: `Proposta Nº ${p.numero ?? ''} - Fotos das pecas`, Author: 'ANB PARTS LTDA' } });
    const partes: Buffer[] = [];
    doc.on('data', (c: Buffer) => partes.push(c));
    doc.on('end', () => resolve(Buffer.concat(partes)));
    doc.on('error', reject);

    const L = doc.page.margins.left;
    const W = doc.page.width - L - doc.page.margins.right;
    const COLS = 2;
    const LINHAS = 3;
    const GAP = 12;
    const TOPO = 62; // abaixo do cabecalho
    const cardW = (W - GAP * (COLS - 1)) / COLS;
    const cardH = (doc.page.height - doc.page.margins.bottom - TOPO - GAP * (LINHAS - 1)) / LINHAS;
    const FOTO_H = cardH - 62; // o resto fica para SKU + titulo

    const cabecalho = () => {
      doc.fillColor(COR_DESTAQUE).font('Helvetica-Bold').fontSize(14).text(`Proposta Nº ${p.numero ?? ''} - Fotos das peças`, L, 34, { width: W });
      doc.fillColor(COR_SUAVE).font('Helvetica').fontSize(9).text(String(p.clienteNome || '').trim(), L, 34, { width: W, align: 'right' });
      doc.moveTo(L, 54).lineTo(L + W, 54).lineWidth(0.6).strokeColor(COR_LINHA).stroke();
    };

    if (!itens.length) {
      cabecalho();
      doc.fillColor(COR_SUAVE).font('Helvetica').fontSize(11).text('Proposta sem itens.', L, TOPO);
      doc.end();
      return;
    }

    itens.forEach((it, idx) => {
      const pos = idx % (COLS * LINHAS);
      if (idx === 0 || pos === 0) {
        if (idx > 0) doc.addPage();
        cabecalho();
      }
      const col = pos % COLS;
      const linha = Math.floor(pos / COLS);
      const x = L + col * (cardW + GAP);
      const y = TOPO + linha * (cardH + GAP);

      doc.roundedRect(x, y, cardW, cardH, 6).lineWidth(0.6).strokeColor(COR_LINHA).stroke();

      const foto = fotos.get(baseSku(it.codigo));
      if (foto) {
        try { doc.image(foto, x + 8, y + 8, { fit: [cardW - 16, FOTO_H - 8], align: 'center', valign: 'center' }); }
        catch { doc.fillColor(COR_SUAVE).font('Helvetica').fontSize(9).text('Foto indisponível', x + 8, y + FOTO_H / 2, { width: cardW - 16, align: 'center' }); }
      } else {
        doc.fillColor(COR_SUAVE).font('Helvetica').fontSize(9).text('Sem foto de capa', x + 8, y + FOTO_H / 2, { width: cardW - 16, align: 'center' });
      }

      doc.fillColor(COR).font('Helvetica-Bold').fontSize(11).text(String(it.codigo || '-'), x + 8, y + FOTO_H + 6, { width: cardW - 16, lineBreak: false, ellipsis: true });
      doc.fillColor(COR).font('Helvetica').fontSize(8.5).text(String(it.descricao || '-'), x + 8, y + FOTO_H + 22, { width: cardW - 16, height: 34, ellipsis: true });
    });

    doc.end();
  });
}
