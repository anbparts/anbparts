// Relatorio de separacao de PROPOSTA (PDF): mesmo estilo do relatorio de separacao de pedidos, sem transportadora/endereco/venda.
// Serve para o pessoal coletar as pecas antes de a venda acontecer.
import { API_BASE } from '@/lib/api-base';

type ItemSep = {
  skuSistema: string;
  descricao: string;
  quantidade: number;
  localizacaoAnb: string | null;
  enderecoWM: string | null;
  detranRelatorio: string;
  faltando?: number;
};

function fmtData(iso?: string | null) {
  const [a, m, d] = String(iso || '').slice(0, 10).split('-');
  return d && m && a ? `${d}/${m}/${a}` : '-';
}

function partesSaoPaulo(value?: string) {
  const parsed = value ? new Date(value) : new Date();
  const base = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(base);
  const map: Record<string, string> = {};
  parts.forEach((p) => { if (p.type !== 'literal') map[p.type] = p.value; });
  return map;
}

export async function baixarSeparacaoPropostaPdf(propostaId: string) {
  const resp = await fetch(`${API_BASE}/bling/relatorio-separacao-proposta/${encodeURIComponent(propostaId)}`, { credentials: 'include' });
  const rel = await resp.json().catch(() => ({} as any));
  if (!resp.ok || rel?.ok === false) throw new Error(rel?.error || `Erro ${resp.status}`);
  const prop = (rel.pedidos || [])[0];
  if (!prop) throw new Error('Proposta sem itens para separar.');
  const itens: ItemSep[] = prop.itens || [];

  const [{ jsPDF }, autoTableModule] = await Promise.all([import('jspdf'), import('jspdf-autotable')]);
  const autoTable = ((autoTableModule as any).default || autoTableModule) as any;

  const quando = partesSaoPaulo(rel.geradoEm);
  const geradoEm = `${quando.day}/${quando.month}/${quando.year} ${quando.hour}:${quando.minute}`;
  const filename = `Separacao_Proposta_${prop.pedidoNum}_${quando.day}${quando.month}${quando.year}.pdf`;

  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4', compress: true });
  doc.setProperties({ title: filename.replace(/\.pdf$/i, ''), subject: 'Relatorio de Separacao - Proposta', author: 'ANB Parts', creator: 'ANB Parts' });

  const marginX = 10;
  const pageWidth = doc.internal.pageSize.getWidth();
  const contentWidth = pageWidth - marginX * 2;
  let y = 12;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(15);
  doc.setTextColor(15, 23, 42);
  doc.text('Relatorio de Separacao - Proposta', marginX, y);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(71, 85, 105);
  doc.text(`Gerado em: ${geradoEm}`, pageWidth - marginX, y, { align: 'right' });
  y += 3.5;
  doc.setDrawColor(30, 86, 160);
  doc.setLineWidth(0.5);
  doc.line(marginX, y, pageWidth - marginX, y);
  y += 5;

  // cards de resumo
  const metricas: Array<[string, string]> = [
    ['Proposta', `#${prop.pedidoNum}`],
    ['Itens', String(rel.totaisGerais?.totalItens ?? 0)],
    ['Etiquetas Detran', String(rel.totaisGerais?.totalEtiquetasDetran ?? 0)],
  ];
  const gap = 3;
  const cardW = (contentWidth - gap * (metricas.length - 1)) / metricas.length;
  metricas.forEach(([label, value], i) => {
    const x = marginX + i * (cardW + gap);
    doc.setDrawColor(191, 219, 254);
    doc.setFillColor(248, 251, 255);
    doc.roundedRect(x, y, cardW, 11, 2, 2, 'FD');
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.5);
    doc.setTextColor(100, 116, 139);
    doc.text(label.toUpperCase(), x + 2.5, y + 3.7);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11.5);
    doc.setTextColor(15, 23, 42);
    doc.text(value, x + 2.5, y + 8.2);
  });
  y += 15;

  // dados da proposta + obs interna
  const obs = String(prop.observacoesInternas || '').trim() || '-';
  const leftW = 120;
  const noteW = contentWidth - leftW - 4;
  const noteLines = doc.splitTextToSize(obs, noteW - 6);
  const noteH = Math.max(14, noteLines.length * 3 + 6);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(15, 23, 42);
  doc.text(`Proposta #${prop.pedidoNum}${prop.statusLabel ? ` (${prop.statusLabel})` : ''}`, marginX, y + 3);
  doc.setFontSize(7.7);
  doc.setTextColor(71, 85, 105);
  doc.text(`Data da proposta: ${fmtData(prop.dataVenda)}`, marginX, y + 6.6);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.3);
  doc.setTextColor(15, 23, 42);
  doc.text(doc.splitTextToSize(`Cliente: ${prop.nomeCliente || 'Nao informado'}`, leftW), marginX, y + 10.4);
  const noteX = marginX + leftW + 4;
  doc.setDrawColor(191, 219, 254);
  doc.setFillColor(248, 251, 255);
  doc.roundedRect(noteX, y, noteW, noteH, 2, 2, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(6.3);
  doc.setTextColor(100, 116, 139);
  doc.text('OBS. INTERNA', noteX + 2.5, y + 2.9);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(15, 23, 42);
  doc.text(noteLines, noteX + 2.5, y + 6);
  y += noteH + 4;

  autoTable(doc, {
    startY: y,
    margin: { left: marginX, right: marginX },
    head: [['SKU', 'DESCRICAO', 'QTD', 'LOCALIZACAO', 'ARMAZENAGEM', 'ETIQUETA DETRAN', 'OK']],
    body: itens.map((item) => [
      item.skuSistema || '-',
      `${item.descricao || '-'}${item.faltando ? `\nATENCAO: so ${Math.max(0, item.quantidade - item.faltando)} disponivel(is) no estoque` : ''}`,
      String(item.quantidade || ''),
      item.localizacaoAnb || '-',
      item.enderecoWM || '-',
      item.detranRelatorio || '-',
      '',
    ]),
    theme: 'grid',
    styles: { font: 'helvetica', fontSize: 7, cellPadding: 1.6, overflow: 'linebreak', valign: 'top', lineColor: [226, 232, 240], lineWidth: 0.2, textColor: [30, 41, 59] },
    headStyles: { fillColor: [239, 246, 255], textColor: [51, 65, 85], fontStyle: 'bold', fontSize: 6 },
    columnStyles: {
      0: { cellWidth: 22, fontStyle: 'bold' },
      1: { cellWidth: 95, fontStyle: 'bold' },
      2: { cellWidth: 10, halign: 'center' },
      3: { cellWidth: 36, fontStyle: 'bold' },
      4: { cellWidth: 50, fontStyle: 'bold' },
      5: { cellWidth: 48 },
      6: { cellWidth: 16, halign: 'center' },
    },
    // caixinha para marcar a peca coletada
    didDrawCell: (data: any) => {
      if (data.section === 'body' && data.column.index === 6) {
        const lado = 4.5;
        doc.setDrawColor(100, 116, 139);
        doc.setLineWidth(0.3);
        doc.rect(data.cell.x + (data.cell.width - lado) / 2, data.cell.y + 1.6, lado, lado);
      }
    },
  });

  doc.save(filename);
}
