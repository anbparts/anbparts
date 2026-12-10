import { Router } from 'express';
import { ESCOPOS, autorizarME, detalheEnvioME, lerConfigME, salvarAppME, ultimosEnviosME } from '../lib/melhorenvio';

export const melhorEnvioRouter = Router();
const txt = (v: any) => String(v ?? '').trim();

// Restrito ao Bruno. Secret e tokens nunca sao devolvidos ao front.
melhorEnvioRouter.use((req: any, res, next) => {
  if (txt(req.authUser?.username).toLowerCase() !== 'bruno') return res.status(403).json({ ok: false, error: 'Acesso permitido somente para o administrador.' });
  next();
});

async function status() {
  const c = await lerConfigME();
  const autorizarUrl = c.clientId && c.clientSecret && c.redirectUri
    ? `https://melhorenvio.com.br/oauth/authorize?${new URLSearchParams({ client_id: c.clientId, redirect_uri: c.redirectUri, response_type: 'code', scope: ESCOPOS })}`
    : '';
  return { ok: true, clientId: c.clientId, email: c.email, redirectUri: c.redirectUri, secretConfigurado: !!c.clientSecret, conectado: !!(c.accessToken || c.refreshToken), porToken: !!c.accessToken && !c.refreshToken, expiraEm: c.expiraEm, autorizarUrl };
}

melhorEnvioRouter.get('/', async (_req, res, next) => {
  try { res.json(await status()); } catch (e) { next(e); }
});

melhorEnvioRouter.post('/', async (req, res, next) => {
  try {
    await salvarAppME({ clientId: txt(req.body?.clientId), clientSecret: txt(req.body?.clientSecret), email: txt(req.body?.email), redirectUri: txt(req.body?.redirectUri), token: txt(req.body?.token) });
    res.json(await status());
  } catch (e) { next(e); }
});

melhorEnvioRouter.post('/autorizar', async (req, res) => {
  try {
    await autorizarME(txt(req.body?.code));
    res.json(await status());
  } catch (e: any) { res.status(400).json({ ok: false, error: e?.message || String(e) }); }
});

// Teste da conexao: mostra os ultimos envios da conta.
melhorEnvioRouter.get('/envios', async (_req, res) => {
  try {
    const envios = await Promise.all((await ultimosEnviosME()).slice(0, 10).map(async (o: any) => {
      // situacao atual (a lista pode estar atrasada em relacao a um cancelamento)
      const a: any = await detalheEnvioME(String(o.id)).catch(() => null);
      const marcas = [a?.canceled_at ? 'cancelado' : '', a?.suspended_at ? 'suspenso' : '', a?.expired_at ? 'expirado' : ''].filter(Boolean).join(', ');
      return {
        id: o.id, protocolo: o.protocol, status: `${a?.status || o.status}${marcas ? ` (${marcas})` : ''}`,
        rastreio: o.tracking, destinatario: o.to?.name, nf: o.invoice?.number, criadoEm: o.created_at,
      };
    }));
    res.json({ ok: true, envios });
  } catch (e: any) { res.status(400).json({ ok: false, error: e?.message || String(e) }); }
});
