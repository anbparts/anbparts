// API dos Correios (contrato ANB, cartao de postagem): cotacao de PAC/SEDEX e pre-postagem com etiqueta.
// Preco/prazo usam token gerado com usuario (Meu Correios) + codigo de acesso; a pre-postagem usa a chave de acesso do cartao (Bearer).
import { prisma } from './prisma';

export const HOST_CORREIOS = 'https://api.correios.com.br';
const txt = (v: any) => String(v ?? '').trim();

export async function lerConfigCorreios() {
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CorreiosConfig" (
    "id" INTEGER PRIMARY KEY, "usuario" TEXT, "codigoAcesso" TEXT, "cartaoPostagem" TEXT, "atualizadoEm" TIMESTAMP NOT NULL DEFAULT now())`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "CorreiosConfig" ADD COLUMN IF NOT EXISTS "numeroContrato" TEXT, ADD COLUMN IF NOT EXISTS "codigoAdministrativo" TEXT, ADD COLUMN IF NOT EXISTS "chavePrepostagem" TEXT`);
  const [c] = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "CorreiosConfig" WHERE "id" = 1`);
  return {
    usuario: txt(c?.usuario), codigoAcesso: txt(c?.codigoAcesso), cartaoPostagem: txt(c?.cartaoPostagem),
    numeroContrato: txt(c?.numeroContrato), chavePrepostagem: txt(c?.chavePrepostagem),
  };
}

async function chamar(url: string, init: RequestInit = {}): Promise<{ status: number; ok: boolean; dados: any; buffer: Buffer }> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  const buffer = Buffer.from(await r.arrayBuffer());
  const corpo = buffer.toString('utf8');
  let dados: any = corpo;
  try { dados = JSON.parse(corpo); } catch { dados = corpo.slice(0, 500); }
  return { status: r.status, ok: r.ok, dados, buffer };
}

export const motivoCorreios = (r: { status: number; dados: any }) => {
  const m = Array.isArray(r.dados?.msgs) ? r.dados.msgs.join(' | ') : txt(typeof r.dados === 'string' ? r.dados : r.dados?.message || r.dados?.detail || r.dados?.mensagem);
  return `HTTP ${r.status}${m ? ` - ${m}` : ''}`;
};

// token do cartao de postagem (vale 24h; guarda em memoria ate perto de vencer)
let cache: { token: string; contrato: string; dr: number; cnpj: string; expira: number } | null = null;
export async function tokenCartao() {
  if (cache && cache.expira - Date.now() > 10 * 60000) return cache;
  const cfg = await lerConfigCorreios();
  if (!cfg.usuario || !cfg.codigoAcesso) throw new Error('Correios: salve o usuario e o codigo de acesso em Conf. Conexoes > Correios.');
  const basic = `Basic ${Buffer.from(`${cfg.usuario}:${cfg.codigoAcesso}`).toString('base64')}`;
  const cab = { Authorization: basic, Accept: 'application/json', 'Content-Type': 'application/json' };
  const r = cfg.cartaoPostagem
    ? await chamar(`${HOST_CORREIOS}/token/v1/autentica/cartaopostagem`, { method: 'POST', headers: cab, body: JSON.stringify({ numero: cfg.cartaoPostagem }) })
    : await chamar(`${HOST_CORREIOS}/token/v1/autentica`, { method: 'POST', headers: cab });
  if (!r.ok || !r.dados?.token) throw new Error(`Correios recusaram o usuario/codigo de acesso (${motivoCorreios(r)}).`);
  const cp = r.dados.cartaoPostagem || {};
  const contrato = txt(cp.contrato) || txt(r.dados.contrato?.numero) || cfg.numeroContrato;
  const dr = Number(cp.dr ?? r.dados.contrato?.dr ?? 0) || 0;
  const expira = Date.parse(txt(r.dados.expiraEm)) || Date.now() + 23 * 3600000;
  cache = { token: String(r.dados.token), contrato, dr, cnpj: txt(r.dados.cnpj) || cfg.usuario.replace(/\D/g, ''), expira };
  return cache;
}

const numero = (v: any): number => {
  let s = txt(v).replace(/[^\d.,-]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};

export type PacoteFrete = { pesoKg: number; alturaCm: number; larguraCm: number; comprimentoCm: number };

// PAC e SEDEX do contrato (descricao do servico no contrato, sem Mini/Reverso/etc.)
async function servicosDoContrato(t: Awaited<ReturnType<typeof tokenCartao>>) {
  const r = await chamar(`${HOST_CORREIOS}/meucontrato/v1/empresas/${t.cnpj}/contratos/${t.contrato}/servicos?page=0&size=100`, { headers: { Authorization: `Bearer ${t.token}`, Accept: 'application/json' } });
  if (!r.ok) throw new Error(`Correios: nao li os servicos do contrato ${t.contrato} (${motivoCorreios(r)}).`);
  const itens: any[] = Array.isArray(r.dados) ? r.dados : Array.isArray(r.dados?.itens) ? r.dados.itens : [];
  const nome = (s: any) => txt(s.descricao).toUpperCase();
  const ruim = /MINI|REVERS|HOJE|\b10\b|\b12\b|COBRAR|AGRUP|LOG|INTERNAC|PAGAMENTO/;
  const acha = (marca: RegExp) => itens.find((s) => marca.test(nome(s)) && !ruim.test(nome(s)));
  return { pac: acha(/\bPAC\b/), sedex: acha(/\bSEDEX\b/), todos: itens.map((s) => `${s.codigo} ${s.descricao}`) };
}

export type OpcaoCorreios = { servico: 'PAC' | 'SEDEX'; codigo: string; nome: string; preco: number | null; prazoDias: number | null; erro?: string };

export async function cotarCorreios(p: { cepOrigem: string; cepDestino: string; pacote: PacoteFrete; valorDeclarado?: number }): Promise<OpcaoCorreios[]> {
  const t = await tokenCartao();
  const sv = await servicosDoContrato(t);
  const cab = { Authorization: `Bearer ${t.token}`, Accept: 'application/json' };
  const g = Math.max(1, Math.round(p.pacote.pesoKg * 1000));
  const out: OpcaoCorreios[] = [];
  for (const [rotulo, s] of [['PAC', sv.pac], ['SEDEX', sv.sedex]] as const) {
    if (!s) { out.push({ servico: rotulo, codigo: '', nome: rotulo, preco: null, prazoDias: null, erro: `${rotulo} nao encontrado no contrato (servicos: ${sv.todos.join('; ') || 'nenhum'})` }); continue; }
    const codigo = txt(s.codigo);
    const q = new URLSearchParams({
      cepOrigem: p.cepOrigem, cepDestino: p.cepDestino, psObjeto: String(g), tpObjeto: '2',
      comprimento: String(Math.ceil(p.pacote.comprimentoCm)), largura: String(Math.ceil(p.pacote.larguraCm)), altura: String(Math.ceil(p.pacote.alturaCm)),
      ...(t.contrato ? { nuContrato: t.contrato, nuDR: String(t.dr) } : {}),
      ...(p.valorDeclarado && p.valorDeclarado > 0 ? { vlDeclarado: p.valorDeclarado.toFixed(2) } : {}),
    });
    const [preco, prazo] = await Promise.all([
      chamar(`${HOST_CORREIOS}/preco/v1/nacional/${codigo}?${q}`, { headers: cab }),
      chamar(`${HOST_CORREIOS}/prazo/v1/nacional/${codigo}?cepOrigem=${p.cepOrigem}&cepDestino=${p.cepDestino}`, { headers: cab }),
    ]);
    const nome = txt(s.descricao) || rotulo;
    if (!preco.ok || preco.dados?.txErro) { out.push({ servico: rotulo, codigo, nome, preco: null, prazoDias: null, erro: preco.dados?.txErro ? txt(preco.dados.txErro) : motivoCorreios(preco) }); continue; }
    out.push({ servico: rotulo, codigo, nome, preco: numero(preco.dados?.pcFinal), prazoDias: prazo.ok ? (Number(prazo.dados?.prazoEntrega) || null) : null });
  }
  return out;
}

// ---- pre-postagem + etiqueta ----
const achaPdf = (v: any, n = 0): Buffer | null => {
  if (n > 5 || v == null) return null;
  if (typeof v === 'string') { return v.startsWith('JVBER') ? Buffer.from(v, 'base64') : null; }
  if (Array.isArray(v)) { for (const x of v) { const r = achaPdf(x, n + 1); if (r) return r; } return null; }
  if (typeof v === 'object') { for (const k of Object.keys(v)) { const r = achaPdf(v[k], n + 1); if (r) return r; } }
  return null;
};

export async function criarPrePostagemComEtiqueta(corpo: any): Promise<{ id: string; codigoObjeto: string; pdf: Buffer }> {
  const cfg = await lerConfigCorreios();
  if (!cfg.chavePrepostagem) throw new Error('Correios: salve a chave de acesso do cartao de postagem em Conf. Conexoes > Correios.');
  const cab = { Authorization: `Bearer ${cfg.chavePrepostagem}`, Accept: 'application/json', 'Content-Type': 'application/json' };
  const criada = await chamar(`${HOST_CORREIOS}/prepostagem/v1/prepostagens`, { method: 'POST', headers: cab, body: JSON.stringify(corpo) });
  if (!criada.ok || !criada.dados?.id) throw new Error(`Correios nao criaram a pre-postagem (${motivoCorreios(criada)}).`);
  const id = String(criada.dados.id);
  const codigoObjeto = txt(criada.dados.codigoObjeto);
  const ped = await chamar(`${HOST_CORREIOS}/prepostagem/v1/prepostagens/rotulo/assincrono/pdf`, {
    method: 'POST', headers: cab, body: JSON.stringify({ idsPrePostagem: [id], numeroCartaoPostagem: cfg.cartaoPostagem || undefined, tipoRotulo: 'P', formatoRotulo: 'ET', imprimeRemetente: 'S' }),
  });
  if (!ped.ok) throw new Error(`Pre-postagem ${id} criada (objeto ${codigoObjeto || '?'}), mas o pedido da etiqueta falhou (${motivoCorreios(ped)}).`);
  const recibo = txt(ped.dados?.idRecibo || ped.dados?.recibo || ped.dados?.id);
  if (!recibo) throw new Error(`Pre-postagem ${id} criada, mas os Correios nao devolveram o recibo da etiqueta: ${JSON.stringify(ped.dados).slice(0, 300)}`);
  let ultimo = '';
  for (let i = 0; i < 10; i += 1) {
    await new Promise((r) => setTimeout(r, i === 0 ? 1500 : 2500));
    const dl = await chamar(`${HOST_CORREIOS}/prepostagem/v1/prepostagens/rotulo/download/assincrono/${encodeURIComponent(recibo)}`, { headers: { ...cab, Accept: 'application/json, application/pdf' } });
    if (dl.buffer.subarray(0, 4).toString('latin1') === '%PDF') return { id, codigoObjeto, pdf: dl.buffer };
    const pdf = achaPdf(dl.dados);
    if (dl.ok && pdf) return { id, codigoObjeto, pdf };
    ultimo = motivoCorreios(dl) + (dl.ok ? ` ${JSON.stringify(dl.dados).slice(0, 200)}` : '');
  }
  throw new Error(`Pre-postagem ${id} criada (objeto ${codigoObjeto || '?'}), mas a etiqueta nao ficou pronta: ${ultimo}`);
}
