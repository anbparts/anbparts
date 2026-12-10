'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

// Conf. Conexoes -> Melhor Envio. Esta pagina tambem e' o retorno (callback) da autorizacao.
const caixa: any = { background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 12, padding: 18, display: 'grid', gap: 12 };
const rotulo: any = { display: 'block', fontSize: 11.5, color: 'var(--gray-500)', marginBottom: 4 };
const campo: any = { width: '100%', padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 8, fontSize: 13, boxSizing: 'border-box' };
const botao: any = { padding: '8px 16px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--white)', fontSize: 13, fontWeight: 600, cursor: 'pointer' };
const principal: any = { ...botao, background: 'var(--blue-500)', borderColor: 'var(--blue-500)', color: '#fff' };

export default function ConfigMelhorEnvioPage() {
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [token, setToken] = useState('');
  const [email, setEmail] = useState('');
  const [callback, setCallback] = useState('');
  const [info, setInfo] = useState<any>(null);
  const [envios, setEnvios] = useState<any[] | null>(null);
  const [msg, setMsg] = useState('');
  const [erro, setErro] = useState('');
  const [ocupado, setOcupado] = useState(false);

  const aplicar = (d: any) => {
    setInfo(d); setClientId(d.clientId || ''); setEmail(d.email || ''); setSecret(''); setToken('');
    setCallback(d.redirectUri || `${window.location.origin}/config-melhorenvio`);
  };

  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get('code');
    const carregar = async () => {
      try {
        if (code) {
          window.history.replaceState({}, '', '/config-melhorenvio');
          aplicar(await api.melhorEnvio.autorizar(code));
          setMsg('Conta autorizada.');
        } else {
          aplicar(await api.melhorEnvio.get());
        }
      } catch (e: any) { setErro(e.message); api.melhorEnvio.get().then(aplicar).catch(() => null); }
    };
    carregar();
  }, []);

  async function executar(acao: () => Promise<void>) {
    setOcupado(true); setErro(''); setMsg('');
    try { await acao(); } catch (e: any) { setErro(e.message); }
    setOcupado(false);
  }

  const salvar = () => executar(async () => { aplicar(await api.melhorEnvio.save({ clientId, clientSecret: secret, email, redirectUri: callback, token })); setMsg('Salvo.'); });
  const testar = () => executar(async () => { setEnvios((await api.melhorEnvio.envios()).envios); });

  return (
    <div style={{ padding: 20, display: 'grid', gap: 16, maxWidth: 900 }}>
      <div style={caixa}>
        <div style={{ fontSize: 15, fontWeight: 600 }}>Melhor Envio — impressão de etiquetas</div>
        <div style={{ fontSize: 12.5, color: 'var(--gray-500)' }}>
          Cole o token de acesso gerado no painel do Melhor Envio (com permissão para ver e imprimir etiquetas). O sistema só consulta e imprime etiquetas já compradas.
        </div>
        <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}>
          <div>
            <label style={rotulo}>Token de acesso {info?.porToken ? '(salvo)' : ''}</label>
            <input style={campo} type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="new-password" placeholder={info?.porToken ? 'Deixe em branco para manter' : ''} />
          </div>
          <div>
            <label style={rotulo}>E-mail de contato técnico (exigido pela API)</label>
            <input style={campo} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" />
          </div>
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <button type="button" style={principal} onClick={salvar} disabled={ocupado}>Salvar</button>
          <button type="button" style={botao} disabled={ocupado || !info?.conectado} onClick={testar}>Testar (últimos envios)</button>
          <span style={{ fontSize: 12.5, color: info?.conectado ? '#15803d' : 'var(--gray-500)' }}>
            {info?.conectado ? `Conectado${info?.expiraEm ? ` · token vale até ${new Date(info.expiraEm).toLocaleDateString('pt-BR')}` : ''}` : 'Não conectado'}
          </span>
          {msg ? <span style={{ fontSize: 12.5, color: '#15803d' }}>{msg}</span> : null}
        </div>
        <details>
          <summary style={{ cursor: 'pointer', fontSize: 12.5, color: 'var(--gray-500)' }}>Outra forma: aplicativo (Client ID e Secret)</summary>
          <div style={{ display: 'grid', gap: 12, marginTop: 12 }}>
            <div>
              <label style={rotulo}>URL de redirecionamento (copie igual para o aplicativo)</label>
              <input style={campo} value={callback} onChange={(e) => setCallback(e.target.value)} />
            </div>
            <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
              <div>
                <label style={rotulo}>Client ID</label>
                <input style={campo} value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" />
              </div>
              <div>
                <label style={rotulo}>Secret {info?.secretConfigurado ? '(salvo)' : ''}</label>
                <input style={campo} type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="new-password" placeholder={info?.secretConfigurado ? 'Deixe em branco para manter' : ''} />
              </div>
            </div>
            <div>
              <button type="button" style={botao} disabled={ocupado || !info?.autorizarUrl} onClick={() => { window.location.href = info.autorizarUrl; }}>Autorizar aplicativo (salve antes)</button>
            </div>
          </div>
        </details>
        {erro ? <div style={{ fontSize: 12.5, color: '#b91c1c' }}>{erro}</div> : null}
      </div>

      {envios ? (
        <div style={{ ...caixa, fontSize: 12.5 }}>
          <div style={{ fontSize: 15, fontWeight: 600 }}>Últimos envios</div>
          {envios.length === 0 ? <div>Nenhum envio retornado.</div> : envios.map((o) => (
            <div key={o.id} style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
              <strong>{o.destinatario || '—'}</strong> · {o.protocolo} · {o.status} · rastreio {o.rastreio || '—'}{o.nf ? ` · NF ${o.nf}` : ''}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
