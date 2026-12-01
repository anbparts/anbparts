// Devolucao PARCIAL de pedido: o pedido continua no Bling com o item, entao fica registrado aqui qual unidade ja foi devolvida.
// A importacao de vendas e a separacao descontam essas unidades para nao venderem o item de novo (nem outra variacao do mesmo SKU).
// Tabela criada sob demanda (sem migration): "PedidoItemDevolvido".
import { prisma } from './prisma';

let tabelaPronta: Promise<void> | null = null;
export function garantirTabelaItemDevolvido(): Promise<void> {
  if (!tabelaPronta) {
    tabelaPronta = (async () => {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "PedidoItemDevolvido" (
        "id" SERIAL PRIMARY KEY, "pecaId" INTEGER NOT NULL, "idPeca" TEXT NOT NULL,
        "pedidoId" TEXT, "pedidoNum" TEXT, "nfDevolucao" TEXT, "criadoEm" TIMESTAMP NOT NULL DEFAULT now())`);
    })().catch((e) => { tabelaPronta = null; throw e; });
  }
  return tabelaPronta;
}

// db = prisma ou o "tx" de uma transacao (chamar garantirTabelaItemDevolvido antes de abrir a transacao)
export async function registrarItemDevolvido(db: any, peca: { id: number; idPeca: string; blingPedidoId?: string | null; blingPedidoNum?: string | null }, nfDevolucao: string | null) {
  await db.$executeRawUnsafe(
    `INSERT INTO "PedidoItemDevolvido" ("pecaId","idPeca","pedidoId","pedidoNum","nfDevolucao") VALUES ($1::int,$2,$3,$4,$5)`,
    peca.id, peca.idPeca, peca.blingPedidoId ? String(peca.blingPedidoId) : null, peca.blingPedidoNum ? String(peca.blingPedidoNum) : null, nfDevolucao,
  );
}

export type ItemDevolvido = { id: number; idPeca: string; pedidoId: string | null; pedidoNum: string | null };

// Devolve um "consumidor": cada unidade devolvida e descontada de uma unica linha do pedido.
export async function carregarItensDevolvidos() {
  await garantirTabelaItemDevolvido();
  const rows = await prisma.$queryRawUnsafe<ItemDevolvido[]>(`SELECT "id","idPeca","pedidoId","pedidoNum" FROM "PedidoItemDevolvido" ORDER BY "id"`);
  const usados = new Set<number>();
  return function consumir(pedidoId: number | string, pedidoNum: string | number, mesmoSku: (idPeca: string) => boolean, maximo: number): number {
    let n = 0;
    for (const r of rows) {
      if (n >= maximo) break;
      if (usados.has(r.id)) continue;
      const mesmoPedido = r.pedidoId ? String(r.pedidoId) === String(pedidoId) : String(r.pedidoNum || '') === String(pedidoNum);
      if (!mesmoPedido || !mesmoSku(r.idPeca)) continue;
      usados.add(r.id);
      n += 1;
    }
    return n;
  };
}
