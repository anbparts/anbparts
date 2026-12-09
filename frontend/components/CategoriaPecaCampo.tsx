'use client';

import { useEffect, useRef, useState } from 'react';
import { API_BASE } from '@/lib/api-base';

// Campo "Categoria" (Curva ABC) do pre-cadastro e das telas de edicao do Estoque.
//  - com `sku`: le/grava direto no sistema (escolher grava como "manual" e a regra nunca mais mexe nesse SKU);
//  - sem `sku` (pre-cadastro novo): so sugere pela descricao e avisa o pai (onManual) se a pessoa escolher outra.
// O botao "?" abre o pop-up com o que cada categoria considera.
type Cat = { id: number; nome: string; itens: string; observacao: string; padrao: boolean };

let cacheCats: Cat[] | null = null;
async function carregarCats(forcar = false): Promise<Cat[]> {
  if (cacheCats && !forcar) return cacheCats;
  const r = await fetch(`${API_BASE}/categorias-peca`, { credentials: 'include' });
  const d = await r.json().catch(() => ({}));
  cacheCats = Array.isArray(d?.categorias) ? d.categorias : [];
  return cacheCats as Cat[];
}

async function chamar(caminho: string, metodo: 'GET' | 'POST' = 'GET', corpo?: any) {
  const r = await fetch(`${API_BASE}/categorias-peca${caminho}`, {
    method: metodo,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d?.ok === false) throw new Error(d?.error || `Erro ${r.status}`);
  return d;
}

const baseSku = (v: string) => String(v || '').replace(/-\d+$/, '').toUpperCase().trim();

export default function CategoriaPecaCampo({ sku, descricao, disabled = false, onManual, labelStyle, inputStyle, rotulo = 'Categoria (Curva ABC)' }: {
  sku?: string; descricao: string; disabled?: boolean; onManual?: (categoriaId: number) => void;
  labelStyle?: any; inputStyle?: any; rotulo?: string | false;
}) {
  const [cats, setCats] = useState<Cat[]>([]);
  const [categoriaId, setCategoriaId] = useState<number | null>(null);
  const [origem, setOrigem] = useState<'regra' | 'manual' | null>(null);
  const [termo, setTermo] = useState('');
  const [aberto, setAberto] = useState(false);
  const [erro, setErro] = useState('');
  const skuBase = baseSku(sku || '');
  const ultimaDesc = useRef<string | null>(null);
  const escolhidoLocal = useRef(false);

  useEffect(() => { carregarCats().then(setCats).catch(() => {}); }, []);

  // com SKU: carrega a categoria gravada (se nao houver, o sistema classifica pela descricao e grava)
  useEffect(() => {
    if (!skuBase) return;
    let cancelado = false;
    ultimaDesc.current = descricao;
    chamar(`/sku/${encodeURIComponent(skuBase)}${descricao ? `?descricao=${encodeURIComponent(descricao)}` : ''}`)
      .then((d) => { if (cancelado) return; setCategoriaId(d.categoriaId ?? d.sugestaoId ?? null); setOrigem(d.origem === 'manual' ? 'manual' : 'regra'); setTermo(d.termo || ''); setErro(''); })
      .catch((e) => { if (!cancelado) setErro(e.message || 'Erro'); });
    return () => { cancelado = true; };
  }, [skuBase]); // eslint-disable-line react-hooks/exhaustive-deps

  // descricao mudou: se a categoria veio da regra, reclassifica sozinho (a escolhida a mao nao muda)
  useEffect(() => {
    if (disabled) return;
    if (skuBase && (ultimaDesc.current === null || ultimaDesc.current === descricao)) return;
    if (skuBase && origem === 'manual') { ultimaDesc.current = descricao; return; }
    if (!skuBase && escolhidoLocal.current) return;
    if (!String(descricao || '').trim()) return;
    const t = setTimeout(() => {
      ultimaDesc.current = descricao;
      if (skuBase) {
        chamar(`/sku/${encodeURIComponent(skuBase)}`, 'POST', { auto: true, descricao })
          .then((d) => { setCategoriaId(d.categoriaId); setOrigem(d.origem === 'manual' ? 'manual' : 'regra'); })
          .catch(() => {});
      } else {
        chamar('/sugerir', 'POST', { descricao })
          .then((d) => { setCategoriaId(d.categoriaId ?? null); setOrigem('regra'); setTermo(d.termo || ''); })
          .catch(() => {});
      }
    }, 600);
    return () => clearTimeout(t);
  }, [descricao, skuBase, origem, disabled]);

  async function escolher(id: number) {
    setCategoriaId(id); setOrigem('manual'); setErro('');
    if (!skuBase) { escolhidoLocal.current = true; onManual?.(id); return; }
    try { await chamar(`/sku/${encodeURIComponent(skuBase)}`, 'POST', { categoriaId: id }); }
    catch (e: any) { setErro(e.message || 'Erro ao gravar'); }
  }

  async function voltarSugestao() {
    escolhidoLocal.current = false;
    try {
      if (skuBase) {
        const d = await chamar(`/sku/${encodeURIComponent(skuBase)}`, 'POST', { auto: true, forcar: true, descricao });
        setCategoriaId(d.categoriaId); setOrigem('regra');
      } else {
        const d = await chamar('/sugerir', 'POST', { descricao });
        setCategoriaId(d.categoriaId ?? null); setOrigem('regra'); setTermo(d.termo || '');
      }
    } catch (e: any) { setErro(e.message || 'Erro'); }
  }

  const atual = cats.find((c) => c.id === categoriaId);
  const estiloSel: any = { flex: 1, minWidth: 0, padding: '5px 9px', border: '1px solid var(--border)', borderRadius: 6, fontSize: 12.5, background: 'var(--white)', fontFamily: 'inherit', color: 'var(--gray-800)', ...(inputStyle || {}) };
  const estiloLabel: any = labelStyle || { fontSize: 10, fontWeight: 600, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 2, display: 'block' };

  return (
    <div>
      {rotulo !== false && <label style={estiloLabel}>{rotulo}</label>}
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        {disabled ? (
          <div style={{ ...estiloSel, background: 'var(--gray-100)', color: atual ? 'var(--gray-800)' : 'var(--gray-400)' }}>{atual?.nome || '—'}</div>
        ) : (
          <select style={estiloSel} value={categoriaId ?? ''} tabIndex={-1} onChange={(e) => { const id = Number(e.target.value); if (id) escolher(id); }}>
            {categoriaId == null && <option value="">Selecione</option>}
            {cats.map((c) => <option key={c.id} value={c.id}>{c.nome}</option>)}
          </select>
        )}
        <button type="button" tabIndex={-1} title="Ver o que cada categoria considera" onClick={() => { setAberto(true); carregarCats(true).then(setCats).catch(() => {}); }}
          style={{ width: 28, height: 28, borderRadius: 14, border: '1px solid var(--border)', background: 'var(--white)', color: 'var(--gray-600)', fontWeight: 800, cursor: 'pointer', flexShrink: 0 }}>?</button>
      </div>
      {!disabled && (
        <div style={{ fontSize: 11, color: 'var(--gray-500)', marginTop: 3 }}>
          {origem === 'manual'
            ? <>escolhida manualmente · <button type="button" tabIndex={-1} onClick={voltarSugestao} style={{ border: 'none', background: 'none', padding: 0, color: '#2563eb', cursor: 'pointer', fontSize: 11, textDecoration: 'underline' }}>voltar à sugestão automática</button></>
            : origem === 'regra' ? <>sugerida pela descrição{termo ? <> (“{termo}”)</> : ' (nada casou: categoria padrão)'} — pode trocar</> : null}
        </div>
      )}
      {erro && <div style={{ fontSize: 11, color: '#b91c1c', marginTop: 3 }}>{erro}</div>}

      {aberto && (
        <div onClick={() => setAberto(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,.45)', zIndex: 4000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
          <div onClick={(e) => e.stopPropagation()} style={{ background: 'var(--white)', borderRadius: 14, width: 'min(760px, 100%)', maxHeight: '86vh', display: 'flex', flexDirection: 'column', boxShadow: '0 20px 50px rgba(15,23,42,.25)' }}>
            <div style={{ padding: '14px 18px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--gray-800)' }}>O que cada categoria considera</div>
              <button type="button" onClick={() => setAberto(false)} style={{ border: 'none', background: 'var(--gray-100)', width: 28, height: 28, borderRadius: 8, cursor: 'pointer', fontSize: 16 }}>×</button>
            </div>
            <div style={{ padding: 16, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}>
              {cats.map((c) => (
                <div key={c.id} style={{ border: `1px solid ${c.id === categoriaId ? '#2563eb' : 'var(--border)'}`, background: c.id === categoriaId ? '#eff6ff' : 'var(--white)', borderRadius: 10, padding: '10px 12px' }}>
                  <div style={{ fontSize: 13.5, fontWeight: 800, color: 'var(--gray-800)' }}>{c.nome}{c.padrao ? <span style={{ marginLeft: 8, fontSize: 10.5, fontWeight: 700, color: '#b45309' }}>PADRÃO (o que não se encaixa)</span> : null}</div>
                  {c.observacao ? <div style={{ fontSize: 12, color: 'var(--gray-600)', marginTop: 2 }}>{c.observacao}</div> : null}
                  <div style={{ fontSize: 11.5, color: 'var(--gray-500)', marginTop: 4, lineHeight: 1.45 }}>{String(c.itens || '').split(/[\n,;]+/).map((t) => t.trim()).filter(Boolean).join(' · ')}</div>
                  {!disabled && c.id !== categoriaId ? (
                    <button type="button" onClick={() => { escolher(c.id); setAberto(false); }} style={{ marginTop: 6, border: '1px solid var(--border)', background: 'var(--white)', borderRadius: 7, padding: '4px 10px', fontSize: 11.5, fontWeight: 700, cursor: 'pointer', color: 'var(--gray-700)' }}>Usar esta categoria</button>
                  ) : null}
                </div>
              ))}
              {!cats.length && <div style={{ fontSize: 13, color: 'var(--gray-500)' }}>Carregando…</div>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
