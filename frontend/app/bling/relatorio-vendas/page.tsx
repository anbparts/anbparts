'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { API_BASE } from '@/lib/api-base';
import CanalBadge from '@/components/ui/CanalBadge';
import { gerarTermoRetiradaPdf, cpfValido, formatarCpf } from '@/lib/termo-retirada-pdf';

const API = API_BASE;

const SP_TZ = 'America/Sao_Paulo';

// YYYY-MM-DD no fuso de Sao Paulo. Evita o bug de "virar o dia" as 21h:
// toISOString() usa UTC, e as 21h em SP ja e meia-noite do dia seguinte em UTC.
function spKey(d: Date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: SP_TZ }).format(d);
}

function today() {
  return spKey();
}

function currentYear() {
  return Number(spKey().slice(0, 4));
}

function startOfWeek() {
  const [y, m, d] = spKey().split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d)); // aritmetica de calendario pura, sem fuso
  const day = dt.getUTCDay(); // 0=domingo
  const diff = -day + (day === 0 ? -6 : 1); // volta para a segunda-feira
  dt.setUTCDate(dt.getUTCDate() + diff);
  return dt.toISOString().split('T')[0];
}

function startOfMonth() {
  return `${spKey().slice(0, 7)}-01`;
}

function getYearRange(year: string) {
  return { dataDe: `${year}-01-01`, dataAte: `${year}-12-31` };
}

function roundMoney(v: number) { return Math.round(v * 100) / 100; }

const s: any = {
  topbar: { height: 'var(--topbar-h)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 28px', background: 'var(--white)', borderBottom: '1px solid var(--border)', position: 'sticky' as const, top: 0, zIndex: 50 },
  card: { background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 12, padding: 20, marginBottom: 14 },
  meta: { fontSize: 11, color: 'var(--gray-500)', marginTop: 6, fontFamily: 'JetBrains Mono, monospace', letterSpacing: '0.3px' },
  label: { fontSize: 11, fontWeight: 500, color: 'var(--gray-500)', display: 'block', marginBottom: 4 },
  input: { background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 7, padding: '7px 11px', fontSize: 13, fontFamily: 'Inter, sans-serif', outline: 'none', color: 'var(--gray-800)', width: '100%' },
  btn: { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '8px 18px', borderRadius: 7, fontSize: 13, fontWeight: 500, cursor: 'pointer', border: '1px solid transparent', fontFamily: 'Inter, sans-serif' },
};

type ReportItem = { id: number; idPeca: string; descricao: string; dataVenda: string; pedidoId: string | null; pedidoNum: string; motoId: number | null; moto: string | null; precoML: number; valorTaxas: number; valorFrete: number; valorLiq: number; brinde?: boolean; sucata?: boolean; };
type PedidoGroup = { pedidoNum: string; pedidoId: string | null; nomeCliente: string | null; canal?: string | null; dataVenda: string; quantidadeItens: number; subtotalPrecoML: number; subtotalTaxas: number; subtotalFrete: number; subtotalValorLiq: number; itens: ReportItem[]; };
type TotaisGerais = { totalPedidos: number; totalItens: number; precoML: number; valorTaxas: number; valorFrete: number; valorLiq: number; };
type RelatorioResponse = { ok: boolean; filtros: any; totaisGerais: TotaisGerais; pedidos: PedidoGroup[]; };

function fmtMoney(value: number) { return Number(value || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }); }
function fmtShareOfPriceML(value: number, totalPriceML: number) {
  if (!Number.isFinite(value) || !Number.isFinite(totalPriceML) || totalPriceML <= 0) return '0,00%';
  return `${((value / totalPriceML) * 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
}
function fmtDate(value: string) {
  if (!value) return '-';
  const [year, month, day] = value.split('-');
  if (!year || !month || !day) return value;
  return `${day}/${month}/${year}`;
}

type RelatorioViewportMode = 'phone' | 'tablet-portrait' | 'tablet-landscape' | 'desktop';

// O relatorio pode estar filtrado por ID Peca: os modais trabalham sempre com o pedido inteiro.
function usePedidoCompleto(pedidoInicial: PedidoGroup, setErr: (msg: string) => void) {
  const [pedido, setPedido] = useState(pedidoInicial);
  const [carregandoPedido, setCarregandoPedido] = useState(true);
  useEffect(() => {
    let cancelado = false;
    (async () => {
      try {
        const resp = await fetch(`${API}/bling/relatorio-vendas?pedido=${encodeURIComponent(pedidoInicial.pedidoNum)}`, { credentials: 'include' });
        const data = await resp.json();
        const completo = (data.pedidos || []).find((p: PedidoGroup) => p.pedidoNum === pedidoInicial.pedidoNum);
        if (!completo) throw new Error('Pedido nao encontrado');
        if (!cancelado) setPedido(completo);
      } catch {
        if (!cancelado) setErr('Não foi possível carregar o pedido completo. Feche e tente novamente.');
        return;
      }
      if (!cancelado) setCarregandoPedido(false);
    })();
    return () => { cancelado = true; };
  }, [pedidoInicial.pedidoNum]);
  return { pedido, carregandoPedido };
}

function DevolucaoParcialModal({ pedido: pedidoInicial, onClose, onSaved }: { pedido: PedidoGroup; onClose: () => void; onSaved: () => void }) {
  const [selecionados, setSelecionados] = useState<number[]>([]);
  const [nf, setNf] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const { pedido, carregandoPedido } = usePedidoCompleto(pedidoInicial, setErr);

  const podeDevolver = (item: ReportItem) => !item.brinde && !item.sucata;
  const elegiveis = pedido.itens.filter(podeDevolver);
  const marcados = elegiveis.filter((i) => selecionados.indexOf(i.id) >= 0);
  const totalMarcado = marcados.reduce((s, i) => roundMoney(s + i.precoML), 0);

  function alternar(id: number) {
    setSelecionados((prev) => (prev.indexOf(id) >= 0 ? prev.filter((x) => x !== id) : [...prev, id]));
    setErr('');
  }

  async function confirmar() {
    if (!marcados.length) { setErr('Selecione ao menos um item.'); return; }
    const lista = marcados.map((i) => i.idPeca).join(', ');
    if (!confirm(`Registrar devolução parcial do pedido #${pedido.pedidoNum}?\n\nItens: ${lista}\n\n• A venda desses itens sai do relatório.\n• As peças vão para Pendências > Devoluções (Em revisão).\n• O estoque do Bling é conferido com o do sistema.\n• O pedido NÃO é cancelado no Bling.\n\nEssa ação não é desfeita automaticamente.`)) return;
    setSaving(true);
    setErr('');
    try {
      const resp = await fetch(`${API}/bling/devolucao-parcial`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pedidoNum: pedido.pedidoNum, pecaIds: marcados.map((i) => i.id), nfDevolucao: nf.trim() }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) throw new Error(data.error || `Erro ${resp.status}`);
      alert([
        `Devolução registrada: ${lista}.`,
        'As peças estão em Pendências > Devoluções (Em revisão).',
        data.etiquetasPendentes ? `Etiqueta Detran pendente em ${data.etiquetasPendentes} peça(s).` : '',
        data.ajusteBling ? `Bling: ${data.ajusteBling}` : '',
        data.avisoBling ? `ATENÇÃO: ${data.avisoBling}` : '',
      ].filter(Boolean).join('\n'));
      onSaved();
      onClose();
    } catch (e: any) {
      setErr(e.message || 'Erro ao registrar a devolução');
    }
    setSaving(false);
  }

  const bloqueado = saving || carregandoPedido || !marcados.length;

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(10,10,10,.45)', zIndex: 300, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
      <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 16, width: '100%', maxWidth: 580, maxHeight: '90vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--gray-800)' }}>Devolução Parcial — Pedido #{pedido.pedidoNum}</div>
            <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 2 }}>Marque os itens que voltaram. Os demais continuam vendidos.</div>
          </div>
          <button onClick={onClose} style={{ width: 30, height: 30, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', cursor: 'pointer', fontSize: 16, flexShrink: 0 }}>×</button>
        </div>
        <div style={{ padding: '14px 20px', display: 'grid', gap: 10, overflowY: 'auto' }}>
          {carregandoPedido && !err ? (
            <div style={{ fontSize: 12.5, color: 'var(--gray-500)' }}>Carregando o pedido...</div>
          ) : pedido.itens.map((item) => {
            const pode = podeDevolver(item);
            const marcado = selecionados.indexOf(item.id) >= 0;
            return (
              <label key={item.id} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', border: `1px solid ${marcado ? 'var(--blue-500)' : 'var(--border)'}`, background: marcado ? '#eff6ff' : 'var(--white)', borderRadius: 10, padding: '10px 12px', cursor: pode ? 'pointer' : 'default', opacity: pode ? 1 : 0.55 }}>
                <input type="checkbox" checked={marcado} disabled={!pode || carregandoPedido} onChange={() => alternar(item.id)} style={{ marginTop: 3 }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--blue-500)' }}>{item.idPeca}</span>
                    <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--gray-700)', whiteSpace: 'nowrap' }}>{fmtMoney(item.precoML)}</span>
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--gray-800)' }}>{item.descricao}</div>
                  {!pode && <div style={{ fontSize: 11, color: 'var(--gray-500)', marginTop: 2 }}>{item.brinde ? 'Brinde: não entra na devolução parcial' : 'Sucata: não entra na devolução parcial'}</div>}
                </div>
              </label>
            );
          })}
          <div>
            <label style={{ ...s.label, marginBottom: 6 }}>NF de devolução / entrada (opcional)</label>
            <input style={s.input} value={nf} maxLength={40} onChange={(e) => setNf(e.target.value)} placeholder="Número da nota" />
            <div style={{ fontSize: 11, color: 'var(--gray-400)', marginTop: 4 }}>Se ainda não emitiu, informe depois em Pendências. A peça só é liberada da revisão com a NF.</div>
          </div>
          {marcados.length > 0 && (
            <div style={{ padding: '9px 12px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, fontSize: 12.5, color: '#92400e' }}>
              {marcados.length} item(ns) selecionado(s) — Preço ML: <strong>{fmtMoney(totalMarcado)}</strong>
            </div>
          )}
          {err && <div style={{ fontSize: 12, color: 'var(--red)' }}>! {err}</div>}
        </div>
        <div style={{ padding: '12px 20px 18px', borderTop: '1px solid var(--border)', display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button onClick={onClose} style={{ ...s.btn, background: 'var(--white)', color: 'var(--gray-600)', borderColor: 'var(--border)' }}>Cancelar</button>
          <button onClick={confirmar} disabled={bloqueado} style={{ ...s.btn, background: 'var(--ink)', color: '#fff', opacity: bloqueado ? 0.6 : 1 }}>{saving ? 'Registrando...' : 'Confirmar devolução'}</button>
        </div>
      </div>
    </div>
  );
}

function AjustarValoresModal({ pedido: pedidoInicial, onClose, onSaved }: { pedido: PedidoGroup; onClose: () => void; onSaved: () => void }) {
  const [taxaModo, setTaxaModo] = useState<'valor' | 'pct'>('valor');
  const [taxa, setTaxa] = useState('');
  const [valorVenda, setValorVenda] = useState('');
  const [freteAtualizado, setFreteAtualizado] = useState('');
  const [valorAdicional, setValorAdicional] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const { pedido, carregandoPedido } = usePedidoCompleto(pedidoInicial, setErr);
  const [isPhone, setIsPhone] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const sync = () => setIsPhone(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  const totalPrecoML = pedido.itens.reduce((s, i) => roundMoney(s + i.precoML), 0);
  const freteTotalAtual = pedido.itens.reduce((s, i) => roundMoney(s + i.valorFrete), 0);
  const taxaTotalAtual = pedido.itens.reduce((s, i) => roundMoney(s + i.valorTaxas), 0);
  const liquidoAtual = pedido.itens.reduce((s, i) => roundMoney(s + i.valorLiq), 0);

  let previewNovoFrete: number | null = null;
  if (freteAtualizado !== '') {
    previewNovoFrete = Math.max(0, roundMoney(Number(freteAtualizado) || 0));
  } else if (valorAdicional !== '') {
    previewNovoFrete = roundMoney(freteTotalAtual + Math.max(0, Number(valorAdicional) || 0));
  }

  const previewNovaVenda: number | null = valorVenda !== '' ? Math.max(0, roundMoney(Number(valorVenda) || 0)) : null;
  const vendaBase = previewNovaVenda ?? totalPrecoML;

  let previewNovaTaxa: number | null = null;
  if (taxa !== '') {
    const n = Math.max(0, Number(taxa) || 0);
    previewNovaTaxa = taxaModo === 'valor' ? roundMoney(n) : roundMoney(vendaBase * n / 100);
  }

  const temAjuste = previewNovaVenda !== null || previewNovoFrete !== null || previewNovaTaxa !== null;
  const previewLiquido = roundMoney(vendaBase - (previewNovaTaxa ?? taxaTotalAtual) - (previewNovoFrete ?? freteTotalAtual));
  const pctDoPreco = (v: number) => fmtShareOfPriceML(v, totalPrecoML);

  function trocarModoTaxa(modo: 'valor' | 'pct') {
    if (modo === taxaModo) return;
    setTaxaModo(modo);
    setTaxa('');
  }

  async function salvar() {
    if (!temAjuste) {
      setErr('Informe o valor da venda, a taxa ou o frete.');
      return;
    }
    if (previewNovaVenda !== null && previewNovaVenda <= 0) {
      setErr('O valor da venda deve ser maior que zero.');
      return;
    }
    if ((previewNovaTaxa ?? taxaTotalAtual) > vendaBase) {
      setErr('A taxa não pode ser maior que o valor da venda.');
      return;
    }
    setSaving(true);
    setErr('');
    try {
      const body: any = { pedidoNum: pedido.pedidoNum };
      if (valorVenda !== '') body.valorVenda = Number(valorVenda);
      if (taxa !== '') body[taxaModo === 'valor' ? 'taxaValor' : 'taxaPct'] = Number(taxa);
      if (freteAtualizado !== '') body.freteAtualizado = Number(freteAtualizado);
      else if (valorAdicional !== '') body.valorAdicional = Number(valorAdicional);

      const resp = await fetch(`${API}/bling/ajustar-valores-pedido`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await resp.json();
      if (!data.ok) throw new Error(data.error || 'Erro ao ajustar valores');
      onSaved();
      onClose();
    } catch (e: any) {
      setErr(e.message || 'Erro ao salvar');
    }
    setSaving(false);
  }

  const secao: any = { fontSize: 11, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '0.7px', marginBottom: 10 };
  const toggle = (modo: 'valor' | 'pct', texto: string) => (
    <button type="button" onClick={() => trocarModoTaxa(modo)} style={{ padding: '7px 16px', fontSize: 13, fontWeight: 600, cursor: 'pointer', border: 'none', background: taxaModo === modo ? 'var(--blue-500)' : 'var(--white)', color: taxaModo === modo ? '#fff' : 'var(--gray-600)' }}>{texto}</button>
  );

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(10,10,10,.45)', zIndex: 300, display: 'flex', alignItems: isPhone ? 'stretch' : 'center', justifyContent: 'center', padding: isPhone ? 0 : 24, backdropFilter: 'blur(2px)' }}>
      <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: isPhone ? 0 : 16, width: '100%', maxWidth: isPhone ? undefined : 660, maxHeight: isPhone ? '100dvh' : '90vh', minHeight: isPhone ? '100dvh' : undefined, display: 'flex', flexDirection: 'column', boxShadow: '0 12px 32px rgba(0,0,0,.12)', overflow: 'hidden' }}>

        {/* Header */}
        <div style={{ padding: isPhone ? '16px 14px 12px' : '18px 22px 14px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexShrink: 0 }}>
          <div>
            <div style={{ fontSize: isPhone ? 15 : 16, fontWeight: 700, color: 'var(--gray-800)' }}>Ajustar Valores — Pedido #{pedido.pedidoNum}</div>
            <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 2 }}>Taxa atual: <strong>{fmtMoney(taxaTotalAtual)}</strong> ({pctDoPreco(taxaTotalAtual)}) · Frete atual: <strong>{fmtMoney(freteTotalAtual)}</strong></div>
          </div>
          <button onClick={onClose} style={{ width: 30, height: 30, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', cursor: 'pointer', fontSize: 16, flexShrink: 0 }}>×</button>
        </div>

        {/* Scrollable body */}
        <div style={{ flex: 1, overflowY: 'auto' }}>

          {/* Itens */}
          <div style={{ padding: isPhone ? '12px 14px' : '16px 22px', borderBottom: '1px solid var(--border)' }}>
            <div style={{ fontSize: 11, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '0.7px', marginBottom: 10 }}>Itens do pedido</div>

            {isPhone ? (
              /* Cards no mobile */
              <div style={{ display: 'grid', gap: 8 }}>
                {pedido.itens.map((item) => (
                  <div key={item.id} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '10px 12px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 4 }}>
                      <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--blue-500)' }}>{item.idPeca}</span>
                                          </div>
                    <div style={{ fontSize: 12, color: 'var(--gray-600)', lineHeight: 1.4, marginBottom: 4 }}>{item.descricao}</div>
                    <div style={{ fontSize: 11, color: 'var(--gray-400)' }}>Preço ML: {fmtMoney(item.precoML)} · Taxa: {fmtMoney(item.valorTaxas)} · Frete: {fmtMoney(item.valorFrete)}</div>
                  </div>
                ))}
                <div style={{ padding: '8px 12px', background: 'var(--gray-50)', borderRadius: 8, border: '1px solid var(--border)', fontSize: 12, fontWeight: 700, color: 'var(--gray-700)' }}>
                  <div>Total do Pedido</div>
                  <div style={{ marginTop: 3, fontSize: 11 }}>Preço ML: {fmtMoney(totalPrecoML)} · Taxa: {fmtMoney(taxaTotalAtual)} · Frete: {fmtMoney(freteTotalAtual)}</div>
                </div>
              </div>
            ) : (
              /* Tabela no desktop */
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                <thead>
                  <tr style={{ background: 'var(--gray-50)', borderBottom: '1px solid var(--border)' }}>
                    {['ID Peça', 'Descrição', 'Preço ML', 'Taxa atual', 'Frete atual'].map((h) => (
                      <th key={h} style={{ padding: '7px 10px', textAlign: 'left', fontWeight: 600, color: 'var(--gray-600)', whiteSpace: 'nowrap' }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {pedido.itens.map((item) => (
                    <tr key={item.id} style={{ borderBottom: '1px solid var(--border)' }}>
                      <td style={{ padding: '7px 10px', color: 'var(--blue-500)', fontWeight: 600, whiteSpace: 'nowrap' }}>{item.idPeca}{item.brinde && <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 800, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 999, padding: '1px 7px' }}>BRINDE</span>}</td>
                      <td style={{ padding: '7px 10px', color: 'var(--gray-700)' }}>{item.descricao}</td>
                      <td style={{ padding: '7px 10px', whiteSpace: 'nowrap' }}>{fmtMoney(item.precoML)}</td>
                      <td style={{ padding: '7px 10px', whiteSpace: 'nowrap', color: 'var(--gray-700)' }}>{fmtMoney(item.valorTaxas)}</td>
                      <td style={{ padding: '7px 10px', whiteSpace: 'nowrap', color: 'var(--gray-700)' }}>{fmtMoney(item.valorFrete)}</td>
                    </tr>
                  ))}
                  <tr style={{ background: 'var(--gray-50)' }}>
                    <td colSpan={2} style={{ padding: '8px 10px', fontWeight: 700, fontSize: 12, color: 'var(--gray-700)' }}>Total do Pedido</td>
                    <td style={{ padding: '8px 10px', fontWeight: 700, color: 'var(--gray-700)', whiteSpace: 'nowrap' }}>{fmtMoney(totalPrecoML)}</td>
                    <td style={{ padding: '8px 10px', fontWeight: 700, color: 'var(--gray-700)', whiteSpace: 'nowrap' }}>{fmtMoney(taxaTotalAtual)}</td>
                    <td style={{ padding: '8px 10px', fontWeight: 700, color: 'var(--gray-700)', whiteSpace: 'nowrap' }}>{fmtMoney(freteTotalAtual)}</td>
                  </tr>
                </tbody>
              </table>
            )}
          </div>

          {/* Campos de ajuste */}
          <div style={{ padding: isPhone ? '14px' : '16px 22px' }}>
            <div style={secao}>Valor da venda</div>
            <input
              style={{ ...s.input, maxWidth: isPhone ? undefined : 220 }}
              type="number" step="0.01" min="0"
              placeholder={`Atual: ${totalPrecoML.toFixed(2)}`}
              value={valorVenda}
              onChange={(e) => setValorVenda(e.target.value)}
            />
            <div style={{ fontSize: 11, color: 'var(--gray-400)', marginTop: 4 }}>
              {previewNovaVenda === null
                ? 'Valor total do pedido, já com o desconto (substitui o Preço ML atual).'
                : `De ${fmtMoney(totalPrecoML)} para ${fmtMoney(previewNovaVenda)} (diferença ${fmtMoney(roundMoney(previewNovaVenda - totalPrecoML))})`}
            </div>

            <div style={{ ...secao, marginTop: 18 }}>Taxa da venda</div>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              <div style={{ display: 'inline-flex', border: '1px solid var(--border)', borderRadius: 7, overflow: 'hidden', flexShrink: 0 }}>
                {toggle('valor', 'R$')}
                {toggle('pct', '%')}
              </div>
              <input
                style={{ ...s.input, maxWidth: isPhone ? undefined : 220 }}
                type="number" step="0.01" min="0" max={taxaModo === 'pct' ? 100 : undefined}
                placeholder={taxaModo === 'valor' ? 'Ex: 42.50' : 'Ex: 16.5'}
                value={taxa}
                onChange={(e) => setTaxa(e.target.value)}
              />
            </div>
            <div style={{ fontSize: 11, color: 'var(--gray-400)', marginTop: 4 }}>
              {previewNovaTaxa === null
                ? 'Taxa total do pedido (substitui a atual). O % é calculado sobre o valor da venda.'
                : taxaModo === 'valor'
                  ? `Equivale a ${fmtShareOfPriceML(previewNovaTaxa, vendaBase)} do valor da venda (${fmtMoney(vendaBase)})`
                  : `Equivale a ${fmtMoney(previewNovaTaxa)} sobre o valor da venda (${fmtMoney(vendaBase)})`}
            </div>

            <div style={{ ...secao, marginTop: 18 }}>Frete</div>
            <div style={{ display: 'grid', gridTemplateColumns: isPhone ? '1fr' : '1fr 1fr', gap: isPhone ? 12 : 14 }}>
              <div>
                <label style={{ ...s.label, marginBottom: 6 }}>Frete Atualizado (R$)</label>
                <input
                  style={{ ...s.input }}
                  type="number" step="0.01" min="0"
                  placeholder="Ex: 35.00"
                  value={freteAtualizado}
                  onChange={(e) => { setFreteAtualizado(e.target.value); setValorAdicional(''); }}
                />
                <div style={{ fontSize: 11, color: 'var(--gray-400)', marginTop: 4 }}>Distribui o novo valor total proporcionalmente</div>
              </div>
              <div>
                <label style={{ ...s.label, marginBottom: 6 }}>Valor Adicional de Frete (R$)</label>
                <input
                  style={{ ...s.input }}
                  type="number" step="0.01" min="0"
                  placeholder="Ex: 5.00"
                  value={valorAdicional}
                  onChange={(e) => { setValorAdicional(e.target.value); setFreteAtualizado(''); }}
                />
                <div style={{ fontSize: 11, color: 'var(--gray-400)', marginTop: 4 }}>Soma ao frete atual e redistribui</div>
              </div>
            </div>

            {temAjuste && (
              <div style={{ marginTop: 14, padding: '10px 14px', background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 8, fontSize: 13, color: '#2563eb', display: 'grid', gap: 3 }}>
                {previewNovaVenda !== null && (
                  <div>Novo valor da venda: <strong>{fmtMoney(previewNovaVenda)}</strong> (era {fmtMoney(totalPrecoML)})</div>
                )}
                {previewNovaTaxa !== null && (
                  <div>Nova taxa total: <strong>{fmtMoney(previewNovaTaxa)}</strong> — {fmtShareOfPriceML(previewNovaTaxa, vendaBase)} (era {fmtMoney(taxaTotalAtual)})</div>
                )}
                {previewNovoFrete !== null && (
                  <div>Novo frete total: <strong>{fmtMoney(previewNovoFrete)}</strong> (era {fmtMoney(freteTotalAtual)})</div>
                )}
                <div>Valor líquido do pedido: <strong>{fmtMoney(previewLiquido)}</strong> (era {fmtMoney(liquidoAtual)})</div>
              </div>
            )}

            {err && <div style={{ marginTop: 10, fontSize: 12, color: 'var(--red)' }}>! {err}</div>}
          </div>
        </div>

        {/* Footer */}
        <div style={{ padding: isPhone ? '14px' : '14px 22px 20px', display: 'flex', gap: 8, justifyContent: 'flex-end', borderTop: '1px solid var(--border)', flexDirection: isPhone ? 'column-reverse' : 'row', flexShrink: 0 }}>
          <button onClick={onClose} style={{ ...s.btn, background: 'var(--white)', color: 'var(--gray-600)', borderColor: 'var(--border)', width: isPhone ? '100%' : undefined, justifyContent: 'center' }}>Cancelar</button>
          <button onClick={salvar} disabled={saving || carregandoPedido} style={{ ...s.btn, background: 'var(--ink)', color: '#fff', opacity: saving || carregandoPedido ? 0.7 : 1, width: isPhone ? '100%' : undefined, justifyContent: 'center' }}>
            {saving ? 'Salvando...' : 'Confirmar Ajuste'}
          </button>
        </div>
      </div>
    </div>
  );
}

type PecaBrindeOpcao = { id: number; idPeca: string; descricao: string; localizacao: string | null; moto: string | null };

function AdicionarBrindeModal({ pedido, onClose, onSaved }: { pedido: PedidoGroup; onClose: () => void; onSaved: () => void }) {
  const [busca, setBusca] = useState('');
  const [opcoes, setOpcoes] = useState<PecaBrindeOpcao[]>([]);
  const [carregando, setCarregando] = useState(false);
  const [selecionada, setSelecionada] = useState<PecaBrindeOpcao | null>(null);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  // Busca no estoque (so pecas realmente disponiveis), com pequena espera enquanto digita.
  useEffect(() => {
    let cancelado = false;
    setCarregando(true);
    const timer = setTimeout(async () => {
      try {
        const resp = await fetch(`${API}/brinde/pecas?busca=${encodeURIComponent(busca.trim())}&limite=15`, { credentials: 'include' });
        const data = await resp.json();
        if (!cancelado) setOpcoes(Array.isArray(data.pecas) ? data.pecas : []);
      } catch { if (!cancelado) setOpcoes([]); }
      if (!cancelado) setCarregando(false);
    }, 300);
    return () => { cancelado = true; clearTimeout(timer); };
  }, [busca]);

  async function confirmar() {
    if (!selecionada) { setErr('Escolha a peça que será enviada de brinde.'); return; }
    if (!pedido.pedidoId) { setErr('Este pedido não tem o ID do Bling no sistema.'); return; }
    if (!confirm(`Adicionar ${selecionada.idPeca} como brinde no pedido #${pedido.pedidoNum}?\n\n• Dá baixa de 1 unidade no estoque do Bling.\n• A peça vira VENDIDA no sistema, com valores zerados (não entra nos relatórios de venda).\n• Ela aparece no relatório de separação deste pedido.\n\nEssa ação não é desfeita automaticamente.`)) return;
    setSaving(true);
    setErr('');
    try {
      const resp = await fetch(`${API}/brinde/adicionar`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pedidoId: pedido.pedidoId, pecaId: selecionada.id }) });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || 'Erro ao adicionar o brinde');
      onSaved();
      onClose();
    } catch (e: any) {
      setErr(e.message || 'Erro ao salvar');
    }
    setSaving(false);
  }

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(10,10,10,.45)', zIndex: 300, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }} onClick={onClose}>
      <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 16, width: '100%', maxWidth: 560, maxHeight: '90vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--gray-800)' }}>Adicionar Brinde — Pedido #{pedido.pedidoNum}</div>
            <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 2 }}>Escolha a peça do estoque que vai junto, sem cobrança.</div>
          </div>
          <button onClick={onClose} style={{ width: 30, height: 30, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', cursor: 'pointer', fontSize: 16 }}>×</button>
        </div>
        <div style={{ padding: '14px 20px', display: 'grid', gap: 10, overflowY: 'auto' }}>
          <input style={s.input} autoFocus placeholder="Digite o código ou parte do nome (ex: BM03_0044, parafuso)" value={busca} onChange={(e) => { setBusca(e.target.value); setSelecionada(null); }} />
          <div style={{ border: '1px solid var(--border)', borderRadius: 10, maxHeight: 280, overflowY: 'auto' }}>
            {carregando ? (
              <div style={{ padding: 14, fontSize: 12.5, color: 'var(--gray-500)' }}>Buscando no estoque...</div>
            ) : !opcoes.length ? (
              <div style={{ padding: 14, fontSize: 12.5, color: 'var(--gray-500)' }}>Nenhuma peça disponível encontrada.</div>
            ) : opcoes.map((p) => {
              const ativa = selecionada?.id === p.id;
              return (
                <div key={p.id} onClick={() => setSelecionada(p)} style={{ padding: '9px 12px', cursor: 'pointer', borderBottom: '1px solid var(--gray-100)', background: ativa ? '#eff6ff' : 'var(--white)', display: 'grid', gap: 2 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--blue-500)' }}>{ativa ? '● ' : '○ '}{p.idPeca}</div>
                  <div style={{ fontSize: 12.5, color: 'var(--gray-800)' }}>{p.descricao}</div>
                  <div style={{ fontSize: 11, color: 'var(--gray-500)' }}>{p.moto || '—'}{p.localizacao ? ` · ${p.localizacao}` : ''}</div>
                </div>
              );
            })}
          </div>
          {selecionada && (
            <div style={{ padding: '9px 12px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, fontSize: 12.5, color: '#92400e' }}>
              Será enviada de brinde: <strong>{selecionada.idPeca}</strong> — {selecionada.descricao}
            </div>
          )}
          {err && <div style={{ fontSize: 12, color: 'var(--red)' }}>! {err}</div>}
        </div>
        <div style={{ padding: '12px 20px 18px', borderTop: '1px solid var(--border)', display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button onClick={onClose} style={{ ...s.btn, background: 'var(--white)', color: 'var(--gray-600)', borderColor: 'var(--border)' }}>Cancelar</button>
          <button onClick={confirmar} disabled={saving || !selecionada} style={{ ...s.btn, background: 'var(--ink)', color: '#fff', opacity: saving || !selecionada ? 0.6 : 1 }}>{saving ? 'Adicionando...' : 'Adicionar brinde'}</button>
        </div>
      </div>
    </div>
  );
}

function TermoRetiradaModal({ pedido, onClose }: { pedido: PedidoGroup; onClose: () => void }) {
  const [modo, setModo] = useState<'comprador' | 'terceiro'>('comprador');
  const [plataforma, setPlataforma] = useState('Mercado Livre');
  const [terceiroNome, setTerceiroNome] = useState('');
  const [terceiroCpf, setTerceiroCpf] = useState('');
  const [autorizacaoData, setAutorizacaoData] = useState(spKey());
  const [print, setPrint] = useState('');
  const [printNome, setPrintNome] = useState('');
  const [gerando, setGerando] = useState(false);
  const [err, setErr] = useState('');

  function escolherPrint(file?: File | null) {
    if (!file) { setPrint(''); setPrintNome(''); return; }
    if (!/^image\/(png|jpe?g)$/i.test(file.type)) { setErr('O print da autorização precisa ser uma imagem PNG ou JPG.'); return; }
    const fr = new FileReader();
    fr.onload = () => { setPrint(String(fr.result)); setPrintNome(file.name); setErr(''); };
    fr.readAsDataURL(file);
  }

  async function gerar() {
    setErr('');
    if (!pedido.pedidoId) { setErr('Este pedido não tem o ID do Bling no sistema.'); return; }
    if (modo === 'terceiro') {
      if (terceiroNome.trim().split(/\s+/).length < 2) { setErr('Informe o nome completo da pessoa autorizada a retirar.'); return; }
      if (!cpfValido(terceiroCpf)) { setErr('O CPF da pessoa autorizada é inválido. Confira os 11 dígitos.'); return; }
    }
    setGerando(true);
    try {
      const [rd, re] = await Promise.all([
        fetch(`${API}/termo-retirada/dados?pedidoId=${encodeURIComponent(pedido.pedidoId)}`, { credentials: 'include' }),
        fetch(`${API}/empresa`, { credentials: 'include' }),
      ]);
      const dados = await rd.json();
      if (!rd.ok || !dados.ok) throw new Error(dados.error || 'Erro ao carregar os dados do pedido');
      const empresa = await re.json().catch(() => ({}));
      await gerarTermoRetiradaPdf(dados, empresa, {
        modo, plataforma,
        terceiroNome: terceiroNome.trim(), terceiroCpf,
        autorizacaoData, autorizacaoPrint: modo === 'terceiro' ? print : '',
      });
      onClose();
    } catch (e: any) {
      setErr(e.message || 'Erro ao gerar o termo');
    }
    setGerando(false);
  }

  const opcao = (valor: 'comprador' | 'terceiro', titulo: string, texto: string) => (
    <div onClick={() => setModo(valor)} style={{ border: `2px solid ${modo === valor ? 'var(--blue-500)' : 'var(--border)'}`, background: modo === valor ? '#eff6ff' : 'var(--white)', borderRadius: 10, padding: '10px 14px', cursor: 'pointer' }}>
      <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--gray-800)' }}>{modo === valor ? '● ' : '○ '}{titulo}</div>
      <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 2 }}>{texto}</div>
    </div>
  );

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(10,10,10,.45)', zIndex: 300, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }} onClick={onClose}>
      <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 16, width: '100%', maxWidth: 560, maxHeight: '90vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--gray-800)' }}>Termo de Retirada — Pedido #{pedido.pedidoNum}</div>
            <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 2 }}>O PDF é salvo na pasta Downloads.</div>
          </div>
          <button onClick={onClose} style={{ width: 30, height: 30, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', cursor: 'pointer', fontSize: 16 }}>×</button>
        </div>
        <div style={{ padding: '14px 20px', display: 'grid', gap: 12, overflowY: 'auto' }}>
          {opcao('comprador', 'Retirada pelo comprador', `${pedido.nomeCliente || 'O próprio comprador'} retira pessoalmente.`)}
          {opcao('terceiro', 'Retirada por terceiro', 'Outra pessoa, autorizada pelo comprador, retira.')}

          <div>
            <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--gray-500)', textTransform: 'uppercase', marginBottom: 5 }}>Plataforma da venda</div>
            <select style={{ ...s.input, cursor: 'pointer' }} value={plataforma} onChange={(e) => setPlataforma(e.target.value)}>
              {['Mercado Livre', 'Shopee', 'Magalu', 'Nuvemshop'].map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </div>

          {modo === 'terceiro' && (
            <div style={{ display: 'grid', gap: 10, padding: 12, border: '1px solid var(--border)', borderRadius: 10, background: 'var(--gray-50)' }}>
              <div>
                <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--gray-500)', textTransform: 'uppercase', marginBottom: 5 }}>Nome completo de quem vai retirar</div>
                <input style={s.input} value={terceiroNome} onChange={(e) => setTerceiroNome(e.target.value)} placeholder="Ex.: Diego Costa das Neves" />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div>
                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--gray-500)', textTransform: 'uppercase', marginBottom: 5 }}>CPF</div>
                  <input style={s.input} value={terceiroCpf} onChange={(e) => setTerceiroCpf(formatarCpf(e.target.value.replace(/\D/g, '').slice(0, 11)))} placeholder="000.000.000-00" inputMode="numeric" />
                </div>
                <div>
                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--gray-500)', textTransform: 'uppercase', marginBottom: 5 }}>Autorização recebida em</div>
                  <input style={s.input} type="date" value={autorizacaoData} onChange={(e) => setAutorizacaoData(e.target.value)} />
                </div>
              </div>
              <div>
                <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--gray-500)', textTransform: 'uppercase', marginBottom: 5 }}>Print da conversa com a autorização (opcional)</div>
                <input type="file" accept="image/png,image/jpeg" onChange={(e) => escolherPrint(e.target.files?.[0])} style={{ fontSize: 12 }} />
                <div style={{ fontSize: 11.5, color: 'var(--gray-500)', marginTop: 4 }}>{printNome ? `Será anexado ao termo: ${printNome}` : 'Se anexar, o print vai como Anexo I do PDF.'}</div>
              </div>
            </div>
          )}
          {err && <div style={{ fontSize: 12, color: 'var(--red)' }}>! {err}</div>}
        </div>
        <div style={{ padding: '12px 20px 18px', borderTop: '1px solid var(--border)', display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button onClick={onClose} style={{ ...s.btn, background: 'var(--white)', color: 'var(--gray-600)', borderColor: 'var(--border)' }}>Cancelar</button>
          <button onClick={gerar} disabled={gerando} style={{ ...s.btn, background: 'var(--ink)', color: '#fff', opacity: gerando ? 0.6 : 1 }}>{gerando ? 'Gerando...' : 'Gerar PDF'}</button>
        </div>
      </div>
    </div>
  );
}

export default function RelatorioVendasPage() {
  const [viewportMode, setViewportMode] = useState<RelatorioViewportMode>('desktop');
  const [dataDe, setDataDe] = useState(today());
  const [dataAte, setDataAte] = useState(today());
  const [anoSelecionado, setAnoSelecionado] = useState('');
  const [pedido, setPedido] = useState('');
  const [idPeca, setIdPeca] = useState('');
  const [buscando, setBuscando] = useState(false);
  const [buscou, setBuscou] = useState(false);
  const [relatorio, setRelatorio] = useState<RelatorioResponse | null>(null);
  const [ajustarValoresPedido, setAjustarValoresPedido] = useState<PedidoGroup | null>(null);
  const [brindePedido, setBrindePedido] = useState<PedidoGroup | null>(null);
  const [devolucaoPedido, setDevolucaoPedido] = useState<PedidoGroup | null>(null);
  const [termoPedido, setTermoPedido] = useState<PedidoGroup | null>(null);
  const [statusReceb, setStatusReceb] = useState<Record<string, string>>({});
  const [marcandoReceb, setMarcandoReceb] = useState('');

  const anosDisponiveis = Array.from({ length: 11 }, (_, index) => String(currentYear() - index));

  async function buscarRelatorio() {
    setBuscando(true);
    try {
      const params = new URLSearchParams();
      if (dataDe) params.set('dataDe', dataDe);
      if (dataAte) params.set('dataAte', dataAte);
      if (pedido.trim()) params.set('pedido', pedido.trim());
      if (idPeca.trim()) params.set('idPeca', idPeca.trim().toUpperCase());

      const response = await fetch(`${API}/bling/relatorio-vendas?${params.toString()}`, { credentials: 'include' });
      const data = await response.json();
      if (!response.ok || !data.ok) { alert(data.error || 'Erro ao consultar relatorio'); return; }
      setRelatorio(data);
      setBuscou(true);
      carregarStatusReceb(data.pedidos || []);
    } catch (e: any) { alert(`Erro: ${e.message}`); }
    setBuscando(false);
  }

  async function carregarStatusReceb(lista: PedidoGroup[]) {
    const nums = lista.map((p) => p.pedidoNum).filter(Boolean);
    if (!nums.length) { setStatusReceb({}); return; }
    try {
      const resp = await fetch(`${API}/pendencias/status?pedidos=${encodeURIComponent(nums.join(','))}`, { credentials: 'include' });
      const d = await resp.json();
      if (resp.ok && d.ok) setStatusReceb(d.status || {});
    } catch { /* botao segue sem o estado */ }
  }

  // Marca o pedido como pendente de recebimento (ou tira a marcacao se ja estava pendente)
  async function alternarPendenteReceb(p: PedidoGroup) {
    const atual = statusReceb[p.pedidoNum];
    if (atual === 'pendente' && !confirm(`Tirar o pedido #${p.pedidoNum} da lista de Pendente Recebimento?`)) return;
    setMarcandoReceb(p.pedidoNum);
    try {
      const resp = await fetch(`${API}/pendencias/${atual === 'pendente' ? 'desmarcar' : 'marcar'}`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pedidoNum: p.pedidoNum, pedidoId: p.pedidoId, nomeCliente: p.nomeCliente }),
      });
      const d = await resp.json().catch(() => ({}));
      if (!resp.ok || d.ok === false) throw new Error(d.error || `Erro ${resp.status}`);
      setStatusReceb((prev) => { const n = { ...prev }; if (atual === 'pendente') delete n[p.pedidoNum]; else n[p.pedidoNum] = 'pendente'; return n; });
    } catch (e: any) { alert(`Erro: ${e?.message || e}`); }
    setMarcandoReceb('');
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); if (!buscando) buscarRelatorio(); }

  function limparFiltros() {
    const cur = today(); setDataDe(cur); setDataAte(cur); setAnoSelecionado(''); setPedido(''); setIdPeca(''); setRelatorio(null); setBuscou(false);
  }

  function handleAnoChange(value: string) {
    setAnoSelecionado(value);
    if (!value) return;
    const range = getYearRange(value); setDataDe(range.dataDe); setDataAte(range.dataAte);
  }

  function applyQuickFilter(tipo: 'semana' | 'mes') {
    setAnoSelecionado('');
    if (tipo === 'semana') { setDataDe(startOfWeek()); setDataAte(today()); }
    else { setDataDe(startOfMonth()); setDataAte(today()); }
  }

  useEffect(() => { buscarRelatorio(); }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const phoneMedia = window.matchMedia('(max-width: 767px)');
    const tabletPortraitMedia = window.matchMedia('(pointer: coarse) and (min-width: 768px) and (max-width: 1024px) and (orientation: portrait)');
    const tabletLandscapeMedia = window.matchMedia('(pointer: coarse) and (min-width: 900px) and (max-width: 1600px) and (orientation: landscape)');
    const syncViewportMode = () => {
      if (phoneMedia.matches) { setViewportMode('phone'); return; }
      if (tabletPortraitMedia.matches) { setViewportMode('tablet-portrait'); return; }
      if (tabletLandscapeMedia.matches) { setViewportMode('tablet-landscape'); return; }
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

  const totais = relatorio?.totaisGerais || { totalPedidos: 0, totalItens: 0, precoML: 0, valorTaxas: 0, valorFrete: 0, valorLiq: 0 };
  const isPhone = viewportMode === 'phone';
  const isTabletPortrait = viewportMode === 'tablet-portrait';
  const isTabletLandscape = viewportMode === 'tablet-landscape';
  const useMobileReportLayout = isPhone || isTabletPortrait;
  const pagePadding = isPhone ? 14 : isTabletPortrait ? 18 : 28;
  const filterGridColumns = isPhone ? '1fr' : isTabletPortrait ? 'repeat(2, minmax(0, 1fr))' : 'repeat(auto-fit, minmax(180px, 1fr))';
  const summaryGridColumns = isPhone ? 'repeat(2, minmax(0, 1fr))' : isTabletPortrait ? 'repeat(3, minmax(0, 1fr))' : 'repeat(auto-fit, minmax(170px, 1fr))';

  return (
    <>
      <div style={s.topbar}>
        <div>
          <div style={{ fontSize: 17, fontWeight: 600, color: 'var(--gray-800)', letterSpacing: '-0.3px' }}>Relatorio de Vendas</div>
          <div style={{ fontSize: 12, color: 'var(--gray-400)', marginTop: 2 }}>Consulte as vendas registradas no sistema com totais por pedido Bling.</div>
        </div>
        {buscou && relatorio && (
          <div style={{ display: 'flex', gap: 12, fontSize: 13, flexWrap: 'wrap', justifyContent: isPhone ? 'flex-start' : 'flex-end', maxWidth: isPhone ? 180 : undefined }}>
            <span>{totais.totalPedidos} pedidos</span>
            <span>{totais.totalItens} itens</span>
            <span style={{ color: 'var(--green)' }}>{fmtMoney(totais.valorLiq)} liquido</span>
          </div>
        )}
      </div>

      <div style={{ padding: pagePadding }}>
        <form style={s.card} onSubmit={handleSubmit}>
          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--gray-800)', marginBottom: 14 }}>Filtros do relatorio</div>
          <div style={{ display: 'grid', gridTemplateColumns: filterGridColumns, gap: 12, marginBottom: 12 }}>
            <div>
              <label style={s.label}>Ano</label>
              <select style={s.input} value={anoSelecionado} onChange={(e) => handleAnoChange(e.target.value)}>
                <option value="">Selecionar ano</option>
                {anosDisponiveis.map((ano) => <option key={ano} value={ano}>{ano}</option>)}
              </select>
            </div>
            <div>
              <label style={s.label}>Data da venda - de</label>
              <input style={s.input} type="date" value={dataDe} onChange={(e) => { setDataDe(e.target.value); setAnoSelecionado(''); }} />
            </div>
            <div>
              <label style={s.label}>Data da venda - ate</label>
              <input style={s.input} type="date" value={dataAte} onChange={(e) => { setDataAte(e.target.value); setAnoSelecionado(''); }} />
            </div>
            <div>
              <label style={s.label}>Pedido Bling</label>
              <input style={s.input} value={pedido} onChange={(e) => setPedido(e.target.value)} placeholder="Ex: 448" />
            </div>
            <div>
              <label style={s.label}>ID Peca</label>
              <input style={s.input} value={idPeca} onChange={(e) => setIdPeca(e.target.value)} placeholder="Ex: BM01_0001" />
            </div>
          </div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', flexDirection: isPhone ? 'column' : 'row', alignItems: 'center' }}>
            <button type="submit" style={{ ...s.btn, background: '#FF6900', color: '#fff', opacity: buscando ? 0.7 : 1, width: isPhone ? '100%' : undefined, justifyContent: 'center' }} disabled={buscando}>
              {buscando ? 'Buscando...' : 'Buscar relatorio'}
            </button>
            {/* Filtros rápidos */}
            <button type="button" style={{ ...s.btn, background: '#eff6ff', color: 'var(--blue-500)', borderColor: '#bfdbfe', width: isPhone ? '100%' : undefined, justifyContent: 'center' }}
              onClick={() => { applyQuickFilter('semana'); buscarRelatorio(); }}>
              Esta semana
            </button>
            <button type="button" style={{ ...s.btn, background: '#eff6ff', color: 'var(--blue-500)', borderColor: '#bfdbfe', width: isPhone ? '100%' : undefined, justifyContent: 'center' }}
              onClick={() => { applyQuickFilter('mes'); buscarRelatorio(); }}>
              Este mes
            </button>
            <button type="button" style={{ ...s.btn, background: 'var(--white)', color: 'var(--gray-700)', borderColor: 'var(--border)', width: isPhone ? '100%' : undefined, justifyContent: 'center' }} onClick={limparFiltros}>
              Limpar filtros
            </button>
          </div>
        </form>

        {relatorio && (
          <div style={{ display: 'grid', gridTemplateColumns: summaryGridColumns, gap: 12, marginBottom: 14 }}>
            {([
              { label: 'Pedidos', value: String(totais.totalPedidos), color: 'var(--gray-800)', percentageText: null },
              { label: 'Itens', value: String(totais.totalItens), color: 'var(--gray-800)', percentageText: null },
              { label: 'Preco ML', value: fmtMoney(totais.precoML), color: 'var(--blue-500)', percentageText: null },
              { label: 'Taxas', value: fmtMoney(totais.valorTaxas), color: 'var(--amber)', percentageText: `% Preco Venda: ${fmtShareOfPriceML(totais.valorTaxas, totais.precoML)}` },
              { label: 'Frete', value: fmtMoney(totais.valorFrete), color: 'var(--gray-700)', percentageText: `% Preco Venda: ${fmtShareOfPriceML(totais.valorFrete, totais.precoML)}` },
              { label: 'Receita liquida', value: fmtMoney(totais.valorLiq), color: 'var(--green)', percentageText: `% Preco Venda: ${fmtShareOfPriceML(totais.valorLiq, totais.precoML)}` },
            ] as Array<{ label: string; value: string; color: string; percentageText?: string | null }>).map((card) => (
              <div key={card.label} style={{ ...s.card, padding: isPhone ? 14 : 18, marginBottom: 0 }}>
                <div style={{ fontSize: 11, color: 'var(--gray-500)', marginBottom: 8, textTransform: 'uppercase', letterSpacing: '0.8px' }}>{card.label}</div>
                <div style={{ fontSize: 18, fontWeight: 700, color: card.color }}>{card.value}</div>
                {card.percentageText ? <div style={s.meta}>{card.percentageText}</div> : null}
              </div>
            ))}
          </div>
        )}

        {buscou && relatorio && relatorio.pedidos.length === 0 && (
          <div style={s.card}>
            <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--gray-700)', marginBottom: 6 }}>Nenhuma venda integrada encontrada</div>
            <div style={{ fontSize: 13, color: 'var(--gray-500)' }}>Ajuste os filtros e tente novamente.</div>
          </div>
        )}

        {relatorio?.pedidos.map((pedidoGroup) => (
          <div key={pedidoGroup.pedidoNum} style={s.card}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 14, alignItems: 'flex-start' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--gray-800)' }}>
                    Pedido #{pedidoGroup.pedidoNum}
                    {pedidoGroup.nomeCliente && (
                      <span style={{ fontWeight: 400, color: 'var(--gray-500)' }}> — {pedidoGroup.nomeCliente}</span>
                    )}
                  </div>
                  <CanalBadge canal={pedidoGroup.canal} />
                  <button
                    onClick={() => setAjustarValoresPedido(pedidoGroup)}
                    style={{ ...s.btn, padding: '4px 12px', fontSize: 12, background: '#eff6ff', color: 'var(--blue-500)', borderColor: '#bfdbfe' }}
                  >
                    Ajustar Valores
                  </button>
                  <button
                    onClick={() => setDevolucaoPedido(pedidoGroup)}
                    title="Devolve só alguns itens do pedido (vão para Pendências > Devoluções)"
                    style={{ ...s.btn, padding: '4px 12px', fontSize: 12, background: '#f5f3ff', color: '#6d28d9', borderColor: '#ddd6fe' }}
                  >
                    Devolução Parcial
                  </button>
                  <button
                    onClick={() => setBrindePedido(pedidoGroup)}
                    disabled={!pedidoGroup.pedidoId}
                    title="Inclui uma peça do estoque neste pedido como brinde (valores zerados, baixa no Bling)"
                    style={{ ...s.btn, padding: '4px 12px', fontSize: 12, background: '#fffbeb', color: '#92400e', borderColor: '#fde68a', opacity: pedidoGroup.pedidoId ? 1 : 0.5 }}
                  >
                    Adicionar Brinde
                  </button>
                  <button
                    onClick={() => setTermoPedido(pedidoGroup)}
                    disabled={!pedidoGroup.pedidoId}
                    title="Gera o PDF do termo de retirada e entrega (pelo comprador ou por terceiro autorizado)"
                    style={{ ...s.btn, padding: '4px 12px', fontSize: 12, background: '#ecfdf5', color: '#047857', borderColor: '#a7f3d0', opacity: pedidoGroup.pedidoId ? 1 : 0.5 }}
                  >
                    Termo de Retirada
                  </button>
                  <button
                    onClick={() => alternarPendenteReceb(pedidoGroup)}
                    disabled={marcandoReceb === pedidoGroup.pedidoNum}
                    title={statusReceb[pedidoGroup.pedidoNum] === 'pendente' ? 'Este pedido esta em Pendencias > Recebimentos. Clique para tirar da lista.' : 'Marca este pedido como pendente de recebimento (vai para Pendencias > Recebimentos)'}
                    style={statusReceb[pedidoGroup.pedidoNum] === 'pendente'
                      ? { ...s.btn, padding: '4px 12px', fontSize: 12, background: '#fef2f2', color: '#b91c1c', borderColor: '#fca5a5', fontWeight: 700 }
                      : { ...s.btn, padding: '4px 12px', fontSize: 12, background: '#fff7ed', color: '#c2410c', borderColor: '#fed7aa' }}
                  >
                    {statusReceb[pedidoGroup.pedidoNum] === 'pendente' ? '✓ Pendente recebimento' : statusReceb[pedidoGroup.pedidoNum] === 'baixado' ? 'Pendente recebimento (já baixado)' : 'Pendente recebimento'}
                  </button>
                </div>
                <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 4 }}>
                  {pedidoGroup.quantidadeItens} item(ns) - Data da venda: {fmtDate(pedidoGroup.dataVenda)}
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: 11, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '0.8px' }}>Total do pedido</div>
                <div style={{ fontSize: 18, fontWeight: 700, color: 'var(--green)' }}>{fmtMoney(pedidoGroup.subtotalValorLiq)}</div>
              </div>
            </div>

            {useMobileReportLayout ? (
              <div style={{ display: 'grid', gap: 12 }}>
                {pedidoGroup.itens.map((item) => (
                  <div key={item.id} style={{ border: '1px solid var(--border)', borderRadius: 12, padding: isPhone ? 14 : 16, background: 'var(--white)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, marginBottom: 10 }}>
                      <div>
                        <div style={{ fontSize: 13, color: 'var(--blue-500)', fontWeight: 700 }}>{item.idPeca}{item.brinde && <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 800, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 999, padding: '1px 7px' }}>BRINDE</span>}</div>
                        <div style={{ marginTop: 4, fontSize: 13, color: 'var(--gray-800)', lineHeight: 1.45 }}>{item.descricao}</div>
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--gray-500)', whiteSpace: 'nowrap' }}>{fmtDate(item.dataVenda)}</div>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: isPhone ? 'repeat(2, minmax(0, 1fr))' : 'repeat(3, minmax(0, 1fr))', gap: 10 }}>
                      {[{ label: 'Moto', value: item.moto || '-' }, { label: 'Preco ML', value: fmtMoney(item.precoML) }, { label: 'Taxas', value: fmtMoney(item.valorTaxas) }, { label: 'Frete', value: fmtMoney(item.valorFrete) }, { label: 'Valor liq.', value: fmtMoney(item.valorLiq) }].map((meta) => (
                        <div key={meta.label}>
                          <div style={{ fontSize: 10.5, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '0.6px' }}>{meta.label}</div>
                          <div style={{ marginTop: 3, fontSize: 12.5, color: meta.label === 'Valor liq.' ? 'var(--green)' : 'var(--gray-800)', fontWeight: meta.label === 'Valor liq.' ? 700 : 500, wordBreak: 'break-word' }}>{meta.value}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
                <div style={{ border: '1px solid var(--border)', borderRadius: 12, padding: isPhone ? 14 : 16, background: 'var(--gray-50)' }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--gray-700)', textTransform: 'uppercase', letterSpacing: '0.6px', marginBottom: 10 }}>
                    Total do pedido #{pedidoGroup.pedidoNum}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: isPhone ? 'repeat(2, minmax(0, 1fr))' : 'repeat(4, minmax(0, 1fr))', gap: 10 }}>
                    {[{ label: 'Preco ML', value: fmtMoney(pedidoGroup.subtotalPrecoML), color: 'var(--blue-500)' }, { label: 'Taxas', value: fmtMoney(pedidoGroup.subtotalTaxas), color: 'var(--amber)' }, { label: 'Frete', value: fmtMoney(pedidoGroup.subtotalFrete), color: 'var(--gray-700)' }, { label: 'Valor liq.', value: fmtMoney(pedidoGroup.subtotalValorLiq), color: 'var(--green)' }].map((meta) => (
                      <div key={meta.label}>
                        <div style={{ fontSize: 10.5, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '0.6px' }}>{meta.label}</div>
                        <div style={{ marginTop: 3, fontSize: 12.5, color: meta.color, fontWeight: 700 }}>{meta.value}</div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 920 }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid var(--border)', background: 'var(--gray-50)' }}>
                      {['ID Peca', 'Moto', 'Descricao', 'Data venda', 'Preco ML', 'Taxas', 'Frete', 'Valor liq.'].map((head) => (
                        <th key={head} style={{ textAlign: 'left', padding: '10px 12px', fontSize: 11, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '0.8px', whiteSpace: 'nowrap' }}>{head}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {pedidoGroup.itens.map((item) => (
                      <tr key={item.id} style={{ borderBottom: '1px solid var(--border)' }}>
                        <td style={{ padding: '10px 12px', fontSize: 13, color: 'var(--blue-500)', fontWeight: 600, whiteSpace: 'nowrap' }}>{item.idPeca}{item.brinde && <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 800, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 999, padding: '1px 7px' }}>BRINDE</span>}</td>
                        <td style={{ padding: '10px 12px', fontSize: 13, color: 'var(--gray-700)', whiteSpace: 'nowrap' }}>{item.moto || '-'}</td>
                        <td style={{ padding: '10px 12px', fontSize: 13, color: 'var(--gray-800)' }}>{item.descricao}</td>
                        <td style={{ padding: '10px 12px', fontSize: 13, color: 'var(--gray-700)', whiteSpace: 'nowrap' }}>{fmtDate(item.dataVenda)}</td>
                        <td style={{ padding: '10px 12px', fontSize: 13, color: 'var(--gray-800)', whiteSpace: 'nowrap' }}>{fmtMoney(item.precoML)}</td>
                        <td style={{ padding: '10px 12px', fontSize: 13, color: 'var(--amber)', whiteSpace: 'nowrap' }}>{fmtMoney(item.valorTaxas)}</td>
                        <td style={{ padding: '10px 12px', fontSize: 13, color: 'var(--gray-700)', whiteSpace: 'nowrap' }}>{fmtMoney(item.valorFrete)}</td>
                        <td style={{ padding: '10px 12px', fontSize: 13, color: 'var(--green)', fontWeight: 600, whiteSpace: 'nowrap' }}>{fmtMoney(item.valorLiq)}</td>
                      </tr>
                    ))}
                    <tr style={{ background: 'var(--gray-50)' }}>
                      <td colSpan={4} style={{ padding: '11px 12px', fontSize: 12, fontWeight: 700, color: 'var(--gray-700)', textTransform: 'uppercase', letterSpacing: '0.6px' }}>
                        Total do pedido #{pedidoGroup.pedidoNum}
                      </td>
                      <td style={{ padding: '11px 12px', fontSize: 13, fontWeight: 700, color: 'var(--blue-500)', whiteSpace: 'nowrap' }}>{fmtMoney(pedidoGroup.subtotalPrecoML)}</td>
                      <td style={{ padding: '11px 12px', fontSize: 13, fontWeight: 700, color: 'var(--amber)', whiteSpace: 'nowrap' }}>{fmtMoney(pedidoGroup.subtotalTaxas)}</td>
                      <td style={{ padding: '11px 12px', fontSize: 13, fontWeight: 700, color: 'var(--gray-700)', whiteSpace: 'nowrap' }}>{fmtMoney(pedidoGroup.subtotalFrete)}</td>
                      <td style={{ padding: '11px 12px', fontSize: 13, fontWeight: 700, color: 'var(--green)', whiteSpace: 'nowrap' }}>{fmtMoney(pedidoGroup.subtotalValorLiq)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ))}

        {relatorio && relatorio.pedidos.length > 0 && (
          <div style={{ ...s.card, background: 'linear-gradient(135deg, rgba(25,135,84,.06), rgba(25,135,84,.02))' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', flexDirection: isPhone ? 'column' : 'row' }}>
              <div>
                <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--gray-800)' }}>Total geral do relatorio</div>
                <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 4 }}>{totais.totalPedidos} pedido(s) - {totais.totalItens} item(ns) integrados</div>
              </div>
              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center', flexDirection: isPhone ? 'column' : 'row' }}>
                <div style={{ fontSize: 13, color: 'var(--gray-700)' }}>Preco ML: <strong>{fmtMoney(totais.precoML)}</strong></div>
                <div style={{ fontSize: 13, color: 'var(--gray-700)' }}>Taxas: <strong>{fmtMoney(totais.valorTaxas)}</strong></div>
                <div style={{ fontSize: 13, color: 'var(--gray-700)' }}>Frete: <strong>{fmtMoney(totais.valorFrete)}</strong></div>
                <div style={{ fontSize: 14, color: 'var(--green)', fontWeight: 700 }}>Liquido: {fmtMoney(totais.valorLiq)}</div>
              </div>
            </div>
          </div>
        )}
      </div>

      {termoPedido && (
        <TermoRetiradaModal pedido={termoPedido} onClose={() => setTermoPedido(null)} />
      )}

      {brindePedido && (
        <AdicionarBrindeModal
          pedido={brindePedido}
          onClose={() => setBrindePedido(null)}
          onSaved={() => { buscarRelatorio(); }}
        />
      )}

      {devolucaoPedido && (
        <DevolucaoParcialModal
          pedido={devolucaoPedido}
          onClose={() => setDevolucaoPedido(null)}
          onSaved={() => { buscarRelatorio(); }}
        />
      )}

      {ajustarValoresPedido && (
        <AjustarValoresModal
          pedido={ajustarValoresPedido}
          onClose={() => setAjustarValoresPedido(null)}
          onSaved={() => { buscarRelatorio(); }}
        />
      )}
    </>
  );
}
