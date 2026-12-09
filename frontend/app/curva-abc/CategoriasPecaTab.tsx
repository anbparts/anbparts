'use client';

import { useEffect, useMemo, useState } from 'react';
import { API_BASE } from '@/lib/api-base';

// Curva ABC > Categorias de Peca: cadastro das categorias (com os itens que cada uma considera) e classificacao dos SKUs.
type Categoria = { id: number; nome: string; itens: string; observacao: string; padrao: boolean; skus: number };
type Sku = { sku: string; descricao: string; motoId: number; preCadastro: boolean; categoriaId: number | null; origem: string | null; sugestaoId: number | null; termo: string; noPadrao: boolean };
type Situacao = 'pendentes' | 'semregra' | 'gravados' | 'todos';
const POR_PAGINA = 100;

const card: any = { background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 12, padding: 14 };
const entrada: any = { padding: '7px 10px', border: '1px solid var(--border)', borderRadius: 8, fontSize: 13, background: 'var(--white)', fontFamily: 'inherit', color: 'var(--gray-800)', minWidth: 0 };
const botao: any = { padding: '7px 14px', borderRadius: 8, fontSize: 12.5, fontWeight: 700, cursor: 'pointer', border: '1px solid var(--border)', background: 'var(--white)', color: 'var(--gray-700)', fontFamily: 'inherit' };
const botaoForte: any = { ...botao, background: 'var(--gray-800)', borderColor: 'var(--gray-800)', color: '#fff' };
const th: any = { textAlign: 'left', padding: '8px 10px', fontSize: 10.5, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '.5px', fontWeight: 600, borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap' };
const td: any = { padding: '7px 10px', fontSize: 12.5, color: 'var(--gray-800)', borderBottom: '1px solid var(--gray-100)' };
const rotulo: any = { fontSize: 11, fontWeight: 600, color: 'var(--gray-500)', marginBottom: 4, display: 'block' };

async function chamar(caminho: string, init?: RequestInit) {
  const resp = await fetch(`${API_BASE}/categorias-peca${caminho}`, { credentials: 'include', ...init, headers: { 'Content-Type': 'application/json' } });
  const d = await resp.json().catch(() => ({}));
  if (!resp.ok || d.ok === false) throw new Error(d.error || `Erro ${resp.status}`);
  return d;
}

export default function CategoriasPecaTab() {
  const [sub, setSub] = useState<'cadastro' | 'skus'>('cadastro');
  const [categorias, setCategorias] = useState<Categoria[]>([]);
  const [itens, setItens] = useState<Sku[]>([]);
  const [motos, setMotos] = useState<{ id: number; nome: string }[]>([]);
  const [carregando, setCarregando] = useState(false);
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState('');
  const [aviso, setAviso] = useState('');
  const [editando, setEditando] = useState<Partial<Categoria> | null>(null);
  const [fonte, setFonte] = useState<'propria' | 'nuvemshop'>('propria');

  const [busca, setBusca] = useState('');
  const [motoId, setMotoId] = useState(0);
  const [catFiltro, setCatFiltro] = useState(0);
  const [situacao, setSituacao] = useState<Situacao>('semregra');
  const [pagina, setPagina] = useState(0);
  const [escolhas, setEscolhas] = useState<Record<string, number>>({});
  const [marcados, setMarcados] = useState<Record<string, boolean>>({});

  async function carregarCategorias() {
    const d = await chamar('');
    setCategorias(d.categorias || []);
  }
  async function carregarSkus() {
    setCarregando(true); setErro('');
    try {
      const d = await chamar('/skus');
      setItens(d.itens || []); setMotos(d.motos || []); setEscolhas({}); setMarcados({});
    } catch (e: any) { setErro(e.message); }
    setCarregando(false);
  }
  useEffect(() => { carregarCategorias().catch((e) => setErro(e.message)); chamar('/config').then((d) => setFonte(d.fonte === 'nuvemshop' ? 'nuvemshop' : 'propria')).catch(() => {}); }, []);
  async function trocarFonte(nova: 'propria' | 'nuvemshop') {
    if (nova === fonte) return;
    if (!confirm(nova === 'nuvemshop'
      ? 'Voltar os relatórios (Curva ABC, Markup e Faturamento Geral) para as categorias da Nuvemshop?\n\nAs categorias de peça daqui continuam guardadas; é só trocar de novo para usar.'
      : 'Usar as categorias de peça (as 11 daqui) nos relatórios?')) return;
    try { await chamar('/config', { method: 'POST', body: JSON.stringify({ fonte: nova }) }); setFonte(nova); setAviso(nova === 'propria' ? 'Relatórios usando as categorias de peça. Recarregue a página para as abas da Nuvemshop saírem do menu.' : 'Relatórios voltaram para as categorias da Nuvemshop. Recarregue a página para as abas antigas voltarem ao menu.'); }
    catch (e: any) { setErro(e.message); }
  }
  useEffect(() => { if (sub === 'skus') carregarSkus(); }, [sub]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setPagina(0); setMarcados({}); }, [busca, motoId, catFiltro, situacao]);

  const nomeCat = (id: number | null) => categorias.find((c) => c.id === id)?.nome || '—';
  const escolhida = (i: Sku) => escolhas[i.sku] ?? i.categoriaId ?? i.sugestaoId ?? 0;

  const filtrados = useMemo(() => {
    const q = busca.trim().toLowerCase();
    return itens.filter((i) => {
      if (situacao === 'pendentes' && i.categoriaId) return false;
      if (situacao === 'semregra' && (!i.noPadrao || i.origem === 'manual')) return false;
      if (situacao === 'gravados' && !i.categoriaId) return false;
      if (motoId && i.motoId !== motoId) return false;
      if (catFiltro && (i.categoriaId ?? i.sugestaoId) !== catFiltro) return false;
      if (q && !`${i.sku} ${i.descricao}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [itens, busca, motoId, catFiltro, situacao]);

  const paginas = Math.max(1, Math.ceil(filtrados.length / POR_PAGINA));
  const paginaAtual = Math.min(pagina, paginas - 1);
  const visiveis = filtrados.slice(paginaAtual * POR_PAGINA, (paginaAtual + 1) * POR_PAGINA);
  const selecionados = filtrados.filter((i) => marcados[i.sku]);
  const pendentes = itens.filter((i) => !i.categoriaId).length;
  const semRegra = itens.filter((i) => i.noPadrao && i.origem !== 'manual').length;

  async function gravar(lista: Sku[]) {
    const envio = lista
      .map((i) => ({ sku: i.sku, categoriaId: escolhida(i), origem: escolhida(i) === i.sugestaoId ? 'regra' : 'manual' }))
      .filter((i) => i.categoriaId);
    if (!envio.length) return;
    setSalvando(true); setErro(''); setAviso('');
    try {
      const d = await chamar('/skus', { method: 'POST', body: JSON.stringify({ itens: envio }) });
      const gravados = new Map<string, { categoriaId: number; origem: string }>(envio.map((e) => [e.sku, e] as [string, { categoriaId: number; origem: string }]));
      setItens((prev) => prev.map((i) => (gravados.has(i.sku) ? { ...i, categoriaId: gravados.get(i.sku)!.categoriaId, origem: gravados.get(i.sku)!.origem } : i)));
      setMarcados({}); setEscolhas((prev) => { const n = { ...prev }; envio.forEach((e) => delete n[e.sku]); return n; });
      setAviso(`${d.gravados} SKU(s) gravado(s).`);
      carregarCategorias().catch(() => {});
    } catch (e: any) { setErro(e.message); }
    setSalvando(false);
  }

  // Linha ja gravada: trocar a categoria salva na hora. Pendente: so guarda a escolha ate gravar.
  function trocar(i: Sku, categoriaId: number) {
    setEscolhas((prev) => ({ ...prev, [i.sku]: categoriaId }));
    if (!i.categoriaId) return;
    chamar('/skus', { method: 'POST', body: JSON.stringify({ itens: [{ sku: i.sku, categoriaId, origem: 'manual' }] }) })
      .then(() => { setItens((prev) => prev.map((x) => (x.sku === i.sku ? { ...x, categoriaId, origem: 'manual' } : x))); setAviso(`${i.sku} atualizado.`); carregarCategorias().catch(() => {}); })
      .catch((e: any) => setErro(e.message));
  }

  async function salvarCategoria() {
    if (!editando) return;
    setSalvando(true); setErro('');
    try {
      const d = await chamar('', { method: 'POST', body: JSON.stringify(editando) });
      setEditando(null);
      await carregarCategorias();
      setAviso(d?.reclassificados ? `Categoria salva. ${d.reclassificados} SKU(s) reclassificado(s) automaticamente.` : 'Categoria salva. Nenhum SKU mudou de categoria.');
      if (sub === 'skus') carregarSkus();
    } catch (e: any) { alert(e.message); }
    setSalvando(false);
  }

  async function excluir(c: Categoria) {
    if (!confirm(`Excluir a categoria "${c.nome}"?${c.skus ? `\n\n${c.skus} SKU(s) dela serão reclassificados automaticamente nas outras categorias.` : ''}`)) return;
    setErro('');
    try { await chamar(`/${c.id}`, { method: 'DELETE' }); await carregarCategorias(); setAviso('Categoria excluída; os SKUs dela foram reclassificados.'); }
    catch (e: any) { setErro(e.message); }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" style={sub === 'cadastro' ? botaoForte : botao} onClick={() => setSub('cadastro')}>Cadastro</button>
        <button type="button" style={sub === 'skus' ? botaoForte : botao} onClick={() => setSub('skus')}>Classificar SKUs</button>
        <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--gray-500)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          Relatórios (Curva ABC, Markup, Faturamento) usam:
          <span style={{ display: 'inline-flex', border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
            {([['propria', 'Categorias de peça'], ['nuvemshop', 'Nuvemshop (antigo)']] as const).map(([k, rot]) => (
              <button key={k} type="button" onClick={() => trocarFonte(k)} style={{ border: 'none', padding: '6px 11px', fontSize: 12, fontWeight: 700, cursor: 'pointer', background: fonte === k ? 'var(--gray-800)' : 'var(--white)', color: fonte === k ? '#fff' : 'var(--gray-600)' }}>{rot}</button>
            ))}
          </span>
        </span>
      </div>
      <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: -6 }}>
        Tudo é classificado sozinho pelas palavras de cada categoria: se você editar uma categoria ou as palavras, os SKUs são reclassificados automaticamente. O que você escolher à mão num SKU fica fixo.
      </div>
      {erro ? <div style={{ background: '#fff7f7', color: '#b91c1c', border: '1px solid #fecaca', borderRadius: 10, padding: '9px 12px', fontSize: 12.5 }}>{erro}</div> : null}
      {aviso ? <div style={{ background: '#f0fdf4', color: '#15803d', border: '1px solid #bbf7d0', borderRadius: 10, padding: '9px 12px', fontSize: 12.5 }}>{aviso}</div> : null}

      {sub === 'cadastro' ? (
        <div style={{ ...card, padding: 0, overflowX: 'auto' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 12, gap: 10, flexWrap: 'wrap' }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--gray-800)' }}>{categorias.length} categorias</div>
            <button type="button" style={botaoForte} onClick={() => setEditando({ nome: '', itens: '', observacao: '', padrao: false })}>+ Nova categoria</button>
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 720 }}>
            <thead><tr><th style={th}>Categoria</th><th style={th}>O que contém</th><th style={{ ...th, textAlign: 'right' }}>SKUs</th><th style={{ ...th, textAlign: 'right' }}>Ações</th></tr></thead>
            <tbody>
              {categorias.map((c) => (
                <tr key={c.id}>
                  <td style={{ ...td, fontWeight: 700, whiteSpace: 'nowrap', verticalAlign: 'top' }}>{c.nome}{c.padrao ? <span title="Recebe tudo que não se encaixar nas outras" style={{ marginLeft: 6, fontSize: 10, background: '#fef3c7', color: '#92400e', padding: '1px 6px', borderRadius: 99 }}>padrão</span> : null}</td>
                  <td style={td}>
                    {c.observacao ? <div style={{ color: 'var(--gray-600)', marginBottom: 3 }}>{c.observacao}</div> : null}
                    <div style={{ fontSize: 11.5, color: 'var(--gray-400)', lineHeight: 1.5 }}>{c.itens.split('\n').filter(Boolean).join(' · ')}</div>
                  </td>
                  <td style={{ ...td, textAlign: 'right', verticalAlign: 'top' }}>{c.skus}</td>
                  <td style={{ ...td, textAlign: 'right', whiteSpace: 'nowrap', verticalAlign: 'top' }}>
                    <button type="button" style={botao} onClick={() => setEditando(c)}>Editar</button>{' '}
                    {c.padrao ? null : <button type="button" style={{ ...botao, color: '#b91c1c', borderColor: '#fecaca' }} onClick={() => excluir(c)}>Excluir</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <>
          <div style={{ ...card, display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div>
              <label style={rotulo}>Situação</label>
              <select style={entrada} value={situacao} onChange={(e) => setSituacao(e.target.value as Situacao)}>
                <option value="pendentes">Pendentes de gravar ({pendentes})</option>
                <option value="semregra">Só as sem regra ({semRegra})</option>
                <option value="gravados">Gravados ({itens.length - pendentes})</option>
                <option value="todos">Todos ({itens.length})</option>
              </select>
            </div>
            <div>
              <label style={rotulo}>Categoria</label>
              <select style={entrada} value={catFiltro} onChange={(e) => setCatFiltro(Number(e.target.value))}>
                <option value={0}>Todas</option>
                {categorias.map((c) => <option key={c.id} value={c.id}>{c.nome}</option>)}
              </select>
            </div>
            <div>
              <label style={rotulo}>Moto</label>
              <select style={{ ...entrada, maxWidth: 260 }} value={motoId} onChange={(e) => setMotoId(Number(e.target.value))}>
                <option value={0}>Todas</option>
                {motos.map((m) => <option key={m.id} value={m.id}>{m.nome}</option>)}
              </select>
            </div>
            <div style={{ flex: '1 1 180px' }}>
              <label style={rotulo}>SKU ou descrição</label>
              <input style={{ ...entrada, width: '100%' }} value={busca} onChange={(e) => setBusca(e.target.value)} />
            </div>
            <button type="button" style={botao} disabled={salvando || !selecionados.length} onClick={() => gravar(selecionados)}>Gravar selecionados ({selecionados.length})</button>
            <button type="button" style={{ ...botaoForte, opacity: salvando ? 0.6 : 1 }} disabled={salvando || !filtrados.some((i) => !i.categoriaId)} onClick={() => {
              const lista = filtrados.filter((i) => !i.categoriaId);
              if (confirm(`Gravar a categoria mostrada em ${lista.length} SKU(s) pendentes deste filtro?`)) gravar(lista);
            }}>{salvando ? 'Gravando...' : `Gravar pendentes do filtro (${filtrados.filter((i) => !i.categoriaId).length})`}</button>
          </div>

          <div style={{ ...card, padding: 0, overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 860 }}>
              <thead>
                <tr>
                  <th style={{ ...th, width: 32 }}>
                    <input type="checkbox" checked={visiveis.length > 0 && visiveis.every((i) => marcados[i.sku])} onChange={(e) => setMarcados((prev) => { const n = { ...prev }; visiveis.forEach((i) => { n[i.sku] = e.target.checked; }); return n; })} />
                  </th>
                  <th style={th}>SKU</th><th style={th}>Descrição</th><th style={th}>Categoria</th><th style={th}>Por quê</th><th style={th}>Situação</th>
                </tr>
              </thead>
              <tbody>
                {visiveis.map((i) => (
                  <tr key={i.sku}>
                    <td style={td}><input type="checkbox" checked={Boolean(marcados[i.sku])} onChange={(e) => setMarcados((prev) => ({ ...prev, [i.sku]: e.target.checked }))} /></td>
                    <td style={{ ...td, fontFamily: 'JetBrains Mono, monospace', fontWeight: 700, color: 'var(--blue-500)', whiteSpace: 'nowrap' }}>{i.sku}</td>
                    <td style={td}>{i.descricao}{i.preCadastro ? <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--gray-400)' }}>(pré-cadastro)</span> : null}</td>
                    <td style={td}>
                      <select style={{ ...entrada, padding: '4px 6px', fontSize: 12 }} value={escolhida(i)} onChange={(e) => trocar(i, Number(e.target.value))}>
                        {categorias.map((c) => <option key={c.id} value={c.id}>{c.nome}</option>)}
                      </select>
                    </td>
                    <td style={{ ...td, fontSize: 11.5, color: i.noPadrao ? '#b45309' : 'var(--gray-500)' }}>{i.noPadrao ? 'sem regra: caiu na padrão' : `"${i.termo}"${i.categoriaId && i.categoriaId !== i.sugestaoId ? ` → regra diz ${nomeCat(i.sugestaoId)}` : ''}`}</td>
                    <td style={{ ...td, whiteSpace: 'nowrap', fontWeight: 700, fontSize: 11.5, color: i.categoriaId ? '#15803d' : 'var(--gray-400)' }}>{i.categoriaId ? (i.origem === 'manual' ? 'Gravado (manual)' : 'Gravado') : 'Pendente'}</td>
                  </tr>
                ))}
                {!visiveis.length ? <tr><td colSpan={6} style={{ ...td, textAlign: 'center', padding: 28, color: 'var(--gray-400)' }}>{carregando ? 'Carregando...' : 'Nenhum SKU neste filtro.'}</td></tr> : null}
              </tbody>
            </table>
          </div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', justifyContent: 'flex-end', fontSize: 12.5, color: 'var(--gray-500)' }}>
            <span>{filtrados.length} SKU(s) · página {paginaAtual + 1} de {paginas}</span>
            <button type="button" style={botao} disabled={paginaAtual === 0} onClick={() => setPagina(paginaAtual - 1)}>Anterior</button>
            <button type="button" style={botao} disabled={paginaAtual >= paginas - 1} onClick={() => setPagina(paginaAtual + 1)}>Próxima</button>
          </div>
        </>
      )}

      {editando ? (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(10,10,10,.5)', zIndex: 300, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
          <div style={{ ...card, width: 560, maxWidth: '100%', maxHeight: '90vh', overflowY: 'auto', padding: 20 }}>
            <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 12 }}>{editando.id ? 'Editar categoria' : 'Nova categoria'}</div>
            <label style={rotulo}>Nome</label>
            <input style={{ ...entrada, width: '100%', marginBottom: 10 }} value={editando.nome || ''} onChange={(e) => setEditando({ ...editando, nome: e.target.value })} />
            <label style={rotulo}>Descrição / o que não entra</label>
            <textarea style={{ ...entrada, width: '100%', minHeight: 60, marginBottom: 10 }} value={editando.observacao || ''} onChange={(e) => setEditando({ ...editando, observacao: e.target.value })} />
            <label style={rotulo}>Itens contidos (1 por linha) — é por eles que o sistema sugere a categoria</label>
            <textarea style={{ ...entrada, width: '100%', minHeight: 220, marginBottom: 10 }} value={editando.itens || ''} onChange={(e) => setEditando({ ...editando, itens: e.target.value })} />
            <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12.5, marginBottom: 14 }}>
              <input type="checkbox" checked={Boolean(editando.padrao)} onChange={(e) => setEditando({ ...editando, padrao: e.target.checked })} />
              Categoria padrão (recebe tudo que não se encaixar nas outras)
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" style={botao} onClick={() => setEditando(null)}>Cancelar</button>
              <button type="button" style={botaoForte} disabled={salvando} onClick={salvarCategoria}>{salvando ? 'Salvando...' : 'Salvar'}</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
