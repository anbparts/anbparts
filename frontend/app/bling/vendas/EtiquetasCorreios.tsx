'use client';

import { useEffect, useState } from 'react';
import { API_BASE } from '@/lib/api-base';

type Linha = {
  id: number; pedidoId: string; pedidoNum: string | null; servico: string | null; preco: number | null; idPrePostagem: string;
  codigoObjeto: string | null; status: string; statusCorreios: string | null; statusEm: string | null; criadoEm: string;
  canceladoEm: string | null; cliente: string | null; cidade: string | null; uf: string | null;
  tipo?: 'ida' | 'reversa'; idaId?: number | null; validade?: string | null;
};

type Reversa = {
  id: number; pedidoNum: string; codigoIda: string; entrega: string; email: string; dias: string;
  cliente: { nome: string; logradouro: string; numero: string; bairro: string; cidade: string; uf: string; cep: string };
  itens: { sku: string; descricao: string; quantidade: number; marcado: boolean }[];
  pacote: { pesoKg: string; alturaCm: string; larguraCm: string; comprimentoCm: string };
};

type Rastreio = { codigo: string; carregando: boolean; erro: string; previsao: string; peloPrazo?: boolean; eventos: { quando: string; descricao: string; detalhe: string; de: string; para: string }[] };

function baixarPdf(base64: string, nome: string) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes as any], { type: 'application/pdf' }));
  const a = document.createElement('a');
  a.href = url; a.download = nome.replace(/[^\w.-]+/g, '-');
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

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
  const [rev, setRev] = useState<Reversa | null>(null);
  const [rastreio, setRastreio] = useState<Rastreio | null>(null);
  const [gerando, setGerando] = useState(false);
  const [erroReversa, setErroReversa] = useState('');
  const [avisoReversa, setAvisoReversa] = useState('');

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

  async function abrirRastreio(codigoObjeto: string) {
    const base: Rastreio = { codigo: codigoObjeto, carregando: true, erro: '', previsao: '', eventos: [] };
    setRastreio(base);
    // so preenche se o popup ainda estiver aberto no mesmo objeto
    const aplicar = (p: Partial<Rastreio>) => setRastreio((r) => (r && r.codigo === codigoObjeto ? { ...base, carregando: false, ...p } : r));
    try { const d = await post('rastreio', { codigo: codigoObjeto }); aplicar({ previsao: d.previsao || '', peloPrazo: !!d.previsaoPeloPrazo, eventos: d.eventos || [] }); }
    catch (e: any) { aplicar({ erro: String(e?.message || e) }); }
  }

  async function status(l: Linha) {
    setOcupado(l.id); setErro('');
    try { const d = await post('status', { id: l.id }); troca(l.id, { statusCorreios: d.statusCorreios, status: d.status, statusEm: new Date().toISOString() }); }
    catch (e: any) { setErro(`Objeto ${l.codigoObjeto || l.idPrePostagem}: ${e?.message || e}`); }
    finally { setOcupado(null); }
  }

  async function cancelar(l: Linha) {
    if (!confirm(`Cancelar a pre-postagem ${l.servico || ''} (objeto ${l.codigoObjeto || ''}) do pedido #${l.pedidoNum || ''} nos Correios?\n${l.tipo === 'reversa' ? 'O cliente nao podera mais postar com este codigo.' : 'O pedido volta ao fluxo normal (Melhor Envio / etiqueta manual).'}`)) return;
    setOcupado(l.id); setErro('');
    try { await post('cancelar-registro', { id: l.id }); troca(l.id, { status: 'cancelada', statusCorreios: 'Cancelado', canceladoEm: new Date().toISOString() }); }
    catch (e: any) { setErro(`Objeto ${l.codigoObjeto || l.idPrePostagem}: ${e?.message || e}`); }
    finally { setOcupado(null); }
  }

  async function reimprimir(l: Linha) {
    setOcupado(l.id); setErro('');
    try {
      const d = await post('reimprimir-registro', { id: l.id });
      baixarPdf(String(d.pdfBase64 || ''), `etiqueta-${l.tipo === 'reversa' ? 'reversa' : 'correios'}-${d.pedidoNum || l.id}.pdf`);
    } catch (e: any) { setErro(String(e?.message || e)); }
    finally { setOcupado(null); }
  }

  async function abrirReversa(l: Linha) {
    setOcupado(l.id); setErro(''); setAvisoReversa('');
    try {
      const d = await post('reversa/dados', { id: l.id });
      setRev({
        id: l.id, pedidoNum: d.pedidoNum, codigoIda: d.codigoIda, entrega: d.entrega, email: d.email || '', dias: String(d.dias), cliente: d.cliente,
        itens: (d.itens || []).map((i: any) => ({ sku: i.sku, descricao: i.descricao, quantidade: i.quantidade, marcado: true })),
        pacote: { pesoKg: String(d.pacote.pesoKg || ''), alturaCm: String(d.pacote.alturaCm || ''), larguraCm: String(d.pacote.larguraCm || ''), comprimentoCm: String(d.pacote.comprimentoCm || '') },
      });
      setErroReversa('');
    } catch (e: any) { setErro(`Objeto ${l.codigoObjeto || l.idPrePostagem}: ${e?.message || e}`); }
    finally { setOcupado(null); }
  }

  async function gerarReversa() {
    if (!rev || !confirm(`Gerar a logistica reversa em PAC do pedido #${rev.pedidoNum}?`)) return;
    setGerando(true); setErroReversa('');
    try {
      const d = await post('reversa/gerar', { id: rev.id, email: rev.email, dias: rev.dias, pacote: rev.pacote, itens: rev.itens.map((i, n) => (i.marcado ? n : -1)).filter((n) => n >= 0) });
      if (d.pdfBase64) baixarPdf(d.pdfBase64, `etiqueta-reversa-${d.pedidoNum}.pdf`);
      setAvisoReversa([`Reversa do pedido #${d.pedidoNum} gerada. Codigo: ${d.codigoObjeto}. Cliente pode postar ate ${d.validade}. Envie o codigo e o PDF ao cliente.`, ...(d.avisos || [])].join('\n'));
      setRev(null);
      await carregar();
    } catch (e: any) { setErroReversa(String(e?.message || e)); await carregar(); }
    finally { setGerando(false); }
  }

  const comReversa = new Set(itens.filter((l) => l.tipo === 'reversa' && l.status === 'ativa').map((l) => l.idaId));
  const campo: any = { padding: '7px 9px', border: '1px solid var(--border)', borderRadius: 8, fontSize: 13, width: '100%', boxSizing: 'border-box' };
  const rotulo: any = { fontSize: 11.5, color: 'var(--gray-500)', display: 'block', marginBottom: 3 };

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
      {avisoReversa ? <div style={{ fontSize: 13, color: '#166534', whiteSpace: 'pre-wrap', background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: 8, padding: '8px 10px' }}>{avisoReversa}</div> : null}
      {rastreio ? (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }} onClick={() => setRastreio(null)}>
          <div style={{ background: 'var(--white)', borderRadius: 14, padding: 18, width: 'min(520px, 100%)', maxHeight: '90vh', overflowY: 'auto', display: 'grid', gap: 12 }} onClick={(e) => e.stopPropagation()}>
            <div>
              <div style={{ fontSize: 16, fontWeight: 700 }}>Rastreio {rastreio.codigo}</div>
              {rastreio.previsao ? <div style={{ fontSize: 12.5, color: '#1d4ed8' }}>Previsão de entrega: {rastreio.previsao}{rastreio.peloPrazo ? ' (prazo máximo dos Correios)' : ''}</div> : null}
            </div>
            {rastreio.carregando ? <div style={{ fontSize: 13, color: 'var(--gray-500)' }}>Consultando os Correios...</div> : null}
            {rastreio.erro ? <div style={{ fontSize: 12.5, color: '#b91c1c', whiteSpace: 'pre-wrap' }}>{rastreio.erro}</div> : null}
            {!rastreio.carregando && !rastreio.erro && !rastreio.eventos.length ? <div style={{ fontSize: 13, color: 'var(--gray-500)' }}>Os Correios ainda não têm eventos para este objeto.</div> : null}
            <div>
              {rastreio.eventos.map((ev, n) => (
                <div key={n} style={{ display: 'grid', gridTemplateColumns: '14px 1fr', gap: 10 }}>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                    <span style={{ width: 11, height: 11, borderRadius: 999, marginTop: 4, background: n === 0 ? '#1d4ed8' : '#cbd5e1' }} />
                    {n < rastreio.eventos.length - 1 ? <span style={{ flex: 1, width: 2, background: '#e2e8f0' }} /> : null}
                  </div>
                  <div style={{ paddingBottom: 14, fontSize: 12.5 }}>
                    <div style={{ fontWeight: 700, color: n === 0 ? '#1d4ed8' : 'var(--gray-800)' }}>{ev.descricao}</div>
                    {ev.de ? <div style={{ color: 'var(--gray-600)' }}>{ev.para ? 'de ' : ''}{ev.de}</div> : null}
                    {ev.para ? <div style={{ color: 'var(--gray-600)' }}>para {ev.para}</div> : null}
                    {ev.detalhe ? <div style={{ color: 'var(--gray-600)' }}>{ev.detalhe}</div> : null}
                    <div style={{ color: 'var(--gray-500)', fontSize: 11.5 }}>{ev.quando}</div>
                  </div>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="button" style={btn} onClick={() => setRastreio(null)}>Fechar</button>
            </div>
          </div>
        </div>
      ) : null}
      {rev ? (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}>
          <div style={{ background: 'var(--white)', borderRadius: 14, padding: 18, width: 'min(640px, 100%)', maxHeight: '92vh', overflowY: 'auto', display: 'grid', gap: 12 }}>
            <div style={{ fontSize: 16, fontWeight: 700 }}>Logística Reversa (PAC) · pedido #{rev.pedidoNum}</div>
            <div style={{ fontSize: 12.5, color: '#166534' }}>Ida {rev.codigoIda}: {rev.entrega}</div>
            <div style={{ fontSize: 13 }}><strong>{rev.cliente.nome}</strong><div style={{ color: 'var(--gray-500)', fontSize: 12.5 }}>{rev.cliente.logradouro}, {rev.cliente.numero} · {rev.cliente.bairro} · {rev.cliente.cidade}/{rev.cliente.uf} · CEP {rev.cliente.cep}</div></div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 130px', gap: 8 }}>
              <label><span style={rotulo}>E-mail do cliente (obrigatório)</span><input style={campo} value={rev.email} onChange={(e) => setRev({ ...rev, email: e.target.value })} /></label>
              <label><span style={rotulo}>Dias para postar</span><input style={campo} value={rev.dias} onChange={(e) => setRev({ ...rev, dias: e.target.value })} /></label>
            </div>
            <div>
              <span style={rotulo}>Itens que vão voltar</span>
              {rev.itens.map((i, n) => (
                <label key={n} style={{ display: 'flex', gap: 8, fontSize: 12.5, padding: '3px 0' }}>
                  <input type="checkbox" checked={i.marcado} onChange={(e) => setRev({ ...rev, itens: rev.itens.map((x, m) => (m === n ? { ...x, marcado: e.target.checked } : x)) })} />
                  <span>{i.quantidade}x {i.sku} · {i.descricao}</span>
                </label>
              ))}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8 }}>
              {([['pesoKg', 'Peso (kg)'], ['alturaCm', 'Altura (cm)'], ['larguraCm', 'Largura (cm)'], ['comprimentoCm', 'Compr. (cm)']] as const).map(([k, nome]) => (
                <label key={k}><span style={rotulo}>{nome}</span><input style={campo} value={rev.pacote[k]} onChange={(e) => setRev({ ...rev, pacote: { ...rev.pacote, [k]: e.target.value } })} /></label>
              ))}
            </div>
            {erroReversa ? <div style={{ fontSize: 12.5, color: '#b91c1c', whiteSpace: 'pre-wrap' }}>{erroReversa}</div> : null}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" style={btn} onClick={() => setRev(null)} disabled={gerando}>Fechar</button>
              <button type="button" style={{ ...btn, background: '#1d4ed8', color: '#fff', borderColor: '#1d4ed8' }} onClick={gerarReversa} disabled={gerando}>{gerando ? 'Gerando... (pode levar 1 min)' : 'Gerar reversa'}</button>
            </div>
          </div>
        </div>
      ) : null}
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
                  <td style={td}>{l.servico || '—'}{l.tipo === 'reversa' ? <span style={{ marginLeft: 6, background: '#eff6ff', color: '#1d4ed8', borderRadius: 999, padding: '1px 7px', fontSize: 11, fontWeight: 700 }}>Reversa</span> : null}{l.validade ? <div style={{ fontSize: 11.5, color: 'var(--gray-500)' }}>postar até {l.validade}</div> : null}<div style={{ fontSize: 11.5, color: 'var(--gray-500)' }}>{moeda(l.preco)}</div></td>
                  <td style={{ ...td, fontFamily: 'monospace' }}>{l.codigoObjeto ? <button type="button" onClick={() => abrirRastreio(l.codigoObjeto as string)} title="Ver o histórico do rastreio" style={{ background: 'none', border: 0, padding: 0, font: 'inherit', color: '#1d4ed8', textDecoration: 'underline', cursor: 'pointer' }}>{l.codigoObjeto}</button> : '—'}</td>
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
                      {l.tipo !== 'reversa' && l.status !== 'cancelada' && !comReversa.has(l.id) ? <button type="button" style={{ ...btn, color: '#1d4ed8', borderColor: '#bfdbfe' }} disabled={trabalhando} onClick={() => abrirReversa(l)}>Logística Reversa</button> : null}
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
