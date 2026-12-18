// Melhor Envio: conexao por token de acesso gerado no painel (ou aplicativo OAuth) e busca da etiqueta ja comprada no site.
// Le e imprime etiquetas ja compradas e cota o frete (shipping-calculate). Nao compra nem gera etiqueta.
import { prisma } from './prisma';

const BASE = 'https://melhorenvio.com.br';
export const ESCOPOS = 'orders-read shipping-print shipping-calculate';
const txt = (v: any) => String(v ?? '').trim();
const digitos = (v: any) => txt(v).replace(/\D/g, '');

export type ConfigME = { clientId: string; clientSecret: string; email: string; redirectUri: string; accessToken: string; refreshToken: string; expiraEm: Date | null };

export async function lerConfigME(): Promise<ConfigME> {
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "MelhorEnvioConfig" (
    "id" INTEGER PRIMARY KEY, "clientId" TEXT, "clientSecret" TEXT, "email" TEXT, "redirectUri" TEXT,
    "accessToken" TEXT, "refreshToken" TEXT, "expiraEm" TIMESTAMPTZ, "atualizadoEm" TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await prisma.$executeRawUnsafe(`INSERT INTO "MelhorEnvioConfig" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING`);
  const [c] = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "MelhorEnvioConfig" WHERE "id" = 1`);
  return {
    clientId: txt(c?.clientId), clientSecret: txt(c?.clientSecret), email: txt(c?.email), redirectUri: txt(c?.redirectUri),
    accessToken: txt(c?.accessToken), refreshToken: txt(c?.refreshToken), expiraEm: c?.expiraEm ? new Date(c.expiraEm) : null,
  };
}

// validade gravada dentro do proprio token (JWT)
function validadeDoToken(token: string): string | null {
  try {
    const dados = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8'));
    return dados?.exp ? new Date(Number(dados.exp) * 1000).toISOString() : null;
  } catch { return null; }
}

// Mudou o aplicativo (Client ID ou Secret): a autorizacao antiga nao vale mais.
// Token colado do painel substitui qualquer autorizacao anterior (nao tem refresh).
export async function salvarAppME(d: { clientId: string; clientSecret: string; email: string; redirectUri: string; token?: string }) {
  const atual = await lerConfigME();
  const secret = d.clientSecret || atual.clientSecret;
  const trocou = atual.clientId !== d.clientId || atual.clientSecret !== secret;
  await prisma.$executeRawUnsafe(
    `UPDATE "MelhorEnvioConfig" SET "clientId"=$1, "clientSecret"=$2, "email"=$3, "redirectUri"=$4, "atualizadoEm"=now() WHERE "id"=1`,
    d.clientId, secret, d.email, d.redirectUri,
  );
  const token = String(d.token || '').replace(/^Bearer\s+/i, '').replace(/\s+/g, '');
  if (token) {
    await prisma.$executeRawUnsafe(`UPDATE "MelhorEnvioConfig" SET "accessToken"=$1, "refreshToken"=NULL, "expiraEm"=$2::timestamptz WHERE "id"=1`, token, validadeDoToken(token));
  } else if (trocou) await prisma.$executeRawUnsafe(`UPDATE "MelhorEnvioConfig" SET "accessToken"=NULL, "refreshToken"=NULL, "expiraEm"=NULL WHERE "id"=1`);
}

const agente = (c: ConfigME) => `ANB Parts${c.email ? ` (${c.email})` : ''}`;

async function pedirToken(c: ConfigME, extra: Record<string, string>) {
  const r = await fetch(`${BASE}/oauth/token`, {
    method: 'POST', signal: AbortSignal.timeout(25000),
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': agente(c) },
    body: JSON.stringify({ client_id: Number(c.clientId) || c.clientId, client_secret: c.clientSecret, ...extra }),
  });
  const d: any = await r.json().catch(() => ({}));
  if (!r.ok || !d?.access_token) throw new Error(`Melhor Envio recusou a autorizacao (HTTP ${r.status}${d?.message ? ` - ${d.message}` : d?.error ? ` - ${d.error}` : ''}).`);
  const expira = new Date(Date.now() + (Number(d.expires_in) || 30 * 86400) * 1000);
  await prisma.$executeRawUnsafe(
    `UPDATE "MelhorEnvioConfig" SET "accessToken"=$1, "refreshToken"=$2, "expiraEm"=$3::timestamptz, "atualizadoEm"=now() WHERE "id"=1`,
    String(d.access_token), String(d.refresh_token || c.refreshToken), expira.toISOString(),
  );
  return String(d.access_token);
}

export async function autorizarME(code: string) {
  const c = await lerConfigME();
  return pedirToken(c, { grant_type: 'authorization_code', redirect_uri: c.redirectUri, code });
}

export async function renovarME() {
  const c = await lerConfigME();
  if (!c.refreshToken) throw new Error('Melhor Envio nao autorizado (Conf. Conexoes > Melhor Envio).');
  return pedirToken(c, { grant_type: 'refresh_token', refresh_token: c.refreshToken });
}

export async function conectadoME() {
  const c = await lerConfigME();
  return !!(c.accessToken || c.refreshToken);
}

// access_token vale 30 dias e o refresh 45: renova com folga, mesmo sem ninguem imprimir
export function startRenovacaoMelhorEnvio() {
  const tick = async () => {
    try {
      const c = await lerConfigME();
      if (c.refreshToken && c.expiraEm && c.expiraEm.getTime() - Date.now() < 10 * 86400000) await renovarME();
    } catch (e: any) { console.error('[melhorenvio] renovacao falhou:', e?.message || e); }
  };
  setTimeout(() => { void tick(); }, 90 * 1000);
  setInterval(() => { void tick(); }, 12 * 3600 * 1000);
}

async function meGet(caminho: string): Promise<Response> {
  const c = await lerConfigME();
  let token = c.accessToken;
  if (c.refreshToken && (!token || (c.expiraEm && c.expiraEm.getTime() - Date.now() < 3600000))) token = await renovarME();
  if (!token) throw new Error('Melhor Envio nao conectado (Conf. Conexoes > Melhor Envio).');
  const pedir = (t: string) => fetch(`${BASE}${caminho}`, { signal: AbortSignal.timeout(30000), headers: { Accept: 'application/json', Authorization: `Bearer ${t}`, 'User-Agent': agente(c) } });
  let r = await pedir(token);
  if (r.status === 401 && c.refreshToken) r = await pedir(await renovarME());
  if (r.status === 401) throw new Error('Melhor Envio recusou o token (invalido, expirado ou de teste). Gere outro e salve em Conf. Conexoes.');
  return r;
}

async function meJson(caminho: string): Promise<any> {
  const r = await meGet(caminho);
  const d: any = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`Melhor Envio HTTP ${r.status}${d?.message ? ` - ${d.message}` : d?.error ? ` - ${d.error}` : ''}`);
  return d;
}

// Cotacao de frete (so consulta preco; nao compra). Exige a permissao shipping-calculate no token.
export async function calcularFreteME(p: { cepOrigem: string; cepDestino: string; pesoKg: number; alturaCm: number; larguraCm: number; comprimentoCm: number; valorSegurado: number }) {
  const c = await lerConfigME();
  let token = c.accessToken;
  if (c.refreshToken && (!token || (c.expiraEm && c.expiraEm.getTime() - Date.now() < 3600000))) token = await renovarME();
  if (!token) throw new Error('Melhor Envio nao conectado (Conf. Conexoes > Melhor Envio).');
  const corpo = JSON.stringify({
    from: { postal_code: digitos(p.cepOrigem) }, to: { postal_code: digitos(p.cepDestino) },
    package: { height: Math.max(2, Math.ceil(p.alturaCm)), width: Math.max(11, Math.ceil(p.larguraCm)), length: Math.max(16, Math.ceil(p.comprimentoCm)), weight: Math.max(0.01, p.pesoKg) },
    options: { insurance_value: Math.max(0, p.valorSegurado), receipt: false, own_hand: false },
  });
  const pedir = (t: string) => fetch(`${BASE}/api/v2/me/shipment/calculate`, {
    method: 'POST', signal: AbortSignal.timeout(30000), body: corpo,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, 'User-Agent': agente(c) },
  });
  let r = await pedir(token);
  if (r.status === 401 && c.refreshToken) r = await pedir(await renovarME());
  const d: any = await r.json().catch(() => null);
  if (r.status === 401 || r.status === 403) throw new Error(`Melhor Envio recusou a cotacao (HTTP ${r.status}${d?.message ? ` - ${d.message}` : ''}). Falta a permissao shipping-calculate: refaca a autorizacao em Conf. Conexoes > Melhor Envio (ou gere o token com essa permissao).`);
  if (!r.ok) throw new Error(`Melhor Envio HTTP ${r.status}${d?.message ? ` - ${d.message}` : d?.error ? ` - ${d.error}` : ''}`);
  return (Array.isArray(d) ? d : []).map((o: any) => ({
    id: o.id, servico: txt(o.name), transportadora: txt(o.company?.name),
    preco: Number(String(o.custom_price ?? o.price ?? '').replace(',', '.')) || null,
    prazoDias: Number(o.custom_delivery_time ?? o.delivery_time) || null,
    erro: o.error ? txt(o.error) : '',
  }));
}

const lista = (d: any): any[] => (Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : []);
export const ultimosEnviosME = async () => lista(await meJson('/api/v2/me/orders'));

const descartado = (o: any) => /cancel|expired|pending|suspend/i.test(txt(o?.status)) || !!o?.canceled_at || !!o?.expired_at || !!o?.suspended_at;
export const detalheEnvioME = (id: string) => meJson(`/api/v2/me/orders/${encodeURIComponent(id)}`);

// A busca pode devolver um envio ja cancelado como liberado: confirma a situacao atual de cada um antes de usar.
async function primeiroValido(candidatos: any[]) {
  for (const o of candidatos.slice(0, 5)) {
    const atual = await detalheEnvioME(txt(o.id)).catch((e: any) => { if (/HTTP 404/.test(String(e?.message))) return { status: 'canceled' }; throw e; });
    if (!descartado(atual)) return o;
  }
  return null;
}
const maisNovo = (a: any, b: any) => txt(b?.created_at).localeCompare(txt(a?.created_at));

// Etiqueta do pedido: pela chave/numero da NF; sem NF no envio, pelo documento + CEP do destinatario.
export async function acharEnvioME(p: { chave?: string; nfNumero?: string; documento?: string; cep?: string }) {
  const documento = digitos(p.documento);
  const cep = digitos(p.cep);
  const mesmoNumero = (o: any) => !!p.nfNumero && Number(o?.invoice?.number) === Number(p.nfNumero);
  const mesmoCliente = (o: any) => [digitos(o?.to?.document), digitos(o?.to?.company_document)].includes(documento) && !!documento;
  const mesmoCep = (o: any) => !!cep && digitos(o?.to?.postal_code) === cep;
  const escolher = (envios: any[]) => {
    const ok = envios.filter((o) => !descartado(o)).sort(maisNovo);
    // em ordem de preferencia, sem repetir
    return Array.from(new Set([
      ...ok.filter((o) => !!p.chave && digitos(o?.invoice?.key) === p.chave),
      ...ok.filter((o) => mesmoNumero(o) && (mesmoCliente(o) || mesmoCep(o))),
      // sem NF informada no envio: cliente + CEP (envio com NF diferente nao serve)
      ...ok.filter((o) => !digitos(o?.invoice?.key) && !Number(o?.invoice?.number) && mesmoCep(o) && (!documento || mesmoCliente(o))),
      // pedido sem NF conhecida no Bling: a NF do envio nao tem com o que comparar, vale cliente + CEP
      ...ok.filter((o) => !p.chave && !p.nfNumero && mesmoCep(o) && mesmoCliente(o)),
    ]));
  };
  if (documento) {
    const achado = await primeiroValido(escolher(lista(await meJson(`/api/v2/me/orders/search?q=${documento}`))));
    if (achado) return achado;
  }
  const recentes = [...lista(await meJson('/api/v2/me/orders?status=released')), ...lista(await meJson('/api/v2/me/orders?status=posted'))];
  return primeiroValido(escolher(recentes));
}

// Procura o envio so com o que ja esta gravado aqui (nome, CEP e data do pedido), sem consultar o Bling.
// Vale o envio do mesmo CEP criado a partir do dia do pedido (o nome desempata); sem CEP batendo, so o nome completo igual.
const semAcento = (v: any) => txt(v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ');
export async function acharEnvioMEPorCliente(p: { nome?: string; cep?: string; desde?: string }) {
  const nome = semAcento(p.nome);
  const cep = digitos(p.cep);
  if (!nome && cep.length !== 8) return null;
  const paginas = await Promise.all([
    '/api/v2/me/orders?status=released', '/api/v2/me/orders?status=posted', '/api/v2/me/orders',
    ...(nome ? [`/api/v2/me/orders/search?q=${encodeURIComponent(txt(p.nome))}`] : []),
  ].map((c) => meJson(c).then(lista).catch(() => [] as any[])));
  const vistos = new Map<string, any>();
  for (const o of paginas.flat()) if (o?.id) vistos.set(String(o.id), o);
  const ok = Array.from(vistos.values())
    .filter((o) => !descartado(o) && (!p.desde || txt(o?.created_at).slice(0, 10) >= p.desde))
    .sort(maisNovo);
  const doCep = ok.filter((o) => cep.length === 8 && digitos(o?.to?.postal_code) === cep);
  const primeiroNome = (v: any) => semAcento(v).split(' ')[0];
  const comNome = doCep.filter((o) => !!nome && primeiroNome(o?.to?.name) === primeiroNome(nome));
  const candidatos = comNome.length ? comNome
    : doCep.length === 1 ? doCep
    : ok.filter((o) => !!nome && semAcento(o?.to?.name) === nome);
  return primeiroValido(candidatos);
}

// Arquivo da etiqueta ja gerada. A API responde o arquivo direto ou um link para ele.
export async function arquivoEtiquetaME(id: string, formato: 'jpeg' | 'pdf'): Promise<Buffer> {
  const r = await meGet(`/api/v2/me/imprimir/${formato}/${encodeURIComponent(id)}`);
  const bruto = Buffer.from(await r.arrayBuffer());
  if (!r.ok) throw new Error(`Melhor Envio HTTP ${r.status} ao imprimir: ${bruto.toString('utf8').slice(0, 200)}`);
  const ehArquivo = (b: Buffer) => b.subarray(0, 4).toString('latin1') === '%PDF' || (b[0] === 0xff && b[1] === 0xd8) || b.subarray(1, 4).toString('latin1') === 'PNG';
  if (ehArquivo(bruto)) return bruto;
  const link = /https:(?:\\?\/){2}[^"'\s}\]]+/.exec(bruto.toString('utf8'))?.[0]?.replace(/\\\//g, '/').replace(/\\u0026/g, '&');
  if (!link) throw new Error(`Melhor Envio nao devolveu o arquivo da etiqueta: ${bruto.toString('utf8').slice(0, 200)}`);
  const f = await fetch(link, { signal: AbortSignal.timeout(30000) });
  const arquivo = Buffer.from(await f.arrayBuffer());
  if (!f.ok || !ehArquivo(arquivo)) throw new Error(`Nao consegui baixar o arquivo da etiqueta (HTTP ${f.status}).`);
  return arquivo;
}
