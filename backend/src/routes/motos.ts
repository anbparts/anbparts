import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { z } from 'zod';
import { syncDetranEtiquetaBling } from '../lib/sync-bling-detran';
import { validarCartelaParaMoto } from '../lib/detranEtiquetasCompradas';
import PDFDocument from 'pdfkit';
import { getConfiguracaoGeral } from '../lib/configuracoes-gerais';
import { LOGO_BASE64 } from '../assets/logo-base64';
import zlib from 'zlib';
import { promisify } from 'util';

export const motosRouter = Router();

const brotliCompressAsync = promisify(zlib.brotliCompress);
const brotliDecompressAsync = promisify(zlib.brotliDecompress);

// Comprime (Brotli, lossless) o conteudo de um dataUrl de PDF, marcando o mime como x-pdf-br.
// PADRONIZACAO: TODO PDF e armazenado como x-pdf-br, comprimindo ou nao (sem filtro de ganho).
// Nao-PDF (imagens etc.) e ja-comprimidos (x-pdf-br) passam intactos.
async function compressPdfDataUrl(dataUrl: string): Promise<string> {
  const match = /^data:application\/pdf;base64,(.*)$/s.exec(dataUrl || '');
  if (!match) return dataUrl;
  const raw = Buffer.from(match[1], 'base64');
  if (!raw.length) return dataUrl;
  const compressed = await brotliCompressAsync(raw, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
    },
  });
  return `data:application/x-pdf-br;base64,${compressed.toString('base64')}`;
}

// Descomprime de volta pro PDF original quando o anexo esta no formato x-pdf-br.
async function expandPdfDataUrl(dataUrl: string): Promise<string> {
  const match = /^data:application\/x-pdf-br;base64,(.*)$/s.exec(dataUrl || '');
  if (!match) return dataUrl;
  const raw = await brotliDecompressAsync(Buffer.from(match[1], 'base64'));
  return `data:application/pdf;base64,${raw.toString('base64')}`;
}

// ── Tabela dedicada MotoAnexo (1 linha por anexo) — operacoes via SQL puro (nao depende do client Prisma) ──

// Lista anexos de uma moto SEM o base64: so nome + inicio do dataUrl (pra saber tipo/compressao). Leve.
async function listMotoAnexosLeve(motoId: number) {
  return prisma.$queryRaw<{ chave: string; nome: string; prefixo: string }[]>`
    SELECT "chave", "nome", left("arquivo", 48) AS prefixo
    FROM "MotoAnexo" WHERE "motoId" = ${motoId}
  `;
}

// Carrega o arquivo (dataUrl completo) de UM anexo.
async function getMotoAnexoArquivo(motoId: number, chave: string) {
  const rows = await prisma.$queryRaw<{ nome: string; arquivo: string }[]>`
    SELECT "nome", "arquivo" FROM "MotoAnexo" WHERE "motoId" = ${motoId} AND "chave" = ${chave}
  `;
  return rows[0] || null;
}

// Carrega so as FOTOS de uma moto (chaves 'foto%') em mapa { chave: { name, dataUrl } }. Usado na vistoria.
// Nao carrega os PDFs/editais (grandes e que nao entram na vistoria) — evita spike de memoria.
async function getMotoFotos(motoId: number): Promise<Record<string, { name: string; dataUrl: string }>> {
  const rows = await prisma.$queryRaw<{ chave: string; nome: string; arquivo: string }[]>`
    SELECT "chave", "nome", "arquivo" FROM "MotoAnexo" WHERE "motoId" = ${motoId} AND "chave" LIKE 'foto%'
  `;
  const out: Record<string, { name: string; dataUrl: string }> = {};
  for (const r of rows) out[String(r.chave)] = { name: String(r.nome), dataUrl: String(r.arquivo) };
  return out;
}

// Grava/atualiza UM anexo.
async function upsertMotoAnexo(motoId: number, chave: string, nome: string, arquivo: string) {
  await prisma.$executeRaw`
    INSERT INTO "MotoAnexo" ("motoId", "chave", "nome", "arquivo", "updatedAt")
    VALUES (${motoId}, ${chave}, ${nome}, ${arquivo}, now())
    ON CONFLICT ("motoId", "chave") DO UPDATE
      SET "nome" = EXCLUDED."nome", "arquivo" = EXCLUDED."arquivo", "updatedAt" = now()
  `;
}

async function deleteMotoAnexo(motoId: number, chave: string) {
  await prisma.$executeRaw`DELETE FROM "MotoAnexo" WHERE "motoId" = ${motoId} AND "chave" = ${chave}`;
}

// Monta o mapa de nomes (sem base64) a partir da lista leve, filtrando chaves validas.
function anexosNomesFromLista(lista: { chave: string; nome: string }[]): Record<string, { name: string }> {
  const out: Record<string, { name: string }> = {};
  for (const item of lista) {
    const key = String(item.chave);
    if (MOTO_ANEXO_KEYS.includes(key as typeof MOTO_ANEXO_KEYS[number])) {
      out[key] = { name: String(item.nome) };
    }
  }
  return out;
}

// Zipa em segundo plano os PDFs CRUS de uma moto (chamado ao abrir os Anexos). Best-effort, idempotente.
async function zipMotoPdfsCrusEmBackground(motoId: number) {
  try {
    const lista = await listMotoAnexosLeve(motoId);
    for (const item of lista) {
      if (!/^data:application\/pdf;base64,/.test(item.prefixo)) continue; // so PDF cru
      const full = await getMotoAnexoArquivo(motoId, item.chave);
      if (!full) continue;
      const comprimido = await compressPdfDataUrl(full.arquivo);
      if (comprimido !== full.arquivo) {
        await upsertMotoAnexo(motoId, item.chave, full.nome, comprimido);
      }
    }
  } catch { /* nao quebra o request */ }
}

function hasMotosAction(req: any, action: string) {
  const user = req.authUser || {};
  const username = String(user.username || '').trim().toLowerCase();
  if (username === 'bruno' || user.isAdmin) return true;
  const actions = user.permissions?.motos;
  return Array.isArray(actions) && actions.includes(action);
}

function requireMotosAction(action: string) {
  return (req: any, res: any, next: any) => {
    if (hasMotosAction(req, action)) return next();
    return res.status(403).json({ ok: false, error: 'Seu usuario nao tem permissao para executar esta acao.' });
  };
}

// Prefixo do SKU da moto (ex.: BM03): fica na lista "prefixo -> moto" do Bling (Conf. Prefixo, em Motos), usada na importacao, no proximo SKU do Cadastro e nos nomes de arquivo.
const normalizarPrefixo = (v: any) => String(v ?? '').trim().toUpperCase().replace(/s+/g, '');

async function lerPrefixosBling(): Promise<Array<{ prefixo: string; motoId: number }>> {
  const cfg = await prisma.blingConfig.findFirst({ select: { prefixos: true } });
  const lista = Array.isArray(cfg?.prefixos) ? (cfg!.prefixos as any[]) : [];
  return lista.map((p) => ({ prefixo: String(p?.prefixo || ''), motoId: Number(p?.motoId) })).filter((p) => p.prefixo && Number.isFinite(p.motoId));
}

// null = ok; texto = motivo da recusa (prefixo vazio quando obrigatorio, ou ja usado por outra moto)
async function validarPrefixoMoto(prefixoBruto: any, motoId: number | null, obrigatorio: boolean): Promise<string | null> {
  const prefixo = normalizarPrefixo(prefixoBruto);
  if (!prefixo) return obrigatorio ? 'Informe o prefixo do SKU da moto (ex.: BM04).' : null;
  if (!/^[A-Z0-9_-]{2,20}$/.test(prefixo)) return 'Prefixo invalido. Use letras e numeros (ex.: BM04).';
  const lista = await lerPrefixosBling();
  const outro = lista.find((p) => normalizarPrefixo(p.prefixo) === prefixo && p.motoId !== motoId);
  return outro ? `O prefixo ${prefixo} ja esta em uso pela moto #${outro.motoId}.` : null;
}

// grava (ou troca) o prefixo da moto na lista do Bling
async function gravarPrefixoMoto(motoId: number, prefixoBruto: any) {
  const prefixo = normalizarPrefixo(prefixoBruto);
  if (!prefixo) return;
  const cfg = await prisma.blingConfig.findFirst({ select: { id: true } });
  const lista = (await lerPrefixosBling()).filter((p) => p.motoId !== motoId);
  lista.push({ prefixo, motoId });
  if (cfg) await prisma.blingConfig.update({ where: { id: cfg.id }, data: { prefixos: lista as any } });
  else await prisma.blingConfig.create({ data: { prefixos: lista as any } });
}

const motoSchema = z.object({
  marca:             z.string().min(1),
  modelo:            z.string().min(1),
  ano:               z.number().int().optional().nullable(),
  anoFabricacao:     z.number().int().optional().nullable(),
  numeroMotor:       z.string().optional().nullable(),
  cor:               z.string().optional().nullable(),
  placa:             z.string().optional().nullable(),
  chassi:            z.string().optional().nullable(),
  renavam:           z.string().optional().nullable(),
  cilindros:         z.string().optional().nullable(),
  combustivel:       z.string().optional().nullable(),
  cilindrada:        z.string().optional().nullable(),
  potencia:          z.string().optional().nullable(),
  dataCompra:        z.string().optional().nullable(),
  precoCompra:       z.number().default(0),
  origemCompra:      z.string().optional().nullable(),
  valorFipe:         z.number().optional().nullable(),
  observacoes:       z.string().optional().nullable(),
  etiquetaSkuLabel:  z.string().optional().nullable(),
  notaFiscalEntrada: z.string().optional().nullable(),
  notaFiscalEntradaData: z.string().optional().nullable(),
});

const detranEtiquetaStatusSchema = z.object({
  status: z.enum(['ativa', 'baixada']),
});

const motoAnexosSchema = z.object({
  anexos: z.record(z.any()).default({}),
  removidos: z.array(z.string()).default([]),
});

const MOTO_ANEXO_KEYS = [
  'nfeLeilao',
  'atpve',
  'reciboLeilao',
  'baixaDetran',
  'registroDetran',
  'laudoTecnicoEtiquetas',
  'laudoTecnicoEtiquetasComplementar',
  'nfeEntrada',
  'certBaixa',
  'recibo',
  'editalLeilao',
  'laudoVeicular',
  'laudoDescaracterizacao',
  'fotoDianteira',
  'fotoTraseira',
  'fotoLateralDireita',
  'fotoLateralEsquerda',
  'fotoPainel',
  'fotoChassi',
  'fotoNumeroMotor',
] as const;

function normalizeAttachment(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const name = String((value as any).name || '').trim();
  const dataUrl = String((value as any).dataUrl || '').trim();
  if (!name || !dataUrl.startsWith('data:')) return null;
  return { name, dataUrl };
}

function normalizeMotoAnexos(value: unknown) {
  const source = value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

  const anexos: Record<string, { name: string; dataUrl: string }> = {};
  for (const key of MOTO_ANEXO_KEYS) {
    const current = normalizeAttachment(source[key]);
    if (current) anexos[key] = current;
  }
  return anexos;
}

function countMotoAnexos(value: unknown) {
  return Object.keys(normalizeMotoAnexos(value)).length;
}

function buildMotoAnexosResponse(moto: any, anexosNomes: Record<string, { name: string }>) {
  const responseAnexos = Object.fromEntries(
    Object.entries(anexosNomes).map(([key, attachment]) => [key, { name: attachment.name }]),
  );

  return {
    ok: true,
    motoId: moto.id,
    moto: `${moto.marca} ${moto.modelo}`,
    ano: moto.ano,
    anexos: responseAnexos,
    total: Object.keys(anexosNomes).length,
  };
}

function normalizeDetranEtiqueta(value: unknown) {
  const text = String(value ?? '')
    .replace(/\s+/g, '')
    .trim()
    .toUpperCase();
  return text || null;
}

const CONTRATO_DETALHES_MOTO_CATEGORIAS = [
  { categoria: 'Roda', itens: [
    { key: 'rodaDianteira', label: 'Roda Dianteira' },
    { key: 'rodaTraseira', label: 'Roda Traseira' },
    { key: 'pneuDianteiro', label: 'Pneu Dianteiro' },
    { key: 'pneuTraseiro', label: 'Pneu Traseiro' },
    { key: 'discoFreioDianteiro', label: 'Disco de Freio Dianteiro' },
    { key: 'discoFreioTraseiro', label: 'Disco de Freio Traseiro' },
  ] },
  { categoria: 'Suspensão', itens: [
    { key: 'suspensaoDianteira', label: 'Suspensão Dianteira' },
    { key: 'amortecedorTraseiro', label: 'Amortecedor Traseiro' },
  ] },
  { categoria: 'Dianteira', itens: [
    { key: 'farolDianteiro', label: 'Farol Dianteiro' },
    { key: 'carenagensFrontal', label: 'Carenagens Frontal' },
    { key: 'bolhaDianteira', label: 'Bolha Dianteira' },
  ] },
  { categoria: 'Lado Direito', itens: [
    { key: 'manoplaDireita', label: 'Manopla Direita' },
    { key: 'maneteFreioDianteiro', label: 'Manete de Freio Dianteiro' },
    { key: 'carenagensLadoDireito', label: 'Carenagens Lado Direito' },
    { key: 'pedaleiraDianteiraDireita', label: 'Pedaleira Dianteira Lado Direito' },
    { key: 'pedaleiraTraseiraDireita', label: 'Pedaleira Traseira Lado Direito' },
    { key: 'setaDianteiraDireita', label: 'Seta Dianteira Lado Direito' },
    { key: 'setaTraseiraDireita', label: 'Seta Traseira Lado Direito' },
    { key: 'punhoIgnicao', label: 'Punho de Ignição' },
    { key: 'retrovisorDireito', label: 'Retrovisor Lado Direito' },
  ] },
  { categoria: 'Lado Esquerdo', itens: [
    { key: 'manoplaEsquerda', label: 'Manopla Esquerda' },
    { key: 'maneteEmbreagemFreioTraseiro', label: 'Manete de Embreagem (ou Freio traseiro)' },
    { key: 'carenagensLadoEsquerdo', label: 'Carenagens Lado Esquerdo' },
    { key: 'pedaleiraDianteiraEsquerda', label: 'Pedaleira Dianteira Lado Esquerdo' },
    { key: 'pedaleiraTraseiraEsquerda', label: 'Pedaleira Traseira Lado Esquerdo' },
    { key: 'setaDianteiraEsquerda', label: 'Seta Dianteira Esquerda' },
    { key: 'setaTraseiraEsquerda', label: 'Seta Traseira Esquerda' },
    { key: 'punhoLuz', label: 'Punho de Luz' },
    { key: 'retrovisorEsquerdo', label: 'Retrovisor Lado Esquerdo' },
  ] },
  { categoria: 'Traseira', itens: [
    { key: 'carenagensRabeta', label: 'Carenagens Rabeta' },
    { key: 'lanternaTraseira', label: 'Lanterna Traseira' },
    { key: 'eixoCarda', label: 'Eixo Carda' },
  ] },
  { categoria: 'Geral', itens: [
    { key: 'pintura', label: 'Pintura' },
    { key: 'bancoMotorista', label: 'Banco do Motorista' },
    { key: 'bancoPassageiro', label: 'Banco do Passageiro' },
    { key: 'painel', label: 'Painel' },
    { key: 'tanque', label: 'Tanque' },
    { key: 'escapamento', label: 'Escapamento' },
    { key: 'buzina', label: 'Buzina' },
    { key: 'chaveIgnicao', label: 'Chave (ignição)' },
    { key: 'chassis', label: 'Chassis' },
    { key: 'motorFuncionando', label: 'Motor Funcionando' },
    { key: 'avariasBarulhos', label: 'Observações' },
    { key: 'chaveReserva', label: 'Moto Possui Chave Reserva' },
    { key: 'manual', label: 'Moto Possui Manual' },
    { key: 'numeroChassisVisivel', label: 'Número do chassis visível' },
    { key: 'numeroMotorVisivel', label: 'Número do motor visível' },
  ] },
];

// GET /motos
motosRouter.get('/', async (req, res, next) => {
  try {
    const [motos, totalRelacionadasRows, disponiveisRows, vendidasRows, detranRows, anexosCountRows] = await Promise.all([
      (prisma as any).moto.findMany({
        select: {
          id: true,
          marca: true,
          modelo: true,
          ano: true,
          anoFabricacao: true,
          numeroMotor: true,
          cor: true,
          placa: true,
          chassi: true,
          renavam: true,
          cilindros: true,
          combustivel: true,
          cilindrada: true,
          potencia: true,
          dataCompra: true,
          precoCompra: true,
          origemCompra: true,
          valorFipe: true,
          observacoes: true,
          descricaoModelo: true,
          etiquetaSkuLabel: true,
          notaFiscalEntrada: true,
          notaFiscalEntradaData: true,
          // anexos (Json com base64) NAO entra aqui — contamos via query separada abaixo.
        },
        orderBy: { id: 'asc' }
      }),
      prisma.peca.groupBy({
        by: ['motoId'],
        _count: { _all: true },
      }),
      prisma.peca.groupBy({
        by: ['motoId'],
        where: {
          disponivel: true,
          emPrejuizo: false,
        },
        _count: { _all: true },
        _sum: {
          precoML: true,
          valorLiq: true,
        },
      }),
      prisma.peca.groupBy({
        by: ['motoId'],
        where: {
          disponivel: false,
          emPrejuizo: false,
        },
        _count: { _all: true },
        _sum: {
          precoML: true,
          valorLiq: true,
        },
      }),
      prisma.peca.findMany({
        where: {
          detranEtiqueta: { not: null },
        },
        select: {
          motoId: true,
          detranEtiqueta: true,
          detranBaixada: true,
        },
      }),
      // Conta os anexos de cada moto direto na tabela dedicada (sem carregar base64).
      // Se falhar por qualquer motivo, retorna [] e o indicador de anexos fica 0 — a lista continua funcionando.
      prisma.$queryRaw<{ id: number; total: number }[]>`
        SELECT "motoId" AS id, count(*)::int AS total
        FROM "MotoAnexo" GROUP BY "motoId"
      `.catch(() => [] as { id: number; total: number }[]),
    ]);

    const anexosCountByMoto = new Map<number, number>(
      (anexosCountRows as { id: number; total: number }[]).map((r) => [Number(r.id), Number(r.total)]),
    );

    const totalRelacionadasByMoto = new Map<number, number>();
    for (const row of totalRelacionadasRows) {
      totalRelacionadasByMoto.set(row.motoId, row._count._all);
    }

    const disponiveisByMoto = new Map<number, { qtd: number; precoML: number; valorLiq: number }>();
    for (const row of disponiveisRows) {
      disponiveisByMoto.set(row.motoId, {
        qtd: row._count._all,
        precoML: Number(row._sum.precoML || 0),
        valorLiq: Number(row._sum.valorLiq || 0),
      });
    }

    const vendidasByMoto = new Map<number, { qtd: number; precoML: number; valorLiq: number }>();
    for (const row of vendidasRows) {
      vendidasByMoto.set(row.motoId, {
        qtd: row._count._all,
        precoML: Number(row._sum.precoML || 0),
        valorLiq: Number(row._sum.valorLiq || 0),
      });
    }

    const detranByMoto = new Map<number, { total: number; ativas: number; baixadas: number }>();
    for (const row of detranRows) {
      const etiquetas = String(row.detranEtiqueta || '').trim();
      if (!normalizeDetranEtiqueta(etiquetas)) continue;

      const qtdEtiquetas = etiquetas.split('/').map((item) => item.trim()).filter(Boolean).length || 1;
      const current = detranByMoto.get(row.motoId) || { total: 0, ativas: 0, baixadas: 0 };

      current.total += qtdEtiquetas;
      if (row.detranBaixada) current.baixadas += qtdEtiquetas;
      else current.ativas += qtdEtiquetas;

      detranByMoto.set(row.motoId, current);
    }

    // Pre-cadastro (ainda nao virou Peca): usado pelo "Considerar Pre-cadastro" do Dashboard.
    // Fora: sucata, peca restrita (vai direto para prejuizo) e SKU que ja existe no estoque (evita contar 2x).
    // Valor liquido previsto = mesma conta da finalizacao do cadastro (preco - frete padrao - taxa padrao).
    const preCadByMoto = new Map<number, { qtd: number; valorLiq: number; valorBruto: number }>();
    try {
      const preCad: any[] = await (prisma as any).cadastroPeca.findMany({
        where: { status: 'pre_cadastro', sucata: false, pecaRestrita: false },
        select: { motoId: true, idPeca: true, precoVenda: true, estoque: true },
      });
      const jaNoEstoque = new Set<string>((await prisma.peca.findMany({
        where: { idPeca: { in: preCad.map((c) => String(c.idPeca)) } },
        select: { idPeca: true },
      })).map((p: any) => String(p.idPeca)));
      const cfg: any = await prisma.blingConfig.findFirst();
      const fretePadrao = Number(cfg?.fretePadrao || 29.9);
      const taxaPadraoPct = Number(cfg?.taxaPadraoPct || 17);
      for (const c of preCad) {
        if (jaNoEstoque.has(String(c.idPeca))) continue;
        const qtd = Math.max(1, Number(c.estoque) || 1);
        const preco = Number(c.precoVenda) || 0;
        const liqUnit = preco > 0 ? preco - fretePadrao - preco * taxaPadraoPct / 100 : 0; // sem preco ainda: conta so a quantidade
        const atual = preCadByMoto.get(c.motoId) || { qtd: 0, valorLiq: 0, valorBruto: 0 };
        atual.qtd += qtd;
        atual.valorLiq = Math.round((atual.valorLiq + liqUnit * qtd) * 100) / 100;
        atual.valorBruto = Math.round((atual.valorBruto + preco * qtd) * 100) / 100;
        preCadByMoto.set(c.motoId, atual);
      }
    } catch (e: any) {
      console.error('[motos] falha ao somar pre-cadastro:', e?.message || e);
    }

    const result = motos.map((m: any) => {
      const disponiveis = disponiveisByMoto.get(m.id) || { qtd: 0, precoML: 0, valorLiq: 0 };
      const vendidas = vendidasByMoto.get(m.id) || { qtd: 0, precoML: 0, valorLiq: 0 };
      const detran = detranByMoto.get(m.id) || { total: 0, ativas: 0, baixadas: 0 };
      const anexosCount = anexosCountByMoto.get(m.id) || 0;

      // Receita = Preço ML das vendidas (valor bruto)
      const receita = vendidas.precoML;

      // Valor estoque = Preço ML das disponíveis
      const valorEst = disponiveis.precoML;

      // Lucro previsto = igual ao Excel:
      // (Valor Líq. vendidas + Valor Líq. em estoque) - Preço Compra
      // Valor Líquido = já descontado taxa ML + frete
      const vlVendidas  = vendidas.valorLiq;
      const vlEstoque   = disponiveis.valorLiq;
      const lucro       = (vlVendidas + vlEstoque) - Number(m.precoCompra);
      // Detran: conta etiquetas reais (split por '/') e inclui peças em prejuízo
      const detranCount = detran.total;
      const detranAtivas = detran.ativas;
      const detranBaixadas = detran.baixadas;

      // % recuperada = quanto do investimento já voltou (valor líq. vendidas / preço compra)
      const pctRecuperada = Number(m.precoCompra) > 0
        ? Math.round(vlVendidas / Number(m.precoCompra) * 100)
        : 0;

      return {
        id:             m.id,
        marca:          m.marca,
        modelo:         m.modelo,
        ano:            m.ano,
        anoFabricacao:  m.anoFabricacao,
        numeroMotor:    m.numeroMotor,
        cor:            m.cor,
        placa:          m.placa,
        chassi:         m.chassi,
        renavam:        m.renavam,
        cilindros:      m.cilindros,
        combustivel:    m.combustivel,
        cilindrada:     m.cilindrada,
        potencia:       m.potencia,
        dataCompra:     m.dataCompra,
        precoCompra:    Number(m.precoCompra),
        origemCompra:   m.origemCompra,
        valorFipe:      m.valorFipe != null ? Number(m.valorFipe) : null,
        observacoes:    m.observacoes,
        descricaoModelo: m.descricaoModelo,
        etiquetaSkuLabel: m.etiquetaSkuLabel,
        notaFiscalEntrada: m.notaFiscalEntrada,
        notaFiscalEntradaData: m.notaFiscalEntradaData,
        qtdDisp:        disponiveis.qtd,
        qtdVendidas:    vendidas.qtd,
        preCadQtd:      preCadByMoto.get(m.id)?.qtd || 0,
        preCadValorLiq: preCadByMoto.get(m.id)?.valorLiq || 0,
        preCadValorBruto: preCadByMoto.get(m.id)?.valorBruto || 0,
        receitaTotal:   receita,
        valorEstoque:   valorEst,
        vlVendidas,
        vlEstoque,
        lucro,
        pctRecuperada,
        qtdRelacionadas: totalRelacionadasByMoto.get(m.id) || 0,
        detranCount,
        detranAtivas,
        detranBaixadas,
        temDetran: detranCount > 0,
        anexosCount,
        temAnexos: anexosCount > 0,
      };
    });

    res.json(result);
  } catch (e) { next(e); }
});

// GET /motos/:id/detran-etiquetas
motosRouter.get('/:id/detran-etiquetas', async (req, res, next) => {
  try {
    const motoId = Number(req.params.id);
    if (!Number.isInteger(motoId) || motoId <= 0) {
      return res.status(400).json({ error: 'Moto invalida' });
    }

    const pecas = await prisma.peca.findMany({
      where: {
        motoId,
        detranEtiqueta: { not: null },
      },
      select: {
        id: true,
        idPeca: true,
        descricao: true,
        detranEtiqueta: true,
        detranBaixada: true,
        detranBaixadaAt: true,
      },
      orderBy: { idPeca: 'asc' },
    });

    const itens = pecas
      .map((peca) => ({
        id: peca.id,
        idPeca: peca.idPeca,
        descricao: peca.descricao,
        detranEtiqueta: normalizeDetranEtiqueta(peca.detranEtiqueta),
        detranStatus: peca.detranBaixada ? 'baixada' : 'ativa',
        detranStatusLabel: peca.detranBaixada ? 'Baixada' : 'Ativa',
        detranBaixada: !!peca.detranBaixada,
        detranBaixadaAt: peca.detranBaixadaAt,
      }))
      .filter((peca) => peca.detranEtiqueta);

    res.json({
      ok: true,
      motoId,
      total: itens.length,
      itens,
    });
  } catch (e) { next(e); }
});

// PATCH /motos/pecas/:pecaId/detran-status
motosRouter.patch('/pecas/:pecaId/detran-status', requireMotosAction('etiqueta'), async (req, res, next) => {
  try {
    const pecaId = Number(req.params.pecaId);
    if (!Number.isInteger(pecaId) || pecaId <= 0) {
      return res.status(400).json({ error: 'Peca invalida' });
    }

    const payload = detranEtiquetaStatusSchema.parse(req.body || {});
    const current = await prisma.peca.findUnique({
      where: { id: pecaId },
      select: {
        id: true,
        motoId: true,
        idPeca: true,
        descricao: true,
        detranEtiqueta: true,
        detranBaixada: true,
        detranBaixadaAt: true,
      },
    });

    if (!current) {
      return res.status(404).json({ error: 'Peca nao encontrada' });
    }

    const detranEtiqueta = normalizeDetranEtiqueta(current.detranEtiqueta);
    if (!detranEtiqueta) {
      return res.status(400).json({ error: 'A peca nao possui etiqueta DETRAN' });
    }

    const detranBaixada = payload.status === 'baixada';
    const updated = await prisma.peca.update({
      where: { id: pecaId },
      data: {
        detranBaixada,
        detranBaixadaAt: detranBaixada ? new Date() : null,
      },
      select: {
        id: true,
        motoId: true,
        idPeca: true,
        descricao: true,
        detranEtiqueta: true,
        detranBaixada: true,
        detranBaixadaAt: true,
      },
    });

    res.json({
      ok: true,
      item: {
        id: updated.id,
        motoId: updated.motoId,
        idPeca: updated.idPeca,
        descricao: updated.descricao,
        detranEtiqueta: normalizeDetranEtiqueta(updated.detranEtiqueta),
        detranStatus: updated.detranBaixada ? 'baixada' : 'ativa',
        detranStatusLabel: updated.detranBaixada ? 'Baixada' : 'Ativa',
        detranBaixada: !!updated.detranBaixada,
        detranBaixadaAt: updated.detranBaixadaAt,
      },
    });
  } catch (e) { next(e); }
});

// GET /motos/:id/anexos
motosRouter.get('/:id/anexos', async (req, res, next) => {
  try {
    const motoId = Number(req.params.id);
    if (!Number.isInteger(motoId) || motoId <= 0) {
      return res.status(400).json({ error: 'Moto invalida' });
    }

    const moto = await prisma.moto.findUnique({
      where: { id: motoId },
      select: { id: true, marca: true, modelo: true, ano: true },
    });

    if (!moto) {
      return res.status(404).json({ error: 'Moto nao encontrada' });
    }

    // Lista leve (nome + prefixo, SEM base64) a partir da tabela dedicada.
    const lista = await listMotoAnexosLeve(motoId);
    const anexosNomes = anexosNomesFromLista(lista);

    // Em segundo plano, zipa os PDFs crus desta moto (idempotente; nao bloqueia a resposta).
    void zipMotoPdfsCrusEmBackground(motoId);

    res.json(buildMotoAnexosResponse(moto, anexosNomes));
  } catch (e) { next(e); }
});

// Remove caracteres invalidos para nome de arquivo e pontos finais (ex.: rotulo "Foto Lateral Dir.").
function sanitizeAnexoFilenamePart(value: string): string {
  return String(value || '').replace(/[\\/:*?"<>|]/g, '').replace(/\.+$/, '').trim();
}

// Rotulo de cada anexo (o mesmo da tela Anexos da moto), usado pra padronizar o nome ja no upload.
const MOTO_ANEXO_LABELS: Record<string, string> = {
  nfeLeilao: 'NF-e Leilao',
  atpve: 'ATPV-e',
  reciboLeilao: 'Recibo Leilao',
  baixaDetran: 'Baixa Detran',
  registroDetran: 'Registro Detran',
  laudoTecnicoEtiquetas: 'Laudo Tecnico Etiquetas',
  laudoTecnicoEtiquetasComplementar: 'Laudo Tecnico Etiquetas Complementar',
  nfeEntrada: 'NF-e Entrada',
  certBaixa: 'Certificado de Baixa',
  recibo: 'Recibo',
  editalLeilao: 'Edital do Leilao',
  laudoVeicular: 'Laudo Veicular',
  laudoDescaracterizacao: 'Laudo de Descaracterizacao',
  fotoDianteira: 'Foto Dianteira',
  fotoTraseira: 'Foto Traseira',
  fotoLateralDireita: 'Foto Lateral Dir.',
  fotoLateralEsquerda: 'Foto Lateral Esq.',
  fotoPainel: 'Foto Painel',
  fotoChassi: 'Foto Chassi',
  fotoNumeroMotor: 'Num. do Motor',
};

// Monta o nome padronizado do anexo (upload e download): PREFIXO_Rotulo.ext.
// Prefixo vem do Bling (confiavel no backend); extensao do arquivo original.
// Sem prefixo ou sem rotulo, devolve o nome original (nunca quebra o upload/download).
async function buildAnexoDownloadName(motoId: number, label: string, originalName: string): Promise<string> {
  const cleanLabel = sanitizeAnexoFilenamePart(label);
  if (!cleanLabel) return originalName;

  let prefixo = '';
  try {
    const cfg = await prisma.blingConfig.findFirst({ select: { prefixos: true } });
    const prefixos = Array.isArray(cfg?.prefixos) ? (cfg!.prefixos as any[]) : [];
    const match = prefixos.find((p) => Number(p?.motoId) === motoId && p?.prefixo);
    if (match) prefixo = String(match.prefixo).toUpperCase().trim();
  } catch { /* sem config: cai no nome original */ }
  if (!prefixo) return originalName;

  const dot = originalName.lastIndexOf('.');
  const ext = dot > 0 ? originalName.slice(dot) : '';
  return `${prefixo}_${cleanLabel}${ext}`;
}

// GET /motos/:id/anexos/:key
motosRouter.get('/:id/anexos/:key', async (req, res, next) => {
  try {
    const motoId = Number(req.params.id);
    const key = String(req.params.key || '').trim();
    if (!Number.isInteger(motoId) || motoId <= 0) {
      return res.status(400).json({ error: 'Moto invalida' });
    }
    if (!MOTO_ANEXO_KEYS.includes(key as typeof MOTO_ANEXO_KEYS[number])) {
      return res.status(400).json({ error: 'Anexo invalido' });
    }

    const attachment = await getMotoAnexoArquivo(motoId, key);
    if (!attachment) return res.status(404).json({ error: 'Anexo nao encontrado' });

    // Nome de download renomeado, calculado no servidor (prefixo confiavel).
    const label = String((req.query as any).label || '').trim();
    const downloadName = await buildAnexoDownloadName(motoId, label, attachment.nome);

    // Se o PDF estiver comprimido (Brotli), descomprime pro original antes de entregar.
    const dataUrl = await expandPdfDataUrl(attachment.arquivo);

    res.json({ ok: true, key, name: attachment.nome, downloadName, dataUrl });
  } catch (e) { next(e); }
});

// PATCH /motos/:id/anexos/:key — substitui UM anexo (usado na recompressao via download).
// Usa jsonb_set para atualizar so essa chave, SEM carregar os demais anexos no Node (leve).
motosRouter.patch('/:id/anexos/:key', requireMotosAction('editar'), async (req, res, next) => {
  try {
    const motoId = Number(req.params.id);
    const key = String(req.params.key || '').trim();
    if (!Number.isInteger(motoId) || motoId <= 0) {
      return res.status(400).json({ error: 'Moto invalida' });
    }
    if (!MOTO_ANEXO_KEYS.includes(key as typeof MOTO_ANEXO_KEYS[number])) {
      return res.status(400).json({ error: 'Anexo invalido' });
    }
    const { name, dataUrl } = (req.body || {}) as { name?: string; dataUrl?: string };
    if (!name || !dataUrl) {
      return res.status(400).json({ error: 'Anexo invalido' });
    }

    const nome = await buildAnexoDownloadName(motoId, MOTO_ANEXO_LABELS[key] || '', String(name));
    await upsertMotoAnexo(motoId, key, nome, String(dataUrl));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// PUT /motos/:id/anexos
motosRouter.put('/:id/anexos', requireMotosAction('editar'), async (req, res, next) => {
  try {
    const motoId = Number(req.params.id);
    if (!Number.isInteger(motoId) || motoId <= 0) {
      return res.status(400).json({ error: 'Moto invalida' });
    }

    const payload = motoAnexosSchema.parse(req.body || {});
    const moto = await prisma.moto.findUnique({
      where: { id: motoId },
      select: { id: true, marca: true, modelo: true, ano: true },
    });

    if (!moto) {
      return res.status(404).json({ error: 'Moto nao encontrada' });
    }

    const anexosAtualizados = normalizeMotoAnexos(payload.anexos);
    const removidos = Array.isArray(payload.removidos)
      ? payload.removidos.filter((key) => MOTO_ANEXO_KEYS.includes(key as typeof MOTO_ANEXO_KEYS[number]))
      : [];

    // Upsert dos anexos enviados na tabela (comprime PDFs; imagens passam intactas).
    for (const [key, att] of Object.entries(anexosAtualizados)) {
      const dataUrl = await compressPdfDataUrl(att.dataUrl);
      const nome = await buildAnexoDownloadName(motoId, MOTO_ANEXO_LABELS[key] || '', att.name);
      await upsertMotoAnexo(motoId, key, nome, dataUrl);
    }
    // Remove os marcados.
    for (const key of removidos) {
      await deleteMotoAnexo(motoId, key);
    }

    const lista = await listMotoAnexosLeve(motoId);
    res.json(buildMotoAnexosResponse(moto, anexosNomesFromLista(lista)));
  } catch (e) { next(e); }
});

// ───────────── Fluxo de Desmontagem (10 etapas por moto) ─────────────
// Uma linha por moto/etapa confirmada, com a data. A etapa 1 (Moto adquirida) vem do cadastro da moto (dataCompra): confirmar/alterar a
// data dela atualiza a data de compra da moto. Toda moto cadastrada aparece no fluxo automaticamente (etapas sem linha = nao confirmadas).
let fluxoTabelaPronta: Promise<void> | null = null;
function garantirTabelaFluxo(): Promise<void> {
  if (!fluxoTabelaPronta) {
    fluxoTabelaPronta = (async () => {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "MotoFluxoEtapa" (
        "motoId" INTEGER NOT NULL, "etapa" INTEGER NOT NULL, "data" DATE NOT NULL,
        "atualizadoEm" TIMESTAMPTZ NOT NULL DEFAULT now(), "atualizadoPor" TEXT,
        PRIMARY KEY ("motoId","etapa"))`);
    })().catch((e) => { fluxoTabelaPronta = null; throw e; });
  }
  return fluxoTabelaPronta;
}

// GET /motos/fluxo — todas as motos com as datas das etapas confirmadas.
motosRouter.get('/fluxo', async (_req, res, next) => {
  try {
    await garantirTabelaFluxo();
    const motos = await prisma.moto.findMany({
      select: { id: true, marca: true, modelo: true, ano: true, placa: true, dataCompra: true },
      orderBy: { id: 'desc' },
    });
    const rows = await prisma.$queryRawUnsafe<any[]>(`SELECT "motoId","etapa","data"::text AS "data","atualizadoPor" FROM "MotoFluxoEtapa"`);
    const porMoto = new Map<number, Record<number, { data: string; por: string | null }>>();
    for (const r of rows) {
      const m = porMoto.get(Number(r.motoId)) || {};
      m[Number(r.etapa)] = { data: String(r.data).slice(0, 10), por: r.atualizadoPor ? String(r.atualizadoPor) : null };
      porMoto.set(Number(r.motoId), m);
    }
    res.json({
      ok: true,
      motos: motos.map((m) => {
        const etapas = { ...(porMoto.get(m.id) || {}) };
        // Etapa 1 = data de compra do cadastro da moto.
        delete etapas[1];
        if (m.dataCompra) etapas[1] = { data: new Date(m.dataCompra).toISOString().slice(0, 10), por: null };
        return { id: m.id, marca: m.marca, modelo: m.modelo, ano: m.ano, placa: m.placa, etapas };
      }),
    });
  } catch (e) { next(e); }
});

// PUT /motos/:id/fluxo/:etapa { data: 'YYYY-MM-DD' | null } — confirma a etapa (com a data) ou volta para pendente (null).
motosRouter.put('/:id/fluxo/:etapa', requireMotosAction('fluxo'), async (req, res, next) => {
  try {
    await garantirTabelaFluxo();
    const motoId = Number(req.params.id);
    const etapa = Number(req.params.etapa);
    if (!Number.isInteger(motoId) || motoId <= 0) return res.status(400).json({ ok: false, error: 'moto invalida' });
    if (!Number.isInteger(etapa) || etapa < 1 || etapa > 10) return res.status(400).json({ ok: false, error: 'etapa invalida (1 a 10)' });
    const data = req.body?.data == null || req.body?.data === '' ? null : String(req.body.data).trim();
    if (data !== null && !/^\d{4}-\d{2}-\d{2}$/.test(data)) return res.status(400).json({ ok: false, error: 'data deve ser YYYY-MM-DD' });
    const moto = await prisma.moto.findUnique({ where: { id: motoId }, select: { id: true } });
    if (!moto) return res.status(404).json({ ok: false, error: 'Moto nao encontrada' });

    if (etapa === 1) {
      // A etapa 1 e' a data de compra do cadastro da moto.
      await prisma.moto.update({ where: { id: motoId }, data: { dataCompra: data ? new Date(`${data}T00:00:00.000Z`) : null } });
      await prisma.$executeRawUnsafe(`DELETE FROM "MotoFluxoEtapa" WHERE "motoId" = $1 AND "etapa" = 1`, motoId);
    } else if (data === null) {
      await prisma.$executeRawUnsafe(`DELETE FROM "MotoFluxoEtapa" WHERE "motoId" = $1 AND "etapa" = $2`, motoId, etapa);
    } else {
      const por = String((req as any).authUser?.username || '').trim() || null;
      await prisma.$executeRawUnsafe(
        `INSERT INTO "MotoFluxoEtapa" ("motoId","etapa","data","atualizadoPor") VALUES ($1,$2,$3::date,$4)
         ON CONFLICT ("motoId","etapa") DO UPDATE SET "data" = EXCLUDED."data", "atualizadoEm" = now(), "atualizadoPor" = EXCLUDED."atualizadoPor"`,
        motoId, etapa, data, por,
      );
    }
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// GET /motos/:id
motosRouter.get('/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return next();

    const moto = await prisma.moto.findUniqueOrThrow({
      where: { id },
      include: { pecas: { orderBy: { idPeca: 'asc' } } }
    });
    res.json(moto);
  } catch (e) { next(e); }
});

// POST /motos
motosRouter.post('/', requireMotosAction('criar'), async (req, res, next) => {
  try {
    const data = motoSchema.parse(req.body);
    // moto nova: o prefixo do SKU e' obrigatorio (e nao pode repetir o de outra moto)
    const erroPrefixo = await validarPrefixoMoto(req.body?.prefixoSku, null, true);
    if (erroPrefixo) return res.status(400).json({ error: erroPrefixo });
    const moto = await (prisma as any).moto.create({
      data: {
        ...data,
        dataCompra: data.dataCompra ? new Date(data.dataCompra) : null,
        notaFiscalEntradaData: data.notaFiscalEntradaData ? new Date(data.notaFiscalEntradaData) : null,
      }
    });
    await gravarPrefixoMoto(Number(moto.id), req.body?.prefixoSku);
    res.status(201).json(moto);
  } catch (e) { next(e); }
});

// PUT /motos/:id
motosRouter.put('/:id', requireMotosAction('editar'), async (req, res, next) => {
  try {
    const data = motoSchema.partial().parse(req.body);
    const motoIdEdicao = Number(req.params.id);
    // editar: se o prefixo foi enviado, valida (sem repetir o de outra moto) e atualiza a lista do Bling
    const erroPrefixo = await validarPrefixoMoto(req.body?.prefixoSku, motoIdEdicao, false);
    if (erroPrefixo) return res.status(400).json({ error: erroPrefixo });
    const moto = await (prisma as any).moto.update({
      where: { id: Number(req.params.id) },
      data: {
        ...data,
        dataCompra: data.dataCompra ? new Date(data.dataCompra) : undefined,
        notaFiscalEntradaData: data.notaFiscalEntradaData !== undefined
          ? (data.notaFiscalEntradaData ? new Date(data.notaFiscalEntradaData) : null)
          : undefined,
      }
    });
    if (normalizarPrefixo(req.body?.prefixoSku)) await gravarPrefixoMoto(motoIdEdicao, req.body?.prefixoSku);
    res.json(moto);
  } catch (e) { next(e); }
});

// DELETE /motos/:id
motosRouter.delete('/:id', requireMotosAction('excluir'), async (req, res, next) => {
  try {
    await prisma.moto.delete({ where: { id: Number(req.params.id) } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// GET /motos/:id/detran-cartela — carrega posições salvas
motosRouter.get('/:id/detran-cartela', async (req, res, next) => {
  try {
    const motoIdNum = Number(req.params.id);
    const [posicoes, moto] = await Promise.all([
      prisma.motoDetranPosicao.findMany({
        where: { motoId: motoIdNum },
        orderBy: { posicao: 'asc' },
      }),
      prisma.moto.findUnique({ where: { id: motoIdNum }, select: { detranCartelaId: true } }),
    ]);
    res.json({ ok: true, posicoes, cartelaId: moto?.detranCartelaId || null });
  } catch (e) { next(e); }
});

// POST /motos/:id/detran-cartela — salva todas as posições (upsert) + sync Bling
// Body: { posicoes: [{posicao, tipo, status, idPeca?, etiqueta?}] }
motosRouter.post('/:id/detran-cartela', requireMotosAction('etiqueta'), async (req, res, next) => {
  try {
    const motoId = Number(req.params.id);
    const { posicoes, cartelaId } = req.body || {};
    if (!Array.isArray(posicoes)) return res.status(400).json({ error: 'posicoes obrigatorio' });

    const resultados: any[] = [];

    // Cartela efetiva desta gravacao: o prefixo novo (se enviado) ou o que ja esta na moto
    // (quando so as posicoes estao sendo salvas, sem trocar o prefixo). Usada pra achar/criar
    // o registro em Cartela e espelhar as posicoes em CartelaPosicao (historico por cartela,
    // ja que MotoDetranPosicao so guarda a cartela corrente).
    const motoAntes = await prisma.moto.findUnique({ where: { id: motoId }, select: { detranCartelaId: true } });
    const cartelaIdEfetivo = (typeof cartelaId === 'string' ? cartelaId.trim().toUpperCase() : '') || motoAntes?.detranCartelaId || '';

    // Cartela nova (ou trocada) precisa bater com a listagem comprada. A que a moto ja tinha nao e revalidada.
    const cartelaAnterior = String(motoAntes?.detranCartelaId || '').trim().toUpperCase();
    if (cartelaIdEfetivo && cartelaIdEfetivo.toUpperCase() !== cartelaAnterior) {
      const erroCartela = await validarCartelaParaMoto(cartelaIdEfetivo, motoId);
      if (erroCartela) return res.status(400).json({ ok: false, error: erroCartela });
      // Troca antes de qualquer uso: a cartela anterior sem nenhuma posicao gravada sai do historico (volta a ficar disponivel).
      if (cartelaAnterior) {
        await prisma.$executeRaw`
          DELETE FROM "Cartela" c
          WHERE c."motoId" = ${motoId} AND UPPER(c."cartelaId") = ${cartelaAnterior} AND c."ativa" = true
            AND NOT EXISTS (SELECT 1 FROM "CartelaPosicao" cp WHERE cp."cartelaRegistroId" = c."id")
        `;
      }
    }

    let cartelaRegistro: { id: number } | null = null;
    if (cartelaIdEfetivo) {
      // find-or-create via raw SQL (tabela nova — tolera client Prisma local desatualizado).
      const cartelaRows = await prisma.$queryRaw<{ id: number }[]>`
        INSERT INTO "Cartela" ("motoId", "cartelaId", "ativa", "ativadaEm", "createdAt", "updatedAt")
        VALUES (${motoId}, ${cartelaIdEfetivo}, true, now(), now(), now())
        ON CONFLICT ("motoId", "cartelaId") DO UPDATE SET "updatedAt" = "Cartela"."updatedAt"
        RETURNING "id"
      `;
      cartelaRegistro = cartelaRows[0] || null;
    }

    // 1. Agrupa etiquetas por SKU — mesmo SKU pode aparecer em múltiplas posições
    const etiquetasPorSku: Record<string, string[]> = {};
    for (const pos of posicoes) {
      const { idPeca, etiqueta } = pos;
      if (!idPeca) continue;
      const sku = String(idPeca).toUpperCase();
      if (!etiquetasPorSku[sku]) etiquetasPorSku[sku] = [];
      if (etiqueta) etiquetasPorSku[sku].push(etiqueta);
    }

    // 2. Salva cada posição no histórico MotoDetranPosicao
    for (const pos of posicoes) {
      const { posicao, tipo, status, idPeca, etiqueta } = pos;
      if (!posicao || !tipo) continue;

      const ehRemocao = idPeca && !etiqueta;
      await prisma.motoDetranPosicao.upsert({
        where: { motoId_posicao: { motoId, posicao: Number(posicao) } },
        create: {
          motoId, posicao: Number(posicao), tipo,
          status: status || null,
          idPeca: ehRemocao ? null : (idPeca || null),
          etiqueta: etiqueta || null,
        },
        update: {
          tipo, status: status || null,
          idPeca: ehRemocao ? null : (idPeca || null),
          etiqueta: etiqueta || null,
        },
      });

      // Espelha na Cartela desta gravacao — preserva o snapshot mesmo apos trocar de cartela.
      if (cartelaRegistro) {
        const idPecaMirror = ehRemocao ? null : (idPeca || null);
        await prisma.$executeRaw`
          INSERT INTO "CartelaPosicao" ("cartelaRegistroId", "posicao", "tipo", "status", "idPeca", "etiqueta")
          VALUES (${cartelaRegistro.id}, ${Number(posicao)}, ${tipo}, ${status || null}, ${idPecaMirror}, ${etiqueta || null})
          ON CONFLICT ("cartelaRegistroId", "posicao") DO UPDATE SET
            "tipo" = EXCLUDED."tipo",
            "status" = EXCLUDED."status",
            "idPeca" = EXCLUDED."idPeca",
            "etiqueta" = EXCLUDED."etiqueta"
        `;
      }
    }

    // 3. Atualiza Peca e Bling agrupando etiquetas por SKU
    const skusSyncados = new Set<string>();

    for (const pos of posicoes) {
      const { posicao, status, idPeca, etiqueta } = pos;
      if (!idPeca) continue;

      const sku = String(idPeca).toUpperCase();
      const baseSku = sku.replace(/-\d+$/, '');

      // Só processa uma vez por SKU
      if (skusSyncados.has(sku)) continue;
      skusSyncados.add(sku);

      const ehRemocao = !etiqueta;
      const etiquetasCartelaSku = etiquetasPorSku[sku] || [];

      // NUNCA sobrescrever as etiquetas que nao sao desta cartela (ex: etiqueta AVULSA do mesmo SKU).
      // Antes isto gravava so as etiquetas da cartela e a avulsa sumia (Peca, pre-cadastro e Bling).
      // Regra: o campo final = etiquetas desta cartela + tudo que ja existia no SKU e nao pertence a
      // esta cartela (base do prefixo + posicao 001-034) nem esta sendo regravado agora. Na duvida
      // (prefixo desconhecido) preserva — o pior caso e' sobrar uma etiqueta antiga, nunca perder uma.
      const ehDaCartelaAtual = (etq: string) => {
        const s = String(etq || '').trim();
        if (!cartelaIdEfetivo || s.length <= 3) return false;
        const p = Number(s.slice(-3));
        return p >= 1 && p <= 34 && s.slice(0, -3) === cartelaIdEfetivo;
      };
      const mesclarEtiquetas = (existente: string | null | undefined) => {
        const preservadas = String(existente || '')
          .split('/')
          .map((e) => e.trim())
          .filter(Boolean)
          .filter((e) => !etiquetasCartelaSku.includes(e) && !ehDaCartelaAtual(e));
        const finais = [...etiquetasCartelaSku, ...preservadas];
        return finais.length ? finais.join(' / ') : null;
      };

      const pecaAtual = await prisma.peca.findFirst({ where: { idPeca: sku }, select: { detranEtiqueta: true } });
      const novoValorPeca = mesclarEtiquetas(pecaAtual?.detranEtiqueta);

      // Atualiza tabela Peca (cartela + preservadas)
      await prisma.peca.updateMany({
        where: { idPeca: sku },
        data: {
          detranEtiqueta: novoValorPeca,
          detranStatus: novoValorPeca ? (ehRemocao ? undefined : (status || null)) : null,
        },
      });

      // Atualiza CadastroPeca (pré-cadastro) do mesmo jeito
      const cadastroAtual = await prisma.cadastroPeca.findFirst({ where: { idPeca: sku }, select: { detranEtiqueta: true } });
      await prisma.cadastroPeca.updateMany({
        where: { idPeca: sku },
        data: { detranEtiqueta: mesclarEtiquetas(cadastroAtual?.detranEtiqueta) },
      });

      // Sync Bling (uma vez por SKU base)
      if (!skusSyncados.has(baseSku + '_bling')) {
        skusSyncados.add(baseSku + '_bling');
        const blingResult = await syncDetranEtiquetaBling(idPeca);
        resultados.push({ posicao, idPeca, ok: true, blingSync: blingResult.ok, blingError: blingResult.error });
      }
    }

    // Posições sem SKU (Inexistente)
    for (const pos of posicoes) {
      if (!pos.idPeca) {
        resultados.push({ posicao: pos.posicao, ok: true, semSku: true });
      }
    }

    // Salva o ID da cartela na moto se fornecido
    if (typeof cartelaId === 'string') {
      await prisma.moto.update({
        where: { id: motoId },
        data: { detranCartelaId: cartelaId.trim().toUpperCase() || null },
      });
    }

    res.json({ ok: true, resultados, total: posicoes.length });
  } catch (e) { next(e); }
});

// GET /motos/cartelas — lista o historico de cartelas Detran (ativas e inativas) de todas as motos.
motosRouter.get('/cartelas', async (req, res, next) => {
  try {
    const [cartelas, blingCfg] = await Promise.all([
      prisma.$queryRaw<any[]>`
        SELECT
          c."id", c."motoId", c."cartelaId", c."ativa", c."ativadaEm", c."inativadaEm",
          c."motivoInativacao", c."observacao",
          m."marca", m."modelo", m."ano"
        FROM "Cartela" c
        JOIN "Moto" m ON m."id" = c."motoId"
      `,
      prisma.blingConfig.findFirst({ select: { prefixos: true } }),
    ]);

    const prefixos: any[] = Array.isArray(blingCfg?.prefixos) ? (blingCfg!.prefixos as any[]) : [];
    const prefixoPorMoto = new Map<number, string>(
      prefixos.filter((p) => p?.motoId && p?.prefixo).map((p) => [Number(p.motoId), String(p.prefixo).toUpperCase()]),
    );

    const cartelasComPrefixo = cartelas.map((c) => ({ ...c, skuPrefix: prefixoPorMoto.get(c.motoId) || null }));
    cartelasComPrefixo.sort((a, b) => {
      if (a.motoId !== b.motoId) return a.motoId - b.motoId;
      if (a.ativa !== b.ativa) return a.ativa ? -1 : 1;
      return new Date(b.ativadaEm).getTime() - new Date(a.ativadaEm).getTime();
    });

    res.json({ ok: true, total: cartelasComPrefixo.length, cartelas: cartelasComPrefixo });
  } catch (e) { next(e); }
});

// GET /motos/cartelas/:id/posicoes — snapshot das 34 posicoes de UMA cartela especifica
// (ativa ou inativa), com descricao da peca quando o SKU ainda existir.
motosRouter.get('/cartelas/:id/posicoes', async (req, res, next) => {
  try {
    const cartelaRegistroId = Number(req.params.id);
    if (!Number.isFinite(cartelaRegistroId) || cartelaRegistroId <= 0) {
      return res.status(400).json({ ok: false, error: 'id invalido' });
    }
    const posicoes = await prisma.$queryRaw<any[]>`
      SELECT cp."id", cp."posicao", cp."tipo", cp."status", cp."idPeca", cp."etiqueta"
      FROM "CartelaPosicao" cp
      WHERE cp."cartelaRegistroId" = ${cartelaRegistroId}
      ORDER BY cp."posicao" ASC
    `;
    const skus = Array.from(new Set(posicoes.map((p) => p.idPeca).filter(Boolean)));
    const pecas = skus.length
      ? await prisma.peca.findMany({ where: { idPeca: { in: skus } }, select: { idPeca: true, descricao: true } })
      : [];
    const descricaoPorSku = new Map(pecas.map((p) => [p.idPeca, p.descricao]));
    const posicoesComDescricao = posicoes.map((p) => ({ ...p, descricao: p.idPeca ? (descricaoPorSku.get(p.idPeca) || null) : null }));
    res.json({ ok: true, posicoes: posicoesComDescricao });
  } catch (e) { next(e); }
});

// POST /motos/cartelas/:id/inativar — marca uma cartela como inativa (troca fisica, extravio, etc).
motosRouter.post('/cartelas/:id/inativar', requireMotosAction('etiqueta'), async (req, res, next) => {
  try {
    const cartelaRegistroId = Number(req.params.id);
    if (!Number.isFinite(cartelaRegistroId) || cartelaRegistroId <= 0) {
      return res.status(400).json({ ok: false, error: 'id invalido' });
    }
    const motivo = req.body?.motivo ? String(req.body.motivo).trim().slice(0, 500) : null;

    const atualizadas = await prisma.$executeRaw`
      UPDATE "Cartela"
      SET "ativa" = false, "inativadaEm" = now(), "motivoInativacao" = ${motivo}, "updatedAt" = now()
      WHERE "id" = ${cartelaRegistroId} AND "ativa" = true
    `;
    if (!atualizadas) {
      return res.status(400).json({ ok: false, error: 'Cartela nao encontrada ou ja esta inativa' });
    }
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST /motos/fix-temporario/hd03-cartela — TEMPORARIO, remover apos confirmar o resultado.
// Corrige a troca manual de cartela feita direto no cadastro da peca pelo Nelson (moto HD03,
// id 7): "SP22102020192xxx => SP22102020761xxx" digitado como texto solto no campo da peca.
// Mesma logica do script SQL revisado com o Bruno, so que executada via Prisma (a aba Query do
// Railway nao roda scripts multi-statement — sempre quebra com "syntax error near LIMIT").
motosRouter.post('/fix-temporario/hd03-cartela', requireMotosAction('etiqueta'), async (req, res, next) => {
  try {
    const motoId = 7;
    const CARTELA_ANTIGA = 'SP22102020192';
    const CARTELA_NOVA = 'SP22102020761';

    const trocasPosicao: { posicao: number; novo: string }[] = [
      { posicao: 1, novo: 'SP22102020761001' },
      { posicao: 2, novo: 'SP22102020761002' },
      { posicao: 5, novo: 'SP22102020761005' },
      { posicao: 6, novo: 'SP22102020761006' },
      { posicao: 13, novo: 'SP22102020761013' },
      { posicao: 16, novo: 'SP22102020761016' },
      { posicao: 18, novo: 'SP22102020761018' },
      { posicao: 19, novo: 'SP22102020761019' },
      { posicao: 20, novo: 'SP22102020761020' },
      { posicao: 23, novo: 'SP22102020761023' },
      { posicao: 24, novo: 'SP22102020761024' },
      { posicao: 30, novo: 'SP22102020761030' },
      { posicao: 31, novo: 'SP22102020761031' },
    ];
    const trocasPeca: { idPeca: string; novo: string }[] = [
      { idPeca: 'HD03_0003', novo: 'SP22102020761024' },
      { idPeca: 'HD03_0004', novo: 'SP22102020761002' },
      { idPeca: 'HD03_0006', novo: 'SP22102020761020' },
      { idPeca: 'HD03_0017', novo: 'SP22102020761031' },
      { idPeca: 'HD03_0049', novo: 'SP22102020761019' },
      { idPeca: 'HD03_0065', novo: 'SP52302000265526 / SP22102020761023' },
      { idPeca: 'HD03_0068', novo: 'SP22102020761018' },
      { idPeca: 'HD03_0083', novo: 'SP22102020761030' },
      { idPeca: 'HD03_0086', novo: 'SP22102020761016' },
      { idPeca: 'HD03_0099', novo: 'SP22102020761001' },
      { idPeca: 'HD03_0114', novo: 'SP22102020761013' },
      { idPeca: 'HD03_0124', novo: 'SP22102020761006' },
      { idPeca: 'HD03_0137', novo: 'SP22102020761005' },
    ];

    const resultado = await prisma.$transaction(async (tx) => {
      // 0) Snapshot da cartela antiga (com os codigos ainda antigos) e marca como inativa.
      const cartelaAntigaRows = await tx.$queryRaw<{ id: number }[]>`
        INSERT INTO "Cartela" ("motoId", "cartelaId", "ativa", "ativadaEm", "inativadaEm", "motivoInativacao", "createdAt", "updatedAt")
        VALUES (${motoId}, ${CARTELA_ANTIGA}, false, now(), now(), 'Cartela trocada por SP22102020761 (registro retroativo, corrigido apos ajuste manual)', now(), now())
        ON CONFLICT ("motoId", "cartelaId") DO UPDATE SET "ativa" = false, "inativadaEm" = now(), "updatedAt" = now()
        RETURNING "id"
      `;
      const cartelaAntigaId = cartelaAntigaRows[0].id;
      await tx.$executeRaw`
        INSERT INTO "CartelaPosicao" ("cartelaRegistroId", "posicao", "tipo", "status", "idPeca", "etiqueta")
        SELECT ${cartelaAntigaId}, p."posicao", p."tipo", p."status", p."idPeca", p."etiqueta"
        FROM "MotoDetranPosicao" p
        WHERE p."motoId" = ${motoId}
        ON CONFLICT ("cartelaRegistroId", "posicao") DO NOTHING
      `;

      // 1) Corrige as posicoes na cartela corrente da moto.
      for (const t of trocasPosicao) {
        await tx.motoDetranPosicao.updateMany({ where: { motoId, posicao: t.posicao }, data: { etiqueta: t.novo } });
      }

      // 2) Limpa o "X => Y" no cadastro de cada peca.
      for (const p of trocasPeca) {
        await tx.peca.updateMany({ where: { idPeca: p.idPeca }, data: { detranEtiqueta: p.novo } });
      }

      // 3) Atualiza o prefixo da moto.
      await tx.moto.update({ where: { id: motoId }, data: { detranCartelaId: CARTELA_NOVA } });

      // 4) Ativa a cartela nova com o snapshot ja corrigido.
      const cartelaNovaRows = await tx.$queryRaw<{ id: number }[]>`
        INSERT INTO "Cartela" ("motoId", "cartelaId", "ativa", "ativadaEm", "createdAt", "updatedAt")
        VALUES (${motoId}, ${CARTELA_NOVA}, true, now(), now(), now())
        ON CONFLICT ("motoId", "cartelaId") DO UPDATE SET "ativa" = true, "updatedAt" = now()
        RETURNING "id"
      `;
      const cartelaNovaId = cartelaNovaRows[0].id;
      await tx.$executeRaw`
        INSERT INTO "CartelaPosicao" ("cartelaRegistroId", "posicao", "tipo", "status", "idPeca", "etiqueta")
        SELECT ${cartelaNovaId}, p."posicao", p."tipo", p."status", p."idPeca", p."etiqueta"
        FROM "MotoDetranPosicao" p
        WHERE p."motoId" = ${motoId}
        ON CONFLICT ("cartelaRegistroId", "posicao") DO UPDATE SET
          "tipo" = EXCLUDED."tipo", "status" = EXCLUDED."status", "idPeca" = EXCLUDED."idPeca", "etiqueta" = EXCLUDED."etiqueta"
      `;

      return { cartelaAntigaId, cartelaNovaId };
    });

    res.json({ ok: true, resultado });
  } catch (e) { next(e); }
});

// ── Helper: gera buffer PDF do contrato ───────────────────────────────────────
async function gerarPdfContrato(dados: Record<string, any>): Promise<Buffer> {
  const valorExtensoNormalizado = String(dados.valorExtenso || '').trim().replace(/\s+reais$/i, '');
  dados = { ...dados, valorExtenso: valorExtensoNormalizado };

  // Busca dados da empresa automaticamente
  const config = await getConfiguracaoGeral().catch(() => null);
  const empresaRazaoSocial = String(config?.empresaRazaoSocial || dados.razaoSocialComprador || 'ANBParts Comércio de Peças Usadas').trim();
  const empresaCnpj        = String(config?.empresaCnpj        || dados.cnpjComprador        || '').trim();
  const empresaEndereco    = String(config?.empresaEnderecoCompleto || dados.enderecoComprador || '').trim();
  const empresaTelefone    = String(config?.empresaTelefoneWhats || '').trim();
  const detalhesMoto = dados.detalhesMoto && typeof dados.detalhesMoto === 'object' && !Array.isArray(dados.detalhesMoto)
    ? dados.detalhesMoto as Record<string, unknown>
    : {};
  const temDetalhesMoto = Object.values(detalhesMoto).some((value) => String(value ?? '').trim());

  function formatDateBR(value: unknown) {
    const text = String(value || '').trim();
    if (!text) return '';

    const isoDate = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoDate) return `${isoDate[3]}/${isoDate[2]}/${isoDate[1]}`;

    const date = new Date(text);
    if (Number.isNaN(date.getTime())) return text;
    return new Intl.DateTimeFormat('pt-BR', { timeZone: 'UTC' }).format(date);
  }

  function responsavelContrato(value: unknown) {
    const text = String(value || '').toLowerCase();
    if (text === 'comprador') return 'COMPRADOR';
    return 'VENDEDOR';
  }

  function parseCurrencyCents(value: unknown) {
    const text = String(value || '').trim();
    if (!text) return 0;
    const normalized = text.replace(/\s/g, '').replace(/[^\d,.-]/g, '');

    if (normalized.includes(',')) {
      const digits = normalized.replace(/\D/g, '');
      return digits ? Number(digits) : 0;
    }

    if (/^\d{1,3}(\.\d{3})+$/.test(normalized)) {
      return Number(normalized.replace(/\./g, '')) * 100;
    }

    if (/^\d+\.\d{1,2}$/.test(normalized)) {
      return Math.round(Number(normalized) * 100);
    }

    if (/^\d+$/.test(normalized)) {
      return Number(normalized) * 100;
    }

    const digits = text.replace(/\D/g, '');
    if (!digits) return 0;
    return Number(digits);
  }

  function formatCurrencyCents(cents: number) {
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);
  }

  function numeroPorExtenso(value: number): string {
    const unidades = ['', 'um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove'];
    const especiais = ['dez', 'onze', 'doze', 'treze', 'quatorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove'];
    const dezenas = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'];
    const centenas = ['', 'cento', 'duzentos', 'trezentos', 'quatrocentos', 'quinhentos', 'seiscentos', 'setecentos', 'oitocentos', 'novecentos'];

    if (value === 0) return 'zero';
    if (value < 10) return unidades[value];
    if (value < 20) return especiais[value - 10];
    if (value < 100) {
      const dezena = Math.floor(value / 10);
      const unidade = value % 10;
      return unidade ? `${dezenas[dezena]} e ${unidades[unidade]}` : dezenas[dezena];
    }
    if (value === 100) return 'cem';
    if (value < 1000) {
      const centena = Math.floor(value / 100);
      const resto = value % 100;
      return resto ? `${centenas[centena]} e ${numeroPorExtenso(resto)}` : centenas[centena];
    }

    const escalas = [
      { valor: 1000000000, singular: 'bilhão', plural: 'bilhões' },
      { valor: 1000000, singular: 'milhão', plural: 'milhões' },
      { valor: 1000, singular: 'mil', plural: 'mil' },
    ];

    for (const escala of escalas) {
      if (value >= escala.valor) {
        const maior = Math.floor(value / escala.valor);
        const resto = value % escala.valor;
        const maiorTexto = escala.valor === 1000 && maior === 1
          ? escala.singular
          : `${numeroPorExtenso(maior)} ${maior === 1 ? escala.singular : escala.plural}`;
        if (!resto) return maiorTexto;
        return `${maiorTexto} e ${numeroPorExtenso(resto)}`;
      }
    }

    return String(value);
  }

  function valorMoedaPorExtenso(cents: number) {
    const reais = Math.floor(cents / 100);
    const centavos = cents % 100;
    const partes: string[] = [];

    if (reais > 0) partes.push(`${numeroPorExtenso(reais)} ${reais === 1 ? 'real' : 'reais'}`);
    if (centavos > 0) partes.push(`${numeroPorExtenso(centavos)} ${centavos === 1 ? 'centavo' : 'centavos'}`);

    return partes.length ? partes.join(' e ') : 'zero reais';
  }

  function joinListaContrato(items: string[]) {
    if (items.length <= 1) return items[0] || '';
    if (items.length === 2) return `${items[0]} e ${items[1]}`;
    return `${items.slice(0, -1).join(', ')} e ${items[items.length - 1]}`;
  }

  function debitoContrato(label: string, valorKey: string, responsavelKey: string) {
    const valorCents = parseCurrencyCents(dados[valorKey]);
    if (valorCents <= 0) return null;
    const valorFormatado = formatCurrencyCents(valorCents);
    const valorExtenso = valorMoedaPorExtenso(valorCents);
    return {
      label,
      responsavel: responsavelContrato(dados[responsavelKey]),
      valorCents,
      textoItem: `${label} no valor de ${valorFormatado} (${valorExtenso})`,
    };
  }

  function detalheMotoValor(key: string) {
    return String(detalhesMoto[key] ?? '').trim() || '—';
  }

  function parseEnderecoEmpresa(value: string) {
    const source = String(value || '').replace(/\s+/g, ' ').trim();
    const result: Record<string, string> = {};
    if (!source) return result;

    const labels = [
      { key: 'endereco', pattern: /\b(?:end|endereco|endereço)\s*:/i },
      { key: 'bairro', pattern: /\b(?:bairro|bairo)\s*:/i },
      { key: 'cidadeEstado', pattern: /\b(?:cidade\s*\/\s*estado|cidade\s*\/\s*uf|cidade\s+estado|cidade\s+uf)\s*:/i },
      { key: 'cep', pattern: /\bcep\s*:/i },
    ];

    const matches = labels
      .map((label) => {
        const match = source.match(label.pattern);
        return match && typeof match.index === 'number'
          ? { key: label.key, index: match.index, end: match.index + match[0].length }
          : null;
      })
      .filter(Boolean) as Array<{ key: string; index: number; end: number }>;

    if (!matches.length) return { endereco: source };

    matches.sort((a, b) => a.index - b.index);
    const prefix = source.slice(0, matches[0].index).trim();
    if (prefix && matches[0].key !== 'endereco') result.endereco = prefix;

    matches.forEach((match, index) => {
      const nextIndex = matches[index + 1]?.index ?? source.length;
      result[match.key] = source.slice(match.end, nextIndex).trim();
    });

    return result;
  }

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 60, bottom: 60, left: 65, right: 65 },
      info: { Title: 'Contrato de Compra e Venda de Motocicleta', Author: empresaRazaoSocial },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const W    = 595.28 - 130;
    const GRAY = '#555555';
    const LIGHT = '#888888';
    const BLACK = '#111111';
    const BLUE  = '#1a3a6b';
    const LIGHT_HEADER_BG = '#e5e7eb';
    const LIGHT_HEADER_TEXT = '#334155';

    function sectionHeader(text: string) {
      doc.moveDown(0.6);
      doc.rect(65, doc.y, W, 1).fill('#333333');
      doc.moveDown(0.3);
      doc.fontSize(8).font('Helvetica-Bold').fillColor(BLACK).text(text.toUpperCase(), { characterSpacing: 0.8 });
      doc.moveDown(0.4);
      doc.font('Helvetica').fillColor(GRAY).fontSize(10);
    }

    function field(label: string, value: string) {
      doc.fontSize(9).font('Helvetica-Bold').fillColor(GRAY).text(`${label}: `, { continued: true });
      doc.fontSize(9).font('Helvetica').fillColor(BLACK).text(value || '—');
    }

    function renderLocalDataDireita() {
      doc.fontSize(9).font('Helvetica').fillColor(BLACK)
        .text(dados.localData || localDataContratoAtual(), 65, doc.y, { width: W, align: 'right' });
    }

    function clauseTitle(num: string, title: string) {
      doc.moveDown(0.5);
      doc.fontSize(9).font('Helvetica-Bold').fillColor(BLACK).text(`CLÁUSULA ${num}ª — ${title}`);
      doc.moveDown(0.2);
      doc.font('Helvetica').fillColor(GRAY).fontSize(9);
    }

    function paragraph(text: string) {
      doc.fontSize(9).font('Helvetica').fillColor(GRAY).text(text, { align: 'justify', lineGap: 2 });
      doc.moveDown(0.3);
    }

    function ensureSpace(height = 24) {
      if (doc.y + height > 760) {
        doc.addPage();
        doc.x = 65;
        doc.y = 60;
      }
    }

    function renderTabelaIdentificacaoVeiculo(layout: 'duplo' | 'simples' = 'duplo') {
      const camposVeiculo = [
        ['Marca / Modelo', dados.marcaModelo || '—'],
        ['Ano fab. / modelo', `${dados.anoFabricacao || '—'} / ${dados.anoModelo || '—'}`],
        ['Cor', dados.cor || '—'],
        ['Categoria', dados.categoria || '—'],
        ['Placa', dados.placa || '—'],
        ['Combustível', dados.combustivel || '—'],
        ['Chassi (VIN)', dados.chassi || '—'],
        ['Número do Motor', dados.motor || '—'],
        ['RENAVAM', dados.renavam || '—'],
        ['Estado geral', dados.estadoGeral || '—'],
      ];
      const tHeaders = layout === 'simples' ? ['Campo', 'Informação'] : ['Campo', 'Informação', 'Campo', 'Informação'];
      const tRows = layout === 'simples'
        ? camposVeiculo
        : [
          [...camposVeiculo[0], ...camposVeiculo[1]],
          [...camposVeiculo[2], ...camposVeiculo[3]],
          [...camposVeiculo[4], ...camposVeiculo[5]],
          [...camposVeiculo[6], ...camposVeiculo[7]],
          [...camposVeiculo[8], ...camposVeiculo[9]],
        ];
      const tColW = layout === 'simples' ? [150, W - 150] : [80, W / 2 - 80, 80, W / 2 - 80];
      let tY = doc.y;
      doc.rect(65, tY, W, 16).fill(LIGHT_HEADER_BG);
      let cx = 65;
      tHeaders.forEach((h, i) => {
        doc.fontSize(7.5).font('Helvetica-Bold').fillColor(LIGHT_HEADER_TEXT).text(h.toUpperCase(), cx + 4, tY + 4, { width: tColW[i], lineBreak: false });
        cx += tColW[i];
      });
      tY += 16;
      tRows.forEach((row, ri) => {
        const rowH = 14;
        doc.rect(65, tY, W, rowH).fill(ri % 2 === 0 ? '#f7f7f7' : '#ffffff');
        cx = 65;
        row.forEach((cell, ci) => {
          doc.fontSize(8).font(ci % 2 === 0 ? 'Helvetica-Bold' : 'Helvetica').fillColor(ci % 2 === 0 ? GRAY : BLACK).text(cell, cx + 4, tY + 3, { width: tColW[ci] - 6, lineBreak: false });
          cx += tColW[ci];
        });
        tY += rowH;
      });
      doc.y = tY + 6;
      doc.x = 65;
    }

    function renderAnexoDetalhesMoto() {
      if (!temDetalhesMoto) return;

      const grupoPorNome = (nome: string) => CONTRATO_DETALHES_MOTO_CATEGORIAS.find((grupo) => grupo.categoria === nome);
      const cardGap = 12;
      const cardW = (W - cardGap) / 2;
      const headerH = 15;
      const rowH = 13;
      const pad = 6;

      function truncateText(value: string, max: number) {
        const text = String(value || '');
        return text.length > max ? `${text.slice(0, max - 1)}...` : text;
      }

      function cardItems(grupo: any) {
        return (grupo?.itens || []).filter((item: any) => item.key !== 'avariasBarulhos');
      }

      function cardHeight(grupo: any, columns = 1) {
        const rows = Math.ceil(cardItems(grupo).length / columns);
        return headerH + (pad * 2) + (rows * rowH);
      }

      function renderDetalhesCard(grupo: any, x: number, y: number, width: number, columns = 1, targetHeight?: number) {
        if (!grupo) return 0;

        const itens = cardItems(grupo);
        const height = targetHeight || cardHeight(grupo, columns);
        const innerW = width - (pad * 2);
        const colGap = columns > 1 ? 10 : 0;
        const colW = (innerW - (colGap * (columns - 1))) / columns;
        const rows = Math.ceil(itens.length / columns);

        doc.rect(x, y, width, height).fill('#ffffff').stroke('#cbd5e1');
        doc.rect(x, y, width, headerH).fill(LIGHT_HEADER_BG);
        doc.fontSize(7.5).font('Helvetica-Bold').fillColor(LIGHT_HEADER_TEXT).text(grupo.categoria.toUpperCase(), x + 6, y + 4, { width: width - 12, lineBreak: false });

        itens.forEach((item: any, index: number) => {
          const col = Math.floor(index / rows);
          const row = index % rows;
          const rowX = x + pad + (col * (colW + colGap));
          const rowY = y + headerH + pad + (row * rowH);
          const labelW = columns > 1 ? colW * 0.62 : colW * 0.64;
          const valueW = colW - labelW - 4;
          const labelMax = columns > 1 ? 24 : 32;

          doc.rect(rowX, rowY - 1, colW, rowH).fill(row % 2 === 0 ? '#f8fafc' : '#ffffff');
          doc.fontSize(7.2).font('Helvetica-Bold').fillColor(GRAY).text(truncateText(item.label, labelMax), rowX + 3, rowY + 2, { width: labelW, lineBreak: false });
          doc.fontSize(7.2).font('Helvetica').fillColor(BLACK).text(truncateText(detalheMotoValor(item.key), columns > 1 ? 18 : 20), rowX + labelW + 4, rowY + 2, { width: valueW, lineBreak: false });
        });

        return height;
      }

      function renderObservacoesDetalhes() {
        const observacoes = String(detalhesMoto.avariasBarulhos ?? '').trim();
        if (!observacoes) return;

        doc.fontSize(8).font('Helvetica').fillColor(BLACK);
        const bodyH = Math.max(30, doc.heightOfString(observacoes, { width: W - 14, lineGap: 2 }) + 12);
        const height = headerH + bodyH;
        ensureSpace(height + 10);

        const y = doc.y;
        doc.rect(65, y, W, height).fill('#ffffff').stroke('#cbd5e1');
        doc.rect(65, y, W, headerH).fill(LIGHT_HEADER_BG);
        doc.fontSize(7.5).font('Helvetica-Bold').fillColor(LIGHT_HEADER_TEXT).text('OBSERVAÇÕES', 71, y + 4, { width: W - 12, lineBreak: false });
        doc.fontSize(8).font('Helvetica').fillColor(BLACK).text(observacoes, 71, y + headerH + 7, { width: W - 12, lineGap: 2 });
        doc.y = y + height + 10;
        doc.x = 65;
      }

      function renderAssinaturasAnexo() {
        ensureSpace(84);
        doc.moveDown(0.3);
        renderLocalDataDireita();
        doc.moveDown(1.4);

        const sigY = doc.y;
        const halfW = W / 2 - 15;
        const compX = 65 + halfW + 30;

        doc.rect(65, sigY + 20, halfW, 0.7).fill('#333333');
        doc.fontSize(8.5).font('Helvetica-Bold').fillColor(BLACK).text('VENDEDOR(A)', 65, sigY + 26, { width: halfW, align: 'center' });
        doc.fontSize(8).font('Helvetica').fillColor(GRAY).text(`Nome: ${dados.nomeVendedor || '________________________________'}`, 65, sigY + 38, { width: halfW, align: 'center' });
        doc.fontSize(8).font('Helvetica').fillColor(GRAY).text(`CPF: ${dados.cpfVendedor || '________________________'}`, 65, sigY + 50, { width: halfW, align: 'center' });

        doc.rect(compX, sigY + 20, halfW, 0.7).fill('#333333');
        doc.fontSize(8.5).font('Helvetica-Bold').fillColor(BLACK).text(`COMPRADOR — ${empresaRazaoSocial}`, compX, sigY + 26, { width: halfW, align: 'center' });
        doc.fontSize(8).font('Helvetica').fillColor(GRAY).text(`Representante: ${dados.nomeRepresentante || '____________________'}`, compX, sigY + 38, { width: halfW, align: 'center' });
        doc.fontSize(8).font('Helvetica').fillColor(GRAY).text(`CPF: ${dados.cpfRepresentante || '________________________'}`, compX, sigY + 50, { width: halfW, align: 'center' });

        doc.y = sigY + 70;
        doc.x = 65;
      }

      function renderParDetalhes(esquerda: string, direita: string) {
        const left = grupoPorNome(esquerda);
        const right = grupoPorNome(direita);
        if (!left || !right) return;
        const height = Math.max(cardHeight(left), cardHeight(right));
        ensureSpace(height + 10);
        const y = doc.y;
        renderDetalhesCard(left, 65, y, cardW, 1, height);
        renderDetalhesCard(right, 65 + cardW + cardGap, y, cardW, 1, height);
        doc.y = y + height + 10;
        doc.x = 65;
      }

      doc.addPage();
      doc.x = 65;
      doc.y = 60;
      doc.fontSize(13).font('Helvetica-Bold').fillColor(BLUE).text('ANEXO I — DETALHES DA MOTO', { align: 'center' });
      doc.moveDown(0.5);
      paragraph('Este anexo integra o presente contrato e registra a vistoria realizada pelas partes sobre os principais componentes da motocicleta, conforme informações preenchidas no ato da contratação.');
      renderTabelaIdentificacaoVeiculo('simples');
      doc.moveDown(0.3);

      renderParDetalhes('Roda', 'Suspensão');
      renderParDetalhes('Dianteira', 'Traseira');
      renderParDetalhes('Lado Direito', 'Lado Esquerdo');

      doc.addPage();
      doc.x = 65;
      doc.y = 60;

      const geral = grupoPorNome('Geral');
      if (geral) {
        const height = cardHeight(geral, 2);
        ensureSpace(height + 10);
        const y = doc.y;
        renderDetalhesCard(geral, 65, y, W, 2, height);
        doc.y = y + height + 10;
        doc.x = 65;
      }

      renderObservacoesDetalhes();
      renderAssinaturasAnexo();
    }

    // ── Cabeçalho ──────────────────────────────────────────────────────────────
    doc.fontSize(14).font('Helvetica-Bold').fillColor(BLUE)
      .text('CONTRATO PARTICULAR DE COMPRA E VENDA DE MOTOCICLETA', { align: 'center' });
    doc.moveDown(0.4);
    doc.rect(65, doc.y, W, 1.5).fill(BLUE);
    doc.moveDown(0.6);

    doc.fontSize(9).font('Helvetica').fillColor(GRAY)
      .text(
        'Pelo presente instrumento particular, celebrado nos termos do Código Civil Brasileiro (Lei nº 10.406/2002), ' +
        'as partes abaixo qualificadas, reconhecendo-se mutuamente capazes e livres para contratar, ajustam a ' +
        'compra e venda da motocicleta descrita neste instrumento, nas condições a seguir estipuladas.',
        { align: 'justify', lineGap: 2 }
      );
    doc.moveDown(0.5);

    // ── Parte I: Vendedor ──────────────────────────────────────────────────────
    sectionHeader('PARTE I — IDENTIFICAÇÃO DO VENDEDOR');
    const colW = W / 2 - 10;
    const col2x = 65 + W / 2 + 10;
    let startY = doc.y;

    doc.x = 65; doc.y = startY;
    doc.fontSize(9).font('Helvetica-Bold').fillColor(GRAY).text('Nome completo: ', { continued: true }).font('Helvetica').fillColor(BLACK).text(dados.nomeVendedor || '—', { width: colW });
    doc.x = 65;
    doc.fontSize(9).font('Helvetica-Bold').fillColor(GRAY).text('CPF: ', { continued: true }).font('Helvetica').fillColor(BLACK).text(dados.cpfVendedor || '—', { width: colW });
    doc.x = 65;
    doc.fontSize(9).font('Helvetica-Bold').fillColor(GRAY).text('RG / Órgão emissor: ', { continued: true }).font('Helvetica').fillColor(BLACK).text(`${dados.rgVendedor || '—'} / ${dados.orgaoEmissor || '—'}`, { width: colW });
    doc.x = 65;
    doc.fontSize(9).font('Helvetica-Bold').fillColor(GRAY).text('Data de nascimento: ', { continued: true }).font('Helvetica').fillColor(BLACK).text(formatDateBR(dados.nascimentoVendedor) || '—', { width: colW });
    doc.x = 65;
    doc.fontSize(9).font('Helvetica-Bold').fillColor(GRAY).text('Estado civil: ', { continued: true }).font('Helvetica').fillColor(BLACK).text(dados.estadoCivil || '—', { width: colW });
    const col1EndY = doc.y;

    doc.x = col2x; doc.y = startY;

    doc.x = 65;
    doc.y = Math.max(col1EndY, doc.y) + 4;
    field('Endereço', dados.enderecoVendedor || '—');
    field('Bairro', dados.bairroVendedor || '—');
    field('CEP', dados.cepVendedor || '—');
    field('Cidade / UF', dados.cidadeUfVendedor || '—');
    field('Profissão', dados.profissao || '—');
    field('Telefone', dados.telefone || '—');
    field('E-mail', dados.email || '—');

    // ── Parte II: Comprador (dados da empresa) ─────────────────────────────────
    sectionHeader('PARTE II — IDENTIFICAÇÃO DO COMPRADOR');
    const enderecoEmpresa = parseEnderecoEmpresa(empresaEndereco);
    field('Razão Social', empresaRazaoSocial);
    field('CNPJ', empresaCnpj || '—');
    field('Endereço', enderecoEmpresa.endereco || empresaEndereco || '—');
    if (enderecoEmpresa.bairro) field('Bairro', enderecoEmpresa.bairro);
    if (enderecoEmpresa.cidadeEstado) field('Cidade/Estado', enderecoEmpresa.cidadeEstado);
    if (enderecoEmpresa.cep) field('CEP', enderecoEmpresa.cep);
    if (empresaTelefone) field('Telefone / WhatsApp', empresaTelefone);
    field('Representado por', dados.nomeRepresentante || '—');
    if (dados.cpfRepresentante) field('CPF do representante', dados.cpfRepresentante);

    // ── Parte III: Veículo ─────────────────────────────────────────────────────
    sectionHeader('PARTE III — IDENTIFICAÇÃO DO VEÍCULO');
    renderTabelaIdentificacaoVeiculo();

    if (temDetalhesMoto) {
      doc.fontSize(8.5).font('Helvetica').fillColor(GRAY).text('O Anexo I — Detalhes da Moto deste instrumento foi preenchido em conjunto pelo VENDEDOR e pelo COMPRADOR. Ambas as partes declaram estar plenamente de acordo com o detalhamento registrado, reconhecendo-o como fiel representação do estado real do bem.', { align: 'justify', lineGap: 2 });
    }

    // ── Parte IV: Cláusulas ────────────────────────────────────────────────────
    sectionHeader('PARTE IV — CLÁUSULAS E CONDIÇÕES');

    clauseTitle('1', 'DO OBJETO E FINALIDADE DA AQUISIÇÃO');
    paragraph('O presente contrato tem por objeto a compra e venda da motocicleta descrita na Parte III, que o VENDEDOR declara ser de sua legítima propriedade. O VENDEDOR tem plena ciência de que a motocicleta ora alienada destina-se ao desmonte e comercialização de suas peças e componentes pelo COMPRADOR, concordando expressamente com tal finalidade.');

    clauseTitle('2', 'DO PREÇO, NEGOCIAÇÃO E FORMA DE PAGAMENTO');
    paragraph('O preço da motocicleta foi livremente negociado entre as partes, com pleno conhecimento e concordância do VENDEDOR, sem qualquer pressão, coação ou estado de necessidade que o obrigasse a aceitar condições desfavoráveis.');
    const valorTexto = dados.valorReais
      ? `O VENDEDOR vende a motocicleta pelo valor de R$ ${dados.valorReais}${dados.valorExtenso ? ` (${dados.valorExtenso} reais)` : ''}, pago pelo COMPRADOR na seguinte forma: ${dados.formaPagamento || '—'}${dados.dadosPagamento ? ` — ${dados.dadosPagamento}` : ''}.`
      : 'O VENDEDOR vende a motocicleta pelo valor acordado entre as partes, pago conforme forma de pagamento combinada.';
    paragraph(valorTexto);
    paragraph('O VENDEDOR declara que o valor acima é justo e condizente com o estado e condições do veículo, dando ao COMPRADOR plena e irrevogável quitação após o recebimento, nada mais tendo a reclamar a qualquer título sobre este negócio.');

    clauseTitle('3', 'DA LEGITIMIDADE, TITULARIDADE E BOA-FÉ');
    paragraph('Nos termos do Código Civil Brasileiro, as partes obrigam-se a agir com boa-fé, lealdade e transparência. Em cumprimento a este princípio, o VENDEDOR declara expressamente:');
    ['a) Que é o legítimo proprietário e possuidor do veículo, com plenos poderes para aliená-lo, inexistindo qualquer impedimento legal, judicial ou contratual que impeça esta venda;',
     'b) Que o veículo não se encontra dado em garantia, penhorado, arrestado, sequestrado, gravado com alienação fiduciária, reserva de domínio, usufruto, ou qualquer outro ônus real ou pessoal;',
     'c) Que o veículo não é produto de crime, furto, roubo, receptação ou qualquer atividade ilícita, assumindo total e exclusiva responsabilidade penal e civil — incluindo perda do valor recebido e indenização por danos — caso tal situação se configure;',
     'd) Que não há ação judicial, inquérito policial ou procedimento administrativo em curso que recaia sobre o veículo e que possa prejudicar o COMPRADOR.'
    ].forEach((item) => { doc.fontSize(9).font('Helvetica').fillColor(GRAY).text(item, { align: 'justify', lineGap: 2, indent: 10 }); doc.moveDown(0.2); });
    doc.moveDown(0.2);

    clauseTitle('4', 'DO ESTADO DO VEÍCULO');
    paragraph('O COMPRADOR é empresa especializada em avaliação, aquisição e desmonte de motocicletas, tendo realizado vistoria técnica do veículo previamente à assinatura deste instrumento. A aquisição se dá no estado em que o veículo se encontra, conforme descrito na Parte III e confirmado pelo VENDEDOR. Não há garantia pós-venda sobre o estado geral do bem, dado que: (i) o preço foi negociado com pleno conhecimento das condições do veículo; e (ii) a destinação é o desmonte, e não a revenda do veículo inteiro. O VENDEDOR declara ter informado ao COMPRADOR, de boa-fé, todos os vícios, defeitos e limitações do veículo de que tinha conhecimento, não havendo omissão dolosa de sua parte.');

    clauseTitle('5', 'DOS DÉBITOS E ENCARGOS ANTERIORES');
    const debitosInformados = [
      debitoContrato('IPVA', 'debitoIpvaValor', 'debitoIpvaResponsavel'),
      debitoContrato('licenciamento', 'debitoLicenciamentoValor', 'debitoLicenciamentoResponsavel'),
      debitoContrato('multas de trânsito', 'debitoMultasValor', 'debitoMultasResponsavel'),
    ].filter(Boolean) as Array<NonNullable<ReturnType<typeof debitoContrato>>>;
    const vendedorDeclaraSemDebitos = dados.debitosDeclaracao === 'sem_debitos' || debitosInformados.length === 0;
    if (vendedorDeclaraSemDebitos) {
      paragraph('O VENDEDOR declara, sob sua responsabilidade civil e criminal, que até a data de assinatura deste contrato não existem débitos, encargos, restrições financeiras ou pendências incidentes sobre o veículo, incluindo, mas não se limitando a IPVA, licenciamento, multas de trânsito, taxas de DETRAN, gravames, alienação fiduciária, bloqueios administrativos ou judiciais e quaisquer cobranças de natureza anterior à presente venda.');
    } else {
      const debitosPorResponsavel = debitosInformados.reduce<Record<string, { labels: string[]; totalCents: number }>>((acc, debito) => {
        if (!acc[debito.responsavel]) acc[debito.responsavel] = { labels: [], totalCents: 0 };
        acc[debito.responsavel].labels.push(debito.label);
        acc[debito.responsavel].totalCents += debito.valorCents;
        return acc;
      }, {});

      const responsabilidades = Object.entries(debitosPorResponsavel).map(([responsavel, grupo]) => (
        `o pagamento referente a ${joinListaContrato(grupo.labels)} será de responsabilidade do ${responsavel}, totalizando ${formatCurrencyCents(grupo.totalCents)} (${valorMoedaPorExtenso(grupo.totalCents)})`
      ));

      paragraph(`As partes declaram ciência dos seguintes débitos e encargos identificados até a data de assinatura deste contrato: ${debitosInformados.map((debito) => debito.textoItem).join(', ')}.`);
      paragraph(`As partes acordam que ${joinListaContrato(responsabilidades)}.`);
    }
    paragraph('Todo e qualquer débito, encargo, multa, taxa, gravame, restrição, cobrança ou obrigação anterior à data deste contrato que não tenha sido descrito na cláusula acima permanecerá sob responsabilidade exclusiva do VENDEDOR.');
    paragraph('Caso qualquer débito anterior à data deste contrato venha a ser exigido do COMPRADOR, o VENDEDOR deverá ressarci-lo integralmente, inclusive quanto a principal, custas, despesas administrativas ou judiciais, acrescido de correção monetária pelo IPCA, juros de 1% ao mês e honorários advocatícios de 20%.');

    clauseTitle('6', 'DA GARANTIA CONTRA EVICÇÃO');
    paragraph('O VENDEDOR responde pela evicção do bem, nos termos do Código Civil Brasileiro, obrigando-se a indenizar o COMPRADOR de todas as perdas e danos — incluindo o valor pago, lucros cessantes, custas judiciais e honorários advocatícios — caso o veículo seja reivindicado por terceiros com fundamento em direito anterior à data deste contrato.');

    clauseTitle('7', 'DA AUSÊNCIA DE FRAUDE CONTRA CREDORES');
    paragraph('O VENDEDOR declara, nos termos do Código Civil Brasileiro, que esta alienação não constitui fraude contra credores nem fraude à execução, não se encontrando em estado de insolvência, e que após a venda remanescem bens suficientes para solver suas obrigações. Caso esta declaração se revele falsa, o VENDEDOR responderá por perdas e danos integrais perante o COMPRADOR.');

    clauseTitle('8', 'DA TRANSFERÊNCIA DE RESPONSABILIDADE');
    paragraph('A responsabilidade civil, administrativa e criminal sobre o veículo é transferida ao COMPRADOR a partir da data de assinatura deste instrumento. O VENDEDOR se compromete a comunicar a venda ao DETRAN no prazo legal de 30 (trinta) dias, isentando-se de responsabilidades por infrações cometidas após esta data. Em caso de descumprimento, o VENDEDOR ressarcirá o COMPRADOR de quaisquer débitos decorrentes de multas ou penalidades geradas no período.');

    const docsLabels: Record<string, string> = { crlv: 'CRLV', dut: 'CRV / DUT assinado', chave: 'Chave(s)', nf: 'NF de aquisição anterior', manual: 'Manual' };
    const docsEntregues: string[] = Array.isArray(dados.docsEntregues) ? dados.docsEntregues : [];
    const docsTexto = docsEntregues.length ? docsEntregues.map((d) => docsLabels[d] || d).join(', ') : '—';
    clauseTitle('9', 'DA DOCUMENTAÇÃO ENTREGUE');
    paragraph(`O VENDEDOR entrega ao COMPRADOR, neste ato, os seguintes documentos: ${docsTexto}. A entrega dos documentos é condição essencial para a eficácia deste contrato.`);

    clauseTitle('10', 'DA CAPACIDADE CIVIL E VALIDADE DO NEGÓCIO');
    paragraph('As partes declaram, nos termos do Código Civil Brasileiro, que este negócio jurídico atende a todos os requisitos de validade: (i) agentes capazes; (ii) objeto lícito, possível e determinado; (iii) forma não defesa em lei. O VENDEDOR declara ser maior de 18 anos, civilmente capaz, e que não age sob coação, dolo, erro ou estado de perigo que pudesse viciar sua manifestação de vontade.');

    clauseTitle('11', 'DA QUITAÇÃO');
    paragraph('Com o recebimento do valor descrito na Cláusula 2ª, o VENDEDOR dá ao COMPRADOR plena, geral e irrevogável quitação sobre o veículo ora transacionado, declarando nada mais ter a reclamar a qualquer título, seja judicial ou extrajudicialmente.');

    clauseTitle('12', 'DO FORO');
    paragraph('As partes elegem o foro da Comarca de Jundiaí / SP para dirimir quaisquer controvérsias oriundas deste contrato, com renúncia expressa a qualquer outro, por mais privilegiado que seja, nos termos do Código de Processo Civil (Lei nº 13.105/2015).');

    // ── Parte V: Assinaturas ───────────────────────────────────────────────────
    sectionHeader('PARTE V — LOCAL, DATA E ASSINATURAS');
    doc.fontSize(9).font('Helvetica').fillColor(GRAY)
      .text('Por estarem assim justos e contratados, as partes assinam o presente instrumento em ', { continued: true })
      .font('Helvetica-Bold').fillColor(BLACK).text('2 (duas) vias de igual teor e forma', { continued: true })
      .font('Helvetica').fillColor(GRAY).text(', na presença das testemunhas abaixo.');
    doc.moveDown(0.6);

    renderLocalDataDireita();
    doc.moveDown(2.2);

    const sigY = doc.y;
    const halfW = W / 2 - 15;
    const compX = 65 + halfW + 30;

    doc.rect(65, sigY + 20, halfW, 0.7).fill('#333333');
    doc.fontSize(8.5).font('Helvetica-Bold').fillColor(BLACK).text('VENDEDOR(A)', 65, sigY + 26, { width: halfW, align: 'center' });
    doc.fontSize(8).font('Helvetica').fillColor(GRAY).text(`Nome: ${dados.nomeVendedor || '________________________________'}`, 65, sigY + 38, { width: halfW, align: 'center' });
    doc.fontSize(8).font('Helvetica').fillColor(GRAY).text(`CPF: ${dados.cpfVendedor || '________________________'}`, 65, sigY + 50, { width: halfW, align: 'center' });

    doc.rect(compX, sigY + 20, halfW, 0.7).fill('#333333');
    doc.fontSize(8.5).font('Helvetica-Bold').fillColor(BLACK).text(`COMPRADOR — ${empresaRazaoSocial}`, compX, sigY + 26, { width: halfW, align: 'center' });
    doc.fontSize(8).font('Helvetica').fillColor(GRAY).text(`Representante: ${dados.nomeRepresentante || '____________________'}`, compX, sigY + 38, { width: halfW, align: 'center' });
    doc.fontSize(8).font('Helvetica').fillColor(GRAY).text(`CPF: ${dados.cpfRepresentante || '________________________'}`, compX, sigY + 50, { width: halfW, align: 'center' });
    doc.y = sigY + 68; doc.moveDown(0.8);

    doc.fontSize(8.5).font('Helvetica-Bold').fillColor(BLACK).text('TESTEMUNHAS');
    doc.moveDown(0.3);
    const testY = doc.y;
    doc.rect(65, testY + 20, halfW, 0.7).fill('#aaaaaa');
    doc.fontSize(8.5).font('Helvetica').fillColor(GRAY).text('Testemunha 1', 65, testY + 26, { width: halfW, align: 'center' });
    doc.fontSize(8).font('Helvetica').fillColor(GRAY).text('Nome: ________________________________', 65, testY + 38, { width: halfW, align: 'center' });
    doc.fontSize(8).font('Helvetica').fillColor(GRAY).text('CPF: ________________________', 65, testY + 50, { width: halfW, align: 'center' });
    doc.rect(compX, testY + 20, halfW, 0.7).fill('#aaaaaa');
    doc.fontSize(8.5).font('Helvetica').fillColor(GRAY).text('Testemunha 2', compX, testY + 26, { width: halfW, align: 'center' });
    doc.fontSize(8).font('Helvetica').fillColor(GRAY).text('Nome: ________________________________', compX, testY + 38, { width: halfW, align: 'center' });
    doc.fontSize(8).font('Helvetica').fillColor(GRAY).text('CPF: ________________________', compX, testY + 50, { width: halfW, align: 'center' });
    doc.y = testY + 70; doc.moveDown(0.6);

    renderAnexoDetalhesMoto();

    doc.end();
  });
}

function slugArquivoContrato(value: unknown, fallback: string) {
  const slug = String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || fallback;
}

function dataArquivoContrato(value: unknown) {
  const text = String(value ?? '').trim();
  const meses: Record<string, string> = {
    janeiro: '01', fevereiro: '02', marco: '03', março: '03', abril: '04', maio: '05', junho: '06',
    julho: '07', agosto: '08', setembro: '09', outubro: '10', novembro: '11', dezembro: '12',
  };

  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

  const br = text.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (br) return `${br[3]}-${br[2].padStart(2, '0')}-${br[1].padStart(2, '0')}`;

  const extenso = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/(\d{1,2})\s+de\s+([a-z]+)\s+de\s+(\d{4})/);
  if (extenso) return `${extenso[3]}-${(meses[extenso[2]] || '00')}-${extenso[1].padStart(2, '0')}`;

  const date = new Date(text || Date.now());
  if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
  return new Date().toISOString().slice(0, 10);
}

function localDataContratoAtual() {
  const meses = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const partes = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: 'numeric', year: 'numeric' }).formatToParts(new Date());
  const dia = partes.find((parte) => parte.type === 'day')?.value || '01';
  const mes = Math.max(0, Number(partes.find((parte) => parte.type === 'month')?.value || '1') - 1);
  const ano = partes.find((parte) => parte.type === 'year')?.value || String(new Date().getFullYear());
  return `Jundiaí/SP - ${dia} de ${meses[mes] || 'janeiro'} de ${ano}`;
}

function nomeArquivoContratoPdf(dados: Record<string, any>, numeroContrato: unknown, dataCriacao?: unknown) {
  const numero = slugArquivoContrato(numeroContrato ?? 'novo', 'novo');
  const cliente = slugArquivoContrato(dados?.nomeVendedor, 'cliente');
  const moto = slugArquivoContrato(dados?.marcaModelo, 'moto');
  const data = dataArquivoContrato(dados?.localData || dataCriacao || Date.now());
  return `contrato-${numero}-${cliente}-${moto}-${data}.pdf`;
}

// ── CRUD Contratos ────────────────────────────────────────────────────────────

// Listar contratos
motosRouter.get('/contratos', requireMotosAction('contratos'), async (_req, res, next) => {
  try {
    const contratos = await prisma.contrato.findMany({
      orderBy: { criadoEm: 'desc' },
      select: { id: true, titulo: true, dados: true, criadoEm: true, atualizadoEm: true },
    });
    let assinados = new Map<number, { nome: string | null; enviadoEm: Date }>();
    try {
      await garantirTabelaContratoAssinado();
      const rows = await prisma.$queryRawUnsafe<Array<{ contratoId: number; nome: string | null; enviadoEm: Date }>>(`SELECT "contratoId","nome","enviadoEm" FROM "ContratoAssinado"`);
      assinados = new Map(rows.map((r) => [Number(r.contratoId), { nome: r.nome, enviadoEm: r.enviadoEm }]));
    } catch { /* sem a tabela: lista sem o marcador de assinado */ }
    res.json({ ok: true, contratos: contratos.map((c) => ({ ...c, assinadoEm: assinados.get(c.id)?.enviadoEm || null, assinadoNome: assinados.get(c.id)?.nome || null })) });
  } catch (e) { next(e); }
});

// Buscar um contrato
motosRouter.get('/contratos/:id', requireMotosAction('contratos'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const contrato = await prisma.contrato.findUnique({ where: { id } });
    if (!contrato) { res.status(404).json({ error: 'Contrato não encontrado' }); return; }
    res.json({ ok: true, contrato });
  } catch (e) { next(e); }
});

// Criar contrato
motosRouter.post('/contratos', requireMotosAction('contratos'), async (req, res, next) => {
  try {
    const dados = req.body?.dados || req.body || {};
    const titulo = req.body?.titulo || `Contrato - ${dados.nomeVendedor || 'Sem nome'} - ${dados.marcaModelo || 'Sem moto'}`;
    const contrato = await prisma.contrato.create({ data: { titulo, dados } });
    res.json({ ok: true, contrato });
  } catch (e) { next(e); }
});

// Atualizar contrato
motosRouter.put('/contratos/:id', requireMotosAction('contratos'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const dados = req.body?.dados || req.body || {};
    const titulo = req.body?.titulo || `Contrato - ${dados.nomeVendedor || 'Sem nome'} - ${dados.marcaModelo || 'Sem moto'}`;
    const contrato = await prisma.contrato.update({ where: { id }, data: { titulo, dados } });
    res.json({ ok: true, contrato });
  } catch (e) { next(e); }
});

// Contrato ASSINADO (PDF escaneado/assinado, importado pelo usuario). Fica numa tabela propria (criada sob demanda)
// pra nao pesar a listagem de contratos: a lista so le nome/data, o arquivo so e lido ao abrir.
let tabelaContratoAssinadoPronta: Promise<void> | null = null;
function garantirTabelaContratoAssinado(): Promise<void> {
  if (!tabelaContratoAssinadoPronta) {
    tabelaContratoAssinadoPronta = prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "ContratoAssinado" (
      "contratoId" INTEGER PRIMARY KEY, "nome" TEXT, "arquivo" TEXT NOT NULL, "enviadoEm" TIMESTAMP NOT NULL DEFAULT now())`)
      .then(() => undefined)
      .catch((e) => { tabelaContratoAssinadoPronta = null; throw e; });
  }
  return tabelaContratoAssinadoPronta;
}

const PREFIXO_PDF_DATA_URL = /^data:application\/pdf;base64,/i;

// Importar (ou trocar) o PDF assinado de um contrato
motosRouter.post('/contratos/:id/assinado', requireMotosAction('contratos'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const contrato = await prisma.contrato.findUnique({ where: { id }, select: { id: true } });
    if (!contrato) { res.status(404).json({ ok: false, error: 'Contrato não encontrado' }); return; }
    const arquivo = String(req.body?.arquivo || '');
    const nome = String(req.body?.nome || '').trim().slice(0, 200) || `contrato-${id}-assinado.pdf`;
    if (!PREFIXO_PDF_DATA_URL.test(arquivo)) { res.status(400).json({ ok: false, error: 'Envie um arquivo PDF.' }); return; }
    if (arquivo.length > 28 * 1024 * 1024) { res.status(413).json({ ok: false, error: 'PDF muito grande (limite de ~20 MB).' }); return; }
    await garantirTabelaContratoAssinado();
    await prisma.$executeRawUnsafe(
      `INSERT INTO "ContratoAssinado" ("contratoId","nome","arquivo","enviadoEm") VALUES ($1,$2,$3,now())
       ON CONFLICT ("contratoId") DO UPDATE SET "nome"=EXCLUDED."nome","arquivo"=EXCLUDED."arquivo","enviadoEm"=now()`, id, nome, arquivo);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Abrir o PDF assinado
motosRouter.get('/contratos/:id/assinado', requireMotosAction('contratos'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    await garantirTabelaContratoAssinado();
    const [r] = await prisma.$queryRawUnsafe<Array<{ nome: string | null; arquivo: string }>>(`SELECT "nome","arquivo" FROM "ContratoAssinado" WHERE "contratoId" = $1::int`, id);
    if (!r) { res.status(404).json({ ok: false, error: 'Este contrato ainda não tem PDF assinado.' }); return; }
    const pdf = Buffer.from(r.arquivo.replace(PREFIXO_PDF_DATA_URL, ''), 'base64');
    const nome = String(r.nome || `contrato-${id}-assinado.pdf`).replace(/[^\w.\- ]+/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${nome}"`);
    res.send(pdf);
  } catch (e) { next(e); }
});

// Remover o PDF assinado
motosRouter.delete('/contratos/:id/assinado', requireMotosAction('contratos'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    await garantirTabelaContratoAssinado();
    await prisma.$executeRawUnsafe(`DELETE FROM "ContratoAssinado" WHERE "contratoId" = $1::int`, id);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Deletar contrato
motosRouter.delete('/contratos/:id', requireMotosAction('contratos'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    await prisma.contrato.delete({ where: { id } });
    try { await garantirTabelaContratoAssinado(); await prisma.$executeRawUnsafe(`DELETE FROM "ContratoAssinado" WHERE "contratoId" = $1::int`, id); } catch { /* sem assinado */ }
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── GET /motos/:id/pdf-vistoria — Ficha de vistoria da moto com fotos ──────────
motosRouter.get('/:id/pdf-vistoria', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'ID invalido' });

    const moto = await prisma.moto.findUnique({ where: { id } });
    if (!moto) return res.status(404).json({ error: 'Moto nao encontrada' });

    const FOTO_FIELDS = [
      { key: 'fotoDianteira',       label: 'Foto Dianteira' },
      { key: 'fotoTraseira',        label: 'Foto Traseira' },
      { key: 'fotoLateralDireita',  label: 'Foto Lateral Direita' },
      { key: 'fotoLateralEsquerda', label: 'Foto Lateral Esquerda' },
      { key: 'fotoPainel',          label: 'Foto Painel' },
      { key: 'fotoChassi',          label: 'Foto Chassi' },
      { key: 'fotoNumeroMotor',     label: 'Numero do Motor' },
    ];

    // Fotos da vistoria vem da tabela dedicada MotoAnexo (sao imagens, nao comprimidas).
    const anexos = await getMotoFotos(id);

    function dataUrlToBuffer(dataUrl: string): Buffer | null {
      const match = dataUrl.match(/^data:[^;]+;base64,(.+)$/s);
      if (!match) return null;
      try { return Buffer.from(match[1], 'base64'); } catch { return null; }
    }

    const pdf = await new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 40, bottom: 40, left: 50, right: 50 },
        info: { Title: `Vistoria - ${moto.marca} ${moto.modelo}`, Author: 'ANB Parts' },
        autoFirstPage: false,
      });
      doc.addPage();
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end',  () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const L      = 50;
      const T      = 40;
      const PW     = 495.28;   // 595.28 - 2×50
      const PAGE_H = 841.89;
      const BLUE   = '#1d4ed8';
      const DARK   = '#1e293b';
      const GRAY   = '#64748b';
      const BLACK  = '#0f172a';
      const LINE   = '#e2e8f0';
      const STRIPE = '#f1f5f9';

      let y = T;

      // ── Cabeçalho compacto ──────────────────────────────────────────────────
      const HDR_H = 28;
      doc.rect(L, y, PW, HDR_H).fill(BLUE);
      const titulo = `${moto.marca} ${moto.modelo}${moto.ano ? ' — ' + moto.ano : ''}`.toUpperCase();
      const dataGerado = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
      doc.fontSize(12).font('Helvetica-Bold').fillColor('#fff')
        .text(titulo, L + 8, y + 8, { width: PW - 120 });
      doc.fontSize(7).font('Helvetica').fillColor('rgba(255,255,255,0.65)')
        .text(`Vistoria  •  ${dataGerado}`, L + PW - 110, y + 11, { width: 104, align: 'right' });
      y += HDR_H + 6;

      // ── Dados em 2 colunas ──────────────────────────────────────────────────
      const infoFields: [string, string][] = [
        ['Marca',        moto.marca || '—'],
        ['Modelo',       moto.modelo || '—'],
        ['Ano',          moto.ano ? String(moto.ano) : '—'],
        ['Cor',          moto.cor || '—'],
        ['Placa',        moto.placa || '—'],
        ['Chassi (VIN)', moto.chassi || '—'],
        ['Renavam',      moto.renavam || '—'],
        ['Data compra',  moto.dataCompra ? new Date(moto.dataCompra).toLocaleDateString('pt-BR', { timeZone: 'UTC' }) : '—'],
        ['Origem',       moto.origemCompra || '—'],
      ];

      const INFO_COLS   = 2;
      const INFO_COL_W  = (PW - 8) / INFO_COLS;
      const LABEL_W     = 62;
      const INFO_ROW_H  = 15;
      const numInfoRows = Math.ceil(infoFields.length / INFO_COLS);

      for (let row = 0; row < numInfoRows; row++) {
        const rowY = y + row * INFO_ROW_H;
        doc.rect(L, rowY, PW, INFO_ROW_H).fill(row % 2 === 0 ? STRIPE : '#ffffff');
        for (let col = 0; col < INFO_COLS; col++) {
          const fieldIdx = row * INFO_COLS + col;
          const field = infoFields[fieldIdx];
          if (!field) continue;
          const cx = L + col * (INFO_COL_W + 8);
          doc.fontSize(7).font('Helvetica-Bold').fillColor(GRAY)
            .text(field[0], cx + 4, rowY + 4, { width: LABEL_W });
          doc.fontSize(7).font('Helvetica').fillColor(BLACK)
            .text(field[1], cx + 4 + LABEL_W, rowY + 4, { width: INFO_COL_W - LABEL_W - 8 });
        }
      }
      y += numInfoRows * INFO_ROW_H + 5;

      // Linha divisória
      doc.rect(L, y, PW, 1).fill(LINE);
      y += 5;

      // ── Grade de fotos — tudo numa página ──────────────────────────────────
      const fotoList = FOTO_FIELDS
        .map(f => ({ label: f.label, buf: anexos[f.key]?.dataUrl ? dataUrlToBuffer(anexos[f.key]!.dataUrl!) : null }))
        .filter((f): f is { label: string; buf: Buffer } => f.buf !== null);

      if (fotoList.length > 0) {
        const FOTO_COLS   = 3;
        const FOTO_GAP    = 5;
        const LABEL_BAR_H = 13;
        const ROW_GAP     = 5;
        const CELL_W      = (PW - (FOTO_COLS - 1) * FOTO_GAP) / FOTO_COLS;
        const numFotoRows = Math.ceil(fotoList.length / FOTO_COLS);
        const availableH  = (PAGE_H - T) - y;                                            // espaço até margem inferior
        const PHOTO_H     = (availableH - numFotoRows * LABEL_BAR_H - (numFotoRows - 1) * ROW_GAP) / numFotoRows;

        for (let i = 0; i < fotoList.length; i++) {
          const { label, buf } = fotoList[i];
          const col   = i % FOTO_COLS;
          const row   = Math.floor(i / FOTO_COLS);
          const cellX = L + col * (CELL_W + FOTO_GAP);
          const cellY = y + row * (LABEL_BAR_H + PHOTO_H + ROW_GAP);

          doc.rect(cellX, cellY, CELL_W, LABEL_BAR_H).fill(DARK);
          doc.fontSize(6).font('Helvetica-Bold').fillColor('#fff')
            .text(label.toUpperCase(), cellX + 4, cellY + 4, { width: CELL_W - 8, characterSpacing: 0.4 });

          try {
            doc.image(buf, cellX, cellY + LABEL_BAR_H, {
              width: CELL_W, height: PHOTO_H,
              fit: [CELL_W, PHOTO_H],
              align: 'center', valign: 'center',
            });
          } catch {
            doc.fontSize(6.5).font('Helvetica').fillColor(GRAY)
              .text('[Imagem não suportada]', cellX + 4, cellY + LABEL_BAR_H + 6);
          }
        }
      }

      doc.end();
    });

    const fileName = `vistoria-${moto.marca}-${moto.modelo}-${moto.id}.pdf`
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-zA-Z0-9_.-]/g, '-').replace(/-+/g, '-')
      .toLowerCase();

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(pdf);
  } catch (e) { next(e); }
});

// Gerar PDF de um contrato salvo
motosRouter.get('/contratos/:id/pdf', requireMotosAction('contratos'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const contrato = await prisma.contrato.findUnique({ where: { id } });
    if (!contrato) { res.status(404).json({ error: 'Contrato não encontrado' }); return; }
    const pdf = await gerarPdfContrato(contrato.dados as Record<string, any>);
    const fileName = nomeArquivoContratoPdf(contrato.dados as Record<string, any>, id, contrato.criadoEm);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(pdf);
  } catch (e) { next(e); }
});

// ── GET /motos/:id/pdf-folha-capa — Folha de Capa da moto ──────────────────────
motosRouter.get('/:id/pdf-folha-capa', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'ID invalido' });

    const moto = await prisma.moto.findUnique({ where: { id } });
    if (!moto) return res.status(404).json({ error: 'Moto nao encontrada' });

    // Busca prefixo interno (ex: HD04, BM03)
    let codigoInterno = `#${id}`;
    try {
      const blingCfg = await prisma.blingConfig.findFirst();
      const prefixos: any[] = Array.isArray((blingCfg as any)?.prefixos) ? (blingCfg as any).prefixos : [];
      const pref = prefixos.find((p: any) => Number(p.motoId) === id);
      if (pref?.prefixo) codigoInterno = String(pref.prefixo).toUpperCase();
    } catch { /* usa fallback #id */ }

    const logoBuffer = Buffer.from(LOGO_BASE64, 'base64');

    const pdf = await new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
        info: { Title: `Folha de Capa - ${moto.marca} ${moto.modelo}`, Author: 'ANB Parts' },
        autoFirstPage: false,
      });
      doc.addPage();
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end',  () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const PAGE_W = 595.28;
      const L = 72;           // margem esquerda (1 inch, igual ao template Word)
      const R = 72;           // margem direita
      const PW = PAGE_W - L - R; // largura útil = 451.28
      const BOLD = 'Helvetica-Bold';
      const REG  = 'Helvetica';
      const DARK = '#0f172a';
      let y = 72;  // margem superior 1 inch

      // ── Logo + Título ──────────────────────────────────────────────────────
      const LOGO_SIZE = 91;  // ~1.27 inches, igual ao template Word (1166813 EMU)
      doc.image(logoBuffer, L, y, { fit: [LOGO_SIZE, LOGO_SIZE] });

      doc.font(BOLD).fontSize(35).fillColor(DARK)
        .text('FOLHA DE CAPA', L + LOGO_SIZE + 16, y + (LOGO_SIZE / 2) - 20, { width: PW - LOGO_SIZE - 16, lineBreak: false });
      y += LOGO_SIZE + 18;

      // ── Separador de traços (igual ao template Word) ──────────────────────
      const dashText = '-----------------------------------------------------------------------';
      doc.font(BOLD).fontSize(12).fillColor(DARK);
      const dashW = doc.widthOfString(dashText);
      doc.text(dashText, (PAGE_W - dashW) / 2, y, { width: dashW + 2, lineBreak: false });
      y += 32;

      // ── Função para linha centralizada com label bold + valor regular ──────
      function linha(label: string, valor: string) {
        const fullLabel = `${label}: `;
        const labelW = doc.font(BOLD).fontSize(21).widthOfString(fullLabel);
        const valW   = doc.font(REG).fontSize(21).widthOfString(valor);
        const totalW = labelW + valW;
        const startX = (PAGE_W - totalW) / 2;

        doc.font(BOLD).fontSize(21).fillColor(DARK)
          .text(fullLabel, startX, y, { width: labelW + 1, lineBreak: false });
        doc.font(REG).fontSize(21).fillColor(DARK)
          .text(valor, startX + labelW, y, { width: valW + 2, lineBreak: false });
        y += 32;
      }

      // Grupo 1 — Identificação
      linha('Marca',  moto.marca  || '—');
      linha('Modelo', moto.modelo || '—');
      linha('Ano',    moto.ano    ? String(moto.ano) : '—');
      y += 32;

      // Grupo 2 — Documentação
      linha('Placa',   moto.placa   || '—');
      linha('Chassi',  moto.chassi  || '—');
      linha('Renavan', moto.renavam || '—');
      y += 32;

      // Grupo 3 — Interno
      linha('Código de Identificação Interno', codigoInterno);
      linha('Origem da Compra', moto.origemCompra || '—');

      doc.end();
    });

    const fileName = `folha-capa-${moto.marca}-${moto.modelo}-${id}.pdf`
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-zA-Z0-9_.-]/g, '-').replace(/-+/g, '-')
      .toLowerCase();

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(pdf);
  } catch (e) { next(e); }
});

// Gerar PDF avulso (sem salvar)
motosRouter.post('/contrato/gerar', requireMotosAction('contratos'), async (req, res, next) => {
  try {
    const dados = req.body || {};
    const pdf = await gerarPdfContrato(dados);
    const fileName = nomeArquivoContratoPdf(dados, 'novo');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(pdf);
  } catch (e) { next(e); }
});
