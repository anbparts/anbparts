// E-mail de ativacao de etiqueta avulsa AGRUPADO: em vez de um e-mail por finalizacao, as etiquetas entram numa fila e saem
// todas juntas quando a mais antiga completa o "Tempo de processamento (min)" da configuracao DETRAN (mesmo tempo da baixa).
// Tabela criada sob demanda (sem migration): "DetranAtivacaoEmailFila".
import { prisma } from './prisma';
import { sendDetranAtivacaoEmailIfNeeded, DetranAtivacaoEmailItem } from './detran-alert';
import { getDetranBaixaConfig } from './detran-baixa-digest';

const TICK_MS = 60 * 1000;

export type ItemFilaAtivacao = DetranAtivacaoEmailItem & { pecaId: number };

let tabelaPronta: Promise<void> | null = null;
function garantirTabelaFila(): Promise<void> {
  if (!tabelaPronta) {
    tabelaPronta = (async () => {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "DetranAtivacaoEmailFila" (
        "chave" TEXT PRIMARY KEY,
        "pecaId" INTEGER NOT NULL,
        "etiqueta" TEXT NOT NULL,
        "dados" TEXT NOT NULL,
        "criadoEm" TIMESTAMPTZ NOT NULL DEFAULT now())`);
    })().catch((e) => { tabelaPronta = null; throw e; });
  }
  return tabelaPronta;
}

export async function enfileirarEmailAtivacao(items: ItemFilaAtivacao[]) {
  const validos = items.filter((i) => i.pecaId && String(i.etiqueta || '').trim());
  if (!validos.length) return;
  await garantirTabelaFila();
  for (const item of validos) {
    const etiqueta = String(item.etiqueta).trim();
    await prisma.$executeRawUnsafe(
      `INSERT INTO "DetranAtivacaoEmailFila" ("chave","pecaId","etiqueta","dados") VALUES ($1,$2::int,$3,$4)
       ON CONFLICT ("chave") DO UPDATE SET "dados" = EXCLUDED."dados"`,
      `${item.pecaId}|${etiqueta}`, item.pecaId, etiqueta, JSON.stringify(item),
    );
  }
}

let running = false;

async function tick() {
  if (running) return;
  running = true;
  try {
    await garantirTabelaFila();
    const fila = await prisma.$queryRawUnsafe<{ chave: string; pecaId: number; etiqueta: string; dados: string; criadoEm: Date }[]>(
      `SELECT "chave","pecaId","etiqueta","dados","criadoEm" FROM "DetranAtivacaoEmailFila" ORDER BY "criadoEm" ASC, "chave" ASC`,
    );
    if (!fila.length) return;

    const { intervaloMin } = await getDetranBaixaConfig();
    if (Date.now() - new Date(fila[0].criadoEm).getTime() < intervaloMin * 60 * 1000) return;

    // Quem ja foi ativada enquanto esperava na fila nao precisa mais de aviso.
    const ids = Array.from(new Set(fila.map((f) => Number(f.pecaId))));
    const ativadas = new Set<string>();
    try {
      const rows = await prisma.$queryRawUnsafe<{ pecaId: number; etiqueta: string }[]>(
        `SELECT "pecaId","etiqueta" FROM "DetranEtiquetaAtivacao" WHERE "pecaId" IN (${ids.join(',')})`,
      );
      for (const r of rows) ativadas.add(`${Number(r.pecaId)}|${String(r.etiqueta).trim()}`);
    } catch { /* tabela nao migrada: envia tudo */ }

    const pendentes = fila.filter((f) => !ativadas.has(f.chave));
    if (pendentes.length) {
      const itens = pendentes.map((f) => JSON.parse(f.dados) as ItemFilaAtivacao);
      itens.sort((a, b) => String(a.idPeca).localeCompare(String(b.idPeca), 'pt-BR', { numeric: true }));
      const resultado = await sendDetranAtivacaoEmailIfNeeded(itens);
      if (!resultado?.sent) {
        console.log('[detran-ativacao-digest] ha etiquetas na fila mas o e-mail nao esta configurado');
        return;
      }
      console.log(`[detran-ativacao-digest] e-mail enviado com ${itens.length} etiqueta(s)`);
    }

    const chaves = fila.map((f) => f.chave);
    await prisma.$executeRaw`DELETE FROM "DetranAtivacaoEmailFila" WHERE "chave" = ANY(${chaves})`;
  } finally {
    running = false;
  }
}

export function startDetranAtivacaoDigestScheduler() {
  const rodar = () => { void tick().catch((e) => { console.error('[detran-ativacao-digest] falha:', e); }); };
  setTimeout(rodar, 25000);
  setInterval(rodar, TICK_MS);
}
