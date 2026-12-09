// Categorias de peca da ANB (Curva ABC). Tabelas proprias, separadas das categorias da Nuvemshop (SkuCategoria),
// que continuam intactas — assim da pra voltar atras sem perder nada. 1 categoria por SKU base.
//
// Quem classifica: as regras (palavras de cada categoria). SKU com origem 'regra' e' reclassificado sozinho sempre que as
// categorias/regras mudam ou que aparece SKU novo; SKU com origem 'manual' (voce escolheu) nunca e' mexido.
import { prisma } from './prisma';
import { CATEGORIAS_INICIAIS, CategoriaRegra, criarClassificador } from './categoriasPecaRegras';

export type CategoriaPeca = CategoriaRegra & { observacao: string };
export type FonteCategorias = 'propria' | 'nuvemshop';

export const baseSkuCategoria = (v: any) => String(v || '').replace(/-\d+$/, '').toUpperCase().trim();

const paraCategoria = (r: any): CategoriaPeca => ({ id: Number(r.id), nome: String(r.nome), ordem: Number(r.ordem), itens: String(r.itens || ''), observacao: String(r.observacao || ''), padrao: Boolean(r.padrao) });
const lerCategorias = async (): Promise<CategoriaPeca[]> => (await prisma.$queryRaw<any[]>`SELECT "id", "nome", "ordem", "itens", "observacao", "padrao" FROM "CategoriaPeca" ORDER BY "ordem", "id"`).map(paraCategoria);

// Grava a categoria (regra) de todo SKU base — estoque, vendidos e pre-cadastro.
//  reaplicar=false: so SKUs que ainda nao tem categoria.
//  reaplicar=true : tambem refaz os de origem 'regra' (depois de mudar categorias/palavras). Os 'manual' nunca mudam.
// Sem regra casando => categoria padrao (Carroceria).
export async function reclassificarSkus(reaplicar: boolean): Promise<{ novos: number; alterados: number }> {
  const cats = await lerCategorias();
  if (!cats.length) return { novos: 0, alterados: 0 };
  const classificar = criarClassificador(cats);
  const linhas = await prisma.$queryRaw<any[]>`
    SELECT "idPeca", "descricao" FROM "Peca"
    UNION ALL
    SELECT "idPeca", "descricao" FROM "CadastroPeca" WHERE "status" = 'pre_cadastro'`;
  const atuais = await prisma.$queryRaw<any[]>`SELECT "sku", "categoriaId", "origem" FROM "SkuCategoriaPeca"`;
  const gravado = new Map(atuais.map((r) => [String(r.sku), { categoriaId: Number(r.categoriaId), origem: String(r.origem || 'regra') }]));
  const decididos = new Set<string>();
  const mudar: [string, number][] = [];
  let novos = 0, alterados = 0;
  for (const l of linhas) {
    const sku = baseSkuCategoria(l.idPeca);
    if (!sku || decididos.has(sku)) continue;
    decididos.add(sku);
    const g = gravado.get(sku);
    if (g?.origem === 'manual') continue;
    if (g && !reaplicar) continue;
    const s = classificar(String(l.descricao || ''));
    if (!s.categoriaId) continue;
    if (g && g.categoriaId === s.categoriaId) continue;
    mudar.push([sku, s.categoriaId]);
    if (g) alterados++; else novos++;
  }
  for (let ini = 0; ini < mudar.length; ini += 500) {
    const lote = mudar.slice(ini, ini + 500);
    const valores: any[] = [];
    const ph = lote.map(([sku, categoriaId], i) => {
      valores.push(sku, categoriaId);
      return `($${i * 2 + 1}, $${i * 2 + 2}::int, 'regra', now())`;
    });
    await prisma.$executeRawUnsafe(
      `INSERT INTO "SkuCategoriaPeca" ("sku", "categoriaId", "origem", "atualizadoEm") VALUES ${ph.join(', ')}
       ON CONFLICT ("sku") DO UPDATE SET "categoriaId" = EXCLUDED."categoriaId", "origem" = 'regra', "atualizadoEm" = now() WHERE "SkuCategoriaPeca"."origem" <> 'manual'`,
      ...valores,
    );
  }
  return { novos, alterados };
}

let tabelasProntas: Promise<void> | null = null;
export function garantirTabelasCategoriaPeca() {
  if (!tabelasProntas) {
    tabelasProntas = (async () => {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CategoriaPeca" ("id" SERIAL PRIMARY KEY, "nome" TEXT NOT NULL, "ordem" INTEGER NOT NULL DEFAULT 0, "itens" TEXT NOT NULL DEFAULT '', "observacao" TEXT NOT NULL DEFAULT '', "padrao" BOOLEAN NOT NULL DEFAULT false, "atualizadoEm" TIMESTAMP NOT NULL DEFAULT now())`);
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "SkuCategoriaPeca" ("sku" TEXT PRIMARY KEY, "categoriaId" INTEGER NOT NULL, "origem" TEXT NOT NULL DEFAULT 'regra', "atualizadoEm" TIMESTAMP NOT NULL DEFAULT now())`);
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CategoriaPecaConfig" ("chave" TEXT PRIMARY KEY, "valor" TEXT NOT NULL DEFAULT '')`);
      const total = await prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM "CategoriaPeca"`;
      if (Number(total[0]?.n) === 0) {
        // carga inicial: um unico INSERT pra nunca ficar pela metade
        const valores: any[] = [];
        const linhas = CATEGORIAS_INICIAIS.map((c, i) => {
          valores.push(c.nome, i + 1, c.itens.join('\n'), c.observacao, Boolean(c.padrao));
          const b = i * 5;
          return `($${b + 1}, $${b + 2}::int, $${b + 3}, $${b + 4}, $${b + 5}::boolean)`;
        });
        await prisma.$executeRawUnsafe(`INSERT INTO "CategoriaPeca" ("nome", "ordem", "itens", "observacao", "padrao") VALUES ${linhas.join(', ')}`, ...valores);
      }
      // Na primeira vez ja classifica tudo; depois so os SKUs que ainda nao tem categoria.
      await reclassificarSkus(false);
    })().catch((e) => { tabelasProntas = null; throw e; });
  }
  return tabelasProntas;
}

export async function listarCategoriasPeca(): Promise<CategoriaPeca[]> {
  await garantirTabelasCategoriaPeca();
  return lerCategorias();
}

export async function classificadorAtual() {
  return criarClassificador(await listarCategoriasPeca());
}

export async function categoriasGravadasPorSku(): Promise<Map<string, { categoriaId: number; origem: string }>> {
  await garantirTabelasCategoriaPeca();
  const rows = await prisma.$queryRaw<any[]>`SELECT "sku", "categoriaId", "origem" FROM "SkuCategoriaPeca"`;
  return new Map(rows.map((r) => [String(r.sku), { categoriaId: Number(r.categoriaId), origem: String(r.origem || 'regra') }]));
}

// SKU novo (cadastro, pre-cadastro) entra sozinho: no maximo a cada 30s varre os que ainda nao tem categoria.
let ultimaVarredura = 0;
export async function sincronizarSkusNovos(forcar = false) {
  await garantirTabelasCategoriaPeca();
  if (!forcar && Date.now() - ultimaVarredura < 30000) return;
  ultimaVarredura = Date.now();
  await reclassificarSkus(false);
}

// Depois de editar/criar/excluir categoria: refaz tudo que for 'regra' (os escolhidos a mao ficam).
export async function reaplicarRegras() {
  await garantirTabelasCategoriaPeca();
  ultimaVarredura = Date.now();
  return reclassificarSkus(true);
}

// ── de onde os relatorios (Curva ABC, Markup, Faturamento Geral) tiram as categorias ──
export async function fonteCategorias(): Promise<FonteCategorias> {
  try {
    await garantirTabelasCategoriaPeca();
    const r = await prisma.$queryRaw<{ valor: string }[]>`SELECT "valor" FROM "CategoriaPecaConfig" WHERE "chave" = 'fonte'`;
    return r[0]?.valor === 'nuvemshop' ? 'nuvemshop' : 'propria';
  } catch {
    return 'propria';
  }
}

export async function definirFonteCategorias(fonte: FonteCategorias) {
  await garantirTabelasCategoriaPeca();
  await prisma.$executeRaw`INSERT INTO "CategoriaPecaConfig" ("chave", "valor") VALUES ('fonte', ${fonte}) ON CONFLICT ("chave") DO UPDATE SET "valor" = EXCLUDED."valor"`;
}

// Mesmo formato das linhas de "SkuCategoria" (sku, nome, atualizadoEm), mas com as categorias de peca da ANB: 1 por SKU.
export async function linhasCategoriaPropria(): Promise<{ sku: string; nome: string; atualizadoEm: Date }[]> {
  await sincronizarSkusNovos();
  return prisma.$queryRaw<{ sku: string; nome: string; atualizadoEm: Date }[]>`
    SELECT s."sku", c."nome", s."atualizadoEm" FROM "SkuCategoriaPeca" s JOIN "CategoriaPeca" c ON c."id" = s."categoriaId" ORDER BY s."sku"`;
}
