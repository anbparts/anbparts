// Categoria do Mercado Livre aprendida por TIPO DE PECA + condicao: guarda a ultima categoria definida pelo
// usuario (IA, escolha a mao ou anuncio criado) e a reaproveita quando a busca automatica cairia em "Outros".
import { prisma } from './prisma';
import { folhaMLPorId } from './mlCategorias';

const norm = (s: string | null | undefined) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export const categoriaGenerica = (nome: string | null | undefined) => /^outr[oa]s$/.test(norm(nome));

// "Kit Balanceiro Original HONDA NC 750X 2022 - Usd" -> "kit balanceiro" (o que vem antes de "Original" ou da marca).
export function tipoDaPeca(titulo: string, marca?: string | null) {
  let t = ` ${norm(titulo)} `;
  for (const corte of ['original', norm(marca)]) {
    const i = corte ? t.indexOf(` ${corte} `) : -1;
    if (i >= 0) t = t.slice(0, i + 1);
  }
  return t.split(' ').filter((p) => p && p !== 'usd' && p !== 'usado' && p !== 'usada' && p !== 'novo' && p !== 'nova').join(' ');
}

let tabelaPronta: Promise<void> | null = null;
function garantirTabela() {
  if (!tabelaPronta) {
    tabelaPronta = prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "MlCategoriaAprendida" ("tipo" TEXT NOT NULL, "condicao" TEXT NOT NULL, "categoriaId" TEXT NOT NULL, "atualizadoEm" TIMESTAMP NOT NULL DEFAULT now(), PRIMARY KEY ("tipo", "condicao"))`)
      .then(() => undefined).catch((e) => { tabelaPronta = null; throw e; });
  }
  return tabelaPronta;
}

// Nunca derruba quem chamou: aprender e' so um complemento.
export async function aprenderCategoriaML(titulo: string, marca: string | null | undefined, condicao: 'usado' | 'novo', categoriaId: string) {
  try {
    const tipo = tipoDaPeca(titulo, marca);
    const folha = await folhaMLPorId(categoriaId);
    if (!tipo || !folha || categoriaGenerica(folha.nome)) return false;
    await garantirTabela();
    await prisma.$executeRawUnsafe(
      `INSERT INTO "MlCategoriaAprendida" ("tipo","condicao","categoriaId","atualizadoEm") VALUES ($1,$2,$3,now())
       ON CONFLICT ("tipo","condicao") DO UPDATE SET "categoriaId"=EXCLUDED."categoriaId","atualizadoEm"=now()`,
      tipo, condicao, folha.id,
    );
    return true;
  } catch (e: any) {
    console.warn('[ml-categoria] nao foi possivel aprender:', e?.message || e);
    return false;
  }
}

export async function categoriaAprendidaML(titulo: string, marca: string | null | undefined, condicao: 'usado' | 'novo') {
  try {
    const tipo = tipoDaPeca(titulo, marca);
    if (!tipo) return null;
    await garantirTabela();
    const rows = await prisma.$queryRawUnsafe<Array<{ categoriaId: string }>>(
      `SELECT "categoriaId" FROM "MlCategoriaAprendida" WHERE "tipo" = $1 AND "condicao" = $2`, tipo, condicao,
    );
    return rows[0] ? await folhaMLPorId(rows[0].categoriaId) : null;
  } catch (e: any) {
    console.warn('[ml-categoria] nao foi possivel ler a categoria aprendida:', e?.message || e);
    return null;
  }
}
