import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { sendDetranBaixaEmailIfNeeded } from '../lib/detran-alert';
import { compressDataUrlImage, normalizeImageFileName } from '../lib/image';
import { cancelarVendaComDevolucaoEtiqueta } from '../lib/cancelamento-venda';
import { idsEmRevisao } from '../lib/pecas-revisao';
import { z } from 'zod';
import { spDayStart, spDayEnd } from '../lib/timezone';
import { getConfiguracaoGeral, saveConfiguracaoGeral } from '../lib/configuracoes-gerais';
import { blingReq, findBlingProductsByCodes } from './bling';
import { sugerirMagaluCategoriaId, invalidarCacheMagaluCategorias } from '../lib/magaluCategoriaResolver';
import { validarEtiquetasParaSku, etiquetasDoTexto } from '../lib/detranEtiquetasCompradas';

export const pecasRouter = Router();

function getBaseSkuPeca(value: any) {
  return String(value || '').trim().toUpperCase().replace(/-\d+$/, '');
}

async function getPrimeiroDepositoAtivoIdBling() {
  try {
    const dep = await blingReq('/depositos?pagina=1&limite=1&situacoes[]=1') as any;
    return Number(dep?.data?.[0]?.id || 0) || null;
  } catch {
    return null;
  }
}

// Baixa 1 unidade do estoque do produto no Bling (best-effort — nao bloqueia o fluxo local se
// o produto nao existir la ou a chamada falhar). Usado quando uma peca vai pra Prejuizo/Restrita,
// pra o anuncio parar de vender uma peca que nao esta mais disponivel.
async function darBaixaEstoqueBling(idPeca: string, observacoes: string) {
  try {
    const baseSku = getBaseSkuPeca(idPeca);
    if (!baseSku) return;
    const produtosByCode = await findBlingProductsByCodes([baseSku]);
    const produto = produtosByCode.get(baseSku);
    if (!produto?.id) return;

    const estoquePayload: any = {
      produto: { id: Number(produto.id) },
      operacao: 'S',
      quantidade: 1,
      observacoes,
    };
    const depositoId = await getPrimeiroDepositoAtivoIdBling();
    if (depositoId) estoquePayload.deposito = { id: depositoId };

    await blingReq('/estoques', { method: 'POST', body: JSON.stringify(estoquePayload) });
  } catch (e: any) {
    console.error('[prejuizo] Falha ao dar baixa no estoque do Bling:', e?.message);
  }
}

// ===== Rotina de limpeza automatica das fotos de capa de pecas ja vendidas =====
// Peca e unica: depois de vendida ha mais de X dias, nao sera revendida, entao a foto
// de capa (base64 pesado) pode ser apagada pra liberar espaco no banco. Nao apaga pecas
// em prejuizo (podem precisar da evidencia) nem vendas recentes (janela de retencao).
const LIMPEZA_FOTOS_PECA_TIMEZONE = 'America/Sao_Paulo';
const LIMPEZA_FOTOS_PECA_INTERVAL_MS = 60 * 1000;
const limpezaFotosPecaState = { started: false, running: false };

function getLimpezaTimeParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: LIMPEZA_FOTOS_PECA_TIMEZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, hourCycle: 'h23',
  }).formatToParts(date);
  const find = (type: string) => parts.find((item) => item.type === type)?.value || '';
  return { dateKey: `${find('year')}-${find('month')}-${find('day')}`, timeKey: `${find('hour')}:${find('minute')}` };
}

async function tickLimpezaFotosPeca() {
  if (limpezaFotosPecaState.running) return;
  const config = await getConfiguracaoGeral();
  if (!config.limpezaFotosPecaAtivo) return;
  const now = getLimpezaTimeParts();
  if (now.timeKey !== config.limpezaFotosPecaHorario) return;
  const executionKey = `${now.dateKey} ${config.limpezaFotosPecaHorario}`;
  if (String(config.limpezaFotosPecaUltimaExecucaoChave || '') === executionKey) return;

  limpezaFotosPecaState.running = true;
  try {
    // Marca a execucao ANTES de processar (evita rodar 2x no mesmo minuto se demorar).
    await saveConfiguracaoGeral({
      limpezaFotosPecaUltimaExecucaoChave: executionKey,
      limpezaFotosPecaUltimaExecucaoEm: new Date(),
    });

    const dias = Math.max(1, Number(config.limpezaFotosPecaDias) || 30);
    const cutoff = new Date(Date.now() - dias * 24 * 60 * 60 * 1000);
    const resultado = await prisma.peca.updateMany({
      where: {
        dataVenda: { not: null, lt: cutoff },
        emPrejuizo: false,
        fotoCapaArquivo: { not: null },
      },
      data: { fotoCapaArquivo: null, fotoCapaNome: null },
    });
    console.log(`[limpeza-fotos-peca] ${resultado.count} foto(s) de capa apagada(s) (vendidas ha mais de ${dias} dias).`);
  } catch (e) {
    console.error('[limpeza-fotos-peca] falha ao executar a limpeza:', e);
  } finally {
    limpezaFotosPecaState.running = false;
  }
}

export function startLimpezaFotosPecaScheduler() {
  if (limpezaFotosPecaState.started) return;
  limpezaFotosPecaState.started = true;
  const runTick = () => { void tickLimpezaFotosPeca(); };
  setInterval(runTick, LIMPEZA_FOTOS_PECA_INTERVAL_MS);
}

// ===== Recompressao assistida das fotos de capa antigas (alvo 75 KB) =====
// Roda sob demanda (botao em Conf. Gerais), em blocos, com contadores de progresso.
// Guard por TAMANHO: so processa fotos acima do alvo; ao recomprimir elas caem abaixo
// e nunca sao tocadas de novo (evita degradacao por recompressao repetida). As fotos
// que ja estao pequenas sao puladas. Reusa a MESMA funcao das fotos novas.
const RECOMPRESS_FOTO_THRESHOLD_BYTES = 105 * 1024; // base64 acima disso = imagem > ~78 KB
const RECOMPRESS_FOTO_BLOCO = 25;
const RECOMPRESS_FOTO_PAUSA_MS = 150;

type RecompressFotosState = {
  iniciado: boolean;
  rodando: boolean;
  concluido: boolean;
  total: number;
  processadas: number;
  sucesso: number;
  erros: number;
  blocosFeitos: number;
  blocosTotais: number;
  ultimoErro: string;
  iniciadoEm: string | null;
  finalizadoEm: string | null;
};

const recompressFotosState: RecompressFotosState = {
  iniciado: false, rodando: false, concluido: false,
  total: 0, processadas: 0, sucesso: 0, erros: 0,
  blocosFeitos: 0, blocosTotais: 0, ultimoErro: '',
  iniciadoEm: null, finalizadoEm: null,
};

const recompressSleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function contarFotosAcimaDoAlvo(): Promise<number> {
  const rows = await prisma.$queryRaw<{ total: number }[]>`
    SELECT count(*)::int AS total FROM "Peca"
    WHERE "fotoCapaArquivo" IS NOT NULL
      AND octet_length("fotoCapaArquivo") > ${RECOMPRESS_FOTO_THRESHOLD_BYTES}
  `;
  return rows.length ? Number(rows[0].total) : 0;
}

async function runRecompressaoFotos() {
  try {
    const candidatos = await prisma.$queryRaw<{ id: number }[]>`
      SELECT id FROM "Peca"
      WHERE "fotoCapaArquivo" IS NOT NULL
        AND octet_length("fotoCapaArquivo") > ${RECOMPRESS_FOTO_THRESHOLD_BYTES}
      ORDER BY id
    `;
    recompressFotosState.total = candidatos.length;
    recompressFotosState.blocosTotais = Math.ceil(candidatos.length / RECOMPRESS_FOTO_BLOCO);

    for (let i = 0; i < candidatos.length; i += RECOMPRESS_FOTO_BLOCO) {
      const bloco = candidatos.slice(i, i + RECOMPRESS_FOTO_BLOCO);
      for (const { id } of bloco) {
        try {
          const rows = await prisma.$queryRaw<{ nome: string | null; arquivo: string }[]>`
            SELECT "fotoCapaNome" AS nome, "fotoCapaArquivo" AS arquivo FROM "Peca" WHERE id = ${id}
          `;
          if (rows.length && rows[0].arquivo) {
            const original = rows[0].arquivo;
            const prepared = await compressDataUrlImage(original, 'a foto capa');
            // So regrava se realmente ficou menor (evita inflar / regravar atoa).
            if (prepared.dataUrl.length < original.length) {
              const novoNome = normalizeImageFileName(rows[0].nome, prepared.extension);
              await prisma.$executeRaw`
                UPDATE "Peca" SET "fotoCapaArquivo" = ${prepared.dataUrl}, "fotoCapaNome" = ${novoNome} WHERE id = ${id}
              `;
            }
            recompressFotosState.sucesso++;
          }
        } catch (e: any) {
          recompressFotosState.erros++;
          recompressFotosState.ultimoErro = String(e?.message || e || 'erro desconhecido').slice(0, 200);
        } finally {
          recompressFotosState.processadas++;
        }
      }
      recompressFotosState.blocosFeitos++;
      await recompressSleep(RECOMPRESS_FOTO_PAUSA_MS);
    }
  } catch (e: any) {
    recompressFotosState.ultimoErro = String(e?.message || e || 'erro ao iniciar a recompressao').slice(0, 200);
  } finally {
    recompressFotosState.rodando = false;
    recompressFotosState.concluido = true;
    recompressFotosState.finalizadoEm = new Date().toISOString();
  }
}

pecasRouter.post('/recompressao-fotos/iniciar', async (_req, res, next) => {
  try {
    if (recompressFotosState.rodando) {
      return res.json({ ok: true, jaRodando: true, ...recompressFotosState });
    }
    recompressFotosState.iniciado = true;
    recompressFotosState.rodando = true;
    recompressFotosState.concluido = false;
    recompressFotosState.total = 0;
    recompressFotosState.processadas = 0;
    recompressFotosState.sucesso = 0;
    recompressFotosState.erros = 0;
    recompressFotosState.blocosFeitos = 0;
    recompressFotosState.blocosTotais = 0;
    recompressFotosState.ultimoErro = '';
    recompressFotosState.iniciadoEm = new Date().toISOString();
    recompressFotosState.finalizadoEm = null;
    void runRecompressaoFotos();
    res.json({ ok: true, jaRodando: false, ...recompressFotosState });
  } catch (e) {
    next(e);
  }
});

pecasRouter.get('/recompressao-fotos/status', async (_req, res, next) => {
  try {
    const payload: Record<string, any> = { ...recompressFotosState };
    if (!recompressFotosState.rodando) {
      payload.pendentes = await contarFotosAcimaDoAlvo();
    }
    res.json(payload);
  } catch (e) {
    next(e);
  }
});

const DEFAULT_SELL_FRETE = 29.9;
const DEFAULT_TAXA_PCT = 17;
const CAIXA_SEM_LOCALIZACAO = 'Sem Localizacao';
const PREJUIZO_MOTIVOS = new Set([
  'Extravio no Envio',
  'Defeito',
  'SKU Cancelado',
  'Peça Restrita - Sem Revenda',
  'Extravio no Estoque',
]);

const pecaBaseSchema = z.object({
  motoId:        z.number().int(),
  descricao:     z.string().min(1),
  localizacao:   z.string().optional().nullable(),
  detranEtiqueta: z.string().optional().nullable(),
  numeroPeca:    z.string().optional().nullable(),
  numeroMotor:   z.string().optional().nullable(),
  pesoLiquido:   z.number().optional().nullable(),
  pesoBruto:     z.number().optional().nullable(),
  largura:       z.number().optional().nullable(),
  altura:        z.number().optional().nullable(),
  profundidade:  z.number().optional().nullable(),
  precoML:       z.number().default(0),
  valorLiq:      z.number().default(0),
  valorFrete:    z.number().default(0),
  valorTaxas:    z.number().default(0),
  disponivel:    z.boolean().default(true),
  blingPedidoNum: z.string().optional().nullable(),
  dataVenda:     z.string().optional().nullable(),
  cadastro:      z.string().optional().nullable(),
});

const createPecaSchema = pecaBaseSchema.extend({
  idPeca: z.string().trim().min(1).optional().nullable(),
});

const updatePecaSchema = pecaBaseSchema.partial();

const prejuizoPayloadSchema = z.object({
  motivo: z.string().min(1),
  motoId: z.number().int().optional(),
  descricao: z.string().min(1).optional(),
  cadastro: z.string().optional().nullable(),
  precoML: z.number().optional(),
  valorFrete: z.number().optional(),
  valorTaxas: z.number().optional(),
  observacao: z.string().optional().nullable(),
});

const bulkDeletePecasSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1),
});

const fotoCapaPayloadSchema = z.object({
  fotoCapaNome: z.string().trim().min(1).nullable().optional(),
  fotoCapaArquivo: z.string().trim().min(1).nullable().optional(),
}).superRefine((value, ctx) => {
  const hasNome = Boolean(value.fotoCapaNome);
  const hasArquivo = Boolean(value.fotoCapaArquivo);

  if (hasNome !== hasArquivo) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Informe nome e arquivo da foto capa juntos.',
    });
  }

  if (hasArquivo && !String(value.fotoCapaArquivo).startsWith('data:image/')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Arquivo da foto capa invalido.',
    });
  }
});

function isBrunoAuthUser(req: any) {
  return String(req?.authUser?.username || '').trim().toLowerCase() === 'bruno';
}

function hasEstoqueAction(req: any, action: string) {
  const user = req.authUser || {};
  const username = String(user.username || '').trim().toLowerCase();
  if (username === 'bruno' || user.isAdmin) return true;
  const actions = user.permissions?.estoque;
  return Array.isArray(actions) && actions.includes(action);
}

function requireEstoqueAction(action: string) {
  return (req: any, res: any, next: any) => {
    if (hasEstoqueAction(req, action)) return next();
    return res.status(403).json({ ok: false, error: 'Seu usuario nao tem permissao para executar esta acao.' });
  };
}

async function gerarIdPeca(): Promise<string> {
  const last = await prisma.peca.findFirst({ orderBy: { idPeca: 'desc' } });
  if (!last) return 'PN0001';
  const num = parseInt(last.idPeca.replace('PN', '')) + 1;
  return 'PN' + String(num).padStart(4, '0');
}

function inferDefaultIdFormat(prefixo: string) {
  return prefixo.toUpperCase() === 'PN' ? 'plain' : 'underscore';
}

function normalizeIdPeca(value: string) {
  return String(value || '').trim().toUpperCase();
}

function countDetranEtiquetas(value: unknown) {
  const text = String(value || '').trim();
  if (!text) return 0;

  return text
    .split('/')
    .map((item) => item.trim())
    .filter(Boolean)
    .length;
}

function extractSequenceForPrefix(idPeca: string, prefixo: string) {
  const normalizedId = normalizeIdPeca(idPeca);
  const normalizedPrefix = normalizeIdPeca(prefixo);
  const withoutSuffix = normalizedId.replace(/-\d+$/, '');

  if (withoutSuffix.startsWith(`${normalizedPrefix}_`)) {
    const numericPart = withoutSuffix.slice(normalizedPrefix.length + 1);
    if (/^\d+$/.test(numericPart)) {
      return {
        number: Number(numericPart),
        width: numericPart.length,
        format: 'underscore' as const,
      };
    }
  }

  if (withoutSuffix.startsWith(normalizedPrefix)) {
    const numericPart = withoutSuffix.slice(normalizedPrefix.length);
    if (/^\d+$/.test(numericPart)) {
      return {
        number: Number(numericPart),
        width: numericPart.length,
        format: 'plain' as const,
      };
    }
  }

  return null;
}

function buildSuggestedId(prefixo: string, nextNumber: number, width: number, format: 'plain' | 'underscore') {
  const padded = String(nextNumber).padStart(width, '0');
  return format === 'underscore' ? `${prefixo}_${padded}` : `${prefixo}${padded}`;
}

async function getProdutoConfig() {
  const cfg = await prisma.blingConfig.findFirst();
  const prefixos = cfg && Array.isArray(cfg.prefixos) ? (cfg.prefixos as any[]) : [];

  return {
    prefixos,
    fretePadrao: roundMoney(Math.max(0, Number(cfg?.fretePadrao) || DEFAULT_SELL_FRETE)),
    taxaPadraoPct: roundMoney(Math.max(0, Number(cfg?.taxaPadraoPct) || DEFAULT_TAXA_PCT)),
  };
}

async function suggestIdPecaForMoto(motoId: number) {
  const cfg = await getProdutoConfig();
  const prefixoConfig = cfg.prefixos.find((item) => Number(item?.motoId) === Number(motoId));
  const prefixo = prefixoConfig?.prefixo ? normalizeIdPeca(prefixoConfig.prefixo) : '';

  if (!prefixo) {
    return {
      prefixo: null,
      sugestao: await gerarIdPeca(),
      fretePadrao: cfg.fretePadrao,
      taxaPadraoPct: cfg.taxaPadraoPct,
    };
  }

  const candidates = await prisma.peca.findMany({
    where: {
      OR: [
        { motoId: Number(motoId) },
        { idPeca: { startsWith: prefixo } },
      ],
    },
    select: { idPeca: true, motoId: true },
  });

  const motoMatches = candidates
    .filter((item) => item.motoId === Number(motoId))
    .map((item) => extractSequenceForPrefix(item.idPeca, prefixo))
    .filter(Boolean) as Array<{ number: number; width: number; format: 'plain' | 'underscore' }>;

  const prefixMatches = candidates
    .map((item) => extractSequenceForPrefix(item.idPeca, prefixo))
    .filter(Boolean) as Array<{ number: number; width: number; format: 'plain' | 'underscore' }>;

  const referenceMatches = motoMatches.length ? motoMatches : prefixMatches;
  const highest = [...referenceMatches].sort((a, b) => b.number - a.number)[0];
  const nextNumber = (highest?.number || 0) + 1;
  const width = highest?.width || 4;
  const format = highest?.format || inferDefaultIdFormat(prefixo);

  return {
    prefixo,
    sugestao: buildSuggestedId(prefixo, nextNumber, width, format),
    fretePadrao: cfg.fretePadrao,
    taxaPadraoPct: cfg.taxaPadraoPct,
  };
}

function parseDateStart(date: string) { return spDayStart(date); }
function parseDateEnd(date: string)   { return spDayEnd(date); }

function roundMoney(value: number) {
  return parseFloat(value.toFixed(2));
}

function normalizePecaLocalizacao(value: unknown) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text || null;
}

function normalizeQueryList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => normalizeQueryList(item));
  }

  return String(value ?? '')
    .split(',')
    .map((item) => item.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function normalizeAsciiText(value: unknown) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function calculatePecaFinancialValues(
  current: { precoML: any; valorFrete: any; valorTaxas: any },
  nextPrecoML?: number,
  nextFrete?: number,
  nextTaxaValor?: number,
) {
  const precoML = roundMoney(Math.max(0, nextPrecoML !== undefined ? Number(nextPrecoML) || 0 : Number(current.precoML) || 0));
  const valorFrete = roundMoney(Math.max(0, nextFrete !== undefined ? Number(nextFrete) || 0 : Number(current.valorFrete) || 0));
  const valorTaxas = roundMoney(Math.max(0, nextTaxaValor !== undefined ? Number(nextTaxaValor) || 0 : Number(current.valorTaxas) || 0));
  const valorLiq = roundMoney(precoML - valorFrete - valorTaxas);

  return { precoML, valorFrete, valorTaxas, valorLiq };
}

function calculateManualSaleValues(
  peca: { precoML: any; valorFrete: any; valorTaxas: any },
  nextPrecoML?: number,
  nextFrete?: number,
  nextTaxaValor?: number,
) {
  const precoAtual = Number(peca.precoML) || 0;
  const precoVenda = nextPrecoML !== undefined ? Number(nextPrecoML) || 0 : precoAtual;
  const freteAtual = Number(peca.valorFrete) || 0;
  const taxasAtuais = Number(peca.valorTaxas) || 0;

  const valorFrete = nextFrete !== undefined
    ? roundMoney(Math.max(0, Number(nextFrete) || 0))
    : (freteAtual > 0 ? roundMoney(freteAtual) : DEFAULT_SELL_FRETE);
  const valorTaxas = nextTaxaValor !== undefined
    ? roundMoney(Math.max(0, Number(nextTaxaValor) || 0))
    : roundMoney(precoVenda * (
      precoAtual > 0 && taxasAtuais > 0
        ? (taxasAtuais / precoAtual)
        : (DEFAULT_TAXA_PCT / 100)
    ));
  const valorLiq = roundMoney(precoVenda - valorFrete - valorTaxas);

  return {
    precoML: precoVenda,
    valorFrete,
    valorTaxas,
    valorLiq,
  };
}

// GET /pecas/export-shopee-categorias — 1 linha por SKU BASE (peca disponivel), com os campos
// usados pra decidir a categoria da Shopee. Agrupa SKU/SKU-1/SKU-2/... num so registro, ja que
// todos compartilham a mesma peca/categoria.
pecasRouter.get('/export-shopee-categorias', async (_req, res, next) => {
  try {
    const pecas = await prisma.peca.findMany({
      where: { disponivel: true },
      select: {
        idPeca: true,
        descricao: true,
        tipoPecaAvulsa: true,
        numeroPeca: true,
        shopeeCategoriaId: true,
        moto: { select: { marca: true, modelo: true } },
      },
      orderBy: { idPeca: 'asc' },
    });

    const porSkuBase = new Map<string, any>();
    for (const p of pecas) {
      const base = getBaseSkuPeca(p.idPeca);
      if (!base || porSkuBase.has(base)) continue;
      porSkuBase.set(base, {
        sku: base,
        descricao: p.descricao || '',
        tipoPeca: p.tipoPecaAvulsa || null,
        numeroPeca: p.numeroPeca || null,
        marca: p.moto?.marca || null,
        modelo: p.moto?.modelo || null,
        shopeeCategoriaIdAtual: p.shopeeCategoriaId || null,
      });
    }

    res.json({ ok: true, total: porSkuBase.size, skus: Array.from(porSkuBase.values()) });
  } catch (e) {
    next(e);
  }
});

// POST /pecas/import-shopee-categorias — body: { itens: [{ sku, shopeeCategoriaId }] }. Aplica em
// TODAS as pecas daquele SKU base (SKU, SKU-1, SKU-2...). Valida que o codigo existe em
// ShopeeCategoria antes de gravar.
pecasRouter.post('/import-shopee-categorias', async (req, res, next) => {
  try {
    const itens = Array.isArray(req.body?.itens) ? req.body.itens : [];
    if (!itens.length) return res.status(400).json({ error: 'Nenhum item informado' });

    const codigosValidos = new Set(
      (await prisma.shopeeCategoria.findMany({ select: { id: true } })).map((c) => c.id),
    );

    const resultado: Array<{ sku: string; ok: boolean; pecasAtualizadas?: number; erro?: string }> = [];
    for (const item of itens) {
      const sku = getBaseSkuPeca(item?.sku);
      const categoriaId = Number(item?.shopeeCategoriaId);
      if (!sku || !categoriaId) {
        resultado.push({ sku: String(item?.sku || ''), ok: false, erro: 'sku ou shopeeCategoriaId invalido' });
        continue;
      }
      if (!codigosValidos.has(categoriaId)) {
        resultado.push({ sku, ok: false, erro: `categoria ${categoriaId} nao existe em ShopeeCategoria` });
        continue;
      }

      const r = await prisma.peca.updateMany({
        where: { OR: [{ idPeca: sku }, { idPeca: { startsWith: `${sku}-` } }] },
        data: { shopeeCategoriaId: String(categoriaId) },
      });
      resultado.push({ sku, ok: true, pecasAtualizadas: r.count });
    }

    res.json({
      ok: true,
      total: resultado.length,
      atualizados: resultado.filter((r) => r.ok).length,
      falhas: resultado.filter((r) => !r.ok),
    });
  } catch (e) {
    next(e);
  }
});

// GET /pecas/export-magalu-categorias — mesmo formato do export da Shopee (1 linha por SKU base
// disponivel), com a categoria Magalu atual (UUID + caminho legivel quando existir).
pecasRouter.get('/export-magalu-categorias', async (_req, res, next) => {
  try {
    const pecas = await prisma.peca.findMany({
      where: { disponivel: true },
      select: {
        idPeca: true,
        descricao: true,
        tipoPecaAvulsa: true,
        numeroPeca: true,
        magaluCategoriaId: true,
        moto: { select: { marca: true, modelo: true } },
      },
      orderBy: { idPeca: 'asc' },
    });
    const categorias = await prisma.magaluCategoria.findMany({ select: { id: true, path: true } });
    const caminhoPorId = new Map<string, string>(categorias.map((c: any) => [String(c.id), String(c.path)] as [string, string]));

    const porSkuBase = new Map<string, any>();
    for (const p of pecas) {
      const base = getBaseSkuPeca(p.idPeca);
      if (!base || porSkuBase.has(base)) continue;
      porSkuBase.set(base, {
        sku: base,
        descricao: p.descricao || '',
        tipoPeca: p.tipoPecaAvulsa || null,
        numeroPeca: p.numeroPeca || null,
        marca: p.moto?.marca || null,
        modelo: p.moto?.modelo || null,
        magaluCategoriaIdAtual: p.magaluCategoriaId || null,
        magaluCaminhoAtual: p.magaluCategoriaId ? (caminhoPorId.get(p.magaluCategoriaId) || null) : null,
      });
    }
    res.json({ ok: true, total: porSkuBase.size, skus: Array.from(porSkuBase.values()) });
  } catch (e) {
    next(e);
  }
});

// POST /pecas/import-magalu-categorias — body: { itens: [{ sku, magaluCategoriaId }] }. Aplica em
// TODAS as pecas daquele SKU base. Valida que o UUID existe em MagaluCategoria e e' folha.
pecasRouter.post('/import-magalu-categorias', async (req, res, next) => {
  try {
    const itens = Array.isArray(req.body?.itens) ? req.body.itens : [];
    if (!itens.length) return res.status(400).json({ error: 'Nenhum item informado' });

    const folhas = new Set((await prisma.magaluCategoria.findMany({ where: { folha: true }, select: { id: true } })).map((c) => c.id));

    const resultado: Array<{ sku: string; ok: boolean; pecasAtualizadas?: number; erro?: string }> = [];
    for (const item of itens) {
      const sku = getBaseSkuPeca(item?.sku);
      const categoriaId = String(item?.magaluCategoriaId || '').trim();
      if (!sku || !categoriaId) {
        resultado.push({ sku: String(item?.sku || ''), ok: false, erro: 'sku ou magaluCategoriaId invalido' });
        continue;
      }
      if (!folhas.has(categoriaId)) {
        resultado.push({ sku, ok: false, erro: `categoria ${categoriaId} nao existe (ou nao e folha) em MagaluCategoria` });
        continue;
      }
      const r = await prisma.peca.updateMany({
        where: { OR: [{ idPeca: sku }, { idPeca: { startsWith: `${sku}-` } }] },
        data: { magaluCategoriaId: categoriaId },
      });
      resultado.push({ sku, ok: true, pecasAtualizadas: r.count });
    }

    res.json({
      ok: true,
      total: resultado.length,
      atualizados: resultado.filter((r) => r.ok).length,
      falhas: resultado.filter((r) => !r.ok),
    });
  } catch (e) {
    next(e);
  }
});

// GET /pecas/aplicar-sugestao-magalu?dry=1&sobrescrever=1 — roda o classificador por palavra-chave
// (magaluCategoria.ts) em todos os SKUs base disponiveis. Por padrao so preenche quem ainda nao tem
// categoria Magalu; sobrescrever=1 refaz todos. dry=1 nao grava, so devolve o resumo por categoria.
pecasRouter.get('/aplicar-sugestao-magalu', async (req, res, next) => {
  try {
    const dry = String(req.query.dry || '') === '1';
    const sobrescrever = String(req.query.sobrescrever || '') === '1';

    const categorias = await prisma.magaluCategoria.findMany({ where: { folha: true }, select: { id: true, path: true } });
    if (!categorias.length) return res.status(400).json({ error: 'MagaluCategoria vazia — rode /magalu/categorias/sincronizar antes.' });
    invalidarCacheMagaluCategorias();

    const pecas = await prisma.peca.findMany({
      where: { disponivel: true },
      select: { idPeca: true, descricao: true, tipoPecaAvulsa: true, magaluCategoriaId: true },
      orderBy: { idPeca: 'asc' },
    });

    const porSkuBase = new Map<string, any>();
    for (const p of pecas) {
      const base = getBaseSkuPeca(p.idPeca);
      if (base && !porSkuBase.has(base)) porSkuBase.set(base, p);
    }

    const resumo = new Map<string, number>();
    let aplicados = 0;
    let semCategoria = 0;
    for (const [sku, p] of porSkuBase) {
      if (p.magaluCategoriaId && !sobrescrever) continue;
      const id = await sugerirMagaluCategoriaId(p.descricao, p.tipoPecaAvulsa);
      if (!id) { semCategoria += 1; continue; }
      const caminho = categorias.find((c) => c.id === id)?.path || id;
      resumo.set(caminho, (resumo.get(caminho) || 0) + 1);
      if (!dry) {
        await prisma.peca.updateMany({
          where: { OR: [{ idPeca: sku }, { idPeca: { startsWith: `${sku}-` } }] },
          data: { magaluCategoriaId: id },
        });
      }
      aplicados += 1;
    }

    res.json({
      ok: true,
      dry,
      sobrescrever,
      skusBase: porSkuBase.size,
      aplicados,
      semCategoria,
      porCategoria: Array.from(resumo.entries()).sort((a, b) => b[1] - a[1]).map(([categoria, total]) => ({ categoria, total })),
    });
  } catch (e) {
    next(e);
  }
});

// GET /pecas
pecasRouter.get('/', async (req, res, next) => {
  try {
    const {
      motoId,
      marca,
      disponivel,
      mercadoLivreLink,
      localizacao,
      caixas,
      sku,
      search,
      numeroPeca,
      dataVendaFrom,
      dataVendaTo,
      detranEtiqueta,
      imagem,
      detranEtiquetaTexto,
      dimensoes,
      emRevisao,
      page = '1',
      per = '20',
      orderBy = 'cadastro',
      orderDir = 'desc',
    } = req.query as any;
    const searchText = String(search || '').trim();
    const skuText = normalizeIdPeca(String(sku || ''));
    const detranEtiquetaText = String(detranEtiquetaTexto || '').trim().toUpperCase();
    const where: any = (searchText || skuText) ? {} : { emPrejuizo: false };
    // Peca de sucata fica so na tela Sucata, nunca aparece aqui no Estoque (mesmo buscando por SKU).
    where.sucata = false;
    const andConditions: any[] = [];
    if (motoId) where.motoId = Number(motoId);
    if (marca) {
      andConditions.push({
        moto: {
          is: {
            marca: { contains: String(marca).trim(), mode: 'insensitive' },
          },
        },
      });
    }
    if (disponivel !== undefined) where.disponivel = disponivel === 'true';
    // filtro "Em revisao": so as pecas devolvidas por cancelamento que ainda nao foram liberadas
    if (String(emRevisao || '') === 'true') {
      const ids = Array.from(await idsEmRevisao());
      andConditions.push({ id: { in: ids.length ? ids : [-1] } });
    }
    if (mercadoLivreLink === 'com') {
      andConditions.push({ mercadoLivreLink: { not: null } });
      andConditions.push({ NOT: { mercadoLivreLink: '' } });
    }
    if (mercadoLivreLink === 'sem') {
      andConditions.push({
        OR: [
          { mercadoLivreLink: null },
          { mercadoLivreLink: '' },
        ],
      });
    }
    if (localizacao === 'com') {
      andConditions.push({ localizacao: { not: null } });
      andConditions.push({ NOT: { localizacao: '' } });
    }
    if (localizacao === 'sem') {
      andConditions.push({
        OR: [
          { localizacao: null },
          { localizacao: '' },
        ],
      });
    }
    const caixasSelecionadas = normalizeQueryList(caixas);
    if (caixasSelecionadas.length) {
      const incluiSemLocalizacao = caixasSelecionadas.some((item) => normalizeAsciiText(item) === normalizeAsciiText(CAIXA_SEM_LOCALIZACAO));
      const caixasPreenchidas = caixasSelecionadas
        .map((item) => normalizePecaLocalizacao(item))
        .filter((item): item is string => Boolean(item) && normalizeAsciiText(item) !== normalizeAsciiText(CAIXA_SEM_LOCALIZACAO));

      const caixasConditions: any[] = [];

      if (caixasPreenchidas.length) {
        caixasConditions.push({ localizacao: { in: caixasPreenchidas } });
      }

      if (incluiSemLocalizacao) {
        caixasConditions.push({ localizacao: null });
        caixasConditions.push({ localizacao: '' });
      }

      if (caixasConditions.length) {
        andConditions.push({ OR: caixasConditions });
      }
    }
    // Filtro etiqueta detran
    if (detranEtiqueta === 'com') {
      andConditions.push({ detranEtiqueta: { not: null } });
      andConditions.push({ NOT: { detranEtiqueta: '' } });
      // Mostra também peças em prejuízo que têm etiqueta cadastrada
      delete where.emPrejuizo;
    }
    if (detranEtiqueta === 'sem') {
      andConditions.push({ OR: [{ detranEtiqueta: null }, { detranEtiqueta: '' }] });
    }
    if (detranEtiqueta === 'pendente') {
      andConditions.push({ etiquetaPendente: true });
    }
    if (imagem === 'com') {
      andConditions.push({ fotoCapaArquivo: { not: null } });
      andConditions.push({ NOT: { fotoCapaArquivo: '' } });
    }
    if (imagem === 'sem') {
      andConditions.push({
        OR: [
          { fotoCapaArquivo: null },
          { fotoCapaArquivo: '' },
        ],
      });
    }
    if (detranEtiquetaText) {
      andConditions.push({ detranEtiqueta: { contains: detranEtiquetaText } });
      delete where.emPrejuizo;
    }
    // Filtro dimensoes (largura, altura e profundidade todas preenchidas e > 0)
    if (dimensoes === 'com') {
      andConditions.push({ largura: { not: null, gt: 0 } });
      andConditions.push({ altura: { not: null, gt: 0 } });
      andConditions.push({ profundidade: { not: null, gt: 0 } });
    }
    if (dimensoes === 'sem') {
      andConditions.push({
        OR: [
          { largura: null }, { largura: 0 },
          { altura: null }, { altura: 0 },
          { profundidade: null }, { profundidade: 0 },
        ],
      });
    }
    if (skuText) {
      andConditions.push({ idPeca: { startsWith: skuText } });
    }
    if (searchText) {
      andConditions.push({
        OR: [
          { idPeca: { contains: searchText, mode: 'insensitive' } },
          { descricao: { contains: searchText, mode: 'insensitive' } },
          { blingPedidoNum: { contains: searchText, mode: 'insensitive' } },
        ],
      });
    }
    if (numeroPeca) {
      const numeroPecaText = String(numeroPeca).trim();
      if (numeroPecaText) {
        // Compara ignorando hifen/espaco/pontuacao — "38520MKWD01" acha "38520-MKW-D01".
        const numeroPecaNormalizado = numeroPecaText.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
        if (numeroPecaNormalizado) {
          const numeroPecaIds = await prisma.$queryRaw<{ id: number }[]>`
            SELECT "id" FROM "Peca"
            WHERE "numeroPeca" IS NOT NULL
              AND UPPER(regexp_replace("numeroPeca", '[^a-zA-Z0-9]', '', 'g')) LIKE ${`%${numeroPecaNormalizado}%`}
          `;
          andConditions.push({ id: { in: numeroPecaIds.map((r) => r.id) } });
        } else {
          andConditions.push({ numeroPeca: { contains: numeroPecaText, mode: 'insensitive' } });
        }
      }
    }
    if (andConditions.length) {
      where.AND = andConditions;
    }
    if (dataVendaFrom || dataVendaTo) {
      where.dataVenda = {};
      if (dataVendaFrom) where.dataVenda.gte = parseDateStart(dataVendaFrom);
      if (dataVendaTo) where.dataVenda.lte = parseDateEnd(dataVendaTo);
    }

    const normalizedOrderDir = String(orderDir).toLowerCase() === 'asc' ? 'asc' : 'desc';
    const orderByMap: Record<string, any> = {
      motoId: { motoId: normalizedOrderDir },
      idPeca: { idPeca: normalizedOrderDir },
      descricao: { descricao: normalizedOrderDir },
      localizacao: { localizacao: normalizedOrderDir },
      cadastro: { cadastro: normalizedOrderDir },
      precoML: { precoML: normalizedOrderDir },
      valorLiq: { valorLiq: normalizedOrderDir },
      valorFrete: { valorFrete: normalizedOrderDir },
      valorTaxas: { valorTaxas: normalizedOrderDir },
      dataVenda: { dataVenda: normalizedOrderDir },
      blingPedidoNum: { blingPedidoNum: normalizedOrderDir },
      detranEtiqueta: { detranEtiqueta: normalizedOrderDir },
      disponivel: { disponivel: normalizedOrderDir },
      moto: [
        { moto: { marca: normalizedOrderDir } },
        { moto: { modelo: normalizedOrderDir } },
      ],
    };
    const normalizedOrderBy = String(orderBy || 'cadastro');
    const prismaOrderBy = orderByMap[normalizedOrderBy] || orderByMap.cadastro;

    const etiquetasWhere: any = { ...where };
    delete etiquetasWhere.emPrejuizo;

    const [total, pecas, totalDisp, totalVend, etiquetas] = await Promise.all([
      prisma.peca.count({ where }),
      prisma.peca.findMany({
        where,
        include: { moto: { select: { marca: true, modelo: true, etiquetaSkuLabel: true } } },
        orderBy: prismaOrderBy,
        skip: (Number(page) - 1) * Number(per),
        take: Number(per),
      }),
      prisma.peca.count({ where: { ...where, disponivel: true } }),
      prisma.peca.count({ where: { ...where, disponivel: false, dataVenda: { not: null } } }),
      prisma.peca.findMany({
        where: etiquetasWhere,
        select: {
          detranEtiqueta: true,
        },
      }),
    ]);

    const totalEtiquetas = etiquetas.reduce((sum, item) => sum + countDetranEtiquetas(item.detranEtiqueta), 0);

    const revisao = await idsEmRevisao((pecas as any[]).map((p) => p.id)).catch(() => new Set<number>());

    // Pesquisando (SKU, texto, numero de peca ou etiqueta): aponta tambem o que ainda esta parado no pre-cadastro.
    // Vai separado em `preCadastro` (so na 1a pagina): nao e' estoque, entao nao entra em totais, selecao nem Excel.
    // Filtros que so existem em peca de estoque (venda, anuncio, revisao, foto, dimensoes, status Detran) escondem o pre-cadastro.
    let preCadastro: any[] = [];
    const numeroPecaBusca = String(numeroPeca || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    const pesquisando = Boolean(searchText || skuText || numeroPecaBusca || detranEtiquetaText);
    const filtroSoDeEstoque = disponivel === 'false' || String(emRevisao || '') === 'true' || mercadoLivreLink === 'com'
      || Boolean(dataVendaFrom || dataVendaTo || imagem || dimensoes || detranEtiqueta);
    if (pesquisando && !filtroSoDeEstoque && Number(page) === 1) {
      const condicoes: any[] = [{ status: 'pre_cadastro' }];
      if (motoId) condicoes.push({ motoId: Number(motoId) });
      if (marca) condicoes.push({ moto: { is: { marca: { contains: String(marca).trim(), mode: 'insensitive' } } } });
      if (skuText) condicoes.push({ idPeca: { startsWith: skuText } });
      if (searchText) condicoes.push({ OR: [{ idPeca: { contains: searchText, mode: 'insensitive' } }, { descricao: { contains: searchText, mode: 'insensitive' } }] });
      if (detranEtiquetaText) condicoes.push({ detranEtiqueta: { contains: detranEtiquetaText } });
      if (numeroPecaBusca) condicoes.push({ numeroPeca: { not: null } });
      let linhas: any[] = await (prisma as any).cadastroPeca.findMany({
        where: { AND: condicoes },
        include: { moto: { select: { marca: true, modelo: true } } },
        orderBy: { idPeca: 'asc' },
        take: numeroPecaBusca ? 3000 : 200,
      });
      if (numeroPecaBusca) linhas = linhas.filter((c) => String(c.numeroPeca || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().includes(numeroPecaBusca));
      if (caixasSelecionadas.length) {
        const caixasNorm = new Set(caixasSelecionadas.map((item) => normalizeAsciiText(normalizePecaLocalizacao(item) || item)));
        linhas = linhas.filter((c) => caixasNorm.has(normalizeAsciiText(normalizePecaLocalizacao(c.localizacao) || CAIXA_SEM_LOCALIZACAO)));
      }
      if (localizacao === 'com') linhas = linhas.filter((c) => String(c.localizacao || '').trim());
      if (localizacao === 'sem') linhas = linhas.filter((c) => !String(c.localizacao || '').trim());
      // SKU que ja virou peca de estoque nao e' repetido aqui
      const jaNoEstoque = linhas.length ? await prisma.peca.findMany({ where: { idPeca: { in: linhas.map((c) => c.idPeca) } }, select: { idPeca: true } }) : [];
      const emEstoque = new Set(jaNoEstoque.map((x) => x.idPeca));
      preCadastro = linhas.filter((c) => !emEstoque.has(c.idPeca)).slice(0, 50).map((c) => ({
        id: c.id, idPeca: c.idPeca, motoId: c.motoId, moto: c.moto, descricao: c.descricao, localizacao: c.localizacao,
        cadastro: c.createdAt, precoML: Number(c.precoVenda) || 0, detranEtiqueta: c.detranEtiqueta, numeroPeca: c.numeroPeca,
        estoque: c.estoque, sucata: Boolean(c.sucata), pecaRestrita: Boolean(c.pecaRestrita),
      }));
    }

    res.json({ total, totalDisp, totalVend, totalEtiquetas, page: Number(page), per: Number(per), data: (pecas as any[]).map((p) => ({ ...p, emRevisao: revisao.has(p.id) })), preCadastro });
  } catch (e) { next(e); }
});

pecasRouter.get('/caixas', async (_req, res, next) => {
  try {
    const [pecas, preCadastros] = await Promise.all([
      prisma.peca.findMany({
        where: {
          disponivel: true,
          emPrejuizo: false,
          sucata: false,
        } as any,
        select: {
          idPeca: true,
          localizacao: true,
        },
        orderBy: {
          localizacao: 'asc',
        },
      }),
      prisma.cadastroPeca.findMany({
        where: {
          status: 'pre_cadastro',
          localizacao: { not: null },
        },
        select: {
          idPeca: true,
          localizacao: true,
        },
        orderBy: {
          localizacao: 'asc',
        },
      }),
    ]);

    const counters = new Map<string, { totalPecas: number; totalEstoque: number; totalPreCadastro: number; skus: Set<string> }>();
    let semLocalizacaoCount = 0;
    const semLocalizacaoSkus = new Set<string>();

    for (const peca of pecas) {
      const caixa = normalizePecaLocalizacao(peca.localizacao);
      const skuBase = String(peca.idPeca || '').replace(/-\d+$/, '');
      if (!caixa) {
        semLocalizacaoCount += 1;
        if (skuBase) semLocalizacaoSkus.add(skuBase);
        continue;
      }

      const current = counters.get(caixa) || { totalPecas: 0, totalEstoque: 0, totalPreCadastro: 0, skus: new Set<string>() };
      current.totalPecas += 1;
      current.totalEstoque += 1;
      if (skuBase) current.skus.add(skuBase);
      counters.set(caixa, current);
    }

    for (const cadastro of preCadastros) {
      const caixa = normalizePecaLocalizacao(cadastro.localizacao);
      if (!caixa) continue;

      const skuBase = String(cadastro.idPeca || '').replace(/-\d+$/, '');
      const current = counters.get(caixa) || { totalPecas: 0, totalEstoque: 0, totalPreCadastro: 0, skus: new Set<string>() };
      current.totalPecas += 1;
      current.totalPreCadastro += 1;
      if (skuBase) current.skus.add(skuBase);
      counters.set(caixa, current);
    }

    const data = Array.from(counters.entries())
      .map(([caixa, summary]) => ({
        caixa,
        totalPecas: summary.totalPecas,
        totalEstoque: summary.totalEstoque,
        totalPreCadastro: summary.totalPreCadastro,
        totalSkus: summary.skus.size,
      }))
      .sort((a, b) => a.caixa.localeCompare(b.caixa, 'pt-BR', { numeric: true, sensitivity: 'base' }));

    if (semLocalizacaoCount > 0) {
      data.unshift({
        caixa: CAIXA_SEM_LOCALIZACAO,
        totalPecas: semLocalizacaoCount,
        totalEstoque: semLocalizacaoCount,
        totalPreCadastro: 0,
        totalSkus: semLocalizacaoSkus.size,
      });
    }

    res.json({
      total: data.length,
      data,
    });
  } catch (e) {
    next(e);
  }
});

// GET /pecas/sugestao-id
pecasRouter.get('/sugestao-id', async (req, res, next) => {
  try {
    const motoId = Number(req.query.motoId);
    if (!Number.isInteger(motoId) || motoId <= 0) {
      return res.status(400).json({ error: 'Moto invalida para gerar sugestao' });
    }

    const sugestao = await suggestIdPecaForMoto(motoId);
    res.json(sugestao);
  } catch (e) { next(e); }
});

// POST /pecas
pecasRouter.post('/', requireEstoqueAction('editar'), async (req, res, next) => {
  try {
    const data = createPecaSchema.parse(req.body);
    const suggested = await suggestIdPecaForMoto(Number(data.motoId));
    const idPeca = data.idPeca ? normalizeIdPeca(data.idPeca) : suggested.sugestao;
    const existing = await prisma.peca.findUnique({ where: { idPeca } });
    if (existing) {
      return res.status(400).json({ error: 'ID da peca ja existe no sistema' });
    }

    const financials = calculatePecaFinancialValues(
      data,
      Number(data.precoML),
      Number(data.valorFrete),
      Number(data.valorTaxas),
    );
    const peca = await prisma.peca.create({
      data: {
        motoId: data.motoId,
        descricao: data.descricao,
        precoML: financials.precoML,
        valorLiq: financials.valorLiq,
        valorFrete: financials.valorFrete,
        valorTaxas: financials.valorTaxas,
        disponivel: data.disponivel,
        emPrejuizo: false,
        blingPedidoNum: data.blingPedidoNum ? String(data.blingPedidoNum).trim() : null,
        localizacao: normalizePecaLocalizacao(data.localizacao),
        idPeca,
        cadastro:  data.cadastro  ? new Date(data.cadastro)  : new Date(),
        dataVenda: data.dataVenda ? new Date(data.dataVenda) : null,
      }
    });
    res.status(201).json(peca);
  } catch (e) { next(e); }
});

// PUT /pecas/:id
pecasRouter.put('/:id', requireEstoqueAction('editar'), async (req, res, next) => {
  try {
    const data = updatePecaSchema.parse(req.body);
    const current = await prisma.peca.findUnique({
      where: { id: Number(req.params.id) },
      select: { id: true, idPeca: true, motoId: true, detranEtiqueta: true, precoML: true, valorFrete: true, valorTaxas: true, emPrejuizo: true },
    });
    if (!current) return res.status(404).json({ error: 'Peca nao encontrada' });
    // Etiquetas Detran NOVAS: precisam constar na listagem comprada e nunca podem estar em outro SKU.
    if (data.detranEtiqueta !== undefined) {
      const erroEtiqueta = await validarEtiquetasParaSku({ etiquetas: etiquetasDoTexto(data.detranEtiqueta), skuBase: current.idPeca, motoId: current.motoId, jaTinha: etiquetasDoTexto(current.detranEtiqueta) });
      if (erroEtiqueta) return res.status(400).json({ error: erroEtiqueta });
    }
    if (current.emPrejuizo) {
      return res.status(400).json({ error: 'Peca em prejuizo nao pode ser editada pela tela de estoque' });
    }

    const financials = calculatePecaFinancialValues(
      current,
      data.precoML !== undefined ? Number(data.precoML) : undefined,
      data.valorFrete !== undefined ? Number(data.valorFrete) : undefined,
      data.valorTaxas !== undefined ? Number(data.valorTaxas) : undefined,
    );
    const peca = await prisma.peca.update({
      where: { id: Number(req.params.id) },
      data: {
        ...data,
        precoML: financials.precoML,
        valorFrete: financials.valorFrete,
        valorTaxas: financials.valorTaxas,
        valorLiq: financials.valorLiq,
        blingPedidoNum: data.blingPedidoNum !== undefined
          ? (data.blingPedidoNum ? String(data.blingPedidoNum).trim() : null)
          : undefined,
        localizacao: data.localizacao !== undefined
          ? normalizePecaLocalizacao(data.localizacao)
          : undefined,
        cadastro:  data.cadastro  ? new Date(data.cadastro)  : undefined,
        dataVenda: data.dataVenda !== undefined
          ? (data.dataVenda ? new Date(data.dataVenda) : null)
          : undefined,
      }
    });
    // mantem o pre-cadastro do SKU alinhado com a etiqueta editada aqui
    if (data.detranEtiqueta !== undefined) {
      await (prisma as any).cadastroPeca.updateMany({ where: { idPeca: current.idPeca }, data: { detranEtiqueta: data.detranEtiqueta || null } }).catch(() => null);
    }
    res.json(peca);
  } catch (e) { next(e); }
});

// POST /pecas/historico-preco — registra o log de reajuste manual (tela Estoque).
// Body: { itens: [{ pecaId, sku, descricao, valorAnterior, valorNovo }], motivo, observacao? }
// motivo 'desconto_cliente' agenda reversao automatica em 3 dias (ver reversao-preco-desconto.ts).
const MOTIVOS_HISTORICO_PRECO = new Set(['desconto_cliente', 'reajuste_mercado']);
const DIAS_REVERSAO_DESCONTO_CLIENTE = 3;

pecasRouter.post('/historico-preco', requireEstoqueAction('editar'), async (req, res, next) => {
  try {
    const motivo = String(req.body?.motivo || '').trim();
    if (!MOTIVOS_HISTORICO_PRECO.has(motivo)) {
      return res.status(400).json({ ok: false, error: 'motivo invalido' });
    }
    const itens = Array.isArray(req.body?.itens) ? req.body.itens : [];
    if (!itens.length) return res.status(400).json({ ok: false, error: 'itens obrigatorio' });

    const observacao = String(req.body?.observacao || '').trim() || null;
    const usuario = String((req as any).authUser?.username || '').trim() || null;
    const reverterEm = motivo === 'desconto_cliente'
      ? new Date(Date.now() + DIAS_REVERSAO_DESCONTO_CLIENTE * 24 * 60 * 60 * 1000)
      : null;

    for (const item of itens) {
      const pecaId = Number(item?.pecaId);
      const valorAnterior = Number(item?.valorAnterior);
      const valorNovo = Number(item?.valorNovo);
      if (!Number.isInteger(pecaId) || pecaId <= 0) continue;
      if (!Number.isFinite(valorAnterior) || !Number.isFinite(valorNovo)) continue;

      await prisma.$executeRaw`
        INSERT INTO "HistoricoPrecoPeca"
          ("pecaId", "sku", "descricao", "valorAnterior", "valorNovo", "motivo", "observacao", "usuario", "reverterEm")
        VALUES
          (${pecaId}, ${String(item?.sku || '').trim().toUpperCase()}, ${String(item?.descricao || '').trim()},
           ${valorAnterior}, ${valorNovo}, ${motivo}, ${observacao}, ${usuario}, ${reverterEm})
      `;
    }

    res.json({ ok: true });
  } catch (e) { next(e); }
});

// GET /pecas/historico-preco?sku=&limit= — lista o log de reajustes (tela Historico Preco).
pecasRouter.get('/historico-preco', requireEstoqueAction('editar'), async (req, res, next) => {
  try {
    const skuFiltro = String(req.query?.sku || '').trim().toUpperCase();
    const limit = Math.max(1, Math.min(500, Number(req.query?.limit) || 200));

    // LEFT JOIN com Peca pra saber se a peca ainda esta disponivel, foi vendida ou virou
    // prejuizo — ajuda a conferir se um desconto/reajuste efetivamente resultou em venda.
    const rows = skuFiltro
      ? await prisma.$queryRaw<any[]>`
          SELECT h.*, p."disponivel" AS "pecaDisponivel", p."dataVenda" AS "pecaDataVenda", p."emPrejuizo" AS "pecaEmPrejuizo"
          FROM "HistoricoPrecoPeca" h
          LEFT JOIN "Peca" p ON p."id" = h."pecaId"
          WHERE h."sku" ILIKE ${`%${skuFiltro}%`}
          ORDER BY h."criadoEm" DESC
          LIMIT ${limit}
        `
      : await prisma.$queryRaw<any[]>`
          SELECT h.*, p."disponivel" AS "pecaDisponivel", p."dataVenda" AS "pecaDataVenda", p."emPrejuizo" AS "pecaEmPrejuizo"
          FROM "HistoricoPrecoPeca" h
          LEFT JOIN "Peca" p ON p."id" = h."pecaId"
          ORDER BY h."criadoEm" DESC
          LIMIT ${limit}
        `;

    res.json({ ok: true, itens: rows });
  } catch (e) { next(e); }
});

// PATCH /pecas/:id/foto-capa
pecasRouter.patch('/:id/foto-capa', requireEstoqueAction('trocar_foto'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Peca invalida' });
    }

    const payload = fotoCapaPayloadSchema.parse(req.body || {});
    const pecaAtual = await prisma.peca.findUnique({
      where: { id },
      select: { id: true },
    });

    if (!pecaAtual) {
      return res.status(404).json({ error: 'Peca nao encontrada' });
    }

    let fotoCapaNome = payload.fotoCapaNome || null;
    let fotoCapaArquivo = payload.fotoCapaArquivo || null;

    if (fotoCapaArquivo) {
      const preparedImage = await compressDataUrlImage(fotoCapaArquivo);
      fotoCapaArquivo = preparedImage.dataUrl;
      fotoCapaNome = normalizeImageFileName(fotoCapaNome, preparedImage.extension);
    }

    const peca = await prisma.peca.update({
      where: { id },
      data: {
        fotoCapaNome,
        fotoCapaArquivo,
      },
    });

    res.json({
      id: peca.id,
      fotoCapaNome: peca.fotoCapaNome,
      fotoCapaArquivo: peca.fotoCapaArquivo,
    });
  } catch (e) { next(e); }
});

// PATCH /pecas/:id/cancelar-venda
pecasRouter.patch('/:id/cancelar-venda', requireEstoqueAction('editar'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Peca invalida' });
    }

    const result = await cancelarVendaComDevolucaoEtiqueta([id], {
      observacoes: 'Cancelamento de venda registrado pela tela Estoque.',
      resolveFinancials: (peca) => calculatePecaFinancialValues(peca),
    });
    const peca = result.pecas[0];
    if (!peca) return res.status(404).json({ error: 'Peca nao encontrada' });

    res.json({
      ...peca,
      devolucaoCriada: result.devolucoesCriadas > 0,
      etiquetaPendenteCriada: result.etiquetasPendentes > 0,
    });
  } catch (e) { next(e); }
});

// PATCH /pecas/:id/vender
pecasRouter.patch('/:id/vender', requireEstoqueAction('editar'), async (req, res, next) => {
  try {
    const { dataVenda, pedidoNum, precoML, frete, taxaValor } = req.body;
    if (!pedidoNum || !String(pedidoNum).trim()) {
      return res.status(400).json({ error: 'Numero do pedido e obrigatorio' });
    }
    const current = await prisma.peca.findUnique({
      where: { id: Number(req.params.id) },
      select: {
        id: true,
        idPeca: true,
        descricao: true,
        detranEtiqueta: true,
        motoId: true,
        disponivel: true,
        emPrejuizo: true,
        precoML: true,
        valorFrete: true,
        valorTaxas: true,
        moto: { select: { marca: true, modelo: true, etiquetaSkuLabel: true } },
      }
    });
    if (!current) return res.status(404).json({ error: 'Peça não encontrada' });

    if (current.emPrejuizo) {
      return res.status(400).json({ error: 'Peca em prejuizo nao pode ser vendida pela tela de estoque' });
    }
    if (!current.disponivel) {
      return res.status(400).json({ error: 'Peca nao esta disponivel para venda' });
    }

    const financials = calculateManualSaleValues(
      current,
      precoML !== undefined ? Number(precoML) : undefined,
      frete !== undefined ? Number(frete) : undefined,
      taxaValor !== undefined ? Number(taxaValor) : undefined,
    );
    const peca = await prisma.peca.update({
      where: { id: Number(req.params.id) },
      data: {
        disponivel: false,
        emPrejuizo: false,
        dataVenda: dataVenda ? new Date(dataVenda) : new Date(),
        blingPedidoId: null,
        blingPedidoNum: String(pedidoNum).trim(),
        precoML: financials.precoML,
        valorFrete: financials.valorFrete,
        valorTaxas: financials.valorTaxas,
        valorLiq: financials.valorLiq,
      }
    });
    // Alerta de baixa DETRAN agora é consolidado no digest periódico (Conf. E-mails →
    // Processo: Baixa Etiqueta DETRAN). Não envia mais na venda individual.
    const alertaDetranEmailEnviado = false;
    const alertaDetranEmailErro: string | null = null;

    res.json({ ...peca, alertaDetranEmailEnviado, alertaDetranEmailErro });
  } catch (e) { next(e); }
});

// PATCH /pecas/:id/prejuizo
pecasRouter.patch('/:id/prejuizo', requireEstoqueAction('editar'), async (req, res, next) => {
  try {
    const payload = prejuizoPayloadSchema.parse(req.body || {});
    const motivo = String(payload.motivo || '').trim();
    if (!motivo) return res.status(400).json({ error: 'Motivo do prejuizo e obrigatorio' });
    if (!PREJUIZO_MOTIVOS.has(motivo)) {
      return res.status(400).json({ error: 'Motivo do prejuizo invalido' });
    }

    const peca = await prisma.peca.findUnique({
      where: { id: Number(req.params.id) },
      select: {
        id: true,
        idPeca: true,
        motoId: true,
        descricao: true,
        precoML: true,
        valorFrete: true,
        valorTaxas: true,
        disponivel: true,
        emPrejuizo: true,
      },
    });
    if (!peca) return res.status(404).json({ error: 'Peca nao encontrada' });
    if (peca.emPrejuizo) return res.status(400).json({ error: 'Peca ja esta em prejuizo' });
    if (!peca.disponivel) return res.status(400).json({ error: 'So e possivel marcar prejuizo para pecas em estoque' });

    const descricao = payload.descricao ? String(payload.descricao).trim() : peca.descricao;
    const financials = calculatePecaFinancialValues(
      peca,
      payload.precoML !== undefined ? Number(payload.precoML) : undefined,
      payload.valorFrete !== undefined ? Number(payload.valorFrete) : undefined,
      payload.valorTaxas !== undefined ? Number(payload.valorTaxas) : undefined,
    );

    const detalhe = `${peca.idPeca} - ${descricao}`;
    const result = await prisma.$transaction(async (tx) => {
      await tx.peca.update({
        where: { id: peca.id },
        data: {
          motoId: payload.motoId !== undefined ? Number(payload.motoId) : undefined,
          descricao,
          cadastro: payload.cadastro ? new Date(payload.cadastro) : undefined,
          precoML: financials.precoML,
          valorFrete: financials.valorFrete,
          valorTaxas: financials.valorTaxas,
          valorLiq: financials.valorLiq,
          disponivel: false,
          emPrejuizo: true,
          dataVenda: null,
          blingPedidoId: null,
          blingPedidoNum: null,
        },
      });

      const prejuizo = await tx.prejuizo.create({
        data: {
          data: new Date(),
          detalhe,
          motivo,
          observacao: payload.observacao ? String(payload.observacao).trim() : null,
          pecaId: peca.id,
          valor: financials.precoML,
          frete: financials.valorFrete,
        },
      });

      return prejuizo;
    });

    void darBaixaEstoqueBling(peca.idPeca, `Baixa por prejuizo - ${detalhe}`);

    res.json(result);
  } catch (e) { next(e); }
});

// GET /pecas/:id
pecasRouter.get('/:id', async (req, res, next) => {
  try {
    const peca = await prisma.peca.findUnique({
      where: { id: Number(req.params.id) },
      include: { moto: true, prejuizo: true },
    });
    if (!peca) return res.status(404).json({ error: 'Peca nao encontrada' });
    res.json(peca);
  } catch (e) { next(e); }
});

// POST /pecas/migrar-caixa — move todas as peças de uma caixa origem para destino (novo nome ou caixa existente)
pecasRouter.post('/migrar-caixa', requireEstoqueAction('editar'), async (req, res, next) => {
  try {
    const origem  = String(req.body?.origem  || '').trim();
    const destino = String(req.body?.destino || '').trim();

    if (!origem)  return res.status(400).json({ ok: false, error: 'Caixa origem obrigatoria' });
    if (!destino) return res.status(400).json({ ok: false, error: 'Caixa destino obrigatoria' });
    if (origem.toLowerCase() === destino.toLowerCase()) {
      return res.status(400).json({ ok: false, error: 'Origem e destino nao podem ser iguais' });
    }

    // Busca pecas afetadas para obter SKU bases (necessario para sync Bling)
    const pecasAfetadas = await prisma.peca.findMany({
      where: { localizacao: { equals: origem, mode: 'insensitive' } },
      select: { idPeca: true },
    });

    if (!pecasAfetadas.length) {
      return res.status(404).json({ ok: false, error: `Nenhuma peca encontrada na caixa "${origem}"` });
    }

    // SKU bases unicos (remove sufixo -N) para retorno ao frontend (sync Bling)
    const skuBases = [...new Set(
      pecasAfetadas.map((p) => p.idPeca.replace(/-\d+$/, '').toUpperCase())
    )];

    // Atualiza todas as pecas em lote
    const result = await prisma.peca.updateMany({
      where: { localizacao: { equals: origem, mode: 'insensitive' } },
      data: { localizacao: destino },
    });

    res.json({ ok: true, total: result.count, skuBases });
  } catch (e) { next(e); }
});

pecasRouter.post('/bulk-delete', requireEstoqueAction('editar'), async (req, res, next) => {
  try {
    if (!isBrunoAuthUser(req)) {
      return res.status(403).json({ error: 'Apenas o usuario Bruno pode deletar pecas em massa.' });
    }

    const parsed = bulkDeletePecasSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Informe ao menos uma peca valida para exclusao em massa.' });
    }

    const result = await prisma.peca.deleteMany({
      where: {
        id: { in: parsed.data.ids },
      },
    });

    res.json({ ok: true, deletedCount: result.count });
  } catch (e) { next(e); }
});

// DELETE /pecas/:id
pecasRouter.delete('/:id', requireEstoqueAction('editar'), async (req, res, next) => {
  try {
    await prisma.peca.delete({ where: { id: Number(req.params.id) } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST /pecas/bulk-detran-cartela
// Atualiza detranEtiqueta + detranStatus de um lote de peças (cartela Detran)
// Body: { itens: [{idPeca, detranEtiqueta, detranStatus}] }
pecasRouter.post('/bulk-detran-cartela', async (req, res, next) => {
  try {
    const { itens } = req.body || {};
    if (!Array.isArray(itens) || !itens.length) {
      return res.status(400).json({ error: 'itens obrigatorio' });
    }

    const resultados: any[] = [];
    for (const item of itens) {
      const { idPeca, detranEtiqueta, detranStatus } = item;
      if (!idPeca) continue;
      try {
        const peca = await prisma.peca.findUnique({ where: { idPeca: String(idPeca).toUpperCase() } });
        if (!peca) { resultados.push({ idPeca, ok: false, error: 'Nao encontrada' }); continue; }
        await prisma.peca.update({
          where: { id: peca.id },
          data: {
            detranEtiqueta:   detranEtiqueta || null,
            detranStatus:     detranStatus   || null,
            etiquetaPendente: detranEtiqueta ? false : peca.etiquetaPendente,
          },
        });
        resultados.push({ idPeca, ok: true });
      } catch (e: any) {
        resultados.push({ idPeca, ok: false, error: e.message });
      }
    }

    res.json({ ok: true, resultados, total: resultados.length, erros: resultados.filter(r => !r.ok).length });
  } catch (e) { next(e); }
});

// POST /pecas/recomprimir-fotos-capa
// Recomprime todas as fotoCapaArquivo existentes no banco com as novas configurações
// Só processa as acima de 150KB (meta atual)
pecasRouter.post('/recomprimir-fotos-capa', requireEstoqueAction('trocar_foto'), async (req, res, next) => {
  try {
    const ALVO_BYTES = 150 * 1024;

    // Busca todas as peças com foto capa
    const pecas = await prisma.peca.findMany({
      where: {
        fotoCapaArquivo: { not: null },
        NOT: { fotoCapaArquivo: '' },
      },
      select: { id: true, fotoCapaNome: true, fotoCapaArquivo: true },
    });

    // Filtra apenas as que estão acima do alvo
    const candidatas = pecas.filter(p => {
      const base64 = String(p.fotoCapaArquivo || '').split(',')[1] || '';
      const bytes = Math.round(base64.length * 0.75);
      return bytes > ALVO_BYTES;
    });

    let atualizadas = 0;
    let erros = 0;
    let ignoradas = 0;

    for (const peca of candidatas) {
      try {
        const prepared = await compressDataUrlImage(String(peca.fotoCapaArquivo));
        const base64After = prepared.dataUrl.split(',')[1] || '';
        const bytesAfter = Math.round(base64After.length * 0.75);

        // Só salva se houve redução
        if (bytesAfter < Math.round((String(peca.fotoCapaArquivo || '').split(',')[1] || '').length * 0.75)) {
          await prisma.peca.update({
            where: { id: peca.id },
            data: {
              fotoCapaArquivo: prepared.dataUrl,
              fotoCapaNome: normalizeImageFileName(peca.fotoCapaNome, prepared.extension),
            },
          });
          atualizadas++;
        } else {
          ignoradas++;
        }
      } catch {
        erros++;
      }
    }

    res.json({
      ok: true,
      total: candidatas.length,
      atualizadas,
      ignoradas,
      erros,
      mensagem: `${atualizadas} foto(s) recomprimida(s) de ${candidatas.length} candidatas`,
    });
  } catch (e) { next(e); }
});

// GET /pecas/:id/foto-capa — retorna apenas a foto capa de uma peça
pecasRouter.get('/:id/foto-capa', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'ID invalido' });
    const peca = await prisma.peca.findUnique({
      where: { id },
      select: { id: true, idPeca: true, fotoCapaArquivo: true, fotoCapaNome: true },
    });
    if (!peca) return res.status(404).json({ error: 'Peca nao encontrada' });
    res.json({ id: peca.id, idPeca: peca.idPeca, fotoCapaArquivo: peca.fotoCapaArquivo || null, fotoCapaNome: peca.fotoCapaNome || null });
  } catch (e) { next(e); }
});
