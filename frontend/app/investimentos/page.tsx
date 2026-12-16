'use client';

import { useEffect, useState } from 'react';
import { ChartPanel, DonutChart, HeatmapChart, HorizontalBarChart, ViewModeSwitch, type ViewMode } from '@/components/finance/Charts';
import { api } from '@/lib/api';
import { usePersistentTab } from '@/lib/use-persistent-tab';
import { opcoesCategoria, useCategoriasDespesa } from '@/lib/despesa-categorias';
const SOCIOS = ['Bruno', 'Nelson', 'Alex'];
const SOCIO_COLORS: Record<string, string> = {
  Bruno: '#2563eb',
  Nelson: '#16a34a',
  Alex: '#f59e0b',
};
const TIPOS_APORTE = ['Moto', 'Insumos', 'Infra-Estrutura', 'Obra', 'Operacional'] as const;
const TIPO_PADRAO = 'Aporte geral';
const MESES = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
type InvestimentosViewportMode = 'phone' | 'tablet-portrait' | 'tablet-landscape' | 'desktop';

function fmt(value: number) {
  return value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function today() {
  return new Date().toISOString().split('T')[0];
}

function toInputDate(value: any) {
  if (!value) return today();
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return today();
  return date.toISOString().split('T')[0];
}

function normalizeTipo(value: any) {
  const normalized = String(value || '').trim();
  return normalized || TIPO_PADRAO;
}

function resolveAporteLabel(motoItem: any, tipo: any, motosMap: Map<number, string>) {
  const raw = String(motoItem || '').trim();
  const fallback = normalizeTipo(tipo);

  if (!raw) return fallback;

  const directId = raw.match(/^\d+$/);
  if (directId) {
    const id = Number(directId[0]);
    return motosMap.get(id) || `ID ${id}`;
  }

  const prefixedId = raw.match(/^#?\s*(\d+)$/i) || raw.match(/^id\s*(\d+)$/i);
  if (prefixedId) {
    const id = Number(prefixedId[1]);
    return motosMap.get(id) || `ID ${id}`;
  }

  return raw;
}

// Converte o valor do filtro de periodo ("mes:3", "tri:2", "sem:1") na lista de meses (1-12)
// que ele cobre. Retorna null quando nao ha filtro (periodo completo).
function mesesDoFiltroPeriodo(periodo: string): number[] | null {
  if (!periodo) return null;
  const [tipo, valorTexto] = periodo.split(':');
  const n = Number(valorTexto);
  if (!n) return null;
  if (tipo === 'mes') return [n];
  if (tipo === 'tri') return [1, 2, 3].map((offset) => (n - 1) * 3 + offset);
  if (tipo === 'sem') return [1, 2, 3, 4, 5, 6].map((offset) => (n - 1) * 6 + offset);
  return null;
}

function monthKey(dateValue: string) {
  const date = new Date(dateValue);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function monthLabelFromKey(key: string) {
  const [ano, mes] = key.split('-');
  const date = new Date(Number(ano), Number(mes) - 1, 1);
  return date.toLocaleDateString('pt-BR', { month: 'short' }).replace('.', '');
}

function periodLabelFromKey(key: string, includeYear = false) {
  const [ano, mes] = key.split('-');
  const date = new Date(Number(ano), Number(mes) - 1, 1);
  const month = date.toLocaleDateString('pt-BR', { month: 'short' }).replace('.', '');
  return includeYear ? `${month}/${String(ano).slice(-2)}` : month;
}

function MonthlyAportesCards({
  rows,
  viewportMode,
}: {
  rows: Array<{
    label: string;
    note?: string;
    cells: Array<{
      label: string;
      value: number;
      note?: string;
      displayValue?: string;
    }>;
  }>;
  viewportMode: InvestimentosViewportMode;
}) {
  if (!rows.length) {
    return <div style={{ padding: '24px 8px', color: 'var(--ink-muted)', textAlign: 'center', fontSize: 13 }}>Sem periodos para exibir.</div>;
  }

  const isPhone = viewportMode === 'phone';
  const isTabletPortrait = viewportMode === 'tablet-portrait';
  const tileColumns = isPhone ? 'repeat(2, minmax(0, 1fr))' : isTabletPortrait ? 'repeat(3, minmax(0, 1fr))' : 'repeat(4, minmax(0, 1fr))';

  return (
    <div style={{ display: 'grid', gap: 14 }}>
      {rows.map((row) => (
        <div key={row.label} style={{ border: '1px solid var(--border)', borderRadius: 14, background: 'var(--white)', overflow: 'hidden' }}>
          <div style={{ padding: isPhone ? '14px 14px 12px' : '16px 18px 14px', borderBottom: '1px solid var(--border)', background: 'linear-gradient(135deg, rgba(245,158,11,.08), transparent 70%)' }}>
            <div style={{ fontSize: isPhone ? 14 : 15, fontWeight: 700, color: 'var(--ink)' }}>{row.label}</div>
            {row.note ? <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 5 }}>{row.note}</div> : null}
          </div>
          <div style={{ padding: isPhone ? 12 : 14, display: 'grid', gridTemplateColumns: tileColumns, gap: 10 }}>
            {row.cells.map((cell) => {
              const hasValue = Number(cell.value || 0) > 0;
              return (
                <div
                  key={`${row.label}-${cell.label}`}
                  style={{
                    borderRadius: 12,
                    border: `1px solid ${hasValue ? 'rgba(245,158,11,.24)' : 'var(--border)'}`,
                    background: hasValue ? 'rgba(245,158,11,.08)' : '#fafafa',
                    padding: isPhone ? '10px 10px 9px' : '12px 12px 10px',
                    minHeight: 78,
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <div style={{ fontSize: 10.5, fontFamily: 'Geist Mono, monospace', letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--ink-muted)' }}>
                    {cell.label}
                  </div>
                  <div>
                    <div style={{ fontSize: isPhone ? 12 : 12.5, fontWeight: 700, color: hasValue ? 'var(--ink)' : 'var(--ink-muted)', lineHeight: 1.2 }}>
                      {cell.displayValue || '--'}
                    </div>
                    {cell.note ? (
                      <div style={{ fontSize: 10.5, color: 'var(--ink-muted)', marginTop: 4, fontFamily: 'Geist Mono, monospace' }}>
                        {cell.note}
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

export default function InvestimentosPage() {
  const { categorias: categoriasDespesa, grupos: gruposDespesa } = useCategoriasDespesa();
  const [viewportMode, setViewportMode] = useState<InvestimentosViewportMode>('desktop');
  const [rows, setRows] = useState<any[]>([]);
  const [motos, setMotos] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [filtroSocio, setFiltroSocio] = useState('');
  const [filtroAno, setFiltroAno] = useState('');
  const [filtroTipo, setFiltroTipo] = useState('');
  // Periodo dentro do ano: mes especifico, trimestre ou semestre. Codificado como "tipo:numero"
  // (ex.: "mes:3", "tri:2", "sem:1") pra caber num unico seletor.
  const [filtroPeriodo, setFiltroPeriodo] = useState('');
  const [busca, setBusca] = useState(''); // pesquisa livre pela descricao (so na aba Relatorio)
  const [ordenacao, setOrdenacao] = useState<{ key: string; dir: 'asc' | 'desc' }>({ key: 'data', dir: 'desc' });
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [modo, setModo] = usePersistentTab<ViewMode>('aba', 'grafico', ['grafico', 'relatorio', 'estoque', 'giro', 'valor', 'provisao']);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState({ data: today(), socio: 'Bruno', tipo: 'Moto', moto: '', valor: '' });
  const [showReplicarDespesaModal, setShowReplicarDespesaModal] = useState(false);
  const [replicarDespesa, setReplicarDespesa] = useState<{ categoria: string; observacao: string } | null>(null);
  const [replicarDespesaForm, setReplicarDespesaForm] = useState({ categoria: '', observacao: '' });

  const inputStyle: any = {
    background: 'var(--white)',
    border: '1px solid var(--border)',
    borderRadius: 7,
    padding: '8px 12px',
    fontSize: 13,
    fontFamily: 'Geist, sans-serif',
    outline: 'none',
    color: 'var(--ink)',
    width: '100%',
  };

  function load() {
    setLoading(true);
    Promise.all([
      api.financeiro.investimentos.list(),
      api.motos.list().catch(() => []),
    ])
      .then(([investimentos, motosResponse]) => {
        setRows(investimentos);
        setMotos(motosResponse);
      })
      .finally(() => setLoading(false));
  }

  useEffect(load, []);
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
  const motosMap = new Map<number, string>(
    motos.map((moto) => [Number(moto.id), `ID ${moto.id} - ${moto.marca} ${moto.modelo}`]),
  );

  function investimentoTituloParaDespesa(formValue = form) {
    const label = String(resolveAporteLabel(formValue.moto, formValue.tipo, motosMap) || '').trim();
    return label || `Aporte ${normalizeTipo(formValue.tipo)}`;
  }

  function abrirReplicarDespesa() {
    setReplicarDespesaForm({
      categoria: replicarDespesa?.categoria || '',
      observacao: replicarDespesa?.observacao || '',
    });
    setShowReplicarDespesaModal(true);
  }

  function salvarReplicarDespesa() {
    if (!String(replicarDespesaForm.categoria || '').trim()) {
      alert('Selecione a categoria da despesa.');
      return;
    }
    setReplicarDespesa({
      categoria: replicarDespesaForm.categoria,
      observacao: replicarDespesaForm.observacao,
    });
    setShowReplicarDespesaModal(false);
  }

  const anos = Array.from(new Set(
    rows.map((item) => new Date(item.data).getFullYear()).filter((ano) => Number.isFinite(ano)),
  )).sort((a, b) => b - a);

  const tiposDisponiveis = Array.from(new Set(
    rows.map((item) => normalizeTipo(item.tipo)),
  )).sort((a, b) => a.localeCompare(b, 'pt-BR'));

  const semAcento = (v: any) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const termosBusca = modo === 'relatorio' ? semAcento(busca).split(/\s+/).filter(Boolean) : [];
  const filtroAtivo = Boolean(filtroAno || filtroSocio || filtroTipo || filtroPeriodo || termosBusca.length);
  const mesesPeriodo = mesesDoFiltroPeriodo(filtroPeriodo);
  const filtradas = rows.filter((item) => {
    const dataItem = new Date(item.data);
    const ano = dataItem.getFullYear();
    const mes = dataItem.getMonth() + 1;
    return (!filtroSocio || item.socio === filtroSocio)
      && (!filtroAno || ano === Number(filtroAno))
      && (!filtroTipo || normalizeTipo(item.tipo) === filtroTipo)
      && (!mesesPeriodo || mesesPeriodo.includes(mes))
      && (!termosBusca.length || termosBusca.every((termo) => semAcento(resolveAporteLabel(item.moto, item.tipo, motosMap)).indexOf(termo) >= 0));
  });

  function valorOrdenacao(item: any, key: string) {
    if (key === 'valor') return Number(item.valor || 0);
    if (key === 'data') return new Date(item.data).getTime();
    if (key === 'moto') return resolveAporteLabel(item.moto, item.tipo, motosMap);
    if (key === 'tipo') return normalizeTipo(item.tipo);
    return String(item[key] || '');
  }

  function toggleOrdenacao(key: string) {
    setOrdenacao((atual) => (
      atual.key === key
        ? { key, dir: atual.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: key === 'valor' || key === 'data' ? 'desc' : 'asc' }
    ));
  }

  function indicadorOrdenacao(key: string) {
    if (ordenacao.key !== key) return '';
    return ordenacao.dir === 'asc' ? ' ▲' : ' ▼';
  }

  const filtradasOrdenadas = [...filtradas].sort((a, b) => {
    const dir = ordenacao.dir === 'asc' ? 1 : -1;
    const av = valorOrdenacao(a, ordenacao.key);
    const bv = valorOrdenacao(b, ordenacao.key);
    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
    return String(av).localeCompare(String(bv), 'pt-BR', { numeric: true, sensitivity: 'base' }) * dir;
  });

  const totalGeral = rows.reduce((sum, item) => sum + Number(item.valor || 0), 0);
  const totalFiltro = filtradas.reduce((sum, item) => sum + Number(item.valor || 0), 0);

  const porSocioMap = new Map<string, number>();
  filtradas.forEach((item) => {
    const socio = item.socio || 'Outros';
    porSocioMap.set(socio, (porSocioMap.get(socio) || 0) + Number(item.valor || 0));
  });

  const sociosChart = Array.from(porSocioMap.entries())
    .map(([label, value]) => ({
      label,
      value,
      color: SOCIO_COLORS[label],
      note: `${(totalFiltro ? (value / totalFiltro) * 100 : 0).toFixed(1).replace('.', ',')}%`,
    }))
    .sort((a, b) => b.value - a.value);

  const tiposFiltroMap = filtradas.reduce<Map<string, { value: number; count: number }>>((map, item) => {
    const label = normalizeTipo(item.tipo);
    const current = map.get(label) || { value: 0, count: 0 };
    current.value += Number(item.valor || 0);
    current.count += 1;
    map.set(label, current);
    return map;
  }, new Map());

  const rankingTipos = Array.from(tiposFiltroMap.entries())
    .map(([label, info]) => ({
      label,
      value: info.value,
      note: `${info.count} aporte${info.count === 1 ? '' : 's'}`,
      share: `${(((info.value || 0) / (totalFiltro || 1)) * 100).toFixed(1).replace('.', ',')}% do filtro`,
    }))
    .sort((a, b) => b.value - a.value);

  const periodos = filtroAno
    ? Array.from({ length: 12 }, (_, index) => ({
        key: `${filtroAno}-${String(index + 1).padStart(2, '0')}`,
        label: MESES[index],
      }))
    : Array.from(new Set(filtradas.map((item) => monthKey(item.data))))
        .sort((a, b) => a.localeCompare(b))
        .slice(-12)
        .map((key) => ({
          key,
          label: periodLabelFromKey(key, true),
        }));

  const porSocioPeriodoMap = new Map<string, {
    total: number;
    count: number;
    cells: Map<string, { value: number; count: number }>;
  }>();

  filtradas.forEach((item) => {
    const tipo = item.socio || 'Outros';
    const periodo = monthKey(item.data);
    const valor = Number(item.valor || 0);
    const current = porSocioPeriodoMap.get(tipo) || {
      total: 0,
      count: 0,
      cells: new Map<string, { value: number; count: number }>(),
    };
    current.total += valor;
    current.count += 1;
    const cell = current.cells.get(periodo) || { value: 0, count: 0 };
    cell.value += valor;
    cell.count += 1;
    current.cells.set(periodo, cell);
    porSocioPeriodoMap.set(tipo, current);
  });

  const painelMensalTipos = Array.from(porSocioPeriodoMap.entries())
    .sort((a, b) => b[1].total - a[1].total)
    .map(([tipo, info]) => ({
      label: tipo,
      note: `${info.count} aporte${info.count === 1 ? '' : 's'} · ${fmt(info.total)}`,
      cells: periodos.map((periodo) => {
        const cell = info.cells.get(periodo.key) || { value: 0, count: 0 };
        return {
          label: periodo.label,
          value: cell.value,
          displayValue: cell.value > 0 ? fmt(cell.value) : '--',
          note: cell.count > 0 ? `${cell.count} ap.` : '',
        };
      }),
    }));

  const isPhone = viewportMode === 'phone';
  const isTabletPortrait = viewportMode === 'tablet-portrait';
  const isTabletLandscape = viewportMode === 'tablet-landscape';
  const useCardReportLayout = isPhone || isTabletPortrait;
  const pagePadding = isPhone ? 14 : isTabletPortrait || isTabletLandscape ? 18 : 28;
  const topbarPadding = isPhone ? '12px 14px' : isTabletPortrait || isTabletLandscape ? '14px 18px' : '0 28px';
  const topbarActionsWidth = isPhone ? '100%' : undefined;
  const summaryColumns = isPhone ? '1fr' : isTabletPortrait ? 'repeat(2, minmax(0, 1fr))' : 'repeat(auto-fit, minmax(170px, 1fr))';
  const formGridColumns = isPhone ? '1fr' : isTabletPortrait ? 'repeat(2, minmax(0, 1fr))' : isTabletLandscape ? 'repeat(3, minmax(0, 1fr))' : 'repeat(5, minmax(140px, 1fr))';
  const chartColumns = isPhone || isTabletPortrait ? '1fr' : 'minmax(0, 1fr) minmax(0, 1.1fr)';
  const filterControlsColumns = isPhone ? '1fr' : isTabletPortrait ? 'repeat(2, minmax(0, 1fr))' : modo === 'relatorio' ? 'auto auto auto auto auto' : 'auto auto auto auto';
  const useMonthlyCards = isPhone || isTabletPortrait || isTabletLandscape;

  function resetFormState() {
    setForm({ data: today(), socio: 'Bruno', tipo: 'Moto', moto: '', valor: '' });
    setReplicarDespesa(null);
    setReplicarDespesaForm({ categoria: '', observacao: '' });
    setShowReplicarDespesaModal(false);
    setEditingId(null);
    setShowForm(false);
  }

  async function salvar() {
    if (!form.valor) return;
    setSaving(true);
    try {
      const payload = {
        data: form.data,
        socio: form.socio,
        tipo: form.tipo,
        moto: form.moto || null,
        valor: Number(form.valor),
        replicarDespesa: replicarDespesa ? {
          data: form.data,
          detalhes: investimentoTituloParaDespesa(form),
          categoria: replicarDespesa.categoria,
          valor: Number(form.valor),
          observacao: replicarDespesa.observacao || null,
        } : null,
      };

      if (editingId) {
        await api.financeiro.investimentos.update(editingId, payload);
      } else {
        await api.financeiro.investimentos.create(payload);
      }

      resetFormState();
      load();
    } catch (error: any) {
      alert(error.message || 'Erro ao salvar investimento');
    } finally {
      setSaving(false);
    }
  }

  async function limparBase() {
    if (!confirm('Limpar toda a base de investimentos? Essa acao remove os registros atuais para permitir uma reimportacao organizada.')) return;
    setSaving(true);
    try {
      await api.financeiro.investimentos.clear();
      await load();
      alert('Base de investimentos limpa.');
    } catch (error: any) {
      alert(error.message || 'Erro ao limpar a base de investimentos');
    } finally {
      setSaving(false);
    }
  }

  async function excluir(id: number) {
    if (!confirm('Excluir investimento?')) return;
    try {
      await api.financeiro.investimentos.delete(id);
      load();
    } catch (error: any) {
      alert(error.message || 'Erro ao excluir investimento');
    }
  }

  function editar(item: any) {
    const tipoAtual = TIPOS_APORTE.includes(item.tipo) ? item.tipo : 'Operacional';
    setEditingId(Number(item.id));
    setReplicarDespesa(null);
    setReplicarDespesaForm({ categoria: '', observacao: '' });
    setShowReplicarDespesaModal(false);
    setForm({
      data: toInputDate(item.data),
      socio: item.socio || 'Bruno',
      tipo: tipoAtual,
      moto: String(item.moto || ''),
      valor: String(Number(item.valor || 0)),
    });
    setShowForm(true);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  return (
    <>
      <div style={{ minHeight: 64, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: topbarPadding, background: 'var(--white)', borderBottom: '1px solid var(--border)', position: 'sticky', top: 0, zIndex: 50, gap: 12, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontSize: 17, fontWeight: 600, color: 'var(--ink)', letterSpacing: '-0.3px' }}>Investimentos</div>
          <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 2 }}>Aportes por socio</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', width: topbarActionsWidth }}>
          <button
            onClick={() => {
              if (showForm) {
                resetFormState();
                return;
              }
              setShowForm(true);
            }}
            style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '8px 18px', borderRadius: 7, background: 'var(--blue-500)', color: '#fff', border: 'none', fontSize: 13, fontWeight: 500, cursor: 'pointer', flex: isPhone ? '1 1 170px' : undefined }}
          >
            {showForm ? (editingId ? 'Cancelar edicao' : 'Fechar') : '+ Novo investimento'}
          </button>
        </div>
      </div>
      <ViewModeSwitch value={modo} onChange={setModo} />

      <div style={{ padding: pagePadding }}>
        <div style={{ display: 'grid', gridTemplateColumns: summaryColumns, gap: 14, marginBottom: 20 }}>
          <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 10, padding: '16px 18px' }}>
            <div style={{ fontSize: 11, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', letterSpacing: '.6px', textTransform: 'uppercase', marginBottom: 8 }}>Total geral</div>
            <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--blue-500)', letterSpacing: '-0.4px' }}>{fmt(totalGeral)}</div>
          </div>
          <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 10, padding: '16px 18px' }}>
            <div style={{ fontSize: 11, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', letterSpacing: '.6px', textTransform: 'uppercase', marginBottom: 8 }}>Total no filtro</div>
            <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--green)', letterSpacing: '-0.4px' }}>{fmt(totalFiltro)}</div>
          </div>
          <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 10, padding: '16px 18px' }}>
            <div style={{ fontSize: 11, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', letterSpacing: '.6px', textTransform: 'uppercase', marginBottom: 8 }}>Maior investidor</div>
            <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--ink)', letterSpacing: '-0.4px' }}>{sociosChart[0]?.label || '--'}</div>
            <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 6 }}>{sociosChart[0] ? fmt(sociosChart[0].value) : 'Sem dados'}</div>
          </div>
        </div>

        {showForm && (
          <div style={{ background: 'var(--white)', border: '1px solid var(--blue-200)', borderRadius: 10, padding: 20, marginBottom: 20 }}>
            <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 14 }}>{editingId ? 'Editar lancamento' : 'Novo investimento'}</div>
            <div style={{ display: 'grid', gridTemplateColumns: formGridColumns, gap: 10, alignItems: 'end' }}>
              <div>
                <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-muted)', marginBottom: 5 }}>Data</div>
                <input style={inputStyle} type="date" value={form.data} onChange={(e) => setForm((value) => ({ ...value, data: e.target.value }))} />
              </div>
              <div>
                <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-muted)', marginBottom: 5 }}>Socio</div>
                <select style={{ ...inputStyle, cursor: 'pointer' }} value={form.socio} onChange={(e) => setForm((value) => ({ ...value, socio: e.target.value }))}>
                  {SOCIOS.map((socio) => <option key={socio}>{socio}</option>)}
                </select>
              </div>
              <div>
                <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-muted)', marginBottom: 5 }}>Tipo do aporte</div>
                <select style={{ ...inputStyle, cursor: 'pointer' }} value={form.tipo} onChange={(e) => setForm((value) => ({ ...value, tipo: e.target.value }))}>
                  {TIPOS_APORTE.map((tipo) => <option key={tipo}>{tipo}</option>)}
                </select>
              </div>
              <div>
                <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-muted)', marginBottom: 5 }}>Moto / Item (opcional)</div>
                <input style={inputStyle} placeholder="Ex: 3, pallet, guincho..." value={form.moto} onChange={(e) => setForm((value) => ({ ...value, moto: e.target.value }))} />
              </div>
              <div>
                <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-muted)', marginBottom: 5 }}>Valor (R$) *</div>
                <input style={inputStyle} type="number" step="0.01" placeholder="0,00" value={form.valor} onChange={(e) => setForm((value) => ({ ...value, valor: e.target.value }))} />
              </div>
            </div>
            <div style={{ marginTop: 14, border: '1px solid var(--border)', borderRadius: 10, padding: '14px 16px', background: '#fafcff' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: isPhone ? 'stretch' : 'center', flexDirection: isPhone ? 'column' : 'row', gap: 10 }}>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--ink)' }}>Replicar Despesa</div>
                    <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 4 }}>
                      Opcional. Ao salvar o investimento, o ANB tambem cria uma despesa paga com a mesma data de lancamento e quitacao.
                      {editingId ? ' Se voce ja tinha replicado essa despesa ao criar, evite replicar de novo aqui pra nao duplicar.' : ''}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={abrirReplicarDespesa}
                      style={{ padding: '8px 14px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', color: 'var(--ink)', fontSize: 13, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap' }}
                    >
                      {replicarDespesa ? 'Editar despesa replicada' : 'Replicar Despesa'}
                    </button>
                    {replicarDespesa && (
                      <button
                        type="button"
                        onClick={() => setReplicarDespesa(null)}
                        style={{ padding: '8px 14px', borderRadius: 8, border: '1px solid #fecaca', background: '#fff1f2', color: '#b91c1c', fontSize: 13, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap' }}
                      >
                        Remover
                      </button>
                    )}
                  </div>
                </div>
                {replicarDespesa && (
                  <div style={{ marginTop: 12, display: 'grid', gridTemplateColumns: isPhone ? '1fr' : 'repeat(4, minmax(0, 1fr))', gap: 10 }}>
                    <div style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '10px 12px', background: 'var(--white)' }}>
                      <div style={{ fontSize: 10.5, fontFamily: 'Geist Mono, monospace', letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--ink-muted)', marginBottom: 6 }}>Titulo</div>
                      <div style={{ fontSize: 13, color: 'var(--ink)' }}>{investimentoTituloParaDespesa(form)}</div>
                    </div>
                    <div style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '10px 12px', background: 'var(--white)' }}>
                      <div style={{ fontSize: 10.5, fontFamily: 'Geist Mono, monospace', letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--ink-muted)', marginBottom: 6 }}>Categoria</div>
                      <div style={{ fontSize: 13, color: 'var(--ink)' }}>{replicarDespesa.categoria}</div>
                    </div>
                    <div style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '10px 12px', background: 'var(--white)' }}>
                      <div style={{ fontSize: 10.5, fontFamily: 'Geist Mono, monospace', letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--ink-muted)', marginBottom: 6 }}>Data / Quitacao</div>
                      <div style={{ fontSize: 13, color: 'var(--ink)' }}>{new Date(`${form.data}T00:00:00`).toLocaleDateString('pt-BR')}</div>
                    </div>
                    <div style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '10px 12px', background: 'var(--white)' }}>
                      <div style={{ fontSize: 10.5, fontFamily: 'Geist Mono, monospace', letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--ink-muted)', marginBottom: 6 }}>Valor</div>
                      <div style={{ fontSize: 13, color: 'var(--ink)' }}>{form.valor ? fmt(Number(form.valor)) : 'R$ 0,00'}</div>
                    </div>
                  </div>
                )}
              </div>
            <div style={{ display: 'flex', flexDirection: isPhone ? 'column' : 'row', justifyContent: 'flex-end', gap: 10, marginTop: 14 }}>
              <button
                onClick={salvar}
                disabled={saving || !form.valor}
                style={{ padding: '8px 18px', background: 'var(--blue-500)', color: '#fff', border: 'none', borderRadius: 7, fontSize: 13, fontWeight: 500, cursor: 'pointer', whiteSpace: 'nowrap', width: isPhone ? '100%' : undefined }}
              >
                {saving ? 'Salvando...' : editingId ? 'Salvar edicao' : 'Salvar'}
              </button>
              {editingId && (
                <button
                  onClick={resetFormState}
                  type="button"
                  style={{ padding: '8px 18px', background: 'var(--white)', color: 'var(--ink-muted)', border: '1px solid var(--border)', borderRadius: 7, fontSize: 13, fontWeight: 500, cursor: 'pointer', whiteSpace: 'nowrap', width: isPhone ? '100%' : undefined }}
                >
                  Cancelar
                </button>
              )}
            </div>
          </div>
        )}

        <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden', marginBottom: 20 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 18px', borderBottom: '1px solid var(--border)', flexWrap: 'wrap', gap: 10 }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)' }}>
              Visualizacao <span style={{ fontSize: 12, color: 'var(--ink-muted)', fontWeight: 400 }}>- {filtradas.length} registros</span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: filterControlsColumns, gap: 8, width: isPhone ? '100%' : undefined }}>
              {modo === 'relatorio' && (
                <input
                  type="search"
                  style={{ ...inputStyle, width: isPhone ? '100%' : 240, gridColumn: isPhone ? undefined : isTabletPortrait ? '1 / -1' : undefined }}
                  value={busca}
                  onChange={(e) => setBusca(e.target.value)}
                  placeholder="Pesquisar pela descrição..."
                />
              )}
              <select style={{ ...inputStyle, width: isPhone ? '100%' : 'auto', cursor: 'pointer' }} value={filtroAno} onChange={(e) => setFiltroAno(e.target.value)}>
                <option value="">Todos os anos</option>
                {anos.map((ano) => <option key={ano} value={ano}>{ano}</option>)}
              </select>
              <select style={{ ...inputStyle, width: isPhone ? '100%' : 'auto', cursor: 'pointer' }} value={filtroSocio} onChange={(e) => setFiltroSocio(e.target.value)}>
                <option value="">Todos os socios</option>
                {SOCIOS.map((socio) => <option key={socio}>{socio}</option>)}
              </select>
              <select style={{ ...inputStyle, width: isPhone ? '100%' : 'auto', cursor: 'pointer' }} value={filtroTipo} onChange={(e) => setFiltroTipo(e.target.value)}>
                <option value="">Todos os tipos</option>
                {tiposDisponiveis.map((tipo) => <option key={tipo} value={tipo}>{tipo}</option>)}
              </select>
              <select style={{ ...inputStyle, width: isPhone ? '100%' : 'auto', cursor: 'pointer' }} value={filtroPeriodo} onChange={(e) => setFiltroPeriodo(e.target.value)}>
                <option value="">Periodo completo</option>
                <optgroup label="Mes">
                  {MESES.map((mes, index) => (
                    <option key={`mes:${index + 1}`} value={`mes:${index + 1}`}>{mes}</option>
                  ))}
                </optgroup>
                <optgroup label="Trimestre">
                  <option value="tri:1">1º Trimestre (Jan-Mar)</option>
                  <option value="tri:2">2º Trimestre (Abr-Jun)</option>
                  <option value="tri:3">3º Trimestre (Jul-Set)</option>
                  <option value="tri:4">4º Trimestre (Out-Dez)</option>
                </optgroup>
                <optgroup label="Semestre">
                  <option value="sem:1">1º Semestre (Jan-Jun)</option>
                  <option value="sem:2">2º Semestre (Jul-Dez)</option>
                </optgroup>
              </select>
            </div>
          </div>
          {filtroAtivo && sociosChart.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, padding: '10px 18px', background: 'var(--gray-25, #fafafa)' }}>
              <span style={{ fontSize: 11.5, color: 'var(--ink-muted)', alignSelf: 'center' }}>Subtotal no filtro:</span>
              {sociosChart.map((socio) => (
                <span
                  key={socio.label}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 12.5,
                    fontWeight: 600,
                    padding: '4px 10px',
                    borderRadius: 999,
                    background: 'var(--white)',
                    border: '1px solid var(--border)',
                    color: 'var(--ink)',
                  }}
                >
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: socio.color || 'var(--ink-muted)' }} />
                  {socio.label}: {fmt(socio.value)}
                </span>
              ))}
              <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--ink)', alignSelf: 'center', marginLeft: 4 }}>
                Total: {fmt(totalFiltro)}
              </span>
            </div>
          )}
        </div>

        {modo === 'grafico' ? (
          loading ? (
            <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 10, padding: 28, color: 'var(--ink-muted)' }}>Carregando visualizacao...</div>
          ) : (
            <div style={{ display: 'grid', gap: 18 }}>
              <div style={{ display: 'grid', gridTemplateColumns: chartColumns, gap: 18 }}>
                <ChartPanel title="Participacao dos socios" subtitle="Quanto cada socio representa no capital investido." accent="#2563eb">
                  <DonutChart items={sociosChart} totalLabel="Investido" totalDisplay={fmt(totalFiltro)} valueFormatter={fmt} emptyText="Sem investimentos para distribuir." />
                </ChartPanel>
                <ChartPanel title="Tipos de aportes" subtitle="Quantidade, valor e peso de cada tipo padronizado dentro do filtro atual." accent="#16a34a">
                  <HorizontalBarChart items={rankingTipos} valueFormatter={fmt} emptyText="Sem aportes para comparar." />
                </ChartPanel>
              </div>
              <ChartPanel title="Painel mensal dos aportes" subtitle={useMonthlyCards ? 'Resumo por socio e periodo em cards compactos para telas menores.' : 'Matriz compacta com os valores por periodo, agrupada por socio dentro do filtro atual.'} accent="#f59e0b">
                {useMonthlyCards ? (
                  <MonthlyAportesCards rows={painelMensalTipos} viewportMode={viewportMode} />
                ) : (
                  <HeatmapChart rows={painelMensalTipos} rowHeaderLabel="Socio" valueFormatter={fmt} emptyText="Sem periodos para exibir." />
                )}
              </ChartPanel>
            </div>
          )
        ) : (
          <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden' }}>
            {loading ? (
              <div style={{ padding: 28, color: 'var(--ink-muted)', fontSize: 13 }}>Carregando...</div>
            ) : useCardReportLayout ? (
              <div style={{ display: 'grid', gap: 12, padding: isPhone ? 14 : 16 }}>
                {filtradasOrdenadas.length ? (
                  filtradasOrdenadas.map((item) => (
                    <div key={item.id} style={{ border: '1px solid var(--border)', borderRadius: 12, padding: isPhone ? 14 : 16, background: 'var(--white)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
                        <div style={{ fontSize: 12, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)' }}>
                          {new Date(item.data).toLocaleDateString('pt-BR')}
                        </div>
                        <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--blue-500)' }}>
                          {fmt(Number(item.valor || 0))}
                        </div>
                      </div>
                      <div style={{ display: 'grid', gap: 8 }}>
                        <div>
                          <div style={{ fontSize: 11, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', textTransform: 'uppercase', letterSpacing: '.08em' }}>Socio</div>
                          <div style={{ fontSize: 15, fontWeight: 700, color: SOCIO_COLORS[item.socio] || 'var(--ink)', marginTop: 4 }}>{item.socio}</div>
                        </div>
                        <div>
                          <div style={{ fontSize: 11, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', textTransform: 'uppercase', letterSpacing: '.08em' }}>Tipo</div>
                          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)', marginTop: 4 }}>{normalizeTipo(item.tipo)}</div>
                        </div>
                        <div>
                          <div style={{ fontSize: 11, fontFamily: 'Geist Mono, monospace', color: 'var(--ink-muted)', textTransform: 'uppercase', letterSpacing: '.08em' }}>Moto / Item</div>
                          <div style={{ fontSize: 13, color: 'var(--ink-muted)', marginTop: 4, lineHeight: 1.45 }}>{resolveAporteLabel(item.moto, item.tipo, motosMap)}</div>
                        </div>
                      </div>
                      <div style={{ display: 'flex', flexDirection: isPhone ? 'column' : 'row', gap: 8, marginTop: 14 }}>
                        <button onClick={() => editar(item)} style={{ background: 'var(--white)', border: '1px solid var(--border)', cursor: 'pointer', color: 'var(--ink)', fontSize: 13, padding: '10px 12px', borderRadius: 8, fontWeight: 600, width: isPhone ? '100%' : undefined }}>
                          Editar
                        </button>
                        <button onClick={() => excluir(item.id)} style={{ background: '#fef2f2', border: '1px solid #fecaca', cursor: 'pointer', color: '#b91c1c', fontSize: 13, padding: '10px 12px', borderRadius: 8, fontWeight: 600, width: isPhone ? '100%' : undefined }}>
                          Excluir
                        </button>
                      </div>
                    </div>
                  ))
                ) : (
                  <div style={{ padding: '28px 14px', textAlign: 'center', color: 'var(--ink-muted)', fontSize: 13 }}>Nenhum investimento registrado</div>
                )}
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: isTabletLandscape ? 12 : 13 }}>
                  <thead style={{ background: 'var(--gray-50)', borderBottom: '1px solid var(--border)' }}>
                    <tr>
                      {[
                        { label: 'Data', key: 'data' },
                        { label: 'Socio', key: 'socio' },
                        { label: 'Tipo', key: 'tipo' },
                        { label: 'Moto / Item', key: 'moto' },
                        { label: 'Valor', key: 'valor' },
                        { label: 'Acoes', key: '' },
                      ].map(({ label, key }) => (
                        <th
                          key={label}
                          onClick={key ? () => toggleOrdenacao(key) : undefined}
                          style={{
                            padding: '9px 16px',
                            textAlign: label === 'Valor' ? 'right' : 'left',
                            fontFamily: 'Geist Mono, monospace',
                            fontSize: 10,
                            letterSpacing: '.7px',
                            textTransform: 'uppercase',
                            color: 'var(--ink-muted)',
                            fontWeight: 500,
                            cursor: key ? 'pointer' : 'default',
                            userSelect: 'none',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {label}{key ? indicadorOrdenacao(key) : ''}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {filtradasOrdenadas.map((item) => (
                      <tr key={item.id} style={{ borderBottom: '1px solid var(--gray-100)' }}>
                        <td style={{ padding: '9px 16px', fontFamily: 'Geist Mono, monospace', fontSize: 12, color: 'var(--ink-muted)' }}>{new Date(item.data).toLocaleDateString('pt-BR')}</td>
                        <td style={{ padding: '9px 16px' }}>
                          <span style={{ fontWeight: 600, color: SOCIO_COLORS[item.socio] || 'var(--ink)' }}>{item.socio}</span>
                        </td>
                        <td style={{ padding: '9px 16px', color: 'var(--ink)', fontWeight: 600 }}>{normalizeTipo(item.tipo)}</td>
                        <td style={{ padding: '9px 16px', color: 'var(--ink-muted)', fontFamily: 'Geist Mono, monospace', fontSize: 12 }}>{resolveAporteLabel(item.moto, item.tipo, motosMap)}</td>
                        <td style={{ padding: '9px 16px', textAlign: 'right', fontFamily: 'Geist Mono, monospace', fontSize: 13, color: 'var(--blue-500)', fontWeight: 600 }}>{fmt(Number(item.valor || 0))}</td>
                        <td style={{ padding: '9px 10px', width: 124 }}>
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                            <button onClick={() => editar(item)} style={{ background: 'var(--white)', border: '1px solid var(--border)', cursor: 'pointer', color: 'var(--ink)', fontSize: 12, padding: '6px 10px', borderRadius: 7, fontWeight: 600 }} title="Editar">
                              Editar
                            </button>
                            <button onClick={() => excluir(item.id)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--ink-muted)', fontSize: 14, padding: '2px 6px', borderRadius: 4 }} title="Excluir">
                              x
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                    {!filtradas.length && (
                      <tr><td colSpan={6} style={{ padding: '36px 16px', textAlign: 'center', color: 'var(--ink-muted)', fontSize: 13 }}>Nenhum investimento registrado</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
      {showReplicarDespesaModal && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, .46)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 18, zIndex: 200 }}>
          <div style={{ width: '100%', maxWidth: 620, background: 'var(--white)', borderRadius: 14, border: '1px solid var(--border)', boxShadow: '0 22px 50px rgba(15, 23, 42, .18)', overflow: 'hidden' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '18px 22px', borderBottom: '1px solid var(--border)' }}>
              <div>
                <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--ink)' }}>Replicar Despesa</div>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 4 }}>O investimento sera salvo junto com uma despesa paga na mesma data.</div>
              </div>
              <button type="button" onClick={() => setShowReplicarDespesaModal(false)} style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 10, width: 34, height: 34, cursor: 'pointer', color: 'var(--gray-700)' }}>X</button>
            </div>
            <div style={{ padding: 22, display: 'grid', gap: 14 }}>
              <div style={{ display: 'grid', gridTemplateColumns: isPhone ? '1fr' : 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
                <div>
                  <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--ink-muted)', marginBottom: 6 }}>Data da despesa</label>
                  <input style={{ ...inputStyle, background: '#f8fafc' }} value={form.data} readOnly />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--ink-muted)', marginBottom: 6 }}>Valor</label>
                  <input style={{ ...inputStyle, background: '#f8fafc' }} value={form.valor ? fmt(Number(form.valor)) : ''} readOnly />
                </div>
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--ink-muted)', marginBottom: 6 }}>Titulo / detalhes</label>
                <input style={{ ...inputStyle, background: '#f8fafc' }} value={investimentoTituloParaDespesa(form)} readOnly />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--ink-muted)', marginBottom: 6 }}>Categoria da despesa *</label>
                <select
                  style={{ ...inputStyle, cursor: 'pointer' }}
                  value={replicarDespesaForm.categoria}
                  onChange={(e) => setReplicarDespesaForm((value) => ({ ...value, categoria: e.target.value }))}
                >
                  <option value="">Selecione</option>
                  {opcoesCategoria(categoriasDespesa, gruposDespesa, replicarDespesaForm.categoria)}
                </select>
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--ink-muted)', marginBottom: 6 }}>Observacao (opcional)</label>
                <textarea
                  style={{ ...inputStyle, minHeight: 96, resize: 'vertical' }}
                  value={replicarDespesaForm.observacao}
                  onChange={(e) => setReplicarDespesaForm((value) => ({ ...value, observacao: e.target.value }))}
                  placeholder="Se quiser, registre um complemento sobre a despesa replicada."
                />
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, padding: '0 22px 22px', flexWrap: 'wrap' }}>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                A despesa sera criada como paga, com a mesma data de lancamento e quitacao do investimento.
              </div>
              <div style={{ display: 'flex', gap: 10 }}>
                <button type="button" onClick={() => setShowReplicarDespesaModal(false)} style={{ padding: '10px 14px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', color: 'var(--gray-700)', fontWeight: 600, cursor: 'pointer' }}>Cancelar</button>
                <button type="button" onClick={salvarReplicarDespesa} style={{ padding: '10px 14px', borderRadius: 8, border: '1px solid transparent', background: 'var(--blue-500)', color: '#fff', fontWeight: 700, cursor: 'pointer' }}>Salvar despesa replicada</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
