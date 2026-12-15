'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { compressMotoFotoFile } from '@/lib/image-compression';
import EtiquetaCartelaModal from '../estoque/EtiquetaCartelaModal';
import { API_BASE } from '@/lib/api-base';
import { useAuth } from '@/lib/auth';
import { canAccessPage, canProcessAction } from '@/lib/permissions';
import FluxoDesmontagemTab from './FluxoDesmontagemTab';
import FipeConsultaModal from './FipeConsultaModal';
import { usePersistentTab } from '@/lib/use-persistent-tab';
const API = API_BASE;

function fmt(v: number) {
  return v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function fmtDate(value?: string | null) {
  if (!value) return '--';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '--';
  return date.toLocaleDateString('pt-BR');
}

function fmtDateTime(value?: string | null) {
  if (!value) return '--';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '--';
  return date.toLocaleString('pt-BR');
}

function normalizeSearchText(value: unknown) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function countDetranLabels(value: unknown) {
  const text = String(value ?? '').trim();
  if (!text) return 0;

  return text
    .split('/')
    .map((item) => item.trim())
    .filter(Boolean)
    .length;
}

function onlyDigits(value: unknown) {
  return String(value ?? '').replace(/\D/g, '');
}

function maskCpf(value: unknown) {
  const digits = onlyDigits(value).slice(0, 11);
  if (digits.length <= 3) return digits;
  if (digits.length <= 6) return `${digits.slice(0, 3)}.${digits.slice(3)}`;
  if (digits.length <= 9) return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6)}`;
  return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`;
}

function maskPhone(value: unknown) {
  const digits = onlyDigits(value).slice(0, 11);
  if (digits.length <= 2) return digits ? `(${digits}` : '';
  if (digits.length <= 7) return `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
  return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
}

function maskCep(value: unknown) {
  const digits = onlyDigits(value).slice(0, 8);
  if (digits.length <= 5) return digits;
  return `${digits.slice(0, 5)}-${digits.slice(5)}`;
}

function maskMoneyBR(value: unknown) {
  const digits = onlyDigits(value);
  if (!digits) return '';
  const cents = Number(digits) / 100;
  return cents.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function slugArquivoContrato(value: unknown, fallback: string) {
  const slug = String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || fallback;
}

function dataArquivoContrato(value: unknown) {
  const text = String(value ?? '').trim();
  const meses: Record<string, string> = {
    janeiro: '01', fevereiro: '02', marco: '03', março: '03', abril: '04', maio: '05', junho: '06',
    julho: '07', agosto: '08', setembro: '09', outubro: '10', novembro: '11', dezembro: '12',
  };

  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

  const br = text.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (br) return `${br[3]}-${br[2].padStart(2, '0')}-${br[1].padStart(2, '0')}`;

  const extenso = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/(\d{1,2})\s+de\s+([a-z]+)\s+de\s+(\d{4})/);
  if (extenso) return `${extenso[3]}-${(meses[extenso[2]] || '00')}-${extenso[1].padStart(2, '0')}`;

  const date = new Date(text || Date.now());
  if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
  return new Date().toISOString().slice(0, 10);
}

function localDataContratoAtual() {
  const meses = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const partes = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: 'numeric', year: 'numeric' }).formatToParts(new Date());
  const dia = partes.find((parte) => parte.type === 'day')?.value || '01';
  const mes = Math.max(0, Number(partes.find((parte) => parte.type === 'month')?.value || '1') - 1);
  const ano = partes.find((parte) => parte.type === 'year')?.value || String(new Date().getFullYear());
  return `Jundiaí/SP - ${dia} de ${meses[mes] || 'janeiro'} de ${ano}`;
}

function nomeArquivoContratoPdf(source: any, numeroContrato?: unknown) {
  const dados = source?.dados && typeof source.dados === 'object' ? source.dados : source;
  const numero = slugArquivoContrato(numeroContrato ?? source?.id ?? 'novo', 'novo');
  const cliente = slugArquivoContrato(dados?.nomeVendedor, 'cliente');
  const moto = slugArquivoContrato(dados?.marcaModelo, 'moto');
  const data = dataArquivoContrato(dados?.localData || source?.criadoEm || source?.createdAt || Date.now());
  return `contrato-${numero}-${cliente}-${moto}-${data}.pdf`;
}

function contratoMaskValue(field: string, value: string) {
  if (field === 'cpfVendedor' || field === 'cpfRepresentante') return maskCpf(value);
  if (field === 'telefone') return maskPhone(value);
  if (field === 'cepVendedor') return maskCep(value);
  if (field === 'valorReais' || field === 'debitoIpvaValor' || field === 'debitoLicenciamentoValor' || field === 'debitoMultasValor') return maskMoneyBR(value);
  return value;
}

function normalizarContratoForm(dados: Record<string, any>) {
  const form = { ...FORM_VAZIO, ...dados };
  return {
    ...form,
    cpfVendedor: maskCpf(form.cpfVendedor),
    telefone: maskPhone(form.telefone),
    cepVendedor: maskCep(form.cepVendedor),
    cpfRepresentante: maskCpf(form.cpfRepresentante),
    valorReais: form.valorReais ? maskMoneyBR(form.valorReais) : '',
    valorExtenso: form.valorExtenso || valorReaisPorExtenso(form.valorReais),
    debitoIpvaValor: form.debitoIpvaValor ? maskMoneyBR(form.debitoIpvaValor) : '',
    debitoLicenciamentoValor: form.debitoLicenciamentoValor ? maskMoneyBR(form.debitoLicenciamentoValor) : '',
    debitoMultasValor: form.debitoMultasValor ? maskMoneyBR(form.debitoMultasValor) : '',
    localData: form.localData || localDataContratoAtual(),
  };
}

const UNIDADES_EXTENSO = ['', 'um', 'dois', 'tres', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove'];
const DEZ_A_DEZENOVE_EXTENSO = ['dez', 'onze', 'doze', 'treze', 'quatorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove'];
const DEZENAS_EXTENSO = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'];
const CENTENAS_EXTENSO = ['', 'cento', 'duzentos', 'trezentos', 'quatrocentos', 'quinhentos', 'seiscentos', 'setecentos', 'oitocentos', 'novecentos'];

function extensoAte999(value: number): string {
  if (value === 0) return '';
  if (value === 100) return 'cem';

  const partes: string[] = [];
  const centenas = Math.floor(value / 100);
  const resto = value % 100;

  if (centenas) partes.push(CENTENAS_EXTENSO[centenas]);
  if (resto >= 10 && resto < 20) partes.push(DEZ_A_DEZENOVE_EXTENSO[resto - 10]);
  else {
    const dezenas = Math.floor(resto / 10);
    const unidades = resto % 10;
    if (dezenas) partes.push(DEZENAS_EXTENSO[dezenas]);
    if (unidades) partes.push(UNIDADES_EXTENSO[unidades]);
  }

  return partes.filter(Boolean).join(' e ');
}

function numeroInteiroPorExtenso(value: number): string {
  if (!value) return 'zero';

  const milhoes = Math.floor(value / 1000000);
  const milhares = Math.floor((value % 1000000) / 1000);
  const resto = value % 1000;
  const partes: string[] = [];

  if (milhoes) partes.push(`${milhoes === 1 ? 'um' : extensoAte999(milhoes)} ${milhoes === 1 ? 'milhao' : 'milhoes'}`);
  if (milhares) partes.push(milhares === 1 ? 'mil' : `${extensoAte999(milhares)} mil`);
  if (resto) partes.push(extensoAte999(resto));

  return partes.join(resto && partes.length > 1 && (resto < 100 || resto % 100 === 0) ? ' e ' : ' ');
}

function valorReaisPorExtenso(value: unknown) {
  const digits = onlyDigits(value);
  if (!digits) return '';
  const reais = Math.floor(Number(digits) / 100);
  return numeroInteiroPorExtenso(reais);
}

async function fileToDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function dataUrlToFile(dataUrl: string, fileName: string) {
  const [meta = '', content = ''] = dataUrl.split(',');
  const mimeMatch = meta.match(/^data:([^;]+)(;base64)?$/i);
  const mimeType = mimeMatch?.[1] || 'application/octet-stream';

  if (meta.includes(';base64')) {
    const binary = atob(content || '');
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new File([bytes], fileName, { type: mimeType });
  }

  return new File([decodeURIComponent(content || '')], fileName, { type: mimeType });
}

async function downloadDataUrl(dataUrl: string, fileName: string) {
  const file = dataUrlToFile(dataUrl, fileName);
  const isAppleMobile = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isMobile = /Android|webOS|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) || isAppleMobile;

  // Em mobile, tenta Web Share API primeiro
  if (isMobile) {
    const nav = navigator as Navigator & {
      canShare?: (data: { files?: File[] }) => boolean;
      share?: (data: { title?: string; files?: File[] }) => Promise<void>;
    };
    if (typeof nav.share === 'function' && typeof nav.canShare === 'function') {
      try {
        if (nav.canShare({ files: [file] })) {
          await nav.share({ title: fileName, files: [file] });
          return;
        }
      } catch (error: any) {
        if (error?.name === 'AbortError') return;
      }
    }
    // fallback mobile: abre em nova aba
    const objectUrl = URL.createObjectURL(file);
    window.open(objectUrl, '_blank', 'noopener,noreferrer');
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    return;
  }

  // Desktop: sempre usa link direto
  const objectUrl = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = fileName;
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

// Acima deste tamanho, a foto e recomprimida para ~1MB no download (e o banco e atualizado).
const MOTO_FOTO_RECOMPRESS_THRESHOLD = Math.round(1.15 * 1024 * 1024);

function buildAnexoFileName(prefixo: string | undefined, label: string, originalName: string) {
  const ext = originalName.includes('.') ? '.' + originalName.split('.').pop() : '';
  if (!prefixo) return originalName;
  // mesma limpeza do backend: tira caracteres invalidos e o ponto final do rotulo ("Foto Lateral Dir.")
  const rotulo = label.replace(/[\\/:*?"<>|]/g, '').replace(/\.+$/, '').trim();
  return `${prefixo}_${rotulo}${ext}`;
}

async function downloadMotoAttachment(motoId: number, key: string, attachment: { name: string; dataUrl?: string } | null, prefixo?: string, label?: string) {
  if (!attachment) return;
  if (!motoId) return;
  if (attachment.dataUrl) {
    const finalName = (prefixo && label) ? buildAnexoFileName(prefixo, label, attachment.name) : attachment.name;
    await downloadDataUrl(attachment.dataUrl, finalName);
    return;
  }

  const data = await api.motos.anexo(motoId, key, label);
  if (!data?.dataUrl) return;

  const srcName = data.name || attachment.name;
  // Prioriza o nome calculado no backend (prefixo confiavel); senao, monta no front; senao, nome original.
  const finalName = data.downloadName || ((prefixo && label) ? buildAnexoFileName(prefixo, label, srcName) : srcName);

  // Se for imagem grande (>~1,15MB), comprime para ~1MB, ATUALIZA o banco e baixa a versao comprimida.
  // Imagens ja pequenas baixam sem mexer (evita perda de qualidade e gravacao desnecessaria).
  let urlParaBaixar = data.dataUrl;
  try {
    const file = dataUrlToFile(data.dataUrl, srcName);
    if (file.type.startsWith('image/') && file.size > MOTO_FOTO_RECOMPRESS_THRESHOLD) {
      const result = await compressMotoFotoFile(file);
      if (result.compressed && result.dataUrl) {
        urlParaBaixar = result.dataUrl;
        // Atualiza SO essa foto no banco, em segundo plano (best-effort): nao bloqueia o download e ignora erro.
        api.motos.replaceAnexo(motoId, key, { name: result.fileName, dataUrl: result.dataUrl }).catch(() => {});
      }
    }
  } catch { /* compressao falhou: baixa o original mesmo assim */ }

  await downloadDataUrl(urlParaBaixar, finalName);
}

const MOTO_ANEXO_FIELDS = [
  { key: 'nfeLeilao', label: 'NF-e Leilao' },
  { key: 'atpve', label: 'ATPV-e' },
  { key: 'reciboLeilao', label: 'Recibo Leilao' },
  { key: 'baixaDetran', label: 'Baixa Detran' },
  { key: 'registroDetran', label: 'Registro Detran' },
  { key: 'laudoTecnicoEtiquetas', label: 'Laudo Tecnico Etiquetas' },
  { key: 'laudoTecnicoEtiquetasComplementar', label: 'Laudo Tecnico Etiquetas Complementar' },
  { key: 'nfeEntrada', label: 'NF-e Entrada' },
  { key: 'certBaixa', label: 'Certificado de Baixa' },
  { key: 'recibo', label: 'Recibo' },
  { key: 'editalLeilao', label: 'Edital do Leilao' },
  { key: 'laudoVeicular', label: 'Laudo Veicular' },
  { key: 'laudoDescaracterizacao', label: 'Laudo de Descaracterizacao' },
  { key: 'fotoDianteira', label: 'Foto Dianteira' },
  { key: 'fotoTraseira', label: 'Foto Traseira' },
  { key: 'fotoLateralDireita', label: 'Foto Lateral Dir.' },
  { key: 'fotoLateralEsquerda', label: 'Foto Lateral Esq.' },
  { key: 'fotoPainel', label: 'Foto Painel' },
  { key: 'fotoChassi', label: 'Foto Chassi' },
  { key: 'fotoNumeroMotor', label: 'Num. do Motor' },
] as const;

const MAX_MOTO_ANEXO_FILE_SIZE_BYTES = 18 * 1024 * 1024;

const cs: any = {
  topbar: { height: 'var(--topbar-h)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 28px', background: 'var(--white)', borderBottom: '1px solid var(--border)', position: 'sticky' as const, top: 0, zIndex: 50 },
  title: { fontFamily: 'Fraunces, serif', fontSize: 17, fontWeight: 600, letterSpacing: '-0.3px' },
  sub: { fontSize: 12, color: 'var(--ink-muted)', marginTop: 2 },
  card: { background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden', boxShadow: 'var(--shadow-sm)' },
  th: { padding: '10px 14px', textAlign: 'left' as const, fontFamily: 'Geist Mono, monospace', fontSize: 10.5, letterSpacing: '0.7px', textTransform: 'uppercase' as const, color: 'var(--ink-muted)', whiteSpace: 'nowrap' as const, cursor: 'pointer' },
  td: { padding: '11px 14px', verticalAlign: 'middle' as const, borderBottom: '1px solid var(--border)' },
  btn: { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '8px 16px', borderRadius: 6, fontSize: 13, fontWeight: 500, cursor: 'pointer', border: '1px solid transparent', fontFamily: 'Geist, sans-serif' },
  input: { background: 'var(--gray-50)', border: '1px solid var(--border)', borderRadius: 6, padding: '7px 11px', fontSize: 13, fontFamily: 'Geist, sans-serif', outline: 'none', height: 32 },
  fi: { width: '100%', background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 6, padding: '8px 12px', fontSize: 13.5, fontFamily: 'Geist, sans-serif', outline: 'none', marginTop: 5, color: 'var(--ink)' },
  fl: { fontSize: 12, fontWeight: 500, color: 'var(--ink-soft)' },
};

type MotosViewportMode = 'phone' | 'tablet-portrait' | 'tablet-landscape' | 'desktop';

// Proximo prefixo do SKU para uma marca ja conhecida: olha o maior prefixo (letras + numero) das motos da mesma marca e soma 1 (BM03 -> BM04).
// Marca nova (sem nenhum prefixo ainda): devolve vazio, o preenchimento fica por conta do usuario.
function proximoPrefixoDaMarca(marca: string, motos: any[], prefixos: any[]): string {
  const norm = (s: any) => String(s || '').trim().toUpperCase();
  const m = norm(marca);
  if (!m) return '';
  const ids = new Set<number>(motos.filter((x) => norm(x.marca) === m).map((x) => Number(x.id)));
  let maior: { letras: string; num: number; largura: number } | null = null;
  for (const p of prefixos) {
    if (!ids.has(Number(p.motoId))) continue;
    const r = /^([A-Z]+)(\d+)$/.exec(norm(p.prefixo));
    if (!r) continue;
    const num = parseInt(r[2], 10);
    if (!maior || num > maior.num) maior = { letras: r[1], num, largura: r[2].length };
  }
  return maior ? maior.letras + String(maior.num + 1).padStart(maior.largura, '0') : '';
}

// Campo de marca com sugestoes: conforme digita, lista as marcas da tabela (FIPE + marcas ja usadas no sistema).
function MarcaInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [marcas, setMarcas] = useState<string[]>([]);
  const [aberto, setAberto] = useState(false);
  const [ativo, setAtivo] = useState(-1);
  useEffect(() => {
    fetch(`${API}/fipe/marcas-cadastradas`, { credentials: 'include' })
      .then((r) => r.json())
      .then((d) => setMarcas(Array.isArray(d?.marcas) ? d.marcas : []))
      .catch(() => setMarcas([]));
  }, []);
  const chave = (t: string) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const q = chave(value);
  const sugestoes = marcas
    .filter((m) => !q || chave(m).includes(q))
    .sort((a, b) => Number(chave(b).startsWith(q)) - Number(chave(a).startsWith(q)) || a.localeCompare(b))
    .filter((m) => chave(m) !== q)
    .slice(0, 8);
  function escolher(m: string) { onChange(m); setAberto(false); setAtivo(-1); }
  return (
    <div style={{ marginBottom: 14, position: 'relative' }}>
      <label style={cs.fl}>Marca *</label>
      <input
        style={cs.fi}
        placeholder="Ex: YAMAHA"
        value={value}
        autoComplete="off"
        onChange={(e) => { onChange(e.target.value); setAberto(true); setAtivo(-1); }}
        onFocus={() => setAberto(true)}
        onBlur={() => setTimeout(() => setAberto(false), 120)}
        onKeyDown={(e) => {
          if (!aberto || !sugestoes.length) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); setAtivo((a) => Math.min(a + 1, sugestoes.length - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setAtivo((a) => Math.max(a - 1, 0)); }
          else if (e.key === 'Enter' && ativo >= 0) { e.preventDefault(); escolher(sugestoes[ativo]); }
          else if (e.key === 'Escape') setAberto(false);
        }}
      />
      {aberto && sugestoes.length > 0 && (
        <div style={{ position: 'absolute', left: 0, right: 0, top: '100%', marginTop: 2, zIndex: 30, background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 8, boxShadow: 'var(--shadow-lg)', maxHeight: 240, overflowY: 'auto' }}>
          {sugestoes.map((m, i) => (
            <div
              key={m}
              onMouseDown={(e) => { e.preventDefault(); escolher(m); }}
              onMouseEnter={() => setAtivo(i)}
              style={{ padding: '8px 12px', fontSize: 13, cursor: 'pointer', background: i === ativo ? 'var(--gray-50)' : 'transparent' }}
            >
              {m}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Modal({ open, title, onClose, onSave, moto, todasMotos = [], viewportMode = 'desktop' }: any) {
  const empty = { marca: '', modelo: '', ano: '', anoFabricacao: '', numeroMotor: '', cor: '', placa: '', chassi: '', renavam: '', notaFiscalEntrada: '', notaFiscalEntradaData: '', cilindros: '', combustivel: '', cilindrada: '', potencia: '', dataCompra: '', precoCompra: '', origemCompra: '', valorFipe: '', observacoes: '' };
  const [form, setForm] = useState(empty);
  const [fipeAberta, setFipeAberta] = useState(false);
  const [dadosCopiados, setDadosCopiados] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [gerandoFolhaCapa, setGerandoFolhaCapa] = useState(false);
  // Prefixo do SKU (lista "prefixo -> moto" do Bling): obrigatorio na moto nova, editavel sempre
  const [prefixo, setPrefixo] = useState('');
  const [prefixoEditado, setPrefixoEditado] = useState(false);
  const [prefixosCfg, setPrefixosCfg] = useState<any[]>([]);
  useEffect(() => {
    if (!open) return;
    setPrefixoEditado(false);
    fetch(`${API}/bling/config-produtos`, { credentials: 'include' })
      .then((r) => r.json())
      .then((d) => setPrefixosCfg(Array.isArray(d?.prefixos) ? d.prefixos : []))
      .catch(() => setPrefixosCfg([]));
  }, [open, moto]);
  useEffect(() => {
    if (!open || !moto) return;
    const atual = prefixosCfg.find((p) => Number(p.motoId) === Number(moto.id));
    setPrefixo(atual ? String(atual.prefixo || '') : '');
  }, [open, moto, prefixosCfg]);
  // moto nova + marca ja conhecida: sugere o proximo sequencial (enquanto voce nao mexer no campo)
  useEffect(() => {
    if (!open || moto || prefixoEditado) return;
    setPrefixo(proximoPrefixoDaMarca(form.marca, todasMotos, prefixosCfg));
  }, [open, moto, prefixoEditado, form.marca, prefixosCfg, todasMotos]);

  async function handleGerarFolhaCapa() {
    if (!moto?.id) return;
    setGerandoFolhaCapa(true);
    try {
      const resp = await fetch(`${API}/motos/${moto.id}/pdf-folha-capa`, { credentials: 'include' });
      if (!resp.ok) throw new Error('Erro ao gerar PDF');
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `folha-capa-${(moto.marca || '').toLowerCase()}-${moto.id}.pdf`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e: any) { alert(e.message || 'Erro ao gerar Folha de Capa'); }
    setGerandoFolhaCapa(false);
  }

  useEffect(() => {
    if (moto) {
      setForm({
        marca: moto.marca || '',
        modelo: moto.modelo || '',
        ano: moto.ano || '',
        anoFabricacao: moto.anoFabricacao || '',
        numeroMotor: moto.numeroMotor || '',
        cor: moto.cor || '',
        placa: moto.placa || '',
        chassi: moto.chassi || '',
        renavam: moto.renavam || '',
        notaFiscalEntrada: moto.notaFiscalEntrada || '',
        notaFiscalEntradaData: moto.notaFiscalEntradaData?.split('T')[0] || '',
        cilindros: moto.cilindros || '',
        combustivel: moto.combustivel || '',
        cilindrada: moto.cilindrada || '',
        potencia: moto.potencia || '',
        dataCompra: moto.dataCompra?.split('T')[0] || '',
        precoCompra: moto.precoCompra || '',
        origemCompra: moto.origemCompra || '',
        valorFipe: moto.valorFipe != null ? String(moto.valorFipe) : '',
        observacoes: moto.observacoes || '',
      });
    } else {
      setForm(empty);
    }
    setErr('');
  }, [moto, open]);

  if (!open) return null;

  const modalIsPhone = viewportMode === 'phone';
  const modalIsTabletLandscape = viewportMode === 'tablet-landscape';
  const modalColumns = modalIsPhone ? '1fr' : modalIsTabletLandscape ? 'repeat(3, minmax(0, 1fr))' : 'repeat(4, minmax(0, 1fr))';
  const docColumns = modalIsPhone ? '1fr' : modalIsTabletLandscape ? 'repeat(3, minmax(0, 1fr))' : 'repeat(5, minmax(0, 1fr))';
  const modalShellPadding = modalIsPhone ? 0 : modalIsTabletLandscape ? 16 : 24;
  const modalHeaderPadding = modalIsPhone ? '16px 14px 14px' : '22px 24px 16px';
  const modalBodyPadding = modalIsPhone ? '16px 14px 18px' : modalIsTabletLandscape ? '20px 22px' : '22px 24px';
  const modalFooterPadding = modalIsPhone ? '14px' : '16px 24px 22px';

  // Texto com os dados da moto, do jeito que esta no formulario, para colar onde precisar.
  async function copiarDadosMoto() {
    const caixa = (v: any) => String(v || '').trim().toUpperCase();
    const anos = [form.anoFabricacao, form.ano].map((v) => String(v || '').trim());
    const texto = [
      `Marca/Modelo: ${[caixa(form.marca), caixa(form.modelo)].filter(Boolean).join('/')}`,
      `Ano fab./modelo: ${anos.join(' / ')}`,
      `Cor: ${String(form.cor || '').trim()}`,
      `Placa: ${caixa(form.placa)}`,
      `Chassi: ${caixa(form.chassi)}`,
      `RENAVAM: ${String(form.renavam || '').trim()}`,
      `Número do Motor: ${caixa(form.numeroMotor)}`,
    ].join('\n');
    try {
      await navigator.clipboard.writeText(texto);
      setDadosCopiados(true);
      setTimeout(() => setDadosCopiados(false), 2000);
    } catch {
      alert('Nao foi possivel copiar os dados.');
    }
  }

  async function save() {
    if (!form.marca || !form.modelo) {
      setErr('Marca e modelo sao obrigatorios');
      return;
    }
    const prefixoLimpo = prefixo.trim().toUpperCase().replace(/\s+/g, '');
    if (!moto && !prefixoLimpo) {
      setErr('Informe o prefixo do SKU da moto (ex.: BM04). Ele e obrigatorio para salvar uma moto nova.');
      return;
    }
    const emUso = prefixoLimpo ? prefixosCfg.find((p) => String(p.prefixo || '').toUpperCase() === prefixoLimpo && Number(p.motoId) !== Number(moto?.id)) : null;
    if (emUso) {
      setErr(`O prefixo ${prefixoLimpo} ja esta em uso pela moto #${emUso.motoId}.`);
      return;
    }

    setSaving(true);
    try {
      await onSave({
        ...form,
        prefixoSku: prefixoLimpo,
        ano: form.ano ? Number(form.ano) : null,
        anoFabricacao: form.anoFabricacao ? Number(form.anoFabricacao) : null,
        precoCompra: Number(form.precoCompra) || 0,
        valorFipe: form.valorFipe !== '' ? Number(form.valorFipe) : null,
      });
    } catch (e: any) {
      setErr(e.message);
    }
    setSaving(false);
  }

  const row = (label: string, field: string, type = 'text', placeholder = '') => (
    <div style={{ marginBottom: 14 }}>
      <label style={cs.fl}>{label}</label>
      <input
        style={cs.fi}
        type={type}
        placeholder={placeholder}
        value={(form as any)[field]}
        onChange={(e) => setForm({ ...form, [field]: e.target.value })}
      />
    </div>
  );

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(10,10,10,.45)', zIndex: 200, display: 'flex', alignItems: modalIsPhone ? 'stretch' : 'center', justifyContent: 'center', padding: modalShellPadding, backdropFilter: 'blur(2px)' }}>
      <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: modalIsPhone ? 0 : 16, width: '100%', maxWidth: modalIsTabletLandscape ? 900 : 1100, maxHeight: modalIsPhone ? '100dvh' : modalIsTabletLandscape ? 'calc(100dvh - 32px)' : '92vh', minHeight: modalIsPhone ? '100dvh' : undefined, overflowY: 'auto', boxShadow: 'var(--shadow-lg)' }}>
        <div style={{ padding: modalHeaderPadding, borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <div style={{ fontFamily: 'Fraunces, serif', fontSize: modalIsPhone ? 17 : 18, fontWeight: 600 }}>{title}</div>
          <button onClick={onClose} style={{ width: 30, height: 30, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', cursor: 'pointer', fontSize: 16, flexShrink: 0 }}>X</button>
        </div>
        <div style={{ padding: modalBodyPadding }}>
          <div style={{ fontSize: 11, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', letterSpacing: '0.8px', textTransform: 'uppercase', marginBottom: 12, paddingBottom: 8, borderBottom: '1px solid var(--border)' }}>Identificacao</div>
          <div style={{ display: 'grid', gridTemplateColumns: modalColumns, gap: 12 }}>
            <MarcaInput value={form.marca} onChange={(v) => setForm({ ...form, marca: v })} />
            {row('Modelo *', 'modelo', 'text', 'Ex: CROSSER')}
            {row('Ano fabricação', 'anoFabricacao', 'number', '2023')}
            {row('Ano modelo', 'ano', 'number', '2024')}
            {row('Cor', 'cor', 'text', 'Ex: Preto')}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: modalColumns, gap: 12 }}>
            <div style={{ marginBottom: 14 }}>
              <label style={cs.fl}>Prefixo do SKU{moto ? '' : ' *'}</label>
              <input
                style={{ ...cs.fi, fontFamily: 'JetBrains Mono, monospace', textTransform: 'uppercase', letterSpacing: '.5px' }}
                placeholder="Ex: BM04"
                value={prefixo}
                onChange={(e) => { setPrefixo(e.target.value.toUpperCase()); setPrefixoEditado(true); }}
              />
              <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 4, lineHeight: 1.4 }}>
                {moto ? 'Prefixo do SKU desta moto (Conf. Prefixo).' : prefixo && !prefixoEditado ? 'Sugerido pelo ultimo prefixo da marca. Pode editar.' : 'Obrigatorio. Entra automaticamente no Conf. Prefixo ao salvar.'}
              </div>
            </div>
          </div>
          <div style={{ fontSize: 11, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', letterSpacing: '0.8px', textTransform: 'uppercase', margin: '16px 0 12px', paddingBottom: 8, borderBottom: '1px solid var(--border)' }}>Documentacao</div>
          <div style={{ display: 'grid', gridTemplateColumns: docColumns, gap: 12 }}>
            {row('Placa', 'placa', 'text', 'ABC-1234')}
            {row('Chassi', 'chassi', 'text')}
            {row('Renavam', 'renavam', 'text')}
            {row('Número do motor', 'numeroMotor', 'text')}
            {row('Nº NF de Entrada', 'notaFiscalEntrada', 'text', 'NF de entrada da moto')}
            {row('Data da NF de Entrada', 'notaFiscalEntradaData', 'date')}
          </div>
          <div style={{ fontSize: 11, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', letterSpacing: '0.8px', textTransform: 'uppercase', margin: '16px 0 12px', paddingBottom: 8, borderBottom: '1px solid var(--border)' }}>Dados tecnicos (usados no texto da NF-e)</div>
          <div style={{ display: 'grid', gridTemplateColumns: modalColumns, gap: 12 }}>
            {row('Cilindros', 'cilindros', 'text', 'Ex: 2')}
            {row('Combustivel', 'combustivel', 'text', 'Ex: Gasolina')}
            {row('Cilindrada (cm³)', 'cilindrada', 'text', 'Ex: 745')}
            {row('Potencia (cv)', 'potencia', 'text', 'Ex: 58')}
          </div>
          <div style={{ fontSize: 11, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', letterSpacing: '0.8px', textTransform: 'uppercase', margin: '16px 0 12px', paddingBottom: 8, borderBottom: '1px solid var(--border)' }}>Compra</div>
          <div style={{ display: 'grid', gridTemplateColumns: modalColumns, gap: 12 }}>
            {row('Data de compra', 'dataCompra', 'date')}
            {row('Preco de compra (R$) *', 'precoCompra', 'number', '0,00')}
            <div style={{ marginBottom: 14 }}>
              <label style={cs.fl}>Valor FIPE na epoca (R$)</label>
              <div style={{ display: 'flex', gap: 6, alignItems: 'stretch' }}>
                <input style={{ ...cs.fi, minWidth: 0 }} type="number" placeholder="Ex: 45000" value={form.valorFipe} onChange={(e) => setForm({ ...form, valorFipe: e.target.value })} />
                <button type="button" onClick={() => setFipeAberta(true)} title="Busca o valor na tabela FIPE (mes atual) pela marca e modelo do cadastro" style={{ ...cs.btn, marginTop: 4, padding: '0 14px', background: 'var(--white)', color: 'var(--blue-500)', borderColor: 'var(--blue-500)', fontWeight: 600, whiteSpace: 'nowrap' }}>Consultar</button>
              </div>
            </div>
            {row('Origem da compra', 'origemCompra', 'text', 'Ex: Leilao, Particular...')}
          </div>
          <div style={{ marginBottom: 14 }}>
            <label style={cs.fl}>Observacoes</label>
            <textarea
              style={{ ...cs.fi, resize: 'vertical', minHeight: 64 }}
              value={form.observacoes}
              onChange={(e) => setForm({ ...form, observacoes: e.target.value })}
            />
          </div>
          {err && <div style={{ fontSize: 12, color: 'var(--red)', marginTop: 4 }}>! {err}</div>}
        </div>
        <FipeConsultaModal open={fipeAberta} marca={form.marca} modelo={form.modelo} ano={form.ano} isPhone={modalIsPhone} onClose={() => setFipeAberta(false)} onUsar={(valor: number) => { setForm({ ...form, valorFipe: String(valor) }); setFipeAberta(false); }} />
        <div style={{ padding: modalFooterPadding, display: 'flex', gap: 8, justifyContent: 'space-between', borderTop: '1px solid var(--border)', flexDirection: modalIsPhone ? 'column-reverse' : 'row', alignItems: 'center' }}>
          <div style={{ display: 'flex', gap: 8, flexDirection: modalIsPhone ? 'column' : 'row', width: modalIsPhone ? '100%' : undefined }}>
            <button type="button" onClick={copiarDadosMoto} style={{ ...cs.btn, background: '#eff6ff', color: '#2563eb', borderColor: '#93c5fd', justifyContent: 'center', width: modalIsPhone ? '100%' : undefined }}>
              {dadosCopiados ? '✓ Copiado!' : 'Copiar dados da moto'}
            </button>
            {moto?.id && (
              <button onClick={handleGerarFolhaCapa} disabled={gerandoFolhaCapa} style={{ ...cs.btn, background: '#ecfdf5', color: '#065f46', borderColor: '#d1fae5', justifyContent: 'center', width: modalIsPhone ? '100%' : undefined }}>
                🗂️ {gerandoFolhaCapa ? 'Gerando...' : 'Folha de Capa'}
              </button>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, flexDirection: modalIsPhone ? 'column-reverse' : 'row', width: modalIsPhone ? '100%' : undefined }}>
            <button onClick={onClose} style={{ ...cs.btn, background: 'var(--white)', color: 'var(--ink-soft)', borderColor: 'var(--border-strong)', width: modalIsPhone ? '100%' : undefined, justifyContent: 'center' }}>Cancelar</button>
            <button onClick={save} disabled={saving} style={{ ...cs.btn, background: 'var(--ink)', color: 'var(--white)', width: modalIsPhone ? '100%' : undefined, justifyContent: 'center' }}>{saving ? 'Salvando...' : 'Salvar moto'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function DetranModal({ open, moto, loading, data, updatingId, onToggleStatus, onClose, viewportMode = 'desktop' }: any) {
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<'idPeca' | 'descricao' | 'detranEtiqueta' | 'detranStatus'>('idPeca');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  useEffect(() => {
    if (!open) return;
    setSearch('');
    setSortBy('idPeca');
    setSortDir('asc');
  }, [open, moto?.id]);

  if (!open) return null;

  const itens = Array.isArray(data?.itens) ? data.itens : [];
  const totalSkus = itens.length;
  const totalEtiquetas = itens.reduce((sum: number, item: any) => sum + countDetranLabels(item.detranEtiqueta), 0);
  const etiquetasAtivas = itens
    .filter((item: any) => item.detranStatus !== 'baixada')
    .reduce((sum: number, item: any) => sum + countDetranLabels(item.detranEtiqueta), 0);
  const etiquetasBaixadas = itens
    .filter((item: any) => item.detranStatus === 'baixada')
    .reduce((sum: number, item: any) => sum + countDetranLabels(item.detranEtiqueta), 0);
  const modalIsPhone = viewportMode === 'phone';
  const modalIsTabletPortrait = viewportMode === 'tablet-portrait';
  const modalIsTabletLandscape = viewportMode === 'tablet-landscape';
  const useCardList = modalIsPhone || modalIsTabletPortrait;
  const normalizedSearch = normalizeSearchText(search);

  const filteredItens = normalizedSearch
    ? itens.filter((item: any) => {
        const haystack = [
          item.idPeca,
          item.descricao,
          item.detranEtiqueta,
        ].map(normalizeSearchText).join(' ');
        return haystack.includes(normalizedSearch);
      })
    : itens;

  const sortedItens = [...filteredItens].sort((left: any, right: any) => {
    const direction = sortDir === 'asc' ? 1 : -1;

    if (sortBy === 'detranStatus') {
      const leftValue = left.detranBaixada ? 1 : 0;
      const rightValue = right.detranBaixada ? 1 : 0;
      if (leftValue !== rightValue) return (leftValue - rightValue) * direction;
      return String(left.idPeca || '').localeCompare(String(right.idPeca || ''), 'pt-BR', { sensitivity: 'base', numeric: true }) * direction;
    }

    const leftValue = String(left?.[sortBy] || '');
    const rightValue = String(right?.[sortBy] || '');
    return leftValue.localeCompare(rightValue, 'pt-BR', { sensitivity: 'base', numeric: true }) * direction;
  });

  function toggleSort(column: 'idPeca' | 'descricao' | 'detranEtiqueta' | 'detranStatus') {
    if (sortBy === column) {
      setSortDir((current) => (current === 'asc' ? 'desc' : 'asc'));
      return;
    }

    setSortBy(column);
    setSortDir('asc');
  }

  function sortIndicator(column: 'idPeca' | 'descricao' | 'detranEtiqueta' | 'detranStatus') {
    if (sortBy !== column) return ' ';
    return sortDir === 'asc' ? '^' : 'v';
  }

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(10,10,10,.45)', zIndex: 220, display: 'flex', alignItems: modalIsPhone ? 'stretch' : 'center', justifyContent: 'center', padding: modalIsPhone ? 0 : modalIsTabletLandscape ? 16 : 24, backdropFilter: 'blur(2px)' }}>
      <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: modalIsPhone ? 0 : 16, width: '100%', maxWidth: modalIsTabletLandscape ? 980 : 820, maxHeight: modalIsPhone ? '100dvh' : '90vh', minHeight: modalIsPhone ? '100dvh' : undefined, overflow: 'hidden', boxShadow: '0 16px 40px rgba(0,0,0,.12)' }}>
        <div style={{ padding: modalIsPhone ? '16px 14px 14px' : '20px 24px 16px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <div>
            <div style={{ fontFamily: 'Fraunces, serif', fontSize: modalIsPhone ? 18 : 20, fontWeight: 600 }}>Etiquetas DETRAN</div>
            <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 4 }}>
              {moto ? `ID ${moto.id} - ${moto.marca} ${moto.modelo}` : 'Moto selecionada'}
            </div>
          </div>
          <button onClick={onClose} style={{ width: 30, height: 30, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', cursor: 'pointer', flexShrink: 0 }}>X</button>
        </div>
        <div style={{ padding: modalIsPhone ? 14 : 24, overflowY: 'auto', maxHeight: modalIsPhone ? 'calc(100dvh - 76px)' : 'calc(90vh - 78px)' }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
            <span style={{ background: 'var(--gray-50)', color: 'var(--ink-soft)', border: '1px solid var(--border)', padding: '5px 10px', borderRadius: 999, fontSize: 12, fontWeight: 700 }}>
              SKUs: {totalSkus}
            </span>
            <span style={{ background: '#ecfdf3', color: 'var(--green)', border: '1px solid #86efac', padding: '5px 10px', borderRadius: 999, fontSize: 12, fontWeight: 700 }}>
              Etiquetas ativas: {etiquetasAtivas}
            </span>
            <span style={{ background: '#fef2f2', color: 'var(--red)', border: '1px solid #fca5a5', padding: '5px 10px', borderRadius: 999, fontSize: 12, fontWeight: 700 }}>
              Etiquetas baixadas: {etiquetasBaixadas}
            </span>
            <span style={{ background: 'var(--gray-50)', color: 'var(--ink-soft)', border: '1px solid var(--border)', padding: '5px 10px', borderRadius: 999, fontSize: 12, fontWeight: 700 }}>
              Total etiquetas: {totalEtiquetas}
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: useCardList ? '1fr' : 'minmax(0, 1fr) auto', gap: 10, marginBottom: 16, alignItems: 'center' }}>
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filtrar por ID, descricao ou etiqueta DETRAN..."
              style={{ ...cs.input, width: '100%' }}
            />
            {useCardList ? (
              <select
                value={`${sortBy}:${sortDir}`}
                onChange={(e) => {
                  const [nextSortBy, nextSortDir] = String(e.target.value).split(':');
                  setSortBy(nextSortBy as 'idPeca' | 'descricao' | 'detranEtiqueta' | 'detranStatus');
                  setSortDir(nextSortDir === 'desc' ? 'desc' : 'asc');
                }}
                style={{ ...cs.input, width: '100%' }}
              >
                <option value="idPeca:asc">ID da peca (A-Z)</option>
                <option value="idPeca:desc">ID da peca (Z-A)</option>
                <option value="descricao:asc">Descricao (A-Z)</option>
                <option value="descricao:desc">Descricao (Z-A)</option>
                <option value="detranEtiqueta:asc">Etiqueta DETRAN (A-Z)</option>
                <option value="detranEtiqueta:desc">Etiqueta DETRAN (Z-A)</option>
                <option value="detranStatus:asc">Status (ativas primeiro)</option>
                <option value="detranStatus:desc">Status (baixadas primeiro)</option>
              </select>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--ink-muted)', textAlign: 'right' }}>
                Exibindo {sortedItens.length} SKUs de {totalSkus}
              </div>
            )}
          </div>
          {loading ? (
            <div style={{ fontSize: 13, color: 'var(--ink-muted)' }}>Carregando etiquetas...</div>
          ) : !itens.length ? (
            <div style={{ fontSize: 13, color: 'var(--ink-muted)' }}>Nenhuma etiqueta DETRAN encontrada para essa moto.</div>
          ) : !sortedItens.length ? (
            <div style={{ fontSize: 13, color: 'var(--ink-muted)' }}>Nenhuma etiqueta encontrada com esse filtro.</div>
          ) : useCardList ? (
            <div style={{ display: 'grid', gap: 12 }}>
              {sortedItens.map((item: any) => (
                <div key={item.id} style={{ border: '1px solid var(--border)', borderRadius: 14, padding: modalIsPhone ? 14 : 16, background: 'var(--white)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, marginBottom: 10 }}>
                    <div>
                      <div style={{ fontFamily: 'Geist Mono, monospace', fontSize: 12.5, color: 'var(--blue-600)' }}>{item.idPeca}</div>
                      <div style={{ marginTop: 4, fontSize: 13, color: 'var(--ink)', lineHeight: 1.45 }}>{item.descricao}</div>
                    </div>
                    <span style={{
                      display: 'inline-flex',
                      alignSelf: 'flex-start',
                      padding: '4px 10px',
                      borderRadius: 999,
                      fontSize: 11,
                      fontWeight: 700,
                      border: `1px solid ${item.detranBaixada ? '#fca5a5' : '#86efac'}`,
                      background: item.detranBaixada ? '#fef2f2' : '#ecfdf3',
                      color: item.detranBaixada ? 'var(--red)' : 'var(--green)',
                    }}>
                      {item.detranStatusLabel}
                    </span>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: modalIsPhone ? '1fr' : '1fr 1fr', gap: 10 }}>
                    <div>
                      <div style={{ fontSize: 10.5, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', textTransform: 'uppercase' }}>Etiqueta</div>
                      <div style={{ marginTop: 3, fontFamily: 'Geist Mono, monospace', fontSize: 12.5, color: 'var(--ink)' }}>{item.detranEtiqueta}</div>
                    </div>
                    <div>
                      <div style={{ fontSize: 10.5, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', textTransform: 'uppercase' }}>Baixa</div>
                      <div style={{ marginTop: 3, fontSize: 12.5, color: 'var(--ink)' }}>{item.detranBaixadaAt ? fmtDateTime(item.detranBaixadaAt) : '--'}</div>
                    </div>
                  </div>
                  <button
                    onClick={() => onToggleStatus(item, item.detranBaixada ? 'ativa' : 'baixada')}
                    disabled={updatingId === item.id}
                    style={{
                      ...cs.btn,
                      width: '100%',
                      justifyContent: 'center',
                      marginTop: 12,
                      padding: '8px 12px',
                      fontSize: 12,
                      border: `1px solid ${item.detranBaixada ? '#86efac' : '#fca5a5'}`,
                      background: item.detranBaixada ? '#ecfdf3' : '#fef2f2',
                      color: item.detranBaixada ? 'var(--green)' : 'var(--red)',
                      opacity: updatingId === item.id ? 0.7 : 1,
                    }}
                  >
                    {updatingId === item.id ? 'Salvando...' : item.detranBaixada ? 'Reativar' : 'Confirmar baixa'}
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ border: '1px solid var(--border)', borderRadius: 12, overflow: 'hidden' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead style={{ background: 'var(--gray-50)', borderBottom: '1px solid var(--border)' }}>
                  <tr>
                    <th style={cs.th}>
                      <button type="button" onClick={() => toggleSort('idPeca')} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', padding: 0, cursor: 'pointer', font: 'inherit', color: 'inherit' }}>
                        <span>ID Peca</span>
                        <span style={{ fontSize: 11, minWidth: 10 }}>{sortIndicator('idPeca')}</span>
                      </button>
                    </th>
                    <th style={cs.th}>
                      <button type="button" onClick={() => toggleSort('descricao')} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', padding: 0, cursor: 'pointer', font: 'inherit', color: 'inherit' }}>
                        <span>Descricao</span>
                        <span style={{ fontSize: 11, minWidth: 10 }}>{sortIndicator('descricao')}</span>
                      </button>
                    </th>
                    <th style={cs.th}>
                      <button type="button" onClick={() => toggleSort('detranEtiqueta')} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', padding: 0, cursor: 'pointer', font: 'inherit', color: 'inherit' }}>
                        <span>Numero da etiqueta</span>
                        <span style={{ fontSize: 11, minWidth: 10 }}>{sortIndicator('detranEtiqueta')}</span>
                      </button>
                    </th>
                    <th style={cs.th}>
                      <button type="button" onClick={() => toggleSort('detranStatus')} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', padding: 0, cursor: 'pointer', font: 'inherit', color: 'inherit' }}>
                        <span>Status</span>
                        <span style={{ fontSize: 11, minWidth: 10 }}>{sortIndicator('detranStatus')}</span>
                      </button>
                    </th>
                    <th style={cs.th}>Acao</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedItens.map((item: any) => (
                    <tr key={item.id}>
                      <td style={{ ...cs.td, fontFamily: 'Geist Mono, monospace', fontSize: 12.5 }}>{item.idPeca}</td>
                      <td style={cs.td}>{item.descricao}</td>
                      <td style={{ ...cs.td, fontFamily: 'Geist Mono, monospace', fontSize: 12.5, color: 'var(--blue-600)' }}>{item.detranEtiqueta}</td>
                      <td style={cs.td}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <span style={{
                            display: 'inline-flex',
                            alignSelf: 'flex-start',
                            padding: '4px 10px',
                            borderRadius: 999,
                            fontSize: 11,
                            fontWeight: 700,
                            border: `1px solid ${item.detranBaixada ? '#fca5a5' : '#86efac'}`,
                            background: item.detranBaixada ? '#fef2f2' : '#ecfdf3',
                            color: item.detranBaixada ? 'var(--red)' : 'var(--green)',
                          }}>
                            {item.detranStatusLabel}
                          </span>
                          {item.detranBaixadaAt && (
                            <span style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                              Baixada em {fmtDateTime(item.detranBaixadaAt)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={cs.td}>
                        <button
                          onClick={() => onToggleStatus(item, item.detranBaixada ? 'ativa' : 'baixada')}
                          disabled={updatingId === item.id}
                          style={{
                            ...cs.btn,
                            padding: '6px 10px',
                            fontSize: 11,
                            border: `1px solid ${item.detranBaixada ? '#86efac' : '#fca5a5'}`,
                            background: item.detranBaixada ? '#ecfdf3' : '#fef2f2',
                            color: item.detranBaixada ? 'var(--green)' : 'var(--red)',
                            opacity: updatingId === item.id ? 0.7 : 1,
                          }}
                        >
                          {updatingId === item.id ? 'Salvando...' : item.detranBaixada ? 'Reativar' : 'Confirmar baixa'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function AnexosMotoModal({ open, moto, prefixo, loading, data, saving, onClose, onSave, viewportMode = 'desktop' }: any) {
  const [form, setForm] = useState<Record<string, { name: string; dataUrl?: string } | null>>({});
  const [changedKeys, setChangedKeys] = useState<string[]>([]);
  const [removedKeys, setRemovedKeys] = useState<string[]>([]);
  const [localError, setLocalError] = useState('');
  const [gerandoPdf, setGerandoPdf] = useState(false);
  const [gerandoFolhaCapa, setGerandoFolhaCapa] = useState(false);

  async function handleGerarFolhaCapa() {
    if (!moto?.id) return;
    setGerandoFolhaCapa(true);
    try {
      const resp = await fetch(`${API}/motos/${moto.id}/pdf-folha-capa`, { credentials: 'include' });
      if (!resp.ok) throw new Error('Erro ao gerar PDF');
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `folha-capa-${(moto.marca || '').toLowerCase()}-${(moto.modelo || '').toLowerCase()}-${moto.id}.pdf`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err: any) {
      alert(err.message || 'Erro ao gerar Folha de Capa');
    }
    setGerandoFolhaCapa(false);
  }

  async function handleGerarPdfVistoria() {
    if (!moto?.id) return;
    setGerandoPdf(true);
    try {
      const resp = await fetch(`${API}/motos/${moto.id}/pdf-vistoria`, { credentials: 'include' });
      if (!resp.ok) throw new Error('Erro ao gerar PDF');
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vistoria-${(moto.marca || '').toLowerCase()}-${(moto.modelo || '').toLowerCase()}-${moto.id}.pdf`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err: any) {
      alert(err.message || 'Erro ao gerar PDF de vistoria');
    }
    setGerandoPdf(false);
  }

  useEffect(() => {
    if (!open) return;
    setChangedKeys([]);
    setRemovedKeys([]);
    setLocalError('');
    setForm(data?.anexos || {});
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (changedKeys.length || removedKeys.length) return;
    setForm(data?.anexos || {});
  }, [open, data, changedKeys.length, removedKeys.length]);

  async function handleFileChange(key: string, event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > MAX_MOTO_ANEXO_FILE_SIZE_BYTES) {
      setLocalError('Arquivo muito grande para envio pelo navegador. Use um arquivo de ate 18 MB.');
      event.target.value = '';
      return;
    }
    // Fotos (imagens) sao comprimidas para ~1 MB; PDFs/documentos seguem sem alteracao.
    let name = file.name;
    let dataUrl: string;
    if (file.type.startsWith('image/')) {
      const result = await compressMotoFotoFile(file);
      dataUrl = result.dataUrl;
      name = result.fileName;
    } else {
      dataUrl = await fileToDataUrl(file);
    }
    // ja mostra o nome padronizado (PREFIXO_Rotulo.ext), o mesmo que o backend grava e o download usa
    const campo = MOTO_ANEXO_FIELDS.find((item) => item.key === key);
    if (campo) name = buildAnexoFileName(prefixo, campo.label, name);
    setLocalError('');
    setForm((current) => ({ ...current, [key]: { name, dataUrl } }));
    setChangedKeys((current) => Array.from(new Set([...current, key])));
    setRemovedKeys((current) => current.filter((item) => item !== key));
    event.target.value = '';
  }

  function clearFile(key: string) {
    const hadExistingFile = Boolean(form?.[key]);
    setForm((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    setChangedKeys((current) => current.filter((item) => item !== key));
    if (hadExistingFile) {
      setRemovedKeys((current) => Array.from(new Set([...current, key])));
    }
  }

  if (!open) return null;

  const total = Object.keys(form || {}).length;
  const modalIsPhone = viewportMode === 'phone';
  const modalIsTabletPortrait = viewportMode === 'tablet-portrait';
  const modalIsTabletLandscape = viewportMode === 'tablet-landscape';
  const useCardList = modalIsPhone || modalIsTabletPortrait;

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(10,10,10,.45)', zIndex: 230, display: 'flex', alignItems: modalIsPhone ? 'stretch' : 'center', justifyContent: 'center', padding: modalIsPhone ? 0 : modalIsTabletLandscape ? 16 : 24, backdropFilter: 'blur(2px)' }}>
      <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: modalIsPhone ? 0 : 16, width: '100%', maxWidth: modalIsTabletLandscape ? 1100 : 980, maxHeight: modalIsPhone ? '100dvh' : '92vh', minHeight: modalIsPhone ? '100dvh' : undefined, overflow: 'hidden', boxShadow: '0 16px 40px rgba(0,0,0,.12)' }}>
        <div style={{ padding: modalIsPhone ? '16px 14px 14px' : '20px 24px 16px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <div>
            <div style={{ fontFamily: 'Fraunces, serif', fontSize: modalIsPhone ? 18 : 20, fontWeight: 600 }}>Anexos da moto</div>
            <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 4 }}>
              {moto ? `ID ${moto.id} - ${moto.marca} ${moto.modelo}` : 'Moto selecionada'}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 }}>
            <button
              type="button"
              onClick={handleGerarFolhaCapa}
              disabled={gerandoFolhaCapa || !moto?.id}
              title="Gerar Folha de Capa"
              style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px', borderRadius: 8, border: '1px solid #d1fae5', background: '#ecfdf5', color: '#065f46', cursor: gerandoFolhaCapa ? 'wait' : 'pointer', fontSize: 12, fontWeight: 600, opacity: gerandoFolhaCapa ? 0.7 : 1 }}
            >
              <span style={{ fontSize: 15 }}>🗂️</span>
              {gerandoFolhaCapa ? 'Gerando...' : modalIsPhone ? '' : 'Folha de Capa'}
            </button>
            <button
              type="button"
              onClick={handleGerarPdfVistoria}
              disabled={gerandoPdf || !moto?.id}
              title="Gerar PDF de vistoria"
              style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px', borderRadius: 8, border: '1px solid #bfdbfe', background: '#eff6ff', color: '#1d4ed8', cursor: gerandoPdf ? 'wait' : 'pointer', fontSize: 12, fontWeight: 600, opacity: gerandoPdf ? 0.7 : 1 }}
            >
              <span style={{ fontSize: 15 }}>📄</span>
              {gerandoPdf ? 'Gerando...' : modalIsPhone ? '' : 'PDF Vistoria'}
            </button>
            <button onClick={onClose} style={{ width: 30, height: 30, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', cursor: 'pointer' }}>X</button>
          </div>
        </div>
        <div style={{ padding: modalIsPhone ? 14 : 24, overflowY: 'auto', maxHeight: modalIsPhone ? 'calc(100dvh - 140px)' : 'calc(92vh - 140px)' }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
            <span style={{ background: 'var(--gray-50)', color: 'var(--ink-soft)', border: '1px solid var(--border)', padding: '5px 10px', borderRadius: 999, fontSize: 12, fontWeight: 700 }}>
              Arquivos anexados: {total}
            </span>
          </div>
          {loading ? (
            <div style={{ fontSize: 13, color: 'var(--ink-muted)' }}>Carregando anexos...</div>
          ) : useCardList ? (
            <div style={{ display: 'grid', gap: 12 }}>
              {MOTO_ANEXO_FIELDS.map((field) => {
                const attachment = form?.[field.key] || null;
                return (
                  <div key={field.key} style={{ border: '1px solid var(--border)', borderRadius: 14, padding: modalIsPhone ? 14 : 16, background: 'var(--white)' }}>
                    <div style={{ fontWeight: 600, color: 'var(--ink)', marginBottom: 10 }}>{field.label}</div>
                    <div style={{ fontSize: 12, color: attachment ? 'var(--ink)' : 'var(--ink-muted)', marginBottom: 10 }}>
                      {attachment ? attachment.name : 'Nenhum arquivo'}
                    </div>
                    <input type="file" accept=".pdf,application/pdf,image/*,.heic,.heif" onChange={(event) => handleFileChange(field.key, event)} style={{ width: '100%', marginBottom: 10 }} />
                    <div style={{ display: 'grid', gridTemplateColumns: modalIsPhone ? '1fr' : '1fr 1fr', gap: 8 }}>
                      <button
                        type="button"
                        onClick={() => downloadMotoAttachment(moto?.id, field.key, attachment, prefixo, field.label)}
                        disabled={!attachment}
                        style={{ ...cs.btn, width: '100%', justifyContent: 'center', padding: '8px 10px', fontSize: 12, border: '1px solid var(--border)', background: 'var(--white)', color: attachment ? 'var(--blue-500)' : 'var(--ink-muted)', cursor: attachment ? 'pointer' : 'not-allowed', opacity: attachment ? 1 : 0.7 }}
                      >
                        Download
                      </button>
                      <button
                        type="button"
                        onClick={() => clearFile(field.key)}
                        disabled={!attachment}
                        style={{ ...cs.btn, width: '100%', justifyContent: 'center', padding: '8px 10px', fontSize: 12, border: '1px solid #fecaca', background: '#fef2f2', color: attachment ? 'var(--red)' : 'var(--ink-muted)', cursor: attachment ? 'pointer' : 'not-allowed', opacity: attachment ? 1 : 0.7 }}
                      >
                        Remover
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div style={{ border: '1px solid var(--border)', borderRadius: 12, overflow: 'hidden' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead style={{ background: 'var(--gray-50)', borderBottom: '1px solid var(--border)' }}>
                  <tr>
                    {['Documento', 'Arquivo atual', 'Upload', 'Acoes'].map((head) => (
                      <th key={head} style={cs.th}>{head}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {MOTO_ANEXO_FIELDS.map((field) => {
                    const attachment = form?.[field.key] || null;
                    return (
                      <tr key={field.key}>
                        <td style={{ ...cs.td, fontWeight: 600 }}>{field.label}</td>
                        <td style={cs.td}>
                          {attachment ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                              <span style={{ fontSize: 12, color: 'var(--ink)' }}>{attachment.name}</span>
                            </div>
                          ) : (
                            <span style={{ color: 'var(--ink-muted)', fontSize: 12 }}>Nenhum arquivo</span>
                          )}
                        </td>
                        <td style={cs.td}>
                          <input type="file" accept=".pdf,application/pdf,image/*,.heic,.heif" onChange={(event) => handleFileChange(field.key, event)} />
                        </td>
                        <td style={cs.td}>
                          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              onClick={() => downloadMotoAttachment(moto?.id, field.key, attachment, prefixo, field.label)}
                              disabled={!attachment}
                              style={{ ...cs.btn, padding: '6px 10px', fontSize: 11, border: '1px solid var(--border)', background: 'var(--white)', color: attachment ? 'var(--blue-500)' : 'var(--ink-muted)', cursor: attachment ? 'pointer' : 'not-allowed', opacity: attachment ? 1 : 0.7 }}
                            >
                              Download
                            </button>
                            <button
                              type="button"
                              onClick={() => clearFile(field.key)}
                              disabled={!attachment}
                              style={{ ...cs.btn, padding: '6px 10px', fontSize: 11, border: '1px solid #fecaca', background: '#fef2f2', color: attachment ? 'var(--red)' : 'var(--ink-muted)', cursor: attachment ? 'pointer' : 'not-allowed', opacity: attachment ? 1 : 0.7 }}
                            >
                              Remover
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
        {localError ? (
          <div style={{ padding: modalIsPhone ? '0 14px 14px' : '0 24px 14px', fontSize: 12, color: 'var(--red)' }}>
            ! {localError}
          </div>
        ) : null}
        <div style={{ padding: modalIsPhone ? '14px' : '16px 24px 22px', display: 'flex', gap: 8, justifyContent: 'flex-end', borderTop: '1px solid var(--border)', flexDirection: modalIsPhone ? 'column-reverse' : 'row' }}>
          <button onClick={onClose} style={{ ...cs.btn, background: 'var(--white)', color: 'var(--ink-soft)', borderColor: 'var(--border-strong)', width: modalIsPhone ? '100%' : undefined, justifyContent: 'center' }}>Fechar</button>
          <button onClick={() => onSave(form, changedKeys, removedKeys)} disabled={saving || loading || Boolean(localError)} style={{ ...cs.btn, background: 'var(--ink)', color: 'var(--white)', opacity: saving ? 0.8 : 1, width: modalIsPhone ? '100%' : undefined, justifyContent: 'center' }}>
            {saving ? 'Salvando...' : 'Salvar anexos'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Aba Contratos ──────────────────────────────────────────────────────────────
const FORM_VAZIO = {
  nomeVendedor: '', cpfVendedor: '', rgVendedor: '', orgaoEmissor: '',
  nascimentoVendedor: '', estadoCivil: 'Solteiro(a)', profissao: '', telefone: '', email: '',
  enderecoVendedor: '', bairroVendedor: '', cepVendedor: '', cidadeUfVendedor: '',
  razaoSocialComprador: '', cnpjComprador: '', enderecoComprador: '', representanteComprador: '',
  marcaModelo: '', anoFabricacao: '', anoModelo: '', cor: '', categoria: '',
  placa: '', combustivel: '', chassi: '', motor: '', renavam: '', estadoGeral: 'Bom',
  descricaoVeiculo: '',
  valorReais: '', valorExtenso: '', formaPagamento: 'À vista, em dinheiro', dadosPagamento: '',
  debitosDeclaracao: 'sem_debitos',
  debitoIpvaValor: '', debitoIpvaResponsavel: 'vendedor',
  debitoLicenciamentoValor: '', debitoLicenciamentoResponsavel: 'vendedor',
  debitoMultasValor: '', debitoMultasResponsavel: 'vendedor',
  localData: '', nomeRepresentante: '', cpfRepresentante: '',
  detalhesMoto: {},
};

const DETALHES_MOTO_STATUS = ['Bom', 'Regular', 'Ruim', 'Inexistente'];
const DETALHES_MOTO_SIM_NAO = ['Sim', 'Não'];
const DETALHES_MOTO_CATEGORIAS = [
  { categoria: 'Roda', itens: [
    { key: 'rodaDianteira', label: 'Roda Dianteira' },
    { key: 'rodaTraseira', label: 'Roda Traseira' },
    { key: 'pneuDianteiro', label: 'Pneu Dianteiro' },
    { key: 'pneuTraseiro', label: 'Pneu Traseiro' },
    { key: 'discoFreioDianteiro', label: 'Disco de Freio Dianteiro' },
    { key: 'discoFreioTraseiro', label: 'Disco de Freio Traseiro' },
  ] },
  { categoria: 'Suspensão', itens: [
    { key: 'suspensaoDianteira', label: 'Suspensão Dianteira' },
    { key: 'amortecedorTraseiro', label: 'Amortecedor Traseiro' },
  ] },
  { categoria: 'Dianteira', itens: [
    { key: 'farolDianteiro', label: 'Farol Dianteiro' },
    { key: 'carenagensFrontal', label: 'Carenagens Frontal' },
    { key: 'bolhaDianteira', label: 'Bolha Dianteira' },
  ] },
  { categoria: 'Lado Direito', itens: [
    { key: 'manoplaDireita', label: 'Manopla Direita' },
    { key: 'maneteFreioDianteiro', label: 'Manete de Freio Dianteiro' },
    { key: 'carenagensLadoDireito', label: 'Carenagens Lado Direito' },
    { key: 'pedaleiraDianteiraDireita', label: 'Pedaleira Dianteira Lado Direito' },
    { key: 'pedaleiraTraseiraDireita', label: 'Pedaleira Traseira Lado Direito' },
    { key: 'setaDianteiraDireita', label: 'Seta Dianteira Lado Direito' },
    { key: 'setaTraseiraDireita', label: 'Seta Traseira Lado Direito' },
    { key: 'punhoIgnicao', label: 'Punho de Ignição' },
    { key: 'retrovisorDireito', label: 'Retrovisor Lado Direito' },
  ] },
  { categoria: 'Lado Esquerdo', itens: [
    { key: 'manoplaEsquerda', label: 'Manopla Esquerda' },
    { key: 'maneteEmbreagemFreioTraseiro', label: 'Manete de Embreagem (ou Freio traseiro)' },
    { key: 'carenagensLadoEsquerdo', label: 'Carenagens Lado Esquerdo' },
    { key: 'pedaleiraDianteiraEsquerda', label: 'Pedaleira Dianteira Lado Esquerdo' },
    { key: 'pedaleiraTraseiraEsquerda', label: 'Pedaleira Traseira Lado Esquerdo' },
    { key: 'setaDianteiraEsquerda', label: 'Seta Dianteira Esquerda' },
    { key: 'setaTraseiraEsquerda', label: 'Seta Traseira Esquerda' },
    { key: 'punhoLuz', label: 'Punho de Luz' },
    { key: 'retrovisorEsquerdo', label: 'Retrovisor Lado Esquerdo' },
  ] },
  { categoria: 'Traseira', itens: [
    { key: 'carenagensRabeta', label: 'Carenagens Rabeta' },
    { key: 'lanternaTraseira', label: 'Lanterna Traseira' },
    { key: 'eixoCarda', label: 'Eixo Carda' },
  ] },
  { categoria: 'Geral', itens: [
    { key: 'pintura', label: 'Pintura' },
    { key: 'bancoMotorista', label: 'Banco do Motorista' },
    { key: 'bancoPassageiro', label: 'Banco do Passageiro' },
    { key: 'painel', label: 'Painel' },
    { key: 'tanque', label: 'Tanque' },
    { key: 'escapamento', label: 'Escapamento' },
    { key: 'buzina', label: 'Buzina' },
    { key: 'chaveIgnicao', label: 'Chave (ignição)' },
    { key: 'chassis', label: 'Chassis' },
    { key: 'motorFuncionando', label: 'Motor Funcionando', tipo: 'simnao' },
    { key: 'avariasBarulhos', label: 'Observações', tipo: 'texto' },
    { key: 'chaveReserva', label: 'Moto Possui Chave Reserva', tipo: 'simnao' },
    { key: 'manual', label: 'Moto Possui Manual', tipo: 'simnao' },
    { key: 'numeroChassisVisivel', label: 'Número do chassis visível', tipo: 'simnao' },
    { key: 'numeroMotorVisivel', label: 'Número do motor visível', tipo: 'simnao' },
  ] },
];

function countDetalhesMoto(value: any) {
  if (!value || typeof value !== 'object') return 0;
  return Object.values(value).filter((item) => String(item ?? '').trim()).length;
}

const DETALHES_MOTO_STATUS_META: Record<string, { bg: string; border: string; text: string }> = {
  Bom: { bg: '#ecfdf5', border: '#86efac', text: '#047857' },
  Regular: { bg: '#fffbeb', border: '#fcd34d', text: '#92400e' },
  Ruim: { bg: '#fef2f2', border: '#fca5a5', text: '#b91c1c' },
  Inexistente: { bg: '#f8fafc', border: '#cbd5e1', text: '#475569' },
  Sim: { bg: '#ecfdf5', border: '#86efac', text: '#047857' },
  Não: { bg: '#fef2f2', border: '#fca5a5', text: '#b91c1c' },
};

const DETALHES_MOTO_PENDING_META = { bg: '#ffffff', border: '#dbe3ef', text: '#64748b' };

function detalheMotoMeta(value: string) {
  return DETALHES_MOTO_STATUS_META[value] || DETALHES_MOTO_PENDING_META;
}

function DetalhesMotoModal({ open, value, onClose, onSave, viewportMode, saving = false }: any) {
  const isPhone = viewportMode === 'phone';
  const [form, setForm] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!open) return;
    setForm(value && typeof value === 'object' ? { ...value } : {});
  }, [open, value]);

  if (!open) return null;

  const setField = (key: string, nextValue: string) => {
    setForm((prev) => ({ ...prev, [key]: nextValue }));
  };

  const selectableTotal = DETALHES_MOTO_CATEGORIAS.reduce((total, grupo) => (
    total + grupo.itens.filter((item) => item.tipo !== 'texto').length
  ), 0);
  const selectableFilled = DETALHES_MOTO_CATEGORIAS.reduce((total, grupo) => (
    total + grupo.itens.filter((item) => item.tipo !== 'texto' && String(form[item.key] ?? '').trim()).length
  ), 0);
  const selectablePending = Math.max(0, selectableTotal - selectableFilled);
  const progressPercent = selectableTotal ? Math.round((selectableFilled / selectableTotal) * 100) : 0;
  const statusCounts = [...DETALHES_MOTO_STATUS, ...DETALHES_MOTO_SIM_NAO].reduce<Record<string, number>>((acc, option) => {
    acc[option] = Object.values(form).filter((value) => value === option).length;
    return acc;
  }, {});

  const getGrupoStats = (grupo: any) => {
    const itens = grupo.itens.filter((item: any) => item.tipo !== 'texto');
    const preenchidos = itens.filter((item: any) => String(form[item.key] ?? '').trim()).length;
    return { total: itens.length, preenchidos, pendentes: Math.max(0, itens.length - preenchidos) };
  };

  const renderItem = (item: any) => {
    if (item.tipo === 'texto') {
      const filled = Boolean(String(form[item.key] ?? '').trim());
      return (
        <div key={item.key} style={{ gridColumn: '1 / -1', border: `1px solid ${filled ? '#93c5fd' : 'var(--border)'}`, borderRadius: 8, padding: 10, background: filled ? '#eff6ff' : 'var(--white)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', marginBottom: 7 }}>
            <label style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink)', display: 'block' }}>{item.label}</label>
            <span style={{ border: `1px solid ${filled ? '#93c5fd' : '#dbe3ef'}`, borderRadius: 999, padding: '3px 8px', fontSize: 11, fontWeight: 700, color: filled ? '#2563eb' : '#64748b', background: filled ? '#dbeafe' : '#f8fafc', whiteSpace: 'nowrap' }}>
              {filled ? 'Preenchido' : 'Opcional'}
            </span>
          </div>
          <textarea
            value={form[item.key] || ''}
            onChange={(event) => setField(item.key, event.target.value)}
            placeholder="Descreva observações, avarias ou barulhos relevantes"
            style={{ ...cs.fi, minHeight: 72, resize: 'vertical', fontSize: 13, background: 'var(--white)' }}
          />
        </div>
      );
    }

    const options = item.tipo === 'simnao' ? DETALHES_MOTO_SIM_NAO : DETALHES_MOTO_STATUS;
    const currentValue = form[item.key] || '';
    const currentMeta = detalheMotoMeta(currentValue);
    return (
      <div key={item.key} style={{ border: `1px solid ${currentValue ? currentMeta.border : '#dbe3ef'}`, borderRadius: 8, padding: 10, background: currentValue ? currentMeta.bg : 'var(--white)', minHeight: 104 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start', marginBottom: 8 }}>
          <label style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink)', lineHeight: 1.25 }}>{item.label}</label>
          <span style={{ border: `1px solid ${currentValue ? currentMeta.border : '#dbe3ef'}`, borderRadius: 999, padding: '3px 8px', fontSize: 10.5, fontWeight: 800, color: currentMeta.text, background: currentValue ? '#ffffff' : '#f8fafc', whiteSpace: 'nowrap' }}>
            {currentValue || 'Pendente'}
          </span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: item.tipo === 'simnao' ? 'repeat(2, minmax(0, 1fr))' : 'repeat(2, minmax(0, 1fr))', gap: 6 }}>
          {options.map((option) => {
            const active = currentValue === option;
            const meta = detalheMotoMeta(option);
            return (
              <button
                key={option}
                type="button"
                onClick={() => setField(item.key, active ? '' : option)}
                style={{
                  minHeight: 32,
                  borderRadius: 7,
                  border: `1px solid ${active ? meta.border : '#dbe3ef'}`,
                  background: active ? meta.bg : '#ffffff',
                  color: active ? meta.text : 'var(--ink-soft)',
                  fontSize: 12,
                  fontWeight: active ? 800 : 650,
                  cursor: 'pointer',
                  boxShadow: active ? `inset 0 0 0 1px ${meta.border}` : 'none',
                }}
              >
                {option}
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(10,10,10,.48)', zIndex: 460, display: 'flex', alignItems: isPhone ? 'stretch' : 'center', justifyContent: 'center', padding: isPhone ? 0 : 24, backdropFilter: 'blur(2px)' }}>
      <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: isPhone ? 0 : 16, width: '100%', maxWidth: 980, maxHeight: isPhone ? '100dvh' : '94vh', minHeight: isPhone ? '100dvh' : undefined, overflow: 'hidden', boxShadow: '0 16px 40px rgba(0,0,0,.16)', display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: isPhone ? '16px 14px 14px' : '18px 24px 14px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <div>
            <div style={{ fontFamily: 'Fraunces, serif', fontSize: 18, fontWeight: 600 }}>Detalhes Moto</div>
            <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 3 }}>Anexo de vistoria para o contrato</div>
          </div>
          <button onClick={onClose} style={{ width: 30, height: 30, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', cursor: 'pointer', flexShrink: 0 }}>X</button>
        </div>

        <div style={{ overflowY: 'auto', flex: 1, padding: isPhone ? 14 : 22 }}>
          <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 12, marginBottom: 14, background: 'var(--gray-50)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: isPhone ? 'stretch' : 'center', flexDirection: isPhone ? 'column' : 'row', marginBottom: 10 }}>
              <div>
                <div style={{ fontSize: 12, fontWeight: 800, color: 'var(--ink)' }}>{selectableFilled} de {selectableTotal} itens marcados</div>
                <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', marginTop: 2 }}>{selectablePending} pendente(s)</div>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {DETALHES_MOTO_STATUS.map((status) => {
                  const meta = detalheMotoMeta(status);
                  return (
                    <span key={status} style={{ border: `1px solid ${meta.border}`, background: meta.bg, color: meta.text, borderRadius: 999, padding: '4px 8px', fontSize: 11, fontWeight: 800 }}>
                      {status}: {statusCounts[status] || 0}
                    </span>
                  );
                })}
              </div>
            </div>
            <div style={{ height: 8, borderRadius: 999, background: '#e2e8f0', overflow: 'hidden' }}>
              <div style={{ height: '100%', width: `${progressPercent}%`, borderRadius: 999, background: progressPercent === 100 ? '#16a34a' : '#2563eb', transition: 'width .2s ease' }} />
            </div>
          </div>

          {DETALHES_MOTO_CATEGORIAS.map((grupo) => {
            const stats = getGrupoStats(grupo);
            const complete = stats.total > 0 && stats.preenchidos === stats.total;
            return (
            <div key={grupo.categoria} style={{ border: `1px solid ${complete ? '#86efac' : 'var(--border)'}`, borderRadius: 10, marginBottom: 14, overflow: 'hidden', background: 'var(--white)' }}>
              <div style={{ padding: '10px 12px', background: complete ? '#ecfdf5' : 'var(--gray-50)', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center' }}>
                <div style={{ fontSize: 12, fontFamily: 'Geist Mono, monospace', textTransform: 'uppercase', letterSpacing: 0, color: complete ? '#047857' : 'var(--ink-muted)', fontWeight: 800 }}>
                  {grupo.categoria}
                </div>
                <span style={{ border: `1px solid ${complete ? '#86efac' : '#dbe3ef'}`, borderRadius: 999, padding: '4px 9px', fontSize: 11, fontWeight: 800, color: complete ? '#047857' : '#64748b', background: complete ? '#dcfce7' : '#ffffff', whiteSpace: 'nowrap' }}>
                  {stats.preenchidos}/{stats.total || grupo.itens.length}
                </span>
              </div>
              <div style={{ padding: 12, display: 'grid', gridTemplateColumns: isPhone ? '1fr' : 'repeat(3, minmax(0, 1fr))', gap: 12 }}>
                {grupo.itens.map(renderItem)}
              </div>
            </div>
            );
          })}
        </div>

        <div style={{ padding: isPhone ? 14 : '14px 24px 18px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: isPhone ? 'stretch' : 'center', gap: 10, flexWrap: 'wrap', flexDirection: isPhone ? 'column' : 'row' }}>
          <div style={{ fontSize: 12, color: selectablePending ? '#92400e' : '#047857', fontWeight: 800 }}>
            {selectablePending ? `${selectablePending} item(ns) pendente(s)` : 'Vistoria completa'}
          </div>
          <div style={{ display: 'flex', gap: 10, flexDirection: isPhone ? 'column-reverse' : 'row', width: isPhone ? '100%' : undefined }}>
            <button onClick={onClose} style={{ ...cs.btn, background: 'var(--white)', color: 'var(--ink-soft)', borderColor: 'var(--border-strong)', justifyContent: 'center', width: isPhone ? '100%' : undefined }}>Cancelar</button>
            <button onClick={() => onSave(form)} disabled={saving} style={{ ...cs.btn, background: 'var(--ink)', color: 'var(--white)', justifyContent: 'center', opacity: saving ? 0.7 : 1, width: isPhone ? '100%' : undefined }}>
              {saving ? 'Salvando...' : 'Salvar detalhes'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function ContratoFormModal({ open, contrato, onClose, onSaved, viewportMode }: any) {
  const isPhone = viewportMode === 'phone';
  const isTabletLandscape = viewportMode === 'tablet-landscape';
  const [form, setForm] = useState({ ...FORM_VAZIO });
  const [docsEntregues, setDocsEntregues] = useState<string[]>([]);
  const [salvando, setSalvando] = useState(false);
  const [gerando, setGerando] = useState(false);
  const [empresaCarregada, setEmpresaCarregada] = useState(false);
  const [detalhesOpen, setDetalhesOpen] = useState(false);

  // Carregar dados da empresa e preencher comprador automaticamente
  useEffect(() => {
    if (!open) return;
    if (contrato) {
      const d = contrato.dados || {};
      setForm(normalizarContratoForm(d));
      setDocsEntregues(Array.isArray(d.docsEntregues) ? d.docsEntregues : []);
      setEmpresaCarregada(true);
    } else {
      setForm(normalizarContratoForm({}));
      setDocsEntregues([]);
      setEmpresaCarregada(false);
      // Auto-preencher dados da empresa
      fetch(`${API}/empresa`, { credentials: 'include' })
        .then((r) => r.json())
        .then((empresa) => {
          setForm((prev) => ({
            ...prev,
            razaoSocialComprador: empresa.razaoSocial || '',
            cnpjComprador: empresa.cnpj || '',
            enderecoComprador: empresa.enderecoCompleto || '',
          }));
          setEmpresaCarregada(true);
        })
        .catch(() => setEmpresaCarregada(true));
    }
  }, [open, contrato]);

  if (!open) return null;

  const cols2 = isPhone ? '1fr' : '1fr 1fr';
  const cols3 = isPhone ? '1fr' : isTabletLandscape ? '1fr 1fr 1fr' : '1fr 1fr';

  const sectionStyle: React.CSSProperties = {
    fontSize: 10, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)',
    letterSpacing: '0.8px', textTransform: 'uppercase', margin: '16px 0 10px',
    paddingBottom: 6, borderBottom: '1px solid var(--border)',
  };

  const f = (field: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    const value = contratoMaskValue(field, e.target.value);
    setForm((prev) => ({
      ...prev,
      [field]: value,
      ...(field === 'valorReais' ? { valorExtenso: valorReaisPorExtenso(value) } : {}),
    }));
  };

  function inp(label: string, field: string, type = 'text', placeholder = '', required = false) {
    return (
      <div style={{ marginBottom: 12 }}>
        <label style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--ink-soft)', display: 'block', marginBottom: 4 }}>
          {label}{required && <span style={{ color: 'var(--red)', marginLeft: 2 }}>*</span>}
        </label>
        <input type={type} placeholder={placeholder} value={(form as any)[field]} onChange={f(field)} style={{ ...cs.fi, fontSize: 13 }} />
      </div>
    );
  }

  function sel(label: string, field: string, options: string[]) {
    return (
      <div style={{ marginBottom: 12 }}>
        <label style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--ink-soft)', display: 'block', marginBottom: 4 }}>{label}</label>
        <select value={(form as any)[field]} onChange={f(field)} style={{ ...cs.fi, fontSize: 13 }}>
          {options.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
      </div>
    );
  }

  function debitoRow(label: string, valorField: string, responsavelField: string) {
    return (
      <div style={{ display: 'grid', gridTemplateColumns: isPhone ? '1fr' : '1.2fr 1fr 1fr', gap: 12, alignItems: 'end' }}>
        <div style={{ marginBottom: 12, fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>{label}</div>
        {inp('Valor em aberto (R$)', valorField, 'text', '0,00')}
        <div style={{ marginBottom: 12 }}>
          <label style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--ink-soft)', display: 'block', marginBottom: 4 }}>Responsável</label>
          <select value={(form as any)[responsavelField]} onChange={f(responsavelField)} style={{ ...cs.fi, fontSize: 13 }}>
            <option value="vendedor">Vendedor</option>
            <option value="comprador">Comprador</option>
          </select>
        </div>
      </div>
    );
  }

  function toggleDoc(key: string) {
    setDocsEntregues((prev) => prev.includes(key) ? prev.filter((d) => d !== key) : [...prev, key]);
  }

  const dadosCompletos = { ...form, localData: form.localData || localDataContratoAtual(), docsEntregues };
  const mostrarDebitos = form.debitosDeclaracao === 'com_debitos';
  const detalhesPreenchidos = countDetalhesMoto((form as any).detalhesMoto);

  async function salvar() {
    if (!form.nomeVendedor) { alert('Informe o nome do vendedor.'); return; }
    setSalvando(true);
    try {
      const url = contrato ? `${API}/motos/contratos/${contrato.id}` : `${API}/motos/contratos`;
      const method = contrato ? 'PUT' : 'POST';
      const resp = await fetch(url, {
        method, credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dados: dadosCompletos }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || data?.ok === false) throw new Error(data?.error || 'Erro ao salvar contrato');
      if (!data?.contrato?.id) throw new Error('Contrato salvo sem retorno de ID');
      onSaved(data.contrato);
    } catch (err: any) {
      alert(err.message || 'Erro ao salvar');
    } finally {
      setSalvando(false);
    }
  }

  async function gerarPdf() {
    setGerando(true);
    try {
      const resp = await fetch(`${API}/motos/contrato/gerar`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(dadosCompletos),
      });
      if (!resp.ok) throw new Error('Erro ao gerar PDF');
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = nomeArquivoContratoPdf(dadosCompletos, contrato?.id || 'novo');
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err: any) {
      alert(err.message || 'Erro ao gerar PDF');
    } finally {
      setGerando(false);
    }
  }

  return (
    <>
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(10,10,10,.45)', zIndex: 300, display: 'flex', alignItems: isPhone ? 'stretch' : 'center', justifyContent: 'center', padding: isPhone ? 0 : 24, backdropFilter: 'blur(2px)' }}>
      <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: isPhone ? 0 : 16, width: '100%', maxWidth: 860, maxHeight: isPhone ? '100dvh' : '95vh', minHeight: isPhone ? '100dvh' : undefined, overflow: 'hidden', boxShadow: '0 16px 40px rgba(0,0,0,.15)', display: 'flex', flexDirection: 'column' }}>
        {/* Header */}
        <div style={{ padding: isPhone ? '16px 14px 14px' : '20px 28px 16px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexShrink: 0 }}>
          <div>
            <div style={{ fontFamily: 'Fraunces, serif', fontSize: isPhone ? 17 : 19, fontWeight: 600 }}>
              {contrato ? 'Editar Contrato' : 'Novo Contrato'}
            </div>
            <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 3 }}>
              Contrato particular de compra e venda de motocicleta
            </div>
          </div>
          <button onClick={onClose} style={{ width: 30, height: 30, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', cursor: 'pointer', flexShrink: 0 }}>✕</button>
        </div>

        {/* Body */}
        <div style={{ overflowY: 'auto', flex: 1, padding: isPhone ? '14px 14px 0' : '20px 28px 0' }}>

          {/* VENDEDOR */}
          <div style={sectionStyle}>PARTE I — Identificação do Vendedor</div>
          <div style={{ display: 'grid', gridTemplateColumns: cols3, gap: 12 }}>
            {inp('Nome completo', 'nomeVendedor', 'text', 'Nome completo do vendedor', true)}
            {inp('CPF', 'cpfVendedor', 'text', '000.000.000-00', true)}
            {inp('RG', 'rgVendedor', 'text', '00.000.000-0')}
            {inp('Órgão emissor', 'orgaoEmissor', 'text', 'SSP/SP')}
            {inp('Data de nascimento', 'nascimentoVendedor', 'date')}
            {sel('Estado civil', 'estadoCivil', ['Solteiro(a)', 'Casado(a)', 'Divorciado(a)', 'Viúvo(a)', 'União estável'])}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: isPhone ? '1fr' : '2fr 1fr', gap: 12 }}>
            {inp('Endereço completo', 'enderecoVendedor', 'text', 'Rua, número, complemento')}
            {inp('Bairro', 'bairroVendedor')}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: cols2, gap: 12 }}>
            {inp('CEP', 'cepVendedor', 'text', '00000-000')}
            {inp('Cidade / UF', 'cidadeUfVendedor', 'text', 'Ex: Jundiaí / SP')}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: cols3, gap: 12 }}>
            {inp('Profissão', 'profissao', 'text')}
            {inp('Telefone', 'telefone', 'tel', '(00) 00000-0000')}
            {inp('E-mail', 'email', 'email')}
          </div>

          {/* COMPRADOR */}
          <div style={sectionStyle}>
            PARTE II — Comprador
            {!empresaCarregada && <span style={{ fontSize: 10, color: 'var(--ink-muted)', marginLeft: 8 }}>carregando dados da empresa...</span>}
            {empresaCarregada && <span style={{ fontSize: 10, color: 'var(--green)', marginLeft: 8 }}>✓ dados da empresa carregados automaticamente</span>}
          </div>
          <div style={{ background: 'var(--gray-50)', border: '1px solid var(--border)', borderRadius: 8, padding: '10px 14px', marginBottom: 12 }}>
            <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 6 }}>Os dados abaixo são preenchidos automaticamente a partir da página Empresa. Edite se necessário.</div>
            <div style={{ display: 'grid', gridTemplateColumns: cols2, gap: 12 }}>
              {inp('Razão Social', 'razaoSocialComprador')}
              {inp('CNPJ', 'cnpjComprador')}
            </div>
            {inp('Endereço', 'enderecoComprador')}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: cols2, gap: 12 }}>
            {inp('Nome do representante', 'nomeRepresentante')}
            {inp('CPF do representante', 'cpfRepresentante', 'text', '000.000.000-00')}
          </div>

          {/* VEÍCULO */}
          <div style={sectionStyle}>PARTE III — Identificação do Veículo</div>
          <div style={{ display: 'grid', gridTemplateColumns: cols3, gap: 12 }}>
            {inp('Marca / Modelo', 'marcaModelo', 'text', 'Ex: HARLEY-DAVIDSON TOURING ULTRA', true)}
            {inp('Ano de fabricação', 'anoFabricacao', 'text', 'Ex: 2017')}
            {inp('Ano do modelo', 'anoModelo', 'text', 'Ex: 2017')}
            {inp('Cor', 'cor', 'text', 'Ex: Preto')}
            {inp('Categoria', 'categoria', 'text', 'Ex: Automático')}
            {inp('Combustível', 'combustivel', 'text', 'Ex: Gasolina')}
            {inp('Placa', 'placa', 'text', 'ABC-1234')}
            {inp('Chassi (VIN)', 'chassi')}
            {inp('Número do Motor', 'motor')}
            {inp('RENAVAM', 'renavam')}
            {sel('Estado geral', 'estadoGeral', ['Bom', 'Regular', 'Sucata'])}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', border: '1px solid var(--border)', borderRadius: 8, padding: '10px 12px', background: 'var(--gray-50)', marginBottom: 12 }}>
            <div>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>Anexo de detalhes da moto</div>
              <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 2 }}>
                {detalhesPreenchidos ? `${detalhesPreenchidos} item(ns) preenchido(s)` : 'Nenhum detalhe preenchido'}
              </div>
            </div>
            <button type="button" onClick={() => setDetalhesOpen(true)} style={{ ...cs.btn, background: '#eff6ff', color: '#2563eb', borderColor: '#93c5fd' }}>
              Detalhes Moto
            </button>
          </div>

          {/* NEGOCIAÇÃO */}
          <div style={sectionStyle}>Cláusula 2 — Preço e Pagamento</div>
          <div style={{ display: 'grid', gridTemplateColumns: cols2, gap: 12 }}>
            {inp('Valor (R$)', 'valorReais', 'text', 'Ex: 12.500,00', true)}
            {inp('Valor por extenso', 'valorExtenso', 'text', 'Ex: doze mil e quinhentos')}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: cols2, gap: 12 }}>
            {sel('Forma de pagamento', 'formaPagamento', ['À vista, em dinheiro', 'PIX', 'TED / Transferência bancária', 'Outro'])}
            {inp('Dados do pagamento', 'dadosPagamento', 'text', 'Chave PIX ou dados bancários')}
          </div>

          {/* DEBITOS */}
          <div style={sectionStyle}>Cláusula 5 — Débitos e Encargos</div>
          <div style={{ marginBottom: 12 }}>
            <label style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--ink-soft)', display: 'block', marginBottom: 4 }}>Declaração sobre débitos</label>
            <select value={form.debitosDeclaracao} onChange={f('debitosDeclaracao')} style={{ ...cs.fi, fontSize: 13 }}>
              <option value="sem_debitos">Vendedor declara que não existem débitos em aberto</option>
              <option value="com_debitos">Existem débitos em aberto para informar</option>
            </select>
          </div>
          {mostrarDebitos && (
            <div style={{ border: '1px solid var(--border)', borderRadius: 8, padding: isPhone ? 12 : '12px 14px', background: 'var(--gray-50)', marginBottom: 12 }}>
              <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 10 }}>
                Informe o valor em aberto e quem ficará responsável pelo pagamento de cada item.
              </div>
              {debitoRow('IPVA', 'debitoIpvaValor', 'debitoIpvaResponsavel')}
              {debitoRow('Licenciamento', 'debitoLicenciamentoValor', 'debitoLicenciamentoResponsavel')}
              {debitoRow('Multas', 'debitoMultasValor', 'debitoMultasResponsavel')}
            </div>
          )}

          {/* DOCUMENTOS */}
          <div style={sectionStyle}>Cláusula 9 — Documentação Entregue</div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 16 }}>
            {[
              { key: 'crlv', label: 'CRLV' }, { key: 'dut', label: 'CRV / DUT assinado' },
              { key: 'chave', label: 'Chave(s)' }, { key: 'nf', label: 'NF de aquisição anterior' },
              { key: 'manual', label: 'Manual do proprietário' },
            ].map(({ key, label }) => (
              <label key={key} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer', padding: '6px 12px', borderRadius: 8, border: `1px solid ${docsEntregues.includes(key) ? '#93c5fd' : 'var(--border)'}`, background: docsEntregues.includes(key) ? '#eff6ff' : 'var(--white)', color: docsEntregues.includes(key) ? '#2563eb' : 'var(--ink-soft)' }}>
                <input type="checkbox" checked={docsEntregues.includes(key)} onChange={() => toggleDoc(key)} style={{ accentColor: '#2563eb' }} />
                {label}
              </label>
            ))}
          </div>

          {/* ASSINATURAS */}
          <div style={sectionStyle}>Parte V — Local e Data</div>
          {inp('Local e data', 'localData', 'text', 'Ex: Jundiaí, 01 de maio de 2026')}
          <div style={{ height: 20 }} />
        </div>

        {/* Footer */}
        <div style={{ padding: isPhone ? 14 : '16px 28px 20px', borderTop: '1px solid var(--border)', display: 'flex', gap: 10, justifyContent: 'flex-end', flexWrap: 'wrap', flexDirection: isPhone ? 'column-reverse' : 'row', flexShrink: 0 }}>
          <button onClick={onClose} style={{ ...cs.btn, background: 'var(--white)', color: 'var(--ink-soft)', borderColor: 'var(--border-strong)', width: isPhone ? '100%' : undefined, justifyContent: 'center' }}>Cancelar</button>
          <button onClick={gerarPdf} disabled={gerando} style={{ ...cs.btn, background: '#1d4ed8', color: '#fff', borderColor: '#1d4ed8', width: isPhone ? '100%' : undefined, justifyContent: 'center', opacity: gerando ? 0.7 : 1 }}>
            {gerando ? '⏳ Gerando...' : '📄 Gerar PDF'}
          </button>
          <button onClick={salvar} disabled={salvando} style={{ ...cs.btn, background: 'var(--ink)', color: 'var(--white)', width: isPhone ? '100%' : undefined, justifyContent: 'center', opacity: salvando ? 0.7 : 1 }}>
            {salvando ? 'Salvando...' : contrato ? 'Salvar alterações' : 'Salvar contrato'}
          </button>
        </div>
      </div>
    </div>
    <DetalhesMotoModal
      open={detalhesOpen}
      value={(form as any).detalhesMoto || {}}
      onClose={() => setDetalhesOpen(false)}
      onSave={(detalhes: any) => {
        setForm((prev) => ({ ...prev, detalhesMoto: detalhes }));
        setDetalhesOpen(false);
      }}
      viewportMode={viewportMode}
    />
    </>
  );
}

function ContratosTab({ viewportMode }: { viewportMode: MotosViewportMode }) {
  const { user } = useAuth();
  const canContratosMoto = canProcessAction(user, 'motos', 'contratos');
  const isPhone = viewportMode === 'phone';
  const [contratos, setContratos] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editando, setEditando] = useState<any>(null);
  const [deletando, setDeletando] = useState<number | null>(null);
  const [gerandoId, setGerandoId] = useState<number | null>(null);
  const [detalhesContrato, setDetalhesContrato] = useState<any>(null);
  const [salvandoDetalhesId, setSalvandoDetalhesId] = useState<number | null>(null);

  async function loadContratos() {
    if (!canContratosMoto) {
      setContratos([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const resp = await fetch(`${API}/motos/contratos`, { credentials: 'include' });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || data?.ok === false) throw new Error(data?.error || 'Erro ao carregar contratos');
      setContratos(data.contratos || []);
    } catch (err) {
      console.error('[contratos] falha ao carregar', err);
      setContratos([]);
    }
    setLoading(false);
  }

  useEffect(() => { loadContratos(); }, [canContratosMoto]);

  async function handleDelete(id: number, titulo: string) {
    if (!canContratosMoto) return alert('Seu usuario nao tem permissao para contratos.');
    if (!confirm(`Excluir contrato "${titulo}"?`)) return;
    setDeletando(id);
    try {
      await fetch(`${API}/motos/contratos/${id}`, { method: 'DELETE', credentials: 'include' });
      loadContratos();
    } catch { alert('Erro ao excluir'); }
    setDeletando(null);
  }

  // PDF assinado: importar/trocar, abrir e remover
  const inputAssinadoRef = useRef<HTMLInputElement | null>(null);
  const alvoAssinadoRef = useRef<number | null>(null);
  const [assinadoBusyId, setAssinadoBusyId] = useState<number | null>(null);

  function escolherAssinado(id: number) {
    if (!canContratosMoto) return alert('Seu usuario nao tem permissao para contratos.');
    alvoAssinadoRef.current = id;
    inputAssinadoRef.current?.click();
  }

  async function handleArquivoAssinado(event: any) {
    const arquivo: File | undefined = event.target.files?.[0];
    event.target.value = '';
    const id = alvoAssinadoRef.current;
    if (!arquivo || !id) return;
    if (!/\.pdf$/i.test(arquivo.name) && arquivo.type !== 'application/pdf') return alert('Selecione um arquivo PDF.');
    if (arquivo.size > 20 * 1024 * 1024) return alert('O PDF passa de 20 MB. Reduza o arquivo e tente de novo.');
    setAssinadoBusyId(id);
    try {
      const dataUrl: string = await new Promise((resolve, reject) => {
        const leitor = new FileReader();
        leitor.onload = () => resolve(String(leitor.result || ''));
        leitor.onerror = () => reject(new Error('Não foi possível ler o arquivo.'));
        leitor.readAsDataURL(arquivo);
      });
      const resp = await fetch(`${API}/motos/contratos/${id}/assinado`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nome: arquivo.name, arquivo: dataUrl }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data?.ok === false) throw new Error(data?.error || 'Erro ao importar o PDF assinado');
      await loadContratos();
    } catch (err: any) { alert(err.message || 'Erro ao importar o PDF assinado'); }
    setAssinadoBusyId(null);
  }

  async function abrirAssinado(id: number) {
    setAssinadoBusyId(id);
    try {
      const resp = await fetch(`${API}/motos/contratos/${id}/assinado`, { credentials: 'include' });
      if (!resp.ok) throw new Error('Não foi possível abrir o PDF assinado');
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      window.open(url, '_blank');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err: any) { alert(err.message || 'Erro ao abrir o PDF assinado'); }
    setAssinadoBusyId(null);
  }

  async function removerAssinado(id: number) {
    if (!canContratosMoto) return alert('Seu usuario nao tem permissao para contratos.');
    if (!confirm('Remover o PDF assinado deste contrato?')) return;
    setAssinadoBusyId(id);
    try {
      const resp = await fetch(`${API}/motos/contratos/${id}/assinado`, { method: 'DELETE', credentials: 'include' });
      if (!resp.ok) throw new Error('Erro ao remover o PDF assinado');
      await loadContratos();
    } catch (err: any) { alert(err.message || 'Erro ao remover o PDF assinado'); }
    setAssinadoBusyId(null);
  }

  function botoesAssinado(c: any, compacto: boolean) {
    const ocupado = assinadoBusyId === c.id;
    const estilo = { ...cs.btn, padding: compacto ? '7px 8px' : '5px 10px', fontSize: 11, justifyContent: 'center', opacity: ocupado ? 0.7 : 1 };
    if (!c.assinadoEm) {
      return (
        <button onClick={() => escolherAssinado(c.id)} disabled={ocupado} title="Importar o contrato assinado (PDF)" style={{ ...estilo, background: '#fffbeb', color: '#b45309', borderColor: '#fcd34d' }}>
          {ocupado ? '...' : '⬆ Importar assinado'}
        </button>
      );
    }
    return (
      <>
        <button onClick={() => abrirAssinado(c.id)} disabled={ocupado} title={`Assinado em ${new Date(c.assinadoEm).toLocaleDateString('pt-BR')}${c.assinadoNome ? ` — ${c.assinadoNome}` : ''}`} style={{ ...estilo, background: '#ecfdf5', color: '#047857', borderColor: '#6ee7b7' }}>
          {ocupado ? '...' : '✓ Assinado'}
        </button>
        <button onClick={() => escolherAssinado(c.id)} disabled={ocupado} title="Trocar o PDF assinado" style={{ ...estilo, background: 'var(--white)', color: 'var(--ink-soft)', borderColor: 'var(--border)' }}>
          Trocar
        </button>
        <button onClick={() => removerAssinado(c.id)} disabled={ocupado} title="Remover o PDF assinado" style={{ ...estilo, background: 'var(--white)', color: 'var(--red-light)', borderColor: '#fecdd3' }}>
          ✕
        </button>
      </>
    );
  }

  async function handleGerarPdf(contrato: any) {
    if (!canContratosMoto) return alert('Seu usuario nao tem permissao para contratos.');
    setGerandoId(contrato.id);
    try {
      const resp = await fetch(`${API}/motos/contratos/${contrato.id}/pdf`, { credentials: 'include' });
      if (!resp.ok) throw new Error('Erro ao gerar PDF');
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = nomeArquivoContratoPdf(contrato, contrato.id);
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err: any) { alert(err.message || 'Erro ao gerar PDF'); }
    setGerandoId(null);
  }

  async function handleSalvarDetalhesContrato(detalhes: any) {
    if (!detalhesContrato?.id) return;
    if (!canContratosMoto) return alert('Seu usuario nao tem permissao para contratos.');
    setSalvandoDetalhesId(detalhesContrato.id);
    try {
      const dados = { ...(detalhesContrato.dados || {}), detalhesMoto: detalhes };
      const resp = await fetch(`${API}/motos/contratos/${detalhesContrato.id}`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dados }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || data?.ok === false) throw new Error(data?.error || 'Erro ao salvar detalhes');
      setDetalhesContrato(null);
      await loadContratos();
    } catch (err: any) {
      alert(err.message || 'Erro ao salvar detalhes da moto');
    } finally {
      setSalvandoDetalhesId(null);
    }
  }

  const pagePadding = isPhone ? 14 : 28;

  // Copia (memoria/area de transferencia) o texto pronto p/ mandar ao vendedor: dados que o contrato precisa + documentos a enviar.
  const [infoCopiada, setInfoCopiada] = useState(false);
  async function copiarInformacoesContrato() {
    const texto = [
      'Para redigirmos o contrato de compra e venda, precisamos das informações abaixo:',
      '',
      'DADOS DO VENDEDOR',
      '- Nome completo:',
      '- CPF:',
      '- RG:',
      '- Órgão emissor:',
      '- Data de nascimento:',
      '- Estado civil:',
      '- Profissão:',
      '- Telefone:',
      '- E-mail:',
      '- Endereço completo (rua, número, complemento):',
      '- Bairro:',
      '- CEP:',
      '- Cidade / UF:',
      '',
      'DOCUMENTOS (enviar foto legível ou PDF)',
      '- Documento do Veículo (CRLV / CRV)',
      '- CNH',
    ].join('\n');
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(texto);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = texto;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        textarea.remove();
      }
      setInfoCopiada(true);
      setTimeout(() => setInfoCopiada(false), 2000);
    } catch {
      alert('Nao foi possivel copiar as informacoes.');
    }
  }

  if (!canContratosMoto) {
    return (
      <div style={{ padding: pagePadding }}>
        <div style={cs.card}>
          <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-muted)' }}>Seu usuario nao tem permissao para acessar contratos.</div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ padding: pagePadding }}>
      <input ref={inputAssinadoRef} type="file" accept=".pdf,application/pdf" onChange={handleArquivoAssinado} style={{ display: 'none' }} />
      <div style={cs.card}>
        {/* Cabeçalho da listagem */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: isPhone ? '14px' : '14px 18px', borderBottom: '1px solid var(--border)', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ fontFamily: 'Fraunces, serif', fontSize: 15, fontWeight: 600 }}>
            Contratos{' '}
            <span style={{ fontSize: 12, color: 'var(--ink-muted)', fontFamily: 'Geist, sans-serif', fontWeight: 400 }}>
              — {contratos.length} registro{contratos.length !== 1 ? 's' : ''}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              onClick={copiarInformacoesContrato}
              title="Copia para a area de transferencia o texto com os dados necessarios para redigir o contrato e a solicitacao de documentos"
              style={{ ...cs.btn, background: 'var(--white)', color: 'var(--ink)', border: '1px solid var(--border)', justifyContent: 'center' }}
            >
              {infoCopiada ? '✓ Copiado!' : 'Informações'}
            </button>
            <button
              onClick={() => { setEditando(null); setModalOpen(true); }}
              style={{ ...cs.btn, background: 'var(--ink)', color: 'var(--white)', justifyContent: 'center' }}
            >
              + Novo Contrato
            </button>
          </div>
        </div>

        {/* Listagem */}
        {loading ? (
          <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-muted)' }}>Carregando contratos...</div>
        ) : contratos.length === 0 ? (
          <div style={{ padding: 48, textAlign: 'center', color: 'var(--ink-muted)' }}>
            <div style={{ fontSize: 32, marginBottom: 12 }}>📄</div>
            <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 6 }}>Nenhum contrato cadastrado</div>
            <div style={{ fontSize: 12 }}>Clique em "Novo Contrato" para começar</div>
          </div>
        ) : isPhone ? (
          <div style={{ padding: 12, display: 'grid', gap: 10 }}>
            {contratos.map((c) => (
              <div key={c.id} style={{ border: '1px solid var(--border)', borderRadius: 12, padding: 14, background: 'var(--white)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, marginBottom: 8 }}>
                  <div>
                    <div style={{ fontFamily: 'Geist Mono, monospace', fontSize: 11, color: 'var(--ink-muted)' }}>#{c.id}</div>
                    <div style={{ fontWeight: 600, fontSize: 14, marginTop: 2 }}>{c.titulo || '—'}</div>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--ink-muted)', whiteSpace: 'nowrap' }}>
                    {new Date(c.criadoEm).toLocaleDateString('pt-BR')}
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginTop: 8 }}>
                  <button onClick={() => handleGerarPdf(c)} disabled={gerandoId === c.id} style={{ ...cs.btn, fontSize: 11, padding: '7px 8px', justifyContent: 'center', background: '#eff6ff', color: '#2563eb', borderColor: '#93c5fd', opacity: gerandoId === c.id ? 0.7 : 1 }}>
                    {gerandoId === c.id ? '...' : '📄 PDF'}
                  </button>
                  <button onClick={() => setDetalhesContrato(c)} style={{ ...cs.btn, fontSize: 11, padding: '7px 8px', justifyContent: 'center', background: '#f0fdf4', color: '#16a34a', borderColor: '#86efac' }}>
                    Detalhes Moto
                  </button>
                  <button onClick={() => { setEditando(c); setModalOpen(true); }} style={{ ...cs.btn, fontSize: 11, padding: '7px 8px', justifyContent: 'center', background: 'var(--white)', color: 'var(--ink-soft)', borderColor: 'var(--border)' }}>
                    ✏️ Editar
                  </button>
                  <button onClick={() => handleDelete(c.id, c.titulo || String(c.id))} disabled={deletando === c.id} style={{ ...cs.btn, fontSize: 11, padding: '7px 8px', justifyContent: 'center', background: '#fff1f2', color: 'var(--red-light)', borderColor: '#fecdd3', opacity: deletando === c.id ? 0.7 : 1 }}>
                    Excluir
                  </button>
                  <div style={{ gridColumn: '1 / -1', display: 'flex', gap: 6, flexWrap: 'wrap' }}>{botoesAssinado(c, true)}</div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead style={{ background: 'var(--gray-50)', borderBottom: '1px solid var(--border)' }}>
                <tr>
                  {['#', 'Título', 'Vendedor', 'Veículo', 'Valor', 'Criado em', 'Ações'].map((h) => (
                    <th key={h} style={{ ...cs.th, cursor: 'default' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {contratos.map((c) => {
                  const d = c.dados || {};
                  return (
                    <tr key={c.id} style={{ borderBottom: '1px solid var(--border)' }}>
                      <td style={{ ...cs.td, fontFamily: 'Geist Mono, monospace', fontSize: 12, color: 'var(--ink-muted)' }}>#{c.id}</td>
                      <td style={{ ...cs.td, maxWidth: 200 }}>
                        <div style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.titulo || '—'}</div>
                      </td>
                      <td style={{ ...cs.td, fontSize: 12 }}>
                        <div>{d.nomeVendedor || '—'}</div>
                        {d.cpfVendedor && <div style={{ fontSize: 11, color: 'var(--ink-muted)', fontFamily: 'Geist Mono, monospace' }}>{d.cpfVendedor}</div>}
                      </td>
                      <td style={{ ...cs.td, fontSize: 12 }}>
                        <div>{d.marcaModelo || '—'}</div>
                        {d.placa && <div style={{ fontSize: 11, color: 'var(--ink-muted)', fontFamily: 'Geist Mono, monospace' }}>{d.placa}</div>}
                      </td>
                      <td style={{ ...cs.td, fontFamily: 'Geist Mono, monospace', fontSize: 12 }}>
                        {d.valorReais ? `R$ ${d.valorReais}` : '—'}
                      </td>
                      <td style={{ ...cs.td, fontSize: 12, color: 'var(--ink-muted)', whiteSpace: 'nowrap' }}>
                        {new Date(c.criadoEm).toLocaleDateString('pt-BR')}
                      </td>
                      <td style={{ ...cs.td }}>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          <button onClick={() => handleGerarPdf(c)} disabled={gerandoId === c.id} title="Gerar PDF" style={{ ...cs.btn, padding: '5px 10px', fontSize: 11, background: '#eff6ff', color: '#2563eb', borderColor: '#93c5fd', opacity: gerandoId === c.id ? 0.7 : 1 }}>
                            {gerandoId === c.id ? '...' : '📄 PDF'}
                          </button>
                          <button onClick={() => setDetalhesContrato(c)} title="Detalhes Moto" style={{ ...cs.btn, padding: '5px 10px', fontSize: 11, background: '#f0fdf4', color: '#16a34a', borderColor: '#86efac' }}>
                            Detalhes Moto
                          </button>
                          <button onClick={() => { setEditando(c); setModalOpen(true); }} title="Editar" style={{ ...cs.btn, padding: '5px 10px', fontSize: 11, background: 'var(--white)', color: 'var(--ink-soft)', borderColor: 'var(--border)' }}>
                            Editar
                          </button>
                          <button onClick={() => handleDelete(c.id, c.titulo || String(c.id))} disabled={deletando === c.id} title="Excluir" style={{ ...cs.btn, padding: '5px 10px', fontSize: 11, background: '#fff1f2', color: 'var(--red-light)', borderColor: '#fecdd3', opacity: deletando === c.id ? 0.7 : 1 }}>
                            Excluir
                          </button>
                          {botoesAssinado(c, false)}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal de Novo / Edição */}
      <ContratoFormModal
        open={modalOpen}
        contrato={editando}
        onClose={() => { setModalOpen(false); setEditando(null); }}
        onSaved={() => { setModalOpen(false); setEditando(null); loadContratos(); }}
        viewportMode={viewportMode}
      />
      <DetalhesMotoModal
        open={!!detalhesContrato}
        value={detalhesContrato?.dados?.detalhesMoto || {}}
        onClose={() => setDetalhesContrato(null)}
        onSave={handleSalvarDetalhesContrato}
        viewportMode={viewportMode}
        saving={salvandoDetalhesId === detalhesContrato?.id}
      />
    </div>
  );
}

// ── Página principal ───────────────────────────────────────────────────────────
export default function MotosPage() {
  const { user } = useAuth();
  const canCriarMoto = canProcessAction(user, 'motos', 'criar');
  const canConfPrefixo = canAccessPage(user, '/conf-prefixo');
  const canEditarMoto = canProcessAction(user, 'motos', 'editar');
  const canEtiquetaMoto = canProcessAction(user, 'motos', 'etiqueta');
  const canContratosMoto = canProcessAction(user, 'motos', 'contratos');
  const canFluxoMoto = canProcessAction(user, 'motos', 'fluxo');
  const canExcluirMoto = canProcessAction(user, 'motos', 'excluir');
  const [abaAtiva, setAbaAtiva] = usePersistentTab<'cadastro' | 'fluxo' | 'contratos'>('aba', 'cadastro', ['cadastro', 'fluxo', 'contratos']);
  const [motos, setMotos] = useState<any[]>([]);
  const [filtered, setFiltered] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [viewportMode, setViewportMode] = useState<MotosViewportMode>('desktop');
  const [modal, setModal] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [textoModeloModal, setTextoModeloModal] = useState<any>(null); // moto selecionada
  const [etiquetaMoto, setEtiquetaMoto] = useState<any>(null); // moto para cartela etiqueta
  const [textoModelo, setTextoModelo] = useState('');
  const [etiquetaSkuLabel, setEtiquetaSkuLabel] = useState('');
  const [sufixoTituloModelo, setSufixoTituloModelo] = useState('');
  const textoModeloEditorRef = useRef<HTMLDivElement | null>(null);
  const [savingTexto, setSavingTexto] = useState(false);
  const [search, setSearch] = useState('');
  const [detranModalOpen, setDetranModalOpen] = useState(false);
  const [detranMoto, setDetranMoto] = useState<any>(null);
  const [detranData, setDetranData] = useState<any>(null);
  const [detranLoading, setDetranLoading] = useState(false);
  const [detranUpdatingId, setDetranUpdatingId] = useState<number | null>(null);
  const [anexosModalOpen, setAnexosModalOpen] = useState(false);
  const [anexosMoto, setAnexosMoto] = useState<any>(null);
  const [anexosData, setAnexosData] = useState<any>(null);
  const [anexosLoading, setAnexosLoading] = useState(false);
  const [anexosSaving, setAnexosSaving] = useState(false);

  const [prefixoMap, setPrefixoMap] = useState<Record<number, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    const [data, blingCfg] = await Promise.all([
      api.motos.list(),
      fetch(`${API}/bling/config`, { credentials: 'include' }).then(r => r.ok ? r.json() : { prefixos: [] }).catch(() => ({ prefixos: [] })),
    ]);
    setMotos(data);
    setFiltered(data);
    const map: Record<number, string> = {};
    for (const p of (blingCfg?.prefixos || [])) {
      if (p.motoId && p.prefixo) map[Number(p.motoId)] = String(p.prefixo).toUpperCase();
    }
    setPrefixoMap(map);
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    if (abaAtiva === 'contratos' && !canContratosMoto) setAbaAtiva('cadastro');
  }, [abaAtiva, canContratosMoto]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const phoneMedia = window.matchMedia('(max-width: 767px)');
    const tabletPortraitMedia = window.matchMedia('(pointer: coarse) and (min-width: 768px) and (max-width: 1024px) and (orientation: portrait)');
    const tabletLandscapeMedia = window.matchMedia('(pointer: coarse) and (min-width: 900px) and (max-width: 1600px) and (orientation: landscape)');

    const syncViewportMode = () => {
      if (phoneMedia.matches) {
        setViewportMode('phone');
        return;
      }
      if (tabletPortraitMedia.matches) {
        setViewportMode('tablet-portrait');
        return;
      }
      if (tabletLandscapeMedia.matches) {
        setViewportMode('tablet-landscape');
        return;
      }
      setViewportMode('desktop');
    };

    syncViewportMode();
    phoneMedia.addEventListener('change', syncViewportMode);
    tabletPortraitMedia.addEventListener('change', syncViewportMode);
    tabletLandscapeMedia.addEventListener('change', syncViewportMode);

    return () => {
      phoneMedia.removeEventListener('change', syncViewportMode);
      tabletPortraitMedia.removeEventListener('change', syncViewportMode);
      tabletLandscapeMedia.removeEventListener('change', syncViewportMode);
    };
  }, []);

  useEffect(() => {
    if (!textoModeloModal) return;
    const editor = textoModeloEditorRef.current;
    if (editor && document.activeElement !== editor && editor.innerHTML !== textoModelo) {
      editor.innerHTML = textoModelo;
    }
  }, [textoModeloModal, textoModelo]);

  useEffect(() => {
    const q = search.toLowerCase().trim();
    setFiltered(
      q
        ? motos.filter((m) => {
            const haystack = [
              m.marca,
              m.modelo,
              m.placa,
              m.chassi,
              m.renavam,
              String(m.id),
            ].join(' ').toLowerCase();
            return haystack.includes(q);
          })
        : motos,
    );
  }, [search, motos]);

  async function handleSave(data: any) {
    if (editing && !canEditarMoto) return alert('Seu usuario nao tem permissao para editar moto.');
    if (!editing && !canCriarMoto) return alert('Seu usuario nao tem permissao para criar moto.');
    if (editing) await api.motos.update(editing.id, data);
    else await api.motos.create(data);
    setModal(false);
    setEditing(null);
    load();
  }

  async function handleDeleteMoto(moto: any) {
    if (!canExcluirMoto) return alert('Seu usuario nao tem permissao para excluir moto.');
    if (!confirm(`Excluir ${moto.marca} ${moto.modelo}?`)) return;
    await api.motos.delete(moto.id);
    load();
  }

  async function openDetranModal(moto: any) {
    if (!moto?.temDetran) return;

    setDetranMoto(moto);
    setDetranModalOpen(true);
    setDetranLoading(true);
    try {
      const data = await api.motos.detranEtiquetas(moto.id);
      setDetranData(data);
    } catch {
      setDetranData({ itens: [] });
    }
    setDetranLoading(false);
  }

  function closeDetranModal() {
    setDetranModalOpen(false);
    setDetranMoto(null);
    setDetranData(null);
    setDetranLoading(false);
    setDetranUpdatingId(null);
  }

  async function handleDetranStatusToggle(item: any, status: 'ativa' | 'baixada') {
    if (!canEtiquetaMoto) return alert('Seu usuario nao tem permissao para alterar etiquetas da moto.');
    setDetranUpdatingId(item.id);
    try {
      const response = await api.motos.setDetranEtiquetaStatus(item.id, status);
      setDetranData((current: any) => {
        if (!current?.itens?.length) return current;
        return {
          ...current,
          itens: current.itens.map((row: any) => (
            row.id === item.id
              ? { ...row, ...response.item }
              : row
          )),
        };
      });
      await load();
    } catch (error: any) {
      alert(error.message || 'Erro ao atualizar status da etiqueta DETRAN');
    } finally {
      setDetranUpdatingId(null);
    }
  }

  async function openAnexosModal(moto: any) {
    setAnexosMoto(moto);
    setAnexosModalOpen(true);
    setAnexosLoading(true);
    try {
      const data = await api.motos.anexos(moto.id);
      setAnexosData(data);
    } catch {
      setAnexosData({ anexos: {}, total: 0 });
    } finally {
      setAnexosLoading(false);
    }
  }

  function closeAnexosModal() {
    setAnexosModalOpen(false);
    setAnexosMoto(null);
    setAnexosData(null);
    setAnexosLoading(false);
    setAnexosSaving(false);
  }

  async function handleSaveAnexos(anexos: Record<string, { name: string; dataUrl?: string } | null>, changed: string[] = [], removed: string[] = []) {
    if (!anexosMoto) return;
    setAnexosSaving(true);
    try {
      const anexosAlterados = Object.fromEntries(
        changed
          .filter((key) => anexos[key])
          .map((key) => [key, anexos[key]])
      );
      const response = await api.motos.updateAnexos(anexosMoto.id, anexosAlterados, removed);
      setAnexosData(response);
      await load();
      closeAnexosModal();
    } catch (error: any) {
      alert(error.message || 'Erro ao salvar anexos da moto');
      setAnexosSaving(false);
    }
  }

  const isPhone = viewportMode === 'phone';
  const isTabletPortrait = viewportMode === 'tablet-portrait';
  const isTabletLandscape = viewportMode === 'tablet-landscape';
  const useCardList = isPhone || isTabletPortrait;
  const pagePadding = isPhone ? 14 : isTabletPortrait || isTabletLandscape ? 18 : 28;
  const compactTable = isTabletLandscape;
  const controlStack = isPhone || isTabletPortrait;
  const tablePadding = compactTable ? '9px 8px' : '11px 14px';
  const tableHeaderPadding = compactTable ? '9px 8px' : '10px 14px';
  const desktopHeaders = ['ID', 'Marca', 'Modelo', 'Ano', 'Placa', 'Chassi', 'Renavam', 'Data compra', 'Itens', 'Anexos', 'Detran', ''];
  const tabletHeaders = ['ID', 'Marca', 'Modelo', 'Ano', 'Placa', 'Compra', 'Itens', 'Anexos', 'Detran', ''];
  const activeHeaders = compactTable ? tabletHeaders : desktopHeaders;
  const abasDisponiveis: Array<'cadastro' | 'fluxo' | 'contratos'> = canContratosMoto ? ['cadastro', 'fluxo', 'contratos'] : ['cadastro', 'fluxo'];

  function renderAnexosButton(m: any) {
    return (
      <button
        onClick={() => openAnexosModal(m)}
        style={{
          width: 34,
          height: 34,
          borderRadius: 10,
          border: `1px solid ${m.temAnexos ? '#93c5fd' : 'var(--border)'}`,
          background: m.temAnexos ? '#eff6ff' : 'var(--white)',
          color: m.temAnexos ? '#2563eb' : 'var(--ink-muted)',
          cursor: 'pointer',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          position: 'relative',
          flexShrink: 0,
        }}
        title={m.temAnexos ? `Gerenciar anexos (${m.anexosCount || 0})` : 'Anexar documentos da moto'}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M8 7.5V6a4 4 0 1 1 8 0v9a6 6 0 1 1-12 0V7a2 2 0 1 1 4 0v8a2 2 0 1 0 4 0V8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
        {(m.anexosCount || 0) > 0 ? (
          <span style={{ position: 'absolute', right: -4, top: -4, minWidth: 16, height: 16, borderRadius: 999, background: '#16a34a', color: '#fff', fontSize: 9, fontWeight: 700, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: '0 4px' }}>
            {m.anexosCount}
          </span>
        ) : null}
      </button>
    );
  }

  function renderDetranButton(m: any, fullWidth = false) {
    return (
        <button
          onClick={() => openDetranModal(m)}
          disabled={!m.temDetran}
        style={{
          ...cs.btn,
          padding: fullWidth ? '8px 12px' : '5px 10px',
          fontSize: fullWidth ? 12 : 11,
          width: fullWidth ? '100%' : undefined,
          justifyContent: 'center',
          borderColor: !m.temDetran ? 'var(--border)' : (m.detranAtivas || 0) > 0 ? '#86efac' : '#fca5a5',
          background: !m.temDetran ? 'var(--gray-50)' : (m.detranAtivas || 0) > 0 ? '#ecfdf3' : '#fef2f2',
          color: !m.temDetran ? 'var(--ink-muted)' : (m.detranAtivas || 0) > 0 ? 'var(--green)' : 'var(--red)',
          cursor: m.temDetran ? 'pointer' : 'not-allowed',
          opacity: m.temDetran ? 1 : 0.7,
        }}
        title={m.temDetran ? 'Ver etiquetas DETRAN' : 'Nenhuma etiqueta DETRAN'}
      >
        DT {m.detranAtivas || 0}/{m.detranCount || 0}
      </button>
    );
  }

  function renderActionButtons(m: any, stacked = false) {
    return (
      <div style={{ display: 'flex', gap: 8, flexDirection: stacked ? 'column' : 'row', width: stacked ? '100%' : undefined }}>
        {canEditarMoto && <button
          onClick={() => { setEditing(m); setModal(true); }}
          style={{ ...cs.btn, padding: stacked ? '8px 12px' : '5px 10px', fontSize: stacked ? 12 : 12, background: 'var(--white)', color: 'var(--ink-soft)', borderColor: 'var(--border)', width: stacked ? '100%' : undefined, justifyContent: 'center' }}
          title="Editar"
        >
          Editar
        </button>}
        {canExcluirMoto && <button
          onClick={() => handleDeleteMoto(m)}
          style={{ ...cs.btn, padding: stacked ? '8px 12px' : '5px 10px', fontSize: 12, background: '#fff1f2', color: 'var(--red-light)', borderColor: '#fecdd3', width: stacked ? '100%' : undefined, justifyContent: 'center' }}
          title="Excluir"
        >
          Excluir
        </button>}
        {canEditarMoto && <button
          onClick={() => openTextoModeloModal(m)}
          style={{ ...cs.btn, padding: stacked ? '8px 12px' : '5px 10px', fontSize: 12, background: '#eff6ff', color: '#3b82f6', borderColor: '#bfdbfe', width: stacked ? '100%' : undefined, justifyContent: 'center' }}
          title="Texto modelo para cadastro de peças"
        >
          📝 Texto Modelo
        </button>}
        {canEtiquetaMoto && <button
          onClick={() => setEtiquetaMoto(m)}
          style={{ ...cs.btn, padding: stacked ? '8px 12px' : '5px 10px', fontSize: 12, background: '#1d4ed8', color: '#fff', borderColor: '#1d4ed8', width: stacked ? '100%' : undefined, justifyContent: 'center' }}
          title="Cartela de etiquetas Detran"
        >
          🏷 Etiqueta
        </button>}
      </div>
    );
  }

  async function openTextoModeloModal(m: any) {
    setTextoModeloModal(m);
    try {
      const resp = await fetch(`${API}/cadastro/motos/${m.id}/descricao-modelo`, { credentials: 'include' });
      const data = await resp.json();
      setTextoModelo(data.descricaoModelo || '');
      setEtiquetaSkuLabel(data.etiquetaSkuLabel || '');
      setSufixoTituloModelo(data.sufixoTitulo || '');
    } catch { setTextoModelo(''); setEtiquetaSkuLabel(''); }
  }

  async function salvarTextoModelo() {
    if (!canEditarMoto) return alert('Seu usuario nao tem permissao para editar moto.');
    if (!textoModeloModal) return;
    setSavingTexto(true);
    try {
      await fetch(`${API}/cadastro/motos/${textoModeloModal.id}/descricao-modelo`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ descricaoModelo: textoModelo, etiquetaSkuLabel, sufixoTitulo: sufixoTituloModelo }),
      });
      alert('Texto modelo salvo!');
      setTextoModeloModal(null);
    } catch { alert('Erro ao salvar'); }
    setSavingTexto(false);
  }

  return (
    <>
      <div style={cs.topbar}>
        <div>
          <div style={cs.title}>Motos</div>
          <div style={cs.sub}>Cadastro e gestao de motos</div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {canConfPrefixo && (
            <Link
              href="/conf-prefixo"
              style={{
                padding: '7px 16px', borderRadius: 8, fontSize: 13, fontWeight: 500,
                cursor: 'pointer', fontFamily: 'Geist, sans-serif',
                border: '1px solid var(--border)', background: 'var(--white)', color: 'var(--ink-soft)',
                textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 6,
              }}
            >
              🏷️ Conf. Prefixo
            </Link>
          )}
          <Link
            href="/conf-texto-peca"
            style={{
              padding: '7px 16px', borderRadius: 8, fontSize: 13, fontWeight: 500,
              cursor: 'pointer', fontFamily: 'Geist, sans-serif',
              border: '1px solid var(--border)', background: 'var(--white)', color: 'var(--ink-soft)',
              textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 6,
            }}
          >
            📝 Conf. Texto
          </Link>
        </div>
      </div>

      {/* Abas */}
      <div style={{ padding: viewportMode === 'phone' ? '8px 14px 0' : '10px 28px 0', display: 'flex', gap: 6, flexWrap: 'wrap', borderBottom: '1px solid var(--border)', background: 'var(--white)' }}>
        {abasDisponiveis.map((aba) => (
          <button
            key={aba}
            type="button"
            onClick={() => setAbaAtiva(aba)}
            style={{
              border: 'none', background: 'transparent', cursor: 'pointer',
              padding: viewportMode === 'phone' ? '8px 10px' : '10px 16px', fontSize: 13.5,
              fontWeight: abaAtiva === aba ? 700 : 500,
              color: abaAtiva === aba ? 'var(--ink)' : 'var(--ink-muted)',
              borderBottom: abaAtiva === aba ? '2px solid var(--ink)' : '2px solid transparent',
              marginBottom: -1, fontFamily: 'Geist, sans-serif',
            }}
          >
            {aba === 'cadastro' ? 'Cadastro' : aba === 'fluxo' ? 'Fluxo Desmontagem' : 'Contratos'}
          </button>
        ))}
      </div>

      {abaAtiva === 'contratos' ? (
        <ContratosTab viewportMode={viewportMode} />
      ) : abaAtiva === 'fluxo' ? (
        <FluxoDesmontagemTab canEdit={canFluxoMoto} isPhone={viewportMode === 'phone'} />
      ) : (
        <>
      <div style={{ padding: pagePadding }}>
        <div style={cs.card}>
          <div style={{ display: 'flex', alignItems: controlStack ? 'stretch' : 'center', flexDirection: controlStack ? 'column' : 'row', justifyContent: 'space-between', padding: isPhone ? '14px' : '14px 18px', borderBottom: '1px solid var(--border)', flexWrap: 'wrap', gap: 12 }}>
            <div style={{ fontFamily: 'Fraunces, serif', fontSize: 15, fontWeight: 600 }}>
              Motos cadastradas <span style={{ fontSize: 12, color: 'var(--ink-muted)', fontFamily: 'Geist, sans-serif', fontWeight: 400 }}>- {filtered.length}</span>
            </div>
            <div style={{ display: 'flex', gap: 8, width: controlStack ? '100%' : undefined, flexDirection: controlStack ? 'column' : 'row' }}>
              <input style={{ ...cs.input, width: controlStack ? '100%' : compactTable ? 320 : 420 }} placeholder="Buscar por ID, marca, modelo, placa, chassi ou renavam..." value={search} onChange={(e) => setSearch(e.target.value)} />
          {canCriarMoto && <button style={{ ...cs.btn, background: 'var(--ink)', color: 'var(--white)', width: controlStack ? '100%' : undefined, justifyContent: 'center' }} onClick={() => { setEditing(null); setModal(true); }}>+ Nova moto</button>}
            </div>
          </div>
          {useCardList ? (
            <div style={{ padding: isPhone ? 12 : 14, display: 'grid', gap: 12 }}>
              {loading ? (
                <div style={{ ...cs.card, padding: 18, textAlign: 'center', color: 'var(--ink-muted)' }}>Carregando...</div>
              ) : filtered.length === 0 ? (
                <div style={{ ...cs.card, padding: 18, textAlign: 'center', color: 'var(--ink-muted)' }}>Nenhuma moto encontrada</div>
              ) : filtered.map((m) => (
                <div key={m.id} style={{ border: '1px solid var(--border)', borderRadius: 14, padding: isPhone ? 14 : 16, background: 'var(--white)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, marginBottom: 12 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                        <span style={{ fontFamily: 'Geist Mono, monospace', fontSize: 12.5, color: 'var(--ink-muted)' }}>#{m.id}</span>
                        <span style={{ background: 'var(--gray-100)', color: 'var(--ink-soft)', border: '1px solid var(--border)', padding: '2px 8px', borderRadius: 99, fontSize: 11, fontFamily: 'Geist Mono, monospace' }}>
                          {m.qtdRelacionadas || 0} itens
                        </span>
                      </div>
                      <div style={{ fontFamily: 'Fraunces, serif', fontSize: isPhone ? 18 : 19, fontWeight: 600, marginTop: 6 }}>{m.marca} {m.modelo}</div>
                      <div style={{ marginTop: 4, fontSize: 12.5, color: 'var(--ink-muted)' }}>
                        {m.placa || 'Sem placa'} {m.ano ? `· ${m.ano}` : ''}
                      </div>
                    </div>
                    {renderAnexosButton(m)}
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: isPhone ? 'repeat(2, minmax(0, 1fr))' : 'repeat(3, minmax(0, 1fr))', gap: 10, marginBottom: 12 }}>
                    {[
                      { label: 'Placa', value: m.placa || '--' },
                      { label: 'Chassi', value: m.chassi || '--' },
                      { label: 'Renavam', value: m.renavam || '--' },
                      { label: 'Compra', value: fmtDate(m.dataCompra) },
                      { label: 'Anexos', value: `${m.anexosCount || 0} arquivo(s)` },
                      { label: 'Ano', value: m.ano || '--' },
                    ].map((item) => (
                      <div key={item.label}>
                        <div style={{ fontSize: 10.5, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', textTransform: 'uppercase' }}>{item.label}</div>
                        <div style={{ marginTop: 3, fontSize: 12.5, color: 'var(--ink)', wordBreak: 'break-word' }}>{item.value}</div>
                      </div>
                    ))}
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: isPhone ? '1fr' : '1fr 1fr', gap: 8 }}>
                    {renderDetranButton(m, true)}
                    {renderActionButtons(m, true)}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: compactTable ? 12 : 13 }}>
                <thead style={{ background: 'var(--gray-50)', borderBottom: '1px solid var(--border)' }}>
                  <tr>
                    {activeHeaders.map((h) => (
                      <th key={h} style={{ ...cs.th, padding: tableHeaderPadding, cursor: 'default' }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {loading ? (
                    <tr>
                      <td colSpan={activeHeaders.length} style={{ ...cs.td, textAlign: 'center', color: 'var(--ink-muted)', borderBottom: 'none' }}>Carregando...</td>
                    </tr>
                  ) : filtered.length === 0 ? (
                    <tr>
                      <td colSpan={activeHeaders.length} style={{ ...cs.td, textAlign: 'center', color: 'var(--ink-muted)', padding: '40px 20px', borderBottom: 'none' }}>Nenhuma moto encontrada</td>
                    </tr>
                  ) : filtered.map((m) => (
                    <tr key={m.id} style={{ borderBottom: '1px solid var(--border)' }}>
                      <td style={{ ...cs.td, padding: tablePadding }}>
                        <span style={{ fontFamily: 'Geist Mono, monospace', fontSize: compactTable ? 11.5 : 12, color: 'var(--ink-muted)' }}>#{m.id}</span>
                        {prefixoMap[m.id] && (
                          <div style={{ fontFamily: 'Geist Mono, monospace', fontSize: 10, fontWeight: 700, color: 'var(--blue-600)', background: 'var(--blue-50)', border: '1px solid var(--blue-200)', borderRadius: 4, padding: '1px 5px', marginTop: 3, display: 'inline-block', letterSpacing: '0.5px' }}>
                            {prefixoMap[m.id]}
                          </div>
                        )}
                      </td>
                      <td style={{ ...cs.td, padding: tablePadding, color: 'var(--ink-muted)', fontSize: compactTable ? 11.5 : 12 }}>{m.marca}</td>
                      <td style={{ ...cs.td, padding: tablePadding }}><strong>{m.modelo}</strong></td>
                      <td style={{ ...cs.td, padding: tablePadding, fontFamily: 'Geist Mono, monospace', fontSize: compactTable ? 11.5 : 12 }}>{m.ano || '--'}</td>
                      <td style={{ ...cs.td, padding: tablePadding, fontFamily: 'Geist Mono, monospace', fontSize: compactTable ? 11.5 : 12.5 }}>{m.placa || '--'}</td>
                      {compactTable ? (
                        <>
                          <td style={{ ...cs.td, padding: tablePadding, fontFamily: 'Geist Mono, monospace', fontSize: compactTable ? 11.5 : 12.5 }}>{fmtDate(m.dataCompra)}</td>
                          <td style={{ ...cs.td, padding: tablePadding }}>
                            <span style={{ background: 'var(--gray-100)', color: 'var(--ink-soft)', border: '1px solid var(--border)', padding: '2px 8px', borderRadius: 99, fontSize: 11, fontFamily: 'Geist Mono, monospace' }}>
                              {m.qtdRelacionadas || 0}
                            </span>
                          </td>
                        </>
                      ) : (
                        <>
                          <td style={{ ...cs.td, padding: tablePadding, fontFamily: 'Geist Mono, monospace', fontSize: compactTable ? 11.5 : 12.5 }}>{m.chassi || '--'}</td>
                          <td style={{ ...cs.td, padding: tablePadding, fontFamily: 'Geist Mono, monospace', fontSize: compactTable ? 11.5 : 12.5 }}>{m.renavam || '--'}</td>
                          <td style={{ ...cs.td, padding: tablePadding, fontFamily: 'Geist Mono, monospace', fontSize: compactTable ? 11.5 : 12.5 }}>{fmtDate(m.dataCompra)}</td>
                          <td style={{ ...cs.td, padding: tablePadding }}>
                            <span style={{ background: 'var(--gray-100)', color: 'var(--ink-soft)', border: '1px solid var(--border)', padding: '2px 8px', borderRadius: 99, fontSize: 11, fontFamily: 'Geist Mono, monospace' }}>
                              {m.qtdRelacionadas || 0} itens
                            </span>
                          </td>
                        </>
                      )}
                      <td style={{ ...cs.td, padding: tablePadding }}>{renderAnexosButton(m)}</td>
                      <td style={{ ...cs.td, padding: tablePadding }}>{renderDetranButton(m)}</td>
                      <td style={{ ...cs.td, padding: tablePadding }}>{renderActionButtons(m)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
      <Modal open={modal} title={editing ? 'Editar moto' : 'Nova moto'} onClose={() => { setModal(false); setEditing(null); }} onSave={handleSave} moto={editing} todasMotos={motos} viewportMode={viewportMode} />
      <AnexosMotoModal open={anexosModalOpen} moto={anexosMoto} prefixo={prefixoMap[anexosMoto?.id]} loading={anexosLoading} data={anexosData} saving={anexosSaving} onSave={handleSaveAnexos} onClose={closeAnexosModal} viewportMode={viewportMode} />
      <DetranModal open={detranModalOpen} moto={detranMoto} loading={detranLoading} data={detranData} updatingId={detranUpdatingId} onToggleStatus={handleDetranStatusToggle} onClose={closeDetranModal} viewportMode={viewportMode} />

      {/* Modal Texto Modelo */}
      {textoModeloModal && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 200, display: 'flex', alignItems: isPhone ? 'stretch' : 'center', justifyContent: 'center', padding: isPhone ? 0 : isTabletLandscape ? 16 : 24, backdropFilter: 'blur(2px)' }}>
          <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: isPhone ? 0 : 14, width: '100%', maxWidth: isTabletLandscape ? 820 : 660, maxHeight: isPhone ? '100dvh' : '92vh', minHeight: isPhone ? '100dvh' : undefined, boxShadow: '0 20px 60px rgba(0,0,0,0.2)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>

            {/* Header */}
            <div style={{ padding: isPhone ? '16px 14px 12px' : '20px 24px 0', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 }}>
              <div>
                <div style={{ fontSize: isPhone ? 17 : 16, fontWeight: 600, color: 'var(--gray-800)' }}>📝 Texto Modelo</div>
                <div style={{ fontSize: 12, color: 'var(--gray-400)', marginTop: 2 }}>{textoModeloModal.marca} {textoModeloModal.modelo} {textoModeloModal.ano}</div>
              </div>
              <button onClick={() => setTextoModeloModal(null)} style={{ width: 30, height: 30, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', cursor: 'pointer', fontSize: 16, flexShrink: 0 }}>×</button>
            </div>

            {/* Subtítulo */}
            {!isPhone && (
              <div style={{ padding: '10px 24px 0', fontSize: 12, color: 'var(--gray-500)' }}>
                Este texto será usado como base na descrição das peças desta moto. O usuário poderá editar por peça no momento do cadastro.
              </div>
            )}

            {/* Scrollable body */}
            <div style={{ overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>

              {/* Campo abreviação SKU */}
              <div style={{ padding: isPhone ? '12px 14px 0' : '14px 24px 0', flexShrink: 0 }}>
                <div style={{ background: '#f8fafc', border: '1px solid var(--border)', borderRadius: 10, padding: isPhone ? '12px' : '14px 16px' }}>
                  <div style={{ fontSize: 11, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', letterSpacing: '.6px', textTransform: 'uppercase', marginBottom: 10 }}>
                    Abreviação para Etiqueta SKU
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: isPhone ? '1fr' : '1fr 1fr 1fr', gap: isPhone ? 8 : 10, marginBottom: 10 }}>
                    {isPhone ? (
                      /* No phone: marca e modelo lado a lado, label abaixo */
                      <>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                          <div>
                            <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 4 }}>Marca</div>
                            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)', background: 'var(--gray-100)', border: '1px solid var(--border)', borderRadius: 6, padding: '6px 10px' }}>
                              {textoModeloModal.marca}
                            </div>
                          </div>
                          <div>
                            <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 4 }}>Modelo</div>
                            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)', background: 'var(--gray-100)', border: '1px solid var(--border)', borderRadius: 6, padding: '6px 10px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {textoModeloModal.modelo}
                            </div>
                          </div>
                        </div>
                        <div>
                          <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 4 }}>Label na Etiqueta SKU</div>
                          <input
                            style={{ width: '100%', fontSize: 13, fontWeight: 600, background: 'var(--white)', border: '1px solid var(--blue-500)', borderRadius: 6, padding: '8px 10px', outline: 'none', boxSizing: 'border-box' as const, textTransform: 'uppercase' as const }}
                            value={etiquetaSkuLabel}
                            onChange={(e) => setEtiquetaSkuLabel(e.target.value.toUpperCase())}
                            placeholder="Ex: HD ULTRA"
                          />
                        </div>
                      </>
                    ) : (
                      <>
                        <div>
                          <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 4 }}>Marca</div>
                          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)', background: 'var(--gray-100)', border: '1px solid var(--border)', borderRadius: 6, padding: '6px 10px' }}>
                            {textoModeloModal.marca}
                          </div>
                        </div>
                        <div>
                          <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 4 }}>Modelo</div>
                          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)', background: 'var(--gray-100)', border: '1px solid var(--border)', borderRadius: 6, padding: '6px 10px' }}>
                            {textoModeloModal.modelo}
                          </div>
                        </div>
                        <div>
                          <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 4 }}>Label na Etiqueta SKU</div>
                          <input
                            style={{ width: '100%', fontSize: 13, fontWeight: 600, background: 'var(--white)', border: '1px solid var(--blue-500)', borderRadius: 6, padding: '6px 10px', outline: 'none', boxSizing: 'border-box' as const, textTransform: 'uppercase' as const }}
                            value={etiquetaSkuLabel}
                            onChange={(e) => setEtiquetaSkuLabel(e.target.value.toUpperCase())}
                            placeholder="Ex: HD ULTRA"
                          />
                        </div>
                      </>
                    )}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                    Aparece no campo <strong>Moto:</strong> da etiqueta SKU. Se vazio, usa marca + modelo padrão.
                  </div>
                </div>
              </div>

              {/* Campo Sufixo do Título */}
              <div style={{ padding: isPhone ? '0 14px 0' : '0 24px 0', flexShrink: 0 }}>
                <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: 10, padding: isPhone ? '12px' : '14px 16px' }}>
                  <div style={{ fontSize: 11, fontFamily: 'Geist Mono, monospace', color: '#166534', letterSpacing: '.6px', textTransform: 'uppercase' as const, marginBottom: 8 }}>
                    Sufixo do Título
                  </div>
                  <input
                    style={{ width: '100%', fontSize: 13, fontWeight: 600, background: 'var(--white)', border: '1px solid #86efac', borderRadius: 6, padding: '6px 10px', outline: 'none', boxSizing: 'border-box' as const }}
                    value={sufixoTituloModelo}
                    onChange={(e) => setSufixoTituloModelo(e.target.value)}
                    placeholder={`Ex: ${textoModeloModal.marca} ${textoModeloModal.modelo} ${textoModeloModal.ano || ''}`}
                  />
                  <div style={{ fontSize: 11, color: '#166534', marginTop: 6 }}>
                    Será concatenado automaticamente com a "Descrição da Peça" no pré-cadastro.<br />
                    Ex: <strong>Bloco do Motor</strong> + <em>{sufixoTituloModelo || `${textoModeloModal.marca} ${textoModeloModal.modelo}`}</em> → <strong>Bloco do Motor {sufixoTituloModelo || `${textoModeloModal.marca} ${textoModeloModal.modelo}`}</strong>
                  </div>
                </div>
              </div>

              {/* Editor WYSIWYG */}
              <div style={{ padding: isPhone ? '12px 14px' : '14px 24px', flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                <div style={{ display: 'flex', gap: 4, padding: '6px 8px', background: '#f8fafc', border: '1px solid var(--border)', borderBottom: 'none', borderRadius: '8px 8px 0 0', flexShrink: 0 }}>
                  {[
                    { label: 'B', cmd: 'bold', style: { fontWeight: 700 } },
                    { label: 'I', cmd: 'italic', style: { fontStyle: 'italic' } },
                    { label: 'U', cmd: 'underline', style: { textDecoration: 'underline' } },
                  ].map(({ label, cmd, style }) => (
                    <button key={cmd} type="button"
                      style={{ ...style, border: '1px solid var(--border)', background: 'var(--white)', borderRadius: 4, padding: '4px 10px', fontSize: 13, cursor: 'pointer', fontFamily: 'serif' }}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        document.execCommand(cmd, false);
                        const el = document.getElementById('textoModelo-wysiwyg');
                        if (el) setTextoModelo(el.innerHTML);
                      }}
                    >{label}</button>
                  ))}
                  {!isPhone && <span style={{ fontSize: 11, color: 'var(--gray-400)', alignSelf: 'center', marginLeft: 4 }}>Selecione o texto e clique para formatar</span>}
                </div>
                <div
                  id="textoModelo-wysiwyg"
                  ref={textoModeloEditorRef}
                  contentEditable
                  suppressContentEditableWarning
                  style={{
                    flex: 1,
                    minHeight: isPhone ? 200 : 180,
                    border: '1px solid var(--border)',
                    borderTop: 'none',
                    borderRadius: '0 0 8px 8px',
                    padding: '10px 12px',
                    fontSize: 13,
                    fontFamily: 'Inter, sans-serif',
                    outline: 'none',
                    overflowY: 'auto',
                    color: 'var(--gray-800)',
                    lineHeight: 1.6,
                    whiteSpace: 'pre-wrap',
                  }}
                  onInput={(e) => setTextoModelo((e.target as HTMLDivElement).innerHTML)}
                />
              </div>
            </div>

            {/* Footer */}
            <div style={{ padding: isPhone ? '14px' : '0 24px 20px', display: 'flex', gap: 8, justifyContent: 'flex-end', borderTop: '1px solid var(--border)', flexDirection: isPhone ? 'column-reverse' : 'row', flexShrink: 0 }}>
              <button onClick={() => setTextoModeloModal(null)} style={{ ...cs.btn, background: 'var(--white)', border: '1px solid var(--border)', color: 'var(--gray-600)', width: isPhone ? '100%' : undefined, justifyContent: 'center' }}>Cancelar</button>
              <button onClick={salvarTextoModelo} disabled={savingTexto} style={{ ...cs.btn, background: 'var(--ink)', color: '#fff', opacity: savingTexto ? 0.7 : 1, width: isPhone ? '100%' : undefined, justifyContent: 'center' }}>
                {savingTexto ? 'Salvando...' : 'Salvar texto modelo'}
              </button>
            </div>
          </div>
        </div>
      )}
      {etiquetaMoto && (
        <EtiquetaCartelaModal
          motoId={etiquetaMoto.id}
          motoLabel={`${etiquetaMoto.marca} ${etiquetaMoto.modelo} ${etiquetaMoto.ano || ''}`.trim()}
          onClose={() => setEtiquetaMoto(null)}
          onSaved={() => { setEtiquetaMoto(null); load(); }}
        />
      )}
        </>
      )}
    </>
  );
}
