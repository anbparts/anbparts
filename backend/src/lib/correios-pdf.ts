// Etiqueta dos Correios (vem em A4 com a etiqueta no canto superior esquerdo) -> pagina 100x150 mm da nossa impressora,
// seguida da DANFE simplificada (quando ha nota). Falhou aqui? o chamador usa o PDF original dos Correios.
import { PDFDocument } from 'pdf-lib';

const MM = (v: number) => (v * 72) / 25.4;
const W = MM(100);
const H = MM(150);

// regiao da etiqueta na pagina A4 dos Correios (pontos, origem no canto superior esquerdo)
const RECORTE = { esq: 8, topo: 5, dir: 302, base: 358 };

export async function etiquetaCorreios100x150(pdfCorreios: Buffer, pdfDanfe?: Buffer | null): Promise<Buffer> {
  const origem = await PDFDocument.load(pdfCorreios);
  const pg = origem.getPage(0);
  const altA4 = pg.getHeight();
  const out = await PDFDocument.create();
  const [pagina] = await out.embedPages([pg], [{ left: RECORTE.esq, right: RECORTE.dir, top: altA4 - RECORTE.topo, bottom: altA4 - RECORTE.base }]);
  const folha = out.addPage([W, H]);
  const margem = MM(4);
  const larg = W - margem * 2;
  const alt = H - margem * 2;
  const k = Math.min(larg / pagina.width, alt / pagina.height);
  const w = pagina.width * k;
  const h = pagina.height * k;
  folha.drawPage(pagina, { x: (W - w) / 2, y: H - margem - h, width: w, height: h });
  if (pdfDanfe) {
    const danfe = await PDFDocument.load(pdfDanfe);
    for (const p of await out.copyPages(danfe, danfe.getPageIndices())) out.addPage(p);
  }
  return Buffer.from(await out.save());
}
