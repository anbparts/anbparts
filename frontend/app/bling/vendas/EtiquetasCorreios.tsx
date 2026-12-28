'use client';

import { useEffect, useState } from 'react';
import { API_BASE } from '@/lib/api-base';

type Linha = {
  id: number; pedidoId: string; pedidoNum: string | null; servico: string | null; preco: number | null; idPrePostagem: string;
  codigoObjeto: string | null; status: string; statusCorreios: string | null; statusEm: string | null; criadoEm: string;
  canceladoEm: string | null; cliente: string | null; cidade: string | null; uf: string | null;
};

const btn: any = { padding: '5px 10px', borderRadius: 8, border: '1px solid #cbd5e1', background: '#fff', color: 'var(--gray-800)', fontSize: 12, fontWeight: 600, cursor: 'pointer' };
const dh = (v: string | null) => { if (!v) return '—'; const d = new Date(v); return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }); };
const moeda = (v: number | null) => (v == null ? '—' : v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
const COR: Record<string, { bg: string; fg: string; txt: string }> = {
  ativa: { bg: '#f0fdf4', fg: '#166534', txt: 'Ativa' },
  cancelada: { bg: '#fef2f2', fg: '#b91c1c', txt: 'Cancelada' },
  expirada: { bg: '#fffbeb', fg: '#a16207', txt: 'Expirada' },
  estornada: { bg: '#f1f5f9', fg: '#475569', txt: 'Estornada' },
};

async function post(rota: string, corpo: any) {
  const r = await fetch(`${API_BASE}/etiquetas-transporte/correios/${rota}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) });
  const txt = await r.text();
  let d: any = {};
  try { d = JSON.parse(txt); } catch { /* resposta nao-JSON */ }
  if (!r.ok || !d.ok) throw new Error(d.error || `Erro (HTTP ${r.status})`);
  return d;
}

export default function EtiquetasCorreios() {
  const [itens, setItens] = useState<Linha[]>([]);
  const [carregando, setCarregando] = useState(false);
  const [erro, setErro] = useState('');
  const [ocupado, setOcupado] = useState<number | null>(null);
  const [filtro, setFiltro] = useState('');
  const [soAtivas, setSoAtivas] = useState(false);
  const [codigo, setCodigo] = useState('');
  const [cancelandoCodigo, setCancelandoCodigo] = useState(false);
  const [okCodigo, setOkCodigo] = useState('');

  // cancelamento manual, inclusive de pre-postagem que nao aparece na lista
  async function cancelarCodigo() {
    const c = codigo.trim();
    if (!c || !confirm(`Cancelar nos Correios a pre-postagem ${c}?`)) return;
    setCancelandoCodigo(true); setErro(''); setOkCodigo('');
    try {
      const d = await post('cancelar-codigo', { codigo: c });
      setCodigo('');
      setOkCodigo(`Pre-postagem ${d.codigo} cancelada nos Correios.`);
      await carregar();
    } catch (e: any) { setErro(String(e?.message || e)); }
    finally { setCancelandoCodigo(false); }
  }

  async function carregar() {
    setCarregando(true); setErro('');
    try {
      const r = await fetch(`${API_BASE}/etiquetas-transporte/correios/lista`);
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || 'Erro ao carregar');
      setItens(d.itens || []);
    } catch (e: any) { setErro(String(e?.message || e)); }
    finally { setCarregando(false); }
  }
  useEffect(() => { carregar(); }, []);

  const troca = (id: number, p: Partial<Linha>) => setItens((l) => l.map((x) => (x.id === id ? { ...x, ...p } : x)));

  async function status(l: Linha) {
    setOcupado(l.id); setErro('');
    try { const d = await post('status', { id: l.id }); troca(l.id, { statusCorreios: d.statusCorreios, status: d.status, statusEm: new Date().toISOString() }); }
    catch (e: any) { setErro(`Objeto ${l.codigoObjeto || l.idPrePostagem}: ${e?.message || e}`); }
    finally { setOcupado(null); }
  }

  async function cancelar(l: Linha) {
    if (!confirm(`Cancelar a pre-postagem ${l.servico || ''} (objeto ${l.codigoObjeto || ''}) do pedido #${l.pedidoNum || ''} nos Correios?\nO pedido volta ao fluxo normal (Melhor Envio / etiqueta manual).`)) return;
    setOcupado(l.id); setErro('');
    try { await post('cancelar-registro', { id: l.id }); troca(l.id, { status: 'cancelada', statusCorreios: 'Cancelado', canceladoEm: new Date().toISOString() }); }
    catch (e: any) { setErro(`Objeto ${l.codigoObjeto || l.idPrePostagem}: ${e?.message || e}`); }
    finally { setOcupado(null); }
  }

  async function reimprimir(l: Linha) {
    setOcupado(l.id); setErro('');
    try {
      const d = await post('reimprimir-registro', { id: l.id });
      const bin = atob(String(d.pdfBase64 || ''));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([bytes as any], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url; a.download = `etiqueta-correios-${String(d.pedidoNum || l.id).replace(/[^\w.-]+/g, '-')}.pdf`;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e: any) { setErro(String(e?.message || e)); }
    finally { setOcupado(null); }
  }

  const termo = filtro.trim().toLowerCase();
  const lista = itens.filter((l) => (!soAtivas || l.status === 'ativa')
    && (!termo || [l.pedidoNum, l.cliente, l.codigoObjeto, l.cidade, l.servico].some((v) => String(v || '').toLowerCase().includes(termo))));
  const th: any = { textAlign: 'left', padding: '8px 10px', fontSize: 11, color: 'var(--gray-500)', borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap' };
  const td: any = { padding: '8px 10px', fontSize: 12.5, borderBottom: '1px solid var(--gray-100, #eef1f5)', verticalAlign: 'top' };

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <input value={filtro} onChange={(e) => setFiltro(e.target.value)} placeholder="Buscar por pedido, cliente, objeto ou cidade..." style={{ padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 8, fontSize: 13, minWidth: 280 }} />
        <label style={{ fontSize: 12.5, color: 'var(--gray-600)', display: 'flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={soAtivas} onChange={(e) => setSoAtivas(e.target.checked)} /> Só ativas
        </label>
        <button type="button" style={btn} onClick={carregar} disabled={carregando}>{carregando ? 'Atualizando...' : 'Atualizar lista'}</button>
        <span style={{ fontSize: 12, color: 'var(--gray-500)' }}>{lista.length} etiqueta(s). A pré-postagem não postada expira em 7 dias.</span>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 10, padding: '10px 12px' }}>
        <span style={{ fontSize: 12.5, color: 'var(--gray-600)' }}>Cancelar por código:</span>
        <input value={codigo} onChange={(e) => setCodigo(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') cancelarCodigo(); }} placeholder="Código do objeto (AA123456789BR) ou ID (PR...)" style={{ padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 8, fontSize: 13, minWidth: 320 }} />
        <button type="button" style={{ ...btn, color: '#b91c1c', borderColor: '#fecaca' }} onClick={cancelarCodigo} disabled={cancelandoCodigo || !codigo.trim()}>{cancelandoCodigo ? 'Cancelando...' : 'Solicitar cancelamento'}</button>
        {okCodigo ? <span style={{ fontSize: 12.5, color: '#15803d' }}>{okCodigo}</span> : null}
      </div>
      {erro ? <div style={{ fontSize: 12.5, color: '#b91c1c', whiteSpace: 'pre-wrap', background: '#fff7f7', border: '1px solid #fecaca', borderRadius: 8, padding: '8px 10px' }}>{erro}</div> : null}
      <div style={{ border: '1px solid var(--border)', borderRadius: 12, background: 'var(--white)', overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th style={th}>Pedido</th><th style={th}>Cliente / destino</th><th style={th}>Serviço</th><th style={th}>Objeto</th>
              <th style={th}>Gerada em</th><th style={th}>Situação</th><th style={th}>Status nos Correios</th><th style={th}></th>
            </tr>
          </thead>
          <tbody>
            {!lista.length ? (
              <tr><td style={{ ...td, color: 'var(--gray-500)' }} colSpan={8}>{carregando ? 'Carregando...' : 'Nenhuma etiqueta Correios gerada pelo sistema ainda.'}</td></tr>
            ) : lista.map((l) => {
              const c = COR[l.status] || COR.ativa;
              const trabalhando = ocupado === l.id;
              return (
                <tr key={l.id}>
                  <td style={{ ...td, fontWeight: 700 }}>#{l.pedidoNum || l.pedidoId}</td>
                  <td style={td}>{l.cliente || '—'}<div style={{ fontSize: 11.5, color: 'var(--gray-500)' }}>{[l.cidade, l.uf].filter(Boolean).join('/')}</div></td>
                  <td style={td}>{l.servico || '—'}<div style={{ fontSize: 11.5, color: 'var(--gray-500)' }}>{moeda(l.preco)}</div></td>
                  <td style={{ ...td, fontFamily: 'monospace' }}>{l.codigoObjeto || '—'}</td>
                  <td style={td}>{dh(l.criadoEm)}</td>
                  <td style={td}>
                    <span style={{ background: c.bg, color: c.fg, borderRadius: 999, padding: '2px 9px', fontSize: 11.5, fontWeight: 700 }}>{c.txt}</span>
                    {l.canceladoEm ? <div style={{ fontSize: 11, color: 'var(--gray-500)', marginTop: 2 }}>{dh(l.canceladoEm)}</div> : null}
                  </td>
                  <td style={td}>{l.statusCorreios || <span style={{ color: 'var(--gray-400)' }}>não consultado</span>}{l.statusEm ? <div style={{ fontSize: 11, color: 'var(--gray-500)' }}>consultado {dh(l.statusEm)}</div> : null}</td>
                  <td style={{ ...td, whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button type="button" style={btn} disabled={trabalhando} onClick={() => status(l)}>{trabalhando ? '...' : 'Consultar status'}</button>
                      <button type="button" style={btn} disabled={trabalhando} onClick={() => reimprimir(l)}>Reimprimir</button>
                      {l.status === 'ativa' ? <button type="button" style={{ ...btn, background: '#fef2f2', color: '#b91c1c', borderColor: '#fecaca' }} disabled={trabalhando} onClick={() => cancelar(l)}>Cancelar</button> : null}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
