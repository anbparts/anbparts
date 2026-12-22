import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { compressDataUrlImage, normalizeImageFileName } from '../lib/image';
import { buscarCadastroFotos, buscarCadastroFotosAnb, buscarCadastroFotosDrive, enviarCadastroFotosManual, processarCadastroFotos, verificarCadastroFotoSku, verificarFotosCadastroPeca, getPastaPreCadastroDoSku, analisarFotosSku, apagarPastaDrive, escanearFotosDrive, processarPastaFotosDrive, novoResultadoFotoDrive, enviarFotoCameraPreCadastro, apagarFotoCameraPreCadastro, prepararManutencaoFotos, manutencaoFotosMlUpload, manutencaoFotosMlTrocar, manutencaoFotosNuvemshopLimpar, manutencaoFotosNuvemshopEnviar, manutencaoFotosAnb, manutencaoFotosShopee, manutencaoFotosMagalu } from '../lib/fotos-cadastro';
import type { FotoDriveResultado } from '../lib/fotos-cadastro';
import { blingReq, fetchBlingProductDetailById, findBlingProductsByCodes, resolveBlingLocation, fetchProdutoLojaLinksByProductId, resolveBlingMercadoLivreItemId, resolveBlingMercadoLivreLinkWithFallback, resolveMercadoLivreItemIdViaAnuncios, buildMercadoLivreItemLink } from './bling';
import { criarPastaPreCadastro, renomearPastaPreCadastro } from './google-drive';
import { mercadoLivreReq, getMercadoLivreItemPermalink } from '../lib/mercado-livre';
import { nuvemReq, buscarProdutoNuvemshopPorSku } from './nuvemshop';
import { enfileirarEmailAtivacao } from '../lib/detran-ativacao-digest';
import { sugerirShopeeCategoriaId } from '../lib/shopeeCategoria';
import { sugerirMagaluCategoriaId } from '../lib/magaluCategoriaResolver';
import { sugerirNuvemshopCategoriaId } from '../lib/nuvemshopCategoria';
import { salvarTiposEtiqueta, lerTiposEtiqueta, copiarTiposCadastroParaPeca } from '../lib/detranEtiquetaTipo';
import { gerarTagsCadastroEmSegundoPlano } from '../lib/nuvemshopTags';
import { shopeeReq } from '../lib/shopee-api';
import { magaluSetPrice, magaluAtualizarConteudoSku, prepararTituloMagalu, trocarTermosSensiveisMagalu } from '../lib/magalu-api';
import { carregarAnuncioBase } from '../lib/anuncioBase';
import { validarEtiquetasParaSku, etiquetasDoTexto, criarContextoDivergencias } from '../lib/detranEtiquetasCompradas';
import { aplicarCategoriaAoFinalizar } from '../lib/sugestaoCategoria';
import { criarCopiaMotoRouter } from './copia-moto';
import { registrarAutorCadastro, gravarPendencias, estadoVerificacao } from './relatorio-operacional';

const CAMPOS_COMPLETOS_WHERE = {
  peso: { not: null as null },
  largura: { not: null as null },
  altura: { not: null as null },
  profundidade: { not: null as null },
  numeroPeca: { not: null as null },
  localizacao: { not: null as null },
  precoVenda: { gt: 0 },
} as const;

export const cadastroRouter = Router();

const BLING_NUMERO_PECA_CAMPO_ID = 2821431;
const BLING_DETRAN_CAMPO_ID = 5979929;
const BLING_MARCA_CAMPO_ID = 2821430;
const BLING_URL_REF_CAMPO_ID = 3066410;
const BLING_CATEGORIA_ID = 10703871;
const BLING_CONDICAO_NAO_ESPECIFICADO = 0;
const BLING_CONDICAO_NOVO = 1;
const BLING_CONDICAO_USADO = 2;

function hasCadastroAction(req: any, action: string) {
  const user = req.authUser || {};
  const username = String(user.username || '').trim().toLowerCase();
  if (username === 'bruno' || user.isAdmin) return true;
  const actions = user.permissions?.cadastro;
  return Array.isArray(actions) && actions.includes(action);
}

function requireCadastroAction(action: string) {
  return (req: any, res: any, next: any) => {
    if (hasCadastroAction(req, action)) return next();
    return res.status(403).json({ ok: false, error: 'Seu usuario nao tem permissao para executar esta acao.' });
  };
}

function buildCadastroBlingErrorResponse(error: any) {
  const message = String(error?.message || 'Falha ao criar produto no Bling.');
  const isInputError = /Bling API 400|Bling API 404|Bling API 409|codigo.*exist|sku.*exist|já existe|ja existe|duplic/i.test(message);

  return {
    status: isInputError ? 400 : 502,
    body: {
      error: message,
      source: 'bling',
    },
  };
}

// Capitaliza cada palavra ("HARLEY DAVIDSON" -> "Harley Davidson").
// Excecao: palavras de ate 3 letras sao tratadas como sigla e ficam em caixa alta (BMW, KTM).
function toTitleCase(str: string): string {
  if (!str) return '';
  return str
    .toLowerCase()
    .split(/\s+/)
    .map((palavra) => {
      if (!palavra) return palavra;
      if (/^\p{L}{1,3}$/u.test(palavra)) return palavra.toUpperCase();
      return palavra.replace(/(^|[\-\/])\p{L}/gu, (ch) => ch.toUpperCase());
    })
    .join(' ');
}

function gerarIdsPeca(baseSku: string, quantidade: number): string[] {
  if (quantidade <= 1) return [baseSku];
  return [baseSku, ...Array.from({ length: quantidade - 1 }, (_, i) => `${baseSku}-${i + 2}`)];
}

function getBaseSku(value: any) {
  return String(value || '').replace(/-\d+$/, '').toUpperCase().trim();
}

function getSkuVariantOrder(idPeca: string) {
  const match = String(idPeca || '').trim().toUpperCase().match(/-(\d+)$/);
  return match ? Number(match[1]) : 1;
}

async function buildDetranEtiquetaConcatForBaseSku(baseSku: string) {
  if (!baseSku) return '';

  const pecas = await prisma.peca.findMany({
    where: {
      OR: [
        { idPeca: { equals: baseSku, mode: 'insensitive' } },
        { idPeca: { startsWith: `${baseSku}-` } },
      ],
    },
    select: {
      idPeca: true,
      detranEtiqueta: true,
    },
  });

  return pecas
    .sort((a, b) => {
      const orderDiff = getSkuVariantOrder(a.idPeca) - getSkuVariantOrder(b.idPeca);
      if (orderDiff !== 0) return orderDiff;
      return String(a.idPeca || '').localeCompare(String(b.idPeca || ''), 'pt-BR', { numeric: true, sensitivity: 'base' });
    })
    .map((item) => String(item.detranEtiqueta || '').trim())
    .filter(Boolean)
    .join(' / ');
}

function normalizeNullableText(value: any, options?: { uppercase?: boolean }) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  return options?.uppercase ? text.toUpperCase() : text;
}

// Distribui as etiquetas entre as unidades de estoque o mais uniforme possível, em blocos
// sequenciais (sobras vão para as primeiras unidades). Sem validar contagem.
// Ex.: estoque 1 + [A,B] => [[A,B]]. estoque 2 + [A,B,C,D] => [[A,B],[C,D]]. estoque 2 + [A,B,C] => [[A,B],[C]].
function distribuirEtiquetas(etiquetas: string[], unidades: number): string[][] {
  const total = Math.max(1, unidades);
  const grupos: string[][] = Array.from({ length: total }, () => []);
  const base = Math.floor(etiquetas.length / total);
  const resto = etiquetas.length % total;
  let idx = 0;
  for (let u = 0; u < total; u += 1) {
    const tamanho = base + (u < resto ? 1 : 0);
    for (let k = 0; k < tamanho && idx < etiquetas.length; k += 1) {
      grupos[u].push(etiquetas[idx]);
      idx += 1;
    }
  }
  return grupos;
}

// Bloco do motor: etiqueta de cartela terminando em 005, ou avulsa com tipo "Bloco do motor".
// Nesses casos o Número do Motor é obrigatório.
function ehBlocoDoMotor(detranEtiqueta: any, tipoPecaAvulsa: any) {
  const etiq = String(detranEtiqueta || '').trim();
  const tipo = String(tipoPecaAvulsa || '').trim();
  return /005$/.test(etiq) || tipo === 'Bloco do motor';
}

function getNumeroMotorValidationMessage(detranEtiqueta: any, tipoPecaAvulsa: any, numeroMotor: any) {
  if (ehBlocoDoMotor(detranEtiqueta, tipoPecaAvulsa) && !String(numeroMotor || '').trim()) {
    return 'Numero do Motor e obrigatorio para Bloco do motor (etiqueta de cartela final 005 ou avulsa com tipo Bloco do motor).';
  }
  return null;
}

// Padrao oficial da etiqueta Detran: "SP" + 14 numeros, 16 posicoes no total. Um SKU pode ter
// mais de uma etiqueta (mesmo formato de "SP... / SP..." usado no lancamento de pecas em estoque
// — ver split('/') em distribuirEtiquetas) — valida cada uma individualmente.
function etiquetaDetranForaDoPadrao(detranEtiqueta: any) {
  const bruto = String(detranEtiqueta || '').trim();
  if (!bruto) return false; // vazia nao e' "fora do padrao": so valida quando preenchida

  const etiquetas = bruto.split('/').map((e) => e.trim().toUpperCase()).filter(Boolean);
  if (!etiquetas.length) return false;
  return etiquetas.some((etiq) => !/^SP\d{14}$/.test(etiq));
}

function isBrunoAuthUser(req: any) {
  return String(req?.authUser?.username || '').trim().toLowerCase() === 'bruno';
}

async function listRelatedSkuIdsForBase(baseSku: string) {
  if (!baseSku) return [];

  const [pecas, cadastros] = await Promise.all([
    prisma.peca.findMany({
      where: {
        OR: [
          { idPeca: { equals: baseSku, mode: 'insensitive' } },
          { idPeca: { startsWith: `${baseSku}-` } },
        ],
      },
      select: { idPeca: true },
    }),
    prisma.cadastroPeca.findMany({
      where: {
        OR: [
          { idPeca: { equals: baseSku, mode: 'insensitive' } },
          { idPeca: { startsWith: `${baseSku}-` } },
        ],
      },
      select: { idPeca: true },
    }),
  ]);

  return Array.from(new Set([...pecas, ...cadastros].map((item) => String(item.idPeca || '').trim().toUpperCase()).filter(Boolean)));
}

function getNextVariantSku(baseSku: string, existingIds: string[]) {
  const normalizedBaseSku = getBaseSku(baseSku);
  let maxOrder = existingIds.some((id) => getBaseSku(id) === normalizedBaseSku) ? 1 : 0;

  for (const id of existingIds) {
    if (getBaseSku(id) !== normalizedBaseSku) continue;
    maxOrder = Math.max(maxOrder, getSkuVariantOrder(id));
  }

  const nextOrder = Math.max(2, maxOrder + 1);
  return `${normalizedBaseSku}-${nextOrder}`;
}

async function resolveBlingProductStateForBaseSku(baseSku: string) {
  let blingProdutoId = '';

  const cadastro = await prisma.cadastroPeca.findFirst({
    where: { idPeca: { equals: baseSku, mode: 'insensitive' } },
    select: { blingProdutoId: true },
  });
  if (cadastro?.blingProdutoId) {
    blingProdutoId = String(cadastro.blingProdutoId);
  }

  if (!blingProdutoId) {
    const blingSearch = await blingReq(`/produtos?criterio=2&tipo=P&codigo=${encodeURIComponent(baseSku)}&pagina=1&limite=5`);
    const blingItems = blingSearch?.data || [];
    const found = blingItems.find((produto: any) => String(produto.codigo || '').toUpperCase() === baseSku);
    if (found?.id) blingProdutoId = String(found.id);
  }

  if (!blingProdutoId) {
    throw new Error(`Produto nao encontrado no Bling para SKU base: ${baseSku}`);
  }

  const blingAtual = await blingReq(`/produtos/${blingProdutoId}`);
  const produto = blingAtual?.data;
  if (!produto) {
    throw new Error(`Falha ao carregar o produto ${baseSku} no Bling.`);
  }

  return {
    blingProdutoId,
    produto,
  };
}

function buildBlingProdutoPayloadFromCurrent(
  produtoAtual: any,
  overrides?: {
    largura?: number | null;
    altura?: number | null;
    profundidade?: number | null;
    pesoLiquido?: number | null;
    localizacao?: string | null;
    numeroPeca?: string | null;
    detranEtiqueta?: string | null;
    estoqueDelta?: number;
  },
) {
  const payload: any = {
    nome: produtoAtual.nome,
    codigo: produtoAtual.codigo,
    tipo: produtoAtual.tipo || 'P',
    formato: produtoAtual.formato || 'S',
    situacao: produtoAtual.situacao || 'A',
    preco: Number(produtoAtual.preco || 0),
    condicao: produtoAtual.condicao ?? BLING_CONDICAO_NAO_ESPECIFICADO,
    marca: produtoAtual.marca || '',
    pesoLiquido: overrides?.pesoLiquido != null ? Number(overrides.pesoLiquido) : Number(produtoAtual.pesoLiquido || 0),
    pesoBruto: overrides?.pesoLiquido != null ? Number(overrides.pesoLiquido) : Number(produtoAtual.pesoBruto || 0),
    volumes: produtoAtual.volumes || 1,
    descricaoCurta: produtoAtual.descricaoCurta || '',
    dimensoes: {
      largura: overrides?.largura != null ? Number(overrides.largura) : Number(produtoAtual.dimensoes?.largura || 0),
      altura: overrides?.altura != null ? Number(overrides.altura) : Number(produtoAtual.dimensoes?.altura || 0),
      profundidade: overrides?.profundidade != null ? Number(overrides.profundidade) : Number(produtoAtual.dimensoes?.profundidade || 0),
      unidadeMedida: produtoAtual.dimensoes?.unidadeMedida || 2,
    },
    estoque: {
      minimo: Math.max(0, Number(produtoAtual.estoque?.minimo || 0) + Number(overrides?.estoqueDelta || 0)),
      maximo: Math.max(0, Number(produtoAtual.estoque?.maximo || 0) + Number(overrides?.estoqueDelta || 0)),
      localizacao: overrides?.localizacao != null
        ? String(overrides.localizacao || '')
        : String(produtoAtual.estoque?.localizacao || ''),
    },
  };

  const ccExistentes: any[] = Array.isArray(produtoAtual.camposCustomizados) ? produtoAtual.camposCustomizados : [];
  const ccMap = new Map(ccExistentes.map((campo: any) => [Number(campo.idCampoCustomizado), campo.valor]));

  if (overrides?.numeroPeca !== undefined) {
    ccMap.set(BLING_NUMERO_PECA_CAMPO_ID, overrides.numeroPeca || '');
  }
  if (overrides?.detranEtiqueta !== undefined) {
    ccMap.set(BLING_DETRAN_CAMPO_ID, overrides.detranEtiqueta || '');
  }
  if (ccMap.size > 0) {
    payload.camposCustomizados = Array.from(ccMap.entries()).map(([idCampoCustomizado, valor]) => ({ idCampoCustomizado, valor }));
  }

  return payload;
}

async function getPrimeiroDepositoAtivoId() {
  try {
    const dep = await blingReq('/depositos?pagina=1&limite=1&situacoes[]=1');
    return Number(dep?.data?.[0]?.id || 0) || null;
  } catch {
    return null;
  }
}

async function lancarEstoqueNoBling(params: {
  blingProdutoId: string;
  quantidade: number;
  preco: number;
  observacoes: string;
}) {
  const estoquePayload: any = {
    produto: { id: Number(params.blingProdutoId) },
    operacao: 'B',
    preco: Number(params.preco) || 0,
    custo: 0,
    quantidade: Number(params.quantidade) || 0,
    observacoes: params.observacoes,
  };

  const depositoId = await getPrimeiroDepositoAtivoId();
  if (depositoId) {
    estoquePayload.deposito = { id: depositoId };
  }

  await blingReq('/estoques', {
    method: 'POST',
    body: JSON.stringify(estoquePayload),
  });
}

async function buildBlingPayload(cadastro: any, isUpdate: boolean) {
  const camposCustomizados: any[] = [];
  if (cadastro.numeroPeca) camposCustomizados.push({ idCampoCustomizado: BLING_NUMERO_PECA_CAMPO_ID, valor: cadastro.numeroPeca });
  if (cadastro.detranEtiqueta) camposCustomizados.push({ idCampoCustomizado: BLING_DETRAN_CAMPO_ID, valor: cadastro.detranEtiqueta });
  if (cadastro.moto?.marca) camposCustomizados.push({ idCampoCustomizado: BLING_MARCA_CAMPO_ID, valor: toTitleCase(cadastro.moto.marca) });
  if (cadastro.urlRef) camposCustomizados.push({ idCampoCustomizado: BLING_URL_REF_CAMPO_ID, valor: String(cadastro.urlRef) });

  let situacao = 'I';
  if (isUpdate && cadastro.blingProdutoId) {
    try {
      const produtoAtual = await blingReq(`/produtos/${cadastro.blingProdutoId}`);
      situacao = String(produtoAtual?.data?.situacao || '').trim().toUpperCase() || 'I';
    } catch {
      situacao = 'I';
    }
  }

  const payload: any = {
    nome: cadastro.descricao,
    codigo: cadastro.idPeca,
    preco: Number(cadastro.precoVenda),
    unidade: 'UN',
    tipo: 'P',
    formato: 'S',
    tipoProducao: 'T',
    situacao,
    condicao: cadastro.condicao === 'novo' ? BLING_CONDICAO_NOVO : BLING_CONDICAO_USADO, // 1=Novo, 2=Usado (0=Não especificado)
    descricaoCurta: (cadastro.descricaoPeca || '').replace(/\r\n/g, '<br>').replace(/\n/g, '<br>'),
    marca: toTitleCase(cadastro.moto?.marca || ''),
    volumes: 1,
    pesoLiquido: Number(cadastro.peso || 0),
    pesoBruto: Number(cadastro.peso || 0),
    dimensoes: {
      largura: Number(cadastro.largura || 0),
      altura: Number(cadastro.altura || 0),
      profundidade: Number(cadastro.profundidade || 0),
      unidadeMedida: 1,
    },
    estoque: {
      minimo: Number(cadastro.estoque),
      maximo: Number(cadastro.estoque),
      localizacao: cadastro.localizacao || '',
    },
    categoria: { id: BLING_CATEGORIA_ID },
    tributacao: { ncm: '87141000', cest: '01.076.00' },
  };

  if (camposCustomizados.length) payload.camposCustomizados = camposCustomizados;
  return payload;
}

async function enviarParaBling(cadastro: any) {
  const isUpdate = !!cadastro.blingProdutoId;
  const payload = await buildBlingPayload(cadastro, isUpdate);

  let blingResp: any;
  let blingProdutoId = cadastro.blingProdutoId || '';

  if (isUpdate) {
    blingResp = await blingReq(`/produtos/${blingProdutoId}`, { method: 'PUT', body: JSON.stringify(payload) });
  } else {
    blingResp = await blingReq('/produtos', { method: 'POST', body: JSON.stringify(payload) });
    blingProdutoId = String(blingResp?.data?.id || '');
  }

  // Estoque
  if (blingProdutoId && Number(cadastro.estoque) > 0) {
    try {
      const estoquePayload: any = {
        produto: { id: Number(blingProdutoId) },
        operacao: 'B',
        preco: Number(cadastro.precoVenda) || 0,
        custo: 0,
        quantidade: Number(cadastro.estoque),
        observacoes: `Estoque inicial - ${cadastro.idPeca}`,
      };
      try {
        const dep = await blingReq('/depositos?pagina=1&limite=1&situacoes[]=1');
        const depId = Number(dep?.data?.[0]?.id || 0);
        if (depId) estoquePayload.deposito = { id: depId };
      } catch { /* sem permissão */ }
      await blingReq('/estoques', { method: 'POST', body: JSON.stringify(estoquePayload) });
    } catch (e: any) { console.error('[cadastro] Erro estoque:', e?.message); }
  }

  return blingProdutoId;
}

// GET /cadastro
cadastroRouter.get('/', async (req, res, next) => {
  try {
    const { status, motoId, search, skus, semDimensoes, comDimensoes, preCadastroCompleto, semNumeroPeca, page = '1', per = '200', somentePendentes } = req.query as any;
    const where: any = {};

    if (somentePendentes === 'true') {
      where.status = { not: 'cadastrado' };
    } else if (status) {
      where.status = status;
    }
    if (motoId) where.motoId = Number(motoId);
    if (search) {
      const normalizedSearch = String(search).trim();
      where.OR = [
        { idPeca: { startsWith: normalizedSearch, mode: 'insensitive' } },
        { descricao: { contains: normalizedSearch, mode: 'insensitive' } },
      ];
    }
    // Filtro por lista de SKUs colada (tela: "Lista de SKUs") — casamento exato, case-insensitive.
    const skusLista = String(skus || '').split(/[\n,]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (skusLista.length) where.idPeca = { in: skusLista };
    if (semDimensoes === 'true') {
      where.OR = [...(where.OR || []), { largura: null }, { largura: 0 }, { altura: null }, { altura: 0 }, { profundidade: null }, { profundidade: 0 }];
    }
    if (comDimensoes === 'true') {
      where.AND = [...(where.AND || []),
        { peso: { not: null } }, { largura: { not: null } },
        { altura: { not: null } }, { profundidade: { not: null } },
      ];
    }
    if (preCadastroCompleto === 'true') {
      where.AND = [...(where.AND || []),
        { peso: { not: null } }, { largura: { not: null } },
        { altura: { not: null } }, { profundidade: { not: null } },
        { numeroPeca: { not: null } }, { localizacao: { not: null } },
        { precoVenda: { gt: 0 } }, { fotoCadastroVerificada: true },
      ];
    }
    if (semNumeroPeca === 'true') where.numeroPeca = null;

    const skip = (Number(page) - 1) * Number(per);
    const [total, data] = await Promise.all([
      prisma.cadastroPeca.count({ where }),
      prisma.cadastroPeca.findMany({
        where,
        include: { moto: { select: { id: true, marca: true, modelo: true, ano: true } } },
        orderBy: { createdAt: 'desc' },
        skip,
        take: Number(per),
      }),
    ]);

    res.json({ total, data });
  } catch (e) { next(e); }
});

// GET /cadastro/opcoes - dados leves para a tela de cadastro
cadastroRouter.get('/opcoes', async (_req, res, next) => {
  try {
    const [motos, caixasRows] = await Promise.all([
      prisma.moto.findMany({
        select: {
          id: true,
          marca: true,
          modelo: true,
          ano: true,
        },
        orderBy: { id: 'asc' },
      }),
      prisma.peca.findMany({
        where: {
          disponivel: true,
          emPrejuizo: false,
          localizacao: { not: null },
        },
        select: {
          localizacao: true,
        },
        orderBy: {
          localizacao: 'asc',
        },
      }),
    ]);

    const caixas = Array.from(
      new Set(
        caixasRows
          .map((item) => String(item.localizacao || '').trim())
          .filter(Boolean),
      ),
    );

    res.json({ motos, caixas });
  } catch (e) { next(e); }
});

async function proximoIdMoto(motoId: number): Promise<{ prefixo: string | null; proximo: number | null; sugestao: string | null }> {
  const cfg = await prisma.blingConfig.findFirst();
  const prefixos: any[] = (cfg?.prefixos as any) || [];
  const prefixoObj = prefixos.find((p: any) => Number(p.motoId) === motoId);
  const prefixo = prefixoObj?.prefixo ? String(prefixoObj.prefixo).toUpperCase().trim() : null;
  if (!prefixo) return { prefixo: null, proximo: null, sugestao: null };

  const [pecas, cadastros] = await Promise.all([
    prisma.peca.findMany({ where: { OR: [{ motoId }, { idPeca: { startsWith: prefixo } }] }, select: { idPeca: true } }),
    prisma.cadastroPeca.findMany({ where: { OR: [{ motoId }, { idPeca: { startsWith: prefixo } }] }, select: { idPeca: true } }),
  ]);

  const todos = [...pecas, ...cadastros].map((p) => p.idPeca);
  let maiorNum = 0;
  for (const id of todos) {
    const match = id.match(/_(\d+)/);
    if (match) { const num = parseInt(match[1], 10); if (num > maiorNum) maiorNum = num; }
  }

  const proximo = maiorNum + 1;
  const sugestao = `${prefixo}_${String(proximo).padStart(4, '0')}`;
  return { prefixo, proximo, sugestao };
}

// GET /cadastro/proximo-id/:motoId
cadastroRouter.get('/proximo-id/:motoId', async (req, res, next) => {
  try {
    res.json(await proximoIdMoto(Number(req.params.motoId)));
  } catch (e) { next(e); }
});

// GET /cadastro/bling-referencia/:sku
// Consulta em tempo real (sem gravar nada) os dados de um SKU ja cadastrado no Bling,
// pra usar como referencia/modelo ao pre-cadastrar a mesma peca em outra moto.
cadastroRouter.get('/bling-referencia/:sku', async (req, res, next) => {
  try {
    const skuInformado = String(req.params.sku || '').trim().toUpperCase();
    if (!skuInformado) return res.status(400).json({ error: 'Informe o SKU de referencia.' });

    const baseSku = getBaseSku(skuInformado);
    const produtos = await findBlingProductsByCodes([baseSku], { forceRefresh: true });
    const produto = produtos.get(baseSku);
    if (!produto?.id) return res.status(404).json({ error: `SKU ${skuInformado} nao encontrado no Bling.` });

    const detail = await fetchBlingProductDetailById(Number(produto.id), { forceRefresh: true });
    if (!detail) return res.status(404).json({ error: `Nao foi possivel carregar os detalhes do SKU ${skuInformado} no Bling.` });

    const camposCustomizados: any[] = Array.isArray(detail.camposCustomizados) ? detail.camposCustomizados : [];
    const campoValor = (idCampoCustomizado: number) => {
      const campo = camposCustomizados.find((c: any) => Number(c?.idCampoCustomizado) === idCampoCustomizado);
      return campo?.valor != null ? String(campo.valor).trim() : '';
    };

    res.json({
      ok: true,
      sku: baseSku,
      nome: detail.nome || '',
      descricaoPeca: detail.descricaoCurta || '',
      precoVenda: detail.preco != null ? Number(detail.preco) : null,
      peso: detail.pesoLiquido != null ? Number(detail.pesoLiquido) : null,
      largura: detail.dimensoes?.largura != null ? Number(detail.dimensoes.largura) : null,
      altura: detail.dimensoes?.altura != null ? Number(detail.dimensoes.altura) : null,
      profundidade: detail.dimensoes?.profundidade != null ? Number(detail.dimensoes.profundidade) : null,
      numeroPeca: campoValor(BLING_NUMERO_PECA_CAMPO_ID),
      urlRef: campoValor(BLING_URL_REF_CAMPO_ID),
      localizacaoBling: resolveBlingLocation(produto, detail).location,
    });
  } catch (e) { next(e); }
});

// Criacao de um pre-cadastro (banco + Bling + pasta no Drive + categorias/tags). Usada pela tela manual e pela
// aba Copiar Moto, para as duas criarem exatamente do mesmo jeito. opts.aguardarPasta: espera a pasta do Drive e informa se criou.
async function criarPreCadastro(dados: any, opts: { aguardarPasta?: boolean } = {}): Promise<{ status: number; body: any }> {
  const criarPasta = async (idPeca: string, nome: string): Promise<boolean | undefined> => {
    const promessa = criarPastaPreCadastro(idPeca, nome).catch(() => null);
    return opts.aguardarPasta ? Boolean(await promessa) : undefined;
  };
    const { motoId, idPeca, descricao, descricaoPecaTitulo, descricaoPeca, precoVenda, condicao, peso, largura, altura, profundidade, numeroPeca, numeroMotor, detranEtiqueta, tipoPecaAvulsa, tiposEtiqueta, localizacao, estoque, categoriaMLId, categoriaMLNome, urlRef, pecaRestrita, sucata } = dados;
    const ehPecaRestrita = Boolean(pecaRestrita);
    const ehSucata = Boolean(sucata);

    if (!motoId || !idPeca || !descricao) return { status: 400, body: { error: 'motoId, idPeca e descricao sao obrigatorios' } };
    if (!String(idPeca || '').trim()) return { status: 400, body: { error: 'SKU (idPeca) é obrigatorio' } };
    const numeroMotorMsg = getNumeroMotorValidationMessage(detranEtiqueta, tipoPecaAvulsa, numeroMotor);
    if (numeroMotorMsg) return { status: 400, body: { error: numeroMotorMsg } };

    const existing = await prisma.cadastroPeca.findUnique({ where: { idPeca } });
    if (existing) return { status: 400, body: { error: 'ID de peça já existe no cadastro' } };

    // Etiquetas Detran: precisam constar na listagem comprada e nunca podem estar em outro SKU.
    const erroEtiqueta = await validarEtiquetasParaSku({ etiquetas: etiquetasDoTexto(detranEtiqueta), skuBase: String(idPeca), motoId: Number(motoId), modo: 'preCadastro' });
    if (erroEtiqueta) return { status: 400, body: { error: erroEtiqueta } };

    const record = await (prisma as any).cadastroPeca.create({
      data: {
        motoId: Number(motoId),
        idPeca: String(idPeca).toUpperCase().trim(),
        descricao: String(descricao).trim().slice(0, 60),
        descricaoPeca: descricaoPeca ? String(descricaoPeca).trim() : null,
        precoVenda: Number(precoVenda) || 0,
        condicao: condicao || 'usado',
        peso: peso != null ? Number(peso) : null,
        largura: largura != null ? Number(largura) : null,
        altura: altura != null ? Number(altura) : null,
        profundidade: profundidade != null ? Number(profundidade) : null,
        numeroPeca: numeroPeca ? String(numeroPeca).trim() : null,
        numeroMotor: numeroMotor ? String(numeroMotor).trim() : null,
        detranEtiqueta: detranEtiqueta ? String(detranEtiqueta).trim() : null,
        tipoPecaAvulsa: tipoPecaAvulsa ? String(tipoPecaAvulsa).trim() : null,
        localizacao: localizacao ? String(localizacao).trim() : null,
        estoque: Number(estoque) || 1,
        categoriaMLId: categoriaMLId || null,
        categoriaMLNome: categoriaMLNome || null,
        shopeeCategoriaId: String(sugerirShopeeCategoriaId(descricao, tipoPecaAvulsa)),
        magaluCategoriaId: await sugerirMagaluCategoriaId(descricao, tipoPecaAvulsa),
        nuvemshopCategoriaId: await sugerirNuvemshopCategoriaId(descricao, tipoPecaAvulsa).catch(() => null),
        urlRef: urlRef ? String(urlRef).trim() : null,
        status: 'pre_cadastro',
        pecaRestrita: ehPecaRestrita,
        sucata: ehSucata,
      },
      include: { moto: { select: { id: true, marca: true, modelo: true, ano: true } } },
    });

    // Tipo de peca de CADA etiqueta avulsa (individual) — copiado para as pecas na finalizacao.
    if (tiposEtiqueta) await salvarTiposEtiqueta(record.id, true, tiposEtiqueta).catch(() => null);

    // Tags de busca da Nuvemshop (IA + regra) geradas em segundo plano — nao atrasa o pre-cadastro.
    if (!ehPecaRestrita && !ehSucata) gerarTagsCadastroEmSegundoPlano(record.id);

    // Peca restrita ("Peça Restrita - Sem Revenda") nunca vai ao Bling — fica disponivel
    // somente na tela de pre-cadastro ate ser finalizada (ver POST /:id/finalizar). Tambem nao
    // cria pasta no Drive: sem revenda, sem anuncio, sem foto — nao ha o que guardar la.
    if (ehPecaRestrita) {
      return { status: 201, body: { ...record, _blingOk: true } };
    }

    // Peca de sucata: tambem nunca vai ao Bling (sera vendida via pedido "SUCATA" agregado,
    // nao como anuncio proprio), mas AO CONTRARIO da restrita, precisa de pasta no Drive
    // pra receber as fotos (ver Fotos Drive: para SKU de sucata so move a pasta, sem tratar).
    if (ehSucata) {
      const nomePastaSucata = String(descricaoPecaTitulo || record.descricao).trim().slice(0, 60);
      const pastaSucataOk = await criarPasta(record.idPeca, nomePastaSucata);
      return { status: 201, body: { ...record, _blingOk: true, _pastaOk: pastaSucataOk } };
    }

    // Enviar ao Bling
    try {
      const blingProdutoId = await enviarParaBling(record);
      const updated = await prisma.cadastroPeca.update({ where: { id: record.id }, data: { blingProdutoId } });
      // Cria pasta no Drive automaticamente (no cadastro manual nao bloqueia a resposta)
      const nomePasta = String(descricaoPecaTitulo || record.descricao).trim().slice(0, 60);
      const pastaOk = await criarPasta(record.idPeca, nomePasta);
      return { status: 201, body: { ...updated, _blingOk: true, _pastaOk: pastaOk } };
    } catch (blingErr: any) {
      await prisma.cadastroPeca.delete({ where: { id: record.id } }).catch(() => null);
      const failure = buildCadastroBlingErrorResponse(blingErr);
      return { status: failure.status, body: failure.body };
    }
}

// POST /cadastro - criar pré-cadastro e enviar ao Bling
cadastroRouter.post('/', requireCadastroAction('criar_pre_cadastro'), async (req, res, next) => {
  try {
    const resultado = await criarPreCadastro(req.body);
    if (resultado.status < 300) await registrarAutorCadastro((resultado.body as any)?.id, (req as any).authUser?.username);
    res.status(resultado.status).json(resultado.body);
  } catch (e) { next(e); }
});

// Aba "Copiar Moto": cria pre-cadastros em massa a partir das pecas de outra moto.
cadastroRouter.use('/copia-moto', requireCadastroAction('criar_pre_cadastro'), criarCopiaMotoRouter({ criarPreCadastro, proximoIdMoto }));

// GET /cadastro/copiar-peca/:pecaId/preview
cadastroRouter.get('/copiar-peca/:pecaId/preview', async (req, res, next) => {
  try {
    const pecaId = Number(req.params.pecaId);
    const origem = await prisma.peca.findUnique({
      where: { id: pecaId },
      include: {
        moto: {
          select: {
            id: true,
            marca: true,
            modelo: true,
            ano: true,
          },
        },
      },
    });

    if (!origem) {
      return res.status(404).json({ error: 'Peca de origem nao encontrada' });
    }
    if (origem.emPrejuizo) {
      return res.status(400).json({ error: 'Pecas em prejuizo nao podem ser copiadas.' });
    }

    const baseSku = getBaseSku(origem.idPeca);
    const existingIds = await listRelatedSkuIdsForBase(baseSku);
    const novoIdPeca = getNextVariantSku(baseSku, existingIds);

    res.json({
      ok: true,
      baseSku,
      novoIdPeca,
      totalVariacoes: existingIds.length,
      detranObrigatorio: Boolean(String(origem.detranEtiqueta || '').trim()),
      limpaVenda: Boolean(origem.dataVenda || origem.blingPedidoId || origem.blingPedidoNum),
      origem: {
        id: origem.id,
        idPeca: origem.idPeca,
        descricao: origem.descricao,
        localizacao: origem.localizacao,
        detranEtiqueta: origem.detranEtiqueta,
        numeroPeca: origem.numeroPeca,
        precoML: origem.precoML,
        valorLiq: origem.valorLiq,
        valorFrete: origem.valorFrete,
        valorTaxas: origem.valorTaxas,
        pesoLiquido: origem.pesoLiquido,
        pesoBruto: origem.pesoBruto,
        largura: origem.largura,
        altura: origem.altura,
        profundidade: origem.profundidade,
        moto: origem.moto,
      },
    });
  } catch (e) { next(e); }
});

// POST /cadastro/copiar-peca/:pecaId - cria nova variacao no estoque e sincroniza Bling
cadastroRouter.post('/copiar-peca/:pecaId', requireCadastroAction('criar_pre_cadastro'), async (req, res, next) => {
  try {
    const pecaId = Number(req.params.pecaId);
    const origem = await prisma.peca.findUnique({
      where: { id: pecaId },
      include: {
        moto: {
          select: {
            id: true,
            marca: true,
            modelo: true,
            ano: true,
          },
        },
      },
    });

    if (!origem) {
      return res.status(404).json({ error: 'Peca de origem nao encontrada' });
    }
    if (origem.emPrejuizo) {
      return res.status(400).json({ error: 'Pecas em prejuizo nao podem ser copiadas.' });
    }

    const baseSku = getBaseSku(origem.idPeca);
    const detranOrigem = normalizeNullableText(origem.detranEtiqueta, { uppercase: true });

    // Quantidade de novas unidades a criar (1..20).
    const quantidade = Math.max(1, Math.min(20, Math.trunc(Number(req.body?.quantidade) || 1)));

    // Localizacao confirmada na tela (cai pra da origem se nao vier).
    const localizacaoConfirmada = req.body?.localizacao !== undefined
      ? normalizeNullableText(req.body.localizacao)
      : normalizeNullableText(origem.localizacao);

    // Etiquetas: uma por unidade quando a origem tem etiqueta. Aceita `etiquetas[]` ou `detranEtiqueta` (compat).
    const rawEtiquetas: any[] = Array.isArray(req.body?.etiquetas)
      ? req.body.etiquetas
      : (req.body?.detranEtiqueta != null ? [req.body.detranEtiqueta] : []);
    const etiquetas = rawEtiquetas.map((e) => String(normalizeNullableText(e, { uppercase: true }) || '').trim());

    if (detranOrigem) {
      const preenchidas = etiquetas.slice(0, quantidade).filter(Boolean);
      if (preenchidas.length < quantidade) {
        return res.status(400).json({ error: `Informe ${quantidade} etiqueta(s) Detran (uma por unidade) para este SKU.` });
      }
      if (new Set(preenchidas).size !== preenchidas.length) {
        return res.status(400).json({ error: 'As etiquetas Detran das novas unidades nao podem se repetir entre si.' });
      }
      if (preenchidas.some((e) => e === detranOrigem)) {
        return res.status(400).json({ error: 'A etiqueta Detran das novas unidades nao pode repetir a etiqueta da origem.' });
      }
      for (const et of preenchidas) {
        const dup = await prisma.peca.findFirst({
          where: {
            id: { not: origem.id },
            detranEtiqueta: { equals: et, mode: 'insensitive' },
            OR: [
              { idPeca: { equals: baseSku, mode: 'insensitive' } },
              { idPeca: { startsWith: `${baseSku}-` } },
            ],
          },
          select: { idPeca: true },
        });
        if (dup) return res.status(400).json({ error: `A etiqueta Detran ${et} ja esta em uso na variacao ${dup.idPeca}.` });
      }
      // Listagem comprada + nunca em outro SKU (alem da checagem da propria familia do SKU acima).
      const erroEtiquetas = await validarEtiquetasParaSku({ etiquetas: preenchidas, skuBase: baseSku, motoId: origem.motoId, jaTinha: etiquetasDoTexto(detranOrigem) });
      if (erroEtiquetas) return res.status(400).json({ error: erroEtiquetas });
    }

    const { blingProdutoId, produto } = await resolveBlingProductStateForBaseSku(baseSku);

    // Cria as N novas unidades, copiando os dados da origem (incl. FOTO de capa) e a localizacao confirmada.
    const ids = await listRelatedSkuIdsForBase(baseSku);
    const criadas: { id: number; idPeca: string }[] = [];
    for (let i = 0; i < quantidade; i += 1) {
      const novoId = getNextVariantSku(baseSku, ids);
      ids.push(novoId.toUpperCase());
      const nova = await prisma.peca.create({
        data: {
          motoId: origem.motoId,
          idPeca: novoId,
          descricao: origem.descricao,
          localizacao: localizacaoConfirmada,
          detranEtiqueta: detranOrigem ? (etiquetas[i] || null) : null,
          fotoCapaNome: origem.fotoCapaNome,
          fotoCapaArquivo: origem.fotoCapaArquivo,
          mercadoLivreItemId: origem.mercadoLivreItemId || null,
          mercadoLivreLink: origem.mercadoLivreLink || null,
          shopeeCategoriaId: (origem as any).shopeeCategoriaId || null,
          magaluCategoriaId: (origem as any).magaluCategoriaId || null,
          nuvemshopCategoriaId: (origem as any).nuvemshopCategoriaId || null,
          nuvemshopTags: (origem as any).nuvemshopTags || null,
          precoML: Number(origem.precoML || 0),
          valorLiq: Number(origem.valorLiq || 0),
          valorFrete: Number(origem.valorFrete || 0),
          valorTaxas: Number(origem.valorTaxas || 0),
          disponivel: true,
          emPrejuizo: false,
          dataVenda: null,
          blingPedidoId: null,
          blingPedidoNum: null,
          pesoLiquido: origem.pesoLiquido != null ? Number(origem.pesoLiquido) : null,
          pesoBruto: origem.pesoBruto != null ? Number(origem.pesoBruto) : (origem.pesoLiquido != null ? Number(origem.pesoLiquido) : null),
          largura: origem.largura != null ? Number(origem.largura) : null,
          altura: origem.altura != null ? Number(origem.altura) : null,
          profundidade: origem.profundidade != null ? Number(origem.profundidade) : null,
          numeroPeca: normalizeNullableText(origem.numeroPeca),
          cadastro: new Date(),
        },
        select: { id: true, idPeca: true },
      });
      criadas.push(nova);
    }

    const detranConcat = await buildDetranEtiquetaConcatForBaseSku(baseSku);
    const blingPayload = buildBlingProdutoPayloadFromCurrent(produto, {
      largura: origem.largura != null ? Number(origem.largura) : null,
      altura: origem.altura != null ? Number(origem.altura) : null,
      profundidade: origem.profundidade != null ? Number(origem.profundidade) : null,
      pesoLiquido: origem.pesoLiquido != null ? Number(origem.pesoLiquido) : null,
      localizacao: localizacaoConfirmada,
      numeroPeca: normalizeNullableText(origem.numeroPeca),
      detranEtiqueta: detranConcat,
      estoqueDelta: quantidade,
    });

    let produtoAtualizadoNoBling = false;
    let estoqueDisponivel = 0;

    try {
      await blingReq(`/produtos/${blingProdutoId}`, {
        method: 'PUT',
        body: JSON.stringify(blingPayload),
      });
      produtoAtualizadoNoBling = true;

      // Saldo do Bling = quantidade DISPONIVEL no ANB para o SKU base (fonte da verdade = ANB).
      estoqueDisponivel = await prisma.peca.count({
        where: {
          OR: [
            { idPeca: { equals: baseSku, mode: 'insensitive' } },
            { idPeca: { startsWith: `${baseSku}-` } },
          ],
          disponivel: true,
          emPrejuizo: false,
        },
      });
      await lancarEstoqueNoBling({
        blingProdutoId,
        quantidade: estoqueDisponivel,
        preco: Number(origem.precoML || 0),
        observacoes: `Adicionar estoque - ${baseSku} (+${quantidade})`,
      });
    } catch (blingError: any) {
      await prisma.peca.deleteMany({ where: { id: { in: criadas.map((c) => c.id) } } }).catch(() => null);

      if (produtoAtualizadoNoBling) {
        try {
          const restorePayload = buildBlingProdutoPayloadFromCurrent(produto);
          await blingReq(`/produtos/${blingProdutoId}`, {
            method: 'PUT',
            body: JSON.stringify(restorePayload),
          });
        } catch (restoreError: any) {
          console.error('[adicionar-estoque] Falha ao reverter produto no Bling:', restoreError?.message);
        }
      }

      const failure = buildCadastroBlingErrorResponse(blingError);
      return res.status(failure.status).json({
        ...failure.body,
        error: `Falha ao adicionar estoque e sincronizar com o Bling: ${failure.body.error}`,
      });
    }

    res.status(201).json({
      ok: true,
      quantidade,
      criados: criadas.map((c) => c.idPeca),
      novoIdPeca: criadas[0]?.idPeca,
      detranEtiquetaEnviada: detranConcat,
      estoqueDisponivel,
    });
  } catch (e) { next(e); }
});

// POST /cadastro/fotos/buscar
cadastroRouter.post('/fotos/buscar', async (req, res, next) => {
  try {
    const result = await buscarCadastroFotos(req.body || {});
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e?.message || 'Erro ao buscar fotos.' });
  }
});

// POST /cadastro/fotos/anb
cadastroRouter.post('/fotos/anb', async (req, res, next) => {
  try {
    const result = await buscarCadastroFotosAnb(req.body || {});
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e?.message || 'Erro ao buscar materiais ANB.' });
  }
});

// POST /cadastro/fotos/verificar-sku
cadastroRouter.post('/fotos/verificar-sku', async (req, res, next) => {
  try {
    const result = await verificarCadastroFotoSku(req.body || {});
    res.json(result);
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e?.message || 'Erro ao verificar fotos do SKU.' });
  }
});

// POST /cadastro/fotos/processar
cadastroRouter.post('/fotos/processar', requireCadastroAction('enviar_fotos'), async (req, res, next) => {
  try {
    const { linhas } = req.body || {};
    const result = await processarCadastroFotos(linhas || []);
    res.json(result);
  } catch (e) { next(e); }
});

// POST /cadastro/fotos/drive
cadastroRouter.post('/fotos/drive', async (req, res, next) => {
  try {
    const result = await buscarCadastroFotosDrive(req.body || {});
    res.json(result);
  } catch (e) { next(e); }
});

// Pendencias de um SKU do pre-cadastro (dados + imagens). Usada pelo Resumo de status e pelo Relatorio Operacional.
async function avaliarPendencias(p: any, base: string, zipSkus: Set<string>, ctxEtiquetas: any) {
  const dadosFaltando: string[] = [];
  if (p.peso == null || p.largura == null || p.altura == null || p.profundidade == null) dadosFaltando.push('dimensões');
  if (p.numeroPeca == null || String(p.numeroPeca).trim() === '') dadosFaltando.push('nº peça');
  if (p.localizacao == null || String(p.localizacao).trim() === '') dadosFaltando.push('localização');
  if (!(Number(p.precoVenda) > 0)) dadosFaltando.push('preço');
  if (etiquetaDetranForaDoPadrao(p.detranEtiqueta)) dadosFaltando.push('Etiqueta Detran');
  if (ctxEtiquetas) {
    const divergencias = ctxEtiquetas(p.idPeca, p.motoId, p.detranEtiqueta);
    if (divergencias.length) dadosFaltando.push(`divergência de etiqueta (${divergencias.join('; ')})`);
  }

  // Imagens (3 estados) — "tratada" exige 2+ arquivos com nome no padrão (Capa/02...):
  //  completo            = zip na pasta pendente OU 2+ fotos TRATADAS (Capa/02) na moto oficial
  //  pendente_tratamento = sem zip, sem tratadas, mas 2+ fotos CRUAS (nomes fora do padrão)
  //  sem_fotos           = nenhuma, só 1 foto, ou só 1 tratada
  let imagens: 'completo' | 'pendente_tratamento' | 'sem_fotos' = 'sem_fotos';
  let motivo = 'sem fotos';
  let falhou = false;
  if (zipSkus.has(base)) { imagens = 'completo'; motivo = 'zip na pasta'; }
  else {
    let tratadas = 0;
    let cruas = 0;
    try { const r = await analisarFotosSku(Number(p.motoId), base); tratadas = r.tratadas; cruas = r.cruas; } catch { falhou = true; }
    if (tratadas >= 2) { imagens = 'completo'; motivo = `${tratadas} fotos tratadas`; }
    else if (cruas >= 2) { imagens = 'pendente_tratamento'; motivo = `${cruas} fotos cruas sem zip`; }
    else { imagens = 'sem_fotos'; motivo = (tratadas + cruas) === 1 ? '1 foto (insuficiente)' : 'sem fotos'; }
  }
  return { dadosFaltando, imagens, motivo, falhou };
}

// Relatorio Operacional: fotografa as pendencias do que esta parado (a cada 3h ou pelo botao "Verificar agora").
async function verificarPendenciasPreCadastro() {
  if (estadoVerificacao.rodando) return;
  estadoVerificacao.rodando = true;
  estadoVerificacao.erro = '';
  try {
    const pecas: any[] = await prisma.cadastroPeca.findMany({
      where: { status: 'pre_cadastro' },
      select: {
        id: true, idPeca: true, motoId: true, peso: true, largura: true, altura: true, profundidade: true,
        numeroPeca: true, localizacao: true, precoVenda: true, detranEtiqueta: true, pecaRestrita: true,
      },
    } as any);
    // sem o Drive nao da pra saber das fotos: melhor nao gravar nada do que marcar tudo como "sem fotos"
    const scan = await escanearFotosDrive({});
    const zipSkus = new Set<string>();
    for (const x of (scan.pastas || [])) { const b = getBaseSku(x.sku || x.nome); if (b) zipSkus.add(b); }
    const ctxEtiquetas = await criarContextoDivergencias().catch(() => null);

    let cursor = 0;
    const worker = async () => {
      while (cursor < pecas.length) {
        const p = pecas[cursor++];
        // peca restrita nao tem anuncio nem pasta de fotos
        const fotosDispensadas = Boolean(p.pecaRestrita);
        const r = await avaliarPendencias(p, getBaseSku(p.idPeca), fotosDispensadas ? new Set([getBaseSku(p.idPeca)]) : zipSkus, ctxEtiquetas);
        if (r.falhou) continue;
        const lista = [...r.dadosFaltando];
        if (r.imagens === 'sem_fotos') lista.push('sem fotos');
        if (r.imagens === 'pendente_tratamento') lista.push('fotos sem tratamento');
        await gravarPendencias(p.id, lista);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, pecas.length || 1) }, worker));
  } catch (e: any) {
    estadoVerificacao.erro = String(e?.message || 'Falha ao verificar as pendências');
    console.error('[relatorio-operacional] verificacao de pendencias', e);
  } finally {
    estadoVerificacao.rodando = false;
  }
}

setTimeout(() => { verificarPendenciasPreCadastro(); }, 60 * 1000);
setInterval(() => { verificarPendenciasPreCadastro(); }, 3 * 60 * 60 * 1000);

// POST /cadastro/pendencias-operacional — "Verificar agora" do Relatorio Operacional (roda em segundo plano)
cadastroRouter.post('/pendencias-operacional', (_req, res) => {
  verificarPendenciasPreCadastro();
  res.json({ ok: true });
});

// GET /cadastro/resumo — status de cada SKU da lista filtrada (mesmos filtros da lista):
// dados do pré-cadastro (dimensões/nº peça/localização/preço), imagens (zip na pasta OU pasta
// movida pra oficial = completo; senão "Pendente tratamento de imagens") e cadastro no Bling.
cadastroRouter.get('/resumo', async (req, res, next) => {
  try {
    const { motoId, search, skus, semDimensoes, comDimensoes, preCadastroCompleto, somentePendentes } = req.query as any;
    const where: any = {};
    if (somentePendentes === 'true') where.status = { not: 'cadastrado' };
    if (motoId) where.motoId = Number(motoId);
    if (search) {
      const s = String(search).trim();
      where.OR = [{ idPeca: { startsWith: s, mode: 'insensitive' } }, { descricao: { contains: s, mode: 'insensitive' } }];
    }
    const skusLista = String(skus || '').split(/[\n,]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (skusLista.length) where.idPeca = { in: skusLista };
    if (semDimensoes === 'true') where.OR = [...(where.OR || []), { largura: null }, { largura: 0 }, { altura: null }, { altura: 0 }, { profundidade: null }, { profundidade: 0 }];
    if (comDimensoes === 'true') where.AND = [...(where.AND || []), { peso: { not: null } }, { largura: { not: null } }, { altura: { not: null } }, { profundidade: { not: null } }];
    if (preCadastroCompleto === 'true') where.AND = [...(where.AND || []),
      { peso: { not: null } }, { largura: { not: null } }, { altura: { not: null } }, { profundidade: { not: null } },
      { numeroPeca: { not: null } }, { localizacao: { not: null } }, { precoVenda: { gt: 0 } }, { fotoCadastroVerificada: true },
    ];

    const pecas = await prisma.cadastroPeca.findMany({
      where,
      select: {
        id: true, idPeca: true, descricao: true, motoId: true, status: true,
        peso: true, largura: true, altura: true, profundidade: true,
        numeroPeca: true, localizacao: true, precoVenda: true, fotoCadastroVerificada: true,
        detranEtiqueta: true,
        moto: { select: { marca: true, modelo: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });

    // 1 varredura ao vivo: quais SKUs têm zip na pasta pendente do Drive
    const zipSkus = new Set<string>();
    try {
      const scan = await escanearFotosDrive({});
      for (const p of (scan.pastas || [])) { const b = getBaseSku(p.sku || p.nome); if (b) zipSkus.add(b); }
    } catch { /* Drive indisponível: segue sem info de zip */ }

    // Divergencias de etiqueta (fora da listagem comprada / danificada / repetida em outro SKU), carregadas uma vez.
    const ctxEtiquetas = await criarContextoDivergencias().catch(() => null);

    // Processa com concorrência limitada (só chama o Drive por SKU quando precisa checar "pasta movida")
    const itens: any[] = new Array(pecas.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < pecas.length) {
        const idx = cursor++;
        const p = pecas[idx];
        const base = getBaseSku(p.idPeca);
        const { dadosFaltando, imagens, motivo } = await avaliarPendencias(p, base, zipSkus, ctxEtiquetas);

        const cadastrado = p.status === 'cadastrado';
        const liberada = dadosFaltando.length === 0 && imagens === 'completo';
        itens[idx] = {
          id: p.id,
          idPeca: p.idPeca,
          sku: base,
          descricao: p.descricao || '',
          moto: p.moto ? `${p.moto.marca} ${p.moto.modelo}` : '',
          cadastrado,
          dadosFaltando,
          imagens,
          motivo,
          liberada,
        };
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, pecas.length || 1) }, worker));

    const totais = {
      total: itens.length,
      liberadas: itens.filter((i) => i.liberada).length,
      pendentes: itens.filter((i) => !i.liberada).length,
      pendenteImagens: itens.filter((i) => i.imagens === 'pendente_tratamento').length,
      semFotos: itens.filter((i) => i.imagens === 'sem_fotos').length,
    };
    res.json({ ok: true, itens, totais });
  } catch (e) { next(e); }
});

// GET /cadastro/fotos-drive/scan — lista as pastas qualificadas (zip + fotos fora do padrao)
cadastroRouter.get('/fotos-drive/scan', requireCadastroAction('enviar_fotos'), async (req, res, next) => {
  try {
    const result = await escanearFotosDrive({
      sku: req.query?.sku,
      dataDe: req.query?.dataDe,
      dataAte: req.query?.dataAte,
    });
    res.json(result);
  } catch (e) { next(e); }
});

// Jobs de processamento em memoria (por pastaId) — processa em segundo plano e a tela faz polling,
// evitando timeout de requisicao em pastas com muitos arquivos.
const fotosDriveJobs = new Map<string, FotoDriveResultado>();

// POST /cadastro/fotos-drive/processar — inicia o processamento em segundo plano e retorna na hora.
cadastroRouter.post('/fotos-drive/processar', requireCadastroAction('enviar_fotos'), async (req, res, next) => {
  try {
    const pastaId = String(req.body?.pastaId || '').trim();
    if (!pastaId) return res.status(400).json({ ok: false, error: 'pastaId obrigatorio' });

    const jobAtual = fotosDriveJobs.get(pastaId);
    if (jobAtual && jobAtual.status === 'processando') {
      return res.json({ ok: true, jaRodando: true, resultado: jobAtual });
    }

    const resultado = novoResultadoFotoDrive(pastaId);
    fotosDriveJobs.set(pastaId, resultado);
    // Roda sem await — o progresso fica observavel via GET /fotos-drive/status.
    processarPastaFotosDrive(pastaId, resultado).catch((err: any) => {
      resultado.status = 'erro';
      resultado.mensagem = err?.message || String(err);
    });
    res.json({ ok: true, iniciado: true, resultado });
  } catch (e) { next(e); }
});

// GET /cadastro/fotos-drive/status?pastaId= — progresso atual do job (polling da tela).
cadastroRouter.get('/fotos-drive/status', requireCadastroAction('enviar_fotos'), async (req, res, next) => {
  try {
    const pastaId = String(req.query?.pastaId || '').trim();
    const resultado = fotosDriveJobs.get(pastaId) || null;
    res.json({ ok: !!resultado, resultado });
  } catch (e) { next(e); }
});

// POST /cadastro/fotos/enviar-manual
cadastroRouter.post('/fotos/enviar-manual', requireCadastroAction('enviar_fotos'), async (req, res, next) => {
  try {
    const result = await enviarCadastroFotosManual(req.body || {});
    res.json(result);
  } catch (e) { next(e); }
});

// POST /cadastro/fotos/camera — UMA foto tirada pela camera do celular direto na pagina, sobe
// direto na pasta de fotos pendentes do SKU no Drive (sem passar por zip/Canva). Chamada uma vez
// por foto tirada (nao mais em lote) para nao estourar o limite de tamanho de requisicao.
cadastroRouter.post('/fotos/camera', requireCadastroAction('enviar_fotos'), async (req, res, next) => {
  try {
    const result = await enviarFotoCameraPreCadastro(req.body || {});
    res.json(result);
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao enviar foto.' });
  }
});

// DELETE /cadastro/fotos/camera — apaga do Drive uma foto ja enviada pela camera (usuario
// removeu da lista depois do upload ter concluido).
cadastroRouter.delete('/fotos/camera', requireCadastroAction('enviar_fotos'), async (req, res, next) => {
  try {
    const result = await apagarFotoCameraPreCadastro(req.body || {});
    res.json(result);
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao apagar foto.' });
  }
});

// Manutencao de Fotos — substitui TODAS as fotos de anuncios ja publicados (ML e Nuvemshop) pelas
// fotos ja tratadas na pasta oficial da moto. Rodar o Fotos Drive antes e' obrigatorio. Quebrado
// em etapas pra o frontend processar 1 SKU por vez e mostrar o avanco de cada etapa na tela.
cadastroRouter.post('/fotos/manutencao/preparar', requireCadastroAction('enviar_fotos'), async (req, res, next) => {
  try {
    res.json(await prepararManutencaoFotos(req.body?.skus));
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao preparar manutencao de fotos.' });
  }
});

cadastroRouter.post('/fotos/manutencao/ml-upload', requireCadastroAction('enviar_fotos'), async (req, res, next) => {
  try {
    res.json(await manutencaoFotosMlUpload(String(req.body?.sku || '')));
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao subir fotos no Mercado Livre.' });
  }
});

cadastroRouter.post('/fotos/manutencao/ml-trocar', requireCadastroAction('enviar_fotos'), async (req, res, next) => {
  try {
    res.json(await manutencaoFotosMlTrocar(String(req.body?.itemId || ''), Array.isArray(req.body?.ids) ? req.body.ids : []));
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao trocar fotos no Mercado Livre.' });
  }
});

cadastroRouter.post('/fotos/manutencao/nuvemshop-limpar', requireCadastroAction('enviar_fotos'), async (req, res, next) => {
  try {
    res.json(await manutencaoFotosNuvemshopLimpar(String(req.body?.sku || '')));
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao apagar fotos antigas na Nuvemshop.' });
  }
});

cadastroRouter.post('/fotos/manutencao/nuvemshop-enviar', requireCadastroAction('enviar_fotos'), async (req, res, next) => {
  try {
    res.json(await manutencaoFotosNuvemshopEnviar(String(req.body?.sku || '')));
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao enviar fotos novas na Nuvemshop.' });
  }
});

// Manutencao de Fotos — capa do ANB, Shopee e Magalu (mesma ideia: 1 etapa por chamada pra tela mostrar o avanco).
cadastroRouter.post('/fotos/manutencao/anb', requireCadastroAction('enviar_fotos'), async (req, res) => {
  try { res.json(await manutencaoFotosAnb(String(req.body?.sku || ''))); }
  catch (e: any) { res.status(400).json({ error: e?.message || 'Erro ao atualizar a foto capa do ANB.' }); }
});
cadastroRouter.post('/fotos/manutencao/shopee', requireCadastroAction('enviar_fotos'), async (req, res) => {
  try { res.json(await manutencaoFotosShopee(String(req.body?.sku || ''))); }
  catch (e: any) { res.status(400).json({ error: e?.message || 'Erro ao trocar fotos na Shopee.' }); }
});
cadastroRouter.post('/fotos/manutencao/magalu', requireCadastroAction('enviar_fotos'), async (req, res) => {
  try { res.json(await manutencaoFotosMagalu(String(req.body?.sku || ''))); }
  catch (e: any) { res.status(400).json({ error: e?.message || 'Erro ao trocar fotos no Magalu.' }); }
});

// PUT /cadastro/:id
cadastroRouter.put('/:id', requireCadastroAction('editar_pre_cadastro'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const atual = await prisma.cadastroPeca.findUnique({ where: { id } });
    if (!atual) return res.status(404).json({ error: 'Não encontrado' });
    if (atual.status === 'cadastrado') return res.status(400).json({ error: 'Cadastro já finalizado — não é possível editar' });

    const { descricao, descricaoPeca, precoVenda, condicao, peso, largura, altura, profundidade, numeroPeca, numeroMotor, detranEtiqueta, tipoPecaAvulsa, tiposEtiqueta, localizacao, estoque, categoriaMLId, categoriaMLNome, urlRef, pecaRestrita, sucata } = req.body;
    const ehPecaRestritaEfetiva = pecaRestrita !== undefined ? Boolean(pecaRestrita) : (atual as any).pecaRestrita;
    const ehSucataEfetiva = sucata !== undefined ? Boolean(sucata) : (atual as any).sucata;
    const detranEtiquetaEfetiva = detranEtiqueta !== undefined ? detranEtiqueta : atual.detranEtiqueta;
    const tipoPecaAvulsaEfetivo = tipoPecaAvulsa !== undefined ? tipoPecaAvulsa : atual.tipoPecaAvulsa;
    const numeroMotorEfetivo = numeroMotor !== undefined ? numeroMotor : (atual as any).numeroMotor;
    const numeroMotorMsg = getNumeroMotorValidationMessage(detranEtiquetaEfetiva, tipoPecaAvulsaEfetivo, numeroMotorEfetivo);
    if (numeroMotorMsg) return res.status(400).json({ error: numeroMotorMsg });
    if (detranEtiqueta !== undefined) {
      const erroEtiqueta = await validarEtiquetasParaSku({ etiquetas: etiquetasDoTexto(detranEtiqueta), skuBase: atual.idPeca, motoId: atual.motoId, jaTinha: etiquetasDoTexto(atual.detranEtiqueta), modo: 'preCadastro' });
      if (erroEtiqueta) return res.status(400).json({ error: erroEtiqueta });
    }
    const data: any = {};
    if (descricao !== undefined) data.descricao = String(descricao).trim().slice(0, 60);
    if (descricaoPeca !== undefined) data.descricaoPeca = descricaoPeca || null;
    if (precoVenda !== undefined) data.precoVenda = Number(precoVenda);
    if (condicao !== undefined) data.condicao = condicao;
    if (peso !== undefined) data.peso = peso != null ? Number(peso) : null;
    if (largura !== undefined) data.largura = largura != null ? Number(largura) : null;
    if (altura !== undefined) data.altura = altura != null ? Number(altura) : null;
    if (profundidade !== undefined) data.profundidade = profundidade != null ? Number(profundidade) : null;
    if (numeroPeca !== undefined) data.numeroPeca = numeroPeca || null;
    if (numeroMotor !== undefined) data.numeroMotor = numeroMotor || null;
    if (detranEtiqueta !== undefined) data.detranEtiqueta = detranEtiqueta || null;
    if (tipoPecaAvulsa !== undefined) data.tipoPecaAvulsa = tipoPecaAvulsa || null;
    if (localizacao !== undefined) data.localizacao = localizacao || null;
    if (estoque !== undefined) data.estoque = Number(estoque);
    if (categoriaMLId !== undefined) data.categoriaMLId = categoriaMLId || null;
    if (categoriaMLNome !== undefined) data.categoriaMLNome = categoriaMLNome || null;
    // Recalcula a sugestao de categoria Shopee sempre que a descricao ou o tipo de peca mudam.
    if (descricao !== undefined || tipoPecaAvulsa !== undefined) {
      data.shopeeCategoriaId = String(sugerirShopeeCategoriaId(
        descricao !== undefined ? descricao : atual.descricao,
        tipoPecaAvulsaEfetivo,
      ));
      data.magaluCategoriaId = await sugerirMagaluCategoriaId(
        descricao !== undefined ? descricao : atual.descricao,
        tipoPecaAvulsaEfetivo,
      );
      data.nuvemshopCategoriaId = await sugerirNuvemshopCategoriaId(
        descricao !== undefined ? descricao : atual.descricao,
        tipoPecaAvulsaEfetivo,
      ).catch(() => null);
    }
    if (urlRef !== undefined) data.urlRef = urlRef || null;
    if (pecaRestrita !== undefined) data.pecaRestrita = Boolean(pecaRestrita);
    if (sucata !== undefined) data.sucata = Boolean(sucata);

    const record = await prisma.cadastroPeca.update({
      where: { id },
      data,
      include: { moto: { select: { id: true, marca: true, modelo: true, ano: true } } },
    });

    if (tiposEtiqueta) await salvarTiposEtiqueta(record.id, true, tiposEtiqueta).catch(() => null);

    // Descricao/tipo mudou: refaz as tags da Nuvemshop em segundo plano (peca restrita/sucata nao anunciam).
    if ((descricao !== undefined || tipoPecaAvulsa !== undefined) && !ehPecaRestritaEfetiva && !ehSucataEfetiva) {
      gerarTagsCadastroEmSegundoPlano(record.id);
    }

    // Renomeia a pasta do Drive quando a descrição muda (replica o nome digitado). Best-effort.
    // Peca restrita nunca teve pasta criada, entao nao tenta renomear.
    if (!ehPecaRestritaEfetiva && data.descricao !== undefined && data.descricao !== atual.descricao) {
      renomearPastaPreCadastro(record.idPeca, data.descricao).catch(() => null);
    }

    // Peca restrita nunca vai ao Bling.
    if (ehPecaRestritaEfetiva) {
      return res.json({ ...record, _blingOk: true });
    }

    // Peca de sucata tambem nunca vai ao Bling.
    if (ehSucataEfetiva) {
      return res.json({ ...record, _blingOk: true });
    }

    // Re-enviar ao Bling
    try {
      await enviarParaBling(record);
      res.json({ ...record, _blingOk: true });
    } catch (blingErr: any) {
      res.json({ ...record, _blingOk: false, _blingErro: blingErr?.message });
    }
  } catch (e) { next(e); }
});

// POST /cadastro/:id/finalizar — busca dados do Bling e lança no estoque
cadastroRouter.post('/:id/finalizar', requireCadastroAction('criar_bling'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const cadastro = await prisma.cadastroPeca.findUnique({
      where: { id },
      include: { moto: { select: { id: true, marca: true, modelo: true } } },
    });
    if (!cadastro) return res.status(404).json({ error: 'Não encontrado' });

    // Peca restrita ("Peça Restrita - Sem Revenda"): nunca foi ao Bling, entao nao ha o que
    // buscar/comparar la. Finalizar aqui so cria a(s) Peca(s) ja em prejuizo, sem passar por
    // Bling/Mercado Livre/Nuvemshop, e sem exigir blingProdutoId.
    if ((cadastro as any).pecaRestrita) {
      if (!req.body?.confirmar) {
        return res.json({
          ok: true,
          restrita: true,
          preview: {
            descricao: cadastro.descricao,
            precoVenda: Number(cadastro.precoVenda || 0),
            estoque: cadastro.estoque || 1,
          },
        });
      }

      const qtd = Number(cadastro.estoque || 1);
      const ids = gerarIdsPeca(cadastro.idPeca, qtd);
      const valor = Number(cadastro.precoVenda || 0);
      const pecasCriadas = [];

      for (const idPeca of ids) {
        const existing = await prisma.peca.findUnique({ where: { idPeca } });
        if (existing) continue;
        const peca = await (prisma as any).peca.create({
          data: {
            motoId: cadastro.motoId,
            idPeca,
            descricao: cadastro.descricao,
            precoML: valor,
            valorLiq: valor,
            valorFrete: 0,
            valorTaxas: 0,
            disponivel: false,
            emPrejuizo: true,
            localizacao: cadastro.localizacao || null,
            pesoLiquido: Number(cadastro.peso || 0),
            pesoBruto: Number(cadastro.peso || 0),
            largura: Number(cadastro.largura || 0),
            altura: Number(cadastro.altura || 0),
            profundidade: Number(cadastro.profundidade || 0),
            numeroPeca: cadastro.numeroPeca || null,
            numeroMotor: (cadastro as any).numeroMotor || null,
            shopeeCategoriaId: (cadastro as any).shopeeCategoriaId || null,
            magaluCategoriaId: (cadastro as any).magaluCategoriaId || null,
            nuvemshopCategoriaId: (cadastro as any).nuvemshopCategoriaId || null,
            nuvemshopTags: (cadastro as any).nuvemshopTags || null,
            // IDs de anuncios criados enquanto o SKU ainda era pre-cadastro passam pra Peca.
            shopeeItemId: (cadastro as any).shopeeItemId || null,
            magaluItemId: (cadastro as any).magaluItemId || null,
            nuvemshopProdutoId: (cadastro as any).nuvemshopProdutoId || null,
            cadastro: new Date(),
          },
        });
        await prisma.prejuizo.create({
          data: {
            data: new Date(),
            detalhe: `${peca.idPeca} - ${peca.descricao}`,
            motivo: 'Peça Restrita - Sem Revenda',
            valor,
            frete: 0,
            pecaId: peca.id,
          },
        });
        pecasCriadas.push(peca);
        // Cada etiqueta avulsa leva o proprio tipo de peca para a peca criada.
        await copiarTiposCadastroParaPeca(id, peca.id, peca.detranEtiqueta);
      }

      await prisma.cadastroPeca.update({ where: { id }, data: { status: 'cadastrado' } });
      await aplicarCategoriaAoFinalizar(cadastro); // categoria da Curva ABC automatica (sem IA); nunca trava a finalizacao
      return res.json({ ok: true, restrita: true, pecasCriadas });
    }

    // Peca de sucata: nunca foi ao Bling. Finalizar aqui cria a(s) Peca(s) ja disponivel (para
    // venda futura via pedido "SUCATA" agregado na Importacao de Vendas), com sucata=true.
    if ((cadastro as any).sucata) {
      if (!req.body?.confirmar) {
        return res.json({
          ok: true,
          sucata: true,
          preview: {
            descricao: cadastro.descricao,
            precoVenda: Number(cadastro.precoVenda || 0),
            estoque: cadastro.estoque || 1,
          },
        });
      }

      const qtd = Number(cadastro.estoque || 1);
      const ids = gerarIdsPeca(cadastro.idPeca, qtd);
      const valor = Number(cadastro.precoVenda || 0);
      const pecasCriadas = [];

      for (const idPeca of ids) {
        const existing = await prisma.peca.findUnique({ where: { idPeca } });
        if (existing) continue;
        const peca = await (prisma as any).peca.create({
          data: {
            motoId: cadastro.motoId,
            idPeca,
            descricao: cadastro.descricao,
            precoML: valor,
            valorLiq: valor,
            valorFrete: 0,
            valorTaxas: 0,
            disponivel: true,
            emPrejuizo: false,
            sucata: true,
            localizacao: cadastro.localizacao || null,
            pesoLiquido: Number(cadastro.peso || 0),
            pesoBruto: Number(cadastro.peso || 0),
            largura: Number(cadastro.largura || 0),
            altura: Number(cadastro.altura || 0),
            profundidade: Number(cadastro.profundidade || 0),
            numeroPeca: cadastro.numeroPeca || null,
            numeroMotor: (cadastro as any).numeroMotor || null,
            shopeeCategoriaId: (cadastro as any).shopeeCategoriaId || null,
            magaluCategoriaId: (cadastro as any).magaluCategoriaId || null,
            nuvemshopCategoriaId: (cadastro as any).nuvemshopCategoriaId || null,
            nuvemshopTags: (cadastro as any).nuvemshopTags || null,
            // IDs de anuncios criados enquanto o SKU ainda era pre-cadastro passam pra Peca.
            shopeeItemId: (cadastro as any).shopeeItemId || null,
            magaluItemId: (cadastro as any).magaluItemId || null,
            nuvemshopProdutoId: (cadastro as any).nuvemshopProdutoId || null,
            cadastro: new Date(),
          },
        });
        pecasCriadas.push(peca);
      }

      await prisma.cadastroPeca.update({ where: { id }, data: { status: 'cadastrado' } });
      await aplicarCategoriaAoFinalizar(cadastro); // categoria da Curva ABC automatica (sem IA); nunca trava a finalizacao
      return res.json({ ok: true, sucata: true, pecasCriadas });
    }

    if (!cadastro.blingProdutoId) return res.status(400).json({ error: 'Produto não foi enviado ao Bling ainda' });

    // Busca dados atuais do produto no Bling
    const blingData = await blingReq(`/produtos/${cadastro.blingProdutoId}`);
    const b = blingData?.data || {};

    // Busca link do anúncio ML no Bling — tenta primeiro a API de Anuncios (mais confiavel, pega
    // anuncio publicado direto pelo Bling sem passar pela integracao de anuncios do ANB), cai pro
    // vinculo legado (produtos/lojas, detail, produto) se ela nao achar nada. Mesma resolucao do
    // botao "Atualizar Link ML" do Estoque (bling.ts), pra nao ficar cego a anuncios que so
    // aparecem no modulo novo de Anuncios do Bling.
    let mercadoLivreLink: string | null = null;
    let mercadoLivreItemId: string | null = null;
    try {
      const lojaRows = await fetchProdutoLojaLinksByProductId(Number(cadastro.blingProdutoId));
      mercadoLivreItemId = (await resolveMercadoLivreItemIdViaAnuncios(Number(cadastro.blingProdutoId), lojaRows))
        || resolveBlingMercadoLivreItemId(null, b, lojaRows);
      mercadoLivreLink = mercadoLivreItemId
        ? (await getMercadoLivreItemPermalink(mercadoLivreItemId)) || buildMercadoLivreItemLink(mercadoLivreItemId)
        : (await resolveBlingMercadoLivreLinkWithFallback(null, b, lojaRows)).link;
    } catch { /* sem anuncio ainda */ }

    // Busca config de taxa e frete
    const cfgProdutos = await prisma.blingConfig.findFirst();
    const fretePadrao = Number((cfgProdutos as any)?.fretePadrao || 29.9);
    const taxaPadraoPct = Number((cfgProdutos as any)?.taxaPadraoPct || 17);

    const precoML = Number(b.preco || cadastro.precoVenda);
    const frete = req.body.frete != null ? Number(req.body.frete) : fretePadrao;
    const taxaPct = req.body.taxaPct != null ? Number(req.body.taxaPct) : taxaPadraoPct;
    const valorTaxas = parseFloat((precoML * taxaPct / 100).toFixed(2));
    const valorLiq = parseFloat((precoML - frete - valorTaxas).toFixed(2));
    const fotoCapaArquivoRaw = req.body?.fotoCapa ? String(req.body.fotoCapa) : null;
    const fotoCapaNomeRaw = req.body?.fotoCapaNome ? String(req.body.fotoCapaNome).trim() : null;

    // Monta diff entre Bling e ANB
    const diff: Record<string, { bling: any; anb: any }> = {};
    if (b.nome && b.nome !== cadastro.descricao) diff.descricao = { bling: b.nome, anb: cadastro.descricao };
    if (b.preco && Number(b.preco) !== Number(cadastro.precoVenda)) diff.precoVenda = { bling: b.preco, anb: cadastro.precoVenda };
    const bPeso = b.pesoLiquido || 0;
    if (bPeso && Number(bPeso) !== Number(cadastro.peso || 0)) diff.peso = { bling: bPeso, anb: cadastro.peso };
    const bLargura = b.dimensoes?.largura || 0;
    if (bLargura && Number(bLargura) !== Number(cadastro.largura || 0)) diff.largura = { bling: bLargura, anb: cadastro.largura };
    const bAltura = b.dimensoes?.altura || 0;
    if (bAltura && Number(bAltura) !== Number(cadastro.altura || 0)) diff.altura = { bling: bAltura, anb: cadastro.altura };
    const bProf = b.dimensoes?.profundidade || 0;
    if (bProf && Number(bProf) !== Number(cadastro.profundidade || 0)) diff.profundidade = { bling: bProf, anb: cadastro.profundidade };

    if (req.body.confirmar) {
      let fotoCapaArquivo: string | null = null;
      let fotoCapaNome: string | null = null;

      if (fotoCapaArquivoRaw) {
        const preparedImage = await compressDataUrlImage(fotoCapaArquivoRaw);
        fotoCapaArquivo = preparedImage.dataUrl;
        fotoCapaNome = normalizeImageFileName(fotoCapaNomeRaw, preparedImage.extension);
      }

      // Lança peças no estoque com sufixos
      const qtd = Number(b.estoque?.saldoVirtualTotal || cadastro.estoque || 1);
      const ids = gerarIdsPeca(cadastro.idPeca, qtd);
      const pecasCriadas = [];

      // Split etiquetas detran por variação: "SP001 / SP002 / SP003" → ['SP001', 'SP002', 'SP003']
      const etiquetasArray = cadastro.detranEtiqueta
        ? cadastro.detranEtiqueta.split('/').map((e: string) => e.trim()).filter(Boolean)
        : [];

      // Sem validação de contagem: as etiquetas são distribuídas entre as unidades o mais
      // uniforme possível. estoque 1 + N etiquetas => todas na peça; estoque N => reparte.
      const gruposEtiquetas = distribuirEtiquetas(etiquetasArray, ids.length);

      for (let i = 0; i < ids.length; i++) {
        const idPeca = ids[i];
        const existing = await prisma.peca.findUnique({ where: { idPeca } });
        if (existing) continue;
        const peca = await (prisma as any).peca.create({
          data: {
            motoId: cadastro.motoId,
            idPeca,
            descricao: b.nome || cadastro.descricao,
            precoML,
            valorLiq,
            valorFrete: frete,
            valorTaxas,
            disponivel: true,
            emPrejuizo: false,
            localizacao: b.estoque?.localizacao || cadastro.localizacao || null,
            mercadoLivreLink: mercadoLivreLink || null,
            mercadoLivreItemId: mercadoLivreItemId || null,
            pesoLiquido: bPeso || Number(cadastro.peso || 0),
            pesoBruto: bPeso || Number(cadastro.peso || 0),
            largura: bLargura || Number(cadastro.largura || 0),
            altura: bAltura || Number(cadastro.altura || 0),
            profundidade: bProf || Number(cadastro.profundidade || 0),
            numeroPeca: cadastro.numeroPeca || null,
            numeroMotor: (cadastro as any).numeroMotor || null,
            shopeeCategoriaId: (cadastro as any).shopeeCategoriaId || null,
            magaluCategoriaId: (cadastro as any).magaluCategoriaId || null,
            nuvemshopCategoriaId: (cadastro as any).nuvemshopCategoriaId || null,
            nuvemshopTags: (cadastro as any).nuvemshopTags || null,
            // IDs de anuncios criados enquanto o SKU ainda era pre-cadastro passam pra Peca.
            shopeeItemId: (cadastro as any).shopeeItemId || null,
            magaluItemId: (cadastro as any).magaluItemId || null,
            nuvemshopProdutoId: (cadastro as any).nuvemshopProdutoId || null,
            tipoPecaAvulsa: cadastro.tipoPecaAvulsa || null,
            // Cada unidade recebe seu grupo de etiquetas (1 ou mais), juntas por " / ".
            detranEtiqueta: (gruposEtiquetas[i] && gruposEtiquetas[i].length)
              ? gruposEtiquetas[i].join(' / ')
              : null,
            cadastro: new Date(),
          },
        });
        if (fotoCapaArquivo) {
          await prisma.peca.update({
            where: { id: peca.id },
            data: {
              fotoCapaNome: fotoCapaNome || null,
              fotoCapaArquivo: fotoCapaArquivo,
            },
          });
        }
        pecasCriadas.push(peca);
      }

      await prisma.cadastroPeca.update({ where: { id }, data: { status: 'cadastrado' } });
      await aplicarCategoriaAoFinalizar(cadastro); // categoria da Curva ABC automatica (sem IA); nunca trava a finalizacao

      // Etiqueta avulsa recém-criada precisa de ativação no DETRAN → entra na fila do e-mail agrupado (best-effort).
      const tiposCadastroEtq = await lerTiposEtiqueta(id, true);
      if (cadastro.tipoPecaAvulsa || Object.keys(tiposCadastroEtq).length) {
        try {
          const motoAtivacao = await prisma.moto.findUnique({
            where: { id: cadastro.motoId },
            select: { marca: true, modelo: true, renavam: true, placa: true, chassi: true, notaFiscalEntrada: true, notaFiscalEntradaData: true, detranCartelaId: true } as any,
          }) as any;
          // Só etiquetas avulsas precisam de ativação. Cartela = posição 001-034 E base == prefixo da moto.
          const cartelaBase = String(motoAtivacao?.detranCartelaId || '').trim();
          const ehCartelaDaMoto = (etq: string) => {
            const s = String(etq || '').trim();
            if (!cartelaBase || s.length <= 3) return false;
            const pos = Number(s.slice(-3));
            return pos >= 1 && pos <= 34 && s.slice(0, -3) === cartelaBase;
          };
          const itensAtivacao = pecasCriadas.flatMap((p: any) =>
            String(p.detranEtiqueta || '')
              .split('/')
              .map((e: string) => e.trim())
              .filter(Boolean)
              .filter((etq: string) => !ehCartelaDaMoto(etq))
              .map((etq: string) => ({
                pecaId: p.id,
                idPeca: p.idPeca,
                descricao: p.descricao,
                etiqueta: etq,
                tipoPeca: tiposCadastroEtq[String(etq).trim().toUpperCase()] || cadastro.tipoPecaAvulsa,
                motoLabel: motoAtivacao ? [motoAtivacao.marca, motoAtivacao.modelo].filter(Boolean).join(' ') : null,
                renavam: motoAtivacao?.renavam || null,
                placa: motoAtivacao?.placa || null,
                chassi: motoAtivacao?.chassi || null,
                notaFiscalEntrada: motoAtivacao?.notaFiscalEntrada || null,
                notaFiscalEntradaData: motoAtivacao?.notaFiscalEntradaData || null,
              })),
          );
          await enfileirarEmailAtivacao(itensAtivacao);
        } catch (err) {
          console.error('[ativacao-email] falha ao enviar alerta de ativacao:', err);
        }
      }

      return res.json({ ok: true, pecasCriadas, diff });
    }

    // Só preview — retorna dados do Bling + diff + cálculo financeiro
    res.json({
      ok: true,
      preview: {
        descricao: b.nome || cadastro.descricao,
        precoML,
        frete,
        taxaPct,
        valorTaxas,
        valorLiq,
        peso: bPeso,
        largura: bLargura,
        altura: bAltura,
        profundidade: bProf,
        localizacao: b.estoque?.localizacao || cadastro.localizacao,
        estoque: b.estoque?.saldoVirtualTotal || cadastro.estoque,
        detranEtiqueta: cadastro.detranEtiqueta || null,
        fretePadrao,
        taxaPadraoPct,
        mercadoLivreLink,
        mercadoLivreItemId,
      },
      diff,
    });
  } catch (e) { next(e); }
});

// POST /cadastro/sync-bling-peca — atualiza campos físicos de uma peça diretamente no Bling
// Aceita blingProdutoId direto OU sku para buscar automaticamente
cadastroRouter.post('/sync-bling-peca', async (req, res, next) => {
  try {
    let {
      blingProdutoId,
      sku,
      largura,
      altura,
      profundidade,
      pesoLiquido,
      localizacao,
      detranEtiqueta,
      numeroPeca,
      concatDetranEtiquetasVariacoes,
      precoML,
      descricao,
    } = req.body;
    const baseSku = getBaseSku(sku);

    // Se veio SKU mas não blingProdutoId, resolve pelo CadastroPeca
    if (!blingProdutoId && sku) {
      const cadastro = await prisma.cadastroPeca.findFirst({
        where: { idPeca: { equals: baseSku, mode: 'insensitive' } },
        select: { blingProdutoId: true },
      });
      if (cadastro?.blingProdutoId) {
        blingProdutoId = cadastro.blingProdutoId;
      } else {
        // Tenta buscar direto no Bling pelo código/SKU
        const blingSearch = await blingReq(`/produtos?criterio=2&tipo=P&codigo=${encodeURIComponent(baseSku)}&pagina=1&limite=5`);
        const blingItems = blingSearch?.data || [];
        const found = blingItems.find((p: any) => String(p.codigo || '').toUpperCase() === baseSku);
        if (found) blingProdutoId = String(found.id);
      }
    }

    if (!blingProdutoId) {
      return res.status(404).json({ ok: false, error: `Produto não encontrado no Bling para SKU: ${sku}` });
    }

    // Busca produto atual no Bling para manter campos obrigatórios
    const blingAtual = await blingReq(`/produtos/${blingProdutoId}`);
    const b = blingAtual?.data;
    if (!b) return res.status(404).json({ error: 'Produto não encontrado no Bling' });

    // Monta payload: copia produto inteiro do Bling, sobrepõe só o que veio na requisição
    const BLING_READONLY = ['id', 'dataCriacao', 'dataAlteracao', 'imagemURL', 'imagens', 'depositos', 'variacoes', 'estrutura', 'categorias', 'anexos'];
    const payload: any = { ...b };
    for (const f of BLING_READONLY) delete payload[f];

    // Campos SEMPRE fixos — independente do que estiver no Bling
    payload.unidade = 'UN';
    payload.tipoProducao = 'T';
    payload.tributacao = { ...(b.tributacao || {}), ncm: '87141000', cest: '01.076.00' };

    // Sobrepõe só os campos que vieram na requisição
    if (descricao != null) payload.nome = String(descricao);
    if (precoML != null) payload.preco = Number(precoML);
    if (pesoLiquido != null) { payload.pesoLiquido = Number(pesoLiquido); payload.pesoBruto = Number(pesoLiquido); }
    if (largura != null || altura != null || profundidade != null) {
      payload.dimensoes = {
        largura: largura != null ? Number(largura) : Number(b.dimensoes?.largura || 0),
        altura: altura != null ? Number(altura) : Number(b.dimensoes?.altura || 0),
        profundidade: profundidade != null ? Number(profundidade) : Number(b.dimensoes?.profundidade || 0),
        unidadeMedida: b.dimensoes?.unidadeMedida || 2,
      };
    }
    if (localizacao != null) {
      payload.estoque = {
        ...b.estoque,
        localizacao: String(localizacao || ''),
      };
    }

    // Campos customizados — merge com os existentes no Bling, sobrepõe só os que vieram
    const ccExistentes: any[] = Array.isArray(b.camposCustomizados) ? b.camposCustomizados : [];
    const ccMap = new Map(ccExistentes.map((c: any) => [Number(c.idCampoCustomizado), c.valor]));
    const shouldConcatDetranEtiquetas = Boolean(concatDetranEtiquetasVariacoes && baseSku);
    const detranEtiquetaParaBling = shouldConcatDetranEtiquetas
      ? await buildDetranEtiquetaConcatForBaseSku(baseSku)
      : (detranEtiqueta || '');
    if (numeroPeca !== undefined) ccMap.set(2821431, numeroPeca || '');
    if (detranEtiqueta !== undefined || shouldConcatDetranEtiquetas) {
      ccMap.set(5979929, detranEtiquetaParaBling);
    }
    if (ccMap.size > 0) {
      payload.camposCustomizados = Array.from(ccMap.entries()).map(([id, valor]) => ({ idCampoCustomizado: id, valor }));
    }

    console.log('[sync-bling-peca] PUT produto', blingProdutoId);
    await blingReq(`/produtos/${blingProdutoId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });

    res.json({ ok: true, detranEtiquetaEnviada: detranEtiquetaParaBling });
  } catch (e: any) {
    console.error('[sync-bling-peca] Erro:', e?.message);
    res.status(400).json({ ok: false, error: e?.message });
  }
});

// Sincroniza precoML e/ou descricao (titulo do anuncio) com Bling, Mercado Livre e Nuvemshop.
// Sem rollback: cada plataforma retorna seu proprio resultado (ex.: ML pode bloquear
// alteracao de titulo em anuncio com venda; Bling/Nuvemshop seguem atualizados).
// Extraida como funcao (nao so rota) para ser reaproveitada pela reversao automatica
// de desconto ao cliente (backend/src/lib/reversao-preco-desconto.ts).
export async function syncPrecoPlataformas(skuInput: string, opts: { precoML?: number; descricao?: string }) {
  const sku       = String(skuInput || '').trim().toUpperCase();
  const temPreco  = opts.precoML !== undefined && opts.precoML !== null;
  const precoML   = Number(opts.precoML);
  const descricao = String(opts.descricao || '').trim();

  if (!sku)                                                  return { ok: false, resultados: {}, error: 'sku obrigatorio' };
  if (!temPreco && !descricao)                               return { ok: false, resultados: {}, error: 'informe precoML e/ou descricao' };
  if (temPreco && (!Number.isFinite(precoML) || precoML < 0)) return { ok: false, resultados: {}, error: 'precoML invalido' };

  const baseSku = getBaseSku(sku);
  const BLING_READONLY = ['id', 'dataCriacao', 'dataAlteracao', 'imagemURL', 'imagens', 'depositos', 'variacoes', 'estrutura', 'categorias', 'anexos'];

  type PlataformaResultado = { ok: boolean; error?: string; semAnuncio?: boolean };
  const resultados: Record<string, PlataformaResultado> = {};

    // ── 1. Bling ──────────────────────────────────────────────────────────────
    try {
      // Resolve blingProdutoId via CadastroPeca ou busca no Bling
      let blingProdutoId: string | null = null;
      const cadastro = await prisma.cadastroPeca.findFirst({
        where: { idPeca: { equals: baseSku, mode: 'insensitive' } },
        select: { blingProdutoId: true },
      });
      if (cadastro?.blingProdutoId) {
        blingProdutoId = cadastro.blingProdutoId;
      } else {
        const blingSearch = await blingReq(`/produtos?criterio=2&tipo=P&codigo=${encodeURIComponent(baseSku)}&pagina=1&limite=5`);
        const found = (blingSearch?.data || []).find((p: any) => String(p.codigo || '').toUpperCase() === baseSku);
        if (found) blingProdutoId = String(found.id);
      }

      if (!blingProdutoId) {
        resultados.bling = { ok: false, error: 'Produto nao encontrado no Bling' };
      } else {
        const blingAtual = await blingReq(`/produtos/${blingProdutoId}`);
        const b = blingAtual?.data;
        if (!b) throw new Error('Produto nao carregado do Bling');
        const payload: any = { ...b };
        for (const f of BLING_READONLY) delete payload[f];
        if (temPreco) payload.preco = precoML;
        if (descricao) payload.nome = descricao;
        payload.unidade      = 'UN';
        payload.tipoProducao = 'T';
        payload.tributacao   = { ...(b.tributacao || {}), ncm: '87141000', cest: '01.076.00' };
        await blingReq(`/produtos/${blingProdutoId}`, { method: 'PUT', body: JSON.stringify(payload) });
        resultados.bling = { ok: true };
      }
    } catch (e: any) {
      resultados.bling = { ok: false, error: e?.message || 'Erro desconhecido' };
    }

    // ── 2. Mercado Livre ──────────────────────────────────────────────────────
    try {
      const pecaComML = await prisma.peca.findFirst({
        where: {
          OR: [
            { idPeca: { equals: baseSku, mode: 'insensitive' } },
            { idPeca: { startsWith: `${baseSku}-`, mode: 'insensitive' } },
          ],
          mercadoLivreItemId: { not: null },
        },
        select: { mercadoLivreItemId: true },
      });
      const mlItemId = pecaComML?.mercadoLivreItemId;
      if (!mlItemId) {
        resultados.ml = { ok: false, error: 'Anuncio ML nao encontrado para este SKU' };
      } else {
        // Pre-checa o anuncio: o ML limita o titulo a 60 caracteres e, em anuncios com
        // family_name (sistema de familias/catalogo novo), o titulo e alterado via family_name.
        // Em anuncio classico com venda, o titulo e bloqueado pela regra do ML.
        let tituloBloqueado = '';
        let campoTitulo: 'title' | 'family_name' = 'title';
        if (descricao && descricao.length > 60) {
          tituloBloqueado = `titulo com ${descricao.length} caracteres (limite do ML e 60)`;
        }
        if (descricao && !tituloBloqueado) {
          try {
            const item = await mercadoLivreReq(`/items/${encodeURIComponent(mlItemId)}?attributes=sold_quantity,catalog_listing,status,family_name`);
            if (item?.family_name) {
              campoTitulo = 'family_name';
            } else if (Number(item?.sold_quantity || 0) > 0) {
              tituloBloqueado = 'anuncio ja tem venda (regra do ML)';
            } else if (item?.catalog_listing) {
              tituloBloqueado = 'anuncio de catalogo nao permite titulo proprio';
            }
          } catch { /* se o pre-check falhar, tenta enviar mesmo assim */ }
        }

        const mlBody: any = {};
        if (temPreco) mlBody.price = precoML;
        // Anuncio classico: titulo vai no PUT geral do item.
        if (descricao && !tituloBloqueado && campoTitulo === 'title') mlBody.title = descricao;

        try {
          if (Object.keys(mlBody).length) {
            await mercadoLivreReq(`/items/${encodeURIComponent(mlItemId)}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(mlBody),
            });
          }
          // Anuncio com familia (User Products): o titulo e alterado no endpoint dedicado
          // PUT /items/{id}/family_name — o ML recalcula o title a partir dele.
          if (descricao && !tituloBloqueado && campoTitulo === 'family_name') {
            try {
              await mercadoLivreReq(`/items/${encodeURIComponent(mlItemId)}/family_name`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ family_name: descricao }),
              });
            } catch (famErr: any) {
              resultados.ml = { ok: false, error: `${temPreco ? 'Preco atualizado, mas o ' : 'O '}titulo (family_name) foi recusado pelo ML: ${famErr?.message || 'bloqueio da API'}` };
            }
          }
          if (!resultados.ml) {
            resultados.ml = tituloBloqueado
              ? { ok: false, error: `Titulo nao alterado: ${tituloBloqueado}.${temPreco ? ' Preco atualizado normalmente.' : ''}` }
              : { ok: true };
          }
        } catch (mlErr: any) {
          // Fallback: se o PUT combinado falhou por causa do titulo, reenvia so o preco.
          if (mlBody.title && temPreco) {
            await mercadoLivreReq(`/items/${encodeURIComponent(mlItemId)}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ price: precoML }),
            });
            resultados.ml = { ok: false, error: `Preco atualizado, mas o titulo foi recusado pelo ML: ${mlErr?.message || 'bloqueio da API'}` };
          } else {
            throw mlErr;
          }
        }
      }
    } catch (e: any) {
      resultados.ml = { ok: false, error: e?.message || 'Erro desconhecido' };
    }

    // ── 3. Nuvemshop ──────────────────────────────────────────────────────────
    try {
      const produto = await buscarProdutoNuvemshopPorSku(baseSku, true);
      if (!produto) {
        resultados.nuvemshop = { ok: false, error: 'Produto nao encontrado no Nuvemshop' };
      } else {
        // Titulo fica no PRODUTO (name.pt); preco fica na VARIANTE — chamadas separadas.
        if (descricao) {
          await nuvemReq(`/products/${produto.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: { pt: descricao } }),
          });
        }
        if (temPreco) {
          const variants: any[] = produto.variants || [];
          const variant = variants.find((v: any) =>
            String(v.sku || '').trim().toUpperCase() === baseSku
          );
          if (!variant) {
            resultados.nuvemshop = { ok: false, error: 'Variante com SKU nao encontrada no Nuvemshop' };
          } else {
            await nuvemReq(`/products/${produto.id}/variants/${variant.id}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ price: precoML.toFixed(2) }),
            });
          }
        }
        if (!resultados.nuvemshop) resultados.nuvemshop = { ok: true };
      }
    } catch (e: any) {
      resultados.nuvemshop = { ok: false, error: e?.message || 'Erro desconhecido' };
    }

    // ── 4. Shopee ─────────────────────────────────────────────────────────────
    // update_price (preco) e update_item (titulo, max 120). Sem anuncio Shopee no SKU = nada a fazer (nao conta como falha).
    try {
      const baseAnuncio: any = await carregarAnuncioBase(baseSku);
      const shopeeItemId = baseAnuncio?.shopeeItemId;
      if (!shopeeItemId) {
        resultados.shopee = { ok: true, semAnuncio: true } as any;
      } else {
        if (temPreco) {
          const pr: any = await shopeeReq('/api/v2/product/update_price', { method: 'POST', body: { item_id: Number(shopeeItemId), price_list: [{ model_id: 0, original_price: Number(precoML.toFixed(2)) }] } });
          const falha = pr?.response?.failure_list?.[0];
          if (falha) throw new Error(`preco recusado pela Shopee: ${falha.failed_reason || 'falha'}`);
        }
        if (descricao) await shopeeReq('/api/v2/product/update_item', { method: 'POST', body: { item_id: Number(shopeeItemId), item_name: descricao.slice(0, 120) } });
        resultados.shopee = { ok: true };
      }
    } catch (e: any) {
      resultados.shopee = { ok: false, error: e?.message || 'Erro desconhecido' };
    }

    // ── 5. Magalu ─────────────────────────────────────────────────────────────
    // Preco: POST/PATCH em /prices (idempotente). Titulo: PATCH do SKU, sem a palavra USADO (regra do Magalu). Sem SKU no Magalu = ignora.
    try {
      const baseAnuncio: any = await carregarAnuncioBase(baseSku);
      if (!baseAnuncio?.magaluItemId) {
        resultados.magalu = { ok: true, semAnuncio: true } as any;
      } else {
        if (temPreco) await magaluSetPrice(baseSku, precoML);
        if (descricao) {
          try {
            await magaluAtualizarConteudoSku(baseSku, { title: prepararTituloMagalu(descricao).titulo.slice(0, 150) });
          } catch (tErr: any) {
            const msg = String(tErr?.message || tErr);
            // 409: o Magalu esta analisando o SKU; o titulo pode ja ter sido aplicado.
            resultados.magalu = { ok: false, error: `${temPreco ? 'Preco atualizado, mas o ' : 'O '}titulo nao foi confirmado${/409/.test(msg) ? ' (Magalu esta analisando o SKU agora; confira em alguns minutos)' : `: ${msg.slice(0, 140)}`}` };
          }
        }
        if (!resultados.magalu) resultados.magalu = { ok: true };
      }
    } catch (e: any) {
      resultados.magalu = { ok: false, error: e?.message || 'Erro desconhecido' };
    }

  const todosOk = Object.values(resultados).every(r => r.ok);
  console.log(`[sync-preco-plataformas] SKU ${baseSku}${temPreco ? ` preço R$${precoML}` : ''}${descricao ? ' + titulo' : ''}:`, JSON.stringify(resultados));
  return { ok: todosOk, resultados };
}

// ── POST /cadastro/sync-preco-plataformas ─────────────────────────────────────
// Body: { sku, precoML?, descricao? } — pelo menos um dos dois.
cadastroRouter.post('/sync-preco-plataformas', async (req, res, next) => {
  try {
    const resultado = await syncPrecoPlataformas(req.body?.sku, {
      precoML: req.body?.precoML,
      descricao: req.body?.descricao,
    });
    res.json(resultado);
  } catch (e) { next(e); }
});

// Converte o HTML do editor (corpo do anuncio) pra texto simples — o Mercado Livre so aceita
// texto puro na descricao (sem negrito/italico/etc, quebra de linha via \n).
function htmlParaTextoPlanoML(html: string) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(div|p|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Resolve o ID do produto no Bling a partir do SKU base (CadastroPeca.blingProdutoId, ou busca
// direta no Bling por codigo). Compartilhado entre leitura e gravacao da descricao longa.
async function resolverBlingProdutoIdPorSku(baseSku: string): Promise<string | null> {
  const cadastro = await prisma.cadastroPeca.findFirst({
    where: { idPeca: { equals: baseSku, mode: 'insensitive' } },
    select: { blingProdutoId: true },
  });
  if (cadastro?.blingProdutoId) return cadastro.blingProdutoId;

  const blingSearch = await blingReq(`/produtos?criterio=2&tipo=P&codigo=${encodeURIComponent(baseSku)}&pagina=1&limite=5`);
  const found = (blingSearch?.data || []).find((p: any) => String(p.codigo || '').toUpperCase() === baseSku);
  return found ? String(found.id) : null;
}

// GET /cadastro/descricao-peca?sku=XXX — le a descricao longa (corpo do anuncio) atual no Bling,
// pra preencher o editor da tela "Editar Texto" (Estoque > Acoes da peca).
cadastroRouter.get('/descricao-peca', async (req, res, next) => {
  try {
    const sku = String(req.query?.sku || '').trim().toUpperCase();
    if (!sku) return res.status(400).json({ ok: false, error: 'sku obrigatorio' });
    const baseSku = getBaseSku(sku);

    const blingProdutoId = await resolverBlingProdutoIdPorSku(baseSku);
    if (!blingProdutoId) return res.status(404).json({ ok: false, error: 'Produto nao encontrado no Bling' });

    const blingAtual = await blingReq(`/produtos/${blingProdutoId}`);
    const descricaoCurta = blingAtual?.data?.descricaoCurta || '';
    res.json({ ok: true, descricaoCurta });
  } catch (e) { next(e); }
});

// Sincroniza a descricao longa (corpo do anuncio, HTML) com Bling, Mercado Livre e Nuvemshop.
// Bling e Nuvemshop aceitam HTML; o Mercado Livre so aceita texto simples (endpoint dedicado
// /items/{id}/description), entao o HTML e convertido antes de enviar pra la. Sem rollback
// entre plataformas — cada uma retorna seu proprio resultado, igual syncPrecoPlataformas.
export async function syncDescricaoLongaPlataformas(skuInput: string, descricaoHtml: string) {
  const sku = String(skuInput || '').trim().toUpperCase();
  if (!sku) return { ok: false, resultados: {}, error: 'sku obrigatorio' };
  if (!String(descricaoHtml || '').trim()) return { ok: false, resultados: {}, error: 'descricao obrigatoria' };

  const baseSku = getBaseSku(sku);
  const BLING_READONLY = ['id', 'dataCriacao', 'dataAlteracao', 'imagemURL', 'imagens', 'depositos', 'variacoes', 'estrutura', 'categorias', 'anexos'];

  type PlataformaResultado = { ok: boolean; error?: string };
  const resultados: Record<string, PlataformaResultado> = {};

  // ── 1. Bling ──────────────────────────────────────────────────────────────
  try {
    const blingProdutoId = await resolverBlingProdutoIdPorSku(baseSku);
    if (!blingProdutoId) {
      resultados.bling = { ok: false, error: 'Produto nao encontrado no Bling' };
    } else {
      const blingAtual = await blingReq(`/produtos/${blingProdutoId}`);
      const b = blingAtual?.data;
      if (!b) throw new Error('Produto nao carregado do Bling');
      const payload: any = { ...b };
      for (const f of BLING_READONLY) delete payload[f];
      payload.descricaoCurta = descricaoHtml;
      payload.unidade      = 'UN';
      payload.tipoProducao = 'T';
      payload.tributacao   = { ...(b.tributacao || {}), ncm: '87141000', cest: '01.076.00' };
      await blingReq(`/produtos/${blingProdutoId}`, { method: 'PUT', body: JSON.stringify(payload) });
      resultados.bling = { ok: true };
    }
  } catch (e: any) {
    resultados.bling = { ok: false, error: e?.message || 'Erro desconhecido' };
  }

  // ── 2. Mercado Livre ──────────────────────────────────────────────────────
  try {
    const pecaComML = await prisma.peca.findFirst({
      where: {
        OR: [
          { idPeca: { equals: baseSku, mode: 'insensitive' } },
          { idPeca: { startsWith: `${baseSku}-`, mode: 'insensitive' } },
        ],
        mercadoLivreItemId: { not: null },
      },
      select: { mercadoLivreItemId: true },
    });
    const mlItemId = pecaComML?.mercadoLivreItemId;
    if (!mlItemId) {
      resultados.ml = { ok: false, error: 'Anuncio ML nao encontrado para este SKU' };
    } else {
      const plainText = htmlParaTextoPlanoML(descricaoHtml);
      await mercadoLivreReq(`/items/${encodeURIComponent(mlItemId)}/description?api_version=2`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plain_text: plainText }),
      });
      resultados.ml = { ok: true };
    }
  } catch (e: any) {
    resultados.ml = { ok: false, error: e?.message || 'Erro desconhecido' };
  }

  // ── 3. Nuvemshop ──────────────────────────────────────────────────────────
  try {
    const produto = await buscarProdutoNuvemshopPorSku(baseSku, true);
    if (!produto) {
      resultados.nuvemshop = { ok: false, error: 'Produto nao encontrado no Nuvemshop' };
    } else {
      await nuvemReq(`/products/${produto.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: { pt: descricaoHtml } }),
      });
      resultados.nuvemshop = { ok: true };
    }
  } catch (e: any) {
    resultados.nuvemshop = { ok: false, error: e?.message || 'Erro desconhecido' };
  }

  // ── 4. Shopee ─────────────────────────────────────────────────────────────
  // Descricao em texto puro (10 a 5000 caracteres; corta numa quebra de linha). Sem anuncio na Shopee = nada a fazer.
  try {
    const baseAnuncio: any = await carregarAnuncioBase(baseSku);
    if (!baseAnuncio?.shopeeItemId) {
      resultados.shopee = { ok: true, semAnuncio: true } as any;
    } else {
      let texto = htmlParaTextoPlanoML(descricaoHtml);
      if (texto.length > 5000) {
        const corte = texto.slice(0, 5000);
        const quebra = corte.lastIndexOf('\n');
        texto = (quebra > 4000 ? corte.slice(0, quebra) : corte).trim();
      }
      if (texto.length < 10) throw new Error('descricao muito curta para a Shopee (minimo 10 caracteres)');
      await shopeeReq('/api/v2/product/update_item', { method: 'POST', body: { item_id: Number(baseAnuncio.shopeeItemId), description: texto } });
      resultados.shopee = { ok: true };
    }
  } catch (e: any) {
    resultados.shopee = { ok: false, error: e?.message || 'Erro desconhecido' };
  }

  // ── 5. Magalu ─────────────────────────────────────────────────────────────
  // Descricao aceita HTML (50 a 7000). Aplica a troca de termos sensiveis do Magalu e, quando o titulo tem USADO, o titulo
  // original vai como 1a linha (mesma regra da criacao). Sem SKU no Magalu = nada a fazer.
  try {
    const baseAnuncio: any = await carregarAnuncioBase(baseSku);
    if (!baseAnuncio?.magaluItemId) {
      resultados.magalu = { ok: true, semAnuncio: true } as any;
    } else {
      let html = trocarTermosSensiveisMagalu(descricaoHtml);
      const tit = prepararTituloMagalu(baseAnuncio.descricao);
      if (tit.temUsado && tit.original && !html.toLowerCase().startsWith(String(tit.original).toLowerCase())) {
        html = `${tit.original}<br>${html}`;
      }
      html = html.slice(0, 7000);
      try {
        await magaluAtualizarConteudoSku(baseSku, { description: html });
        resultados.magalu = { ok: true };
      } catch (mErr: any) {
        const msg = String(mErr?.message || mErr);
        // 409: o Magalu esta analisando o SKU; a alteracao costuma ser aplicada mesmo assim.
        resultados.magalu = /409/.test(msg)
          ? { ok: true, error: 'Magalu esta analisando o SKU agora; a descricao deve ser aplicada em alguns minutos' }
          : { ok: false, error: msg.slice(0, 200) };
      }
    }
  } catch (e: any) {
    resultados.magalu = { ok: false, error: e?.message || 'Erro desconhecido' };
  }

  const todosOk = Object.values(resultados).every((r) => r.ok);
  console.log(`[sync-descricao-longa] SKU ${baseSku}:`, JSON.stringify(resultados));
  return { ok: todosOk, resultados };
}

// POST /cadastro/atualizar-descricao-peca — Body: { sku, descricaoHtml }
cadastroRouter.post('/atualizar-descricao-peca', async (req, res, next) => {
  try {
    const resultado = await syncDescricaoLongaPlataformas(req.body?.sku, req.body?.descricaoHtml);
    res.json(resultado);
  } catch (e) { next(e); }
});

// DELETE /cadastro/:id
cadastroRouter.delete('/:id', requireCadastroAction('editar_pre_cadastro'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const cadastro = await prisma.cadastroPeca.findUnique({ where: { id } });
    if (!cadastro) return res.status(404).json({ error: 'Não encontrado' });

    const forceDelete = req.query.force === 'true';
    if (forceDelete && !isBrunoAuthUser(req)) {
      return res.status(403).json({ error: 'Apenas o usuario Bruno pode eliminar linhas finalizadas do cadastro.' });
    }
    const confirmarFotos = req.query.confirmarFotos === 'true';
    const baseSku = getBaseSku(cadastro.idPeca);

    // 1) Pasta no Drive: se tiver fotos e o usuario ainda nao confirmou, pede confirmacao (nao apaga nada).
    let driveInfo: { pastaId: string | null; nome: string; fotos: number } = { pastaId: null, nome: '', fotos: 0 };
    try {
      driveInfo = await getPastaPreCadastroDoSku(baseSku);
    } catch (e: any) {
      console.error('[cadastro delete] erro ao consultar a pasta no Drive:', e?.message);
    }
    if (driveInfo.fotos > 0 && !confirmarFotos) {
      return res.status(409).json({
        ok: false,
        requiresConfirmation: true,
        fotos: driveInfo.fotos,
        message: `O SKU ${baseSku} tem ${driveInfo.fotos} foto(s) na pasta do Drive. Ao continuar, a pasta sera apagada (junto com o produto no Bling, se inativo, e o registro). Deseja continuar?`,
      });
    }

    // 2) Bling: apaga o produto somente se estiver INATIVO. O Bling exige marcar como
    //    EXCLUIDO (situacao 'E') ANTES de remover definitivamente (igual ao botao da lixeira).
    let blingDeletado = false;
    let blingMotivo = 'sem produto no Bling';
    if (cadastro.blingProdutoId) {
      let produtoAtual: any = null;
      try {
        const blingCheck = await blingReq(`/produtos/${cadastro.blingProdutoId}`);
        produtoAtual = blingCheck?.data || null;
      } catch (e: any) {
        // GET falhou: produto provavelmente ja nao existe -> segue com Drive/local.
        console.log('[cadastro delete] Bling GET:', e?.message?.slice(0, 160));
      }
      const situacao = String(produtoAtual?.situacao || '').trim().toUpperCase();
      const existe = !!(produtoAtual?.id && String(produtoAtual.id) === String(cadastro.blingProdutoId));

      if (!existe) {
        blingMotivo = 'produto ja nao existe no Bling';
      } else if (situacao === 'I' || situacao === 'E') {
        try {
          // 1) Marca como excluido (situacao 'E'), se ainda nao estiver.
          if (situacao !== 'E') {
            try {
              await blingReq(`/produtos/${cadastro.blingProdutoId}/situacoes`, {
                method: 'PATCH',
                body: JSON.stringify({ situacao: 'E' }),
              });
            } catch {
              // Fallback: PUT completo com situacao 'E'.
              const payloadExcluir = buildBlingProdutoPayloadFromCurrent(produtoAtual);
              payloadExcluir.situacao = 'E';
              await blingReq(`/produtos/${cadastro.blingProdutoId}`, { method: 'PUT', body: JSON.stringify(payloadExcluir) });
            }
          }
          // 2) Remove definitivamente (agora permitido pelo Bling).
          await blingReq(`/produtos/${cadastro.blingProdutoId}`, { method: 'DELETE' });
          blingDeletado = true;
          blingMotivo = 'produto excluido e removido do Bling';
        } catch (e: any) {
          // Erro real: aborta TUDO (nao apaga Drive/local) e mostra o motivo do Bling.
          return res.status(400).json({
            ok: false,
            error: `Nao foi possivel apagar o produto no Bling: ${e?.message || 'erro desconhecido'}`,
          });
        }
      } else {
        blingMotivo = 'produto ativo no Bling — nao foi apagado la';
      }
    }

    // 3) Apaga a pasta no Drive (definitivo).
    let driveApagada = false;
    if (driveInfo.pastaId) {
      try {
        driveApagada = await apagarPastaDrive(driveInfo.pastaId);
      } catch (e: any) {
        console.error('[cadastro delete] erro ao apagar a pasta no Drive:', e?.message);
      }
    }

    // 4) Apaga o registro local.
    await prisma.cadastroPeca.delete({ where: { id } });

    res.json({ ok: true, blingDeletado, blingMotivo, driveApagada, fotos: driveInfo.fotos });
  } catch (e) { next(e); }
});

// GET /cadastro/motos/:motoId/descricao-modelo
cadastroRouter.get('/motos/:motoId/descricao-modelo', async (req, res, next) => {
  try {
    const moto = await prisma.moto.findUnique({
      where: { id: Number(req.params.motoId) },
      select: { id: true, descricaoModelo: true, etiquetaSkuLabel: true, sufixoTitulo: true },
    });
    res.json({ descricaoModelo: moto?.descricaoModelo || '', etiquetaSkuLabel: moto?.etiquetaSkuLabel || '', sufixoTitulo: moto?.sufixoTitulo || '' });
  } catch (e) { next(e); }
});

// PUT /cadastro/motos/:motoId/descricao-modelo
cadastroRouter.put('/motos/:motoId/descricao-modelo', async (req, res, next) => {
  try {
    const { descricaoModelo, etiquetaSkuLabel, sufixoTitulo } = req.body;
    await prisma.moto.update({
      where: { id: Number(req.params.motoId) },
      data: {
        descricaoModelo:  descricaoModelo  ? String(descricaoModelo).trim()                     : null,
        etiquetaSkuLabel: etiquetaSkuLabel ? String(etiquetaSkuLabel).trim().toUpperCase()      : null,
        sufixoTitulo:     sufixoTitulo     ? String(sufixoTitulo).trim()                        : null,
      },
    });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST /cadastro/atualizar-bling-lote
// Atualiza o Bling com todos os dados do ANB para uma lista de SKUs
// Body: { skus: string[] }
cadastroRouter.post('/atualizar-bling-lote', async (req, res, next) => {
  try {
    const { skus } = req.body || {};
    if (!Array.isArray(skus) || !skus.length) {
      return res.status(400).json({ error: 'skus obrigatorio' });
    }

    const resultados: any[] = [];

    for (const skuRaw of skus) {
      const baseSku = getBaseSku(skuRaw);
      if (!baseSku) continue;

      try {
        // 1. Busca todas as variações do SKU base no ANB
        const pecas = await prisma.peca.findMany({
          where: {
            OR: [
              { idPeca: { equals: baseSku, mode: 'insensitive' } },
              { idPeca: { startsWith: `${baseSku}-` } },
            ],
          },
          select: {
            idPeca: true,
            descricao: true,
            precoML: true,
            valorFrete: true,
            valorTaxas: true,
            pesoLiquido: true,
            pesoBruto: true,
            largura: true,
            altura: true,
            profundidade: true,
           localizacao: true,
           detranEtiqueta: true,
           numeroPeca: true,
          },
        });

        if (!pecas.length) {
          resultados.push({ sku: baseSku, ok: false, error: 'SKU não encontrado no ANB' });
          continue;
        }

        // Usa a primeira variação como referência para campos compartilhados
        const peca = pecas[0];

        // Concatena etiquetas detran de todas as variações
        const detranConcat = pecas
          .map(p => (p.detranEtiqueta || '').trim())
          .filter(Boolean)
          .join(' / ') || null;

        // Numeropeca da primeira variação com valor
        const numeroPecaVal = pecas.find(p => p.numeroPeca)?.numeroPeca || null;

        // 2. Busca blingProdutoId
        let blingProdutoId: string | null = null;
        const cadastro = await prisma.cadastroPeca.findFirst({
          where: { idPeca: { equals: baseSku, mode: 'insensitive' } },
          select: { blingProdutoId: true },
        });
        if (cadastro?.blingProdutoId) blingProdutoId = cadastro.blingProdutoId;
        if (!blingProdutoId) {
          // Tenta buscar direto no Bling
          try {
            const blingSearch = await blingReq(`/produtos?criterio=2&tipo=P&codigo=${encodeURIComponent(baseSku)}&pagina=1&limite=5`);
            const found = (blingSearch?.data || []).find((p: any) => String(p.codigo || '').toUpperCase() === baseSku);
            if (found) blingProdutoId = String(found.id);
          } catch {}
        }

        if (!blingProdutoId) {
          resultados.push({ sku: baseSku, ok: false, error: 'Produto não encontrado no Bling' });
          continue;
        }

        // 3. GET produto completo do Bling para não perder nada
        const blingAtual = await blingReq(`/produtos/${blingProdutoId}`);
        const b = blingAtual?.data;
        if (!b) {
          resultados.push({ sku: baseSku, ok: false, error: 'Produto não retornado pelo Bling' });
          continue;
        }

        // 4. Monta payload com todos os dados do ANB
        const BLING_READONLY = ['id', 'dataCriacao', 'dataAlteracao', 'imagemURL', 'imagens', 'depositos', 'variacoes', 'estrutura', 'categorias', 'anexos'];
        const payload: any = { ...b };
        for (const f of BLING_READONLY) delete payload[f];

        // Campos sempre fixos
        payload.unidade = 'UN';
        payload.tipoProducao = 'T';
        payload.condicao = BLING_CONDICAO_USADO;
        payload.tributacao = { ...(b.tributacao || {}), ncm: '87141000', cest: '01.076.00' };

        // Campos do ANB — só sobrepõe se tiver valor
        payload.nome = peca.descricao || b.nome;
        payload.preco = Number(peca.precoML || b.preco || 0);
        payload.pesoLiquido = peca.pesoLiquido != null ? Number(peca.pesoLiquido) : Number(b.pesoLiquido || 0);
        payload.pesoBruto = peca.pesoBruto != null ? Number(peca.pesoBruto) : Number(b.pesoBruto || 0);
        payload.dimensoes = {
          largura: peca.largura != null ? Number(peca.largura) : Number(b.dimensoes?.largura || 0),
          altura: peca.altura != null ? Number(peca.altura) : Number(b.dimensoes?.altura || 0),
          profundidade: peca.profundidade != null ? Number(peca.profundidade) : Number(b.dimensoes?.profundidade || 0),
          unidadeMedida: b.dimensoes?.unidadeMedida || 2,
        };
        payload.estoque = {
          ...(b.estoque || {}),
          localizacao: peca.localizacao || b.estoque?.localizacao || '',
        };

        // Campos customizados — merge preservando existentes
        const ccExistentes: any[] = Array.isArray(b.camposCustomizados) ? b.camposCustomizados : [];
        const ccMap = new Map(ccExistentes.map((c: any) => [Number(c.idCampoCustomizado), c.valor]));
        if (detranConcat !== null) ccMap.set(5979929, detranConcat);
        if (numeroPecaVal !== null) ccMap.set(2821431, numeroPecaVal);
        payload.camposCustomizados = Array.from(ccMap.entries()).map(([id, valor]) => ({ idCampoCustomizado: id, valor }));

        // 5. PUT no Bling
        await blingReq(`/produtos/${blingProdutoId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });

        resultados.push({ sku: baseSku, ok: true, blingProdutoId });
      } catch (e: any) {
        resultados.push({ sku: baseSku, ok: false, error: e?.message });
      }

      // Pausa entre SKUs para não exceder rate limit do Bling
      await new Promise(r => setTimeout(r, 300));
    }

    const ok = resultados.filter(r => r.ok).length;
    const erros = resultados.filter(r => !r.ok).length;
    res.json({ ok: true, total: resultados.length, atualizados: ok, erros, resultados });
  } catch (e) { next(e); }
});

// POST /cadastro/verificar-fotos-drive
// Verifica fotos no Drive para todos os pré-cadastros com campos completos e atualiza fotoCadastroVerificada
cadastroRouter.post('/verificar-fotos-drive', async (req, res, next) => {
  try {
    const preCadastros = await prisma.cadastroPeca.findMany({
      where: { status: { not: 'cadastrado' }, ...CAMPOS_COMPLETOS_WHERE },
      select: { id: true, motoId: true, idPeca: true, fotoCadastroVerificada: true },
    });

    const resultados: { sku: string; temFoto: boolean; qtdFotos: number }[] = [];

    for (const pc of preCadastros) {
      try {
        const qtd = await verificarFotosCadastroPeca(pc.motoId, pc.idPeca);
        const temFoto = qtd >= 2;
        if (temFoto !== pc.fotoCadastroVerificada) {
          await prisma.cadastroPeca.update({ where: { id: pc.id }, data: { fotoCadastroVerificada: temFoto } });
        }
        resultados.push({ sku: pc.idPeca, temFoto, qtdFotos: qtd });
      } catch {
        resultados.push({ sku: pc.idPeca, temFoto: false, qtdFotos: 0 });
      }
      await new Promise(r => setTimeout(r, 200)); // evitar throttle Drive API
    }

    res.json({ ok: true, total: preCadastros.length, resultados });
  } catch (e) { next(e); }
});

// ── Cron: verificação de fotos de pré-cadastros toda madrugada às 01:00 (Sao Paulo) ──
const CADASTRO_DRIVE_SCHEDULER_INTERVAL_MS = 60 * 1000;
let cadastroDriveSchedulerRunning = false;
let cadastroDriveSchedulerLastKey = '';

function msUntilNextMinuteCadastro() {
  const now = new Date();
  return ((60 - now.getSeconds()) * 1000) - now.getMilliseconds() + 250;
}

function getCurrentSaoPauloTimeKey() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (t: string) => parts.find(p => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

async function tickCadastroDriveScheduler() {
  if (cadastroDriveSchedulerRunning) return;
  const timeKey = getCurrentSaoPauloTimeKey();
  if (!timeKey.endsWith('01:00')) return;
  if (cadastroDriveSchedulerLastKey === timeKey) return;
  cadastroDriveSchedulerLastKey = timeKey;
  cadastroDriveSchedulerRunning = true;
  try {
    const preCadastros = await prisma.cadastroPeca.findMany({
      where: { status: { not: 'cadastrado' }, ...CAMPOS_COMPLETOS_WHERE },
      select: { id: true, motoId: true, idPeca: true, fotoCadastroVerificada: true },
    });
    for (const pc of preCadastros) {
      try {
        const qtd = await verificarFotosCadastroPeca(pc.motoId, pc.idPeca);
        const temFoto = qtd >= 2;
        if (temFoto !== pc.fotoCadastroVerificada) {
          await prisma.cadastroPeca.update({ where: { id: pc.id }, data: { fotoCadastroVerificada: temFoto } });
        }
      } catch { /* ignora erros individuais */ }
      await new Promise(r => setTimeout(r, 300));
    }
  } finally {
    cadastroDriveSchedulerRunning = false;
  }
}

// GET /cadastro/config — configurações globais do módulo de cadastro
cadastroRouter.get('/config', async (_req, res, next) => {
  try {
    let cfg = await prisma.configuracaoGeral.findFirst();
    if (!cfg) cfg = await prisma.configuracaoGeral.create({ data: {} });
    res.json({ cadastroMotoIdDefault: (cfg as any).cadastroMotoIdDefault ?? null });
  } catch (e) { next(e); }
});

// POST /cadastro/config — salva configurações globais do módulo de cadastro
cadastroRouter.post('/config', async (req, res, next) => {
  try {
    const { cadastroMotoIdDefault } = req.body || {};
    const data: any = {};
    if (cadastroMotoIdDefault !== undefined) {
      data.cadastroMotoIdDefault = cadastroMotoIdDefault === null || cadastroMotoIdDefault === ''
        ? null
        : Number(cadastroMotoIdDefault);
    }
    await prisma.configuracaoGeral.updateMany({ data });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

setTimeout(() => {
  tickCadastroDriveScheduler().catch(() => {});
  setInterval(() => tickCadastroDriveScheduler().catch(() => {}), CADASTRO_DRIVE_SCHEDULER_INTERVAL_MS);
}, msUntilNextMinuteCadastro());
