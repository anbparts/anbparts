'use client';
import { Fragment, useEffect, useState } from 'react';
import { API_BASE } from '@/lib/api-base';
import CanalBadge from '@/components/ui/CanalBadge';
import { useAuth } from '@/lib/auth';
import { canProcessAction } from '@/lib/permissions';
import TabsBar from '@/components/ui/TabsBar';
import EtiquetasCorreios from './EtiquetasCorreios';

const API = API_BASE;

// Le a resposta com segurança: se o servidor cair no meio (ou o proxy devolver texto puro tipo
// "Internal Server Error" em vez do JSON de erro do app), mostra uma mensagem legível em vez do
// SyntaxError cru do JSON.parse.
async function parseJsonResponse(response: Response) {
  const texto = await response.text();
  try {
    return JSON.parse(texto);
  } catch {
    throw new Error(
      texto.trim()
        ? `O servidor respondeu algo inesperado (status ${response.status}). Tente novamente em instantes.`
        : `Erro no servidor (status ${response.status}). Tente novamente em instantes.`,
    );
  }
}

const s: any = {
  topbar: { height: 'var(--topbar-h)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 28px', background: 'var(--white)', borderBottom: '1px solid var(--border)', position: 'sticky' as const, top: 0, zIndex: 50 },
  card: { background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 12, padding: 22, marginBottom: 14 },
  label: { fontSize: 11, fontWeight: 500, color: 'var(--gray-500)', display: 'block', marginBottom: 4 },
  input: { background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 7, padding: '7px 11px', fontSize: 13, fontFamily: 'Inter, sans-serif', outline: 'none', color: 'var(--gray-800)', width: '100%' },
  btn: { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '8px 18px', borderRadius: 7, fontSize: 13, fontWeight: 500, cursor: 'pointer', border: '1px solid transparent', fontFamily: 'Inter, sans-serif' },
};

type Defaults = {
  fretePadrao: number;
  taxaPadraoPct: number;
};

type TransportadoraConfig = {
  id: number;
  nome: string;
  observacoes: { id: number; texto: string }[];
};

type Item = {
  entryKey: string;
  tipo: 'VENDA' | 'CANCELAMENTO';
  statusLabel: string;
  pedidoId: number;
  pedidoNum: string;
  dataVenda: string;
  idPeca: string;
  descricao: string;
  skuBling: string;
  quantidade: number;
  quantidadePedido?: number;
  quantidadeJaBaixada?: number;
  precoVenda: number;
  frete: number;
  taxaPct: number;
  taxaValor: number;
  valorLiq: number;
  encontrada: boolean;
  baixaVinculada?: boolean;
  semNotaSaida?: boolean;
  jaVendida: boolean;
  jaEstornada: boolean;
  pecaId: number | null;
  pecaIds?: number[];
  moto: string | null;
  precoMLAtual: number | null;
  fretePadrao: number;
  taxaPadraoPct: number;
  taxaPadraoValor: number;
  valorLiqPadrao: number;
  _confirmado?: boolean;
  _cancelamentoAprovado?: boolean;
  _baixando?: boolean;
  _aprovandoCancelamento?: boolean;
  _erro?: string;
  _dataVenda?: string;
  _precoML?: string;
  _frete?: string;
  _taxaPct?: string;
  _taxaValor?: string;
  _valorLiq?: string;
};

type SeparacaoItem = {
  lineKey: string;
  skuBase: string;
  skuBling: string | null;
  skuSistema: string;
  quantidade: number;
  descricao: string;
  idsPecaAnb: string[];
  localizacaoBling: string | null;
  localizacaoAnb: string | null;
  localizacaoConfere: boolean;
  enderecoWM: string | null;
  detranRelatorio: string;
  etiquetasDetranDisponiveis: string[];
  pecaIdParaFoto?: number | null;
  fotoCapaArquivo?: string | null;
  fotoCapaNome?: string | null;
  textoNfe?: string | null;
  textoNfeTipo?: string | null;
  trocaDe?: string | null;
};

type SeparacaoPedido = {
  pedidoId: number;
  pedidoNum: string;
  dataVenda: string;
  statusLabel: string;
  nomeCliente: string | null;
  canal?: string | null;
  transportador: string | null;
  enderecoEntrega: string | null;
  observacoesInternas: string | null;
  quantidadeItens: number;
  itens: SeparacaoItem[];
};

type SeparacaoRelatorio = {
  ok: boolean;
  filtros: {
    dataInicio: string;
    dataFim: string;
    status: string;
  };
  totaisGerais: {
    totalPedidos: number;
    totalItens: number;
    totalLinhas: number;
    totalEtiquetasDetran: number;
    totalLocalizacoesDivergentes: number;
  };
  pedidos: SeparacaoPedido[];
  geradoEm: string;
};

type SeparacaoManualPedido = {
  pedidoId: number;
  pedidoNum: string;
  dataVenda: string;
  quantidadeItens: number;
  itens?: { sku: string; descricao: string }[]; // SKU e descricao das pecas do pedido (linha expansivel)
  nomeCliente?: string | null;
  envioPrevisto?: string | null; // YYYY-MM-DD: separado agora, enviado so nessa data
  canal?: string | null; // marketplace do pedido (so aparece na tela, nao vai pro PDF)
  faturado?: boolean; // situacao Concluido no Bling = faturado (F); senao pendente (P)
};

const SEPARACAO_STATUS_KEY = 'anb:bling:vendas:separacao-pdfs';

// Envio posterior: o rotulo muda sozinho conforme a data (a data de envio so some quando voce remove pelo botao "Envio posterior").
function estadoEnvioPosterior(envioPrevisto?: string | null): 'posterior' | 'hoje' | 'atrasado' | null {
  if (!envioPrevisto) return null;
  const agora = new Date();
  const hoje = `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, '0')}-${String(agora.getDate()).padStart(2, '0')}`;
  if (envioPrevisto > hoje) return 'posterior';
  return envioPrevisto === hoje ? 'hoje' : 'atrasado';
}

function rotuloSeparacao(envioPrevisto: string | null | undefined, separadoEm: string) {
  const base = separadoEm ? 'Separado' : 'Pendente';
  const estado = estadoEnvioPosterior(envioPrevisto);
  if (estado === 'posterior') return `${base} - Envio posterior`;
  if (estado === 'hoje') return `${base} - Enviar hoje`;
  if (estado === 'atrasado') return `${base} - Envio atrasado`;
  return base;
}

function paletaSeparacao(envioPrevisto: string | null | undefined, separado: boolean) {
  const estado = estadoEnvioPosterior(envioPrevisto);
  if (estado === 'atrasado') return { borda: '#fecaca', bg: '#fef2f2', cor: '#b91c1c' };
  if (estado === 'hoje') return { borda: '#bfdbfe', bg: '#eff6ff', cor: '#1d4ed8' };
  if (estado === 'posterior') return { borda: '#fde68a', bg: '#fffbeb', cor: '#92400e' };
  return separado ? { borda: '#bbf7d0', bg: '#f0fdf4', cor: '#15803d' } : { borda: '#fed7aa', bg: '#fff7ed', cor: '#c2410c' };
}

// Ordem da lista do Relatorio de Separacao: 1) pendentes (inclusive os com data de envio futura), 2) separados com envio posterior
// (data de envio definida), 3) demais separados; pelo numero do pedido decrescente nos 3 grupos.
function ordenarPedidosManuais(lista: SeparacaoManualPedido[], separadoEm: (pedidoId: number) => string): SeparacaoManualPedido[] {
  const grupo = (p: SeparacaoManualPedido) => (!separadoEm(p.pedidoId) ? 0 : p.envioPrevisto ? 1 : 2);
  return [...lista].sort((a, b) => {
    const g = grupo(a) - grupo(b);
    if (g) return g;
    // todos os grupos: numero do pedido decrescente (mais recentes primeiro)
    const dir = -1;
    const na = Number(a.pedidoNum);
    const nb = Number(b.pedidoNum);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return (na - nb) * dir;
    return String(a.pedidoNum).localeCompare(String(b.pedidoNum), 'pt-BR', { numeric: true }) * dir;
  });
}

function calcularLiq(precoML: number, frete: number, taxaPct: number) {
  const taxaValor = parseFloat((precoML * taxaPct / 100).toFixed(2));
  const valorLiq = parseFloat((precoML - frete - taxaValor).toFixed(2));
  return { taxaValor, valorLiq };
}

function fmtMoney(value: any) {
  return Number(value || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function fmtPercent(value: number) {
  return `${value.toLocaleString('pt-BR', { minimumFractionDigits: value % 1 ? 2 : 0, maximumFractionDigits: 2 })}%`;
}

function fmtDate(value: string) {
  if (!value) return '-';
  const [year, month, day] = value.split('-');
  if (!year || !month || !day) return value;
  return `${day}/${month}/${year}`;
}

function getSaoPauloDateTimeParts(value?: string | Date) {
  const parsed = value ? new Date(value) : new Date();
  if (Number.isNaN(parsed.getTime())) {
    return {
      day: '00',
      month: '00',
      year: '0000',
      hour: '00',
      minute: '00',
      second: '00',
    };
  }

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(parsed);

  const map = Object.fromEntries(
    parts
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  ) as Record<string, string>;

  return {
    day: map.day || '00',
    month: map.month || '00',
    year: map.year || '0000',
    hour: map.hour || '00',
    minute: map.minute || '00',
    second: map.second || '00',
  };
}

function fmtIsoDate(value: string) {
  const parts = getSaoPauloDateTimeParts(value);
  if (parts.year === '0000') return '-';
  return `${parts.day}/${parts.month}/${parts.year}`;
}

function inputDateString(date: Date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().split('T')[0];
}

function defaultDateRange() {
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - 7);

  return {
    dataInicio: inputDateString(start),
    dataFim: inputDateString(end),
  };
}

function buildSeparacaoPdfFilename(value?: string) {
  const parts = getSaoPauloDateTimeParts(value);
  return `Relatorio_Separacao_ANB_${parts.day}${parts.month}${parts.year}_${parts.hour}${parts.minute}${parts.second}.pdf`;
}

async function baixarSeparacaoPdf(relatorio: SeparacaoRelatorio) {
  const [{ jsPDF }, autoTableModule] = await Promise.all([
    import('jspdf'),
    import('jspdf-autotable'),
  ]);
  const autoTable = ((autoTableModule as any).default || autoTableModule) as any;
  const dataSeparacao = fmtIsoDate(relatorio.geradoEm || '');
  const filename = buildSeparacaoPdfFilename(relatorio.geradoEm || '');
  const doc = new jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a4',
    compress: true,
  });

  doc.setProperties({
    title: filename.replace(/\.pdf$/i, ''),
    subject: 'Relatorio de Separacao',
    author: 'ANB Parts',
    creator: 'ANB Parts',
  });

  const marginX = 10;
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const contentWidth = pageWidth - marginX * 2;
  const metricGap = 3;
  const metrics = [
    ['Pedidos', String(relatorio.totaisGerais.totalPedidos)],
    ['Itens', String(relatorio.totaisGerais.totalItens)],
    ['Etiquetas Detran', String(relatorio.totaisGerais.totalEtiquetasDetran)],
  ];

  let y = 12;

  const drawHeader = () => {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(15);
    doc.setTextColor(15, 23, 42);
    doc.text('Relatorio de Separacao', marginX, y);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(71, 85, 105);
    doc.text(`Data da separacao: ${dataSeparacao}`, pageWidth - marginX, y, { align: 'right' });

    y += 3.5;
    doc.setDrawColor(30, 86, 160);
    doc.setLineWidth(0.5);
    doc.line(marginX, y, pageWidth - marginX, y);
    y += 4;
  };

  const drawMetrics = () => {
    const cardHeight = 11;
    const cardWidth = (contentWidth - metricGap * (metrics.length - 1)) / metrics.length;

    metrics.forEach(([label, value], index) => {
      const x = marginX + index * (cardWidth + metricGap);
      doc.setDrawColor(191, 219, 254);
      doc.setFillColor(248, 251, 255);
      doc.roundedRect(x, y, cardWidth, cardHeight, 2, 2, 'FD');

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(6.5);
      doc.setTextColor(100, 116, 139);
      doc.text(String(label).toUpperCase(), x + 2.5, y + 3.7);

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11.5);
      doc.setTextColor(15, 23, 42);
      doc.text(String(value), x + 2.5, y + 8.2);
    });

    y += cardHeight + 4;
  };

  const ensureSpace = (requiredHeight: number) => {
    if (y + requiredHeight <= pageHeight - 10) return;
    doc.addPage('a4', 'landscape');
    y = 12;
    drawHeader();
  };

  drawHeader();
  drawMetrics();

  relatorio.pedidos.forEach((pedido, pedidoIndex) => {
    if (pedidoIndex > 0) {
      ensureSpace(8);
      doc.setDrawColor(203, 213, 225);
      doc.setLineWidth(0.3);
      doc.line(marginX, y, pageWidth - marginX, y);
      y += 4;
    }

    const observacaoInterna = String(pedido.observacoesInternas || '').trim() || '-';
    const infoEndereco = `Endereco: ${pedido.enderecoEntrega || '-'}`;
    const columnGap = 4;
    const leftWidth = 84;
    const noteWidth = contentWidth - leftWidth - columnGap;
    const noteLines = doc.splitTextToSize(observacaoInterna, noteWidth - 6);
    const noteHeight = Math.max(12, noteLines.length * 3 + 6);
    const enderecoLines = doc.splitTextToSize(infoEndereco, contentWidth - 6);
    const infoHeight = Math.max(11.5, 8 + enderecoLines.length * 3.1);
    const leftBlockHeight = 8.4;
    const leftShiftY = Math.max(0.8, Math.min(2.6, (noteHeight - leftBlockHeight) / 2));

    ensureSpace(noteHeight + infoHeight + 18);

    const noteBoxY = y;
    const titleY = noteBoxY + leftShiftY;
    const metaRowY = titleY + 2.5;
    const noteX = marginX + leftWidth + columnGap;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(15, 23, 42);
    doc.text(`Pedido #${pedido.pedidoNum}`, marginX, titleY);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.7);
    doc.setTextColor(71, 85, 105);
    doc.text(`Data da venda: ${fmtDate(pedido.dataVenda)}${(pedido as any).envioPrevisto ? `   |   ENVIO PREVISTO: ${fmtDate((pedido as any).envioPrevisto)}` : ''}`, marginX, metaRowY);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.3);
    doc.setTextColor(15, 23, 42);
    doc.text(`Transportador: ${pedido.transportador || 'Nao informado'}`, marginX, metaRowY + 3.4);

    doc.setDrawColor(191, 219, 254);
    doc.setFillColor(248, 251, 255);
    doc.roundedRect(noteX, noteBoxY, noteWidth, noteHeight, 2, 2, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.3);
    doc.setTextColor(100, 116, 139);
    doc.text('OBS. INTERNA', noteX + 2.5, noteBoxY + 2.9);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(15, 23, 42);
    doc.text(noteLines, noteX + 2.5, noteBoxY + 6);

    y = noteBoxY + noteHeight + 2.5;

    doc.setDrawColor(226, 232, 240);
    doc.setFillColor(255, 255, 255);
    doc.roundedRect(marginX, y, contentWidth, infoHeight, 2, 2, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.3);
    doc.setTextColor(51, 65, 85);
    doc.text(`Nome: ${pedido.nomeCliente || '-'}`, marginX + 2.5, y + 4);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(71, 85, 105);
    doc.text(enderecoLines, marginX + 2.5, y + 8);
    y += infoHeight + 3;

    autoTable(doc, {
      startY: y,
      margin: { left: marginX, right: marginX },
      head: [['SKU', 'DESCRICAO', 'QTD', 'LOCALIZACAO', 'ARMAZENAGEM', 'ETIQUETA DETRAN']],
      body: pedido.itens.map((item) => [
        item.skuSistema || '-',
        item.descricao || '-',
        String(item.quantidade || ''),
        item.localizacaoAnb || '-',
        item.enderecoWM || '-',
        item.detranRelatorio || '-',
      ]),
      theme: 'grid',
      styles: {
        font: 'helvetica',
        fontSize: 7,
        cellPadding: 1.6,
        overflow: 'linebreak',
        valign: 'top',
        lineColor: [226, 232, 240],
        lineWidth: 0.2,
        textColor: [30, 41, 59],
      },
      headStyles: {
        fillColor: [239, 246, 255],
        textColor: [51, 65, 85],
        fontStyle: 'bold',
        fontSize: 6,
      },
      columnStyles: {
        0: { cellWidth: 22, fontStyle: 'bold' },
        1: { cellWidth: 105, fontStyle: 'bold' },
        2: { cellWidth: 10, halign: 'center' },
        3: { cellWidth: 38, fontStyle: 'bold' },
        4: { cellWidth: 50, fontStyle: 'bold' },
        5: { cellWidth: 48 },
      },
    });

    y = ((doc as any).lastAutoTable?.finalY || y) + 4;

    const itensComTextoNfe = pedido.itens.filter((item) => String(item.textoNfe || '').trim());
    if (itensComTextoNfe.length) {
      autoTable(doc, {
        startY: y,
        margin: { left: marginX, right: marginX },
        head: [['TEXTO PARA A NF-e (copiar para a nota fiscal)']],
        body: itensComTextoNfe.map((item) => [
          `${item.textoNfeTipo || ''}${item.skuSistema ? ` — ${item.skuSistema}` : ''}\n\n${item.textoNfe}`,
        ]),
        theme: 'grid',
        styles: { font: 'helvetica', fontSize: 7, cellPadding: 2.2, overflow: 'linebreak', valign: 'top', textColor: [30, 41, 59], lineColor: [199, 210, 254], lineWidth: 0.2 },
        headStyles: { fillColor: [238, 242, 255], textColor: [67, 56, 202], fontStyle: 'bold', fontSize: 6.5 },
        columnStyles: { 0: { cellWidth: contentWidth } },
      });
      y = ((doc as any).lastAutoTable?.finalY || y) + 4;
    }
  });

  doc.save(filename);

  // Coleta IDs únicos das peças com foto para baixar separadamente
  const pecaIdsParaFoto: Array<{ pecaId: number; skuKey: string }> = [];
  const skusVistos = new Set<string>();
  for (const pedido of relatorio.pedidos) {
    for (const item of pedido.itens) {
      const skuKey = item.skuBase || item.skuSistema;
      if (item.pecaIdParaFoto && skuKey && !skusVistos.has(skuKey)) {
        skusVistos.add(skuKey);
        pecaIdsParaFoto.push({ pecaId: item.pecaIdParaFoto, skuKey });
      }
    }
  }

  // Busca e baixa cada foto individualmente
  for (const { pecaId, skuKey } of pecaIdsParaFoto) {
    try {
      await new Promise<void>(resolve => setTimeout(resolve, 100));
      const resp = await fetch(`${API_BASE}/pecas/${pecaId}/foto-capa`, { credentials: 'include' });
      if (!resp.ok) continue;
      const data = await resp.json();
      if (!data.fotoCapaArquivo) continue;
      const link = document.createElement('a');
      link.href = data.fotoCapaArquivo;
      link.download = data.fotoCapaNome || `${skuKey}_Capa.jpg`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch {}
  }
}

export default function VendasBlingPage() {
  const { user } = useAuth();
  const [dataInicio, setDataInicio] = useState(() => defaultDateRange().dataInicio);
  const [pedidosNumeros, setPedidosNumeros] = useState('');
  const [dataFim, setDataFim] = useState(() => defaultDateRange().dataFim);
  const [buscando, setBuscando] = useState(false);
  const [carregandoSeparacao, setCarregandoSeparacao] = useState(false);
  const [envioModal, setEnvioModal] = useState<{ pedidos: { pedidoId: number; pedidoNum: string; envioPrevisto?: string | null }[]; data: string } | null>(null);
  const [salvandoEnvio, setSalvandoEnvio] = useState(false);
  const [carregandoPedidosManuais, setCarregandoPedidosManuais] = useState(false);
  const [gerandoPdf, setGerandoPdf] = useState(false);
  const [textoNfeModal, setTextoNfeModal] = useState<{ pedidoNum: string; itens: any[] } | null>(null);
  const [itens, setItens] = useState<Item[]>([]);
  const [buscou, setBuscou] = useState(false);
  const [sucataPendentesLista, setSucataPendentesLista] = useState<any[]>([]);
  const [sucataSelecao, setSucataSelecao] = useState<Record<string, number[]>>({});
  const [buscouSeparacao, setBuscouSeparacao] = useState(false);
  const [relatorioSeparacao, setRelatorioSeparacao] = useState<SeparacaoRelatorio | null>(null);
  const [relatorioSeparacaoModo, setRelatorioSeparacaoModo] = useState<'automatico' | 'manual'>('automatico');
  const [manualAberto, setManualAberto] = useState(false);
  const [subAba, setSubAba] = useState<'pdf' | 'buscar' | 'correios'>('pdf');
  const [pedidosManuais, setPedidosManuais] = useState<SeparacaoManualPedido[]>([]);
  const [pedidosManuaisSelecionados, setPedidosManuaisSelecionados] = useState<number[]>([]);
  const [filtroPedidoManual, setFiltroPedidoManual] = useState('');
  // filtro por data de separacao (YYYY-MM-DD), aplicado sobre os pedidos ja listados
  const [separacaoDe, setSeparacaoDe] = useState('');
  const [separacaoAte, setSeparacaoAte] = useState('');
  // ordenacao escolhida no cabecalho; null = ordem padrao (pendentes, envio posterior, separados)
  const [ordemSep, setOrdemSep] = useState<{ campo: string; dir: 1 | -1 } | null>(null);
  const [pedidosManuaisExpandidos, setPedidosManuaisExpandidos] = useState<number[]>([]);
  function toggleExpandirPedidoManual(pedidoId: number) {
    setPedidosManuaisExpandidos((prev) => (prev.includes(pedidoId) ? prev.filter((id) => id !== pedidoId) : [...prev, pedidoId]));
  }
  const [erroPedidosManuais, setErroPedidosManuais] = useState('');
  const [pedidosManuaisPeriodoKey, setPedidosManuaisPeriodoKey] = useState('');
  const [separacoesGeradas, setSeparacoesGeradas] = useState<Record<string, string>>({});
  const [defaults, setDefaults] = useState<Defaults>({ fretePadrao: 29.9, taxaPadraoPct: 17 });
  const [isPhone, setIsPhone] = useState(false);
  const [transportadorasConfig, setTransportadorasConfig] = useState<TransportadoraConfig[]>([]);
  const [trocaEdit, setTrocaEdit] = useState<{ pedidoId: number; skuOriginal: string; valor: string } | null>(null);
  const [trocaSalvando, setTrocaSalvando] = useState(false);
  const [pickerTransportador, setPickerTransportador] = useState<{ pedidoId: number; etapa: 'transportadoras' | 'observacoes'; transportadoraId?: number } | null>(null);
  const canAtualizarVendas = canProcessAction(user, 'bling_vendas', 'atualizar_vendas');
  const canRelatorioSeparacao = canProcessAction(user, 'bling_vendas', 'relatorio_separacao');

  useEffect(() => {
    fetch(`${API}/conf-separacao`, { credentials: 'include' })
      .then((r) => r.json())
      .then((d) => setTransportadorasConfig(Array.isArray(d.transportadoras) ? d.transportadoras : []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    fetch(`${API}/bling/config-produtos`)
      .then((r) => r.json())
      .then((d) => setDefaults({
        fretePadrao: Number(d.fretePadrao ?? 29.9),
        taxaPadraoPct: Number(d.taxaPadraoPct ?? 17),
      }))
      .catch(() => {});
  }, []);

  useEffect(() => {
    const media = window.matchMedia('(max-width: 640px)');
    const update = () => setIsPhone(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(SEPARACAO_STATUS_KEY);
      if (raw) setSeparacoesGeradas(JSON.parse(raw) || {});
    } catch {}
  }, []);

  function setPeriodoInicio(value: string) {
    setDataInicio(value);
    setPedidosManuais([]);
    setPedidosManuaisSelecionados([]);
    setPedidosManuaisPeriodoKey('');
  }

  function setPeriodoFim(value: string) {
    setDataFim(value);
    setPedidosManuais([]);
    setPedidosManuaisSelecionados([]);
    setPedidosManuaisPeriodoKey('');
  }

  function marcarPedidosComoSeparados(pedidos: SeparacaoPedido[]) {
    const geradoEm = new Date().toISOString();
    setSeparacoesGeradas((prev) => {
      const next = { ...prev };
      pedidos.forEach((pedido) => {
        next[String(pedido.pedidoId)] = geradoEm;
      });
      try {
        window.localStorage.setItem(SEPARACAO_STATUS_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
    // Persistir no backend para ser visível em qualquer dispositivo
    const pedidoIds = pedidos.map((p) => p.pedidoId).filter(Boolean);
    if (pedidoIds.length) {
      fetch(`${API}/bling/pedido-separacao`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pedidoIds }),
      }).catch(() => {});
    }
  }

  function pedidoSeparadoEm(pedidoId: number) {
    return separacoesGeradas[String(pedidoId)] || '';
  }

  async function buscarVendas() {
    if (!canAtualizarVendas) {
      alert('Seu usuario nao tem permissao para atualizar vendas.');
      return;
    }
    setBuscando(true);
    setBuscou(false);
    setItens([]);
    try {
      const response = await fetch(`${API}/bling/sync/vendas`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataInicio, dataFim, pedidos: pedidosNumeros.trim() }),
      });
      const data = await response.json();
      if (!data.ok) {
        alert(data.error || 'Erro ao buscar vendas');
        return;
      }
      if (Array.isArray(data.numerosNaoEncontrados) && data.numerosNaoEncontrados.length) {
        alert(`Pedido(s) nao encontrado(s) no Bling: ${data.numerosNaoEncontrados.join(', ')}`);
      }

      if (data.defaults) {
        setDefaults({
          fretePadrao: Number(data.defaults.fretePadrao ?? 29.9),
          taxaPadraoPct: Number(data.defaults.taxaPadraoPct ?? 17),
        });
      }

      setItens((data.itens || []).map((item: Item) => ({
        ...item,
        _dataVenda: item.dataVenda,
        _precoML: String(item.precoVenda || item.precoMLAtual || ''),
        _frete: String(item.frete || 0),
        _taxaPct: String(item.taxaPct || 0),
        _taxaValor: String(item.taxaValor || 0),
        _valorLiq: String(item.valorLiq || 0),
      })));
      setBuscou(true);
      carregarSucataPendentes();
    } catch (e: any) {
      alert(`Erro: ${e.message}`);
    }
    setBuscando(false);
  }

  async function carregarSucataPendentes() {
    try {
      const resp = await fetch(`${API}/sucata?status=pendente`);
      const data = await resp.json();
      if (data?.ok) setSucataPendentesLista(data.pecas || []);
    } catch { /* nao bloqueia a tela de vendas se a lista de sucata falhar */ }
  }

  function ehLinhaSucata(item: Item) {
    return String(item.skuBling || '').trim().toUpperCase() === 'SUCATA';
  }

  function toggleSucataSelecao(entryKey: string, pecaId: number) {
    setSucataSelecao((prev) => {
      const atual = prev[entryKey] || [];
      const next = atual.includes(pecaId) ? atual.filter((id) => id !== pecaId) : [...atual, pecaId];
      return { ...prev, [entryKey]: next };
    });
  }

  async function buscarRelatorioSeparacao() {
    if (!canRelatorioSeparacao) {
      alert('Seu usuario nao tem permissao para gerar relatorio de separacao.');
      return;
    }
    setCarregandoSeparacao(true);
    setBuscouSeparacao(false);
    setRelatorioSeparacao(null);
    try {
      const params = new URLSearchParams();
      if (dataInicio) params.set('dataInicio', dataInicio);
      if (dataFim) params.set('dataFim', dataFim);

      const response = await fetch(`${API}/bling/relatorio-separacao?${params.toString()}`);
      const data = await response.json();
      if (!response.ok || !data.ok) {
        alert(data.error || 'Erro ao carregar relatorio de separacao');
        return;
      }

      setRelatorioSeparacao(data);
      setRelatorioSeparacaoModo('automatico');
      setBuscouSeparacao(true);
    } catch (e: any) {
      alert(`Erro: ${e.message}`);
    } finally {
      setCarregandoSeparacao(false);
    }
  }

  async function gerarPdfSeparacao() {
    if (!relatorioSeparacao || relatorioSeparacao.pedidos.length === 0 || !canRelatorioSeparacao) return;
    setGerandoPdf(true);
    try {
      await baixarSeparacaoPdf(relatorioSeparacao);
      marcarPedidosComoSeparados(relatorioSeparacao.pedidos);
      // Em seguida oferece as etiquetas dos pedidos do relatorio (todos marcados).
      const lista = relatorioSeparacao.pedidos.map((p: any) => {
        const local = pedidosManuais.find((x) => x.pedidoId === p.pedidoId);
        return { pedidoId: p.pedidoId, pedidoNum: String(p.pedidoNum || local?.pedidoNum || p.pedidoId), cliente: String(p.nomeCliente || local?.nomeCliente || ''), canal: String(p.canal || local?.canal || ''), marcado: true };
      });
      setEtiquetasModal(lista);
    } catch (e: any) {
      alert(e?.message || 'Nao foi possivel gerar o PDF agora.');
    }
    setGerandoPdf(false);
  }

  async function carregarPedidosManuais(force = false) {
    if (!canRelatorioSeparacao) return;
    const periodoKey = `${dataInicio || ''}::${dataFim || ''}`;
    if (!force && pedidosManuais.length > 0 && pedidosManuaisPeriodoKey === periodoKey) return;

    setCarregandoPedidosManuais(true);
    setErroPedidosManuais('');
    try {
      const params = new URLSearchParams();
      if (dataInicio) params.set('dataInicio', dataInicio);
      if (dataFim) params.set('dataFim', dataFim);
      const response = await fetch(`${API}/bling/relatorio-separacao-manual/pedidos?${params.toString()}`);
      const data = await parseJsonResponse(response);
      if (!response.ok || !data.ok) {
        setErroPedidosManuais(data.error || 'Nao foi possivel carregar os pedidos importados do ANB.');
        return;
      }

      const pedidos: SeparacaoManualPedido[] = data.pedidos || [];
      setPedidosManuais(pedidos);
      setPedidosManuaisSelecionados([]);
      setPedidosManuaisPeriodoKey(periodoKey);

      // Buscar status de separação do backend e mesclar com localStorage
      if (pedidos.length) {
        const ids = pedidos.map((p) => p.pedidoId).join(',');
        fetch(`${API}/bling/pedido-separacao?pedidoIds=${ids}`, { credentials: 'include' })
          .then((r) => r.json())
          .then((statusData) => {
            if (statusData?.ok && statusData.separacoes) {
              setSeparacoesGeradas((prev) => {
                const merged = { ...prev, ...statusData.separacoes };
                try { window.localStorage.setItem(SEPARACAO_STATUS_KEY, JSON.stringify(merged)); } catch {}

                // Migração única: se localStorage tem pedidos que o banco ainda não conhece, envia para o backend
                const idsNoLocalStorage = Object.keys(prev).filter((id) => prev[id] && !statusData.separacoes[id]);
                if (idsNoLocalStorage.length) {
                  fetch(`${API}/bling/pedido-separacao`, {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ pedidoIds: idsNoLocalStorage.map(Number), migracao: true }),
                  }).catch(() => {});
                }

                return merged;
              });
            }
          })
          .catch(() => {});
      }
    } catch (e: any) {
      setErroPedidosManuais(e?.message || 'Nao foi possivel carregar os pedidos importados do ANB.');
    } finally {
      setCarregandoPedidosManuais(false);
    }
  }

  // Abas internas: Relatorio de Separacao - PDF (lista manual), Buscar Vendas (baixas/cancelamentos) e Etiquetas Correios
  function trocarSubAba(id: 'pdf' | 'buscar' | 'correios') {
    setSubAba(id);
    if (id === 'pdf' && canRelatorioSeparacao && !manualAberto) {
      setManualAberto(true);
      carregarPedidosManuais();
    }
  }

  useEffect(() => {
    if (canRelatorioSeparacao) trocarSubAba('pdf');
    else setSubAba('buscar');
    // so na abertura da pagina
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canRelatorioSeparacao]);

  async function toggleRelatorioManual() {
    if (!canRelatorioSeparacao) {
      alert('Seu usuario nao tem permissao para gerar relatorio de separacao.');
      return;
    }
    const nextOpen = !manualAberto;
    setManualAberto(nextOpen);
    if (nextOpen) {
      await carregarPedidosManuais();
    }
  }

  // Define (ou remove) a data de envio posterior dos pedidos selecionados.
  async function salvarEnvioPosterior(remover = false) {
    if (!envioModal) return;
    if (!remover && !/^\d{4}-\d{2}-\d{2}$/.test(envioModal.data)) { alert('Informe a data em que o pedido será enviado.'); return; }
    // na remocao em massa, so mexe em quem tem data
    const alvos = remover ? envioModal.pedidos.filter((p) => p.envioPrevisto) : envioModal.pedidos;
    if (remover && alvos.length > 1 && !confirm(`Remover a data de envio de ${alvos.length} pedidos?`)) return;
    const envioPrevisto = remover ? null : envioModal.data;
    setSalvandoEnvio(true);
    const falhas: string[] = [];
    const feitos: number[] = [];
    for (const alvo of alvos) {
      try {
        const response = await fetch(`${API}/bling/pedido-envio-posterior`, {
          method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pedidoId: alvo.pedidoId, envioPrevisto }),
        });
        const data = await parseJsonResponse(response);
        if (!response.ok || !data.ok) falhas.push(`#${alvo.pedidoNum}: ${data.error || 'erro ao salvar'}`);
        else feitos.push(alvo.pedidoId);
      } catch (e: any) {
        falhas.push(`#${alvo.pedidoNum}: ${e?.message || e}`);
      }
    }
    setPedidosManuais((prev) => prev.map((p) => feitos.indexOf(p.pedidoId) >= 0 ? { ...p, envioPrevisto } : p));
    setSalvandoEnvio(false);
    if (falhas.length) alert(`Não consegui salvar:\n${falhas.join('\n')}`);
    else setEnvioModal(null);
  }

  function togglePedidoManual(pedidoId: number) {
    setPedidosManuaisSelecionados((prev) =>
      prev.includes(pedidoId)
        ? prev.filter((currentId) => currentId !== pedidoId)
        : [...prev, pedidoId],
    );
  }

  function selecionarPedidosManuais(pedidoIds: number[]) {
    setPedidosManuaisSelecionados(Array.from(new Set(pedidoIds)));
  }

  // Etiqueta de transporte (PDF 100x150 mm p/ impressora termica) dos pedidos selecionados. Shopee e Mercado Livre (1 PDF por pedido, salvo direto em Downloads).
  const [gerandoEtiquetaTransporte, setGerandoEtiquetaTransporte] = useState(false);
  const [etiquetasModal, setEtiquetasModal] = useState<{ pedidoId: number; pedidoNum: string; cliente: string; canal: string; marcado: boolean }[] | null>(null);

  // Etiqueta Transporte (1 pedido): cota Melhor Envio + Correios (PAC/SEDEX do contrato). Escolhendo Correios, gera a pre-postagem e a etiqueta.
  type CotacaoPacote = { pesoKg: string; alturaCm: string; larguraCm: string; comprimentoCm: string };
  const [cotacao, setCotacao] = useState<{ pedidoId: number; fase: '' | 'dados' | 'cotar' | 'gerar'; dados: any; pacote: CotacaoPacote; resultado: any; erro: string; revisao?: { servico: 'PAC' | 'SEDEX'; destinatario: Record<string, string> } | null } | null>(null);
  const numCot = (v: string) => Number(String(v || '').replace(',', '.')) || 0;
  const [verTodasMe, setVerTodasMe] = useState(false);

  async function abrirCotacao() {
    if (pedidosManuaisSelecionados.length !== 1) { alert('Selecione somente 1 pedido para cotar o frete.'); return; }
    const pedidoId = pedidosManuaisSelecionados[0];
    setCotacao({ pedidoId, fase: 'dados', dados: null, pacote: { pesoKg: '', alturaCm: '', larguraCm: '', comprimentoCm: '' }, resultado: null, erro: '' });
    try {
      const r = await fetch(`${API}/etiquetas-transporte/cotacao/dados`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pedidoId }) });
      const d = await parseJsonResponse(r);
      if (!r.ok || !d.ok) throw new Error(d.error || 'Erro ao ler o pedido');
      const pk = d.pacote || {};
      setCotacao((c) => (c ? { ...c, fase: '', dados: d, pacote: { pesoKg: pk.pesoKg ? String(pk.pesoKg) : '', alturaCm: pk.alturaCm ? String(pk.alturaCm) : '', larguraCm: pk.larguraCm ? String(pk.larguraCm) : '', comprimentoCm: pk.comprimentoCm ? String(pk.comprimentoCm) : '' } } : c));
    } catch (e: any) {
      setCotacao((c) => (c ? { ...c, fase: '', erro: String(e?.message || e) } : c));
    }
  }

  async function cotarFrete() {
    if (!cotacao) return;
    setCotacao({ ...cotacao, fase: 'cotar', erro: '', resultado: null });
    try {
      const pk = cotacao.pacote;
      const r = await fetch(`${API}/etiquetas-transporte/cotacao`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pedidoId: cotacao.pedidoId, pacote: { pesoKg: numCot(pk.pesoKg), alturaCm: numCot(pk.alturaCm), larguraCm: numCot(pk.larguraCm), comprimentoCm: numCot(pk.comprimentoCm) } }),
      });
      const d = await parseJsonResponse(r);
      if (!r.ok || !d.ok) throw new Error(d.error || 'Erro ao cotar');
      setCotacao((c) => (c ? { ...c, fase: '', resultado: d } : c));
    } catch (e: any) {
      setCotacao((c) => (c ? { ...c, fase: '', erro: String(e?.message || e) } : c));
    }
  }

  // Antes de criar a pre-postagem, mostra o endereco do Bling para conferir/ajustar.
  async function revisarEnderecoCorreios(servico: 'PAC' | 'SEDEX') {
    if (!cotacao) return;
    setCotacao({ ...cotacao, fase: 'gerar', erro: '', revisao: null });
    try {
      const r = await fetch(`${API}/etiquetas-transporte/correios/destinatario`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pedidoId: cotacao.pedidoId }) });
      const d = await parseJsonResponse(r);
      if (!r.ok || !d.ok) throw new Error(d.error || 'Erro ao ler o endereco');
      setCotacao((c) => (c ? { ...c, fase: '', revisao: { servico, destinatario: d.destinatario } } : c));
    } catch (e: any) {
      setCotacao((c) => (c ? { ...c, fase: '', erro: String(e?.message || e) } : c));
    }
  }

  async function gerarEtiquetaCorreios() {
    if (!cotacao || !cotacao.revisao) return;
    const { servico, destinatario } = cotacao.revisao;
    setCotacao({ ...cotacao, fase: 'gerar', erro: '' });
    try {
      const pk = cotacao.pacote;
      const r = await fetch(`${API}/etiquetas-transporte/correios/gerar`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pedidoId: cotacao.pedidoId, servico, destinatario, pacote: { pesoKg: numCot(pk.pesoKg), alturaCm: numCot(pk.alturaCm), larguraCm: numCot(pk.larguraCm), comprimentoCm: numCot(pk.comprimentoCm) } }),
      });
      const d = await parseJsonResponse(r);
      if (!r.ok || !d.ok) throw new Error(d.error || 'Erro ao gerar a etiqueta');
      // nao baixa/imprime na hora: a etiqueta fica guardada e sai junto das demais no Imp. Etiq. Transp / no popup apos o PDF, ou em Reimprimir
      setCotacao((c) => (c ? { ...c, fase: '', erro: '', revisao: null, dados: c.dados ? { ...c.dados, correiosAtiva: { servico, codigoObjeto: d.codigoObjeto, criadoEm: new Date().toISOString() } } : c.dados } : c));
      alert(`${d.etiquetaPendente ? `Pre-postagem ${servico} criada, mas a etiqueta ainda nao saiu dos Correios.` : `Etiqueta ${servico} gerada e guardada (nao foi impressa). Ela sai junto das demais no Imp. Etiq. Transp, ou use Reimprimir.`} Objeto: ${d.codigoObjeto || '(sem codigo)'}${(d.avisos || []).length ? `\n\n${(d.avisos as string[]).map((t) => `- ${t}`).join('\n')}` : ''}`);
    } catch (e: any) {
      setCotacao((c) => (c ? { ...c, fase: '', erro: String(e?.message || e) } : c));
    }
  }

  function baixarBase64Pdf(b64: string, nome: string) {
    const bin = atob(String(b64 || ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    baixarArquivoPdf(bytes, nome);
  }

  async function reimprimirCorreios() {
    if (!cotacao) return;
    setCotacao({ ...cotacao, fase: 'gerar', erro: '' });
    try {
      const r = await fetch(`${API}/etiquetas-transporte/correios/reimprimir`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pedidoId: cotacao.pedidoId }) });
      const d = await parseJsonResponse(r);
      if (!r.ok || !d.ok) throw new Error(d.error || 'Erro ao reimprimir');
      baixarBase64Pdf(d.pdfBase64, `etiqueta-correios-${String(d.pedidoNum || cotacao.pedidoId).replace(/[^\w.-]+/g, '-')}.pdf`);
      setCotacao((c) => (c ? { ...c, fase: '' } : c));
    } catch (e: any) {
      setCotacao((c) => (c ? { ...c, fase: '', erro: String(e?.message || e) } : c));
    }
  }

  async function cancelarCorreios() {
    if (!cotacao) return;
    const ativa = cotacao.dados?.correiosAtiva;
    if (!confirm(`Cancelar a pre-postagem ${ativa?.servico || ''} (objeto ${ativa?.codigoObjeto || ''}) nos Correios?\nDepois disso o pedido volta ao fluxo normal (Melhor Envio / etiqueta manual).`)) return;
    setCotacao({ ...cotacao, fase: 'gerar', erro: '' });
    try {
      const r = await fetch(`${API}/etiquetas-transporte/correios/cancelar`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pedidoId: cotacao.pedidoId }) });
      const d = await parseJsonResponse(r);
      if (!r.ok || !d.ok) throw new Error(d.error || 'Erro ao cancelar');
      setCotacao((c) => (c ? { ...c, fase: '', dados: c.dados ? { ...c.dados, correiosAtiva: null } : c.dados } : c));
    } catch (e: any) {
      setCotacao((c) => (c ? { ...c, fase: '', erro: String(e?.message || e) } : c));
    }
  }

  // Pedidos sem a nota pelo Bling: a tela pede o XML de cada um antes de gerar o PDF.
  const [xmlModal, setXmlModal] = useState<{
    unico?: { ids: number[]; numeros: string[] };
    itens: { pedidoId: string; pedidoNum: string; cliente: string; motivo: string }[];
    xmls: Record<string, string>;
    nomes: Record<string, string>;
  } | null>(null);

  async function escolherXml(pedidoId: string, arquivo?: File | null) {
    if (!arquivo) return;
    const texto = await arquivo.text();
    setXmlModal((m) => (m ? { ...m, xmls: { ...m.xmls, [pedidoId]: texto }, nomes: { ...m.nomes, [pedidoId]: arquivo.name } } : m));
  }

  function baixarArquivoPdf(bytes: Uint8Array, nome: string) {
    const url = URL.createObjectURL(new Blob([bytes as any], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = nome;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // O Magalu devolve uma folha A4 com a etiqueta na metade esquerda e a DANFE resumida na direita: recorta em 2 paginas 100x150 mm
  // (recorte vetorial, os codigos de barras continuam nitidos). Se a folha vier em outro formato, fica como veio.
  async function recortarEtiquetaMagalu(bytes: Uint8Array): Promise<Uint8Array> {
    const { PDFDocument } = await import('pdf-lib');
    const origem = await PDFDocument.load(bytes);
    const A4 = (p: any) => Math.abs(p.getWidth() - 595) < 5 && Math.abs(p.getHeight() - 842) < 5;
    if (!origem.getPages().every(A4)) return bytes;
    const final = await PDFDocument.create();
    const L = 283.46; const A = 425.2; const margem = 6;
    const paginas = origem.getPages();
    for (let i = 0; i < paginas.length; i++) {
      const w = paginas[i].getWidth(); const h = paginas[i].getHeight();
      // fracoes da folha: [esquerda, direita]; a altura usada e' a metade de cima
      const metades = [[28 / 920, 446 / 920], [469 / 920, 906 / 920]];
      for (let m = 0; m < metades.length; m++) {
        const recorte = await final.embedPage(paginas[i], { left: w * metades[m][0], right: w * metades[m][1], top: h * (1 - 15 / 1300), bottom: h * (1 - 650 / 1300) });
        const escala = Math.min((L - margem * 2) / recorte.width, (A - margem * 2) / recorte.height);
        const larg = recorte.width * escala; const alt = recorte.height * escala;
        final.addPage([L, A]).drawPage(recorte, { x: (L - larg) / 2, y: (A - alt) / 2, width: larg, height: alt });
      }
    }
    return final.save();
  }

  // Junta as etiquetas de todos os marketplaces num PDF so, cada pagina no tamanho original, na ordem da lista.
  // Se algum arquivo nao puder ser juntado, devolve ele para ser salvo separado.
  async function juntarEtiquetas<T extends { pdfBase64: string }>(arquivos: T[], bytesDe: (b64: string) => Uint8Array): Promise<T[]> {
    const { PDFDocument } = await import('pdf-lib');
    const final = await PDFDocument.create();
    const separados: T[] = [];
    for (let i = 0; i < arquivos.length; i++) {
      try {
        const origem = await PDFDocument.load(bytesDe(arquivos[i].pdfBase64));
        const paginas = await final.copyPages(origem, origem.getPageIndices());
        paginas.forEach((pagina: any) => final.addPage(pagina));
      } catch {
        separados.push(arquivos[i]);
      }
    }
    if (final.getPageCount()) {
      const agora = new Date();
      const dois = (n: number) => (n < 10 ? `0${n}` : String(n));
      baixarArquivoPdf(await final.save(), `etiquetas-${agora.getFullYear()}-${dois(agora.getMonth() + 1)}-${dois(agora.getDate())}-${dois(agora.getHours())}${dois(agora.getMinutes())}.pdf`);
    }
    return separados;
  }

  // unico = lista do popup (ids na ordem + numeros dos pedidos): sai 1 arquivo so. Sem ele, 1 PDF por pedido (botao Etiqueta Transporte).
  async function gerarEtiquetaTransporte(unico?: { ids: number[]; numeros: string[] }, notas?: { xmls?: Record<string, string>; nomes?: Record<string, string>; semDanfe?: boolean }) {
    const idsPedidos = unico ? unico.ids : pedidosManuaisSelecionados;
    if (!idsPedidos.length) {
      alert('Selecione ao menos um pedido para gerar a etiqueta de transporte.');
      return;
    }
    setGerandoEtiquetaTransporte(true);
    try {
      const response = await fetch(`${API}/etiquetas-transporte/pedidos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pedidoIds: idsPedidos, xmls: notas?.xmls, semDanfe: notas?.semDanfe }),
      });
      const data = await parseJsonResponse(response);
      const detalhes = (lista: any[] | undefined, rotulo: string) => (lista && lista.length
        ? `\n\n${rotulo}:\n` + lista.map((x: any) => `- #${x.pedidoNum || x.orderSn || '?'}: ${x.motivo}`).join('\n')
        : '');
      if (!response.ok || !data.ok) {
        alert(`${data.error || 'Erro ao gerar a etiqueta de transporte'}${detalhes(data.falhas, 'Falhas')}${detalhes(data.ignorados, 'Ignorados')}`);
        return;
      }
      if (data.precisaXml?.length) {
        setXmlModal({ unico, itens: data.precisaXml, xmls: notas?.xmls || {}, nomes: notas?.nomes || {} });
        return;
      }
      setXmlModal(null);
      const arquivos: { canal: string; pedidoNum?: string; pdfBase64: string }[] = Array.isArray(data.arquivos) && data.arquivos.length
        ? data.arquivos
        : [{ canal: 'transporte', pdfBase64: String(data.pdfBase64 || '') }];
      const bytesDe = (b64: string) => {
        const bin = atob(String(b64 || ''));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
      };
      for (let i = 0; i < arquivos.length; i++) {
        if (arquivos[i].canal !== 'Magalu') continue;
        try {
          const recortado = await recortarEtiquetaMagalu(bytesDe(arquivos[i].pdfBase64));
          let bin = '';
          for (let k = 0; k < recortado.length; k++) bin += String.fromCharCode(recortado[k]);
          arquivos[i] = { ...arquivos[i], pdfBase64: btoa(bin) };
        } catch { /* nao deu para recortar: segue a folha como o Magalu mandou */ }
      }
      let individuais = arquivos;
      if (unico) {
        const posicao = (arq: { pedidoNum?: string }) => {
          const partes = String(arq.pedidoNum || '').split(/\D+/);
          const i = unico.numeros.findIndex((n) => partes.indexOf(n) >= 0);
          return i < 0 ? unico.numeros.length : i;
        };
        individuais = await juntarEtiquetas(arquivos.slice().sort((a, b) => posicao(a) - posicao(b)), bytesDe);
      }
      // 1 PDF por pedido, salvo direto na pasta Downloads (sem abrir aba). Pausa curta entre os downloads p/ o navegador nao bloquear.
      for (let idx = 0; idx < individuais.length; idx++) {
        const arq = individuais[idx];
        const nome = String(arq.pedidoNum || arq.canal || 'transporte').replace(/[^\w.-]+/g, '-');
        baixarArquivoPdf(bytesDe(arq.pdfBase64), `etiqueta-${nome}.pdf`);
        if (idx < individuais.length - 1) await new Promise((r) => setTimeout(r, 400));
      }
      const avisos = [...(data.avisos || [])].map((t: string) => `- ${t}`).join('\n');
      const extra = `${detalhes(data.falhas, 'Nao geradas')}${detalhes(data.ignorados, 'Ignorados (outro canal ou sem numero da loja)')}${avisos ? `\n\n${avisos}` : ''}`;
      if (extra) alert(`Etiquetas geradas: ${data.total}.${extra}`);
    } catch (e: any) {
      alert(`Erro: ${e.message}`);
    } finally {
      setGerandoEtiquetaTransporte(false);
    }
  }

  async function buscarRelatorioSeparacaoManual() {
    if (!canRelatorioSeparacao) {
      alert('Seu usuario nao tem permissao para gerar relatorio de separacao.');
      return;
    }
    if (!pedidosManuaisSelecionados.length) {
      alert('Selecione ao menos um pedido para gerar o relatorio manual.');
      return;
    }

    setCarregandoSeparacao(true);
    setBuscouSeparacao(false);
    setRelatorioSeparacao(null);
    try {
      const response = await fetch(`${API}/bling/relatorio-separacao-manual`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pedidoIds: pedidosManuaisSelecionados, dataInicio, dataFim }),
      });
      const data = await parseJsonResponse(response);
      if (!response.ok || !data.ok) {
        alert(data.error || 'Erro ao carregar relatorio manual de separacao');
        return;
      }

      // Leva a data de envio posterior de cada pedido pro relatorio/PDF.
      if (Array.isArray(data.pedidos)) {
        data.pedidos = data.pedidos.map((p: any) => ({ ...p, envioPrevisto: pedidosManuais.find((x) => x.pedidoId === p.pedidoId)?.envioPrevisto || null }));
      }
      setRelatorioSeparacao(data);
      setRelatorioSeparacaoModo('manual');
      setBuscouSeparacao(true);
    } catch (e: any) {
      alert(`Erro: ${e.message}`);
    } finally {
      setCarregandoSeparacao(false);
    }
  }

  function updateSeparacaoPedido(
    pedidoId: number,
    field: 'transportador' | 'observacoesInternas',
    value: string,
  ) {
    setRelatorioSeparacao((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        pedidos: prev.pedidos.map((pedido) => (
          pedido.pedidoId === pedidoId
            ? { ...pedido, [field]: value }
            : pedido
        )),
      };
    });
  }

  // Troca de SKU na separacao: o pedido/NF/ML seguem com o SKU vendido; o relatorio e o PDF mostram o SKU que vai ser enviado.
  function linhaObsTroca(skuEnvio: string, skuOriginal: string) {
    return `TROCA: enviar ${skuEnvio} no lugar de ${skuOriginal}.`;
  }

  function aplicarPedidoRemontado(pedidoId: number, novo: any, obsAdd?: string, obsRemove?: string) {
    setRelatorioSeparacao((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        pedidos: prev.pedidos.map((pedido) => {
          if (pedido.pedidoId !== pedidoId) return pedido;
          let obs = String(pedido.observacoesInternas || '');
          if (obsRemove) obs = obs.split('\n').filter((l) => l.trim() !== obsRemove).join('\n').trim();
          if (obsAdd && !obs.includes(obsAdd)) obs = obs && obs !== '-' ? `${obs}\n${obsAdd}` : obsAdd;
          return { ...pedido, itens: novo?.itens || pedido.itens, quantidadeItens: novo?.quantidadeItens ?? pedido.quantidadeItens, observacoesInternas: obs || null };
        }),
      };
    });
  }

  async function aplicarTrocaSku() {
    if (!trocaEdit) return;
    const skuEnvio = trocaEdit.valor.trim().toUpperCase();
    if (!skuEnvio) { alert('Informe o SKU que vai ser enviado.'); return; }
    setTrocaSalvando(true);
    try {
      const response = await fetch(`${API}/bling/relatorio-separacao-manual/troca`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pedidoId: trocaEdit.pedidoId, skuOriginal: trocaEdit.skuOriginal, skuEnvio }),
      });
      const data = await parseJsonResponse(response);
      if (!response.ok || !data.ok) { alert(data.error || 'Erro ao trocar o SKU'); return; }
      aplicarPedidoRemontado(trocaEdit.pedidoId, data.pedido, linhaObsTroca(data.skuEnvio, data.skuOriginal));
      if (!data.disponiveis) alert(`Atencao: nao ha unidade disponivel de ${data.skuEnvio} no estoque. A troca foi aplicada mesmo assim; confira o ajuste de estoque.`);
      setTrocaEdit(null);
    } catch (e: any) {
      alert(`Erro: ${e.message}`);
    } finally {
      setTrocaSalvando(false);
    }
  }

  async function desfazerTrocaSku(pedidoId: number, skuOriginal: string, skuEnvio: string) {
    if (!confirm(`Voltar a separar ${skuOriginal} neste pedido?`)) return;
    setTrocaSalvando(true);
    try {
      const response = await fetch(`${API}/bling/relatorio-separacao-manual/troca`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pedidoId, skuOriginal }),
      });
      const data = await parseJsonResponse(response);
      if (!response.ok || !data.ok) { alert(data.error || 'Erro ao desfazer a troca'); return; }
      aplicarPedidoRemontado(pedidoId, data.pedido, undefined, linhaObsTroca(skuEnvio, skuOriginal));
    } catch (e: any) {
      alert(`Erro: ${e.message}`);
    } finally {
      setTrocaSalvando(false);
    }
  }

  function renderTrocaSku(pedido: SeparacaoPedido, item: SeparacaoItem) {
    const skuOriginal = String(item.trocaDe || item.skuBase || '').trim();
    if (!skuOriginal) return null;
    const editando = trocaEdit && trocaEdit.pedidoId === pedido.pedidoId && trocaEdit.skuOriginal === skuOriginal;
    return (
      <div style={{ marginTop: 5, fontFamily: 'inherit', fontWeight: 500 }}>
        {item.trocaDe && !editando ? (
          <div style={{ fontSize: 10.5, color: '#b45309' }}>
            Trocado de {item.trocaDe}{' '}
            <button type="button" disabled={trocaSalvando} onClick={() => desfazerTrocaSku(pedido.pedidoId, String(item.trocaDe), String(item.skuBase || item.skuSistema))} style={{ border: 'none', background: 'none', padding: 0, color: '#b91c1c', textDecoration: 'underline', cursor: 'pointer', fontSize: 10.5 }}>desfazer</button>
          </div>
        ) : null}
        {editando ? (
          <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              autoFocus
              style={{ ...s.input, padding: '4px 6px', fontSize: 11.5, width: 120 }}
              value={trocaEdit!.valor}
              placeholder="SKU a enviar"
              onChange={(e) => setTrocaEdit({ ...trocaEdit!, valor: e.target.value })}
              onKeyDown={(e) => { if (e.key === 'Enter') aplicarTrocaSku(); if (e.key === 'Escape') setTrocaEdit(null); }}
            />
            <button type="button" disabled={trocaSalvando} onClick={aplicarTrocaSku} style={{ border: '1px solid #bbf7d0', background: '#f0fdf4', color: '#15803d', borderRadius: 6, padding: '3px 8px', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>{trocaSalvando ? '...' : 'Trocar'}</button>
            <button type="button" disabled={trocaSalvando} onClick={() => setTrocaEdit(null)} style={{ border: '1px solid var(--border)', background: 'var(--white)', color: 'var(--gray-600)', borderRadius: 6, padding: '3px 8px', fontSize: 11, cursor: 'pointer' }}>x</button>
          </div>
        ) : (
          <button type="button" onClick={() => setTrocaEdit({ pedidoId: pedido.pedidoId, skuOriginal, valor: '' })} style={{ border: 'none', background: 'none', padding: 0, color: 'var(--blue-500)', textDecoration: 'underline', cursor: 'pointer', fontSize: 10.5 }}>
            {item.trocaDe ? 'trocar de novo' : 'Trocar SKU'}
          </button>
        )}
      </div>
    );
  }

  function abrirPickerTransportador(pedidoId: number) {
    setPickerTransportador({ pedidoId, etapa: 'transportadoras' });
  }

  function fecharPickerTransportador() {
    setPickerTransportador(null);
  }

  function escolherTransportadora(pedidoId: number, t: TransportadoraConfig) {
    if (t.observacoes.length > 1) {
      setPickerTransportador({ pedidoId, etapa: 'observacoes', transportadoraId: t.id });
      return;
    }
    updateSeparacaoPedido(pedidoId, 'transportador', t.nome);
    if (t.observacoes.length === 1) {
      updateSeparacaoPedido(pedidoId, 'observacoesInternas', t.observacoes[0].texto);
    }
    fecharPickerTransportador();
  }

  function escolherObservacao(pedidoId: number, nomeTransportadora: string, texto: string) {
    updateSeparacaoPedido(pedidoId, 'transportador', nomeTransportadora);
    updateSeparacaoPedido(pedidoId, 'observacoesInternas', texto);
    fecharPickerTransportador();
  }

  function updateItem(idx: number, field: string, value: any) {
    setItens((prev) => prev.map((item, index) => (index === idx ? { ...item, [field]: value } : item)));
  }

  function updateFinanceiro(idx: number, field: string, value: string) {
    setItens((prev) => prev.map((item, index) => {
      if (index !== idx) return item;
      const updated = { ...item, [field]: value };
      const precoML = Number(updated._precoML) || 0;
      const frete = Number(updated._frete) || 0;
      const taxaPct = Number(updated._taxaPct) || 0;
      const { taxaValor, valorLiq } = calcularLiq(precoML, frete, taxaPct);
      return { ...updated, _taxaValor: String(taxaValor), _valorLiq: String(valorLiq) };
    }));
  }

  async function baixarItem(idx: number) {
    if (!canAtualizarVendas) {
      alert('Seu usuario nao tem permissao para atualizar vendas.');
      return;
    }
    const item = itens[idx];
    if ((!item.pecaIds?.length && !item.pecaId) || !item._dataVenda) return;

    updateItem(idx, '_baixando', true);
    try {
      const response = await fetch(`${API}/bling/baixar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pecaIds: item.pecaIds?.length ? item.pecaIds : undefined,
          pecaId: item.pecaId,
          pedidoId: item.pedidoId,
          pedidoNum: item.pedidoNum,
          dataVenda: item._dataVenda,
          precoVenda: Number(item._precoML) || item.precoVenda,
          frete: Number(item._frete) || 0,
          taxaValor: Number(item._taxaValor) || 0,
          valorLiq: Number(item._valorLiq) || 0,
        }),
      });
      const data = await response.json();
      if (data.ok) updateItem(idx, '_confirmado', true);
      else updateItem(idx, '_erro', data.error || 'Erro ao baixar');
    } catch (e: any) {
      updateItem(idx, '_erro', e.message);
    }
    updateItem(idx, '_baixando', false);
  }

  async function confirmarVendaSucata(idx: number) {
    if (!canAtualizarVendas) {
      alert('Seu usuario nao tem permissao para atualizar vendas.');
      return;
    }
    const item = itens[idx];
    const pecaIds = sucataSelecao[item.entryKey] || [];
    if (!pecaIds.length || !item._dataVenda) return;

    // /bling/baixar aplica o mesmo valor em TODAS as pecaIds via updateMany — como aqui uma
    // sucata pode ser dividida entre varios chassis, distribui o valor total do pedido
    // igualmente entre os selecionados antes de enviar (senao cada um levaria o valor cheio).
    const qtdSelecionadas = pecaIds.length;
    const dividir = (valor: number) => Math.round((valor / qtdSelecionadas) * 100) / 100;

    updateItem(idx, '_baixando', true);
    try {
      const response = await fetch(`${API}/bling/baixar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pecaIds,
          pedidoId: item.pedidoId,
          pedidoNum: item.pedidoNum,
          dataVenda: item._dataVenda,
          precoVenda: dividir(Number(item._precoML) || item.precoVenda),
          frete: dividir(Number(item._frete) || 0),
          taxaValor: dividir(Number(item._taxaValor) || 0),
          valorLiq: dividir(Number(item._valorLiq) || 0),
        }),
      });
      const data = await response.json();
      if (data.ok) {
        updateItem(idx, '_confirmado', true);
        setSucataPendentesLista((prev) => prev.filter((p) => !pecaIds.includes(p.id)));
      } else {
        updateItem(idx, '_erro', data.error || 'Erro ao confirmar venda de sucata');
      }
    } catch (e: any) {
      updateItem(idx, '_erro', e.message);
    }
    updateItem(idx, '_baixando', false);
  }

  async function aprovarCancelamento(idx: number) {
    if (!canAtualizarVendas) {
      alert('Seu usuario nao tem permissao para atualizar vendas.');
      return;
    }
    const item = itens[idx];
    if ((!item.pecaIds?.length && !item.pecaId)) return;

    updateItem(idx, '_aprovandoCancelamento', true);
    try {
      const response = await fetch(`${API}/bling/aprovar-cancelamento`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pecaIds: item.pecaIds?.length ? item.pecaIds : undefined,
          pecaId: item.pecaId,
        }),
      });
      const data = await response.json();
      if (data.ok) {
        updateItem(idx, '_cancelamentoAprovado', true);
        updateItem(idx, 'jaEstornada', true);
        if (data.avisoBling) alert(data.avisoBling);
        else if (data.ajusteBling) alert(`Estoque do Bling: ${data.ajusteBling}`);
      } else {
        updateItem(idx, '_erro', data.error || 'Erro ao aprovar cancelamento');
      }
    } catch (e: any) {
      updateItem(idx, '_erro', e.message);
    }
    updateItem(idx, '_aprovandoCancelamento', false);
  }

  const pendentes = itens.filter((item) => item.tipo === 'VENDA' && item.encontrada && !item.jaVendida && !item._confirmado);
  const confirmados = itens.filter((item) => item.tipo === 'VENDA' && item._confirmado);
  const sucataImportacao = itens.filter((item) => item.tipo === 'VENDA' && !item.encontrada && !item._confirmado && ehLinhaSucata(item));
  const naoAchados = itens.filter((item) => item.tipo === 'VENDA' && !item.encontrada && !item._confirmado && !ehLinhaSucata(item));

  const cancelPendentes = itens.filter((item) => item.tipo === 'CANCELAMENTO' && item.baixaVinculada && item.encontrada && !item.jaEstornada && !item._cancelamentoAprovado);
  const cancelAprovados = itens.filter((item) => item.tipo === 'CANCELAMENTO' && item._cancelamentoAprovado);
  const cancelJaAplicados = itens.filter((item) => item.tipo === 'CANCELAMENTO' && item.baixaVinculada && item.jaEstornada && !item._cancelamentoAprovado);
  const cancelSemBaixa = itens.filter((item) => item.tipo === 'CANCELAMENTO' && !item.baixaVinculada);
  const cancelNaoAchados = itens.filter((item) => item.tipo === 'CANCELAMENTO' && item.baixaVinculada && !item.encontrada);
  const filtroPedidoManualNormalizado = filtroPedidoManual.trim().toLowerCase();
  const pedidosManuaisFiltrados = ordenarPedidosManuais(pedidosManuais, pedidoSeparadoEm).filter((pedido) => {
    if (separacaoDe || separacaoAte) {
      const separado = pedidoSeparadoEm(pedido.pedidoId);
      if (!separado) return false;
      const dia = inputDateString(new Date(separado));
      if (separacaoDe && dia < separacaoDe) return false;
      if (separacaoAte && dia > separacaoAte) return false;
    }
    if (!filtroPedidoManualNormalizado) return true;
    return [
      String(pedido.pedidoNum || ''),
      String(pedido.pedidoId || ''),
      String(pedido.nomeCliente || ''),
      fmtDate(pedido.dataVenda || ''),
      pedido.envioPrevisto ? fmtDate(pedido.envioPrevisto) : '',
      pedidoSeparadoEm(pedido.pedidoId) ? fmtIsoDate(pedidoSeparadoEm(pedido.pedidoId)) : '',
    ].some((value) => value.toLowerCase().includes(filtroPedidoManualNormalizado));
  });
  if (ordemSep) {
    const { campo, dir } = ordemSep;
    const valorDe = (p: SeparacaoManualPedido): string | number => {
      const separado = pedidoSeparadoEm(p.pedidoId);
      if (campo === 'pedido') return Number(p.pedidoNum) || 0;
      if (campo === 'fp') return p.faturado ? 'F' : 'P';
      if (campo === 'cliente') return p.nomeCliente || '';
      if (campo === 'venda') return p.dataVenda || '';
      if (campo === 'separacao') return separado || '';
      if (campo === 'envio') return p.envioPrevisto || '';
      if (campo === 'status') return rotuloSeparacao(p.envioPrevisto, separado);
      return Number(p.quantidadeItens) || 0;
    };
    pedidosManuaisFiltrados.sort((a, b) => {
      const va = valorDe(a);
      const vb = valorDe(b);
      // vazios sempre no fim, nos dois sentidos
      if ((va === '') !== (vb === '')) return va === '' ? 1 : -1;
      const c = typeof va === 'number' ? va - (vb as number) : String(va).localeCompare(String(vb), 'pt-BR', { sensitivity: 'base' });
      return c ? c * dir : (Number(b.pedidoNum) || 0) - (Number(a.pedidoNum) || 0);
    });
  }
  const pedidosManuaisSeparados = pedidosManuaisFiltrados.filter((pedido) => pedidoSeparadoEm(pedido.pedidoId)).length;
  const pedidosManuaisNaoSeparados = Math.max(0, pedidosManuaisFiltrados.length - pedidosManuaisSeparados);
  const pedidosManuaisSelecionadosSet = new Set(pedidosManuaisSelecionados);
  const todosPedidosManuaisVisiveisSelecionados = pedidosManuaisFiltrados.length > 0
    && pedidosManuaisFiltrados.every((pedido) => pedidosManuaisSelecionadosSet.has(pedido.pedidoId));
  const tituloRelatorioSeparacao = relatorioSeparacaoModo === 'manual'
    ? 'Relatorio de Separacao - PDF'
    : 'Relatorio de Separacao';
  const mensagemVaziaSeparacao = relatorioSeparacaoModo === 'manual'
    ? 'Nenhum pedido selecionado gerou itens para separacao.'
    : 'Nenhum pedido em aberto foi encontrado nesse periodo.';
  const phoneButtonStyle = isPhone ? { width: '100%', justifyContent: 'center', minHeight: 42 } : {};

  return (
    <>
      <div style={{ ...s.topbar, height: isPhone ? 'auto' : s.topbar.height, minHeight: 'var(--topbar-h)', alignItems: isPhone ? 'flex-start' : 'center', flexDirection: isPhone ? 'column' : 'row', gap: 10, padding: isPhone ? '14px 16px' : s.topbar.padding }}>
        <div>
          <div style={{ fontSize: 17, fontWeight: 600, color: 'var(--gray-800)', letterSpacing: '-0.3px' }}>Vendas Bling</div>
          <div style={{ fontSize: 12, color: 'var(--gray-400)', marginTop: 2 }}>Revise baixas e cancelamentos antes de refletir no estoque</div>
        </div>
        {buscou && (
          <div style={{ display: 'flex', gap: 12, fontSize: 13, flexWrap: 'wrap' }}>
            <span>{itens.length} itens</span>
            {pendentes.length > 0 && <span style={{ color: 'var(--amber)' }}>{pendentes.length} vendas pendentes</span>}
            {cancelPendentes.length > 0 && <span style={{ color: 'var(--red)' }}>{cancelPendentes.length} cancelamentos pendentes</span>}
            {confirmados.length > 0 && <span style={{ color: 'var(--green)' }}>{confirmados.length} vendas confirmadas</span>}
          </div>
        )}
      </div>

      <TabsBar
        tabs={[
          ...(canRelatorioSeparacao ? [{ id: 'pdf', label: 'Relatório de Separação - PDF' }] : []),
          { id: 'buscar', label: 'Buscar Vendas' },
          ...(canRelatorioSeparacao ? [{ id: 'correios', label: 'Etiquetas Correios' }] : []),
        ]}
        active={subAba}
        onChange={(id) => trocarSubAba(id as 'pdf' | 'buscar' | 'correios')}
      />

      <div style={{ padding: isPhone ? 16 : 28, paddingBottom: isPhone ? 'calc(96px + env(safe-area-inset-bottom))' : 28 }}>
        {subAba === 'correios' && canRelatorioSeparacao && <EtiquetasCorreios />}
        {subAba !== 'correios' && (
        <div style={{ ...s.card, padding: isPhone ? 16 : s.card.padding }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--gray-800)', marginBottom: 14 }}>{subAba === 'pdf' ? 'Período dos pedidos' : 'Buscar pedidos do Bling'}</div>
          <div style={{ display: isPhone ? 'grid' : 'flex', gridTemplateColumns: '1fr', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <div style={{ width: isPhone ? '100%' : undefined }}>
              <label style={s.label}>Data inicio</label>
              <input style={{ ...s.input, width: isPhone ? '100%' : 160, minHeight: isPhone ? 42 : undefined }} type="date" value={dataInicio} onChange={(e) => setPeriodoInicio(e.target.value)} />
            </div>
            <div style={{ width: isPhone ? '100%' : undefined }}>
              <label style={s.label}>Data fim</label>
              <input style={{ ...s.input, width: isPhone ? '100%' : 160, minHeight: isPhone ? 42 : undefined }} type="date" value={dataFim} onChange={(e) => setPeriodoFim(e.target.value)} />
            </div>
            {subAba === 'buscar' && <div style={{ width: isPhone ? '100%' : undefined }}>
              <label style={s.label}>Nº do pedido (opcional)</label>
              <input style={{ ...s.input, width: isPhone ? '100%' : 190, minHeight: isPhone ? 42 : undefined }} type="text" placeholder="Ex: 633 ou 630-635" title="Com o numero preenchido, as datas sao ignoradas e so esse(s) pedido(s) e consultado de novo no Bling" value={pedidosNumeros} onChange={(e) => setPedidosNumeros(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && canAtualizarVendas && !buscando) buscarVendas(); }} />
            </div>}
            {subAba === 'buscar' && canAtualizarVendas && (
              <button style={{ ...s.btn, ...phoneButtonStyle, background: '#FF6900', color: '#fff', opacity: buscando ? 0.7 : 1 }} onClick={buscarVendas} disabled={buscando}>
                {buscando ? 'Buscando...' : 'Buscar vendas'}
              </button>
            )}
          </div>
          {subAba === 'buscar' && <div style={{ fontSize: 12, color: 'var(--gray-400)', marginTop: 8 }}>
            {pedidosNumeros.trim() ? 'Com o numero do pedido preenchido, as datas sao ignoradas. ' : ''}A busca agora traz pedidos concluidos e cancelados. Frete padrao atual: {fmtMoney(defaults.fretePadrao)} · Taxa padrao: {fmtPercent(defaults.taxaPadraoPct)}
          </div>}
        </div>
        )}

        {subAba === 'pdf' && manualAberto && canRelatorioSeparacao && (
          <div style={{ ...s.card, padding: isPhone ? 16 : s.card.padding, borderColor: '#dbeafe', background: '#f8fbff' }}>
            <div style={{ display: isPhone ? 'grid' : 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 14 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--gray-800)' }}>Relatorio de Separacao - PDF</div>
                <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 4 }}>
                  Listando pedidos criados de {fmtDate(dataInicio)} ate {fmtDate(dataFim)}.
                </div>
              </div>
              <div style={{ display: isPhone ? 'grid' : 'flex', gridTemplateColumns: '1fr', gap: 8, flexWrap: 'wrap', width: isPhone ? '100%' : undefined }}>
                <button
                  type="button"
                  onClick={() => carregarPedidosManuais(true)}
                  disabled={carregandoPedidosManuais}
                  style={{ ...s.btn, ...phoneButtonStyle, background: 'var(--white)', color: 'var(--gray-800)', border: '1px solid #cbd5e1', opacity: carregandoPedidosManuais ? 0.6 : 1 }}
                >
                  {carregandoPedidosManuais ? 'Atualizando...' : 'Atualizar lista'}
                </button>
                <button
                  type="button"
                  onClick={() => selecionarPedidosManuais(
                    todosPedidosManuaisVisiveisSelecionados
                      ? pedidosManuaisSelecionados.filter((pedidoId) => !pedidosManuaisFiltrados.some((pedido) => pedido.pedidoId === pedidoId))
                      : Array.from(new Set([
                        ...pedidosManuaisSelecionados,
                        ...pedidosManuaisFiltrados.map((pedido) => pedido.pedidoId),
                      ])),
                  )}
                  disabled={!pedidosManuaisFiltrados.length}
                  style={{ ...s.btn, ...phoneButtonStyle, background: 'var(--white)', color: 'var(--gray-800)', border: '1px solid #cbd5e1', opacity: !pedidosManuaisFiltrados.length ? 0.5 : 1 }}
                >
                  {todosPedidosManuaisVisiveisSelecionados ? 'Limpar exibidos' : 'Selecionar exibidos'}
                </button>
                <button
                  type="button"
                  onClick={() => selecionarPedidosManuais(
                    pedidosManuaisFiltrados
                      .filter((pedido) => !pedidoSeparadoEm(pedido.pedidoId))
                      .map((pedido) => pedido.pedidoId),
                  )}
                  disabled={!pedidosManuaisNaoSeparados}
                  style={{ ...s.btn, ...phoneButtonStyle, background: 'var(--white)', color: 'var(--gray-800)', border: '1px solid #cbd5e1', opacity: !pedidosManuaisNaoSeparados ? 0.5 : 1 }}
                >
                  Selecionar Pendentes
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const pedidos = pedidosManuais.filter((x) => pedidosManuaisSelecionadosSet.has(x.pedidoId))
                      .map((x) => ({ pedidoId: x.pedidoId, pedidoNum: x.pedidoNum, envioPrevisto: x.envioPrevisto }));
                    if (!pedidos.length) return;
                    const data = pedidos[0].envioPrevisto || '';
                    setEnvioModal({ pedidos, data: pedidos.every((x) => (x.envioPrevisto || '') === data) ? data : '' });
                  }}
                  disabled={!pedidosManuaisSelecionados.length}
                  title={pedidosManuaisSelecionados.length ? 'Define ou remove a data de envio dos pedidos selecionados' : 'Selecione um ou mais pedidos'}
                  style={{ ...s.btn, ...phoneButtonStyle, background: 'var(--white)', color: 'var(--gray-800)', border: '1px solid #cbd5e1', opacity: !pedidosManuaisSelecionados.length ? 0.5 : 1 }}
                >
                  Envio posterior{pedidosManuaisSelecionados.length > 1 ? ` (${pedidosManuaisSelecionados.length})` : ''}
                </button>
                <button
                  type="button"
                  onClick={() => setPedidosManuaisSelecionados([])}
                  disabled={!pedidosManuaisSelecionados.length}
                  style={{ ...s.btn, ...phoneButtonStyle, background: 'var(--white)', color: 'var(--gray-800)', border: '1px solid #cbd5e1', opacity: !pedidosManuaisSelecionados.length ? 0.5 : 1 }}
                >
                  Limpar selecao
                </button>
                <button
                  type="button"
                  onClick={() => {
                    // entrega pessoal / sem PDF: marca como Separado (mesmo registro que o PDF gera) e tira da pendencia
                    const pendentes = pedidosManuais.filter((p) => pedidosManuaisSelecionadosSet.has(p.pedidoId) && !pedidoSeparadoEm(p.pedidoId));
                    if (!pendentes.length) { alert('Os pedidos selecionados ja estao como Separado.'); return; }
                    if (!confirm(`Marcar ${pendentes.length} pedido(s) como Separado sem gerar o PDF?`)) return;
                    marcarPedidosComoSeparados(pendentes.map((p) => ({ pedidoId: p.pedidoId })) as any);
                    setPedidosManuaisSelecionados([]);
                  }}
                  disabled={!pedidosManuaisSelecionados.length}
                  title="Para pedidos que voce vai entregar pessoalmente: marca como Separado sem gerar o PDF"
                  style={{ ...s.btn, ...phoneButtonStyle, background: '#f0fdf4', color: '#15803d', border: '1px solid #bbf7d0', opacity: !pedidosManuaisSelecionados.length ? 0.5 : 1 }}
                >
                  Marcar como Separado ({pedidosManuaisSelecionados.length})
                </button>
                <button
                  type="button"
                  onClick={buscarRelatorioSeparacaoManual}
                  disabled={!pedidosManuaisSelecionados.length || carregandoSeparacao}
                  style={{ ...s.btn, ...phoneButtonStyle, background: '#0f172a', color: '#fff', opacity: (!pedidosManuaisSelecionados.length || carregandoSeparacao) ? 0.5 : 1 }}
                >
                  {carregandoSeparacao ? 'Montando relatorio...' : `Gerar manual (${pedidosManuaisSelecionados.length})`}
                </button>
                <button
                  type="button"
                  onClick={() => gerarEtiquetaTransporte()}
                  disabled={!pedidosManuaisSelecionados.length || gerandoEtiquetaTransporte}
                  title="Gera o PDF 100x150 mm da etiqueta de transporte dos pedidos selecionados"
                  style={{ ...s.btn, ...phoneButtonStyle, background: '#1f2937', color: '#fff', opacity: (!pedidosManuaisSelecionados.length || gerandoEtiquetaTransporte) ? 0.5 : 1 }}
                >
                  {gerandoEtiquetaTransporte ? 'Gerando etiqueta...' : `Imp. Etiq. Transp (${pedidosManuaisSelecionados.length})`}
                </button>
                <button
                  type="button"
                  onClick={abrirCotacao}
                  disabled={pedidosManuaisSelecionados.length !== 1 || !!cotacao}
                  title="Selecione 1 pedido: cota o frete no Melhor Envio e nos Correios (PAC/SEDEX do contrato) e deixa escolher"
                  style={{ ...s.btn, ...phoneButtonStyle, background: '#0369a1', color: '#fff', opacity: pedidosManuaisSelecionados.length !== 1 ? 0.5 : 1 }}
                >
                  Etiqueta Transporte
                </button>
              </div>
            </div>

            <div style={{ display: isPhone ? 'grid' : 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
              <input
                style={{ ...s.input, maxWidth: isPhone ? undefined : 320, minHeight: isPhone ? 42 : undefined }}
                value={filtroPedidoManual}
                onChange={(e) => setFiltroPedidoManual(e.target.value)}
                placeholder="Buscar por pedido, cliente ou data..."
              />
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', fontSize: 12, color: 'var(--gray-600)' }}>
                <span style={{ fontWeight: 700 }}>Separado de</span>
                <input type="date" value={separacaoDe} onChange={(e) => setSeparacaoDe(e.target.value)} style={{ ...s.input, width: 150, minHeight: isPhone ? 42 : undefined }} />
                <span>até</span>
                <input type="date" value={separacaoAte} onChange={(e) => setSeparacaoAte(e.target.value)} style={{ ...s.input, width: 150, minHeight: isPhone ? 42 : undefined }} />
                <button
                  type="button"
                  onClick={() => { const hoje = inputDateString(new Date()); setSeparacaoDe(hoje); setSeparacaoAte(hoje); }}
                  style={{ ...s.btn, ...phoneButtonStyle, background: 'var(--white)', color: 'var(--gray-800)', border: '1px solid #cbd5e1' }}
                >
                  Hoje
                </button>
                {(separacaoDe || separacaoAte) && (
                  <button
                    type="button"
                    onClick={() => { setSeparacaoDe(''); setSeparacaoAte(''); }}
                    style={{ ...s.btn, ...phoneButtonStyle, background: 'var(--white)', color: 'var(--gray-500)', border: '1px solid #cbd5e1' }}
                  >
                    Limpar datas
                  </button>
                )}
              </div>
              <div style={{ fontSize: 12, color: 'var(--gray-500)' }}>
                Exibindo {pedidosManuaisFiltrados.length} de {pedidosManuais.length} pedidos · {pedidosManuaisSelecionados.length} selecionado(s) · {pedidosManuaisNaoSeparados} nao separado(s) · {pedidosManuaisSeparados} separado(s)
              </div>
            </div>

            {erroPedidosManuais && (
              <div style={{ marginBottom: 12, background: '#fff7f7', color: '#b91c1c', border: '1px solid #fecaca', borderRadius: 10, padding: '10px 12px', fontSize: 12.5 }}>
                {erroPedidosManuais}
              </div>
            )}

            <div style={{ border: '1px solid #dbeafe', borderRadius: 12, overflow: 'hidden', background: 'var(--white)' }}>
              {carregandoPedidosManuais ? (
                <div style={{ padding: '18px 16px', fontSize: 13, color: 'var(--gray-500)' }}>
                  Carregando pedidos importados do ANB...
                </div>
              ) : !pedidosManuaisFiltrados.length ? (
                <div style={{ padding: '18px 16px', fontSize: 13, color: 'var(--gray-500)' }}>
                  Nenhum pedido importado encontrado para a selecao manual.
                </div>
              ) : isPhone ? (
                <div style={{ maxHeight: '70vh', overflowY: 'auto', display: 'grid', gap: 10, padding: 12 }}>
                  {pedidosManuaisFiltrados.map((pedido) => {
                    const checked = pedidosManuaisSelecionadosSet.has(pedido.pedidoId);
                    const separadoEm = pedidoSeparadoEm(pedido.pedidoId);
                    return (
                      <label
                        key={pedido.pedidoId}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: '28px 1fr',
                          gap: 10,
                          alignItems: 'flex-start',
                          border: `1px solid ${checked ? '#93c5fd' : 'var(--border)'}`,
                          background: checked ? '#eff6ff' : 'var(--white)',
                          borderRadius: 12,
                          padding: 12,
                        }}
                      >
                        <input type="checkbox" checked={checked} onChange={() => togglePedidoManual(pedido.pedidoId)} style={{ marginTop: 3, width: 18, height: 18 }} />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                            <div style={{ fontSize: 14, fontWeight: 800, color: 'var(--blue-500)' }}>#{pedido.pedidoNum}</div>
                            <span title={pedido.faturado ? 'Faturado (Concluido no Bling)' : 'Pendente de faturamento'} style={{ fontSize: 14, fontWeight: 800, color: pedido.faturado ? '#16a34a' : '#dc2626' }}>{pedido.faturado ? 'F' : 'P'}</span>
                            <span style={{ border: `1px solid ${paletaSeparacao(pedido.envioPrevisto, !!separadoEm).borda}`, background: paletaSeparacao(pedido.envioPrevisto, !!separadoEm).bg, color: paletaSeparacao(pedido.envioPrevisto, !!separadoEm).cor, borderRadius: 999, padding: '2px 8px', fontSize: 10.5, fontWeight: 800 }}>
                              {rotuloSeparacao(pedido.envioPrevisto, separadoEm)}
                            </span>
                            <CanalBadge canal={pedido.canal} />
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 10 }}>
                            <div>
                              <div style={{ fontSize: 10.5, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '.6px' }}>Cliente</div>
                              <div style={{ fontSize: 12, color: 'var(--gray-700)' }}>{pedido.nomeCliente || '—'}</div>
                            </div>
                            <div>
                              <div style={{ fontSize: 10.5, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '.6px' }}>Data</div>
                              <div style={{ fontSize: 12, color: 'var(--gray-700)' }}>{fmtDate(pedido.dataVenda)}</div>
                            </div>
                            <div>
                              <div style={{ fontSize: 10.5, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '.6px' }}>Data separação</div>
                              <div style={{ fontSize: 12, color: 'var(--gray-700)' }}>{separadoEm ? fmtIsoDate(separadoEm) : '—'}</div>
                            </div>
                            <div>
                              <div style={{ fontSize: 10.5, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '.6px' }}>Envio previsto</div>
                              <div style={{ fontSize: 12, color: pedido.envioPrevisto ? '#92400e' : 'var(--gray-500)', fontWeight: pedido.envioPrevisto ? 700 : 400 }}>{pedido.envioPrevisto ? fmtDate(pedido.envioPrevisto) : '—'}</div>
                            </div>
                            <div>
                              <div style={{ fontSize: 10.5, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '.6px' }}>Itens ANB</div>
                              <div style={{ fontSize: 12, color: 'var(--gray-800)', fontWeight: 700 }}>{pedido.quantidadeItens}</div>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={(e) => { e.preventDefault(); e.stopPropagation(); toggleExpandirPedidoManual(pedido.pedidoId); }}
                            style={{ marginTop: 10, border: '1px solid #cbd5e1', background: 'var(--white)', color: 'var(--gray-700)', borderRadius: 8, padding: '6px 10px', fontSize: 12, fontWeight: 700 }}
                          >
                            {pedidosManuaisExpandidos.includes(pedido.pedidoId) ? '▾ Ocultar itens' : '▸ Ver itens (SKU e descrição)'}
                          </button>
                          {pedidosManuaisExpandidos.includes(pedido.pedidoId) && (
                            <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
                              {(pedido.itens || []).length === 0 ? (
                                <span style={{ fontSize: 12, color: 'var(--gray-500)' }}>Sem itens registrados.</span>
                              ) : (pedido.itens || []).map((item, idx) => (
                                <div key={`${item.sku}-${idx}`} style={{ fontSize: 12 }}>
                                  <span style={{ fontFamily: 'JetBrains Mono, monospace', fontWeight: 700, color: 'var(--blue-500)' }}>{item.sku}</span>
                                  <span style={{ color: 'var(--gray-700)' }}> — {item.descricao}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </label>
                    );
                  })}
                </div>
              ) : (
                <div style={{ maxHeight: '72vh', minHeight: 360, overflowY: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                    <thead style={{ background: 'var(--gray-50)', position: 'sticky', top: 0, zIndex: 1 }}>
                      <tr>
                        {[
                          { label: '', width: 48 },
                          { label: 'Pedido', campo: 'pedido', width: '10%' }, { label: 'F/P', campo: 'fp', width: 48 },
                          { label: 'Cliente', campo: 'cliente', width: '22%' },
                          { label: 'Data da venda', campo: 'venda', width: '11%' },
                          { label: 'Data Separação', campo: 'separacao', width: '11%' },
                          { label: 'Envio previsto', campo: 'envio', width: '12%' },
                          { label: 'Status', campo: 'status', width: '22%' },
                          { label: 'Itens no ANB', campo: 'itens', width: '8%' },
                        ].map((header, index) => (
                          <th
                            key={`${header.label}-${index}`}
                            // 1o clique: crescente; 2o: decrescente; 3o: volta a ordem padrao
                            onClick={header.campo ? () => { const campo = header.campo as string; setOrdemSep((o) => (!o || o.campo !== campo ? { campo, dir: 1 } : o.dir === 1 ? { campo, dir: -1 } : null)); } : undefined}
                            title={header.campo ? 'Clique para ordenar' : undefined}
                            style={{ padding: '8px 10px', width: header.width as any, textAlign: index === 0 ? 'center' : 'left', fontFamily: 'JetBrains Mono, monospace', fontSize: 9.5, letterSpacing: '.7px', textTransform: 'uppercase', color: ordemSep && ordemSep.campo === header.campo ? 'var(--blue-500)' : 'var(--gray-400)', fontWeight: ordemSep && ordemSep.campo === header.campo ? 800 : 500, borderBottom: '1px solid var(--border)', cursor: header.campo ? 'pointer' : 'default', userSelect: 'none', whiteSpace: 'nowrap' }}
                          >
                            {header.label || '#'}{ordemSep && ordemSep.campo === header.campo ? (ordemSep.dir === 1 ? ' ▲' : ' ▼') : ''}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {pedidosManuaisFiltrados.map((pedido) => {
                        const checked = pedidosManuaisSelecionadosSet.has(pedido.pedidoId);
                        const separadoEm = pedidoSeparadoEm(pedido.pedidoId);
                        const expandido = pedidosManuaisExpandidos.includes(pedido.pedidoId);
                        return (
                          <Fragment key={pedido.pedidoId}>
                          <tr style={{ borderTop: '1px solid var(--gray-100)', background: checked ? '#eff6ff' : 'var(--white)' }}>
                            <td style={{ padding: '8px 10px', textAlign: 'center' }}>
                              <input type="checkbox" checked={checked} onChange={() => togglePedidoManual(pedido.pedidoId)} />
                            </td>
                            <td style={{ padding: '8px 10px', fontWeight: 700, color: 'var(--blue-500)' }}>#{pedido.pedidoNum}</td>
                            <td title={pedido.faturado ? 'Faturado (Concluido no Bling)' : 'Pendente de faturamento'} style={{ padding: '8px 10px', fontWeight: 800, fontSize: 14, color: pedido.faturado ? '#16a34a' : '#dc2626' }}>{pedido.faturado ? 'F' : 'P'}</td>
                            <td style={{ padding: '8px 10px', color: 'var(--gray-800)' }}>{pedido.nomeCliente || <span style={{ color: 'var(--gray-400)' }}>—</span>}</td>
                            <td style={{ padding: '8px 10px', color: 'var(--gray-700)' }}>{fmtDate(pedido.dataVenda)}</td>
                            <td style={{ padding: '8px 10px', color: separadoEm ? 'var(--gray-700)' : 'var(--gray-400)' }}>{separadoEm ? fmtIsoDate(separadoEm) : '—'}</td>
                            <td style={{ padding: '8px 10px', color: pedido.envioPrevisto ? paletaSeparacao(pedido.envioPrevisto, !!separadoEm).cor : 'var(--gray-400)', fontWeight: pedido.envioPrevisto ? 700 : 400 }}>{pedido.envioPrevisto ? fmtDate(pedido.envioPrevisto) : '—'}</td>
                            <td style={{ padding: '8px 10px' }}>
                              <span title={separadoEm ? `PDF gerado em ${fmtIsoDate(separadoEm)}${pedido.envioPrevisto ? ` · envio previsto ${fmtDate(pedido.envioPrevisto)}` : ''}` : 'Ainda sem PDF de separacao gerado'} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: `1px solid ${paletaSeparacao(pedido.envioPrevisto, !!separadoEm).borda}`, background: paletaSeparacao(pedido.envioPrevisto, !!separadoEm).bg, color: paletaSeparacao(pedido.envioPrevisto, !!separadoEm).cor, borderRadius: 999, padding: '3px 8px', fontSize: 11, fontWeight: 800, whiteSpace: 'nowrap' }}>
                                <span>{separadoEm ? '✓' : '○'}</span>
                                {rotuloSeparacao(pedido.envioPrevisto, separadoEm)}
                              </span>
                              {pedido.canal ? <span style={{ marginLeft: 6 }}><CanalBadge canal={pedido.canal} /></span> : null}
                            </td>
                            <td style={{ padding: '8px 10px', color: 'var(--gray-800)' }}>
                              <button
                                type="button"
                                onClick={() => toggleExpandirPedidoManual(pedido.pedidoId)}
                                title={expandido ? 'Ocultar SKUs do pedido' : 'Ver SKU e descricao dos itens'}
                                style={{ border: '1px solid #cbd5e1', background: 'var(--white)', color: 'var(--gray-700)', borderRadius: 8, padding: '2px 8px', fontSize: 12, fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}
                              >
                                {expandido ? '▾' : '▸'} {pedido.quantidadeItens}
                              </button>
                            </td>
                          </tr>
                          {expandido && (
                            <tr style={{ background: '#f8fafc' }}>
                              <td />
                              <td colSpan={8} style={{ padding: '6px 10px 10px' }}>
                                <div style={{ display: 'grid', gap: 4 }}>
                                  {(pedido.itens || []).length === 0 ? (
                                    <span style={{ fontSize: 12, color: 'var(--gray-500)' }}>Sem itens registrados.</span>
                                  ) : (pedido.itens || []).map((item, idx) => (
                                    <div key={`${item.sku}-${idx}`} style={{ display: 'flex', gap: 10, fontSize: 12.5 }}>
                                      <span style={{ fontFamily: 'JetBrains Mono, monospace', fontWeight: 700, color: 'var(--blue-500)', whiteSpace: 'nowrap' }}>{item.sku}</span>
                                      <span style={{ color: 'var(--gray-700)' }}>{item.descricao}</span>
                                    </div>
                                  ))}
                                </div>
                              </td>
                            </tr>
                          )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {etiquetasModal && (() => {
          const marcados = etiquetasModal.filter((p) => p.marcado);
          const todos = marcados.length === etiquetasModal.length;
          return (
            <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1100, padding: 16 }}>
              <div style={{ background: '#fff', borderRadius: 14, width: '100%', maxWidth: 620, maxHeight: '90vh', padding: 18, boxShadow: '0 20px 60px rgba(0,0,0,0.3)', display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ fontSize: 15, fontWeight: 800, color: 'var(--gray-800)' }}>Imprimir etiquetas</div>
                <label style={{ display: 'flex', gap: 10, alignItems: 'center', fontSize: 12.5, color: 'var(--gray-600)', padding: '0 10px', cursor: 'pointer' }}>
                  <input type="checkbox" checked={todos} onChange={() => setEtiquetasModal(etiquetasModal.map((p) => ({ ...p, marcado: !todos })))} />
                  Todos ({marcados.length} de {etiquetasModal.length})
                </label>
                <div style={{ overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 10 }}>
                  {etiquetasModal.map((p) => (
                    <label key={p.pedidoId} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '9px 10px', borderBottom: '1px solid var(--gray-100)', cursor: 'pointer', fontSize: 13 }}>
                      <input type="checkbox" checked={p.marcado} onChange={() => setEtiquetasModal(etiquetasModal.map((x) => (x.pedidoId === p.pedidoId ? { ...x, marcado: !x.marcado } : x)))} />
                      <span style={{ fontWeight: 800, color: 'var(--blue-500)', minWidth: 52 }}>#{p.pedidoNum}</span>
                      <span style={{ flex: 1, color: 'var(--gray-800)' }}>{p.cliente || '—'}</span>
                      {p.canal ? <CanalBadge canal={p.canal} /> : <span style={{ fontSize: 12, color: 'var(--gray-500)' }}>Manual</span>}
                    </label>
                  ))}
                </div>
                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                  <button type="button" disabled={gerandoEtiquetaTransporte} onClick={() => setEtiquetasModal(null)} style={{ ...s.btn, background: 'var(--white)', color: 'var(--gray-700)', border: '1px solid #cbd5e1' }}>Cancelar</button>
                  <button
                    type="button"
                    disabled={!marcados.length || gerandoEtiquetaTransporte}
                    onClick={async () => {
                      await gerarEtiquetaTransporte({ ids: marcados.map((p) => p.pedidoId), numeros: marcados.map((p) => p.pedidoNum) });
                      setEtiquetasModal(null);
                    }}
                    style={{ ...s.btn, background: '#0f172a', color: '#fff', opacity: !marcados.length || gerandoEtiquetaTransporte ? 0.6 : 1 }}
                  >
                    {gerandoEtiquetaTransporte ? 'Gerando etiquetas...' : `Imprimir etiquetas (${marcados.length})`}
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

        {cotacao && (() => {
          const ocupado = cotacao.fase !== '';
          const dados = cotacao.dados;
          const ativa = dados?.correiosAtiva;
          const campoPacote = (chave: keyof CotacaoPacote, rotulo: string) => (
            <label key={chave} style={{ display: 'grid', gap: 2, fontSize: 11, color: 'var(--gray-600)' }}>
              {rotulo}
              <input
                style={{ ...s.input, width: '100%', padding: '5px 8px' }}
                inputMode="decimal"
                value={cotacao.pacote[chave]}
                disabled={ocupado}
                onChange={(e) => setCotacao((c) => (c ? { ...c, pacote: { ...c.pacote, [chave]: e.target.value }, resultado: null, revisao: null } : c))}
              />
            </label>
          );
          const th: any = { textAlign: 'left', padding: '4px 8px', fontSize: 10.5, color: 'var(--gray-500)', borderBottom: '1px solid var(--border)' };
          const td: any = { padding: '4px 8px', fontSize: 12.5, borderBottom: '1px solid var(--gray-100)' };
          const me = cotacao.resultado?.melhorEnvio;
          const co = cotacao.resultado?.correios;
          const meOrdenado = ((me?.opcoes || []) as any[]).filter((o) => o.preco != null && !o.erro).sort((a, b) => a.preco - b.preco);
          const meVisiveis = verTodasMe ? meOrdenado : meOrdenado.slice(0, 6);
          const prazo = (d: any) => (d ? `${d} d.u.` : '—');
          const dataHora = (v: any) => { const d = new Date(v); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); };
          const cep = (v: any) => String(v || '').replace(/^(\d{5})(\d{3})$/, '$1-$2');
          return (
            <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1150, padding: 12 }}>
              <div style={{ background: '#fff', borderRadius: 14, width: '100%', maxWidth: 1020, maxHeight: '94vh', overflowY: 'auto', padding: 16, boxShadow: '0 20px 60px rgba(0,0,0,0.3)', display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                  <div style={{ fontSize: 15, fontWeight: 800, color: 'var(--gray-800)' }}>
                    Etiqueta Transporte{dados ? ` · Pedido #${dados.pedidoNum}` : ''}
                    {dados ? <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--gray-600)' }}>{` · ${dados.cliente} · CEP ${cep(dados.cepOrigem)} → ${cep(dados.cepDestino)} · ${fmtMoney(dados.valor)}`}</span> : null}
                  </div>
                  <button type="button" disabled={ocupado} onClick={() => { setCotacao(null); setVerTodasMe(false); }} style={{ ...s.btn, background: 'var(--white)', color: 'var(--gray-700)', border: '1px solid #cbd5e1' }}>Fechar</button>
                </div>
                {cotacao.fase === 'dados' ? <div style={{ fontSize: 13, color: 'var(--gray-600)' }}>Lendo o pedido...</div> : null}
                {ativa ? (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: 10, padding: '8px 12px' }}>
                    <div style={{ fontSize: 13, color: '#166534' }}>
                      <strong>Etiqueta Correios já gerada</strong> · {ativa.servico} · objeto <span style={{ fontFamily: 'monospace' }}>{ativa.codigoObjeto || '—'}</span> · {dataHora(ativa.criadoEm)}
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button type="button" disabled={ocupado} onClick={reimprimirCorreios} style={{ ...s.btn, background: '#15803d', color: '#fff', opacity: ocupado ? 0.6 : 1 }}>Reimprimir</button>
                      <button type="button" disabled={ocupado} onClick={cancelarCorreios} style={{ ...s.btn, background: '#fef2f2', color: '#b91c1c', border: '1px solid #fecaca', opacity: ocupado ? 0.6 : 1 }}>Cancelar pré-postagem</button>
                    </div>
                  </div>
                ) : null}
                {cotacao.erro ? <div style={{ fontSize: 12.5, color: '#b91c1c', whiteSpace: 'pre-wrap' }}>{cotacao.erro}</div> : null}
                {dados ? (
                  <div style={{ display: 'grid', gridTemplateColumns: isPhone ? '1fr' : '300px minmax(0, 1fr)', gap: 14, alignItems: 'start' }}>
                    <div style={{ display: 'grid', gap: 8 }}>
                      <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: '6px 8px', display: 'grid', gap: 3 }}>
                        {(dados.itens || []).map((i: any, k: number) => (
                          <div key={`${i.sku}-${k}`} style={{ fontSize: 12, display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                            <span><span style={{ fontFamily: 'monospace', color: 'var(--blue-500)', fontWeight: 700 }}>{i.sku || '—'}</span> ×{i.quantidade}</span>
                            <span style={{ color: i.encontrado && i.pesoKg ? 'var(--gray-600)' : '#b45309' }}>
                              {i.encontrado && i.pesoKg ? `${i.pesoKg} kg · ${i.alturaCm}×${i.larguraCm}×${i.comprimentoCm}` : 'sem peso/medidas'}
                            </span>
                          </div>
                        ))}
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 6 }}>
                        {campoPacote('pesoKg', 'Peso (kg)')}
                        {campoPacote('alturaCm', 'Altura (cm)')}
                        {campoPacote('larguraCm', 'Largura (cm)')}
                        {campoPacote('comprimentoCm', 'Comprimento (cm)')}
                      </div>
                      <button type="button" disabled={ocupado} onClick={cotarFrete} style={{ ...s.btn, background: '#0f172a', color: '#fff', opacity: ocupado ? 0.6 : 1 }}>
                        {cotacao.fase === 'cotar' ? 'Consultando preços...' : 'Cotar frete'}
                      </button>
                    </div>
                    <div style={{ display: 'grid', gap: 8, minWidth: 0 }}>
                      {!cotacao.resultado ? <div style={{ fontSize: 12.5, color: 'var(--gray-500)' }}>Confira peso e medidas e clique em Cotar frete.</div> : null}
                      {cotacao.revisao ? (() => {
                        const rv = cotacao.revisao;
                        const d = rv.destinatario;
                        const cepNovo = String(d.cep || '').replace(/\D/g, '');
                        const falta = !String(d.nome || '').trim() || cepNovo.length !== 8 || !String(d.logradouro || '').trim() || !String(d.bairro || '').trim() || !String(d.cidade || '').trim() || String(d.uf || '').trim().length !== 2;
                        const campo = (chave: string, rotulo: string, max: number, colunas: number) => (
                          <label key={chave} style={{ display: 'grid', gap: 2, fontSize: 11, color: 'var(--gray-600)', gridColumn: isPhone ? '1 / -1' : `span ${colunas}` }}>
                            {rotulo}
                            <input
                              style={{ ...s.input, width: '100%', padding: '6px 8px' }}
                              maxLength={max}
                              value={d[chave] || ''}
                              disabled={ocupado}
                              onChange={(e) => { const valor = e.target.value; setCotacao((c) => (c && c.revisao ? { ...c, revisao: { ...c.revisao, destinatario: { ...c.revisao.destinatario, [chave]: valor } } } : c)); }}
                            />
                          </label>
                        );
                        return (
                          <div style={{ border: '1px solid #bbf7d0', borderRadius: 10, padding: 12, display: 'grid', gap: 10 }}>
                            <div style={{ fontWeight: 800, fontSize: 13, color: 'var(--gray-800)' }}>Confira o destinatário antes de gerar o {rv.servico}</div>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, minmax(0, 1fr))', gap: 8 }}>
                              {campo('nome', 'Nome', 50, 6)}
                              {campo('cep', 'CEP', 9, 2)}
                              {campo('logradouro', 'Logradouro', 50, 4)}
                              {campo('numero', 'Número (vazio = S/N)', 6, 2)}
                              {campo('complemento', 'Complemento', 30, 4)}
                              {campo('bairro', 'Bairro', 30, 3)}
                              {campo('cidade', 'Cidade', 30, 2)}
                              {campo('uf', 'UF', 2, 1)}
                            </div>
                            <div style={{ fontSize: 11.5, color: 'var(--gray-500)' }}>O ajuste vale só para esta etiqueta: o Bling e a DANFE não mudam.</div>
                            {cepNovo !== String(dados.cepDestino || '') ? <div style={{ fontSize: 11.5, color: '#a16207' }}>O CEP é diferente do usado na cotação: o preço pode mudar.</div> : null}
                            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                              <button type="button" disabled={ocupado} onClick={() => setCotacao((c) => (c ? { ...c, revisao: null, erro: '' } : c))} style={{ ...s.btn, background: 'var(--white)', color: 'var(--gray-700)', border: '1px solid #cbd5e1' }}>Voltar</button>
                              <button type="button" disabled={ocupado || falta} title={falta ? 'Preencha nome, CEP, logradouro, bairro, cidade e UF' : ''} onClick={gerarEtiquetaCorreios} style={{ ...s.btn, background: '#15803d', color: '#fff', opacity: ocupado || falta ? 0.45 : 1 }}>
                                {cotacao.fase === 'gerar' ? 'Gerando...' : `Confirmar e gerar ${rv.servico}`}
                              </button>
                            </div>
                          </div>
                        );
                      })() : null}
                      {cotacao.resultado && !cotacao.revisao ? (
                        <>
                          <div style={{ fontWeight: 800, fontSize: 13, color: 'var(--gray-800)' }}>Correios · contrato ANB</div>
                          {co?.erro ? <div style={{ fontSize: 12, color: '#b91c1c', whiteSpace: 'pre-wrap' }}>{co.erro}</div> : null}
                          {co?.aviso ? <div style={{ fontSize: 11.5, color: '#a16207', whiteSpace: 'pre-wrap' }}>{co.aviso}</div> : null}
                          {(co?.opcoes || []).length ? (
                            <table style={{ width: '100%', borderCollapse: 'collapse', border: '1px solid var(--border)' }}>
                              <tbody>
                                {(co.opcoes as any[]).map((o) => (
                                  <tr key={o.servico}>
                                    <td style={{ ...td, fontWeight: 700 }}>{o.servico}</td>
                                    <td style={td}>{prazo(o.prazoDias)}</td>
                                    <td style={{ ...td, fontWeight: 800 }}>{o.preco != null ? fmtMoney(o.preco) : <span style={{ color: '#b91c1c', fontWeight: 400, fontSize: 11.5 }}>{o.erro || 'sem preço'}</span>}</td>
                                    <td style={{ ...td, textAlign: 'right' }}>
                                      <button type="button" disabled={ocupado || o.preco == null || !!ativa} title={ativa ? 'Já existe etiqueta Correios gerada: reimprima ou cancele antes' : ''} onClick={() => revisarEnderecoCorreios(o.servico)} style={{ ...s.btn, padding: '5px 10px', background: '#15803d', color: '#fff', opacity: ocupado || o.preco == null || ativa ? 0.45 : 1 }}>
                                        {cotacao.fase === 'gerar' ? 'Gerando...' : `Gerar ${o.servico}`}
                                      </button>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          ) : null}
                          <div style={{ fontWeight: 800, fontSize: 13, color: 'var(--gray-800)' }}>Melhor Envio <span style={{ fontWeight: 400, fontSize: 11, color: 'var(--gray-500)' }}>(só consulta; etiqueta manual lá)</span></div>
                          {me?.erro ? <div style={{ fontSize: 12, color: '#b91c1c', whiteSpace: 'pre-wrap' }}>{me.erro}</div> : null}
                          {meVisiveis.length ? (
                            <table style={{ width: '100%', borderCollapse: 'collapse', border: '1px solid var(--border)' }}>
                              <tbody>
                                {meVisiveis.map((o) => (
                                  <tr key={o.id}>
                                    <td style={td}>{o.transportadora} <span style={{ color: 'var(--gray-500)' }}>{o.servico}</span></td>
                                    <td style={td}>{prazo(o.prazoDias)}</td>
                                    <td style={{ ...td, fontWeight: 800 }}>{fmtMoney(o.preco)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          ) : null}
                          {meOrdenado.length > 6 ? (
                            <button type="button" onClick={() => setVerTodasMe((v) => !v)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--blue-500)', fontSize: 12, textAlign: 'left', padding: 0 }}>
                              {verTodasMe ? 'Mostrar só as 6 mais baratas' : `Mostrar todas (${meOrdenado.length})`}
                            </button>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          );
        })()}

        {xmlModal && (() => {
          const faltam = xmlModal.itens.filter((p) => !xmlModal.xmls[p.pedidoId]).length;
          const notas = { xmls: xmlModal.xmls, nomes: xmlModal.nomes };
          return (
            <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1150, padding: 16 }}>
              <div style={{ background: '#fff', borderRadius: 14, width: '100%', maxWidth: 620, maxHeight: '90vh', padding: 18, boxShadow: '0 20px 60px rgba(0,0,0,0.3)', display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ fontSize: 15, fontWeight: 800, color: 'var(--gray-800)' }}>Importar XML das notas</div>
                <div style={{ fontSize: 12.5, color: 'var(--gray-600)' }}>Não consegui a nota destes pedidos. Envie o XML de cada um para gerar a DANFE simplificada.</div>
                <div style={{ overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 10 }}>
                  {xmlModal.itens.map((p) => (
                    <div key={p.pedidoId} style={{ padding: '10px 12px', borderBottom: '1px solid var(--gray-100)', fontSize: 13, display: 'grid', gap: 5 }}>
                      <div><span style={{ fontWeight: 800, color: 'var(--blue-500)', marginRight: 8 }}>#{p.pedidoNum}</span>{p.cliente}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--gray-500)' }}>{p.motivo}</div>
                      <input type="file" accept=".xml,text/xml" disabled={gerandoEtiquetaTransporte} onChange={(e) => escolherXml(p.pedidoId, e.target.files?.[0])} />
                      {xmlModal.nomes[p.pedidoId] ? <div style={{ fontSize: 11.5, color: '#15803d' }}>✓ {xmlModal.nomes[p.pedidoId]}</div> : null}
                    </div>
                  ))}
                </div>
                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                  <button type="button" disabled={gerandoEtiquetaTransporte} onClick={() => setXmlModal(null)} style={{ ...s.btn, background: 'var(--white)', color: 'var(--gray-700)', border: '1px solid #cbd5e1' }}>Cancelar</button>
                  <button type="button" disabled={gerandoEtiquetaTransporte} onClick={() => gerarEtiquetaTransporte(xmlModal.unico, { ...notas, semDanfe: true })} style={{ ...s.btn, background: 'var(--white)', color: 'var(--gray-700)', border: '1px solid #cbd5e1' }}>Gerar sem DANFE</button>
                  <button type="button" disabled={faltam > 0 || gerandoEtiquetaTransporte} onClick={() => gerarEtiquetaTransporte(xmlModal.unico, notas)} style={{ ...s.btn, background: '#0f172a', color: '#fff', opacity: faltam > 0 || gerandoEtiquetaTransporte ? 0.6 : 1 }}>
                    {gerandoEtiquetaTransporte ? 'Gerando...' : faltam > 0 ? `Falta(m) ${faltam} XML` : 'Gerar PDF'}
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

        {envioModal && (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1100, padding: 16 }} onClick={() => setEnvioModal(null)}>
            <div style={{ background: '#fff', borderRadius: 14, width: '100%', maxWidth: 420, padding: 18, boxShadow: '0 20px 60px rgba(0,0,0,0.3)', display: 'grid', gap: 12 }} onClick={(e) => e.stopPropagation()}>
              <div style={{ fontSize: 15, fontWeight: 800, color: 'var(--gray-800)' }}>Envio posterior — {envioModal.pedidos.length === 1 ? `Pedido #${envioModal.pedidos[0].pedidoNum}` : `${envioModal.pedidos.length} pedidos`}</div>
              {envioModal.pedidos.length > 1 && (
                <div style={{ fontSize: 12.5, color: 'var(--gray-800)', fontWeight: 600, maxHeight: 80, overflowY: 'auto' }}>
                  {envioModal.pedidos.map((p) => `#${p.pedidoNum}`).join(', ')}
                </div>
              )}
              <div style={{ fontSize: 12.5, color: 'var(--gray-600)' }}>A peça pode ser separada agora, mas só será enviada na data abaixo. O pedido passa a aparecer como "Separado - Envio posterior" e a data entra no relatório e no PDF.</div>
              <label style={{ display: 'grid', gap: 4, fontSize: 12, color: 'var(--gray-600)' }}>Data de envio
                <input type="date" style={{ ...s.input, minHeight: 40 }} value={envioModal.data} onChange={(e) => setEnvioModal({ ...envioModal, data: e.target.value })} />
              </label>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                {envioModal.pedidos.some((p) => p.envioPrevisto) && (
                  <button type="button" disabled={salvandoEnvio} onClick={() => salvarEnvioPosterior(true)} style={{ ...s.btn, background: 'var(--white)', color: '#b91c1c', border: '1px solid #fecaca' }}>Remover data{envioModal.pedidos.length > 1 ? ` (${envioModal.pedidos.filter((p) => p.envioPrevisto).length})` : ''}</button>
                )}
                <button type="button" disabled={salvandoEnvio} onClick={() => setEnvioModal(null)} style={{ ...s.btn, background: 'var(--white)', color: 'var(--gray-700)', border: '1px solid #cbd5e1' }}>Cancelar</button>
                <button type="button" disabled={salvandoEnvio || !envioModal.data} onClick={() => salvarEnvioPosterior(false)} style={{ ...s.btn, background: '#0f172a', color: '#fff', opacity: salvandoEnvio || !envioModal.data ? 0.6 : 1 }}>{salvandoEnvio ? 'Salvando...' : 'Salvar'}</button>
              </div>
            </div>
          </div>
        )}

        {subAba === 'pdf' && relatorioSeparacao && (
          <div style={{ ...s.card, padding: isPhone ? 16 : s.card.padding, borderColor: '#bfdbfe', background: '#f8fbff' }}>
            <div style={{ display: isPhone ? 'grid' : 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 14 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--gray-800)' }}>{tituloRelatorioSeparacao}</div>
                <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 4 }}>
                  Data da separacao: {fmtIsoDate(relatorioSeparacao.geradoEm || '')}
                </div>
                <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 2 }}>
                  Voce pode editar transportador e observacao interna antes de gerar o PDF.
                </div>
              </div>
              {canRelatorioSeparacao && (
                <button
                  type="button"
                  onClick={gerarPdfSeparacao}
                  disabled={relatorioSeparacao.pedidos.length === 0 || gerandoPdf}
                  style={{ ...s.btn, ...phoneButtonStyle, background: '#0f172a', color: '#fff', opacity: relatorioSeparacao.pedidos.length === 0 || gerandoPdf ? 0.5 : 1 }}
                >
                  {gerandoPdf ? 'Gerando PDF...' : 'Gerar PDF'}
                </button>
              )}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: isPhone ? '1fr' : 'repeat(auto-fit, minmax(130px, 1fr))', gap: 10, marginBottom: 14 }}>
              {[
                { label: 'Pedidos', value: relatorioSeparacao.totaisGerais.totalPedidos, color: 'var(--gray-800)' },
                { label: 'Itens', value: relatorioSeparacao.totaisGerais.totalItens, color: 'var(--gray-800)' },
                { label: 'Etiquetas Detran', value: relatorioSeparacao.totaisGerais.totalEtiquetasDetran, color: 'var(--amber)' },
              ].map((card) => (
                <div key={card.label} style={{ background: 'var(--white)', border: '1px solid #dbeafe', borderRadius: 10, padding: '10px 12px' }}>
                  <div style={{ fontSize: 10, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '0.7px', marginBottom: 4 }}>{card.label}</div>
                  <div style={{ fontSize: 16, fontWeight: 700, color: card.color }}>{card.value}</div>
                </div>
              ))}
            </div>

            {relatorioSeparacao.pedidos.length === 0 ? (
              <div style={{ background: 'var(--white)', border: '1px dashed #bfdbfe', borderRadius: 10, padding: '18px 16px', fontSize: 13, color: 'var(--gray-500)' }}>
                {mensagemVaziaSeparacao}
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 12 }}>
                {relatorioSeparacao.pedidos.map((pedido, index) => (
                  <div
                    key={pedido.pedidoNum}
                    style={{
                      background: 'var(--white)',
                      border: index === 0 ? '1px solid #cbd5e1' : '1px solid #cbd5e1',
                      borderTop: index > 0 ? '3px solid #dbeafe' : '1px solid #cbd5e1',
                      borderRadius: 12,
                      overflow: 'hidden',
                      boxShadow: '0 1px 2px rgba(15, 23, 42, 0.04)',
                    }}
                  >
                    <div style={{ padding: isPhone ? 12 : '12px 14px', borderBottom: '1px solid var(--border)' }}>
                      <div style={{ display: isPhone ? 'grid' : 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
                        <div style={{ flex: '0 1 300px', minWidth: isPhone ? 0 : 240, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
                          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--gray-800)' }}>Pedido #{pedido.pedidoNum}</div>
                            <span style={{ border: `1px solid ${pedidoSeparadoEm(pedido.pedidoId) ? '#bbf7d0' : '#fed7aa'}`, background: pedidoSeparadoEm(pedido.pedidoId) ? '#f0fdf4' : '#fff7ed', color: pedidoSeparadoEm(pedido.pedidoId) ? '#15803d' : '#c2410c', borderRadius: 999, padding: '2px 8px', fontSize: 10.5, fontWeight: 800 }}>
                              {pedidoSeparadoEm(pedido.pedidoId) ? 'Separado' : 'Pendente'}
                            </span>
                            <CanalBadge canal={pedido.canal} />
                            {(pedido.itens || []).some((it: any) => String(it.textoNfe || '').trim()) ? (
                              <button
                                onClick={() => setTextoNfeModal({ pedidoNum: pedido.pedidoNum, itens: (pedido.itens || []).filter((it: any) => String(it.textoNfe || '').trim()) })}
                                style={{ border: '1px solid #c7d2fe', background: '#eef2ff', color: '#4338ca', borderRadius: 999, padding: '2px 9px', fontSize: 10.5, fontWeight: 800, cursor: 'pointer' }}
                                title="Ver o texto exigido na NF-e"
                              >
                                📄 Texto NF-e
                              </button>
                            ) : null}
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--gray-500)', marginTop: 5 }}>
                            Data da venda: {fmtDate(pedido.dataVenda)}
                          </div>
                          <div style={{ marginTop: 8 }}>
                            <button
                              type="button"
                              onClick={() => abrirPickerTransportador(pedido.pedidoId)}
                              style={{ ...s.label, marginBottom: 6, background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--blue-500)', textDecoration: 'underline' }}
                            >
                              Transportador
                            </button>
                            <input
                              style={{ ...s.input, padding: '8px 10px' }}
                              value={pedido.transportador || ''}
                              onChange={(e) => updateSeparacaoPedido(pedido.pedidoId, 'transportador', e.target.value)}
                              placeholder="Nao informado"
                            />
                          </div>
                        </div>

                        <div style={{ flex: '1 1 520px', minWidth: isPhone ? 0 : 320, border: '1px solid #dbeafe', background: '#f8fbff', borderRadius: 10, padding: '8px 10px' }}>
                          <div style={{ fontSize: 10, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '.7px', marginBottom: 5 }}>Obs. interna</div>
                          <textarea
                            style={{ ...s.input, minHeight: 86, resize: 'vertical', lineHeight: 1.45 }}
                            value={pedido.observacoesInternas || ''}
                            onChange={(e) => updateSeparacaoPedido(pedido.pedidoId, 'observacoesInternas', e.target.value)}
                            placeholder="-"
                          />
                        </div>
                      </div>
                    </div>

                    <div style={{ margin: '10px 14px 0', border: '1px solid #e2e8f0', background: '#fff', borderRadius: 10, padding: '8px 10px', display: 'grid', gap: 5 }}>
                      <div style={{ fontSize: 11.5, color: 'var(--gray-800)', lineHeight: 1.45 }}>
                        <span style={{ color: 'var(--gray-500)', fontWeight: 600 }}>Nome:</span> {pedido.nomeCliente || '-'}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--gray-800)', lineHeight: 1.45 }}>
                        <span style={{ color: 'var(--gray-500)', fontWeight: 600 }}>Endereco:</span> {pedido.enderecoEntrega || '-'}
                      </div>
                    </div>

                    {isPhone && (
                      <div style={{ display: 'grid', gap: 10, padding: 12 }}>
                        {pedido.itens.map((item) => (
                          <div key={`${item.lineKey}-mobile`} style={{ border: '1px solid #e2e8f0', borderRadius: 12, padding: 12, background: 'var(--white)' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'flex-start' }}>
                              <div style={{ minWidth: 0 }}>
                                <div style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--blue-500)', fontWeight: 800 }}>{item.skuSistema || '-'}</div>
                                {renderTrocaSku(pedido, item)}
                                <div style={{ marginTop: 6, fontSize: 12.5, color: 'var(--gray-800)', lineHeight: 1.4 }}>{item.descricao || '-'}</div>
                              </div>
                              <div style={{ flex: '0 0 auto', border: '1px solid #dbeafe', borderRadius: 8, padding: '4px 8px', fontSize: 12, fontWeight: 800, color: 'var(--gray-800)' }}>
                                {item.quantidade}x
                              </div>
                            </div>
                            <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
                              <div>
                                <div style={{ fontSize: 10.5, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '.6px' }}>Localizacao</div>
                                <div style={{ fontSize: 12, color: 'var(--gray-700)' }}>{item.localizacaoAnb || '-'}</div>
                                {!item.localizacaoConfere && (
                                  <div style={{ marginTop: 3, fontSize: 10.5, color: '#b91c1c', fontWeight: 700 }}>
                                    Divergente da localizacao do Bling
                                  </div>
                                )}
                              </div>
                              {item.enderecoWM && (
                                <div>
                                  <div style={{ fontSize: 10.5, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '.6px' }}>Armazenagem</div>
                                  <div style={{ fontSize: 12, color: '#1d4ed8', fontWeight: 600 }}>{item.enderecoWM}</div>
                                </div>
                              )}
                              <div>
                                <div style={{ fontSize: 10.5, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '.6px' }}>Etiqueta Detran</div>
                                <div style={{ fontSize: 12, color: item.detranRelatorio === 'ENVIAR FOTO DA ETIQUETA DETRAN' ? 'var(--amber)' : 'var(--gray-800)', fontWeight: item.detranRelatorio ? 800 : 500 }}>
                                  {item.detranRelatorio || '-'}
                                </div>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    <div style={{ overflowX: 'auto', display: isPhone ? 'none' : undefined }}>
                      <table style={{ width: '100%', minWidth: 920, borderCollapse: 'collapse', fontSize: 12.5 }}>
                        <thead style={{ background: 'var(--gray-50)' }}>
                          <tr>
                            {[
                              { label: 'SKU', width: '13%' },
                              { label: 'Descricao', width: 'auto' },
                              { label: 'Qtd', width: 50 },
                              { label: 'Localizacao', width: '14%' },
                              { label: 'Armazenagem', width: '18%' },
                              { label: 'Etiqueta Detran', width: '18%' },
                            ].map((header) => (
                              <th key={header.label} style={{ padding: '8px 10px', width: header.width, textAlign: 'left', fontFamily: 'JetBrains Mono, monospace', fontSize: 9.5, letterSpacing: '.7px', textTransform: 'uppercase', color: 'var(--gray-400)', fontWeight: 500, borderBottom: '1px solid var(--border)' }}>
                                {header.label}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {pedido.itens.map((item) => (
                            <tr key={item.lineKey} style={{ borderTop: '1px solid var(--gray-100)', background: 'var(--white)' }}>
                              <td style={{ padding: '8px 10px', fontFamily: 'JetBrains Mono, monospace', fontSize: 11.5, color: 'var(--blue-500)', fontWeight: 700 }}>{item.skuSistema || '-'}{renderTrocaSku(pedido, item)}</td>
                              <td style={{ padding: '8px 10px', color: 'var(--gray-800)', lineHeight: 1.4 }}>{item.descricao || '-'}</td>
                              <td style={{ padding: '8px 10px', width: 50, fontFamily: 'JetBrains Mono, monospace', fontSize: 11.5, color: 'var(--gray-700)' }}>{item.quantidade}</td>
                              <td style={{ padding: '8px 10px', color: 'var(--gray-700)' }}>
                                <div>{item.localizacaoAnb || '-'}</div>
                                {!item.localizacaoConfere && (
                                  <div style={{ marginTop: 3, fontSize: 10.5, color: '#b91c1c', fontWeight: 600 }}>
                                    Divergente da localizacao do Bling
                                  </div>
                                )}
                              </td>
                              <td style={{ padding: '8px 10px', color: item.enderecoWM ? '#1d4ed8' : 'var(--gray-400)', fontWeight: item.enderecoWM ? 600 : 400, fontSize: 11.5 }}>
                                {item.enderecoWM || '-'}
                              </td>
                              <td style={{ padding: '8px 10px', color: item.detranRelatorio === 'ENVIAR FOTO DA ETIQUETA DETRAN' ? 'var(--amber)' : 'var(--gray-800)', fontWeight: item.detranRelatorio ? 700 : 500 }}>
                                {item.detranRelatorio || '-'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {subAba === 'pdf' && buscouSeparacao && !relatorioSeparacao && (
          <div style={{ ...s.card, borderColor: '#fecaca', background: '#fff7f7', color: '#b91c1c' }}>
            Nao foi possivel carregar o Relatorio de Separacao agora.
          </div>
        )}

        {subAba === 'buscar' && (<>
        {cancelPendentes.length > 0 && (
          <div style={{ marginBottom: 24 }}>
            <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--red)', marginBottom: 12 }}>Cancelamentos pendentes - {cancelPendentes.length}</div>
            {cancelPendentes.map((item) => {
              const realIdx = itens.indexOf(item);
              const precoBase = Number(item.precoMLAtual ?? item.precoVenda ?? 0);
              const previsao = calcularLiq(precoBase, defaults.fretePadrao, defaults.taxaPadraoPct);

              return (
                <div key={item.entryKey} style={{ ...s.card, borderLeft: '3px solid #ef4444' }}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 14, flexWrap: 'wrap' }}>
                    <span style={{ background: '#fee2e2', color: '#b91c1c', padding: '2px 10px', borderRadius: 6, fontSize: 12, fontFamily: 'JetBrains Mono, monospace', fontWeight: 600 }}>Pedido #{item.pedidoNum}</span>
                    <span style={{ background: 'var(--blue-100)', color: 'var(--blue-500)', padding: '2px 10px', borderRadius: 6, fontSize: 12, fontFamily: 'JetBrains Mono, monospace' }}>{item.idPeca}</span>
                    {item.quantidade > 1 && <span style={{ fontSize: 11, background: '#fee2e2', color: '#b91c1c', padding: '2px 8px', borderRadius: 5, fontWeight: 600 }}>{item.quantidade}x</span>}
                    <span style={{ fontSize: 11, background: '#fee2e2', color: '#b91c1c', padding: '2px 8px', borderRadius: 5 }}>{item.statusLabel}</span>
                    {item.moto && <span style={{ color: 'var(--gray-500)', fontSize: 12 }}>{item.moto}</span>}
                    {item.semNotaSaida && <span style={{ fontSize: 11, background: '#ecfdf5', color: '#047857', padding: '2px 8px', borderRadius: 5, fontWeight: 700 }}>Sem NF de saída</span>}
                  </div>

                  <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--gray-800)', marginBottom: 10 }}>{item.descricao}</div>
                  <div style={{ fontSize: 12, color: 'var(--gray-500)', lineHeight: 1.7, marginBottom: 12 }}>
                    {item.semNotaSaida
                      ? 'Pedido sem nota fiscal de saida: cancelamento normal (nao e devolucao). Ao aprovar, a peca volta direto para o estoque, sem passar por Pendencias > Devolucoes, e o estoque do Bling nao e alterado. A data da venda e removida e os valores voltam para os padroes de Config. Produtos.'
                      : 'Ao aprovar o cancelamento, a peca fica em revisao (Pendencias > Devolucoes) ate ser liberada, a data da venda e removida e os valores financeiros voltam para os padroes configurados em Config. Produtos.'}
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, marginBottom: 14 }}>
                    <div style={{ background: 'var(--gray-50)', border: '1px solid var(--border)', borderRadius: 8, padding: '10px 12px' }}>
                      <div style={{ fontSize: 11, color: 'var(--gray-400)', marginBottom: 4 }}>Preco base</div>
                      <div style={{ fontWeight: 600, color: 'var(--gray-700)' }}>{fmtMoney(precoBase)}</div>
                    </div>
                    <div style={{ background: 'var(--gray-50)', border: '1px solid var(--border)', borderRadius: 8, padding: '10px 12px' }}>
                      <div style={{ fontSize: 11, color: 'var(--gray-400)', marginBottom: 4 }}>Frete padrao</div>
                      <div style={{ fontWeight: 600, color: 'var(--gray-700)' }}>{fmtMoney(defaults.fretePadrao)}</div>
                    </div>
                    <div style={{ background: 'var(--gray-50)', border: '1px solid var(--border)', borderRadius: 8, padding: '10px 12px' }}>
                      <div style={{ fontSize: 11, color: 'var(--gray-400)', marginBottom: 4 }}>Taxa padrao</div>
                      <div style={{ fontWeight: 600, color: 'var(--gray-700)' }}>{fmtPercent(defaults.taxaPadraoPct)} ({fmtMoney(previsao.taxaValor)})</div>
                    </div>
                    <div style={{ background: '#f0fdf4', border: '1px solid #86efac', borderRadius: 8, padding: '10px 12px' }}>
                      <div style={{ fontSize: 11, color: 'var(--green)', marginBottom: 4 }}>Novo valor liquido</div>
                      <div style={{ fontWeight: 700, color: 'var(--green)' }}>{fmtMoney(previsao.valorLiq)}</div>
                    </div>
                  </div>

                  {item._erro && <div style={{ fontSize: 12, color: 'var(--red)', marginBottom: 8 }}>{item._erro}</div>}

                  {canAtualizarVendas && (
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        onClick={() => aprovarCancelamento(realIdx)}
                        disabled={item._aprovandoCancelamento}
                        style={{ ...s.btn, background: '#b91c1c', color: '#fff', opacity: item._aprovandoCancelamento ? 0.6 : 1 }}
                      >
                        {item._aprovandoCancelamento ? 'Aplicando...' : 'Aprovar cancelamento'}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {pendentes.length > 0 && (
          <div style={{ marginBottom: 24 }}>
            <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--amber)', marginBottom: 12 }}>Vendas pendentes de baixa - {pendentes.length}</div>
            {pendentes.map((item) => {
              const realIdx = itens.indexOf(item);
              return (
                <div key={item.entryKey} style={{ ...s.card, borderLeft: '3px solid var(--amber)' }}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 14, flexWrap: 'wrap' }}>
                    <span style={{ background: 'var(--amber-light)', color: 'var(--amber)', padding: '2px 10px', borderRadius: 6, fontSize: 12, fontFamily: 'JetBrains Mono, monospace', fontWeight: 600 }}>Pedido #{item.pedidoNum}</span>
                    <span style={{ background: 'var(--blue-100)', color: 'var(--blue-500)', padding: '2px 10px', borderRadius: 6, fontSize: 12, fontFamily: 'JetBrains Mono, monospace' }}>{item.idPeca}</span>
                    {item.quantidade > 1 && <span style={{ fontSize: 11, background: 'var(--amber-light)', color: 'var(--amber)', padding: '2px 8px', borderRadius: 5, fontWeight: 600 }}>{item.quantidade}x</span>}
                    <span style={{ fontSize: 11, background: 'var(--gray-100)', color: 'var(--gray-500)', padding: '2px 8px', borderRadius: 5 }}>{item.statusLabel}</span>
                    {item.moto && <span style={{ color: 'var(--gray-500)', fontSize: 12 }}>{item.moto}</span>}
                  </div>

                  {item.quantidadeJaBaixada ? (
                    <div style={{ fontSize: 12, color: 'var(--gray-500)', marginBottom: 10 }}>
                      Ja baixadas neste pedido: {item.quantidadeJaBaixada} de {item.quantidadePedido || item.quantidade}
                    </div>
                  ) : null}

                  <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--gray-800)', marginBottom: 16 }}>{item.descricao}</div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 12, marginBottom: 14 }}>
                    <div>
                      <label style={s.label}>Data da venda</label>
                      <input style={s.input} type="date" value={item._dataVenda || ''} onChange={(e) => updateItem(realIdx, '_dataVenda', e.target.value)} />
                    </div>
                    <div>
                      <label style={s.label}>Preco ML (R$)</label>
                      <input style={s.input} type="number" step="0.01" value={item._precoML || ''} onChange={(e) => updateFinanceiro(realIdx, '_precoML', e.target.value)} placeholder="0,00" />
                    </div>
                    <div>
                      <label style={s.label}>Frete (R$)</label>
                      <input style={s.input} type="number" step="0.01" value={item._frete || ''} onChange={(e) => updateFinanceiro(realIdx, '_frete', e.target.value)} placeholder="0,00" />
                    </div>
                    <div>
                      <label style={s.label}>Taxa ML (%)</label>
                      <input style={s.input} type="number" step="0.01" value={item._taxaPct || ''} onChange={(e) => updateFinanceiro(realIdx, '_taxaPct', e.target.value)} placeholder="17" />
                    </div>
                    <div>
                      <label style={s.label}>Taxa ML (R$)</label>
                      <input style={{ ...s.input, background: 'var(--gray-50)', color: 'var(--gray-500)' }} readOnly value={item._taxaValor || ''} />
                    </div>
                    <div>
                      <label style={{ ...s.label, color: 'var(--green)', fontWeight: 600 }}>Valor liquido (R$)</label>
                      <input style={{ ...s.input, background: '#f0fdf4', borderColor: '#86efac', fontWeight: 600, color: 'var(--green)' }} readOnly value={item._valorLiq || ''} />
                    </div>
                  </div>

                  {item._erro && <div style={{ fontSize: 12, color: 'var(--red)', marginBottom: 8 }}>{item._erro}</div>}

                  {canAtualizarVendas && (
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        onClick={() => baixarItem(realIdx)}
                        disabled={item._baixando || !item._dataVenda}
                        style={{ ...s.btn, background: 'var(--green)', color: '#fff', opacity: (item._baixando || !item._dataVenda) ? 0.6 : 1 }}
                      >
                        {item._baixando ? 'Salvando...' : 'Confirmar baixa'}
                      </button>
                      <button onClick={() => updateItem(realIdx, 'jaVendida', true)} style={{ ...s.btn, background: 'var(--gray-100)', color: 'var(--gray-500)', border: '1px solid var(--border)' }}>
                        Ignorar
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {confirmados.length > 0 && (
          <div style={{ marginBottom: 24 }}>
            <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--green)', marginBottom: 12 }}>Vendas confirmadas - {confirmados.length}</div>
            <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead style={{ background: 'var(--gray-50)' }}>
                  <tr>
                    {['Pedido', 'SKU', 'Descricao', 'Data venda', 'Preco ML', 'Frete', 'Taxas', 'Vl. liq.'].map((header) => (
                      <th key={header} style={{ padding: '8px 14px', textAlign: 'left', fontFamily: 'JetBrains Mono, monospace', fontSize: 10, letterSpacing: '.7px', textTransform: 'uppercase', color: 'var(--gray-400)', fontWeight: 500 }}>{header}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {confirmados.map((item) => (
                    <tr key={item.entryKey} style={{ borderTop: '1px solid var(--gray-100)' }}>
                      <td style={{ padding: '9px 14px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12 }}>#{item.pedidoNum}</td>
                      <td style={{ padding: '9px 14px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--gray-500)' }}>{item.idPeca}{item.quantidade > 1 ? ` (${item.quantidade}x)` : ''}</td>
                      <td style={{ padding: '9px 14px', color: 'var(--gray-700)' }}>{item.descricao}</td>
                      <td style={{ padding: '9px 14px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12 }}>{item._dataVenda}</td>
                      <td style={{ padding: '9px 14px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--gray-700)' }}>{fmtMoney(item._precoML)}</td>
                      <td style={{ padding: '9px 14px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--gray-500)' }}>{fmtMoney(item._frete)}</td>
                      <td style={{ padding: '9px 14px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--red)' }}>{fmtMoney(item._taxaValor)}</td>
                      <td style={{ padding: '9px 14px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--green)', fontWeight: 600 }}>{fmtMoney(item._valorLiq)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {cancelAprovados.length > 0 && (
          <div style={{ marginBottom: 24 }}>
            <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--green)', marginBottom: 12 }}>Cancelamentos aprovados - {cancelAprovados.length}</div>
            <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead style={{ background: 'var(--gray-50)' }}>
                  <tr>
                    {['Pedido', 'SKU', 'Descricao', 'Preco base', 'Frete padrao', 'Taxa padrao', 'Vl. liq.'].map((header) => (
                      <th key={header} style={{ padding: '8px 14px', textAlign: 'left', fontFamily: 'JetBrains Mono, monospace', fontSize: 10, letterSpacing: '.7px', textTransform: 'uppercase', color: 'var(--gray-400)', fontWeight: 500 }}>{header}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {cancelAprovados.map((item) => (
                    <tr key={item.entryKey} style={{ borderTop: '1px solid var(--gray-100)' }}>
                      <td style={{ padding: '9px 14px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12 }}>#{item.pedidoNum}</td>
                      <td style={{ padding: '9px 14px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--gray-500)' }}>{item.idPeca}{item.quantidade > 1 ? ` (${item.quantidade}x)` : ''}</td>
                      <td style={{ padding: '9px 14px', color: 'var(--gray-700)' }}>{item.descricao}</td>
                      <td style={{ padding: '9px 14px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12 }}>{fmtMoney(item.precoMLAtual || item.precoVenda)}</td>
                      <td style={{ padding: '9px 14px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12 }}>{fmtMoney(defaults.fretePadrao)}</td>
                      <td style={{ padding: '9px 14px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12 }}>{fmtPercent(defaults.taxaPadraoPct)}</td>
                      <td style={{ padding: '9px 14px', fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--green)', fontWeight: 600 }}>{fmtMoney(item.valorLiqPadrao)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {cancelSemBaixa.length > 0 && (
          <div style={{ background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 10, padding: '16px 18px', marginBottom: 20 }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--blue-500)', marginBottom: 8 }}>Cancelamentos sem baixa vinculada ({cancelSemBaixa.length})</div>
            <div style={{ fontSize: 12, color: 'var(--blue-500)', marginBottom: 10 }}>
              O pedido veio cancelado no Bling, mas nao existe baixa confirmada desse mesmo pedido no ANB. Nenhuma acao no estoque e necessaria.
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {cancelSemBaixa.slice(0, 8).map((item) => (
                <div key={item.entryKey} style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--blue-500)' }}>
                  #{item.pedidoNum} - {item.idPeca} - {item.descricao}
                </div>
              ))}
              {cancelSemBaixa.length > 8 && <div style={{ fontSize: 12, color: 'var(--blue-500)' }}>+{cancelSemBaixa.length - 8} mais...</div>}
            </div>
          </div>
        )}

        {cancelJaAplicados.length > 0 && (
          <div style={{ background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 10, padding: '16px 18px', marginBottom: 20 }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--blue-500)', marginBottom: 8 }}>Cancelamentos sem acao necessaria ({cancelJaAplicados.length})</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {cancelJaAplicados.slice(0, 8).map((item) => (
                <div key={item.entryKey} style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--blue-500)' }}>
                  #{item.pedidoNum} - {item.idPeca} - {item.descricao}
                </div>
              ))}
              {cancelJaAplicados.length > 8 && <div style={{ fontSize: 12, color: 'var(--blue-500)' }}>+{cancelJaAplicados.length - 8} mais...</div>}
            </div>
          </div>
        )}

        {sucataImportacao.length > 0 && (
          <div style={{ marginBottom: 24 }}>
            <div style={{ fontSize: 15, fontWeight: 600, color: '#b45309', marginBottom: 12 }}>Vendas de Sucata pendentes - {sucataImportacao.length}</div>
            {sucataImportacao.map((item) => {
              const realIdx = itens.indexOf(item);
              const selecionadas = sucataSelecao[item.entryKey] || [];
              return (
                <div key={item.entryKey} style={{ ...s.card, borderLeft: '3px solid #b45309' }}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 14, flexWrap: 'wrap' }}>
                    <span style={{ background: '#fef3c7', color: '#b45309', padding: '2px 10px', borderRadius: 6, fontSize: 12, fontFamily: 'JetBrains Mono, monospace', fontWeight: 600 }}>Pedido #{item.pedidoNum}</span>
                    <span style={{ background: '#fef3c7', color: '#b45309', padding: '2px 10px', borderRadius: 6, fontSize: 12, fontFamily: 'JetBrains Mono, monospace' }}>SUCATA</span>
                  </div>

                  <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--gray-800)', marginBottom: 16 }}>{item.descricao}</div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 12, marginBottom: 14 }}>
                    <div>
                      <label style={s.label}>Data da venda</label>
                      <input style={s.input} type="date" value={item._dataVenda || ''} onChange={(e) => updateItem(realIdx, '_dataVenda', e.target.value)} />
                    </div>
                    <div>
                      <label style={s.label}>Preco ML (R$)</label>
                      <input style={s.input} type="number" step="0.01" value={item._precoML || ''} onChange={(e) => updateFinanceiro(realIdx, '_precoML', e.target.value)} placeholder="0,00" />
                    </div>
                    <div>
                      <label style={s.label}>Frete (R$)</label>
                      <input style={s.input} type="number" step="0.01" value={item._frete || ''} onChange={(e) => updateFinanceiro(realIdx, '_frete', e.target.value)} placeholder="0,00" />
                    </div>
                    <div>
                      <label style={s.label}>Taxa ML (%)</label>
                      <input style={s.input} type="number" step="0.01" value={item._taxaPct || ''} onChange={(e) => updateFinanceiro(realIdx, '_taxaPct', e.target.value)} placeholder="17" />
                    </div>
                    <div>
                      <label style={{ ...s.label, color: 'var(--green)', fontWeight: 600 }}>Valor liquido (R$)</label>
                      <input style={{ ...s.input, background: '#f0fdf4', borderColor: '#86efac', fontWeight: 600, color: 'var(--green)' }} readOnly value={item._valorLiq || ''} />
                    </div>
                  </div>

                  <div style={{ marginBottom: 12 }}>
                    <label style={s.label}>Selecione a(s) sucata(s) pendente(s) que esse pedido representa</label>
                    {sucataPendentesLista.length === 0 ? (
                      <div style={{ fontSize: 12, color: 'var(--gray-500)' }}>Nenhuma sucata pendente encontrada.</div>
                    ) : (
                      <div style={{ display: 'grid', gap: 6, maxHeight: 180, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 8, padding: 8 }}>
                        {sucataPendentesLista.map((p: any) => (
                          <label key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, cursor: 'pointer' }}>
                            <input type="checkbox" checked={selecionadas.includes(p.id)} onChange={() => toggleSucataSelecao(item.entryKey, p.id)} />
                            <span style={{ fontFamily: 'JetBrains Mono, monospace', fontWeight: 600 }}>{p.idPeca}</span>
                            <span style={{ color: 'var(--gray-500)' }}>{p.descricao}</span>
                          </label>
                        ))}
                      </div>
                    )}
                    {selecionadas.length > 0 && (
                      <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 6 }}>
                        Valor líquido dividido entre {selecionadas.length} chassi(s): {fmtMoney(Math.round(((Number(item._valorLiq) || 0) / selecionadas.length) * 100) / 100)} cada
                      </div>
                    )}
                  </div>

                  {item._erro && <div style={{ fontSize: 12, color: 'var(--red)', marginBottom: 8 }}>{item._erro}</div>}

                  {canAtualizarVendas && (
                    <button
                      onClick={() => confirmarVendaSucata(realIdx)}
                      disabled={item._baixando || !item._dataVenda || !selecionadas.length}
                      style={{ ...s.btn, background: '#b45309', color: '#fff', opacity: (item._baixando || !item._dataVenda || !selecionadas.length) ? 0.6 : 1 }}
                    >
                      {item._baixando ? 'Salvando...' : `Confirmar venda (${selecionadas.length})`}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {naoAchados.length > 0 && (
          <div style={{ background: 'var(--red-light)', border: '1px solid #fca5a5', borderRadius: 10, padding: '16px 18px', marginBottom: 20 }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--red)', marginBottom: 8 }}>Vendas nao encontradas no ANB ({naoAchados.length})</div>
            <div style={{ fontSize: 12, color: 'var(--red)', marginBottom: 10 }}>Esses produtos estao no Bling mas nao foram localizados no estoque do ANB.</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {naoAchados.slice(0, 5).map((item) => (
                <div key={item.entryKey} style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: 'var(--red)' }}>
                  {item.idPeca} - {item.descricao.slice(0, 40)}...
                </div>
              ))}
              {naoAchados.length > 5 && <div style={{ fontSize: 12, color: 'var(--red)' }}>+{naoAchados.length - 5} mais...</div>}
            </div>
          </div>
        )}

        {cancelNaoAchados.length > 0 && (
          <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 10, padding: '16px 18px', marginBottom: 20 }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: '#b91c1c', marginBottom: 8 }}>Cancelamentos sem peca localizada ({cancelNaoAchados.length})</div>
            <div style={{ fontSize: 12, color: '#b91c1c', marginBottom: 10 }}>O pedido veio como cancelado no Bling, mas a peca correspondente nao foi localizada no ANB para estorno automatico.</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {cancelNaoAchados.slice(0, 5).map((item) => (
                <div key={item.entryKey} style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: '#b91c1c' }}>
                  {item.idPeca} - {item.descricao.slice(0, 40)}...
                </div>
              ))}
              {cancelNaoAchados.length > 5 && <div style={{ fontSize: 12, color: '#b91c1c' }}>+{cancelNaoAchados.length - 5} mais...</div>}
            </div>
          </div>
        )}

        {buscou && pendentes.length === 0 && confirmados.length === 0 && sucataImportacao.length === 0 && naoAchados.length === 0 && cancelPendentes.length === 0 && cancelAprovados.length === 0 && cancelSemBaixa.length === 0 && cancelJaAplicados.length === 0 && cancelNaoAchados.length === 0 && (
          <div style={{ textAlign: 'center', padding: '48px 20px', color: 'var(--gray-400)', fontSize: 14 }}>Nenhuma venda ou cancelamento encontrado no periodo.</div>
        )}
        </>)}
      </div>

      {textoNfeModal ? (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(10,10,10,.45)', zIndex: 300, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }} onClick={() => setTextoNfeModal(null)}>
          <div onClick={(e) => e.stopPropagation()} style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 14, width: '100%', maxWidth: 720, maxHeight: '86vh', overflowY: 'auto', boxShadow: '0 12px 32px rgba(0,0,0,.12)' }}>
            <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--gray-800)' }}>Texto NF-e — Pedido #{textoNfeModal.pedidoNum}</div>
              <button onClick={() => setTextoNfeModal(null)} style={{ width: 28, height: 28, borderRadius: 6, border: '1px solid var(--border)', background: 'var(--white)', cursor: 'pointer' }}>X</button>
            </div>
            <div style={{ padding: 20, display: 'grid', gap: 16 }}>
              {textoNfeModal.itens.map((it: any, i: number) => (
                <div key={i}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 6 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--gray-600)' }}>{it.textoNfeTipo}{it.skuSistema ? ` — ${it.skuSistema}` : ''}</div>
                    <button onClick={() => { navigator.clipboard?.writeText(String(it.textoNfe || '')); }} style={{ border: '1px solid var(--border)', background: 'var(--white)', borderRadius: 7, padding: '5px 12px', fontSize: 12, fontWeight: 600, cursor: 'pointer', color: 'var(--blue-500)' }}>Copiar</button>
                  </div>
                  <div style={{ background: '#f8fafc', border: '1px solid #dbe3ef', borderRadius: 10, padding: 14, fontSize: 13, color: 'var(--gray-800)', whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>{it.textoNfe}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {pickerTransportador ? (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(10,10,10,.45)', zIndex: 300, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }} onClick={fecharPickerTransportador}>
          <div onClick={(e) => e.stopPropagation()} style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 14, width: '100%', maxWidth: 380, maxHeight: '70vh', overflowY: 'auto', boxShadow: '0 12px 32px rgba(0,0,0,.12)' }}>
            <div style={{ padding: '14px 18px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', position: 'sticky', top: 0, background: 'var(--white)' }}>
              <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--gray-700)' }}>
                {pickerTransportador.etapa === 'transportadoras' ? 'Escolha a transportadora' : 'Escolha o texto'}
              </span>
              <button type="button" onClick={fecharPickerTransportador} style={{ width: 26, height: 26, borderRadius: 6, border: '1px solid var(--border)', background: 'var(--white)', cursor: 'pointer', fontSize: 13, color: 'var(--gray-500)' }}>✕</button>
            </div>

            {pickerTransportador.etapa === 'transportadoras' ? (
              transportadorasConfig.length ? (
                transportadorasConfig.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => escolherTransportadora(pickerTransportador.pedidoId, t)}
                    style={{ display: 'block', width: '100%', textAlign: 'left', padding: '11px 18px', border: 'none', borderTop: '1px solid var(--gray-100, #eef1f5)', background: 'none', cursor: 'pointer', fontSize: 13.5, color: 'var(--gray-800)' }}
                  >
                    {t.nome}
                    {t.observacoes.length > 1 && (
                      <span style={{ marginLeft: 6, fontSize: 11, color: 'var(--gray-400)' }}>({t.observacoes.length} textos)</span>
                    )}
                  </button>
                ))
              ) : (
                <div style={{ padding: 18, fontSize: 12.5, color: 'var(--gray-400)' }}>
                  Nenhuma transportadora configurada. Configure em Conf. Separação.
                </div>
              )
            ) : (
              (() => {
                const t = transportadorasConfig.find((x) => x.id === pickerTransportador.transportadoraId);
                if (!t) return null;
                return t.observacoes.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    onClick={() => escolherObservacao(pickerTransportador.pedidoId, t.nome, o.texto)}
                    style={{ display: 'block', width: '100%', textAlign: 'left', padding: '11px 18px', border: 'none', borderTop: '1px solid var(--gray-100, #eef1f5)', background: 'none', cursor: 'pointer', fontSize: 13, color: 'var(--gray-800)', whiteSpace: 'pre-wrap', lineHeight: 1.4 }}
                  >
                    {o.texto}
                  </button>
                ));
              })()
            )}
          </div>
        </div>
      ) : null}
    </>
  );
}
