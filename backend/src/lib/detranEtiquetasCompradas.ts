// Listagem de etiquetas Detran COMPRADAS pelo CNPJ (planilha dos distribuidores) + regras de uso:
//   1) toda etiqueta avulsa informada num SKU precisa constar nessa listagem (cartela da moto = base da moto + posicao 001..034);
//   2) a mesma etiqueta nunca pode estar em 2 SKUs diferentes (um SKU pode ter varias etiquetas).
// Tabela criada sob demanda (sem migration): "DetranEtiquetaComprada".
import { prisma } from './prisma';

const txt = (v: any) => String(v ?? '').trim();

export const normalizarEtiqueta = (v: any) => txt(v).toUpperCase().replace(/\s+/g, '');
export const etiquetasDoTexto = (v: any): string[] => txt(v).split('/').map(normalizarEtiqueta).filter(Boolean);
const skuBase = (v: any) => txt(v).toUpperCase().replace(/-\d+$/, '');

export type LinhaCompra = { numero: any; lote?: any; cnpj?: any; distribuidor?: any; criadoEm?: any; status?: any; tipoVeiculo?: any };

let tabelaPronta: Promise<void> | null = null;
export function garantirTabelaCompradas(): Promise<void> {
  if (!tabelaPronta) {
    tabelaPronta = (async () => {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "DetranEtiquetaComprada" (
        "numero" TEXT PRIMARY KEY,
        "lote" TEXT,
        "cnpj" TEXT,
        "distribuidor" TEXT,
        "criadoEm" TIMESTAMPTZ,
        "statusCartela" TEXT,
        "tipoVeiculo" TEXT,
        "importadoEm" TIMESTAMPTZ NOT NULL DEFAULT now())`);
      // Etiqueta danificada/perdida: sai da lista de disponiveis e nao pode mais ser usada.
      await prisma.$executeRawUnsafe(`ALTER TABLE "DetranEtiquetaComprada" ADD COLUMN IF NOT EXISTS "descartadaEm" TIMESTAMPTZ`);
      await prisma.$executeRawUnsafe(`ALTER TABLE "DetranEtiquetaComprada" ADD COLUMN IF NOT EXISTS "descarteMotivo" TEXT`);
    })().catch((e) => { tabelaPronta = null; throw e; });
  }
  return tabelaPronta;
}

// Importa/atualiza a listagem (idempotente: reimportar o mesmo arquivo so atualiza).
export async function importarCompradas(linhas: LinhaCompra[]) {
  await garantirTabelaCompradas();
  const existentes = new Set((await prisma.$queryRawUnsafe<any[]>(`SELECT "numero" FROM "DetranEtiquetaComprada"`)).map((r) => String(r.numero)));
  const validas = new Map<string, LinhaCompra & { numero: string }>();
  const invalidas: string[] = [];
  for (const l of linhas) {
    const numero = normalizarEtiqueta(l.numero);
    if (!numero) continue;
    if (!/^SP\d{11}$|^SP\d{14}$/.test(numero)) { invalidas.push(numero); continue; }
    validas.set(numero, { ...l, numero });
  }
  let novas = 0;
  let atualizadas = 0;
  const lista = Array.from(validas.values());
  for (let i = 0; i < lista.length; i += 200) {
    const lote = lista.slice(i, i + 200);
    const params: any[] = [];
    const valores = lote.map((l, idx) => {
      const b = idx * 7;
      const data = l.criadoEm ? new Date(l.criadoEm) : null;
      params.push(l.numero, txt(l.lote) || null, txt(l.cnpj) || null, txt(l.distribuidor) || null, data && !isNaN(data.getTime()) ? data : null, txt(l.status) || null, txt(l.tipoVeiculo).toUpperCase() || null);
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7})`;
    });
    await prisma.$executeRawUnsafe(
      `INSERT INTO "DetranEtiquetaComprada" ("numero","lote","cnpj","distribuidor","criadoEm","statusCartela","tipoVeiculo")
       VALUES ${valores.join(',')}
       ON CONFLICT ("numero") DO UPDATE SET "lote"=EXCLUDED."lote","cnpj"=EXCLUDED."cnpj","distribuidor"=EXCLUDED."distribuidor",
         "criadoEm"=EXCLUDED."criadoEm","statusCartela"=EXCLUDED."statusCartela","tipoVeiculo"=EXCLUDED."tipoVeiculo","importadoEm"=now()`,
      ...params,
    );
    for (const l of lote) { if (existentes.has(l.numero)) atualizadas += 1; else novas += 1; }
  }
  const total = await prisma.$queryRawUnsafe<any[]>(`SELECT COUNT(*)::int AS n FROM "DetranEtiquetaComprada"`);
  return { recebidas: linhas.length, novas, atualizadas, invalidas: invalidas.slice(0, 30), totalInvalidas: invalidas.length, totalNaBase: Number(total[0]?.n || 0) };
}

// Todas as etiquetas hoje em uso no sistema (pecas, pre-cadastro e historico de devolucao) -> SKU base que as usa.
async function mapaEtiquetasEmUso() {
  const uso = new Map<string, string>();
  const [pecas, cadastros, historico] = await Promise.all([
    prisma.peca.findMany({ where: { detranEtiqueta: { not: null } }, select: { idPeca: true, detranEtiqueta: true } }),
    (prisma as any).cadastroPeca.findMany({ where: { detranEtiqueta: { not: null } }, select: { idPeca: true, detranEtiqueta: true } }),
    prisma.historicoDevolucao.findMany({ where: { etiquetasDetran: { not: null } }, select: { idPeca: true, etiquetasDetran: true } }),
  ]);
  for (const p of pecas) for (const e of etiquetasDoTexto(p.detranEtiqueta)) if (!uso.has(e)) uso.set(e, skuBase(p.idPeca));
  for (const p of cadastros as any[]) for (const e of etiquetasDoTexto(p.detranEtiqueta)) if (!uso.has(e)) uso.set(e, skuBase(p.idPeca));
  for (const h of historico) for (const e of etiquetasDoTexto(h.etiquetasDetran)) if (!uso.has(e)) uso.set(e, skuBase(h.idPeca));
  return uso;
}

// Cartelas de MOTO em uso: tabela "Cartela" (ativas e inativadas) + prefixo atual da moto.
async function mapaCartelasEmUso() {
  const uso = new Map<string, { ativa: boolean; moto: string }>();
  const cartelas = await prisma.$queryRawUnsafe<any[]>(
    `SELECT c."cartelaId", c."ativa", m."marca", m."modelo", m."ano" FROM "Cartela" c JOIN "Moto" m ON m."id" = c."motoId"`,
  ).catch(() => [] as any[]);
  for (const c of cartelas) uso.set(normalizarEtiqueta(c.cartelaId), { ativa: c.ativa !== false, moto: [c.marca, c.modelo, c.ano].filter(Boolean).join(' ') });
  const motos = await prisma.moto.findMany({ where: { detranCartelaId: { not: null } }, select: { detranCartelaId: true, marca: true, modelo: true, ano: true } });
  for (const m of motos) {
    const n = normalizarEtiqueta(m.detranCartelaId);
    if (n && !uso.has(n)) uso.set(n, { ativa: true, moto: [m.marca, m.modelo, m.ano].filter(Boolean).join(' ') });
  }
  return uso;
}

export type SituacaoEtiqueta = 'disponivel' | 'em_uso' | 'descartada';

// Lista da listagem comprada com a situacao de cada etiqueta (disponivel / em uso / descartada) e onde esta sendo usada.
export async function listarCompradas(f: { situacao?: string; tipo?: string; busca?: string } = {}) {
  await garantirTabelaCompradas();
  const rows = await prisma.$queryRawUnsafe<any[]>(
    `SELECT "numero","lote","cnpj","distribuidor","criadoEm","statusCartela","tipoVeiculo","descartadaEm","descarteMotivo" FROM "DetranEtiquetaComprada" ORDER BY "numero" ASC`,
  );
  const [usoSku, usoCartela] = await Promise.all([mapaEtiquetasEmUso(), mapaCartelasEmUso()]);
  const todas = rows.map((r) => {
    const numero = String(r.numero);
    const tipo = txt(r.tipoVeiculo) || 'SEM TIPO';
    let situacao: SituacaoEtiqueta = 'disponivel';
    let detalhe = '';
    if (r.descartadaEm) { situacao = 'descartada'; detalhe = txt(r.descarteMotivo); }
    else if (tipo === 'MOTO' && usoCartela.has(numero)) {
      const c = usoCartela.get(numero)!;
      situacao = 'em_uso';
      detalhe = `${c.moto}${c.ativa ? '' : ' (cartela inativada)'}`;
    } else if (tipo !== 'MOTO' && usoSku.has(numero)) { situacao = 'em_uso'; detalhe = `SKU ${usoSku.get(numero)}`; }
    return {
      numero, tipo, lote: txt(r.lote), distribuidor: txt(r.distribuidor), cnpj: txt(r.cnpj), criadoEm: r.criadoEm, statusCartela: txt(r.statusCartela),
      situacao, detalhe, descartadaEm: r.descartadaEm || null,
    };
  });
  const resumo: Record<string, { total: number; disponiveis: number; emUso: number; descartadas: number }> = {};
  for (const e of todas) {
    const x = (resumo[e.tipo] = resumo[e.tipo] || { total: 0, disponiveis: 0, emUso: 0, descartadas: 0 });
    x.total += 1;
    if (e.situacao === 'disponivel') x.disponiveis += 1; else if (e.situacao === 'em_uso') x.emUso += 1; else x.descartadas += 1;
  }
  const q = txt(f.busca).toUpperCase();
  const itens = todas.filter((e) => {
    if (f.tipo && f.tipo !== 'todas' && e.tipo !== f.tipo) return false;
    if (f.situacao && f.situacao !== 'todas' && e.situacao !== f.situacao) return false;
    if (q && !(e.numero.includes(q) || e.lote.toUpperCase().includes(q) || e.detalhe.toUpperCase().includes(q))) return false;
    return true;
  });
  return { resumo, itens, total: todas.length };
}

// Valida o ID de cartela que vai ser atribuido a uma moto: precisa ser uma cartela de MOTO da listagem comprada, nao danificada
// e nao usada por outra moto. So cobra se a listagem ja tem cartelas de moto importadas. Devolve a mensagem de erro (ou null).
export async function validarCartelaParaMoto(cartelaBruta: any, motoId: number): Promise<string | null> {
  await garantirTabelaCompradas();
  const numero = normalizarEtiqueta(cartelaBruta);
  if (!numero) return null;

  const outraMoto = await prisma.moto.findFirst({
    where: { id: { not: motoId }, detranCartelaId: { equals: numero, mode: 'insensitive' } },
    select: { marca: true, modelo: true, ano: true },
  });
  const outroRegistro = outraMoto ? [] : await prisma.$queryRawUnsafe<any[]>(
    `SELECT m."marca", m."modelo", m."ano" FROM "Cartela" c JOIN "Moto" m ON m."id" = c."motoId" WHERE UPPER(c."cartelaId") = $1 AND c."motoId" <> $2`,
    numero, motoId,
  ).catch(() => [] as any[]);
  const dona: any = outraMoto || outroRegistro[0];
  if (dona) return `A cartela ${numero} ja esta atribuida a moto ${[dona.marca, dona.modelo, dona.ano].filter(Boolean).join(' ')}.`;

  const total = await prisma.$queryRawUnsafe<any[]>(`SELECT COUNT(*)::int AS n FROM "DetranEtiquetaComprada" WHERE "tipoVeiculo" = 'MOTO'`);
  if (!Number(total[0]?.n)) return null;
  const linhas = await prisma.$queryRawUnsafe<any[]>(
    `SELECT "tipoVeiculo","descartadaEm","descarteMotivo" FROM "DetranEtiquetaComprada" WHERE "numero" = $1`, numero,
  );
  const linha = linhas[0];
  if (!linha) return `A cartela ${numero} nao consta na listagem de etiquetas compradas. Confira o numero ou importe a listagem atualizada em Etiquetas Detran.`;
  if (txt(linha.tipoVeiculo) !== 'MOTO') return `O numero ${numero} consta na listagem comprada, mas nao e uma cartela de moto.`;
  if (linha.descartadaEm) return `A cartela ${numero} foi marcada como danificada${txt(linha.descarteMotivo) ? ` (${txt(linha.descarteMotivo)})` : ''} e nao pode ser usada.`;
  return null;
}

// Motos cadastradas que ainda nao tem cartela atribuida (sem ID de cartela no cadastro e sem Cartela ativa):
// cada uma vai consumir 1 cartela de moto do saldo disponivel.
export async function motosSemCartela() {
  const rows = await prisma.$queryRawUnsafe<any[]>(
    `SELECT m."id", m."marca", m."modelo", m."ano" FROM "Moto" m
     WHERE COALESCE(TRIM(m."detranCartelaId"), '') = ''
       AND NOT EXISTS (SELECT 1 FROM "Cartela" c WHERE c."motoId" = m."id" AND c."ativa" = true)
     ORDER BY m."id" ASC`,
  ).catch(() => [] as any[]);
  return rows.map((m) => ({ id: Number(m.id), nome: [m.marca, m.modelo, m.ano].filter(Boolean).join(' ') }));
}

export async function resumoCompradas() {
  const { resumo, total } = await listarCompradas();
  const ultima = await prisma.$queryRawUnsafe<any[]>(`SELECT MAX("importadoEm") AS d FROM "DetranEtiquetaComprada"`);
  return { total, porTipo: resumo, ultimaImportacao: ultima[0]?.d || null };
}

// Marca como danificada/perdida (sai dos disponiveis). Nao permite se a etiqueta ja esta em uso.
export async function descartarComprada(numeroBruto: any, motivo: any) {
  const numero = normalizarEtiqueta(numeroBruto);
  const { itens } = await listarCompradas({ busca: numero });
  const e = itens.find((x) => x.numero === numero);
  if (!e) throw new Error('Etiqueta nao encontrada na listagem comprada.');
  if (e.situacao === 'em_uso') throw new Error(`Essa etiqueta ja esta em uso (${e.detalhe}). So etiquetas disponiveis podem ser marcadas como danificadas.`);
  await prisma.$executeRawUnsafe(`UPDATE "DetranEtiquetaComprada" SET "descartadaEm" = now(), "descarteMotivo" = $2 WHERE "numero" = $1`, numero, txt(motivo) || 'Danificada');
}

export async function restaurarComprada(numeroBruto: any) {
  await garantirTabelaCompradas();
  await prisma.$executeRawUnsafe(`UPDATE "DetranEtiquetaComprada" SET "descartadaEm" = NULL, "descarteMotivo" = NULL WHERE "numero" = $1`, normalizarEtiqueta(numeroBruto));
}

// Divergencias de etiqueta de um SKU, para o Resumo do Pre-cadastro: numero fora da listagem comprada, etiqueta danificada ou
// repetida em outro SKU. Carrega tudo uma vez (o resumo avalia ate 500 SKUs). Devolve null se a listagem ainda nao foi importada.
// Texto livre (ex.: "SIM") nao entra aqui: ja e' sinalizado como "Etiqueta Detran" pelo padrao SP + 14 numeros.
export async function criarContextoDivergencias() {
  await garantirTabelaCompradas();
  const rows = await prisma.$queryRawUnsafe<any[]>(`SELECT "numero","tipoVeiculo","descartadaEm" FROM "DetranEtiquetaComprada"`);
  if (!rows.length) return null;
  const compradas = new Map<string, boolean>(rows.map((r) => [String(r.numero), !!r.descartadaEm]));
  const cartelasMoto = new Set(rows.filter((r) => txt(r.tipoVeiculo) === 'MOTO').map((r) => String(r.numero)));
  const motos = await prisma.moto.findMany({ select: { id: true, detranCartelaId: true } });
  const baseMoto = new Map<number, string>(motos.map((m) => [m.id, normalizarEtiqueta(m.detranCartelaId)]));
  const bases = new Map<string, Set<string>>();
  const add = (texto: any, sku: any) => { for (const e of etiquetasDoTexto(texto)) { const s = bases.get(e) || new Set<string>(); s.add(skuBase(sku)); bases.set(e, s); } };
  const [pecas, cadastros, historico] = await Promise.all([
    prisma.peca.findMany({ where: { detranEtiqueta: { not: null } }, select: { idPeca: true, detranEtiqueta: true } }),
    (prisma as any).cadastroPeca.findMany({ where: { detranEtiqueta: { not: null } }, select: { idPeca: true, detranEtiqueta: true } }),
    prisma.historicoDevolucao.findMany({ where: { etiquetasDetran: { not: null } }, select: { idPeca: true, etiquetasDetran: true } }),
  ]);
  for (const p of pecas) add(p.detranEtiqueta, p.idPeca);
  const skusComPeca = new Set((await prisma.peca.findMany({ select: { idPeca: true } })).map((p) => String(p.idPeca))); // SKU ja virou peca: a etiqueta da peca manda, pre-cadastro antigo e ignorado
  for (const p of cadastros as any[]) if (!skusComPeca.has(String(p.idPeca))) add(p.detranEtiqueta, p.idPeca);
  for (const h of historico) add(h.etiquetasDetran, h.idPeca);

  return (sku: any, motoId: any, texto: any): string[] => {
    const out: string[] = [];
    const meu = skuBase(sku);
    for (const e of etiquetasDoTexto(texto)) {
      if (!/^SP\d{14}$/.test(e)) continue;
      const pos = Number(e.slice(-3));
      const ehCartela = pos >= 1 && pos <= 34 && ((baseMoto.get(Number(motoId)) && e.slice(0, -3) === baseMoto.get(Number(motoId))) || cartelasMoto.has(e.slice(0, -3)));
      if (!compradas.has(e) && !ehCartela) out.push(`${e} fora da listagem comprada`);
      else if (compradas.get(e)) out.push(`${e} marcada como danificada`);
      const outros = Array.from(bases.get(e) || []).filter((b) => b !== meu);
      if (outros.length) out.push(`${e} repetida no SKU ${outros[0]}`);
    }
    return out;
  };
}

// Validacao de etiquetas NOVAS de um SKU. `jaTinha` = etiquetas que o SKU ja possuia (nao sao revalidadas: dado antigo nao trava edicao).
// Devolve a mensagem de erro (ou null se esta tudo certo).
// modo 'preCadastro': so recusa etiqueta REPETIDA (em outro SKU ou 2x no mesmo SKU). Texto livre (ex.: "SIM") e numero fora da listagem
// passam e ficam sinalizados como divergencia no Resumo do Pre-cadastro (ver criarContextoDivergencias).
// modo 'estrito' (padrao, usado em Pecas/Estoque/devolucao): alem da repeticao, exige constar na listagem comprada e nao estar danificada.
export async function validarEtiquetasParaSku(o: { etiquetas: any[]; skuBase: string; motoId?: number | null; jaTinha?: any[]; modo?: 'estrito' | 'preCadastro' }): Promise<string | null> {
  await garantirTabelaCompradas();
  const preCadastro = o.modo === 'preCadastro';
  const todas = (o.etiquetas || []).map(normalizarEtiqueta).filter(Boolean).filter((e) => !preCadastro || /^SP\d{14}$/.test(e));
  const repetida = todas.find((e, i) => todas.indexOf(e) !== i);
  if (repetida) return `A etiqueta ${repetida} foi informada mais de uma vez neste SKU.`;
  const jaTinha = new Set((o.jaTinha || []).map(normalizarEtiqueta));
  const alvo = todas.filter((e) => !jaTinha.has(e));
  if (!alvo.length) return null;
  const meuSku = skuBase(o.skuBase);

  // 1) precisa constar na listagem comprada (so cobra se a listagem ja foi importada)
  const total = await prisma.$queryRawUnsafe<any[]>(`SELECT COUNT(*)::int AS n FROM "DetranEtiquetaComprada"`);
  if (!preCadastro && Number(total[0]?.n) > 0) {
    const linhasCompradas = await prisma.$queryRawUnsafe<any[]>(`SELECT "numero","descartadaEm","descarteMotivo" FROM "DetranEtiquetaComprada" WHERE "numero" = ANY($1::text[])`, alvo);
    const compradas = new Set(linhasCompradas.map((r) => String(r.numero)));
    const descartada = linhasCompradas.find((r) => r.descartadaEm);
    if (descartada) return `A etiqueta ${descartada.numero} foi marcada como danificada${txt(descartada.descarteMotivo) ? ` (${txt(descartada.descarteMotivo)})` : ''} e nao pode ser usada.`;
    const cartelasMoto = new Set((await prisma.$queryRawUnsafe<any[]>(`SELECT "numero" FROM "DetranEtiquetaComprada" WHERE "tipoVeiculo" = 'MOTO'`)).map((r) => String(r.numero)));
    let baseMoto = '';
    if (o.motoId) {
      const m: any = await prisma.moto.findUnique({ where: { id: Number(o.motoId) }, select: { detranCartelaId: true } }).catch(() => null);
      baseMoto = normalizarEtiqueta(m?.detranCartelaId);
    }
    for (const e of alvo) {
      if (compradas.has(e)) continue;
      const pos = Number(e.slice(-3));
      const base = e.slice(0, -3);
      const ehPosicaoDeCartela = e.length > 3 && pos >= 1 && pos <= 34 && ((baseMoto && base === baseMoto) || cartelasMoto.has(base));
      if (ehPosicaoDeCartela) continue;
      return `A etiqueta ${e} nao consta na listagem de etiquetas compradas. Confira o numero ou importe a listagem atualizada em Etiquetas Detran.`;
    }
  }

  // 2) a mesma etiqueta nunca em 2 SKUs (considera pecas, pre-cadastro e historico de devolucao)
  for (const e of alvo) {
    const [pecas, cadastros, historico] = await Promise.all([
      prisma.peca.findMany({ where: { detranEtiqueta: { contains: e, mode: 'insensitive' } }, select: { idPeca: true, detranEtiqueta: true } }),
      (prisma as any).cadastroPeca.findMany({ where: { detranEtiqueta: { contains: e, mode: 'insensitive' } }, select: { idPeca: true, detranEtiqueta: true } }),
      prisma.historicoDevolucao.findMany({ where: { etiquetasDetran: { contains: e, mode: 'insensitive' } }, select: { idPeca: true, etiquetasDetran: true } }),
    ]);
    for (const p of pecas) if (etiquetasDoTexto(p.detranEtiqueta).includes(e) && skuBase(p.idPeca) !== meuSku) return `A etiqueta ${e} ja esta no SKU ${p.idPeca}. Uma etiqueta nao pode estar em dois SKUs.`;
    // pre-cadastro so vale enquanto o SKU nao virou peca: se a peca ja existe, a etiqueta dela (tabela Peca) manda e o pre-cadastro antigo e ignorado
    const skusComPeca = new Set((await prisma.peca.findMany({ where: { idPeca: { in: (cadastros as any[]).map((p) => String(p.idPeca)) } }, select: { idPeca: true } })).map((p) => p.idPeca));
    for (const p of cadastros as any[]) if (!skusComPeca.has(String(p.idPeca)) && etiquetasDoTexto(p.detranEtiqueta).includes(e) && skuBase(p.idPeca) !== meuSku) return `A etiqueta ${e} ja esta no pre-cadastro do SKU ${p.idPeca}. Uma etiqueta nao pode estar em dois SKUs.`;
    for (const h of historico) if (etiquetasDoTexto(h.etiquetasDetran).includes(e) && skuBase(h.idPeca) !== meuSku) return `A etiqueta ${e} ja foi usada no SKU ${h.idPeca} (historico de devolucao). Uma etiqueta nao pode estar em dois SKUs.`;
  }
  return null;
}
