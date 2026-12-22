import { prisma } from './prisma';

// Datas de cada etapa das fotos de um SKU, para o Relatorio Operacional:
//  liberadaEm   = entrou no alerta de fotos pendentes de tratamento (WhatsApp)
//  tratadaEm    = entrou no e-mail de fotos prontas para processar (zip + fotos)
//  processadaEm = o sistema processou a pasta (Cadastro > Fotos Drive)
// "aguardando..." reflete a ultima varredura de cada rotina (a fila de hoje).

export const skuFoto = (v: any) => String(v || '').replace(/-\d+$/, '').toUpperCase().trim();

let pronta: Promise<any> | null = null;
export function garantirTabelaFotoEtapa() {
  if (!pronta) {
    pronta = (async () => {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "FotoEtapa" (
        "sku" TEXT PRIMARY KEY, "liberadaEm" TIMESTAMPTZ, "tratadaEm" TIMESTAMPTZ, "processadaEm" TIMESTAMPTZ,
        "aguardandoTratamento" BOOLEAN NOT NULL DEFAULT false, "aguardandoProcessar" BOOLEAN NOT NULL DEFAULT false)`);
      // historico que os avisos ja guardavam (nao falha se a tabela do aviso nao existir)
      await prisma.$executeRawUnsafe(`INSERT INTO "FotoEtapa" ("sku","liberadaEm")
        SELECT upper(trim("sku")), "notificadaEm" FROM "FotoPendenteNotificada" ON CONFLICT ("sku") DO NOTHING`).catch(() => null);
      await prisma.$executeRawUnsafe(`INSERT INTO "FotoEtapa" ("sku","tratadaEm")
        SELECT upper(trim("sku")), "notificadoEm" FROM "FotosDrivePendenteNotificado"
        ON CONFLICT ("sku") DO UPDATE SET "tratadaEm" = COALESCE("FotoEtapa"."tratadaEm", EXCLUDED."tratadaEm")`).catch(() => null);
    })().catch((e) => { pronta = null; throw e; });
  }
  return pronta;
}

async function registrarFila(skusInput: string[], data: 'liberadaEm' | 'tratadaEm', flag: 'aguardandoTratamento' | 'aguardandoProcessar') {
  try {
    await garantirTabelaFotoEtapa();
    const skus = Array.from(new Set(skusInput.map(skuFoto).filter(Boolean)));
    await prisma.$executeRawUnsafe(`UPDATE "FotoEtapa" SET "${flag}" = false WHERE "${flag}" AND NOT ("sku" = ANY($1::text[]))`, skus);
    for (const sku of skus) {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "FotoEtapa" ("sku","${data}","${flag}") VALUES ($1, now(), true)
         ON CONFLICT ("sku") DO UPDATE SET "${data}" = COALESCE("FotoEtapa"."${data}", now()), "${flag}" = true`, sku);
    }
    // quem ja esta pronto para processar saiu da fila de tratamento
    if (flag === 'aguardandoProcessar') {
      await prisma.$executeRawUnsafe(`UPDATE "FotoEtapa" SET "aguardandoTratamento" = false WHERE "sku" = ANY($1::text[])`, skus);
    }
  } catch (e) { console.error('[foto-etapas]', e); }
}

export const registrarFotosLiberadas = (skus: string[]) => registrarFila(skus, 'liberadaEm', 'aguardandoTratamento');
export const registrarFotosTratadas = (skus: string[]) => registrarFila(skus, 'tratadaEm', 'aguardandoProcessar');

export async function registrarFotosProcessadas(skuInput: string) {
  const sku = skuFoto(skuInput);
  if (!sku) return;
  try {
    await garantirTabelaFotoEtapa();
    await prisma.$executeRawUnsafe(
      `INSERT INTO "FotoEtapa" ("sku","processadaEm") VALUES ($1, now())
       ON CONFLICT ("sku") DO UPDATE SET "processadaEm" = now(), "aguardandoTratamento" = false, "aguardandoProcessar" = false`, sku);
  } catch (e) { console.error('[foto-etapas]', e); }
}
