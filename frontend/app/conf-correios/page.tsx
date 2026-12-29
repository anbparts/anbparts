'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

// Conf. Conexoes -> Correios: codigo de acesso das APIs e consulta do contrato.
const caixa: any = { background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 12, padding: 18, display: 'grid', gap: 12 };
const rotulo: any = { display: 'block', fontSize: 11.5, color: 'var(--gray-500)', marginBottom: 4 };
const campo: any = { width: '100%', padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' };
const botao: any = { padding: '8px 16px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', fontSize: 13, fontWeight: 600, cursor: 'pointer' };
const principal: any = { ...botao, background: 'var(--blue-500)', borderColor: 'var(--blue-500)', color: '#fff' };

const dataBr = (v: any) => { const s = String(v || '').slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s.split('-').reverse().join('/') : (s || '—'); };

export default function ConfCorreiosPage() {
  const [usuario, setUsuario] = useState('');
  const [codigo, setCodigo] = useState('');
  const [cartao, setCartao] = useState('');
  const [contrato, setContrato] = useState('');
  const [codAdm, setCodAdm] = useState('');
  const [chave, setChave] = useState('');
  const [chaveContrato, setChaveContrato] = useState('');
  const [chaveContratoSalva, setChaveContratoSalva] = useState(false);
  const [chaveServicos, setChaveServicos] = useState('');
  const [chaveServicosSalva, setChaveServicosSalva] = useState(false);
  const [codPac, setCodPac] = useState('');
  const [codSedex, setCodSedex] = useState('');
  const [drContrato, setDrContrato] = useState('');
  const [chaveSalva, setChaveSalva] = useState(false);
  const [testeChave, setTesteChave] = useState<any>(null);
  const [configurado, setConfigurado] = useState(false);
  const [ocupado, setOcupado] = useState('');
  const [msg, setMsg] = useState('');
  const [erro, setErro] = useState('');
  const [consulta, setConsulta] = useState<any>(null);
  const [faturas, setFaturas] = useState<any>(null);
  const [previa, setPrevia] = useState<any>(null);

  const aplicar = (d: any) => { setUsuario(d.usuario || ''); setCartao(d.cartaoPostagem || ''); setContrato(d.numeroContrato || ''); setCodAdm(d.codigoAdministrativo || ''); setChave(''); setChaveSalva(!!d.chaveConfigurada); setChaveContrato(''); setChaveContratoSalva(!!d.chaveContratoConfigurada); setChaveServicos(''); setChaveServicosSalva(!!d.chaveServicosConfigurada); setCodPac(d.codigoPac || ''); setCodSedex(d.codigoSedex || ''); setDrContrato(d.drContrato || ''); setConfigurado(!!d.codigoConfigurado); setCodigo(''); };

  useEffect(() => { api.confCorreios.get().then(aplicar).catch((e: any) => setErro(e.message)); }, []);

  async function salvar() {
    setOcupado('salvar'); setErro(''); setMsg('');
    try { aplicar(await api.confCorreios.save({ usuario, codigoAcesso: codigo, cartaoPostagem: cartao, numeroContrato: contrato, codigoAdministrativo: codAdm, chavePrepostagem: chave, chaveContrato, chaveServicos, codigoPac: codPac, codigoSedex: codSedex, drContrato })); setMsg('Salvo.'); }
    catch (e: any) { setErro(e.message); }
    setOcupado('');
  }

  async function consultar() {
    setOcupado('consultar'); setErro(''); setMsg(''); setConsulta(null);
    try { setConsulta(await api.confCorreios.consultar()); }
    catch (e: any) { setErro(e.message); }
    setOcupado('');
  }

  async function consultarFaturas() {
    setOcupado('faturas'); setErro(''); setMsg(''); setFaturas(null);
    try { setFaturas(await api.confCorreios.faturas()); }
    catch (e: any) { setErro(e.message); }
    setOcupado('');
  }

  async function consultarPrevia() {
    setOcupado('previa'); setErro(''); setMsg(''); setPrevia(null);
    try { setPrevia(await api.confCorreios.previa()); }
    catch (e: any) { setErro(e.message); }
    setOcupado('');
  }

  function baixarPrevia() {
    const bytes = Uint8Array.from(atob(previa.arquivoBase64), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes]));
    const a = document.createElement('a');
    a.href = url;
    a.download = previa.nomeArquivo || 'previa-correios';
    a.click();
    URL.revokeObjectURL(url);
  }

  async function testar() {
    setOcupado('testar'); setErro(''); setMsg(''); setTesteChave(null);
    try { setTesteChave(await api.confCorreios.testarChave()); }
    catch (e: any) { setErro(e.message); }
    setOcupado('');
  }

  const detalhes = consulta ? JSON.stringify(consulta, null, 2) : '';

  return (
    <div style={{ padding: 20, display: 'grid', gap: 16, maxWidth: 900 }}>
      <div style={caixa}>
        <div style={{ fontSize: 15, fontWeight: 600 }}>Acesso às APIs dos Correios</div>
        <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
          <div>
            <label style={rotulo}>Usuário do Meu Correios (CNPJ)</label>
            <input style={campo} value={usuario} onChange={(e) => setUsuario(e.target.value)} autoComplete="off" />
          </div>
          <div>
            <label style={rotulo}>Código de acesso às APIs {configurado ? '(salvo)' : ''}</label>
            <input style={campo} type="password" value={codigo} onChange={(e) => setCodigo(e.target.value)} autoComplete="new-password" placeholder={configurado ? 'Deixe em branco para manter' : ''} />
          </div>
          <div>
            <label style={rotulo}>Cartão de postagem (opcional)</label>
            <input style={campo} value={cartao} onChange={(e) => setCartao(e.target.value)} autoComplete="off" />
          </div>
          <div>
            <label style={rotulo}>Número do contrato</label>
            <input style={campo} value={contrato} onChange={(e) => setContrato(e.target.value)} autoComplete="off" />
          </div>
          <div>
            <label style={rotulo}>Código administrativo</label>
            <input style={campo} value={codAdm} onChange={(e) => setCodAdm(e.target.value)} autoComplete="off" />
          </div>
          <div>
            <label style={rotulo}>Chave de acesso do contrato (preço e prazo) {chaveContratoSalva ? '(salva)' : ''}</label>
            <input style={campo} type="password" value={chaveContrato} onChange={(e) => setChaveContrato(e.target.value)} autoComplete="new-password" placeholder={chaveContratoSalva ? 'Deixe em branco para manter' : ''} />
          </div>
          <div>
            <label style={rotulo}>Chave de acesso de faturas e rastreio {chaveServicosSalva ? '(salva)' : ''}</label>
            <input style={campo} type="password" value={chaveServicos} onChange={(e) => setChaveServicos(e.target.value)} autoComplete="new-password" placeholder={chaveServicosSalva ? 'Deixe em branco para manter' : ''} />
          </div>
          <div>
            <label style={rotulo}>Código do serviço PAC (contrato)</label>
            <input style={campo} value={codPac} onChange={(e) => setCodPac(e.target.value)} autoComplete="off" placeholder="03298" />
          </div>
          <div>
            <label style={rotulo}>Código do serviço SEDEX (contrato)</label>
            <input style={campo} value={codSedex} onChange={(e) => setCodSedex(e.target.value)} autoComplete="off" placeholder="03220" />
          </div>
          <div>
            <label style={rotulo}>DR do contrato (opcional)</label>
            <input style={campo} value={drContrato} onChange={(e) => setDrContrato(e.target.value)} autoComplete="off" />
          </div>
          <div>
            <label style={rotulo}>Chave de acesso do cartão de postagem (pré-postagem) {chaveSalva ? '(salva)' : ''}</label>
            <input style={campo} type="password" value={chave} onChange={(e) => setChave(e.target.value)} autoComplete="new-password" placeholder={chaveSalva ? 'Deixe em branco para manter' : ''} />
          </div>
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <button type="button" style={principal} onClick={salvar} disabled={!!ocupado}>{ocupado === 'salvar' ? 'Salvando...' : 'Salvar'}</button>
          <button type="button" style={botao} onClick={consultar} disabled={!!ocupado || !configurado}>{ocupado === 'consultar' ? 'Consultando...' : 'Consultar contrato'}</button>
          <button type="button" style={botao} onClick={consultarFaturas} disabled={!!ocupado || !contrato}>{ocupado === 'faturas' ? 'Consultando...' : 'Consultar faturas'}</button>
          <button type="button" style={botao} onClick={consultarPrevia} disabled={!!ocupado || !contrato}>{ocupado === 'previa' ? 'Gerando... (até 1 min)' : 'Consultar prévia'}</button>
          <button type="button" style={botao} onClick={testar} disabled={!!ocupado || !chaveSalva}>{ocupado === 'testar' ? 'Testando...' : 'Testar chave'}</button>
          {msg ? <span style={{ fontSize: 12.5, color: '#15803d' }}>{msg}</span> : null}
        </div>
        {erro ? <div style={{ fontSize: 12.5, color: '#b91c1c' }}>{erro}</div> : null}
        {testeChave ? (
          <div style={{ fontSize: 12.5, color: testeChave.reconhecida ? '#15803d' : '#b91c1c' }}>
            {testeChave.reconhecida ? 'Chave reconhecida pelos Correios' : 'Chave recusada pelos Correios'} (HTTP {testeChave.status}){testeChave.resposta ? ` - ${testeChave.resposta}` : ''}
          </div>
        ) : null}
      </div>

      {previa ? (
        <div style={caixa}>
          <div style={{ fontSize: 15, fontWeight: 600 }}>Prévia da fatura</div>
          <div style={{ fontSize: 12.5, color: 'var(--gray-500)' }}>Lido com a {previa.lidoCom}. {previa.nomeArquivo || ''} · {previa.tipoArquivo || ''} · {previa.tamanho} bytes</div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" style={{ ...botao, fontSize: 12 }} onClick={baixarPrevia}>Baixar arquivo</button>
            <button type="button" style={{ ...botao, fontSize: 12 }} onClick={() => { navigator.clipboard.writeText(previa.inicio).then(() => setMsg('Copiado.')).catch(() => null); }}>Copiar texto</button>
          </div>
          <pre style={{ fontSize: 11, overflow: 'auto', maxHeight: 360, background: 'var(--gray-50, #f8fafc)', padding: 10, borderRadius: 8 }}>{previa.inicio}</pre>
        </div>
      ) : null}

      {faturas ? (
        <div style={caixa}>
          <div style={{ fontSize: 15, fontWeight: 600 }}>Faturas nos Correios</div>
          <div style={{ fontSize: 12.5, color: 'var(--gray-500)' }}>Lido com a {faturas.lidoCom}.</div>
          <button type="button" style={{ ...botao, fontSize: 12, justifySelf: 'start' }} onClick={() => { navigator.clipboard.writeText(JSON.stringify(faturas, null, 2)).then(() => setMsg('Copiado.')).catch(() => null); }}>Copiar</button>
          <pre style={{ fontSize: 11, overflow: 'auto', maxHeight: 360, background: 'var(--gray-50, #f8fafc)', padding: 10, borderRadius: 8 }}>{JSON.stringify(faturas.resposta, null, 2)}</pre>
        </div>
      ) : null}

      {consulta ? (
        <div style={caixa}>
          <div style={{ fontSize: 15, fontWeight: 600 }}>Resultado da consulta</div>
          <div style={{ fontSize: 13, color: '#15803d' }}>Acesso aceito pelos Correios (CNPJ {consulta.cnpj}).</div>
          {consulta.contratos.length === 0 ? <div style={{ fontSize: 13 }}>Nenhum contrato retornado para este acesso.</div> : null}
          {consulta.contratos.map((c: any) => (
            <div key={c.nuContrato} style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 12, display: 'grid', gap: 6, fontSize: 13 }}>
              <div><strong>Contrato {c.nuContrato}</strong> · {String(c.status ?? '—')} · vigência {dataBr(c.dtInicioVigencia)} a {dataBr(c.dtFimVigencia)}</div>
              {(c.cartoes || []).map((k: any) => (
                <div key={k.nuCartaoPostagem}>Cartão de postagem <strong>{k.nuCartaoPostagem}</strong> · {String(k.status ?? '—')} · até {dataBr(k.dtFimVigencia)}</div>
              ))}
              <div style={{ color: 'var(--gray-500)' }}>
                {(c.servicos || []).length ? (c.servicos as any[]).map((s) => `${s.codigo} ${s.descricao}`).join(' · ') : 'Nenhum serviço retornado.'}
              </div>
            </div>
          ))}
          {consulta.avisos.length ? (
            <div style={{ fontSize: 12.5, color: '#a16207', display: 'grid', gap: 3 }}>
              {consulta.avisos.map((a: string, i: number) => <div key={i}>{a}</div>)}
            </div>
          ) : null}
          <details>
            <summary style={{ cursor: 'pointer', fontSize: 12.5, color: 'var(--gray-500)' }}>Resposta completa (sem código de acesso e sem token)</summary>
            <button type="button" style={{ ...botao, margin: '10px 0', fontSize: 12 }} onClick={() => { navigator.clipboard.writeText(detalhes).then(() => setMsg('Copiado.')).catch(() => null); }}>Copiar</button>
            <pre style={{ fontSize: 11, overflow: 'auto', maxHeight: 360, background: 'var(--gray-50, #f8fafc)', padding: 10, borderRadius: 8 }}>{detalhes}</pre>
          </details>
        </div>
      ) : null}
    </div>
  );
}
