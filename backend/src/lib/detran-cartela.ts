import { prisma } from './prisma';

// Etiqueta DETRAN de cartela: termina em 001..034 (posicao). So a posicao nao basta: uma etiqueta AVULSA pode
// coincidir nos 3 ultimos digitos. Quando a moto tem cartela cadastrada, a base da etiqueta (tudo antes dos 3 ultimos
// digitos) precisa ser uma das cartelas da moto (a atual ou as antigas/inativas).
// Moto SEM cartela cadastrada: mantem a regra antiga (so a posicao).

export async function carregarBasesCartelaPorMoto(motoIds: number[]): Promise<Map<number, Set<string>>> {
  const mapa = new Map<number, Set<string>>();
  const ids = Array.from(new Set((motoIds || []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)));
  if (!ids.length) return mapa;
  const add = (motoId: number, base: unknown) => {
    const b = String(base || '').trim().toUpperCase();
    if (!b) return;
    if (!mapa.has(motoId)) mapa.set(motoId, new Set());
    mapa.get(motoId)!.add(b);
  };
  try {
    const motos = await (prisma as any).moto.findMany({ where: { id: { in: ids } }, select: { id: true, detranCartelaId: true } });
    for (const m of motos as any[]) add(Number(m.id), m.detranCartelaId);
  } catch { /* sem a cartela atual: segue com o que tiver */ }
  try {
    const rows = await prisma.$queryRawUnsafe<{ motoId: number; cartelaId: string }[]>(
      `SELECT "motoId", "cartelaId" FROM "Cartela" WHERE "motoId" IN (${ids.join(',')})`,
    );
    for (const r of rows) add(Number(r.motoId), r.cartelaId);
  } catch { /* tabela Cartela ainda nao migrada */ }
  return mapa;
}

// cartelaTipo: tipo registrado nas posicoes da moto (MotoDetranPosicao) — se existir, e cartela de qualquer forma.
export function etiquetaEhCartela(etq: unknown, cartelaTipo?: string | null, bases?: Set<string> | null): boolean {
  if (cartelaTipo) return true;
  const m = String(etq || '').trim().toUpperCase().match(/^(.*?)(\d{3})$/);
  if (!m) return false;
  const pos = Number(m[2]);
  if (pos < 1 || pos > 34) return false;
  if (!bases || bases.size === 0) return true;
  return bases.has(m[1]);
}
