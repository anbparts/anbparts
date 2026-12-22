'use client';

import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { API_BASE } from '@/lib/api-base';
import { useIsPhone } from '@/lib/use-is-phone';

// Relatorios > Operacional: producao do pre-cadastro (quantas pecas, quantas entraram no estoque/anunciadas e quanto tempo ficaram paradas).

const AZUL = '#2563eb';
const VERDE = '#16a34a';
const CARTAO: CSSProperties = { background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 12, padding: 16 };
const CAMPO: CSSProperties = { border: '1px solid var(--border)', borderRadius: 8, padding: '7px 10px', fontSize: 13, background: 'var(--white)', color: 'var(--gray-800)' };
const TITULO: CSSProperties = { fontSize: 14, fontWeight: 600, color: 'var(--gray-800)', marginBottom: 12 };
const APOIO: CSSProperties = { fontSize: 12, color: 'var(--gray-500)' };

const num = (n: number) => Number(n || 0).toLocaleString('pt-BR');
const dataBr = (d: string) => d.split('-').reverse().join('/');
const nomeMes = (m: string) => `${['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'][Number(m.slice(5, 7)) - 1]}/${m.slice(2, 4)}`;
const isoLocal = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function atalhos() {
  const h = new Date();
  const a = h.getFullYear();
  const m = h.getMonth();
  return [
    { label: 'Este mês', de: isoLocal(new Date(a, m, 1)), ate: isoLocal(h) },
    { label: 'Mês passado', de: isoLocal(new Date(a, m - 1, 1)), ate: isoLocal(new Date(a, m, 0)) },
    { label: 'Últimos 90 dias', de: isoLocal(new Date(a, m, h.getDate() - 89)), ate: isoLocal(h) },
    { label: 'Este ano', de: isoLocal(new Date(a, 0, 1)), ate: isoLocal(h) },
  ];
}

function Numero({ titulo, valor, cor, children }: { titulo: string; valor: string; cor: string; children?: ReactNode }) {
  return (
    <div style={{ ...CARTAO, borderTop: `3px solid ${cor}` }}>
      <div style={APOIO}>{titulo}</div>
      <div style={{ fontSize: 28, fontWeight: 700, color: 'var(--gray-800)', letterSpacing: '-0.5px', margin: '4px 0 2px' }}>{valor}</div>
      <div style={APOIO}>{children}</div>
    </div>
  );
}

export default function OperacionalTab() {
  const isPhone = useIsPhone();
  const [periodo, setPeriodo] = useState(() => atalhos()[0]);
  const [motoId, setMotoId] = useState('');
  const [dados, setDados] = useState<any>(null);
  const [erro, setErro] = useState('');
  const [carregando, setCarregando] = useState(true);
  const [todas, setTodas] = useState(false);
  const [filtroPend, setFiltroPend] = useState('');
  const [recarga, setRecarga] = useState(0);

  useEffect(() => {
    let vivo = true;
    setCarregando(true);
    setErro('');
    const qs = new URLSearchParams({ de: periodo.de, ate: periodo.ate });
    if (motoId) qs.set('motoId', motoId);
    fetch(`${API_BASE}/relatorio-operacional?${qs.toString()}`, { credentials: 'include' })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || `Erro ${r.status}`);
        if (vivo) setDados(j);
      })
      .catch((e) => { if (vivo) { setDados(null); setErro(e.message || 'Falha ao carregar'); } })
      .then(() => { if (vivo) setCarregando(false); });
    return () => { vivo = false; };
  }, [periodo.de, periodo.ate, motoId, recarga]);

  // enquanto o servidor verifica as pendencias, atualiza a tela sozinha
  const verificando = Boolean(dados?.verificacao?.rodando);
  useEffect(() => {
    if (!verificando) return;
    const t = setTimeout(() => setRecarga((n) => n + 1), 8000);
    return () => clearTimeout(t);
  }, [verificando, dados]);

  async function verificarAgora() {
    try {
      const r = await fetch(`${API_BASE}/cadastro/pendencias-operacional`, { method: 'POST', credentials: 'include' });
      if (!r.ok) throw new Error(`Erro ${r.status}`);
      setRecarga((n) => n + 1);
    } catch (e: any) {
      setErro(e.message || 'Falha ao verificar');
    }
  }

  const maiorMes = dados ? Math.max(1, ...dados.meses.map((m: any) => Math.max(m.preCadastradas, m.anunciadas))) : 1;
  const maiorFaixa = dados ? Math.max(1, ...dados.faixas.map((f: any) => f.quantidade)) : 1;
  const pendentes: any[] = dados ? dados.pendentes : [];
  // tipo da pendencia sem o detalhe entre parenteses, para agrupar
  const tipos = (p: any): string[] => p.pendencias == null ? ['não verificada'] : p.pendencias.length ? p.pendencias.map((x: string) => x.split(' (')[0]) : ['pronta para finalizar'];
  const contagem: Record<string, number> = {};
  pendentes.forEach((p) => tipos(p).forEach((t) => { contagem[t] = (contagem[t] || 0) + 1; }));
  const prontas = contagem['pronta para finalizar'] || 0;
  const comPendencia = pendentes.filter((p) => p.pendencias && p.pendencias.length).length;
  const filtradas = filtroPend && contagem[filtroPend] ? pendentes.filter((p) => tipos(p).indexOf(filtroPend) >= 0) : pendentes;
  const visiveis = todas ? filtradas : filtradas.slice(0, 30);

  return (
    <div style={{ padding: isPhone ? 14 : 28, display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        {atalhos().map((a) => {
          const ativo = a.de === periodo.de && a.ate === periodo.ate;
          return (
            <button key={a.label} onClick={() => setPeriodo(a)} style={{ ...CAMPO, cursor: 'pointer', fontWeight: ativo ? 600 : 400, borderColor: ativo ? AZUL : 'var(--border)', color: ativo ? AZUL : 'var(--gray-800)' }}>{a.label}</button>
          );
        })}
        <input type="date" value={periodo.de} onChange={(e) => e.target.value && setPeriodo({ label: '', de: e.target.value, ate: periodo.ate })} style={CAMPO} />
        <span style={APOIO}>até</span>
        <input type="date" value={periodo.ate} onChange={(e) => e.target.value && setPeriodo({ label: '', de: periodo.de, ate: e.target.value })} style={CAMPO} />
        <select value={motoId} onChange={(e) => setMotoId(e.target.value)} style={{ ...CAMPO, maxWidth: 280 }}>
          <option value="">Todas as motos</option>
          {(dados?.motos || []).map((m: any) => <option key={m.id} value={m.id}>#{m.id} {m.nome}</option>)}
        </select>
        {carregando && <span style={APOIO}>Carregando...</span>}
      </div>

      {erro && <div style={{ ...CARTAO, color: '#b91c1c', fontSize: 13 }}>{erro}</div>}

      {dados && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
            <Numero titulo="Pré-cadastradas no período" valor={num(dados.preCadastradas.skus)} cor={AZUL}>
              códigos (SKUs) criados, somando {num(dados.preCadastradas.unidades)} peças pela quantidade{dados.preCadastradas.viaCopiaMoto ? `, ${num(dados.preCadastradas.viaCopiaMoto)} pelo Copiar Moto` : ''}
            </Numero>
            <Numero titulo="Entraram no estoque e anunciadas" valor={num(dados.anunciadas.skus)} cor={VERDE}>
              códigos (SKUs), somando {num(dados.anunciadas.unidades)} peças pela quantidade{dados.semRevenda.skus ? `. Fora daqui: ${num(dados.semRevenda.skus)} de sucata/restrita` : ''}
            </Numero>
            <Numero titulo="Tempo médio no pré-cadastro" valor={dados.tempo.media == null ? '-' : `${num(dados.tempo.media)} dias`} cor="#7c3aed">
              {dados.tempo.quantidade ? `Metade em até ${num(dados.tempo.mediana)} dias (${num(dados.tempo.quantidade)} SKUs)` : 'Nenhum SKU saiu do pré-cadastro no período'}
            </Numero>
            <Numero titulo="Paradas no pré-cadastro hoje" valor={num(pendentes.length)} cor="#d97706">
              {pendentes.length ? `${num(comPendencia)} com pendência, ${num(prontas)} prontas para finalizar. A mais antiga há ${num(pendentes[0].dias)} dias` : 'Nada parado'}
            </Numero>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 12 }}>
            <Numero titulo="Dias com pendência (média)" valor={dados.tempoComPendencia.media == null ? '-' : `${num(dados.tempoComPendencia.media)} dias`} cor="#d97706">
              Do pré-cadastro até resolver a última pendência
            </Numero>
            <Numero titulo="Dias pronta, esperando finalizar (média)" valor={dados.tempoPronta.media == null ? '-' : `${num(dados.tempoPronta.media)} dias`} cor="#0891b2">
              Sem pendência nenhuma, até entrar no estoque
            </Numero>
          </div>
          <div style={{ ...APOIO, marginTop: -8 }}>
            {dados.verificacao.desde
              ? `Esses dois números consideram ${num(dados.tempoComPendencia.quantidade)} SKU(s) pré-cadastrados a partir de ${new Date(dados.verificacao.desde).toLocaleDateString('pt-BR')}, quando o acompanhamento começou.`
              : 'O acompanhamento de pendências ainda não rodou. Os dois números começam a aparecer com as peças pré-cadastradas depois da primeira verificação.'}
          </div>

          {dados.fotos && (
            <div style={CARTAO}>
              <div style={TITULO}>Fotos (em SKUs)</div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12 }}>
                <Numero titulo="Liberadas para tratamento no período" valor={num(dados.fotos.liberadas)} cor="#d97706">Avisadas no WhatsApp</Numero>
                <Numero titulo="Tratadas no período" valor={num(dados.fotos.tratadas)} cor="#0891b2">
                  {dados.fotos.tempoTratamento.media == null ? 'Ainda sem tempo médio' : `Em média ${num(dados.fotos.tempoTratamento.media)} dias para tratar`}
                </Numero>
                <Numero titulo="Processadas no período" valor={num(dados.fotos.processadas)} cor={VERDE}>
                  {dados.fotos.tempoProcessar.media == null ? 'Ainda sem tempo médio' : `Em média ${num(dados.fotos.tempoProcessar.media)} dias para processar`}
                </Numero>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: isPhone ? '1fr' : '1fr 1fr', gap: 16, marginTop: 14 }}>
                {[
                  { titulo: 'Esperando tratamento hoje', lista: dados.fotos.filaTratamento },
                  { titulo: 'Prontas, esperando processar', lista: dados.fotos.filaProcessar },
                ].map((fila) => (
                  <div key={fila.titulo}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--gray-800)', marginBottom: 6 }}>{fila.titulo}: {num(fila.lista.length)}</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: 140, overflowY: 'auto' }}>
                      {fila.lista.map((f: any) => (
                        <span key={f.sku} style={{ border: '1px solid var(--border)', borderRadius: 6, padding: '3px 8px', fontSize: 12, color: f.dias > 7 ? '#b45309' : 'var(--gray-800)' }}>{f.sku} · {num(f.dias)} d</span>
                      ))}
                      {!fila.lista.length && <span style={APOIO}>Nada na fila.</span>}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div style={CARTAO}>
            <div style={TITULO}>Mês a mês (12 meses até a data final, em SKUs)</div>
            <div style={{ display: 'flex', gap: 16, marginBottom: 10, ...APOIO }}>
              <span><span style={{ display: 'inline-block', width: 10, height: 10, background: AZUL, borderRadius: 2, marginRight: 5 }} />Pré-cadastradas</span>
              <span><span style={{ display: 'inline-block', width: 10, height: 10, background: VERDE, borderRadius: 2, marginRight: 5 }} />Anunciadas</span>
            </div>
            <div style={{ overflowX: 'auto' }}>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, minWidth: 620, height: 190 }}>
                {dados.meses.map((m: any) => (
                  <div key={m.mes} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
                    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 165 }}>
                      {[{ v: m.preCadastradas, cor: AZUL }, { v: m.anunciadas, cor: VERDE }].map((b, i) => (
                        <div key={i} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', minWidth: 20 }}>
                          <span style={{ fontSize: 10, color: 'var(--gray-500)' }}>{b.v || ''}</span>
                          <div style={{ width: 16, height: Math.round((b.v / maiorMes) * 145), background: b.cor, borderRadius: '3px 3px 0 0' }} />
                        </div>
                      ))}
                    </div>
                    <span style={{ fontSize: 11, color: 'var(--gray-500)' }}>{nomeMes(m.mes)}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: isPhone ? '1fr' : '2fr 1fr', gap: 12, alignItems: 'start' }}>
            <div style={CARTAO}>
              <div style={TITULO}>Quanto tempo levou para sair do pré-cadastro</div>
              {dados.faixas.map((f: any) => (
                <div key={f.label} style={{ display: 'grid', gridTemplateColumns: '110px 1fr 70px', gap: 10, alignItems: 'center', marginBottom: 6, fontSize: 12.5 }}>
                  <span style={{ color: 'var(--gray-500)' }}>{f.label}</span>
                  <div style={{ background: 'var(--border)', borderRadius: 4, height: 10 }}>
                    <div style={{ width: `${(f.quantidade / maiorFaixa) * 100}%`, height: 10, background: '#7c3aed', borderRadius: 4 }} />
                  </div>
                  <span style={{ color: 'var(--gray-800)', textAlign: 'right' }}>{num(f.quantidade)}{dados.tempo.quantidade ? ` (${Math.round((f.quantidade / dados.tempo.quantidade) * 100)}%)` : ''}</span>
                </div>
              ))}
            </div>
            <div style={CARTAO}>
              <div style={TITULO}>Pré-cadastradas por pessoa</div>
              {dados.porPessoa.length ? dados.porPessoa.map((p: any) => (
                <div key={p.usuario} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, padding: '5px 0', borderBottom: '1px solid var(--border)', color: 'var(--gray-800)' }}>
                  <span>{p.usuario}</span><strong>{num(p.skus)}</strong>
                </div>
              )) : <div style={APOIO}>Nada no período.</div>}
              <div style={{ ...APOIO, marginTop: 8 }}>"Sem registro" são as criadas antes desta atualização.</div>
            </div>
          </div>

          <div style={CARTAO}>
            <div style={TITULO}>Paradas no pré-cadastro, da mais antiga para a mais nova (todas, sem o filtro de período)</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 12 }}>
              {Object.keys(contagem).sort((a, b) => contagem[b] - contagem[a]).map((t) => (
                <button key={t} onClick={() => { setFiltroPend(filtroPend === t ? '' : t); setTodas(false); }} style={{ ...CAMPO, cursor: 'pointer', fontSize: 12, borderColor: filtroPend === t ? AZUL : 'var(--border)', color: filtroPend === t ? AZUL : 'var(--gray-800)', fontWeight: filtroPend === t ? 600 : 400 }}>
                  {t}: {num(contagem[t])}
                </button>
              ))}
              <button onClick={verificarAgora} disabled={verificando} style={{ ...CAMPO, cursor: verificando ? 'default' : 'pointer', fontSize: 12, marginLeft: 'auto' }}>{verificando ? 'Verificando...' : 'Verificar agora'}</button>
              {dados.verificacao.ultima && <span style={APOIO}>Última: {new Date(dados.verificacao.ultima).toLocaleString('pt-BR')}</span>}
            </div>
            {dados.verificacao.erro && <div style={{ color: '#b91c1c', fontSize: 12.5, marginBottom: 8 }}>{dados.verificacao.erro}</div>}
            {!pendentes.length ? <div style={APOIO}>Nenhuma peça parada.</div> : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, minWidth: 820 }}>
                  <thead>
                    <tr style={{ textAlign: 'left', color: 'var(--gray-500)' }}>
                      {['SKU', 'Descrição', 'Moto', 'Unid.', 'Por que está parada', 'Desde', 'Parada há'].map((t) => <th key={t} style={{ padding: '6px 8px', borderBottom: '1px solid var(--border)', fontWeight: 600 }}>{t}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {visiveis.map((p) => (
                      <tr key={p.sku} style={{ color: 'var(--gray-800)', borderBottom: '1px solid var(--border)' }}>
                        <td style={{ padding: '6px 8px', whiteSpace: 'nowrap', fontWeight: 600 }}>{p.sku}</td>
                        <td style={{ padding: '6px 8px' }}>{p.descricao}{p.restrita ? ' (restrita)' : ''}{p.sucata ? ' (sucata)' : ''}</td>
                        <td style={{ padding: '6px 8px' }}>{p.moto}</td>
                        <td style={{ padding: '6px 8px' }}>{p.unidades}</td>
                        <td style={{ padding: '6px 8px', color: p.pendencias == null ? 'var(--gray-500)' : p.pendencias.length ? '#b45309' : '#0891b2' }}>
                          {p.pendencias == null ? 'Ainda não verificada' : p.pendencias.length ? p.pendencias.join(', ') : `Pronta para finalizar${p.diasPronta ? ` há ${num(p.diasPronta)} dias` : ''}`}
                        </td>
                        <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>{dataBr(p.desde)}</td>
                        <td style={{ padding: '6px 8px', whiteSpace: 'nowrap', color: p.dias > 30 ? '#b91c1c' : p.dias > 7 ? '#b45309' : 'var(--gray-800)' }}>{num(p.dias)} dias</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {filtradas.length > 30 && (
              <button onClick={() => setTodas(!todas)} style={{ ...CAMPO, cursor: 'pointer', marginTop: 10 }}>{todas ? 'Mostrar só as 30 mais antigas' : `Mostrar todas (${num(filtradas.length)})`}</button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
