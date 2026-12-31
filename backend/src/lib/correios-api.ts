// API dos Correios (contrato ANB, cartao de postagem): cotacao de PAC/SEDEX e pre-postagem com etiqueta.
// Preco/prazo usam token gerado com usuario (Meu Correios) + codigo de acesso; a pre-postagem usa a chave de acesso do cartao (Bearer).
import { prisma } from './prisma';

export const HOST_CORREIOS = 'https://api.correios.com.br';
const txt = (v: any) => String(v ?? '').trim();

export async function lerConfigCorreios() {
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CorreiosConfig" (
    "id" INTEGER PRIMARY KEY, "usuario" TEXT, "codigoAcesso" TEXT, "cartaoPostagem" TEXT, "atualizadoEm" TIMESTAMP NOT NULL DEFAULT now())`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "CorreiosConfig" ADD COLUMN IF NOT EXISTS "numeroContrato" TEXT, ADD COLUMN IF NOT EXISTS "codigoAdministrativo" TEXT, ADD COLUMN IF NOT EXISTS "chavePrepostagem" TEXT, ADD COLUMN IF NOT EXISTS "chaveContrato" TEXT, ADD COLUMN IF NOT EXISTS "codigoPac" TEXT, ADD COLUMN IF NOT EXISTS "codigoSedex" TEXT, ADD COLUMN IF NOT EXISTS "drContrato" TEXT, ADD COLUMN IF NOT EXISTS "chaveServicos" TEXT`);
  const [c] = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "CorreiosConfig" WHERE "id" = 1`);
  return {
    usuario: txt(c?.usuario), codigoAcesso: txt(c?.codigoAcesso), cartaoPostagem: txt(c?.cartaoPostagem),
    numeroContrato: txt(c?.numeroContrato), chavePrepostagem: txt(c?.chavePrepostagem),
    chaveContrato: txt(c?.chaveContrato), codigoPac: txt(c?.codigoPac), codigoSedex: txt(c?.codigoSedex), drContrato: txt(c?.drContrato),
    chaveServicos: txt(c?.chaveServicos), // faturas e rastreio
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
let cache: { token: string; contrato: string; dr: number | null; cnpj: string; expira: number } | null = null;
export let avisoToken = '';
export async function tokenCartao() {
  if (cache && cache.expira - Date.now() > 10 * 60000) return cache;
  avisoToken = '';
  const cfg = await lerConfigCorreios();
  if (!cfg.usuario || !cfg.codigoAcesso) throw new Error('Correios: salve o usuario e o codigo de acesso em Conf. Conexoes > Correios.');
  const basic = `Basic ${Buffer.from(`${cfg.usuario}:${cfg.codigoAcesso}`).toString('base64')}`;
  const cab = { Authorization: basic, Accept: 'application/json', 'Content-Type': 'application/json' };
  // 1) login so com usuario + codigo de acesso (mostra se o problema e' nas credenciais)
  const login = await chamar(`${HOST_CORREIOS}/token/v1/autentica`, { method: 'POST', headers: cab });
  if (!login.ok || !login.dados?.token) throw new Error(`Correios recusaram o usuario/codigo de acesso no login (${motivoCorreios(login)}). Confira em Conf. Conexoes > Correios: usuario = login do Meu Correios (sem espacos) e codigo de acesso gerado em Gestao de acesso a APIs (CWS).`);
  // 2) token do cartao de postagem (traz contrato e DR para o preco de contrato); se falhar, segue com o token simples
  let r = login;
  if (cfg.cartaoPostagem) {
    const cartao = await chamar(`${HOST_CORREIOS}/token/v1/autentica/cartaopostagem`, { method: 'POST', headers: cab, body: JSON.stringify({ numero: cfg.cartaoPostagem }) });
    if (cartao.ok && cartao.dados?.token) r = cartao;
    else avisoToken = `Token do cartao ${cfg.cartaoPostagem} recusado (${motivoCorreios(cartao)}); usando o token simples (sem preco de contrato).`;
  }
  const cp = r.dados.cartaoPostagem || {};
  const contrato = txt(cp.contrato) || txt(r.dados.contrato?.numero) || cfg.numeroContrato;
  const drBruto = cp.dr ?? r.dados.contrato?.dr;
  const dr = drBruto == null ? null : Number(drBruto); // sem DR (token simples) nao da pra pedir o preco de contrato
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
  // Chave de acesso do contrato (Preco v3 + Prazo v3), se salva: dispensa o login com codigo de acesso. Codigos PAC/SEDEX vem da configuracao.
  const cfg = await lerConfigCorreios();
  const porChave = !!cfg.chaveContrato;
  const t: { token: string; contrato: string; dr: number | null } = porChave
    ? { token: cfg.chaveContrato, contrato: cfg.numeroContrato, dr: cfg.drContrato ? Number(cfg.drContrato) : null }
    : await tokenCartao();
  const sv = porChave
    ? { pac: { codigo: cfg.codigoPac || '03298', descricao: 'PAC' }, sedex: { codigo: cfg.codigoSedex || '03220', descricao: 'SEDEX' }, todos: [] as string[] }
    : await servicosDoContrato(t as Awaited<ReturnType<typeof tokenCartao>>);
  const cab = { Authorization: `Bearer ${t.token}`, Accept: 'application/json' };
  const g = Math.max(1, Math.round(p.pacote.pesoKg * 1000));
  const out: OpcaoCorreios[] = [];
  for (const [rotulo, s] of [['PAC', sv.pac], ['SEDEX', sv.sedex]] as const) {
    if (!s) { out.push({ servico: rotulo, codigo: '', nome: rotulo, preco: null, prazoDias: null, erro: `${rotulo} nao encontrado no contrato (servicos: ${sv.todos.join('; ') || 'nenhum'})` }); continue; }
    const codigo = txt(s.codigo);
    const q = new URLSearchParams({
      cepOrigem: p.cepOrigem, cepDestino: p.cepDestino, psObjeto: String(g), tpObjeto: '2',
      comprimento: String(Math.ceil(p.pacote.comprimentoCm)), largura: String(Math.ceil(p.pacote.larguraCm)), altura: String(Math.ceil(p.pacote.alturaCm)),
      ...(t.contrato && t.dr != null ? { nuContrato: t.contrato, nuDR: String(t.dr) } : {}),
      // sem vlDeclarado: os Correios exigem o servico adicional de Valor Declarado junto (ERP-052); o preco sai sem ele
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

// Os Correios validam a pre-postagem de forma assincrona: enquanto ela esta "Pendente" o rotulo e' recusado (PPN-288).
// Por isso o pedido do rotulo e' refeito algumas vezes, com intervalo, ate um limite de tempo.
export async function baixarRotuloPrePostagem(id: string): Promise<Buffer> {
  const cfg = await lerConfigCorreios();
  if (!cfg.chavePrepostagem) throw new Error('Correios: salve a chave de acesso do cartao de postagem em Conf. Conexoes > Correios.');
  const cab = { Authorization: `Bearer ${cfg.chavePrepostagem}`, Accept: 'application/json', 'Content-Type': 'application/json' };
  const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const limite = Date.now() + 60000;
  let ultimo = '';
  await esperar(2000);
  while (Date.now() < limite) {
    const ped = await chamar(`${HOST_CORREIOS}/prepostagem/v1/prepostagens/rotulo/assincrono/pdf`, {
      method: 'POST', headers: cab, body: JSON.stringify({ idsPrePostagem: [id], numeroCartaoPostagem: cfg.cartaoPostagem || undefined, tipoRotulo: 'P', formatoRotulo: 'ET', imprimeRemetente: 'S' }),
    });
    const recibo = ped.ok ? txt(ped.dados?.idRecibo || ped.dados?.recibo || ped.dados?.id) : '';
    if (!recibo) {
      ultimo = motivoCorreios(ped);
      if (!/PPN-288|pendente/i.test(ultimo)) break;
      await esperar(5000);
      continue;
    }
    for (let i = 0; i < 6 && Date.now() < limite; i += 1) {
      await esperar(i === 0 ? 1500 : 2500);
      const dl = await chamar(`${HOST_CORREIOS}/prepostagem/v1/prepostagens/rotulo/download/assincrono/${encodeURIComponent(recibo)}`, { headers: { ...cab, Accept: 'application/json, application/pdf' } });
      if (dl.buffer.subarray(0, 4).toString('latin1') === '%PDF') return dl.buffer;
      const pdf = achaPdf(dl.dados);
      if (dl.ok && pdf) return pdf;
      ultimo = motivoCorreios(dl) + (dl.ok ? ` ${JSON.stringify(dl.dados).slice(0, 200)}` : '');
      if (/PPN-288|status igual a Pendente/i.test(ultimo)) break; // recibo perdido: pede um novo
    }
    await esperar(4000);
  }
  throw new Error(ultimo || 'os Correios nao devolveram a etiqueta a tempo');
}

// Depois que a pre-postagem existe nos Correios, falha na etiqueta NAO derruba a operacao: quem chama registra
// a pre-postagem (para nao ficar solta no contrato nem ser criada de novo) e a etiqueta e' buscada depois.
export async function criarPrePostagemComEtiqueta(corpo: any): Promise<{ id: string; codigoObjeto: string; pdf: Buffer | null; erroEtiqueta: string }> {
  const cfg = await lerConfigCorreios();
  if (!cfg.chavePrepostagem) throw new Error('Correios: salve a chave de acesso do cartao de postagem em Conf. Conexoes > Correios.');
  const cab = { Authorization: `Bearer ${cfg.chavePrepostagem}`, Accept: 'application/json', 'Content-Type': 'application/json' };
  const criada = await chamar(`${HOST_CORREIOS}/prepostagem/v1/prepostagens`, { method: 'POST', headers: cab, body: JSON.stringify(corpo) });
  if (!criada.ok || !criada.dados?.id) throw new Error(`Correios nao criaram a pre-postagem (${motivoCorreios(criada)}).`);
  const id = String(criada.dados.id);
  const codigoObjeto = txt(criada.dados.codigoObjeto);
  try { return { id, codigoObjeto, pdf: await baixarRotuloPrePostagem(id), erroEtiqueta: '' }; }
  catch (e: any) { return { id, codigoObjeto, pdf: null, erroEtiqueta: String(e?.message || e) }; }
}

export async function guardarPdfPrePostagem(registroId: number, pdf: Buffer) {
  await garantirTabelaPre();
  await prisma.$executeRawUnsafe(`UPDATE "CorreiosPrePostagem" SET "pdfBase64"=$1 WHERE "id"=$2`, pdf.toString('base64'), registroId);
}

// ---- registro das pre-postagens geradas pelo sistema (reimpressao e cancelamento) ----
let tabelaPre: Promise<void> | null = null;
function garantirTabelaPre() {
  if (!tabelaPre) {
    tabelaPre = prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CorreiosPrePostagem" (
      "id" SERIAL PRIMARY KEY, "pedidoId" TEXT NOT NULL, "pedidoNum" TEXT, "servico" TEXT, "preco" NUMERIC(12,2),
      "idPrePostagem" TEXT NOT NULL, "codigoObjeto" TEXT, "status" TEXT NOT NULL DEFAULT 'ativa', "pdfBase64" TEXT,
      "criadoEm" TIMESTAMPTZ NOT NULL DEFAULT now(), "canceladoEm" TIMESTAMPTZ)`)
      .then(() => prisma.$executeRawUnsafe(`ALTER TABLE "CorreiosPrePostagem" ADD COLUMN IF NOT EXISTS "statusCorreios" TEXT, ADD COLUMN IF NOT EXISTS "statusEm" TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS "tipo" TEXT, ADD COLUMN IF NOT EXISTS "idaId" INTEGER, ADD COLUMN IF NOT EXISTS "validade" TEXT`))
      .then(() => prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "CorreiosPrePostagem_pedido_idx" ON "CorreiosPrePostagem" ("pedidoId","status")`))
      .then(() => undefined)
      .catch((e) => { tabelaPre = null; throw e; });
  }
  return tabelaPre;
}

export async function salvarPrePostagem(p: { pedidoId: string; pedidoNum: string; servico: string; preco: number | null; idPrePostagem: string; codigoObjeto: string; pdf: Buffer | null; tipo?: 'reversa'; idaId?: number; validade?: string }) {
  await garantirTabelaPre();
  await prisma.$executeRawUnsafe(
    `INSERT INTO "CorreiosPrePostagem" ("pedidoId","pedidoNum","servico","preco","idPrePostagem","codigoObjeto","pdfBase64","tipo","idaId","validade") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    p.pedidoId, p.pedidoNum, p.servico, p.preco, p.idPrePostagem, p.codigoObjeto, p.pdf ? p.pdf.toString('base64') : null, p.tipo || 'ida', p.idaId ?? null, p.validade ?? null,
  );
}

// etiqueta Correios ativa do pedido (sem o PDF, a menos que comPdf)
export async function prePostagemAtiva(pedidoId: string, comPdf = false) {
  await garantirTabelaPre();
  const [r] = await prisma.$queryRawUnsafe<any[]>(
    `SELECT "id","pedidoNum","servico","preco"::float AS preco,"idPrePostagem","codigoObjeto","criadoEm"::text AS "criadoEm"${comPdf ? ',"pdfBase64"' : ''}
       FROM "CorreiosPrePostagem" WHERE "pedidoId"=$1 AND "status"='ativa' AND COALESCE("tipo",'ida')='ida' ORDER BY "id" DESC LIMIT 1`, pedidoId,
  );
  return r || null;
}

// cancela no Correios; so marca como cancelada no sistema se o Correios confirmar (ou disser que ja esta cancelada/expirada)
export async function cancelarPrePostagem(pedidoId: string) {
  const ativa = await prePostagemAtiva(pedidoId);
  if (!ativa) throw new Error('Este pedido nao tem etiqueta Correios ativa.');
  return cancelarRegistro(ativa);
}

// cancela pelo registro (id da tabela); so etiquetas ativas
export async function cancelarPrePostagemPorId(id: number) {
  await garantirTabelaPre();
  const [r] = await prisma.$queryRawUnsafe<any[]>(`SELECT "id","idPrePostagem","codigoObjeto","status" FROM "CorreiosPrePostagem" WHERE "id"=$1`, id);
  if (!r) throw new Error('Etiqueta nao encontrada.');
  if (r.status !== 'ativa') throw new Error(`Esta etiqueta ja esta ${r.status}.`);
  return cancelarRegistro(r);
}

async function cancelarRegistro(ativa: { id: number; idPrePostagem: string; codigoObjeto: string }) {  const cfg = await lerConfigCorreios();
  if (!cfg.chavePrepostagem) throw new Error('Correios: salve a chave de acesso do cartao de postagem em Conf. Conexoes > Correios.');
  const r = await chamar(`${HOST_CORREIOS}/prepostagem/v1/prepostagens/${encodeURIComponent(ativa.idPrePostagem)}`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${cfg.chavePrepostagem}`, Accept: 'application/json' },
  });
  const jaFora = /cancelad|expirad|nao encontrad|não encontrad/i.test(motivoCorreios(r));
  if (!r.ok && !jaFora) throw new Error(`Os Correios nao cancelaram a pre-postagem (${motivoCorreios(r)}). Se o objeto ja foi postado, nao da mais para cancelar.`);
  await prisma.$executeRawUnsafe(`UPDATE "CorreiosPrePostagem" SET "status"='cancelada', "canceladoEm"=now() WHERE "id"=$1`, ativa.id);
  return { codigoObjeto: ativa.codigoObjeto, jaCancelada: !r.ok };
}

// cancelamento pelo codigo informado: codigo do objeto (AA123456789BR) ou id da pre-postagem (PR...).
// Serve tambem para pre-postagens que nao ficaram registradas no sistema.
export async function cancelarPorCodigo(codigoInformado: string) {
  const bruto = txt(codigoInformado).replace(/\s+/g, '');
  const ehObjeto = /^[A-Za-z]{2}\d{9}[A-Za-z]{2}$/.test(bruto);
  const codigo = ehObjeto ? bruto.toUpperCase() : bruto;
  if (!ehObjeto && !/^PR[A-Za-z0-9_-]{8,}$/.test(codigo)) throw new Error('Informe o codigo do objeto (ex.: AA123456789BR) ou o ID da pre-postagem (comeca com PR).');
  const cfg = await lerConfigCorreios();
  if (!cfg.chavePrepostagem) throw new Error('Correios: salve a chave de acesso do cartao de postagem em Conf. Conexoes > Correios.');
  const rota = ehObjeto ? `objeto/${encodeURIComponent(codigo)}` : encodeURIComponent(codigo);
  const r = await chamar(`${HOST_CORREIOS}/prepostagem/v1/prepostagens/${rota}`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${cfg.chavePrepostagem}`, Accept: 'application/json' },
  });
  if (!r.ok) throw new Error(`Os Correios nao cancelaram ${codigo} (${motivoCorreios(r)}).`);
  await garantirTabelaPre();
  const registros = await prisma.$executeRawUnsafe(
    `UPDATE "CorreiosPrePostagem" SET "status"='cancelada', "canceladoEm"=now() WHERE ("codigoObjeto"=$1 OR "idPrePostagem"=$1) AND "status"='ativa'`, codigo);
  return { codigo, registrosAtualizados: Number(registros) || 0 };
}

// ---- aba Etiquetas Correios: lista e status ----
export async function listarPrePostagens() {
  await garantirTabelaPre();
  return prisma.$queryRawUnsafe<any[]>(
    `SELECT c."id", c."pedidoId", c."pedidoNum", c."servico", c."preco"::float AS preco, c."idPrePostagem", c."codigoObjeto", c."status", COALESCE(c."tipo",'ida') AS tipo, c."idaId", c."validade",
            c."statusCorreios", c."statusEm"::text AS "statusEm", c."criadoEm"::text AS "criadoEm", c."canceladoEm"::text AS "canceladoEm",
            p."clienteNome" AS cliente, p."entregaCidade" AS cidade, p."entregaUf" AS uf
       FROM "CorreiosPrePostagem" c LEFT JOIN "BlingPedido" p ON p."id" = c."pedidoId"::bigint
      ORDER BY c."id" DESC LIMIT 300`,
  );
}

// consulta o status no Correios (GET /prepostagem/v2/prepostagens?id=) e guarda; cancelada/expirada la tira a etiqueta de "ativa"
export async function consultarStatusPrePostagem(id: number) {
  await garantirTabelaPre();
  const [r] = await prisma.$queryRawUnsafe<any[]>(`SELECT "id","idPrePostagem","codigoObjeto","status" FROM "CorreiosPrePostagem" WHERE "id"=$1`, id);
  if (!r) throw new Error('Etiqueta nao encontrada.');
  const cfg = await lerConfigCorreios();
  if (!cfg.chavePrepostagem) throw new Error('Correios: salve a chave de acesso do cartao de postagem em Conf. Conexoes > Correios.');
  const resp = await chamar(`${HOST_CORREIOS}/prepostagem/v2/prepostagens?id=${encodeURIComponent(r.idPrePostagem)}&page=0&size=1`, {
    method: 'GET', headers: { Authorization: `Bearer ${cfg.chavePrepostagem}`, Accept: 'application/json' },
  });
  if (!resp.ok) throw new Error(`Os Correios nao devolveram o status (${motivoCorreios(resp)}).`);
  const item = (resp.dados?.itens || [])[0];
  if (!item) throw new Error('Os Correios nao encontraram esta pre-postagem.');
  const nomes: Record<number, string> = { 1: 'Pre-atendido', 2: 'Pre-postado (aguardando postagem)', 3: 'Postado', 4: 'Expirado', 5: 'Cancelado', 6: 'Estornado' };
  const cod = Number(item.statusAtual);
  let texto = `${nomes[cod] || String(item.descStatusAtual || 'Status ' + cod)}${item.prazoPostagem && cod <= 2 ? ` - postar ate ${String(item.prazoPostagem).slice(0, 10)}` : ''}`;
  // rastreio do objeto (entrega); se a API nao responder, fica so o status da pre-postagem
  if (cod === 3 && r.codigoObjeto) {
    const rastro: any = await rastrearObjeto(String(r.codigoObjeto)).catch((e: any) => ({ ultimoEvento: String(e?.message || e) }));
    if (rastro?.ultimoEvento) {
      // depois do 1o movimento pos-postagem (ou entregue), "Postado" some e fica so o ultimo evento
      const jaMovimentou = rastro.entregue === true || (Array.isArray(rastro.eventos) && rastro.eventos.length > 1);
      texto = jaMovimentou ? String(rastro.ultimoEvento) : `${texto} - ${rastro.ultimoEvento}`;
    }
  }
  const novoStatus = cod === 5 ? 'cancelada' : cod === 4 ? 'expirada' : cod === 6 ? 'estornada' : r.status;
  await prisma.$executeRawUnsafe(
    `UPDATE "CorreiosPrePostagem" SET "statusCorreios"=$1, "statusEm"=now(), "status"=$2, "canceladoEm"=CASE WHEN $2 <> 'ativa' AND "canceladoEm" IS NULL THEN now() ELSE "canceladoEm" END WHERE "id"=$3`,
    texto, novoStatus, id,
  );
  return { statusCorreios: texto, status: novoStatus, codigoStatus: cod };
}

// ---- rastreio (SRO) e logistica reversa ----
export type EventoRastreio = { quando: string; descricao: string; detalhe: string; de: string; para: string };
// "Agencia dos Correios, Jundiai - SP"
const localRastro = (u: any) => [txt(u?.tipo), [txt(u?.endereco?.cidade), txt(u?.endereco?.uf)].filter(Boolean).join(' - ') || txt(u?.nome)].filter(Boolean).join(', ');

export async function rastrearObjeto(codigoObjeto: string): Promise<{ entregue: boolean; ultimoEvento: string; previsao: string; eventos: EventoRastreio[] }> {
  const cfg = await lerConfigCorreios();
  const chaves = [['faturas e rastreio', cfg.chaveServicos], ['contrato', cfg.chaveContrato], ['cartao', cfg.chavePrepostagem]];
  if (!chaves.some((c) => c[1])) throw new Error('Correios: salve a chave de acesso do contrato em Conf. Conexoes > Correios.');
  const falhas: string[] = [];
  for (const [nome, chave] of chaves) {
    if (!chave) { falhas.push(`chave de ${nome}: nao salva`); continue; }
    const r = await chamar(`${HOST_CORREIOS}/srorastro/v1/objetos/${encodeURIComponent(codigoObjeto)}?resultado=T`, { headers: { Authorization: `Bearer ${chave}`, Accept: 'application/json', 'Accept-Language': 'pt-BR' } });
    if (!r.ok) { falhas.push(`chave de ${nome}: ${motivoCorreios(r)}`); continue; }
    const objeto = r.dados?.objetos?.[0];
    const eventos: any[] = Array.isArray(objeto?.eventos) ? objeto.eventos : [];
    const foiEntregue = (e: any) => (['BDE', 'BDI', 'BDR'].includes(txt(e.codigo)) && Number(e.tipo) === 1) || /entregue ao destinat/i.test(txt(e.descricao));
    const ev = eventos.find(foiEntregue) || eventos[0]; // os eventos vem do mais novo para o mais antigo
    const quando = txt(ev?.dtHrCriado).replace(/^(\d{4})-(\d{2})-(\d{2}).*$/, '$3/$2/$1');
    const dataHora = (v: any) => txt(v).replace(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}:\d{2}))?.*$/, (_m: string, a: string, mes: string, d: string, h?: string) => `${d}/${mes}/${a}${h ? ` ${h}` : ''}`);
    return { previsao: dataHora(objeto?.dtPrevista).slice(0, 10), eventos: eventos.map((e) => ({ quando: dataHora(e.dtHrCriado), descricao: txt(e.descricao), detalhe: txt(e.detalhe), de: localRastro(e.unidade), para: localRastro(e.unidadeDestino) })), entregue: eventos.some(foiEntregue), ultimoEvento: ev ? `${txt(ev.descricao)}${quando ? ` em ${quando}` : ''}` : txt(objeto?.mensagem) || 'sem eventos de rastreio' };
  }
  throw new Error(`Nao consegui consultar o rastreio nos Correios (${falhas.join(' | ')}).`);
}

// Data maxima de entrega pela API de prazo, contada a partir da data de postagem (o rastreio nem sempre traz a previsao).
export async function prazoMaximoEntrega(p: { cepOrigem: string; cepDestino: string; servico: string; postadoEm: string }): Promise<string> {
  const cfg = await lerConfigCorreios();
  const codigo = p.servico === 'SEDEX' ? cfg.codigoSedex || '03220' : cfg.codigoPac || '03298';
  const q = new URLSearchParams({ cepOrigem: p.cepOrigem, cepDestino: p.cepDestino, dtEvento: p.postadoEm.slice(0, 10).replace(/\//g, '-') });
  for (const chave of [cfg.chaveContrato, cfg.chaveServicos].filter(Boolean)) {
    const r = await chamar(`${HOST_CORREIOS}/prazo/v1/nacional/${codigo}?${q}`, { headers: { Authorization: `Bearer ${chave}`, Accept: 'application/json' } });
    const m = r.ok ? /^(\d{4})-(\d{2})-(\d{2})/.exec(txt(r.dados?.dataMaxima)) : null;
    if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  }
  return '';
}

// etiqueta de ida usada como origem da reversa, com a reversa ativa (se houver)
export async function etiquetaDeIda(id: number) {
  await garantirTabelaPre();
  const [r] = await prisma.$queryRawUnsafe<any[]>(`SELECT "id","pedidoId","pedidoNum","codigoObjeto","status",COALESCE("tipo",'ida') AS tipo FROM "CorreiosPrePostagem" WHERE "id"=$1`, id);
  if (!r) throw new Error('Etiqueta nao encontrada.');
  if (r.tipo !== 'ida') throw new Error('A logistica reversa parte da etiqueta de ida.');
  if (r.status === 'cancelada') throw new Error('Esta etiqueta foi cancelada.');
  if (!r.codigoObjeto) throw new Error('Esta etiqueta nao tem codigo de objeto.');
  const [rev] = await prisma.$queryRawUnsafe<any[]>(`SELECT "codigoObjeto" FROM "CorreiosPrePostagem" WHERE "idaId"=$1 AND "tipo"='reversa' AND "status"='ativa' LIMIT 1`, id);
  if (rev) throw new Error(`Ja existe uma reversa ativa para este envio (objeto ${rev.codigoObjeto || '?'}). Reimprima ou cancele antes de gerar outra.`);
  return r as { id: number; pedidoId: string; pedidoNum: string; codigoObjeto: string };
}
