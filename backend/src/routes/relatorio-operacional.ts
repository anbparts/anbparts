import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { garantirTabelaFotoEtapa, skuFoto } from '../lib/foto-etapas';

export const relatorioOperacionalRouter = Router();

// Quem criou cada pre-cadastro (CadastroPeca nao tem essa coluna). Grava daqui pra frente; o historico fica sem registro.
let tabelaPronta: Promise<any> | null = null;
function garantirTabela() {
  if (!tabelaPronta) {
    tabelaPronta = prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CadastroPecaAutor" (
      "cadastroId" INTEGER PRIMARY KEY, "usuario" TEXT NOT NULL, "criadoEm" TIMESTAMPTZ NOT NULL DEFAULT now())`)
      .catch((e) => { tabelaPronta = null; throw e; });
  }
  return tabelaPronta;
}

// best-effort: nunca trava o pre-cadastro
export async function registrarAutorCadastro(cadastroId: any, usuario: any) {
  const id = Number(cadastroId);
  const nome = String(usuario || '').trim();
  if (!id || !nome) return;
  try {
    await garantirTabela();
    await prisma.$executeRawUnsafe(`INSERT INTO "CadastroPecaAutor" ("cadastroId","usuario") VALUES ($1,$2) ON CONFLICT ("cadastroId") DO NOTHING`, id, nome);
  } catch (e) { console.error('[relatorio-operacional] autor do pre-cadastro', e); }
}

// Pendencias do que esta parado no pre-cadastro. "liberadoEm" = desde quando esta sem pendencia (volta a nulo se surgir outra).
let tabelaPendencias: Promise<any> | null = null;
function garantirTabelaPendencias() {
  if (!tabelaPendencias) {
    tabelaPendencias = prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CadastroPecaPendencia" (
      "cadastroId" INTEGER PRIMARY KEY, "pendencias" JSONB NOT NULL, "liberadoEm" TIMESTAMPTZ,
      "acompanhadoDesde" TIMESTAMPTZ NOT NULL DEFAULT now(), "verificadoEm" TIMESTAMPTZ NOT NULL DEFAULT now())`)
      .catch((e) => { tabelaPendencias = null; throw e; });
  }
  return tabelaPendencias;
}

export const estadoVerificacao = { rodando: false, erro: '' };

export async function gravarPendencias(cadastroId: number, pendencias: string[]) {
  await garantirTabelaPendencias();
  await prisma.$executeRawUnsafe(
    `INSERT INTO "CadastroPecaPendencia" ("cadastroId","pendencias","liberadoEm") VALUES ($1, $2::jsonb, CASE WHEN $3 THEN now() END)
     ON CONFLICT ("cadastroId") DO UPDATE SET "pendencias" = EXCLUDED."pendencias", "verificadoEm" = now(),
       "liberadoEm" = CASE WHEN $3 THEN COALESCE("CadastroPecaPendencia"."liberadoEm", now()) END`,
    cadastroId, JSON.stringify(pendencias), pendencias.length === 0);
}

const baseSku = (v: any) => String(v || '').replace(/-\d+$/, '').toUpperCase().trim();

const fmtDia = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });
// Dia no fuso de Sao Paulo (AAAA-MM-DD). Datas digitadas sem hora sao gravadas em 00:00 UTC e valem o proprio dia.
function dia(d: Date) {
  const iso = d.toISOString();
  return iso.slice(11, 23) === '00:00:00.000' ? iso.slice(0, 10) : fmtDia.format(d);
}
const diasEntre = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

const FAIXAS = [
  { label: 'Mesmo dia', max: 0 },
  { label: '1 a 3 dias', max: 3 },
  { label: '4 a 7 dias', max: 7 },
  { label: '8 a 15 dias', max: 15 },
  { label: '16 a 30 dias', max: 30 },
  { label: 'Mais de 30 dias', max: Infinity },
];

function resumoTempo(lista: number[]) {
  if (!lista.length) return { media: null, mediana: null, quantidade: 0 };
  const ord = [...lista].sort((a, b) => a - b);
  const meio = Math.floor(ord.length / 2);
  return {
    media: Math.round((ord.reduce((s, n) => s + n, 0) / ord.length) * 10) / 10,
    mediana: ord.length % 2 ? ord[meio] : (ord[meio - 1] + ord[meio]) / 2,
    quantidade: ord.length,
  };
}

// GET /relatorio-operacional?de=AAAA-MM-DD&ate=AAAA-MM-DD&motoId=1
relatorioOperacionalRouter.get('/', async (req, res, next) => {
  try {
    const hoje = dia(new Date());
    const valida = (v: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    const de = valida(req.query.de) ? String(req.query.de) : `${hoje.slice(0, 7)}-01`;
    const ate = valida(req.query.ate) ? String(req.query.ate) : hoje;
    const motoId = Number(req.query.motoId) || 0;
    const noPeriodo = (d: string) => d >= de && d <= ate;
    const filtro = motoId ? { motoId } : {};

    await garantirTabela();
    await garantirTabelaPendencias();
    const linhasPend: any[] = await prisma.$queryRawUnsafe(`SELECT "cadastroId", "pendencias", "liberadoEm", "acompanhadoDesde", "verificadoEm" FROM "CadastroPecaPendencia"`);
    const pendDe = new Map<number, any>();
    let inicioAcomp: Date | null = null;
    let ultimaVerificacao: Date | null = null;
    for (const l of linhasPend) {
      pendDe.set(Number(l.cadastroId), l);
      if (!inicioAcomp || l.acompanhadoDesde < inicioAcomp) inicioAcomp = l.acompanhadoDesde;
      if (!ultimaVerificacao || l.verificadoEm > ultimaVerificacao) ultimaVerificacao = l.verificadoEm;
    }
    const temposComPendencia: number[] = [];
    const temposPronta: number[] = [];
    const [cadastros, pecas, motos, autores] = await Promise.all([
      prisma.cadastroPeca.findMany({ where: filtro, select: { id: true, motoId: true, idPeca: true, descricao: true, estoque: true, status: true, pecaRestrita: true, sucata: true, createdAt: true } as any }) as Promise<any[]>,
      prisma.peca.findMany({ where: filtro, select: { motoId: true, idPeca: true, cadastro: true, sucata: true } as any }) as Promise<any[]>,
      prisma.moto.findMany({ select: { id: true, marca: true, modelo: true, ano: true }, orderBy: [{ marca: 'asc' }, { modelo: 'asc' }] }),
      prisma.$queryRawUnsafe(`SELECT "cadastroId", "usuario" FROM "CadastroPecaAutor"`) as Promise<any[]>,
    ]);
    // a tabela do Copiar Moto so existe depois do primeiro uso dele
    const copiados = new Set<number>();
    try {
      const rows: any[] = await prisma.$queryRawUnsafe(`SELECT "cadastroId" FROM "CopiaMotoItem" WHERE "cadastroId" IS NOT NULL`);
      for (const r of rows) copiados.add(Number(r.cadastroId));
    } catch { /* sem copias ainda */ }

    const nomeMoto = new Map<number, string>();
    for (const m of motos) nomeMoto.set(m.id, [m.marca, m.modelo, m.ano].filter(Boolean).join(' '));
    const autorDe = new Map<number, string>();
    for (const a of autores) autorDe.set(Number(a.cadastroId), a.usuario);

    // entrada no estoque de cada SKU base = data da primeira unidade
    const entrada = new Map<string, string>();
    const sucataSku = new Set<string>();
    const restritaSku = new Set<string>();
    for (const c of cadastros) {
      if (c.sucata) sucataSku.add(baseSku(c.idPeca));
      if (c.pecaRestrita) restritaSku.add(baseSku(c.idPeca));
    }
    for (const p of pecas) {
      const sku = baseSku(p.idPeca);
      if (p.sucata) sucataSku.add(sku);
      const d = dia(p.cadastro);
      const atual = entrada.get(sku);
      if (!atual || d < atual) entrada.set(sku, d);
    }
    const semAnuncio = (sku: string) => sucataSku.has(sku) || restritaSku.has(sku);

    const meses: string[] = [];
    {
      let ano = Number(ate.slice(0, 4));
      let mes = Number(ate.slice(5, 7));
      for (let i = 0; i < 12; i++) {
        meses.unshift(`${ano}-${String(mes).padStart(2, '0')}`);
        mes -= 1;
        if (!mes) { mes = 12; ano -= 1; }
      }
    }
    const porMes = new Map<string, { mes: string; preCadastradas: number; anunciadas: number }>();
    for (const m of meses) porMes.set(m, { mes: m, preCadastradas: 0, anunciadas: 0 });

    const preCadastradas = { skus: 0, unidades: 0, viaCopiaMoto: 0 };
    const anunciadas = { skus: 0, unidades: 0 };
    const semRevenda = { skus: 0, unidades: 0 };
    const porPessoa = new Map<string, number>();
    const pendentes: any[] = [];
    const tempos: number[] = [];
    const faixas = FAIXAS.map((f) => ({ label: f.label, quantidade: 0 }));

    for (const c of cadastros) {
      const sku = baseSku(c.idPeca);
      const criado = dia(c.createdAt);
      const mes = porMes.get(criado.slice(0, 7));
      if (mes) mes.preCadastradas += 1;
      if (noPeriodo(criado)) {
        preCadastradas.skus += 1;
        preCadastradas.unidades += Number(c.estoque) || 1;
        if (copiados.has(c.id)) preCadastradas.viaCopiaMoto += 1;
        const autor = autorDe.get(c.id) || 'Sem registro';
        porPessoa.set(autor, (porPessoa.get(autor) || 0) + 1);
      }
      if (c.status === 'pre_cadastro') {
        const pend = pendDe.get(c.id);
        pendentes.push({
          pendencias: pend ? pend.pendencias : null,
          diasPronta: pend?.liberadoEm ? Math.max(0, diasEntre(dia(pend.liberadoEm), hoje)) : null,
          sku: c.idPeca, descricao: c.descricao, moto: nomeMoto.get(c.motoId) || '', desde: criado,
          dias: Math.max(0, diasEntre(criado, hoje)), unidades: Number(c.estoque) || 1,
          restrita: Boolean(c.pecaRestrita), sucata: Boolean(c.sucata),
        });
        continue;
      }
      // tempo no pre-cadastro: conta no periodo em que a peca ENTROU no estoque
      const entrou = entrada.get(sku);
      if (!entrou || !noPeriodo(entrou)) continue;
      const dias = Math.max(0, diasEntre(criado, entrou));
      tempos.push(dias);
      faixas[FAIXAS.findIndex((f) => dias <= f.max)].quantidade += 1;

      // separacao com/sem pendencia: so o que foi acompanhado desde que nasceu
      if (!inicioAcomp || c.createdAt < inicioAcomp) continue;
      const pend = pendDe.get(c.id);
      if (!pend) {
        // entrou antes da primeira verificacao (mesmo dia): nao houve espera
        if (dias === 0) { temposComPendencia.push(0); temposPronta.push(0); }
        continue;
      }
      const comPendencia = pend.liberadoEm ? Math.min(dias, Math.max(0, diasEntre(criado, dia(pend.liberadoEm)))) : dias;
      temposComPendencia.push(comPendencia);
      temposPronta.push(dias - comPendencia);
    }

    for (const [sku, d] of Array.from(entrada.entries())) {
      const semVenda = semAnuncio(sku);
      const mes = porMes.get(d.slice(0, 7));
      if (mes && !semVenda) mes.anunciadas += 1;
      if (noPeriodo(d)) (semVenda ? semRevenda : anunciadas).skus += 1;
    }
    for (const p of pecas) {
      if (!noPeriodo(dia(p.cadastro))) continue;
      (semAnuncio(baseSku(p.idPeca)) ? semRevenda : anunciadas).unidades += 1;
    }

    // Fotos: etapas por SKU (datas vindas dos avisos de WhatsApp/e-mail e do processamento)
    await garantirTabelaFotoEtapa();
    const etapas: any[] = await prisma.$queryRawUnsafe(`SELECT * FROM "FotoEtapa"`);
    const skusDaMoto = motoId ? new Set([...cadastros, ...pecas].map((x) => skuFoto(x.idPeca))) : null;
    const fotos = { liberadas: 0, tratadas: 0, processadas: 0 };
    const filaTratamento: any[] = [];
    const filaProcessar: any[] = [];
    const temposTratamento: number[] = [];
    const temposProcessar: number[] = [];
    for (const f of etapas) {
      if (sucataSku.has(f.sku) || (skusDaMoto && !skusDaMoto.has(f.sku))) continue;
      const lib = f.liberadaEm ? dia(f.liberadaEm) : '';
      const trat = f.tratadaEm ? dia(f.tratadaEm) : '';
      const proc = f.processadaEm ? dia(f.processadaEm) : '';
      if (lib && noPeriodo(lib)) fotos.liberadas += 1;
      if (trat && noPeriodo(trat)) {
        fotos.tratadas += 1;
        if (lib && lib <= trat) temposTratamento.push(diasEntre(lib, trat));
      }
      if (proc && noPeriodo(proc)) {
        fotos.processadas += 1;
        if (trat && trat <= proc) temposProcessar.push(diasEntre(trat, proc));
      }
      if (f.aguardandoTratamento && lib) filaTratamento.push({ sku: f.sku, dias: Math.max(0, diasEntre(lib, hoje)) });
      if (f.aguardandoProcessar && trat) filaProcessar.push({ sku: f.sku, dias: Math.max(0, diasEntre(trat, hoje)) });
    }
    filaTratamento.sort((a, b) => b.dias - a.dias);
    filaProcessar.sort((a, b) => b.dias - a.dias);

    pendentes.sort((a, b) => b.dias - a.dias || String(a.sku).localeCompare(String(b.sku)));

    res.json({
      de, ate,
      motos: motos.map((m) => ({ id: m.id, nome: nomeMoto.get(m.id) })),
      preCadastradas,
      anunciadas,
      semRevenda,
      tempo: resumoTempo(tempos),
      fotos: { ...fotos, filaTratamento, filaProcessar, tempoTratamento: resumoTempo(temposTratamento), tempoProcessar: resumoTempo(temposProcessar) },
      tempoComPendencia: resumoTempo(temposComPendencia),
      tempoPronta: resumoTempo(temposPronta),
      verificacao: { rodando: estadoVerificacao.rodando, erro: estadoVerificacao.erro, ultima: ultimaVerificacao, desde: inicioAcomp },
      faixas,
      meses: meses.map((m) => porMes.get(m)),
      porPessoa: Array.from(porPessoa.entries()).map(([usuario, skus]) => ({ usuario, skus })).sort((a, b) => b.skus - a.skus),
      pendentes,
    });
  } catch (e) { next(e); }
});
