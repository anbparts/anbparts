'use client';

// Aba "Copiar Moto": escolhe origem/destino, revisa as pecas e envia em massa para o Pre-Cadastro.
import { useEffect, useRef, useState } from 'react';
import { API_BASE } from '@/lib/api-base';

const API = API_BASE;
const COR = { verde: '#16a34a', amarelo: '#f59e0b', vermelho: '#dc2626', cinza: '#cbd5e1', azul: '#2563eb', roxo: '#7c3aed' };

const CAMPOS = [
  { id: 'descricaoPeca', nome: 'Texto do anúncio da ORIGEM', dica: 'Desmarcado: usa o texto configurado na moto de destino' },
  { id: 'precoVenda', nome: 'Preço', dica: 'Preço atual do anúncio no Bling' },
  { id: 'estoque', nome: 'Quantidade', dica: 'Total de unidades da origem' },
  { id: 'condicao', nome: 'Condição', dica: 'Usado ou novo' },
  { id: 'peso', nome: 'Peso', dica: 'Em kg' },
  { id: 'dimensoes', nome: 'Medidas', dica: 'Largura, altura e profundidade' },
  { id: 'numeroPeca', nome: 'Número da peça', dica: 'Código do fabricante' },
  { id: 'categoriaML', nome: 'Categoria do Mercado Livre', dica: 'Se vazia, é sugerida pelo título' },
  { id: 'urlRef', nome: 'URL de referência', dica: '' },
  { id: 'localizacao', nome: 'Localização', dica: 'Vem desmarcada' },
];
const DESMARCADOS = ['descricaoPeca', 'localizacao'];
const camposPadrao = () => CAMPOS.filter((c) => DESMARCADOS.indexOf(c.id) < 0).map((c) => c.id);

// Campos editaveis de um item (os mesmos que o servidor aceita).
const EDITAVEIS = ['titulo', 'descricaoPeca', 'precoVenda', 'condicao', 'peso', 'largura', 'altura', 'profundidade', 'numeroPeca', 'localizacao', 'estoque', 'urlRef', 'sucata', 'pecaRestrita', 'detranEtiqueta', 'tipoPecaAvulsa', 'numeroMotor'];
const NUMERICOS = ['precoVenda', 'peso', 'largura', 'altura', 'profundidade'];
const diferentes = (a: any, b: any) => String(a ?? '') !== String(b ?? '');

const NOMES_CAMPOS: Record<string, string> = {
  titulo: 'Título', descricaoPeca: 'Texto do anúncio', precoVenda: 'Preço', condicao: 'Condição', peso: 'Peso', largura: 'Largura',
  altura: 'Altura', profundidade: 'Profundidade', numeroPeca: 'Nº da peça', localizacao: 'Localização', estoque: 'Quantidade',
  urlRef: 'URL ref.', sucata: 'Sucata', pecaRestrita: 'Restrita', detranEtiqueta: 'Etiqueta Detran', tipoPecaAvulsa: 'Tipo de peça',
  numeroMotor: 'Nº do motor', situacao: 'Situação',
};

const card: any = { background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 14, padding: 18 };
const input: any = { width: '100%', background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 7, padding: '6px 9px', fontSize: 12.5, fontFamily: 'Inter, sans-serif', outline: 'none', color: 'var(--gray-800)', boxSizing: 'border-box' };
const rotulo: any = { fontSize: 10, fontWeight: 600, color: 'var(--gray-500)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 3, display: 'block' };
const botao = (bg: string, cor = '#fff', desligado = false): any => ({ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '8px 15px', borderRadius: 8, fontSize: 12.5, fontWeight: 600, border: `1px solid ${bg === 'var(--white)' ? 'var(--border)' : bg}`, background: bg, color: cor, cursor: desligado ? 'default' : 'pointer', opacity: desligado ? 0.45 : 1, fontFamily: 'Inter, sans-serif' });
const selo = (cor: string, fundo: string): any => ({ fontSize: 10.5, fontWeight: 700, color: cor, background: fundo, borderRadius: 10, padding: '2px 8px', whiteSpace: 'nowrap' });

async function chamar(caminho: string, metodo = 'GET', corpo?: any) {
  const resp = await fetch(`${API}/cadastro/copia-moto${caminho}`, {
    method: metodo,
    credentials: 'include',
    headers: corpo ? { 'Content-Type': 'application/json' } : undefined,
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const d = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(d.error || 'Erro na comunicação com o servidor');
  return d;
}

const dataBr = (v: any) => (v ? new Date(v).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
const percentual = (feito: number, total: number) => (total > 0 ? Math.floor((feito / total) * 100) : 0);

function numeroBr(v: string) {
  const t = v.replace(/[^\d.,]/g, '');
  return t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t;
}

function Anel({ fatias, total, tamanho, centro, legenda, claro }: { fatias: { valor: number; cor: string }[]; total: number; tamanho: number; centro: string; legenda?: string; claro?: boolean }) {
  const raio = 42;
  const volta = 2 * Math.PI * raio;
  let inicio = 0;
  return (
    <svg width={tamanho} height={tamanho} viewBox="0 0 100 100" style={{ flexShrink: 0 }}>
      <circle cx="50" cy="50" r={raio} fill="none" stroke={claro ? 'rgba(255,255,255,.14)' : '#eef2f7'} strokeWidth="11" />
      {total > 0 && fatias.filter((f) => f.valor > 0).map((f, i) => {
        const parte = (f.valor / total) * volta;
        const el = <circle key={i} cx="50" cy="50" r={raio} fill="none" stroke={f.cor} strokeWidth="11" strokeDasharray={`${parte} ${volta - parte}`} strokeDashoffset={-inicio} transform="rotate(-90 50 50)" style={{ transition: 'stroke-dasharray .5s ease, stroke-dashoffset .5s ease' }} />;
        inicio += parte;
        return el;
      })}
      <text x="50" y={legenda ? 49 : 56} textAnchor="middle" fontSize="19" fontWeight="800" fill={claro ? '#fff' : '#111827'}>{centro}</text>
      {legenda && <text x="50" y="63" textAnchor="middle" fontSize="8.5" fill={claro ? 'rgba(255,255,255,.65)' : '#6b7280'}>{legenda}</text>}
    </svg>
  );
}

function Barra({ fatias, total }: { fatias: { valor: number; cor: string }[]; total: number }) {
  return (
    <div style={{ display: 'flex', height: 8, borderRadius: 8, overflow: 'hidden', background: '#eef2f7' }}>
      {total > 0 && fatias.map((f, i) => <div key={i} style={{ width: `${(f.valor / total) * 100}%`, background: f.cor, transition: 'width .4s ease' }} />)}
    </div>
  );
}

// Mesmo editor do cadastro manual: mostra o texto formatado, com negrito, italico e sublinhado.
function EditorTexto({ html, travado, onMudar }: { key?: string; html: string; travado: boolean; onMudar: (v: string) => void }) {
  const area = useRef<HTMLDivElement>(null);
  const inicial = useRef(html);
  useEffect(() => { if (area.current) area.current.innerHTML = inicial.current; }, []);
  const formatos: [string, string, any][] = [['bold', 'B', { fontWeight: 800 }], ['italic', 'I', { fontStyle: 'italic' }], ['underline', 'U', { textDecoration: 'underline' }]];
  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 7, overflow: 'hidden', background: 'var(--white)' }}>
      {!travado && (
        <div style={{ display: 'flex', gap: 4, padding: '6px 10px', background: '#f8fafc', borderBottom: '1px solid var(--border)' }}>
          {formatos.map(([cmd, nome, estilo]) => (
            <button key={cmd} type="button" onMouseDown={(e) => { e.preventDefault(); document.execCommand(cmd, false); onMudar(area.current?.innerHTML || ''); }}
              style={{ ...estilo, border: '1px solid var(--border)', background: 'var(--white)', borderRadius: 4, padding: '3px 10px', fontSize: 13, cursor: 'pointer', fontFamily: 'serif' }}>{nome}</button>
          ))}
        </div>
      )}
      <div ref={area} contentEditable={!travado} suppressContentEditableWarning
        onInput={() => onMudar(area.current?.innerHTML || '')}
        style={{ padding: '10px 12px', fontSize: 12.5, color: 'var(--gray-800)', minHeight: 130, maxHeight: 340, overflowY: 'auto', whiteSpace: 'pre-wrap', outline: 'none' }} />
    </div>
  );
}

export default function CopiarMoto({ isPhone, tiposDetran, onCriado }: { isPhone: boolean; tiposDetran: string[]; onCriado: () => void }) {
  const [tela, setTela] = useState<'inicio' | 'nova' | 'revisao'>('inicio');
  const [copias, setCopias] = useState<any[]>([]);
  const [carregandoLista, setCarregandoLista] = useState(true);

  // assistente
  const [motos, setMotos] = useState<any[]>([]);
  const [passo, setPasso] = useState<1 | 2>(1);
  const [origemId, setOrigemId] = useState('');
  const [destinoId, setDestinoId] = useState('');
  const [campos, setCampos] = useState<string[]>(camposPadrao);
  const [criando, setCriando] = useState(false);

  // revisao
  const [copia, setCopia] = useState<any>(null);
  const [itens, setItens] = useState<any[]>([]);
  const [carregandoItens, setCarregandoItens] = useState(false);
  const [faltaBling, setFaltaBling] = useState(0);
  const [filtro, setFiltro] = useState('pendentes');
  const [busca, setBusca] = useState('');
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [aberto, setAberto] = useState<number | null>(null);
  const [envio, setEnvio] = useState<null | { total: number; feitos: number; ok: number; erros: number; atual: string; fim: boolean }>(null);
  // alteracoes feitas no Detalhes e ainda nao salvas, por item (nao se perdem ao fechar o painel ou trocar de filtro)
  const [rascunhos, setRascunhos] = useState<Record<number, Record<string, any>>>({});
  const [versaoEditor, setVersaoEditor] = useState(0);
  const parar = useRef(false);
  const salvando = useRef<Promise<any>[]>([]);
  const copiaAberta = useRef<number | null>(null);

  async function carregarLista() {
    setCarregandoLista(true);
    try { setCopias((await chamar('')).copias); } catch (e: any) { alert(e.message); }
    setCarregandoLista(false);
  }
  useEffect(() => { carregarLista(); return () => { copiaAberta.current = null; parar.current = true; }; }, []);

  function voltar(semPerguntar?: any) {
    if (semPerguntar !== true && tela === 'revisao' && Object.keys(rascunhos).length && !confirm('Há alterações não salvas no Detalhes. Sair e perder essas alterações?')) return;
    setRascunhos({});
    copiaAberta.current = null;
    setTela('inicio');
    carregarLista();
  }

  async function novaCopia() {
    setPasso(1); setOrigemId(''); setDestinoId('');
    setCampos(camposPadrao());
    setTela('nova');
    try { setMotos((await chamar('/motos')).motos); } catch (e: any) { alert(e.message); }
  }

  async function lerCopia(id: number) {
    const d = await chamar(`/${id}`);
    if (copiaAberta.current !== id) return null;
    setCopia(d.copia);
    setItens(d.itens);
    return d;
  }

  async function abrirCopia(id: number) {
    copiaAberta.current = id;
    setTela('revisao'); setCopia(null); setItens([]); setSel(new Set()); setAberto(null); setRascunhos({}); setBusca(''); setFiltro('pendentes'); setFaltaBling(0);
    setCarregandoItens(true);
    try {
      const d = await lerCopia(id);
      setCarregandoItens(false);
      if (!d) return;
      if (d.copia.status === 'encerrada') setFiltro('todos');
      let restantes = d.itens.filter((i: any) => !i.carregado).length;
      // completa os dados que vem do Bling, em lotes, sem travar a tela
      while (restantes > 0 && copiaAberta.current === id) {
        setFaltaBling(restantes);
        const r = await chamar(`/${id}/carregar`, 'POST');
        if (copiaAberta.current !== id) return;
        restantes = r.restantes;
        await lerCopia(id);
      }
      setFaltaBling(0);
    } catch (e: any) {
      setCarregandoItens(false);
      alert(e.message);
    }
  }

  async function iniciar() {
    setCriando(true);
    try {
      const d = await chamar('', 'POST', { origemId: Number(origemId), destinoId: Number(destinoId), campos });
      if (d.jaExistia) alert('Já existe uma cópia em andamento com essas duas motos. Abrindo ela.');
      if (d.avisoBling) alert(d.avisoBling);
      await abrirCopia(d.id);
    } catch (e: any) { alert(e.message); }
    setCriando(false);
  }

  async function excluir(c: any) {
    const criados = c.criados || 0;
    const msg = criados > 0
      ? `Desistir do que falta nesta cópia?\n\nOs itens não enviados serão removidos. Os ${criados} já criados continuam no Pré-Cadastro e no histórico (para apagar, use Eliminar na aba SKU).`
      : 'Excluir esta cópia?\n\nNada foi criado no Pré-Cadastro ainda, então ela some por completo.';
    if (!confirm(msg)) return;
    try {
      await chamar(`/${c.id}`, 'DELETE');
      voltar(true);
    } catch (e: any) { alert(e.message); }
  }

  function salvar(item: any, mudanca: Record<string, any>) {
    setItens((lista) => lista.map((i) => (i.id === item.id ? { ...i, dados: { ...i.dados, ...mudanca } } : i)));
    const p = chamar(`/itens/${item.id}`, 'PUT', mudanca)
      .then((d) => { setItens((lista) => lista.map((i) => (i.id === item.id ? { ...i, dados: d.item.dados, historico: d.item.historico } : i))); return true; })
      .catch((e) => { alert(`${item.skuOrigem}: ${e.message}`); return lerCopia(item.copiaId).then(() => false); });
    salvando.current.push(p);
    return p;
  }

  // mudanca no Detalhes: fica em rascunho; voltando ao valor salvo, sai do rascunho
  function rascunhar(item: any, mudanca: Record<string, any>) {
    setRascunhos((atual) => {
      const r = { ...(atual[item.id] || {}), ...mudanca };
      for (const campo of Object.keys(r)) if (!diferentes(r[campo], item.dados[campo])) delete r[campo];
      const novo = { ...atual };
      if (Object.keys(r).length) novo[item.id] = r; else delete novo[item.id];
      return novo;
    });
  }

  function descartarRascunho(id: number) {
    setRascunhos((atual) => { const novo = { ...atual }; delete novo[id]; return novo; });
    setVersaoEditor((v) => v + 1);
  }

  async function salvarRascunho(item: any) {
    const r = { ...(rascunhos[item.id] || {}) };
    for (const campo of NUMERICOS) if (typeof r[campo] === 'string') r[campo] = numeroBr(r[campo]);
    if (await salvar(item, r)) descartarRascunho(item.id);
  }

  async function voltarAoOriginal(item: any) {
    if (!confirm(`Voltar ${item.skuOrigem} para o que veio da cópia? As alterações salvas deste SKU serão desfeitas.`)) return;
    const mudanca: Record<string, any> = {};
    for (const campo of EDITAVEIS) if (diferentes(item.original[campo], item.dados[campo])) mudanca[campo] = item.original[campo] ?? '';
    if (!Object.keys(mudanca).length || await salvar(item, mudanca)) descartarRascunho(item.id);
  }

  async function situacao(ids: number[], status: 'descartado' | 'pendente') {
    if (!ids.length || !copia) return;
    try {
      await chamar(`/${copia.id}/situacao`, 'POST', { ids, status });
      setSel(new Set());
      await lerCopia(copia.id);
    } catch (e: any) { alert(e.message); }
  }

  async function enviar(ids: number[]) {
    await Promise.all(salvando.current);
    salvando.current = [];
    const d = await lerCopia(copia.id);
    if (!d) return;
    const fila = d.itens.filter((i: any) => ids.includes(i.id) && i.carregado && (i.status === 'pendente' || i.status === 'erro'));
    if (!fila.length) return alert('Nada para enviar na seleção.');
    const naoSalvos = fila.filter((i: any) => rascunhos[i.id]).map((i: any) => i.skuOrigem);
    if (naoSalvos.length) return alert(`Há alterações não salvas no Detalhes de: ${naoSalvos.join(', ')}.\nSalve ou cancele antes de enviar.`);
    const restritas = fila.filter((i: any) => i.dados.pecaRestrita).length;
    const sucatas = fila.filter((i: any) => i.dados.sucata).length;
    const semPreco = fila.filter((i: any) => !i.dados.precoVenda).length;
    const repetidos = fila.filter((i: any) => i.jaExiste).length;
    const pesados = fila.filter((i: any) => Number(i.dados.peso) >= 100).length;
    const linhas = [
      `Criar ${fila.length} SKU(s) no Pré-Cadastro da ${copia.destino}?`, '',
      `• ${fila.length - restritas - sucatas} normais (Bling + pasta no Drive)`,
      sucatas ? `• ${sucatas} de sucata (pasta no Drive, sem Bling)` : '',
      restritas ? `• ${restritas} restritas (sem Bling e sem pasta)` : '',
      semPreco ? `\n⚠ ${semPreco} sem preço` : '',
      repetidos ? `\n⚠ ${repetidos} com nome que já existe no destino` : '',
      pesados ? `\n⚠ ${pesados} com 100 kg ou mais: o peso é em QUILOS, confira` : '',
    ].filter(Boolean);
    if (!confirm(linhas.join('\n'))) return;

    parar.current = false;
    let ok = 0;
    let erros = 0;
    for (let n = 0; n < fila.length; n += 1) {
      if (parar.current) break;
      setEnvio({ total: fila.length, feitos: n, ok, erros, atual: fila[n].dados.titulo, fim: false });
      try {
        const r = await chamar(`/itens/${fila[n].id}/processar`, 'POST');
        if (r.ok) ok += 1; else erros += 1;
      } catch { erros += 1; }
    }
    setEnvio({ total: fila.length, feitos: ok + erros, ok, erros, atual: '', fim: true });
    setSel(new Set());
    await lerCopia(copia.id);
    onCriado();
  }

  // ───────────────────────── tela inicial ─────────────────────────
  if (tela === 'inicio') {
    const tot = copias.reduce((a, c) => ({ criados: a.criados + c.criados, pendentes: a.pendentes + c.pendentes, erros: a.erros + c.erros }), { criados: 0, pendentes: 0, erros: 0 });
    const validos = tot.criados + tot.pendentes + tot.erros;
    const emAndamento = copias.filter((c) => c.status === 'aberta' && c.pendentes + c.erros > 0);
    const historico = copias.filter((c) => !emAndamento.includes(c));
    const cartao = (c: any) => {
      const total = c.total - c.descartados;
      const pct = percentual(c.criados, total);
      const concluida = c.pendentes + c.erros === 0;
      const fatias = [{ valor: c.criados, cor: COR.verde }, { valor: c.erros, cor: COR.vermelho }, { valor: c.pendentes, cor: COR.amarelo }];
      return (
        <div key={c.id} style={{ ...card, display: 'flex', flexDirection: 'column', gap: 12, borderTop: `4px solid ${concluida ? COR.verde : COR.amarelo}`, boxShadow: '0 6px 18px rgba(15,23,42,.06)' }}>
          <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
            <Anel fatias={fatias} total={total} tamanho={86} centro={`${pct}%`} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 11.5, color: 'var(--gray-500)' }}>{c.origem}</div>
              <div style={{ fontSize: 14.5, fontWeight: 800, color: 'var(--gray-800)', margin: '2px 0' }}>➜ {c.destino}</div>
              <div style={{ fontSize: 11, color: 'var(--gray-400)' }}>#{c.id} · {dataBr(c.criadoEm)}{c.criadoPor ? ` · ${c.criadoPor}` : ''}</div>
            </div>
          </div>
          <Barra fatias={fatias} total={total} />
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <span style={selo('#166534', '#dcfce7')}>✓ {c.criados} no Pré-Cadastro</span>
            {c.pendentes > 0 && <span style={selo('#92400e', '#fef3c7')}>{c.pendentes} pendentes</span>}
            {c.erros > 0 && <span style={selo('#991b1b', '#fee2e2')}>{c.erros} com erro</span>}
            {c.descartados > 0 && <span style={selo('#475569', '#f1f5f9')}>{c.descartados} descartados</span>}
            {c.status === 'encerrada' && <span style={selo('#475569', '#f1f5f9')}>encerrada</span>}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button style={{ ...botao(concluida ? 'var(--white)' : '#111827', concluida ? 'var(--gray-700)' : '#fff'), flex: 1 }} onClick={() => abrirCopia(c.id)}>{concluida ? 'Ver histórico' : 'Continuar revisão →'}</button>
            {c.status === 'aberta' && !concluida && <button style={botao('var(--white)', COR.vermelho)} onClick={() => excluir(c)}>Excluir</button>}
            {concluida && c.criados === 0 && <button style={botao('var(--white)', COR.vermelho)} onClick={() => excluir(c)}>Excluir</button>}
          </div>
        </div>
      );
    };
    const grade: any = { display: 'grid', gridTemplateColumns: isPhone ? '1fr' : 'repeat(auto-fill, minmax(320px, 1fr))', gap: 14 };
    return (
      <div>
        <div style={{ borderRadius: 18, padding: isPhone ? 18 : 26, marginBottom: 18, background: 'linear-gradient(120deg, #0f172a 0%, #1e293b 55%, #312e81 100%)', color: '#fff', display: 'flex', gap: 24, alignItems: 'center', flexWrap: 'wrap' }}>
          <Anel claro fatias={[{ valor: tot.criados, cor: '#4ade80' }, { valor: tot.erros, cor: '#f87171' }, { valor: tot.pendentes, cor: '#fbbf24' }]} total={validos} tamanho={128} centro={`${percentual(tot.criados, validos)}%`} legenda="confirmado" />
          <div style={{ flex: 1, minWidth: 220 }}>
            <div style={{ fontSize: isPhone ? 19 : 23, fontWeight: 800 }}>Copiar Moto</div>
            <div style={{ fontSize: 12.5, color: 'rgba(255,255,255,.7)', margin: '4px 0 14px' }}>Traga as peças de uma moto parecida, revise e envie em massa para o Pré-Cadastro.</div>
            <div style={{ display: 'flex', gap: 22, flexWrap: 'wrap' }}>
              {[['No Pré-Cadastro', tot.criados, '#4ade80'], ['Pendentes', tot.pendentes, '#fbbf24'], ['Com erro', tot.erros, '#f87171'], ['Em andamento', emAndamento.length, '#a5b4fc']].map(([nome, valor, cor]: any) => (
                <div key={nome}>
                  <div style={{ fontSize: 24, fontWeight: 800, color: cor, lineHeight: 1.1 }}>{valor}</div>
                  <div style={{ fontSize: 10.5, textTransform: 'uppercase', letterSpacing: '.06em', color: 'rgba(255,255,255,.55)' }}>{nome}</div>
                </div>
              ))}
            </div>
          </div>
          <button style={{ ...botao('#fff', '#111827'), padding: '12px 20px', fontSize: 14, width: isPhone ? '100%' : undefined }} onClick={novaCopia}>+ Nova cópia</button>
        </div>
        {carregandoLista ? <div style={{ textAlign: 'center', padding: 30, color: 'var(--gray-400)' }}>Carregando...</div> : !copias.length ? (
          <div style={{ ...card, textAlign: 'center', padding: 40, color: 'var(--gray-500)' }}>
            <div style={{ fontSize: 34 }}>🏍️ ➜ 🏍️</div>
            <div style={{ fontWeight: 700, color: 'var(--gray-800)', margin: '8px 0 4px' }}>Nenhuma cópia ainda</div>
            <div style={{ fontSize: 12.5 }}>Clique em <b>Nova cópia</b> para começar.</div>
          </div>
        ) : (
          <>
            {emAndamento.length > 0 && <><div style={{ ...rotulo, marginBottom: 10 }}>Em andamento</div><div style={{ ...grade, marginBottom: 22 }}>{emAndamento.map(cartao)}</div></>}
            {historico.length > 0 && <><div style={{ ...rotulo, marginBottom: 10 }}>Histórico</div><div style={grade}>{historico.map(cartao)}</div></>}
          </>
        )}
      </div>
    );
  }

  // ───────────────────────── assistente ─────────────────────────
  if (tela === 'nova') {
    const origem = motos.find((m) => String(m.id) === origemId);
    const destino = motos.find((m) => String(m.id) === destinoId);
    const problemaDestino = destino && (!destino.prefixo ? 'Esta moto não tem prefixo de SKU (Motos > Conf. Prefixo).' : !destino.sufixo ? 'Esta moto não tem sufixo de título. Configure antes.' : '');
    const podeAvancar = origem && destino && !problemaDestino && origemId !== destinoId;
    const caixaMoto = (titulo: string, valor: string, mudar: (v: string) => void, lista: any[], escolhida: any) => (
      <div style={{ ...card, flex: 1, minWidth: 0 }}>
        <label style={rotulo}>{titulo}</label>
        <select style={{ ...input, padding: '10px', fontSize: 13 }} value={valor} onChange={(e) => mudar(e.target.value)}>
          <option value="">{motos.length ? 'Selecione...' : 'Carregando...'}</option>
          {lista.map((m) => <option key={m.id} value={m.id}>#{m.id} {m.nome} · {m.skus} SKUs</option>)}
        </select>
        {escolhida && (
          <div style={{ marginTop: 10, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <span style={selo('#1e40af', '#dbeafe')}>{escolhida.skus} SKUs</span>
            <span style={selo(escolhida.emAberto ? '#92400e' : '#166534', escolhida.emAberto ? '#fef3c7' : '#dcfce7')}>{escolhida.etapas}/10 etapas</span>
            {escolhida.prefixo && <span style={selo('#475569', '#f1f5f9')}>Prefixo {escolhida.prefixo}</span>}
            {escolhida.sufixo && <span style={selo('#475569', '#f1f5f9')}>{escolhida.sufixo}</span>}
          </div>
        )}
      </div>
    );
    return (
      <div style={{ maxWidth: 900, margin: '0 auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 18, flexWrap: 'wrap' }}>
          <button style={botao('var(--white)', 'var(--gray-700)')} onClick={voltar}>← Voltar</button>
          {['Motos', 'Campos', 'Revisão', 'Enviar'].map((nome, i) => (
            <div key={nome} style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 8 }}>
              <span style={{ width: 24, height: 24, borderRadius: 12, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 800, background: i + 1 < passo ? COR.verde : i + 1 === passo ? '#111827' : '#e5e7eb', color: i + 1 <= passo ? '#fff' : '#6b7280' }}>{i + 1 < passo ? '✓' : i + 1}</span>
              <span style={{ fontSize: 12.5, fontWeight: i + 1 === passo ? 700 : 500, color: i + 1 === passo ? 'var(--gray-800)' : 'var(--gray-400)' }}>{nome}</span>
            </div>
          ))}
        </div>
        {passo === 1 ? (
          <>
            <div style={{ display: 'flex', gap: 12, alignItems: 'stretch', flexDirection: isPhone ? 'column' : 'row' }}>
              {caixaMoto('Moto de origem (copiar de)', origemId, setOrigemId, motos, origem)}
              <div style={{ alignSelf: 'center', fontSize: 24, color: 'var(--gray-400)' }}>{isPhone ? '↓' : '➜'}</div>
              {caixaMoto('Moto de destino (desmontagem em aberto)', destinoId, setDestinoId, motos.filter((m) => m.emAberto && String(m.id) !== origemId), destino)}
            </div>
            {problemaDestino && <div style={{ marginTop: 10, color: COR.vermelho, fontSize: 12.5, fontWeight: 600 }}>{problemaDestino}</div>}
            <div style={{ textAlign: 'right', marginTop: 16 }}>
              <button style={botao('#111827', '#fff', !podeAvancar)} disabled={!podeAvancar} onClick={() => setPasso(2)}>Escolher campos →</button>
            </div>
          </>
        ) : (
          <>
            <div style={{ fontSize: 13, color: 'var(--gray-600)', marginBottom: 12 }}>De <b>{origem?.nome}</b> para <b>{destino?.nome}</b>. O que copiar?</div>
            <div style={{ display: 'grid', gridTemplateColumns: isPhone ? '1fr' : 'repeat(2, 1fr)', gap: 8 }}>
              {CAMPOS.map((c) => {
                const marcado = campos.includes(c.id);
                return (
                  <label key={c.id} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '11px 13px', borderRadius: 10, cursor: 'pointer', border: `1.5px solid ${marcado ? COR.azul : 'var(--border)'}`, background: marcado ? '#eff6ff' : 'var(--white)' }}>
                    <input type="checkbox" checked={marcado} onChange={() => setCampos((l) => (marcado ? l.filter((x) => x !== c.id) : [...l, c.id]))} />
                    <span>
                      <span style={{ display: 'block', fontSize: 13, fontWeight: 700, color: 'var(--gray-800)' }}>{c.nome}</span>
                      <span style={{ display: 'block', fontSize: 11, color: 'var(--gray-500)' }}>{c.dica}</span>
                    </span>
                  </label>
                );
              })}
            </div>
            <div style={{ ...card, marginTop: 12, fontSize: 12, color: 'var(--gray-600)', background: '#f8fafc' }}>
              <b>Sempre vêm:</b> título (com o sufixo da moto de destino), o texto do anúncio configurado na moto de destino (com o número da peça na linha "Código PN") e as marcações de Sucata e Restrita/Prejuízo.<br />
              <b>Nunca são copiados:</b> ID do SKU, etiqueta Detran, número do motor e foto de capa.
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 16 }}>
              <button style={botao('var(--white)', 'var(--gray-700)', criando)} disabled={criando} onClick={() => setPasso(1)}>← Motos</button>
              <button style={botao('#111827', '#fff', criando)} disabled={criando} onClick={iniciar}>{criando ? 'Buscando as peças e os preços... (pode levar alguns segundos)' : 'Trazer as peças para revisão →'}</button>
            </div>
          </>
        )}
      </div>
    );
  }

  // ───────────────────────── revisao ─────────────────────────
  if (!copia || carregandoItens) return <div style={{ textAlign: 'center', padding: 40, color: 'var(--gray-400)' }}>Carregando peças...</div>;

  const enviavel = (i: any) => i.carregado && (i.status === 'pendente' || i.status === 'erro');
  const avisosDe = (i: any) => [
    ...(i.extra?.avisos || []),
    ...(i.extra?.avisosCriacao || []),
    ...(i.jaExiste ? [`Já existe no destino com o mesmo nome: ${i.jaExiste}`] : []),
    ...(enviavel(i) && !i.dados.precoVenda ? ['Sem preço'] : []),
    ...(Number(i.dados.peso) >= 100 ? ['Peso de 100 kg ou mais: o campo é em quilos'] : []),
  ];
  const alterado = (i: any) => EDITAVEIS.some((c) => diferentes(i.dados[c], i.original?.[c]));
  const FILTROS: [string, string, (i: any) => boolean][] = [
    ['pendentes', 'Pendentes', (i) => i.status === 'pendente' || i.status === 'processando' || i.status === 'erro'],
    ['aviso', 'Com aviso', (i) => i.status !== 'criado' && i.status !== 'descartado' && avisosDe(i).length > 0],
    ['restrita', 'Restritas', (i) => i.dados.pecaRestrita],
    ['sucata', 'Sucata', (i) => i.dados.sucata],
    ['alterados', 'Alterados', alterado],
    ['erro', 'Com erro', (i) => i.status === 'erro'],
    ['criados', 'No Pré-Cadastro', (i) => i.status === 'criado'],
    ['descartados', 'Descartados', (i) => i.status === 'descartado'],
    ['todos', 'Todos', () => true],
  ];
  const termo = busca.trim().toUpperCase();
  const regra = FILTROS.find((f) => f[0] === filtro)![2];
  const visiveis = itens.filter((i) => regra(i) && (!termo || `${i.skuOrigem} ${i.skuCriado || ''} ${i.dados.titulo}`.toUpperCase().includes(termo)));
  const criados = itens.filter((i) => i.status === 'criado').length;
  const descartados = itens.filter((i) => i.status === 'descartado').length;
  const erros = itens.filter((i) => i.status === 'erro').length;
  const total = itens.length - descartados;
  const pendentes = total - criados - erros;
  const fatias = [{ valor: criados, cor: COR.verde }, { valor: erros, cor: COR.vermelho }, { valor: pendentes, cor: COR.amarelo }];
  const selecionaveis = visiveis.filter((i) => i.status !== 'criado' && i.status !== 'processando').map((i) => i.id);
  const todosMarcados = selecionaveis.length > 0 && selecionaveis.every((id) => sel.has(id));
  const marcados = itens.filter((i) => sel.has(i.id));
  const paraEnviar = marcados.filter(enviavel).map((i) => i.id);
  const todosPendentes = itens.filter(enviavel).map((i) => i.id);

  const campoTexto = (item: any, campo: string, extra: any = {}, numerico = false) => {
    const valor = item.dados[campo];
    const mostrado = valor == null ? '' : numerico ? String(valor).replace('.', ',') : String(valor);
    return (
      <input key={`${item.id}-${campo}-${mostrado}`} style={input} defaultValue={mostrado} disabled={!enviavel(item) && item.status !== 'descartado'}
        inputMode={numerico ? 'decimal' : undefined}
        onBlur={(e) => { const novo = numerico ? numeroBr(e.target.value) : e.target.value; if (e.target.value !== mostrado) salvar(item, { [campo]: novo }); }}
        onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        {...extra} />
    );
  };

  const detalhes = (item: any) => {
    const travado = !enviavel(item) && item.status !== 'descartado';
    const bloco: any = { display: 'grid', gridTemplateColumns: isPhone ? '1fr 1fr' : 'repeat(4, minmax(0, 1fr))', gap: 10 };
    const campo = (nome: string, conteudo: any) => <div><label style={rotulo}>{nome}</label>{conteudo}</div>;
    const r = rascunhos[item.id] || {};
    const v = (c: string) => (c in r ? r[c] : item.dados[c]);
    const sujo = Object.keys(r).length > 0;
    const texto = (c: string, extra: any = {}) => {
      const valor = v(c);
      const mostrado = valor == null ? '' : NUMERICOS.indexOf(c) >= 0 && !(c in r) ? String(valor).replace('.', ',') : String(valor);
      return <input style={{ ...input, borderColor: c in r ? COR.azul : 'var(--border)' }} disabled={travado} value={mostrado}
        inputMode={NUMERICOS.indexOf(c) >= 0 ? 'decimal' : undefined} onChange={(e) => rascunhar(item, { [c]: e.target.value })} {...extra} />;
    };
    const temEtiqueta = String(v('detranEtiqueta') || '').trim();
    return (
      <div style={{ padding: 14, background: '#f8fafc', borderTop: '1px solid var(--border)', display: 'grid', gap: 12 }}>
        <div style={bloco}>
          {campo('Peso (kg)', texto('peso'))}
          {campo('Largura', texto('largura'))}
          {campo('Altura', texto('altura'))}
          {campo('Profundidade', texto('profundidade'))}
          {campo('Nº da peça', texto('numeroPeca'))}
          {campo('Localização', texto('localizacao'))}
          {campo('Condição', <select style={input} disabled={travado} value={v('condicao')} onChange={(e) => rascunhar(item, { condicao: e.target.value })}><option value="usado">Usado</option><option value="novo">Novo</option></select>)}
          {campo('URL de referência', texto('urlRef'))}
          {campo('Nova etiqueta Detran', texto('detranEtiqueta', { placeholder: 'SP...' }))}
          {temEtiqueta ? campo('Tipo de peça (etiqueta avulsa)', <select style={input} disabled={travado} value={v('tipoPecaAvulsa')} onChange={(e) => rascunhar(item, { tipoPecaAvulsa: e.target.value })}><option value="">—</option>{tiposDetran.map((t) => <option key={t} value={t}>{t}</option>)}</select>) : null}
          {temEtiqueta ? campo('Nº do motor (bloco)', texto('numeroMotor')) : null}
        </div>
        <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', fontSize: 12.5 }}>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" disabled={travado} checked={!!v('sucata')} onChange={(e) => rascunhar(item, { sucata: e.target.checked, ...(e.target.checked ? { pecaRestrita: false } : {}) })} /> Peça de sucata</label>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" disabled={travado} checked={!!v('pecaRestrita')} onChange={(e) => rascunhar(item, { pecaRestrita: e.target.checked, ...(e.target.checked ? { sucata: false } : {}) })} /> Peça Restrita - Sem Revenda (não vai ao Bling)</label>
        </div>
        <div>
          <label style={rotulo}>Texto do anúncio</label>
          <EditorTexto key={`${item.id}-${versaoEditor}-${item.dados.descricaoPeca}`} html={String(v('descricaoPeca') || '')} travado={travado} onMudar={(t) => rascunhar(item, { descricaoPeca: t })} />
        </div>
        {!travado && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end' }}>
            {sujo && <span style={{ fontSize: 12, fontWeight: 700, color: COR.azul, marginRight: 'auto' }}>● Alterações não salvas</span>}
            <button style={{ ...botao('var(--white)', COR.vermelho, !alterado(item) && !sujo), marginRight: sujo ? 0 : 'auto' }} disabled={!alterado(item) && !sujo} onClick={() => voltarAoOriginal(item)}>↺ Voltar ao original</button>
            <button style={botao('var(--white)', 'var(--gray-700)', !sujo)} disabled={!sujo} onClick={() => descartarRascunho(item.id)}>Cancelar</button>
            <button style={botao(COR.azul, '#fff', !sujo)} disabled={!sujo} onClick={() => salvarRascunho(item)}>Salvar alterações</button>
          </div>
        )}
        {(item.historico || []).length > 0 && (
          <div>
            <label style={rotulo}>Histórico deste SKU</label>
            <div style={{ fontSize: 11.5, color: 'var(--gray-600)', display: 'grid', gap: 3, maxHeight: 160, overflow: 'auto' }}>
              {item.historico.map((h: any, n: number) => {
                const curto = (v: any) => { const t = String(v === true ? 'sim' : v === false ? 'não' : v ?? '').replace(/<[^>]+>/g, ' '); return t ? (t.length > 70 ? `${t.slice(0, 70)}…` : t) : '(vazio)'; };
                return <div key={n}>{dataBr(h.em)} · {h.por || '?'} · <b>{NOMES_CAMPOS[h.campo] || h.campo}</b>: {h.campo === 'descricaoPeca' ? 'texto alterado' : <><s style={{ color: 'var(--gray-400)' }}>{curto(h.de)}</s> → {curto(h.para)}</>}</div>;
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div>
      <div style={{ ...card, marginBottom: 12, display: 'flex', gap: 18, alignItems: 'center', flexWrap: 'wrap' }}>
        <Anel fatias={fatias} total={total} tamanho={84} centro={`${percentual(criados, total)}%`} />
        <div style={{ flex: 1, minWidth: 230 }}>
          <div style={{ fontSize: 11.5, color: 'var(--gray-500)' }}>Cópia #{copia.id} · {copia.origem}</div>
          <div style={{ fontSize: 17, fontWeight: 800, color: 'var(--gray-800)', marginBottom: 8 }}>➜ {copia.destino}</div>
          <Barra fatias={fatias} total={total} />
          <div style={{ fontSize: 11.5, color: 'var(--gray-500)', marginTop: 6 }}>{criados} no Pré-Cadastro · {pendentes} pendentes · {erros} com erro · {descartados} descartados</div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button style={botao('var(--white)', 'var(--gray-700)')} onClick={voltar}>← Cópias</button>
          {copia.status === 'aberta' && (pendentes + erros > 0 || criados === 0) && <button style={botao('var(--white)', COR.vermelho)} onClick={() => excluir({ id: copia.id, criados })}>Excluir cópia</button>}
        </div>
      </div>

      {faltaBling > 0 && <div style={{ ...card, marginBottom: 12, background: '#eff6ff', borderColor: '#bfdbfe', fontSize: 12.5, color: '#1e40af', fontWeight: 600 }}>⏳ Completando dados pelo Bling: faltam {faltaBling} peças. As demais já podem ser revisadas.</div>}

      <div style={{ ...card, padding: 12, marginBottom: 12, position: 'sticky', top: 'var(--topbar-h)', zIndex: 20, boxShadow: '0 8px 20px rgba(15,23,42,.07)' }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
          {FILTROS.map(([id, nome, r]) => (
            <button key={id} onClick={() => setFiltro(id)} style={{ ...botao(filtro === id ? '#111827' : 'var(--white)', filtro === id ? '#fff' : 'var(--gray-600)'), padding: '5px 11px', fontSize: 11.5, borderRadius: 20 }}>{nome} ({itens.filter(r).length})</button>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, fontWeight: 600 }}>
            <input type="checkbox" checked={todosMarcados} onChange={() => setSel(todosMarcados ? new Set() : new Set(selecionaveis))} /> Todos
          </label>
          <input style={{ ...input, width: isPhone ? '100%' : 230 }} placeholder="Buscar SKU ou título..." value={busca} onChange={(e) => setBusca(e.target.value)} />
          <span style={{ flex: 1 }} />
          {marcados.some((i) => i.status === 'descartado') && <button style={botao('var(--white)', 'var(--gray-700)')} onClick={() => situacao(marcados.filter((i) => i.status === 'descartado').map((i) => i.id), 'pendente')}>Restaurar</button>}
          {marcados.some((i) => enviavel(i)) && <button style={botao('var(--white)', COR.vermelho)} onClick={() => situacao(paraEnviar, 'descartado')}>Descartar ({paraEnviar.length})</button>}
          <button style={botao(COR.azul, '#fff', !paraEnviar.length || faltaBling > 0)} disabled={!paraEnviar.length || faltaBling > 0} onClick={() => enviar(paraEnviar)}>Enviar selecionados ({paraEnviar.length})</button>
          <button style={botao(COR.verde, '#fff', !todosPendentes.length || faltaBling > 0)} disabled={!todosPendentes.length || faltaBling > 0} onClick={() => enviar(todosPendentes)}>Enviar todos pendentes ({todosPendentes.length})</button>
        </div>
      </div>

      <div style={{ display: 'grid', gap: 8 }}>
        {!visiveis.length && <div style={{ ...card, textAlign: 'center', color: 'var(--gray-400)' }}>Nenhuma peça neste filtro.</div>}
        {visiveis.map((item) => {
          const avisos = avisosDe(item);
          const faixa = item.status === 'criado' ? COR.verde : item.status === 'erro' ? COR.vermelho : item.status === 'descartado' ? COR.cinza : item.dados.pecaRestrita ? COR.roxo : item.dados.sucata ? '#a16207' : avisos.length ? COR.amarelo : '#e5e7eb';
          const travado = !enviavel(item) && item.status !== 'descartado';
          return (
            <div key={item.id} style={{ border: '1px solid var(--border)', borderLeft: `5px solid ${faixa}`, borderRadius: 10, background: item.dados.pecaRestrita ? '#faf5ff' : 'var(--white)', opacity: item.status === 'descartado' ? 0.55 : 1, overflow: 'hidden' }}>
              <div style={{ display: 'grid', gridTemplateColumns: isPhone ? '22px minmax(0,1fr)' : '22px 110px minmax(0,1fr) 112px 100px 180px', gap: 10, alignItems: 'center', padding: '10px 12px' }}>
                <input type="checkbox" disabled={item.status === 'criado' || item.status === 'processando'} checked={sel.has(item.id)} onChange={() => setSel((s) => { const n = new Set(s); if (n.has(item.id)) n.delete(item.id); else n.add(item.id); return n; })} />
                <div style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 11.5 }}>
                  <div style={{ color: 'var(--gray-500)' }}>{item.skuOrigem}</div>
                  {item.skuCriado && <div style={{ color: COR.verde, fontWeight: 800 }}>➜ {item.skuCriado}</div>}
                </div>
                <div style={{ minWidth: 0, gridColumn: isPhone ? '1 / -1' : undefined }}>
                  <div style={{ position: 'relative' }}>
                    {campoTexto(item, 'titulo', { maxLength: 60, style: { ...input, fontWeight: 600, paddingRight: 46 } })}
                    <span style={{ position: 'absolute', right: 8, top: 8, fontSize: 9.5, color: String(item.dados.titulo).length >= 60 ? COR.vermelho : 'var(--gray-400)' }}>{String(item.dados.titulo).length}/60</span>
                  </div>
                  <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: avisos.length || item.dados.pecaRestrita || item.dados.sucata || alterado(item) || rascunhos[item.id] || item.erro || !item.carregado ? 6 : 0 }}>
                    {item.dados.pecaRestrita && <span style={selo('#6b21a8', '#f3e8ff')}>🔒 RESTRITA · não vai ao Bling</span>}
                    {item.dados.sucata && <span style={selo('#854d0e', '#fef9c3')}>♻ SUCATA · não vai ao Bling</span>}
                    {alterado(item) && <span style={selo('#1e40af', '#dbeafe')}>✎ alterado</span>}
                    {rascunhos[item.id] && <span style={selo('#fff', COR.azul)}>● não salvo</span>}
                    {!item.carregado && <span style={selo('#1e40af', '#dbeafe')}>⏳ carregando</span>}
                    {item.status === 'processando' && <span style={selo('#1e40af', '#dbeafe')}>enviando...</span>}
                    {item.status !== 'descartado' && avisos.map((a, n) => <span key={n} style={{ ...selo('#92400e', '#fef3c7'), whiteSpace: 'normal' }}>⚠ {a}</span>)}
                    {item.erro && <span style={{ ...selo('#991b1b', '#fee2e2'), whiteSpace: 'normal' }}>✕ {item.erro}</span>}
                  </div>
                </div>
                <div style={{ gridColumn: isPhone ? '2' : undefined }}>
                  <label style={rotulo}>Qtd</label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
                    <button style={{ ...botao('var(--white)', 'var(--gray-700)', travado || item.dados.estoque <= 1), padding: '4px 9px' }} disabled={travado || item.dados.estoque <= 1} onClick={() => salvar(item, { estoque: item.dados.estoque - 1 })}>−</button>
                    <span style={{ minWidth: 26, textAlign: 'center', fontWeight: 800, fontSize: 14 }}>{item.dados.estoque}</span>
                    <button style={{ ...botao('var(--white)', 'var(--gray-700)', travado), padding: '4px 8px' }} disabled={travado} onClick={() => salvar(item, { estoque: item.dados.estoque + 1 })}>+</button>
                  </div>
                </div>
                <div style={{ gridColumn: isPhone ? '2' : undefined }}><label style={rotulo}>Preço</label>{campoTexto(item, 'precoVenda', {}, true)}</div>
                <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', gridColumn: isPhone ? '2' : undefined }}>
                  <button style={{ ...botao('var(--white)', 'var(--gray-700)'), padding: '6px 10px', fontSize: 11.5 }} onClick={() => setAberto(aberto === item.id ? null : item.id)}>{aberto === item.id ? 'Fechar ▲' : 'Detalhes ▼'}</button>
                  {enviavel(item) && <button style={{ ...botao('var(--white)', COR.vermelho), padding: '6px 10px', fontSize: 11.5 }} onClick={() => situacao([item.id], 'descartado')}>Descartar</button>}
                  {item.status === 'descartado' && <button style={{ ...botao('var(--white)', 'var(--gray-700)'), padding: '6px 10px', fontSize: 11.5 }} onClick={() => situacao([item.id], 'pendente')}>Restaurar</button>}
                </div>
              </div>
              {aberto === item.id && detalhes(item)}
            </div>
          );
        })}
      </div>

      {envio && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(10,10,10,.55)', zIndex: 300, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
          <div style={{ ...card, width: '100%', maxWidth: 440, textAlign: 'center', padding: 26 }}>
            <Anel fatias={[{ valor: envio.ok, cor: COR.verde }, { valor: envio.erros, cor: COR.vermelho }]} total={envio.total} tamanho={150} centro={`${percentual(envio.feitos, envio.total)}%`} legenda={`${envio.feitos} de ${envio.total}`} />
            <div style={{ fontSize: 15, fontWeight: 800, marginTop: 10 }}>{envio.fim ? (envio.erros ? 'Terminou com pendências' : 'Tudo certo!') : 'Criando no Pré-Cadastro...'}</div>
            <div style={{ fontSize: 12, color: 'var(--gray-500)', margin: '4px 0 6px', minHeight: 18 }}>{envio.atual}</div>
            <div style={{ fontSize: 12.5, marginBottom: 16 }}><b style={{ color: COR.verde }}>{envio.ok} criados</b>{envio.erros > 0 && <b style={{ color: COR.vermelho }}> · {envio.erros} com erro</b>}</div>
            {envio.fim
              ? <button style={botao('#111827')} onClick={() => setEnvio(null)}>Fechar</button>
              : <><button style={botao('var(--white)', COR.vermelho)} onClick={() => { parar.current = true; }}>Parar depois deste item</button><div style={{ fontSize: 11, color: 'var(--gray-400)', marginTop: 8 }}>Deixe esta tela aberta até terminar.</div></>}
          </div>
        </div>
      )}
    </div>
  );
}
