import { calcularDre, lancamentosDre } from '../lib/dre';
import { calcularFluxoCaixa, lancamentosFluxo } from '../lib/fluxo-caixa';
import { garantirTabelaRevisao } from '../lib/pecas-revisao';
import { GRUPOS_DESPESA, atualizarCategoriaDespesa, contarDespesasPorCategoria, criarCategoriaDespesa, listarCategoriasDespesa } from '../lib/despesa-categorias';
import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { getConfiguracaoGeral, saveConfiguracaoGeral } from '../lib/configuracoes-gerais';
import { sendDespesasDoDiaEmailIfNeeded } from '../lib/despesas-alert';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { spDayStart } from '../lib/timezone';
import { compressPdfDataUrl, expandPdfDataUrl } from '../lib/pdf-compression';
import { compressDataUrlImage } from '../lib/image';

export const financeiroRouter = Router();

const DEFAULT_FRETE_PADRAO = 29.9;
const DEFAULT_TAXA_PADRAO_PCT = 17;
const FINANCEIRO_TIMEZONE = 'America/Sao_Paulo';
const DESPESAS_SCHEDULER_INTERVAL_MS = 60 * 1000;
const INVESTIMENTO_TIPOS = ['Moto', 'Insumos', 'Infra-Estrutura', 'Obra', 'Operacional'] as const;
const DESPESA_STATUS = ['pendente', 'pago'] as const;
const DESPESA_RECORRENCIA = ['nenhuma', 'semanal', 'mensal', 'trimestral'] as const;
const PREJUIZO_MOTIVOS = new Set([
  'Extravio no Envio',
  'Defeito',
  'SKU Cancelado',
  'Peça Restrita - Sem Revenda',
  'Extravio no Estoque',
]);

const despesasSchedulerState = {
  started: false,
  running: false,
};

const prejuizoUpdateSchema = z.object({
  data: z.string().min(1),
  motivo: z.string().min(1),
  valor: z.number().min(0),
  frete: z.number().min(0),
  observacao: z.string().optional().nullable(),
});

const investimentoSchema = z.object({
  data: z.string().min(1),
  socio: z.string().min(1),
  tipo: z.enum(INVESTIMENTO_TIPOS),
  moto: z.string().trim().optional().nullable(),
  valor: z.number().min(0),
});

const investimentoReplicarDespesaSchema = z.object({
  data: z.string().min(1),
  detalhes: z.string().trim().min(1),
  categoria: z.string().trim().min(1),
  valor: z.number().min(0),
  observacao: z.string().optional().nullable(),
});

const investimentoCreateSchema = investimentoSchema.extend({
  replicarDespesa: investimentoReplicarDespesaSchema.optional().nullable(),
});

const attachmentSchema = z.object({
  name: z.string().trim().min(1),
  dataUrl: z.string().trim().min(1),
});

const despesaBaseSchema = z.object({
  data: z.string().min(1),
  detalhes: z.string().trim().min(1),
  categoria: z.string().trim().min(1).default('Outros'),
  valor: z.number().min(0),
  recorrenciaTipo: z.enum(DESPESA_RECORRENCIA).default('nenhuma'),
  recorrenciaAte: z.string().optional().nullable(),
  chavePix: z.string().optional().nullable(),
  codigoBarras: z.string().optional().nullable(),
  observacao: z.string().optional().nullable(),
  anexo: attachmentSchema.optional().nullable(),
  statusPagamento: z.enum(DESPESA_STATUS).default('pendente'),
  dataPagamento: z.string().optional().nullable(),
});

const despesaCreateSchema = despesaBaseSchema;
const despesaUpdateSchema = despesaBaseSchema.partial();

const despesaStatusSchema = z.object({
  statusPagamento: z.enum(DESPESA_STATUS),
  dataPagamento: z.string().optional().nullable(),
  comprovante: attachmentSchema.optional().nullable(),
});

const despesaBulkDeleteSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1),
});

function toNumber(value: any) {
  return Number(value) || 0;
}

function normalizeText(value: any) {
  const text = String(value ?? '').trim();
  return text || null;
}

function normalizeInvestimentoTipo(value: any) {
  const raw = String(value || '').trim();
  if (!raw) return 'Operacional';

  const lower = raw.toLowerCase();
  const match = INVESTIMENTO_TIPOS.find((item) => item.toLowerCase() === lower);
  if (match) return match;

  if (/^\d+$/.test(raw) || /^id\s*\d+$/i.test(raw) || /^#\d+$/i.test(raw)) return 'Moto';

  return 'Operacional';
}

function normalizeAttachment(value: any) {
  if (!value || typeof value !== 'object') return null;
  const name = String(value.name || '').trim();
  const dataUrl = String(value.dataUrl || '').trim();
  if (!name || !dataUrl.startsWith('data:')) return null;
  return { name, dataUrl };
}

function parseDateOnlyInput(value: any) {
  const text = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return new Date(text);
  return spDayStart(text);
}

function addDaysUtc(date: Date, days: number) {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function addMonthsUtcPreservingDay(date: Date, months: number) {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const targetMonthIndex = month + months;
  const targetYear = year + Math.floor(targetMonthIndex / 12);
  const normalizedTargetMonth = ((targetMonthIndex % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, normalizedTargetMonth + 1, 0)).getUTCDate();
  return new Date(Date.UTC(targetYear, normalizedTargetMonth, Math.min(day, lastDay), 0, 0, 0, 0));
}

function buildDespesaRecorrenteDatas(
  startDate: Date,
  recorrenciaTipo: 'semanal' | 'mensal' | 'trimestral' | null,
  recorrenciaAte: Date | null,
) {
  const datas = [new Date(startDate)];
  if (!recorrenciaTipo || !recorrenciaAte || recorrenciaAte.getTime() <= startDate.getTime()) {
    return datas;
  }

  let cursor = new Date(startDate);
  while (true) {
    cursor = recorrenciaTipo === 'semanal'
      ? addDaysUtc(cursor, 7)
      : recorrenciaTipo === 'trimestral'
        ? addMonthsUtcPreservingDay(cursor, 3)
        : addMonthsUtcPreservingDay(cursor, 1);

    if (cursor.getTime() > recorrenciaAte.getTime()) break;
    datas.push(new Date(cursor));
  }

  return datas;
}

function mapAttachmentFields(prefix: 'anexo' | 'comprovante', attachment: ReturnType<typeof normalizeAttachment>) {
  return {
    [`${prefix}Nome`]: attachment?.name || null,
    [`${prefix}Arquivo`]: attachment?.dataUrl || null,
  };
}

// Comprime um anexo de despesa antes de salvar:
//  - Imagem  -> reduz pra pequena (igual foto capa, ~150 KB) via jimp.
//  - PDF     -> zip Brotli lossless (x-pdf-br).
//  - Outros  -> passam intactos.
async function compressAttachment(att: ReturnType<typeof normalizeAttachment>) {
  if (!att) return att;
  let dataUrl = att.dataUrl;
  if (/^data:image\//i.test(dataUrl)) {
    try {
      const result = await compressDataUrlImage(dataUrl, 'o anexo da despesa');
      dataUrl = result.dataUrl;
    } catch { /* formato nao suportado: mantem o original */ }
  } else {
    dataUrl = await compressPdfDataUrl(dataUrl);
  }
  return { name: att.name, dataUrl };
}

// ── Conversao do PASSADO das despesas (roda 1x por processo, nao a cada list) ──
let despesasPassadoConvertido = false;
// Acima deste tamanho (chars do dataUrl ~= base64), a imagem antiga e recomprimida pra ~foto capa.
const DESPESA_IMG_RECOMPRESS_THRESHOLD = 280_000;

// Converte UM campo de uma despesa: PDF cru -> x-pdf-br; imagem grande -> ~150KB. Best-effort.
async function converterCampoDespesa(id: number, coluna: 'anexoArquivo' | 'comprovanteArquivo', prefixo: string | null, tamanho: number) {
  try {
    if (!prefixo) return;
    const isPdfCru = /^data:application\/pdf;base64/.test(prefixo);
    const isImagemGrande = /^data:image\//i.test(prefixo) && tamanho > DESPESA_IMG_RECOMPRESS_THRESHOLD;
    if (!isPdfCru && !isImagemGrande) return;

    const rows = coluna === 'anexoArquivo'
      ? await prisma.$queryRaw<{ arquivo: string }[]>`SELECT "anexoArquivo" AS arquivo FROM "Despesa" WHERE id = ${id}`
      : await prisma.$queryRaw<{ arquivo: string }[]>`SELECT "comprovanteArquivo" AS arquivo FROM "Despesa" WHERE id = ${id}`;
    const atual = rows[0]?.arquivo;
    if (!atual) return;

    const novo = await compressAttachment({ name: '', dataUrl: atual });
    if (novo && novo.dataUrl !== atual) {
      if (coluna === 'anexoArquivo') {
        await prisma.$executeRaw`UPDATE "Despesa" SET "anexoArquivo" = ${novo.dataUrl} WHERE id = ${id}`;
      } else {
        await prisma.$executeRaw`UPDATE "Despesa" SET "comprovanteArquivo" = ${novo.dataUrl} WHERE id = ${id}`;
      }
    }
  } catch { /* ignora erro individual */ }
}

// Varre TODAS as despesas com anexo/comprovante (sem filtro) e converte os que faltam. Best-effort.
async function compressDespesasAntigasEmBackground() {
  try {
    const rows = await prisma.$queryRaw<{ id: number; anexopref: string | null; anexolen: number | null; comppref: string | null; complen: number | null }[]>`
      SELECT id,
        left("anexoArquivo", 26)       AS anexopref, length("anexoArquivo")       AS anexolen,
        left("comprovanteArquivo", 26) AS comppref,  length("comprovanteArquivo") AS complen
      FROM "Despesa"
      WHERE "anexoArquivo" IS NOT NULL OR "comprovanteArquivo" IS NOT NULL
    `;
    for (const row of rows) {
      await converterCampoDespesa(row.id, 'anexoArquivo', row.anexopref, Number(row.anexolen || 0));
      await converterCampoDespesa(row.id, 'comprovanteArquivo', row.comppref, Number(row.complen || 0));
    }
  } catch { /* nao quebra o request */ }
}

function roundMoney(value: number) {
  return Math.round(value * 100) / 100;
}

function buildSkuMotoMap(prefixos: any): Record<number, string> {
  const grouped: Record<number, string[]> = {};
  const rows = Array.isArray(prefixos) ? prefixos : [];

  for (const item of rows) {
    const motoId = Number(item?.motoId);
    const prefixo = String(item?.prefixo || '').trim().toUpperCase();
    if (!motoId || !prefixo) continue;
    if (!grouped[motoId]) grouped[motoId] = [];
    if (!grouped[motoId].includes(prefixo)) grouped[motoId].push(prefixo);
  }

  return Object.fromEntries(
    Object.entries(grouped).map(([motoId, skus]) => [Number(motoId), skus.join(' / ')]),
  );
}

function getTimezoneDateParts(date = new Date(), timeZone = FINANCEIRO_TIMEZONE) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const find = (type: string) => parts.find((item) => item.type === type)?.value || '';
  const year = find('year');
  const month = find('month');
  const day = find('day');
  const hour = find('hour');
  const minute = find('minute');

  return {
    dateKey: `${year}-${month}-${day}`,
    timeKey: `${hour}:${minute}`,
    runKey: `${year}-${month}-${day} ${hour}:${minute}`,
  };
}

function currentDateKey(timeZone = FINANCEIRO_TIMEZONE) {
  return getTimezoneDateParts(new Date(), timeZone).dateKey;
}

function toStoredDateKey(date: Date | string | null | undefined) {
  if (!date) return '';
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return '';
  return parsed.toISOString().split('T')[0];
}

function extractYear(date: Date | string | null | undefined) {
  const key = toStoredDateKey(date);
  if (!key) return null;
  return Number(key.slice(0, 4));
}

function extractMonth(date: Date | string | null | undefined) {
  const key = toStoredDateKey(date);
  if (!key) return null;
  return Number(key.slice(5, 7));
}

function matchesYearMonth(date: Date | string | null | undefined, year?: number | null, month?: number | null) {
  const valueYear = extractYear(date);
  const valueMonth = extractMonth(date);
  if (!valueYear || !valueMonth) return false;
  if (year && valueYear !== year) return false;
  if (month && valueMonth !== month) return false;
  return true;
}

function isScheduledMinute(currentTime: string, scheduledTime: string) {
  return currentTime === scheduledTime;
}

function isPastOrToday(date: Date, timeZone = FINANCEIRO_TIMEZONE) {
  return toStoredDateKey(date) <= currentDateKey(timeZone);
}

function msUntilNextMinuteTick() {
  const now = new Date();
  return ((60 - now.getSeconds()) * 1000) - now.getMilliseconds() + 250;
}

function mapDespesaRow(row: any) {
  return {
    ...row,
    valor: toNumber(row.valor),
  };
}

async function tickDespesasEmailScheduler() {
  if (despesasSchedulerState.running) return;

  const config = await getConfiguracaoGeral();
  if (!config.despesasEmailAtivo) return;

  const now = getTimezoneDateParts(new Date(), FINANCEIRO_TIMEZONE);
  if (!isScheduledMinute(now.timeKey, config.despesasEmailHorario)) return;
  const executionKey = `${now.dateKey} ${config.despesasEmailHorario}`;
  if (String(config.despesasEmailUltimaExecucaoChave || '') === executionKey) return;

  despesasSchedulerState.running = true;
  try {
    const result = await sendDespesasDoDiaEmailIfNeeded(now.dateKey, FINANCEIRO_TIMEZONE);

    if (result?.sent) {
      console.log(`[despesas-email] enviado com sucesso (${result.total || 0} despesa(s)) em ${executionKey}`);
      await saveConfiguracaoGeral({
        despesasEmailUltimaExecucaoChave: executionKey,
        despesasEmailUltimaExecucaoEm: new Date(),
      });
      return;
    }

    if (result?.reason === 'sem_despesas_do_dia') {
      console.log(`[despesas-email] sem despesas do dia em ${executionKey}`);
      await saveConfiguracaoGeral({
        despesasEmailUltimaExecucaoChave: executionKey,
        despesasEmailUltimaExecucaoEm: new Date(),
      });
      return;
    }

    if (result?.reason === 'configuracao_incompleta') {
      console.log('[despesas-email] configuracao incompleta; rotina nao executada');
      return;
    }

    console.log('[despesas-email] rotina concluida sem envio', result);
  } finally {
    despesasSchedulerState.running = false;
  }
}

export function startFinanceiroSchedulers() {
  if (despesasSchedulerState.started) return;
  despesasSchedulerState.started = true;

  const runTick = () => {
    tickDespesasEmailScheduler().catch((error) => {
      console.error('Falha na rotina automatica de despesas:', error);
      despesasSchedulerState.running = false;
    });
  };

  setTimeout(runTick, msUntilNextMinuteTick());
  setInterval(runTick, DESPESAS_SCHEDULER_INTERVAL_MS);
}

// DESPESAS
financeiroRouter.get('/despesas', async (_req, res, next) => {
  try {
    // Lista NAO traz o base64 dos anexos (anexoArquivo/comprovanteArquivo) — so metadados.
    // Os arquivos sao baixados sob demanda em /despesas/:id/anexo e /despesas/:id/comprovante.
    const rows = await prisma.despesa.findMany({
      orderBy: [{ data: 'desc' }, { id: 'desc' }],
      select: {
        id: true, data: true, detalhes: true, categoria: true, valor: true,
        importOrigem: true, importChave: true, importArquivo: true,
        recorrenciaSerieId: true, recorrenciaTipo: true, recorrenciaFim: true, recorrenciaGerada: true,
        statusPagamento: true, dataPagamento: true, chavePix: true, codigoBarras: true, observacao: true,
        anexoNome: true, comprovanteNome: true, createdAt: true,
        // anexoArquivo e comprovanteArquivo (base64) ficam de fora — baixados sob demanda.
      },
    });

    // Converte o passado UMA vez por processo (PDFs -> zip, imagens grandes -> foto capa). Nao bloqueia a resposta.
    if (!despesasPassadoConvertido) {
      despesasPassadoConvertido = true;
      void compressDespesasAntigasEmBackground();
    }

    res.json(rows.map(mapDespesaRow));
  } catch (e) {
    next(e);
  }
});

// GET /financeiro/despesas/:id/anexo — baixa o anexo (PDF) sob demanda
financeiroRouter.get('/despesas/:id/anexo', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const row = await prisma.despesa.findUnique({
      where: { id },
      select: { anexoNome: true, anexoArquivo: true },
    });
    if (!row || !row.anexoArquivo) return res.status(404).json({ error: 'Anexo nao encontrado' });
    res.json({ nome: row.anexoNome, dataUrl: await expandPdfDataUrl(row.anexoArquivo) });
  } catch (e) {
    next(e);
  }
});

// GET /financeiro/despesas/:id/comprovante — baixa o comprovante sob demanda
financeiroRouter.get('/despesas/:id/comprovante', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const row = await prisma.despesa.findUnique({
      where: { id },
      select: { comprovanteNome: true, comprovanteArquivo: true },
    });
    if (!row || !row.comprovanteArquivo) return res.status(404).json({ error: 'Comprovante nao encontrado' });
    res.json({ nome: row.comprovanteNome, dataUrl: await expandPdfDataUrl(row.comprovanteArquivo) });
  } catch (e) {
    next(e);
  }
});

financeiroRouter.post('/despesas', async (req, res, next) => {
  try {
    const payload = despesaCreateSchema.parse(req.body || {});
    const anexo = await compressAttachment(normalizeAttachment(payload.anexo));
    const statusPagamento = payload.statusPagamento || 'pendente';
    const recorrenciaTipo = payload.recorrenciaTipo === 'nenhuma' ? null : payload.recorrenciaTipo;
    const recorrenciaAte = recorrenciaTipo && payload.recorrenciaAte ? parseDateOnlyInput(payload.recorrenciaAte) : null;
    const dataBase = parseDateOnlyInput(payload.data);
    const datasSerie = buildDespesaRecorrenteDatas(dataBase, recorrenciaTipo, recorrenciaAte);
    const recorrenciaSerieId = recorrenciaTipo && datasSerie.length > 1 ? randomUUID() : null;
    const dataPagamento = statusPagamento === 'pago'
      ? (payload.dataPagamento ? parseDateOnlyInput(payload.dataPagamento) : dataBase)
      : null;

    const rows = await prisma.$transaction(
      datasSerie.map((dataOcorrencia, index) => prisma.despesa.create({
        data: {
          data: dataOcorrencia,
          detalhes: payload.detalhes,
          categoria: payload.categoria || 'Outros',
          valor: payload.valor,
          recorrenciaSerieId,
          recorrenciaTipo,
          recorrenciaFim: recorrenciaSerieId ? recorrenciaAte : null,
          recorrenciaGerada: recorrenciaSerieId ? index > 0 : false,
          statusPagamento,
          dataPagamento: statusPagamento === 'pago' ? dataPagamento : null,
          chavePix: normalizeText(payload.chavePix),
          codigoBarras: normalizeText(payload.codigoBarras),
          observacao: normalizeText(payload.observacao),
          ...mapAttachmentFields('anexo', anexo),
        },
      })),
    );

    res.json({
      ok: true,
      totalCriadas: rows.length,
      data: rows.map(mapDespesaRow),
    });
  } catch (e) {
    next(e);
  }
});

financeiroRouter.put('/despesas/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const payload = despesaUpdateSchema.parse(req.body || {});
    const current = await prisma.despesa.findUnique({ where: { id } });
    if (!current) return res.status(404).json({ error: 'Despesa nao encontrada' });

    const anexo = payload.anexo !== undefined ? await compressAttachment(normalizeAttachment(payload.anexo)) : undefined;
    const statusPagamento = payload.statusPagamento ?? current.statusPagamento;
    const dataPagamento = statusPagamento === 'pago'
      ? (
          payload.dataPagamento
            ? parseDateOnlyInput(payload.dataPagamento)
            : current.dataPagamento || parseDateOnlyInput(payload.data || toStoredDateKey(current.data))
        )
      : null;

    const row = await prisma.despesa.update({
      where: { id },
      data: {
        data: payload.data ? parseDateOnlyInput(payload.data) : undefined,
        detalhes: payload.detalhes ?? undefined,
        categoria: payload.categoria ?? undefined,
        valor: payload.valor ?? undefined,
        statusPagamento,
        dataPagamento,
        chavePix: payload.chavePix !== undefined ? normalizeText(payload.chavePix) : undefined,
        codigoBarras: payload.codigoBarras !== undefined ? normalizeText(payload.codigoBarras) : undefined,
        observacao: payload.observacao !== undefined ? normalizeText(payload.observacao) : undefined,
        ...(anexo !== undefined ? mapAttachmentFields('anexo', anexo) : {}),
      },
    });

    res.json(mapDespesaRow(row));
  } catch (e) {
    next(e);
  }
});

financeiroRouter.patch('/despesas/:id/status', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const payload = despesaStatusSchema.parse(req.body || {});
    const current = await prisma.despesa.findUnique({ where: { id } });
    if (!current) return res.status(404).json({ error: 'Despesa nao encontrada' });

    const comprovante = await compressAttachment(normalizeAttachment(payload.comprovante));
    const row = await prisma.despesa.update({
      where: { id },
      data: payload.statusPagamento === 'pago'
        ? {
            statusPagamento: 'pago',
            dataPagamento: payload.dataPagamento ? parseDateOnlyInput(payload.dataPagamento) : parseDateOnlyInput(currentDateKey()),
            ...mapAttachmentFields('comprovante', comprovante),
          }
        : {
            statusPagamento: 'pendente',
            dataPagamento: null,
            comprovanteNome: null,
            comprovanteArquivo: null,
          },
    });

    res.json(mapDespesaRow(row));
  } catch (e) {
    next(e);
  }
});

financeiroRouter.post('/despesas/bulk-delete', async (req, res, next) => {
  try {
    const payload = despesaBulkDeleteSchema.parse(req.body || {});
    const uniqueIds = Array.from(new Set(payload.ids.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)));
    if (!uniqueIds.length) {
      return res.status(400).json({ error: 'Nenhuma despesa valida foi informada para exclusao.' });
    }

    const deleted = await prisma.despesa.deleteMany({
      where: {
        id: { in: uniqueIds },
      },
    });

    res.json({ ok: true, deleted: deleted.count, ids: uniqueIds });
  } catch (e) {
    next(e);
  }
});

// Reclassifica varias despesas de uma vez (usado para corrigir o passado e refletir no DRE). Nao mexe em data/valor,
// entao o cruzamento Investimento x Despesa (match por data+valor) continua valendo.
financeiroRouter.post('/despesas/bulk-categoria', async (req, res, next) => {
  try {
    const ids = Array.from(new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map((id: any) => Number(id)).filter((id: number) => Number.isFinite(id) && id > 0)));
    const categoria = String(req.body?.categoria || '').trim();
    if (!ids.length) return res.status(400).json({ error: 'Nenhuma despesa informada.' });
    if (!categoria) return res.status(400).json({ error: 'Informe a categoria.' });
    const catalogo = await listarCategoriasDespesa();
    const alvo = catalogo.find((c) => c.nome === categoria);
    if (!alvo) return res.status(400).json({ error: 'Categoria nao encontrada no catalogo.' });
    const atualizadas = await prisma.despesa.updateMany({ where: { id: { in: ids as number[] } }, data: { categoria: alvo.nome } });
    res.json({ ok: true, atualizadas: atualizadas.count, categoria: alvo.nome });
  } catch (e) {
    next(e);
  }
});

// Catalogo de categorias (grupo do DRE + fixa/variavel)
financeiroRouter.get('/categorias-despesa', async (_req, res, next) => {
  try {
    const [categorias, contagem] = await Promise.all([listarCategoriasDespesa(), contarDespesasPorCategoria()]);
    res.json({
      ok: true,
      grupos: GRUPOS_DESPESA,
      categorias: categorias.map((c) => ({ ...c, qtdDespesas: contagem[c.nome] || 0 })),
    });
  } catch (e) {
    next(e);
  }
});

financeiroRouter.post('/categorias-despesa', async (req, res, next) => {
  try {
    await criarCategoriaDespesa(req.body?.nome, req.body?.grupo, req.body?.tipo);
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

financeiroRouter.put('/categorias-despesa', async (req, res, next) => {
  try {
    await atualizarCategoriaDespesa(req.body?.nome, { grupo: req.body?.grupo, tipo: req.body?.tipo, ativa: req.body?.ativa });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

financeiroRouter.delete('/despesas/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const scope = String(req.query.scope || 'single').trim().toLowerCase();
    const current = await prisma.despesa.findUnique({ where: { id } });
    if (!current) return res.status(404).json({ error: 'Despesa nao encontrada' });

    if (scope === 'future_series' && current.recorrenciaSerieId) {
      const deleted = await prisma.despesa.deleteMany({
        where: {
          recorrenciaSerieId: current.recorrenciaSerieId,
          data: { gte: current.data },
        },
      });
      return res.json({ ok: true, deleted: deleted.count, scope: 'future_series' });
    }

    await prisma.despesa.delete({ where: { id } });
    res.json({ ok: true, deleted: 1, scope: 'single' });
  } catch (e) {
    next(e);
  }
});

// PREJUIZOS
financeiroRouter.get('/prejuizos', async (_req, res, next) => {
  try {
    const [rows, cfg] = await Promise.all([
      prisma.prejuizo.findMany({
        include: {
          peca: {
            select: {
              id: true,
              idPeca: true,
              motoId: true,
              descricao: true,
              disponivel: true,
              sucata: true,
              moto: { select: { marca: true, modelo: true } },
            } as any,
          },
        },
        orderBy: [{ data: 'desc' }, { id: 'desc' }],
      }),
      prisma.blingConfig.findFirst({ select: { prefixos: true } }),
    ]);

    const skuMotoMap = buildSkuMotoMap(cfg?.prefixos);
    res.json((rows as any[]).map((row) => ({
      ...row,
      sucata: Boolean(row.peca?.sucata),
      sucataVendida: Boolean(row.peca?.sucata && !row.peca?.disponivel),
      valor: toNumber(row.valor),
      frete: toNumber(row.frete),
      total: toNumber(row.valor) + toNumber(row.frete),
      idMoto: row.peca?.motoId || null,
      skuMoto: row.peca?.motoId ? (skuMotoMap[row.peca.motoId] || null) : null,
      idPeca: row.peca?.idPeca || null,
      descricaoPeca: row.peca?.descricao || row.detalhe,
      moto: row.peca?.moto ? `${row.peca.moto.marca} ${row.peca.moto.modelo}` : null,
    })));
  } catch (e) {
    next(e);
  }
});

// Envia pecas em prejuizo para a tela Sucata. O registro de prejuizo CONTINUA (totais e DRE nao mudam) e a peca segue com
// emPrejuizo = true: fica fora do estoque, do Bling e da baixa automatica. Ao ser vendida por um pedido SUCATA vira venda de sucata.
financeiroRouter.post('/prejuizos/enviar-sucata', async (req, res, next) => {
  try {
    const ids: number[] = (Array.isArray(req.body?.ids) ? req.body.ids : []).map((x: any) => Number(x)).filter((x: number) => Number.isInteger(x) && x > 0);
    if (!ids.length) return res.status(400).json({ error: 'Selecione ao menos um prejuizo' });
    const rows = await prisma.prejuizo.findMany({ where: { id: { in: ids } }, select: { pecaId: true } });
    const pecaIds = rows.map((r) => r.pecaId).filter(Boolean) as number[];
    const atualizadas = await (prisma as any).peca.updateMany({
      where: { id: { in: pecaIds }, emPrejuizo: true, sucata: false },
      data: { sucata: true, disponivel: true, dataVenda: null, blingPedidoId: null, blingPedidoNum: null },
    });
    if (!atualizadas.count) return res.status(400).json({ error: 'Nenhuma das pecas selecionadas pode ser enviada para a Sucata' });
    res.json({ ok: true, enviadas: atualizadas.count });
  } catch (e) {
    next(e);
  }
});

financeiroRouter.delete('/prejuizos/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const row = await prisma.prejuizo.findUnique({
      where: { id },
      select: { id: true, pecaId: true },
    });
    if (!row) return res.status(404).json({ error: 'Prejuizo nao encontrado' });

    if (row.pecaId) {
      const p: any = await (prisma as any).peca.findUnique({ where: { id: row.pecaId }, select: { sucata: true, disponivel: true } });
      if (p?.sucata && !p.disponivel) return res.status(400).json({ error: 'Esta peca ja foi vendida como sucata e nao pode ser reativada' });
    }

    // Peca que veio de devolucao (tem registro em "Em Revisao") e sai do prejuizo (ex.: voltou do conserto) NAO volta direto ao estoque:
    // reabre a revisao em Pendencias > Devolucoes, com a etiqueta Detran pendente (a anterior fica baixada/invalida). So volta ao estoque
    // quando a pendencia for concluida (nova etiqueta + NF de entrada) e, ai, segue para Pendencias > Anuncios.
    await garantirTabelaRevisao();
    const veioDeDevolucao = !!row.pecaId && (await prisma.$queryRawUnsafe<any[]>(`SELECT 1 FROM "PecaEmRevisao" WHERE "pecaId" = $1`, row.pecaId)).length > 0;

    await prisma.$transaction(async (tx) => {
      await tx.prejuizo.delete({ where: { id } });
      if (row.pecaId) {
        const [peca, cfg] = await Promise.all([
          tx.peca.findUnique({
            where: { id: row.pecaId },
            select: { id: true, precoML: true, detranEtiqueta: true },
          }),
          tx.blingConfig.findFirst({
            select: { fretePadrao: true, taxaPadraoPct: true },
          }),
        ]);

        const precoML = toNumber(peca?.precoML);
        const valorFrete = roundMoney(toNumber(cfg?.fretePadrao) || DEFAULT_FRETE_PADRAO);
        const taxaPct = toNumber(cfg?.taxaPadraoPct) || DEFAULT_TAXA_PADRAO_PCT;
        const valorTaxas = roundMoney(precoML * (taxaPct / 100));
        const valorLiq = roundMoney(precoML - valorFrete - valorTaxas);

        if (veioDeDevolucao) {
          await tx.$executeRawUnsafe(
            `UPDATE "PecaEmRevisao" SET "status"='em_revisao', "criadoEm"=now(), "revisadaEm"=NULL, "revisadaPor"=NULL, "observacao"='Saiu do prejuizo (voltou do conserto): informe a nova etiqueta Detran e a NF de entrada.', "blingSaida"=true, "blingSaidaEm"=now(), "blingSaidaErro"=NULL, "anuncioStatus"=NULL, "anuncioEm"=NULL, "anuncioRevisadoEm"=NULL, "anuncioRevisadoPor"=NULL, "anuncioObs"=NULL WHERE "pecaId"=$1`,
            row.pecaId,
          );
        }
        await tx.peca.update({
          where: { id: row.pecaId },
          data: {
            emPrejuizo: false,
            disponivel: !veioDeDevolucao,
            ...({ sucata: false } as any), // reativar desfaz tambem o envio para a Sucata
            ...(veioDeDevolucao && peca?.detranEtiqueta ? { detranEtiqueta: null, detranStatus: null, detranBaixada: false, detranBaixadaAt: null, etiquetaPendente: true } : {}),
            dataVenda: null,
            blingPedidoId: null,
            blingPedidoNum: null,
            valorFrete,
            valorTaxas,
            valorLiq,
          },
        });
      }
    });

    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

financeiroRouter.patch('/prejuizos/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const payload = prejuizoUpdateSchema.parse(req.body || {});
    const motivo = String(payload.motivo || '').trim();
    if (!PREJUIZO_MOTIVOS.has(motivo)) {
      return res.status(400).json({ error: 'Motivo do prejuizo invalido' });
    }

    const row = await prisma.prejuizo.findUnique({
      where: { id },
      select: { id: true, pecaId: true },
    });
    if (!row) return res.status(404).json({ error: 'Prejuizo nao encontrado' });

    const updated = await prisma.$transaction(async (tx) => {
      const prejuizo = await tx.prejuizo.update({
        where: { id },
        data: {
          data: new Date(payload.data),
          motivo,
          valor: payload.valor,
          frete: payload.frete,
          observacao: payload.observacao ? String(payload.observacao).trim() : null,
        },
      });

      // Peca ja vendida como sucata: ajusta so o prejuizo, sem sobrescrever os valores da venda.
      const peca: any = row.pecaId
        ? await (tx as any).peca.findUnique({ where: { id: row.pecaId }, select: { valorTaxas: true, sucata: true, disponivel: true } })
        : null;
      if (row.pecaId && !(peca?.sucata && !peca?.disponivel)) {
        const valorTaxas = toNumber(peca?.valorTaxas);
        await tx.peca.update({
          where: { id: row.pecaId },
          data: {
            precoML: payload.valor,
            valorFrete: payload.frete,
            valorLiq: roundMoney(payload.valor - payload.frete - valorTaxas),
          },
        });
      }

      return prejuizo;
    });

    res.json({ ...updated, valor: toNumber(updated.valor), frete: toNumber(updated.frete) });
  } catch (e) {
    next(e);
  }
});

// INVESTIMENTOS
financeiroRouter.get('/investimentos', async (_req, res, next) => {
  try {
    const rows = await prisma.investimento.findMany({ orderBy: [{ data: 'desc' }, { id: 'desc' }] });
    res.json(rows.map((row) => ({ ...row, tipo: normalizeInvestimentoTipo(row.tipo), valor: toNumber(row.valor) })));
  } catch (e) {
    next(e);
  }
});

financeiroRouter.post('/investimentos', async (req, res, next) => {
  try {
    const parsed = investimentoCreateSchema.parse({
      ...req.body,
      tipo: normalizeInvestimentoTipo(req.body?.tipo),
    });

    const dataInvestimento = parseDateOnlyInput(parsed.data);
    const despesaReplicada = parsed.replicarDespesa
      ? {
          data: parseDateOnlyInput(parsed.replicarDespesa.data),
          detalhes: parsed.replicarDespesa.detalhes,
          categoria: parsed.replicarDespesa.categoria || 'Outros',
          valor: parsed.replicarDespesa.valor,
          observacao: normalizeText(parsed.replicarDespesa.observacao),
        }
      : null;

    const result = await prisma.$transaction(async (tx) => {
      const investimento = await tx.investimento.create({
        data: {
          data: dataInvestimento,
          socio: parsed.socio,
          tipo: parsed.tipo,
          moto: normalizeText(parsed.moto),
          valor: parsed.valor,
        },
      });

      const despesa = despesaReplicada
        ? await tx.despesa.create({
            data: {
              data: despesaReplicada.data,
              detalhes: despesaReplicada.detalhes,
              categoria: despesaReplicada.categoria,
              valor: despesaReplicada.valor,
              statusPagamento: 'pago',
              dataPagamento: despesaReplicada.data,
              observacao: despesaReplicada.observacao,
            },
          })
        : null;

      return { investimento, despesa };
    });

    res.json({
      ...result.investimento,
      valor: toNumber(result.investimento.valor),
      despesaReplicada: result.despesa ? mapDespesaRow(result.despesa) : null,
    });
  } catch (e) {
    next(e);
  }
});

financeiroRouter.put('/investimentos/:id', async (req, res, next) => {
  try {
    const parsed = investimentoCreateSchema.parse({
      ...req.body,
      tipo: normalizeInvestimentoTipo(req.body?.tipo),
    });

    const despesaReplicada = parsed.replicarDespesa
      ? {
          data: parseDateOnlyInput(parsed.replicarDespesa.data),
          detalhes: parsed.replicarDespesa.detalhes,
          categoria: parsed.replicarDespesa.categoria || 'Outros',
          valor: parsed.replicarDespesa.valor,
          observacao: normalizeText(parsed.replicarDespesa.observacao),
        }
      : null;

    const result = await prisma.$transaction(async (tx) => {
      const investimento = await tx.investimento.update({
        where: { id: Number(req.params.id) },
        data: {
          data: new Date(parsed.data),
          socio: parsed.socio,
          tipo: parsed.tipo,
          moto: normalizeText(parsed.moto),
          valor: parsed.valor,
        },
      });

      const despesa = despesaReplicada
        ? await tx.despesa.create({
            data: {
              data: despesaReplicada.data,
              detalhes: despesaReplicada.detalhes,
              categoria: despesaReplicada.categoria,
              valor: despesaReplicada.valor,
              statusPagamento: 'pago',
              dataPagamento: despesaReplicada.data,
              observacao: despesaReplicada.observacao,
            },
          })
        : null;

      return { investimento, despesa };
    });

    res.json({
      ...result.investimento,
      tipo: normalizeInvestimentoTipo(result.investimento.tipo),
      valor: toNumber(result.investimento.valor),
      despesaReplicada: result.despesa ? mapDespesaRow(result.despesa) : null,
    });
  } catch (e) {
    next(e);
  }
});

financeiroRouter.delete('/investimentos', async (_req, res, next) => {
  try {
    const deleted = await prisma.investimento.deleteMany({});
    res.json({ ok: true, deleted: deleted.count });
  } catch (e) {
    next(e);
  }
});

financeiroRouter.delete('/investimentos/:id', async (req, res, next) => {
  try {
    await prisma.investimento.delete({ where: { id: Number(req.params.id) } });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

financeiroRouter.get('/despesas-receita', async (req, res, next) => {
  try {
    const ano = Number(req.query.ano) || new Date().getFullYear();
    const mes = Number(req.query.mes) || 0;

    const [pecasVendidas, despesas, investimentos] = await Promise.all([
      prisma.peca.findMany({
        where: { disponivel: false, emPrejuizo: false, dataVenda: { not: null } },
        select: { precoML: true, valorTaxas: true, valorFrete: true, dataVenda: true },
      }),
      prisma.despesa.findMany({
        select: { data: true, detalhes: true, categoria: true, valor: true, statusPagamento: true },
      }),
      prisma.investimento.findMany({
        select: { id: true, data: true, socio: true, tipo: true, moto: true, valor: true },
        orderBy: [{ data: 'desc' }, { id: 'desc' }],
      }),
    ]);

    const monthIndexes = mes ? [mes] : Array.from({ length: 12 }, (_, index) => index + 1);

    // Coleta somente despesas operacionais: "Moto" é investimento e não entra nesta tela.
    const imobilizadas = (await listarCategoriasDespesa()).filter((c) => c.grupo === 'imobilizado').map((c) => c.nome.toLowerCase());
    const CATEGORIAS_EXCLUIDAS = ['contador', 'moto', ...imobilizadas];
    const isDespesaOperacional = (despesa: { categoria?: string | null }) => {
      const categoria = String(despesa.categoria || 'Outros').trim().toLowerCase();
      return !CATEGORIAS_EXCLUIDAS.includes(categoria);
    };
    const despesasOperacionais = despesas.filter(isDespesaOperacional);
    const todasCategorias: string[] = Array.from(new Set<string>(despesasOperacionais.map((d) => String(d.categoria || 'Outros').trim())))
      .filter((cat) => !CATEGORIAS_EXCLUIDAS.includes(cat.toLowerCase()))
      .sort();

    // Cruzamento Investimento x Despesa: um investimento "replicado" pelo botao Replicar Despesa
    // vira uma despesa paga com a MESMA data e o MESMO valor — nao ha vinculo direto no banco
    // entre as duas tabelas, entao o match e por data+valor, um-pra-um (cada despesa so "cobre"
    // 1 investimento, pra nao contar a mesma despesa cobrindo varios investimentos iguais).
    // Feito com TODOS os investimentos/despesas (nao so o periodo filtrado) pra dar pra montar
    // o breakdown mes a mes do painel personalizado.
    const despesasDisponiveis = new Map<string, number>();
    for (const d of despesas) {
      if (d.statusPagamento !== 'pago') continue;
      const chave = `${toStoredDateKey(d.data)}::${toNumber(d.valor).toFixed(2)}`;
      despesasDisponiveis.set(chave, (despesasDisponiveis.get(chave) || 0) + 1);
    }
    const investimentosComStatusTodos = investimentos.map((inv) => {
      const chave = `${toStoredDateKey(inv.data)}::${toNumber(inv.valor).toFixed(2)}`;
      const disponiveis = despesasDisponiveis.get(chave) || 0;
      const replicado = disponiveis > 0;
      if (replicado) despesasDisponiveis.set(chave, disponiveis - 1);
      return {
        id: inv.id,
        data: inv.data,
        socio: inv.socio,
        tipo: normalizeInvestimentoTipo(inv.tipo),
        moto: inv.moto,
        valor: toNumber(inv.valor),
        replicado,
      };
    });

    const months = monthIndexes.map((monthIndex) => {
      const receitaBruta = pecasVendidas
        .filter((item) => matchesYearMonth(item.dataVenda, ano, monthIndex))
        .reduce((sum, item) => sum + toNumber(item.precoML), 0);

      const taxasMl = pecasVendidas
        .filter((item) => matchesYearMonth(item.dataVenda, ano, monthIndex))
        .reduce((sum, item) => sum + toNumber(item.valorTaxas), 0);

      const fretePago = pecasVendidas
        .filter((item) => matchesYearMonth(item.dataVenda, ano, monthIndex))
        .reduce((sum, item) => sum + toNumber(item.valorFrete), 0);

      const despesasMes = despesasOperacionais
        .filter((item) => matchesYearMonth(item.data, ano, monthIndex))
        .reduce((sum, item) => sum + toNumber(item.valor), 0);

      const despesasPendentes = despesasOperacionais
        .filter((item) => item.statusPagamento === 'pendente' && matchesYearMonth(item.data, ano, monthIndex))
        .reduce((sum, item) => sum + toNumber(item.valor), 0);

      // Breakdown por categoria
      const despesasPorCategoria: Record<string, number> = {};
      todasCategorias.forEach((cat) => {
        despesasPorCategoria[cat] = despesasOperacionais
          .filter((item) => matchesYearMonth(item.data, ano, monthIndex) && String(item.categoria || 'Outros').trim() === cat)
          .reduce((sum, item) => sum + toNumber(item.valor), 0);
      });

      const totalSaidas = taxasMl + fretePago + despesasMes;
      const resultadoBruto = receitaBruta - totalSaidas;

      const investimentosMes = investimentosComStatusTodos.filter((item) => matchesYearMonth(item.data, ano, monthIndex));
      const investimentoTotal = investimentosMes.reduce((sum, item) => sum + item.valor, 0);
      const investimentoReplicado = investimentosMes.filter((item) => item.replicado).reduce((sum, item) => sum + item.valor, 0);
      const investimentoNaoReplicado = investimentoTotal - investimentoReplicado;

      return {
        ano,
        mes: monthIndex,
        label: `${String(monthIndex).padStart(2, '0')}/${ano}`,
        receitaBruta,
        taxasMl,
        fretePago,
        despesasGerais: despesasMes,
        despesasPendentes,
        despesasPorCategoria,
        totalSaidas,
        resultadoBruto,
        investimentoTotal,
        investimentoReplicado,
        investimentoNaoReplicado,
      };
    });

    const totalReceitaBruta = months.reduce((sum, item) => sum + item.receitaBruta, 0);
    const totalTaxasMl = months.reduce((sum, item) => sum + item.taxasMl, 0);
    const totalFretePago = months.reduce((sum, item) => sum + item.fretePago, 0);
    const totalDespesasGerais = months.reduce((sum, item) => sum + item.despesasGerais, 0);
    const totalSaidas = months.reduce((sum, item) => sum + item.totalSaidas, 0);
    const totalResultadoBruto = months.reduce((sum, item) => sum + item.resultadoBruto, 0);

    // Totais por categoria — só retorna categorias com valor > 0 no período
    const totalPorCategoria: Record<string, number> = {};
    todasCategorias.forEach((cat) => {
      totalPorCategoria[cat] = months.reduce((sum, item) => sum + (item.despesasPorCategoria[cat] || 0), 0);
    });

    const categoriasComValor = todasCategorias.filter((cat) => (totalPorCategoria[cat] || 0) > 0);

    // Agregados de investimento pro periodo filtrado — somados a partir do breakdown mensal
    // (ja cruzado com despesas acima) pra ficar consistente com o resto dos totais desta rota.
    const totalInvestido = months.reduce((sum, item) => sum + item.investimentoTotal, 0);
    const totalInvestidoReplicado = months.reduce((sum, item) => sum + item.investimentoReplicado, 0);
    const investimentosDoPeriodo = investimentosComStatusTodos.filter((item) => matchesYearMonth(item.data, ano, mes || null));
    const itensNaoReplicados = investimentosDoPeriodo
      .filter((item) => !item.replicado)
      .sort((a, b) => new Date(b.data).getTime() - new Date(a.data).getTime());

    res.json({
      ano,
      mes: mes || null,
      categorias: categoriasComValor,
      months,
      totals: {
        receitaBruta: totalReceitaBruta,
        taxasMl: totalTaxasMl,
        fretePago: totalFretePago,
        despesasGerais: totalDespesasGerais,
        totalSaidas,
        resultadoBruto: totalResultadoBruto,
        porCategoria: totalPorCategoria,
      },
      investimentos: {
        total: totalInvestido,
        totalReplicado: totalInvestidoReplicado,
        totalNaoReplicado: totalInvestido - totalInvestidoReplicado,
        qtdTotal: investimentosDoPeriodo.length,
        qtdNaoReplicados: itensNaoReplicados.length,
        itensNaoReplicados,
      },
    });
  } catch (e) {
    next(e);
  }
});

// Painel personalizado da tela Despesas x Receita: guarda so a lista de chaves das linhas que o
// usuario escolheu (a "variante"). Uma unica variante global, sempre sobrescrita ao salvar de novo.
financeiroRouter.get('/despesas-receita/painel-config', async (_req, res, next) => {
  try {
    const rows = await prisma.$queryRaw<{ painelDespesasReceitaLinhas: any }[]>`
      SELECT "painelDespesasReceitaLinhas" FROM "ConfiguracaoGeral" LIMIT 1
    `;
    const linhas = Array.isArray(rows?.[0]?.painelDespesasReceitaLinhas) ? rows[0].painelDespesasReceitaLinhas : [];
    res.json({ ok: true, linhas });
  } catch (e) {
    next(e);
  }
});

financeiroRouter.post('/despesas-receita/painel-config', async (req, res, next) => {
  try {
    const linhas = Array.isArray(req.body?.linhas)
      ? req.body.linhas.filter((v: any) => typeof v === 'string').map((v: string) => v.trim()).filter(Boolean)
      : [];

    const existe = await prisma.configuracaoGeral.findFirst({ select: { id: true } });
    if (!existe) return res.status(400).json({ error: 'Configuracao geral nao encontrada' });

    await prisma.$executeRaw`
      UPDATE "ConfiguracaoGeral" SET "painelDespesasReceitaLinhas" = ${JSON.stringify(linhas)}::jsonb WHERE "id" = ${existe.id}
    `;
    res.json({ ok: true, linhas });
  } catch (e) {
    next(e);
  }
});

// Despesas x Receita em fluxo de caixa (calculo em lib/fluxo-caixa.ts); a rota antiga /despesas-receita segue disponivel (tela _old)
financeiroRouter.get('/fluxo-caixa', async (req, res, next) => {
  try {
    res.json(await calcularFluxoCaixa(Number(req.query.ano) || null));
  } catch (e) {
    next(e);
  }
});

// Registros que compoem um mes do fluxo de caixa (clique no mes). mes=0 -> ano inteiro.
financeiroRouter.get('/fluxo-caixa/lancamentos', async (req, res, next) => {
  try {
    res.json(await lancamentosFluxo(Number(req.query.ano) || null, Number(req.query.mes) || 0));
  } catch (e) {
    next(e);
  }
});

// DRE (estrutura detalhada, mes a mes; calculo em lib/dre.ts)
financeiroRouter.get('/dre', async (req, res, next) => {
  try {
    res.json(await calcularDre(Number(req.query.ano) || null));
  } catch (e) {
    next(e);
  }
});

// Lancamentos que compoem uma linha do DRE (pop-up ao clicar no valor). mes=0 -> ano inteiro.
financeiroRouter.get('/dre/lancamentos', async (req, res, next) => {
  try {
    const linha = String(req.query.linha || '').trim();
    if (!linha) return res.status(400).json({ error: 'Informe a linha do DRE' });
    const resultado = await lancamentosDre(Number(req.query.ano) || null, Number(req.query.mes) || 0, linha);
    if (!resultado) return res.status(400).json({ error: 'Esta linha nao possui lancamentos detalhados' });
    res.json(resultado);
  } catch (e) {
    next(e);
  }
});
