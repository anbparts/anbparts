import { Router } from 'express';
import { prisma } from '../lib/prisma';
import {
  DEFAULT_AUDITORIA_EMAIL_TITULO,
  DEFAULT_RESEND_FROM,
  getConfiguracaoGeral,
} from '../lib/configuracoes-gerais';
import { preencherTemplateNfe, resolverTipoPecaNfe } from '../lib/nfe-texto';
import {
  buildDatedEmailSubject,
  renderAlertEmailLayout,
  renderEmailBadge,
  renderEmailEmptyState,
  renderEmailMetricCard,
  renderEmailPanel,
  sendResendEmail,
} from '../lib/email';
import { sendDetranBaixaEmailIfNeeded } from '../lib/detran-alert';
import { sendNfeTextoEmailIfNeeded } from '../lib/nfe-texto-email';
import { downloadImageAsDataUrl } from '../lib/image';
import { cancelarVendaComDevolucaoEtiqueta } from '../lib/cancelamento-venda';
import { carregarItensDevolvidos } from '../lib/pedido-item-devolvido';
import { getMercadoLivreItemPermalink } from '../lib/mercado-livre';
import { getNuvemshopStatusBySkus, buildNuvemshopCatalogMap, NuvemshopAnuncioStatus } from '../lib/nuvemshop';
import { buscarEstoqueShopee, consultarEstoqueMagalu, skusComAnuncioMagalu, AnuncioEstoque } from '../lib/auditoria-marketplaces';
import { magaluSetStock } from '../lib/magalu-api';
import { Conferencia, carregarAgendamentos, salvarAgendamentos, aplicarVerificar, intervaloDoPeriodo, descreverPeriodo, descreverVerificar, proximaExecucao } from '../lib/auditoria-agendamentos';
import { spDayStart, spDayEnd } from '../lib/timezone';

export const blingRouter = Router();

// GET /bling/debug-raw?path=PATH — proxy direto para a API do Bling (debug)
blingRouter.get('/debug-raw', async (req, res, next) => {
  try {
    const path = String(req.query.path || '');
    if (!path) return res.status(400).json({ error: 'path obrigatorio' });
    const data = await blingReq(path);
    res.json(data);
  } catch (e: any) { res.status(400).json({ error: e?.message }); }
});

// POST /bling/debug-raw — proxy POST/PUT/PATCH direto para a API do Bling (debug)
blingRouter.post('/debug-raw', async (req, res, next) => {
  try {
    const { path, method = 'POST', body } = req.body;
    if (!path) return res.status(400).json({ error: 'path obrigatorio' });
    const data = await blingReq(path, {
      method,
      body: body ? JSON.stringify(body) : undefined,
    });
    res.json(data);
  } catch (e: any) { res.status(400).json({ error: e?.message }); }
});

// GET /bling/categorias-export — pagina toda a arvore de Categorias de Produto do Bling e
// devolve com o caminho completo (pai > filho), pra base do de/para com marketplaces (Shopee, etc).
blingRouter.get('/categorias-export', async (_req, res, next) => {
  try {
    const categorias: { id: number; descricao: string; categoriaPaiId: number | null }[] = [];
    let pagina = 1;
    const MAX_PAGINAS = 50; // seguranca: nao deve existir arvore de categoria com 5000+ linhas
    while (pagina <= MAX_PAGINAS) {
      const data = await blingReq(`/categorias/produtos?pagina=${pagina}&limite=100`) as any;
      const lista = data?.data || [];
      if (!lista.length) break;
      for (const c of lista) {
        categorias.push({
          id: Number(c.id),
          descricao: String(c.descricao || ''),
          categoriaPaiId: c.categoriaPai?.id ? Number(c.categoriaPai.id) : null,
        });
      }
      if (lista.length < 100) break;
      pagina += 1;
      await sleep(250);
    }

    const byId = new Map(categorias.map((c) => [c.id, c]));
    function caminho(c: { id: number; descricao: string; categoriaPaiId: number | null }): string {
      const partes: string[] = [c.descricao];
      let atual = c;
      let guard = 0;
      while (atual.categoriaPaiId && guard < 10) {
        const pai = byId.get(atual.categoriaPaiId);
        if (!pai) break;
        partes.unshift(pai.descricao);
        atual = pai;
        guard += 1;
      }
      return partes.join(' > ');
    }

    const resultado = categorias.map((c) => ({
      id: c.id,
      descricao: c.descricao,
      categoriaPaiId: c.categoriaPaiId,
      caminho: caminho(c),
    }));
    res.json({ ok: true, total: resultado.length, categorias: resultado });
  } catch (e) {
    next(e);
  }
});

// GET /bling/anuncio-categorias?tipo=Shopee&idLoja=X&idCategoriaPai=Y (opcional) — navega a arvore
// de categorias de ANUNCIO do Bling pra um marketplace especifico (diferente das Categorias de
// Produto: essa e a categoria ja traduzida pro canal, usada no POST /anuncios).
blingRouter.get('/anuncio-categorias', async (req, res, next) => {
  try {
    const tipo = String(req.query?.tipo || '').trim();
    const idCategoriaPai = String(req.query?.idCategoriaPai || '').trim();
    if (!tipo) return res.status(400).json({ error: 'tipo e obrigatorio' });

    const cfg = await getConfig();
    const idLoja = tipo === 'Shopee' ? cfg.shopeeLojaId : null;
    if (!idLoja) return res.status(400).json({ error: `Loja do ${tipo} nao configurada em Configuracao` });

    let path = `/anuncios/categorias?tipoIntegracao=${encodeURIComponent(tipo)}&idLoja=${encodeURIComponent(idLoja)}&limite=100`;
    if (idCategoriaPai) path += `&idCategoria=${encodeURIComponent(idCategoriaPai)}`;
    const data = await blingReq(path);
    res.json(data);
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao buscar categorias de anuncio' });
  }
});

// GET /bling/anuncio-categoria/:id?tipo=Shopee&idLoja=X — detalhe de uma categoria de anuncio
// (atributos e se cada um e obrigatorio), pra montar o formulario antes de criar o anuncio.
blingRouter.get('/anuncio-categoria/:id', async (req, res, next) => {
  try {
    const id = String(req.params.id || '').trim();
    const tipo = String(req.query?.tipo || '').trim();
    if (!id) return res.status(400).json({ error: 'id obrigatorio' });

    const cfg = await getConfig();
    const idLoja = tipo === 'Shopee' ? cfg.shopeeLojaId : null;
    const qs = [tipo && `tipoIntegracao=${encodeURIComponent(tipo)}`, idLoja && `idLoja=${encodeURIComponent(idLoja)}`].filter(Boolean);
    const path = `/anuncios/categorias/${encodeURIComponent(id)}${qs.length ? `?${qs.join('&')}` : ''}`;
    const data = await blingReq(path);
    res.json(data);
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao buscar detalhe da categoria de anuncio' });
  }
});

// POST /bling/anuncio-criar — cria o anuncio no marketplace (via integracao do Bling) pro SKU
// informado, com a categoria e atributos ja escolhidos na tela, e salva o ID do anuncio na peca.
blingRouter.post('/anuncio-criar', async (req, res, next) => {
  try {
    const sku = getBaseSku(String(req.body?.sku || ''));
    const integracaoTipo = String(req.body?.integracaoTipo || '').trim();
    const categoriaId = String(req.body?.categoriaId || '').trim();
    const atributos = Array.isArray(req.body?.atributos)
      ? req.body.atributos.filter((a: any) => a?.id != null && String(a?.valor ?? '').trim() !== '')
      : [];
    if (!sku) return res.status(400).json({ error: 'sku obrigatorio' });
    if (!integracaoTipo) return res.status(400).json({ error: 'integracaoTipo obrigatorio' });
    if (!categoriaId) return res.status(400).json({ error: 'categoriaId obrigatorio' });

    const cfg = await getConfig();
    const idLoja = integracaoTipo === 'Shopee' ? cfg.shopeeLojaId : null;
    if (!idLoja) return res.status(400).json({ error: `Loja do ${integracaoTipo} nao configurada em Configuracao` });

    const produtosByCode = await findBlingProductsByCodes([sku], { forceRefresh: true });
    const produto = produtosByCode.get(sku);
    if (!produto?.id) return res.status(404).json({ error: 'Produto nao encontrado no Bling' });

    const detail = await fetchBlingProductDetailById(Number(produto.id), { forceRefresh: true });
    const imagens = [
      ...(detail?.midia?.imagens?.internas || []),
      ...(detail?.midia?.imagens?.externas || []),
    ]
      .map((img: any, idx: number) => ({ url: typeof img === 'string' ? img : (img?.link || ''), ordem: idx + 1 }))
      .filter((i: any) => i.url);

    const descricaoTexto = String(detail?.descricaoCurta || produto?.descricaoCurta || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const payload = {
      variacoes: [{
        produto: { id: Number(produto.id) },
        integracao: { tipo: integracaoTipo },
        loja: { id: Number(idLoja) },
        nome: String(produto.nome || detail?.nome || '').slice(0, 60),
        descricao: descricaoTexto,
        preco: { valor: Number(produto.preco || detail?.preco || 0) },
        categoria: { id: categoriaId },
        atributos: atributos.map((a: any) => ({ id: String(a.id), valor: String(a.valor) })),
        imagens,
      }],
    };

    const respostaBling = await blingReq('/anuncios', { method: 'POST', body: JSON.stringify(payload) });
    // Confirmado no schema oficial (POST /anuncios, 201): { data: { id, idsVariacoes: [] } } — objeto, nao array.
    const anuncioIdBling = respostaBling?.data?.id ?? null;

    if (integracaoTipo === 'Shopee') {
      const pecas = await prisma.peca.findMany({
        where: { OR: [{ idPeca: sku }, { idPeca: { startsWith: `${sku}-` } }] },
        select: { id: true },
      });
      if (pecas.length) {
        await prisma.peca.updateMany({
          where: { id: { in: pecas.map((p) => p.id) } },
          data: {
            shopeeItemId: anuncioIdBling != null ? String(anuncioIdBling) : null,
            shopeeCategoriaId: categoriaId,
          },
        });
      }
    }

    res.json({ ok: true, payloadEnviado: payload, respostaBling, anuncioIdBling });
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao criar anuncio' });
  }
});

const BLING_MARCA_CAMPO_ID = 2821430;

// POST /bling/shopee/preparar-sku — automatiza, pra um SKU, tudo que descobrimos manualmente no
// caso do BM03_0119: vincula a categoria do Bling a uma categoria da loja (/categorias/lojas, uma
// vez por categoria), marca essa categoria no vinculo produto-loja (/produtos/lojas), garante
// codigo/ID-na-loja vazio quando o produto ainda nunca foi exportado (nao mexe se ja tiver um
// codigo real — sinal de que ja existe na Shopee), sincroniza o preco, e reenvia os campos
// customizados garantindo a Marca (nunca so a Marca sozinha — sempre junto com o resto, senao
// apaga os outros, foi o que aconteceu na mao). So ESCREVE no Bling se `aplicar: true`; sem isso
// e' dry-run (so mostra o que faria).
blingRouter.post('/shopee/preparar-sku', async (req, res, next) => {
  try {
    const sku = getBaseSku(String(req.body?.sku || ''));
    const aplicar = !!req.body?.aplicar;
    if (!sku) return res.status(400).json({ error: 'sku obrigatorio' });

    const cfg = await getConfig();
    const idLoja = cfg.shopeeLojaId;
    if (!idLoja) return res.status(400).json({ error: 'Loja da Shopee nao configurada em Configuracao' });

    const produtosByCode = await findBlingProductsByCodes([sku], { forceRefresh: true });
    const produto = produtosByCode.get(sku);
    if (!produto?.id) return res.status(404).json({ error: 'Produto nao encontrado no Bling' });
    const produtoId = Number(produto.id);

    const detail = await fetchBlingProductDetailById(produtoId, { forceRefresh: true });
    const categoriaBlingId = Number(detail?.categoria?.id || (produto as any)?.categoria?.id || 0);
    if (!categoriaBlingId) return res.status(400).json({ error: 'Produto sem categoria definida no Bling' });

    const relatorio: any = { sku, produtoId, categoriaBlingId, modo: aplicar ? 'aplicar' : 'dry-run', avisos: [] as string[], acoes: [] as string[] };

    const dims = detail?.dimensoes || {};
    for (const [lado, valor] of Object.entries({ largura: dims.largura, altura: dims.altura, profundidade: dims.profundidade })) {
      if (Number(valor) > 60) relatorio.avisos.push(`${lado} = ${valor}cm > 60cm (limite do canal de frete testado na Shopee) — confira antes de exportar`);
    }

    const vinculo = await prisma.categoriaVinculoMarketplace.findUnique({
      where: { categoriaBlingId_marketplace: { categoriaBlingId, marketplace: 'shopee' } },
    });
    if (!vinculo) {
      relatorio.pronto = false;
      relatorio.avisos.push(`Categoria Bling ${categoriaBlingId} ainda nao tem vinculo Shopee cadastrado em CategoriaVinculoMarketplace`);
      return res.json({ ok: true, ...relatorio });
    }
    relatorio.categoriaShopee = { codigo: vinculo.codigoExterno, descricao: vinculo.descricaoExterno };

    if (!aplicar) {
      relatorio.pronto = true;
      return res.json({ ok: true, ...relatorio });
    }

    const categoriasLojas = await blingReq(`/categorias/lojas?idLoja=${idLoja}&idCategoriaProduto=${categoriaBlingId}&limite=10`) as any;
    const catLojaExistente = (categoriasLojas?.data || [])[0];
    if (!catLojaExistente) {
      await blingReq('/categorias/lojas', {
        method: 'POST',
        body: JSON.stringify({
          loja: { id: Number(idLoja) },
          categoriaProduto: { id: categoriaBlingId },
          codigo: vinculo.codigoExterno,
          descricao: vinculo.descricaoExterno || vinculo.codigoExterno,
        }),
      });
      relatorio.acoes.push('criou vinculo categoria-loja (/categorias/lojas)');
    } else {
      relatorio.acoes.push('vinculo categoria-loja ja existia');
    }

    const prodLojas = await blingReq(`/produtos/lojas?idProduto=${produtoId}&idLoja=${idLoja}&limite=10`) as any;
    const prodLojaExistente = (prodLojas?.data || [])[0];
    const jaExportado = !!(prodLojaExistente?.codigo && String(prodLojaExistente.codigo) !== '0');
    const bodyProdutoLoja = {
      produto: { id: produtoId },
      loja: { id: Number(idLoja) },
      codigo: jaExportado ? prodLojaExistente.codigo : null,
      preco: Number(produto.preco || detail?.preco || 0),
      categoriasProdutos: [{ id: categoriaBlingId }],
    };
    if (prodLojaExistente) {
      await blingReq(`/produtos/lojas/${prodLojaExistente.id}`, { method: 'PUT', body: JSON.stringify(bodyProdutoLoja) });
      relatorio.acoes.push(jaExportado ? 'atualizou vinculo produto-loja (ja exportado, manteve codigo)' : 'atualizou vinculo produto-loja (codigo em branco, ainda nao exportado)');
    } else {
      await blingReq('/produtos/lojas', { method: 'POST', body: JSON.stringify(bodyProdutoLoja) });
      relatorio.acoes.push('criou vinculo produto-loja');
    }

    const pecaComMoto = await prisma.peca.findFirst({
      where: { OR: [{ idPeca: sku }, { idPeca: { startsWith: `${sku}-` } }] },
      include: { moto: true },
    });
    const marca = pecaComMoto?.moto?.marca
      || (await prisma.cadastroPeca.findUnique({ where: { idPeca: sku }, include: { moto: true } }))?.moto?.marca
      || null;

    if (marca) {
      const camposAtuais: any[] = Array.isArray(detail?.camposCustomizados) ? detail.camposCustomizados : [];
      const semMarca = camposAtuais.filter((c: any) => Number(c.idCampoCustomizado) !== BLING_MARCA_CAMPO_ID);
      await blingReq(`/produtos/${produtoId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          camposCustomizados: [
            ...semMarca.map((c: any) => ({ idCampoCustomizado: c.idCampoCustomizado, valor: c.valor, item: c.item || '' })),
            { idCampoCustomizado: BLING_MARCA_CAMPO_ID, valor: marca, item: '' },
          ],
        }),
      });
      relatorio.acoes.push(`garantiu Marca="${marca}" nos campos customizados (reenviando os demais junto)`);
    } else {
      relatorio.avisos.push('nao achei a marca da moto no nosso banco pra esse SKU — Marca nao foi tocada');
    }

    relatorio.pronto = true;
    res.json({ ok: true, ...relatorio });
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao preparar SKU para Shopee' });
  }
});

// Avisa o Bling que um SKU ja tem um anuncio na Shopee (criado por fora, direto na Shopee — nao
// atraves do Bling), gravando o ID do anuncio no vinculo produto-loja (/produtos/lojas.codigo — o
// mesmo campo que o Bling usa quando ele mesmo publica). Cria o vinculo produto-loja se ainda nao
// existir (sem depender do "Preparar SKU", que e' so pra quando o BLING vai fazer a exportacao).
// Extraida como funcao pra ser reaproveitada tanto pela rota abaixo quanto pelo fluxo de criacao
// de anuncio (POST /shopee/anuncio/criar), que chama isso automaticamente logo apos criar o item.
export async function informarAnuncioShopeeNoBling(sku: string, shopeeItemId: string) {
  const skuBase = getBaseSku(sku);
  if (!skuBase) throw new Error('sku obrigatorio');
  if (!shopeeItemId) throw new Error('shopeeItemId obrigatorio');

  const cfg = await getConfig();
  const idLoja = cfg.shopeeLojaId;
  if (!idLoja) throw new Error('Loja da Shopee nao configurada em Configuracao');

  const produtosByCode = await findBlingProductsByCodes([skuBase], { forceRefresh: true });
  const produto = produtosByCode.get(skuBase);
  if (!produto?.id) throw new Error('Produto nao encontrado no Bling');
  const produtoId = Number(produto.id);

  const prodLojas = await blingReq(`/produtos/lojas?idProduto=${produtoId}&idLoja=${idLoja}&limite=10`) as any;
  const prodLojaExistente = (prodLojas?.data || [])[0];

  const bodyProdutoLoja = {
    produto: { id: produtoId },
    loja: { id: Number(idLoja) },
    codigo: shopeeItemId,
    preco: Number(prodLojaExistente?.preco || produto.preco || 0),
    categoriasProdutos: Array.isArray(prodLojaExistente?.categoriasProdutos) && prodLojaExistente.categoriasProdutos.length
      ? prodLojaExistente.categoriasProdutos.map((c: any) => ({ id: Number(c.id) }))
      : undefined,
  };

  let produtoLojaId: number;
  let acao: string;
  if (prodLojaExistente) {
    await blingReq(`/produtos/lojas/${prodLojaExistente.id}`, { method: 'PUT', body: JSON.stringify(bodyProdutoLoja) });
    produtoLojaId = prodLojaExistente.id;
    acao = 'atualizou vinculo produto-loja existente com o codigo informado';
  } else {
    const criado = await blingReq('/produtos/lojas', { method: 'POST', body: JSON.stringify(bodyProdutoLoja) }) as any;
    produtoLojaId = Number(criado?.data?.id);
    acao = 'criou vinculo produto-loja com o codigo informado';
  }

  const r = await prisma.peca.updateMany({
    where: { OR: [{ idPeca: skuBase }, { idPeca: { startsWith: `${skuBase}-` } }] },
    data: { shopeeItemId },
  });

  return { ok: true, sku: skuBase, produtoId, shopeeItemId, produtoLojaId, acao, pecasAtualizadas: r.count };
}

// POST /bling/shopee/informar-anuncio — wrapper HTTP da funcao acima, pra uso avulso via console
// ou pela aba Anuncio (botao "Avisar Bling" com ID manual).
blingRouter.post('/shopee/informar-anuncio', async (req, res, next) => {
  try {
    const resultado = await informarAnuncioShopeeNoBling(String(req.body?.sku || ''), String(req.body?.shopeeItemId || '').trim());
    res.json(resultado);
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao informar anuncio ao Bling' });
  }
});

// POST /bling/magalu/informar-anuncio — reenvia so o aviso ao Bling (ex: quando o Bling estava
// desconectado na hora da criacao). Body: { sku, magaluItemId? } — sem magaluItemId usa o ja gravado.
blingRouter.post('/magalu/informar-anuncio', async (req, res) => {
  try {
    const sku = getBaseSku(String(req.body?.sku || ''));
    if (!sku) return res.status(400).json({ error: 'sku obrigatorio' });
    let magaluItemId = String(req.body?.magaluItemId || '').trim();
    if (!magaluItemId) {
      const peca = await prisma.peca.findFirst({ where: { OR: [{ idPeca: sku }, { idPeca: { startsWith: `${sku}-` } }] }, orderBy: { idPeca: 'asc' } });
      magaluItemId = String((peca as any)?.magaluItemId || '').trim();
    }
    if (!magaluItemId) return res.status(400).json({ error: 'SKU sem anuncio Magalu gravado — informe magaluItemId.' });
    res.json(await informarAnuncioMagaluNoBling(sku, magaluItemId));
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao informar anuncio Magalu ao Bling' });
  }
});

// Mesma logica da informarAnuncioShopeeNoBling, so trocando a loja configurada (cfg.magaluLojaId em
// vez de cfg.shopeeLojaId) e o campo gravado na peca (magaluItemId em vez de shopeeItemId). Chamada
// automaticamente pelo fluxo de criacao de anuncio direto na API do Magalu (POST /magalu/anuncio/criar).
export async function informarAnuncioMagaluNoBling(sku: string, magaluItemId: string) {
  const skuBase = getBaseSku(sku);
  if (!skuBase) throw new Error('sku obrigatorio');
  if (!magaluItemId) throw new Error('magaluItemId obrigatorio');

  const cfg = await getConfig();
  const idLoja = (cfg as any).magaluLojaId;
  if (!idLoja) throw new Error('Loja do Magalu nao configurada em Configuracao');

  const produtosByCode = await findBlingProductsByCodes([skuBase], { forceRefresh: true });
  const produto = produtosByCode.get(skuBase);
  if (!produto?.id) throw new Error('Produto nao encontrado no Bling');
  const produtoId = Number(produto.id);

  const prodLojas = await blingReq(`/produtos/lojas?idProduto=${produtoId}&idLoja=${idLoja}&limite=10`) as any;
  const prodLojaExistente = (prodLojas?.data || [])[0];

  const bodyProdutoLoja = {
    produto: { id: produtoId },
    loja: { id: Number(idLoja) },
    codigo: magaluItemId,
    preco: Number(prodLojaExistente?.preco || produto.preco || 0),
    categoriasProdutos: Array.isArray(prodLojaExistente?.categoriasProdutos) && prodLojaExistente.categoriasProdutos.length
      ? prodLojaExistente.categoriasProdutos.map((c: any) => ({ id: Number(c.id) }))
      : undefined,
  };

  let produtoLojaId: number;
  let acao: string;
  if (prodLojaExistente) {
    await blingReq(`/produtos/lojas/${prodLojaExistente.id}`, { method: 'PUT', body: JSON.stringify(bodyProdutoLoja) });
    produtoLojaId = prodLojaExistente.id;
    acao = 'atualizou vinculo produto-loja existente com o codigo informado';
  } else {
    const criado = await blingReq('/produtos/lojas', { method: 'POST', body: JSON.stringify(bodyProdutoLoja) }) as any;
    produtoLojaId = Number(criado?.data?.id);
    acao = 'criou vinculo produto-loja com o codigo informado';
  }

  const r = await prisma.peca.updateMany({
    where: { OR: [{ idPeca: skuBase }, { idPeca: { startsWith: `${skuBase}-` } }] },
    data: { magaluItemId },
  });

  return { ok: true, sku: skuBase, produtoId, magaluItemId, produtoLojaId, acao, pecasAtualizadas: r.count };
}

// Mesma logica das duas acima pra Nuvemshop: o vinculo produto-loja do Bling guarda o ID do produto
// da Nuvemshop em `codigo` (confirmado lendo um vinculo existente). Loja = cfg.nuvemshopLojaId.
// Chamada automaticamente pelo fluxo de criacao direto na API da Nuvemshop (POST /nuvemshop/anuncio/criar).
export async function informarAnuncioNuvemshopNoBling(sku: string, nuvemshopProdutoId: string) {
  const skuBase = getBaseSku(sku);
  if (!skuBase) throw new Error('sku obrigatorio');
  if (!nuvemshopProdutoId) throw new Error('nuvemshopProdutoId obrigatorio');

  const cfg = await getConfig();
  const idLoja = (cfg as any).nuvemshopLojaId;
  if (!idLoja) throw new Error('Loja da Nuvemshop nao configurada em Configuracao');

  const produtosByCode = await findBlingProductsByCodes([skuBase], { forceRefresh: true });
  const produto = produtosByCode.get(skuBase);
  if (!produto?.id) throw new Error('Produto nao encontrado no Bling');
  const produtoId = Number(produto.id);

  const prodLojas = await blingReq(`/produtos/lojas?idProduto=${produtoId}&idLoja=${idLoja}&limite=10`) as any;
  const prodLojaExistente = (prodLojas?.data || [])[0];

  const bodyProdutoLoja = {
    produto: { id: produtoId },
    loja: { id: Number(idLoja) },
    codigo: String(nuvemshopProdutoId),
    preco: Number(prodLojaExistente?.preco || produto.preco || 0),
    categoriasProdutos: Array.isArray(prodLojaExistente?.categoriasProdutos) && prodLojaExistente.categoriasProdutos.length
      ? prodLojaExistente.categoriasProdutos.map((c: any) => ({ id: Number(c.id) }))
      : undefined,
  };

  let produtoLojaId: number;
  let acao: string;
  if (prodLojaExistente) {
    await blingReq(`/produtos/lojas/${prodLojaExistente.id}`, { method: 'PUT', body: JSON.stringify(bodyProdutoLoja) });
    produtoLojaId = prodLojaExistente.id;
    acao = 'atualizou vinculo produto-loja existente com o codigo informado';
  } else {
    const criado = await blingReq('/produtos/lojas', { method: 'POST', body: JSON.stringify(bodyProdutoLoja) }) as any;
    produtoLojaId = Number(criado?.data?.id);
    acao = 'criou vinculo produto-loja com o codigo informado';
  }

  const r = await prisma.peca.updateMany({
    where: { OR: [{ idPeca: skuBase }, { idPeca: { startsWith: `${skuBase}-` } }] },
    data: { nuvemshopProdutoId: String(nuvemshopProdutoId) } as any,
  });

  return { ok: true, sku: skuBase, produtoId, nuvemshopProdutoId: String(nuvemshopProdutoId), produtoLojaId, acao, pecasAtualizadas: r.count };
}

// POST /bling/nuvemshop/informar-anuncio — reenvia so o aviso ao Bling. Body: { sku, nuvemshopProdutoId? }.
blingRouter.post('/nuvemshop/informar-anuncio', async (req, res) => {
  try {
    const sku = getBaseSku(String(req.body?.sku || ''));
    if (!sku) return res.status(400).json({ error: 'sku obrigatorio' });
    let produtoId = String(req.body?.nuvemshopProdutoId || '').trim();
    if (!produtoId) {
      const peca: any = await prisma.peca.findFirst({ where: { OR: [{ idPeca: sku }, { idPeca: { startsWith: `${sku}-` } }] }, orderBy: { idPeca: 'asc' } });
      produtoId = String(peca?.nuvemshopProdutoId || '').trim();
    }
    if (!produtoId) return res.status(400).json({ error: 'SKU sem produto Nuvemshop gravado — informe nuvemshopProdutoId.' });
    res.json(await informarAnuncioNuvemshopNoBling(sku, produtoId));
  } catch (e: any) {
    res.status(400).json({ error: e?.message || 'Erro ao informar anuncio Nuvemshop ao Bling' });
  }
});

const BLING_API = 'https://api.bling.com.br/Api/v3';
const BLING_OAUTH ='https://api.bling.com.br/Api/v3/oauth/token';
const DEFAULT_FRETE_PADRAO = 29.9;
const DEFAULT_TAXA_PADRAO_PCT = 17;

// Magalu: o Bling nao traz a comissao do marketplace (taxaComissao vem 0). Regra do extrato do Magalu:
// 9,9% sobre o valor dos itens (sem frete) + tarifa fixa de R$ 5,50 por unidade vendida. Ex.: item de R$ 459,00 -> 45,44 + 5,50 = 50,94 (liquido 408,06).
const MAGALU_TAXA_PCT = 9.9;
const MAGALU_TARIFA_FIXA = 5.5;
function ehPedidoMagalu(pedido: any, cfg: any): boolean {
  const lojaMagalu = Number((cfg as any)?.magaluLojaId || 0);
  const lojaPedido = Number(pedido?.loja?.id || 0);
  if (lojaMagalu > 0 && lojaPedido > 0) return lojaMagalu === lojaPedido;
  return /magalu|magazine/i.test(JSON.stringify(pedido?.intermediador || '') + ' ' + String(pedido?.loja?.nome || ''));
}
// O campo "Frete por conta" do Bling nao e confiavel (vem "Remetente" mesmo quando o cliente pagou). O que vale e o total do pedido:
// se total = itens - desconto + frete, quem pagou o frete foi o CLIENTE (repassado a transportadora), entao nao e custo do vendedor.
function clientePagouFrete(pedido: any, subtotalItens: number, frete: number): boolean {
  if (!(frete > 0)) return false;
  const total = toNumber(pedido?.total, 0);
  if (!(total > 0)) return false;
  const descRaw = toNumber(pedido?.desconto?.valor, 0);
  const desconto = String(pedido?.desconto?.unidade || '').toUpperCase() === 'PERCENTUAL' ? subtotalItens * (descRaw / 100) : descRaw;
  const esperadoComFrete = subtotalItens - desconto + frete;
  return Math.abs(total - esperadoComFrete) <= 0.05;
}
const AUDITORIA_DEFAULT_HORARIO = '03:00';
const AUDITORIA_LINK_ML_DEFAULT_HORARIO = '05:00';
const AUDITORIA_LINK_ML_DEFAULT_INTERVALO_DIAS = 1;
const AUDITORIA_DEFAULT_TAMANHO_LOTE = 100;
const AUDITORIA_DEFAULT_PAUSA_MS = 400;
const AUDITORIA_EMAIL_SUBJECT = 'ALERTA ANB Parts - Divergência de Produtos / Anúncios - Verifique';
const AUDITORIA_TIMEZONE = 'America/Sao_Paulo';
const AUDITORIA_SCHEDULER_INTERVAL_MS = 60 * 1000;
const AUDITORIA_HISTORICO_RETENCAO_DIAS = 7;
const STATUS_IDS_EM_ABERTO = new Set([6]);
const STATUS_ID_CONCLUIDO = 9;
const STATUS_IDS_CANCELADO = new Set([12]);
const AUDITORIA_ESCOPOS = new Set(['full', 'com_estoque', 'com_estoque_mais_vendidos_ano']);
const AUDITORIA_TRACE_SKUS_DEFAULT = [
  'BM01_0070',
  'BM01_0103',
  'BM01_0128',
  'BM02_0119',
  'HD01_0170',
  'HD03_0087',
  'HO01_0053',
  'HO01_0055',
  'PN0070',
  'YM01_0088',
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const PRODUCT_STORE_LINK_CACHE_TTL_MS = 10 * 60 * 1000;
const BLING_PRODUCT_CACHE_TTL_MS = 2 * 60 * 1000;
const BLING_PRODUCT_DETAIL_CACHE_TTL_MS = 2 * 60 * 1000;
const BLING_CUSTOM_FIELDS_CACHE_TTL_MS = 30 * 60 * 1000;
const BLING_DETRAN_CUSTOM_FIELD_IDS = new Set([5979929]);
const MERCADO_LIVRE_STATUS_CONCURRENCY = 4;
const MERCADO_LIVRE_UNRESOLVED_RETRY_ATTEMPTS = 10;
const MERCADO_LIVRE_UNRESOLVED_RETRY_PAUSE_MS = 450;
const produtoLojaLinksCache = new Map<number, { expiresAt: number; rows: any[] }>();
const blingProductByCodeCache = new Map<string, { expiresAt: number; value: any | null }>();
const blingProductDetailCache = new Map<number, { expiresAt: number; value: any | null }>();
const blingCustomFieldModuleCache = {
  expiresAt: 0,
  value: [] as any[],
};
const blingCustomFieldsByModuleCache = new Map<number, { expiresAt: number; value: any[] }>();
const blingCustomFieldByIdCache = new Map<number, { expiresAt: number; value: any | null }>();
const auditoriaSchedulerState = {
  started: false,
  running: false,
  currentExecutionId: 0,
  currentProgress: null as null | {
    totalParaProcessar: number;
    totalProcessados: number;
    fase: string;
    atualizadoEm: string;
  },
};
const auditoriaLinkMlSchedulerState = {
  running: false,
};

type MercadoLivreRetryHistoryEntry = {
  attempt: number;
  source: 'detail_fallback' | 'product_store_query';
  found: boolean;
  code: number | null;
  label: string | null;
};

type MercadoLivreStatusResult = {
  found: boolean;
  label: string | null;
  isActive: boolean;
  code: number | null;
  anuncioIds: number[];
  lojaIds: number[];
  initialFound: boolean;
  retryAttempts: number;
  resolvedByRetry: boolean;
  retryHistory: MercadoLivreRetryHistoryEntry[];
};

type MercadoLivreStatusDebugInfo = {
  lojaIds: number[];
  consultas: Array<{
    lojaId: number;
    situacao: number;
    total: number;
    anuncioIds: number[];
    labels: string[];
    rows: Array<{ id: number | null; situacao: any; status: any }>;
    error?: string | null;
  }>;
};

type MercadoLivreStatusCollectionResult = {
  statuses: Map<number, MercadoLivreStatusResult>;
  debugByProductId: Map<number, MercadoLivreStatusDebugInfo>;
  productStoreLinks: Map<number, any[]>;
};

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
) {
  if (!items.length) return [] as R[];

  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const run = async () => {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) break;
      results[current] = await worker(items[current], current);
    }
  };

  const poolSize = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: poolSize }, () => run()));
  return results;
}

async function processInBatches<T>(
  items: T[],
  batchSize: number,
  pauseMs: number,
  worker: (batch: T[], batchIndex: number) => Promise<void>,
) {
  if (!items.length) return;

  const safeBatchSize = Math.max(1, batchSize || items.length);
  for (let offset = 0, batchIndex = 0; offset < items.length; offset += safeBatchSize, batchIndex += 1) {
    const batch = items.slice(offset, offset + safeBatchSize);
    await worker(batch, batchIndex);
    if (pauseMs > 0 && offset + safeBatchSize < items.length) {
      await sleep(pauseMs);
    }
  }
}

function toNumber(value: any, fallback = 0) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return fallback;

    const normalized = trimmed.includes(',') && trimmed.includes('.')
      ? trimmed.replace(/\./g, '').replace(',', '.')
      : trimmed.replace(',', '.');
    const parsedString = Number(normalized);
    return Number.isFinite(parsedString) ? parsedString : fallback;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function roundMoney(value: number) {
  return Math.round(value * 100) / 100;
}

function splitEvenly(total: number, parts: number) {
  if (parts <= 0) return [];

  const normalizedTotal = roundMoney(total);
  const base = roundMoney(normalizedTotal / parts);
  const values = Array.from({ length: parts }, () => base);
  let allocated = roundMoney(values.reduce((sum, value) => sum + value, 0));
  let diff = roundMoney(normalizedTotal - allocated);
  let index = parts - 1;

  while (Math.abs(diff) >= 0.01 && index >= 0) {
    values[index] = roundMoney(values[index] + diff);
    allocated = roundMoney(values.reduce((sum, value) => sum + value, 0));
    diff = roundMoney(normalizedTotal - allocated);
    index -= 1;
  }

  return values;
}

function distributeProportionally(total: number, weights: number[]) {
  if (!weights.length) return [];

  const normalizedTotal = roundMoney(total);
  const safeWeights = weights.map((weight) => Math.max(0, roundMoney(weight)));
  const totalWeight = roundMoney(safeWeights.reduce((sum, weight) => sum + weight, 0));

  if (totalWeight <= 0) return splitEvenly(normalizedTotal, safeWeights.length);

  const values = safeWeights.map((weight) => roundMoney(normalizedTotal * (weight / totalWeight)));
  let allocated = roundMoney(values.reduce((sum, value) => sum + value, 0));
  let diff = roundMoney(normalizedTotal - allocated);
  let index = values.length - 1;

  while (Math.abs(diff) >= 0.01 && index >= 0) {
    values[index] = roundMoney(values[index] + diff);
    allocated = roundMoney(values.reduce((sum, value) => sum + value, 0));
    diff = roundMoney(normalizedTotal - allocated);
    index -= 1;
  }

  return values;
}

function calculateFinancials(precoML: number, frete: number, taxaPct: number) {
  const taxaValor = roundMoney(precoML * taxaPct / 100);
  const valorLiq = roundMoney(precoML - frete - taxaValor);
  return { taxaValor, valorLiq };
}

function normalizeText(value: string) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function normalizeTitle(value: string) {
  return normalizeText(String(value || ''))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractSituationText(value: any): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.map(extractSituationText).filter(Boolean).join(' ');
  }
  if (typeof value === 'object') {
    const preferred = ['nome', 'descricao', 'situacao', 'label', 'value', 'descricaoSituacao'];
    const parts: string[] = [];

    for (const key of preferred) {
      if (key in value) {
        const text = extractSituationText(value[key]);
        if (text) parts.push(text);
      }
    }

    for (const nested of Object.values(value)) {
      const text = extractSituationText(nested);
      if (text) parts.push(text);
    }

    return Array.from(new Set(parts)).join(' ');
  }
  return '';
}

function extractSearchableText(value: any): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.map(extractSearchableText).filter(Boolean).join(' ');
  }
  if (typeof value === 'object') {
    return Object.entries(value)
      .map(([key, nested]) => `${key} ${extractSearchableText(nested)}`.trim())
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

function hasMercadoLivreMarker(text: string) {
  const raw = String(text || '');
  const normalized = normalizeText(raw);
  return /mercado livre|mercadolivre|mlb\d+/i.test(raw) || /mercado livre|mercadolivre|mlb\d+/.test(normalized);
}

function extractSituationIds(value: any, acc: number[] = []): number[] {
  if (value === null || value === undefined) return acc;
  if (Array.isArray(value)) {
    value.forEach((item) => extractSituationIds(item, acc));
    return acc;
  }
  if (typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      if ((key === 'id' || key === 'valor' || key === 'codigo') && typeof nested === 'number') {
        acc.push(nested);
      }
      extractSituationIds(nested, acc);
    }
  }
  return acc;
}

function collectFreightValues(value: any, acc: number[] = []): number[] {
  if (value === null || value === undefined) return acc;
  if (Array.isArray(value)) {
    value.forEach((item) => collectFreightValues(item, acc));
    return acc;
  }

  if (typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      if (/frete/i.test(key)) {
        const freightValue = toNumber(nested, NaN);
        if (Number.isFinite(freightValue) && Math.abs(freightValue) > 0) {
          acc.push(freightValue);
        }
      }
      collectFreightValues(nested, acc);
    }
  }

  return acc;
}

function resolvePedidoFrete(pedido: any) {
  const custoFrete = roundMoney(Math.abs(toNumber(pedido?.taxas?.custoFrete, 0)));
  if (custoFrete > 0) return custoFrete;

  const freightCandidates = [
    ...collectFreightValues(pedido?.transportador),
    ...collectFreightValues(pedido?.transportadora),
    ...collectFreightValues(pedido?.transporte?.transportador),
    ...collectFreightValues(pedido?.transporte),
  ]
    .map((value) => roundMoney(Math.abs(toNumber(value, 0))))
    .filter((value) => value > 0);

  const transportadorFrete = freightCandidates.sort((a, b) => b - a)[0] || 0;
  if (transportadorFrete > 0) return transportadorFrete;

  return roundMoney(Math.abs(toNumber(pedido?.transporte?.frete, 0)));
}

function normalizePrintableText(value: any) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text || null;
}

function extractTransportadorText(value: any): string | null {
  if (value === null || value === undefined) return null;

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const text = normalizePrintableText(value);
    if (!text || /^\d+(?:[.,]\d+)?$/.test(text)) return null;
    return text;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractTransportadorText(item);
      if (found) return found;
    }
    return null;
  }

  if (typeof value === 'object') {
    const preferredKeys = ['nomeTransportador', 'razaoSocial', 'fantasia', 'descricao', 'nome'];
    const nestedKeys = ['transportador', 'transportadora'];

    for (const key of preferredKeys) {
      if (!(key in value)) continue;
      const found = extractTransportadorText(value[key]);
      if (found) return found;
    }

    for (const key of nestedKeys) {
      if (!(key in value)) continue;
      const found = extractTransportadorText((value as any)[key]);
      if (found) return found;
    }
  }

  return null;
}

function resolvePedidoTransportadorNome(pedido: any) {
  const nomeCliente = normalizeText(normalizePrintableText(pedido?.contato?.nome) || '');
  const blocks = [
    pedido?.transportador,
    pedido?.transportadora,
    pedido?.transporte?.transportador,
    pedido?.transporte?.transportadora,
    pedido?.transporte?.nomeTransportador,
    pedido?.transporte?.razaoSocial,
    pedido?.transporte?.fantasia,
  ];

  for (const block of blocks) {
    const nome = extractTransportadorText(block);
    if (!nome) continue;
    if (nomeCliente && normalizeText(nome) === nomeCliente) continue;
    return nome;
  }

  return null;
}

function formatPedidoCep(value: any) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 8) return `${digits.slice(0, 5)}-${digits.slice(5)}`;
  return normalizePrintableText(value);
}

function resolvePedidoEnderecoEntregaLinha(pedido: any) {
  const blocks = [
    pedido?.transporte?.etiqueta,
    pedido?.etiqueta,
    pedido?.entrega?.etiqueta,
    pedido?.entrega,
    pedido?.enderecoEntrega,
    pedido?.destinatario?.endereco,
  ];

  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;

    const endereco = normalizePrintableText(
      block?.endereco
      ?? block?.logradouro
      ?? block?.rua
      ?? block?.address
      ?? block?.linha1,
    );
    const numeroRaw = normalizePrintableText(
      block?.numero
      ?? block?.numeroEndereco
      ?? block?.streetNumber
      ?? block?.houseNumber,
    );
    const numero = endereco ? (numeroRaw || 'S/N') : numeroRaw;
    const bairro = normalizePrintableText(block?.bairro ?? block?.distrito ?? block?.neighborhood);
    const cep = formatPedidoCep(block?.cep ?? block?.codigoPostal ?? block?.postalCode ?? block?.zipCode);
    const cidade = normalizePrintableText(block?.municipio ?? block?.cidade ?? block?.city);
    const uf = normalizePrintableText(block?.uf ?? block?.estado ?? block?.state)?.toUpperCase() || null;

    const parts = [];
    if (endereco) parts.push(`${endereco}, ${numero || 'S/N'}`);
    if (bairro) parts.push(`Bairro ${bairro}`);
    if (cep) parts.push(`CEP ${cep}`);
    if (cidade || uf) parts.push(`Cidade: ${[cidade, uf].filter(Boolean).join(' - ')}`);

    const linha = parts.join(' - ');
    if (linha) return linha;
  }

  return null;
}

export function classifyOrderSituation(detail: any) {
  const source = detail?.situacao ?? detail?.situacaoPedido ?? detail?.situacoes ?? {};
  const rawText = extractSituationText(source)
    || extractSituationText(detail?.situacao)
    || extractSituationText(detail?.situacaoPedido)
    || extractSituationText(detail?.situacoes);
  const ids = extractSituationIds(source);
  const normalized = normalizeText(rawText);
  const hasNumericOnlyLabel = /^\d+(?:\s+\d+)*$/.test(String(rawText || '').trim());

  const isCancelado = ids.some((id) => STATUS_IDS_CANCELADO.has(id))
    || /cancel|anulad|reembols|estorn/.test(normalized);
  const isConcluido = ids.includes(STATUS_ID_CONCLUIDO)
    || /atendid|concluid|finaliz|faturad|entregue/.test(normalized);
  const isAberto = ids.some((id) => STATUS_IDS_EM_ABERTO.has(id))
    || /\babert/.test(normalized);

  let label = String(rawText || '').trim();
  if (!label || hasNumericOnlyLabel) {
    if (isCancelado) label = 'Cancelado';
    else if (isConcluido) label = 'Concluido';
    else if (isAberto) label = 'Em Aberto';
  }

  return {
    label: label || 'Sem situacao',
    isCancelado,
    isConcluido,
    ids,
  };
}

function isSituacaoEmAberto(situacao: { label: string; isCancelado: boolean; isConcluido: boolean; ids?: number[] } | null | undefined) {
  if (!situacao || situacao.isCancelado || situacao.isConcluido) return false;
  if (Array.isArray(situacao.ids) && situacao.ids.some((id) => STATUS_IDS_EM_ABERTO.has(id))) return true;
  return /\babert/.test(normalizeText(String(situacao.label || '')));
}

function resolveSituacaoPedidoAberto(
  situacaoLista: { label: string; isCancelado: boolean; isConcluido: boolean; ids?: number[] } | null | undefined,
  situacaoDetalhe: { label: string; isCancelado: boolean; isConcluido: boolean; ids?: number[] } | null | undefined,
) {
  if (situacaoDetalhe?.isCancelado || situacaoDetalhe?.isConcluido) return situacaoDetalhe;
  if (isSituacaoEmAberto(situacaoDetalhe)) return situacaoDetalhe;
  if (isSituacaoEmAberto(situacaoLista)) return situacaoLista;
  return situacaoDetalhe || situacaoLista || null;
}

function getProdutoDefaults(cfg: any) {
  return {
    fretePadrao: roundMoney(toNumber(cfg?.fretePadrao, DEFAULT_FRETE_PADRAO)),
    taxaPadraoPct: roundMoney(toNumber(cfg?.taxaPadraoPct, DEFAULT_TAXA_PADRAO_PCT)),
  };
}

function normalizeHorarioAuditoria(value: any) {
  const text = String(value || '').trim();
  return /^\d{2}:\d{2}$/.test(text) ? text : AUDITORIA_DEFAULT_HORARIO;
}

function normalizeHorarioAuditoriaLinkMl(value: any) {
  const text = String(value || '').trim();
  return /^\d{2}:\d{2}$/.test(text) ? text : AUDITORIA_LINK_ML_DEFAULT_HORARIO;
}

function normalizeAuditoriaLinkMlIntervaloDias(value: any) {
  return Math.max(1, Math.min(365, Math.round(toNumber(value, AUDITORIA_LINK_ML_DEFAULT_INTERVALO_DIAS))));
}

function normalizeAuditoriaEscopo(value: any) {
  const text = String(value || '').trim().toLowerCase();
  return AUDITORIA_ESCOPOS.has(text) ? text : 'full';
}

function getAuditoriaDefaults(cfg: any) {
  return {
    auditoriaAtiva: !!cfg?.auditoriaAtiva,
    auditoriaHorario: normalizeHorarioAuditoria(cfg?.auditoriaHorario),
    auditoriaEscopo: normalizeAuditoriaEscopo(cfg?.auditoriaEscopo),
    auditoriaTamanhoLote: Math.max(10, Math.min(500, Math.round(toNumber(cfg?.auditoriaTamanhoLote, AUDITORIA_DEFAULT_TAMANHO_LOTE)))),
    auditoriaPausaMs: Math.max(0, Math.min(15000, Math.round(toNumber(cfg?.auditoriaPausaMs, AUDITORIA_DEFAULT_PAUSA_MS)))),
    consultaManualTamanhoLote: Math.max(10, Math.min(500, Math.round(toNumber(cfg?.consultaManualTamanhoLote, cfg?.auditoriaTamanhoLote ?? AUDITORIA_DEFAULT_TAMANHO_LOTE)))),
    consultaManualPausaMs: Math.max(0, Math.min(15000, Math.round(toNumber(cfg?.consultaManualPausaMs, cfg?.auditoriaPausaMs ?? AUDITORIA_DEFAULT_PAUSA_MS)))),
    auditoriaUltimaExecucaoChave: cfg?.auditoriaUltimaExecucaoChave || null,
    auditoriaUltimaExecucaoEm: cfg?.auditoriaUltimaExecucaoEm || null,
    auditoriaLinkMlAtiva: !!cfg?.auditoriaLinkMlAtiva,
    auditoriaLinkMlHorario: normalizeHorarioAuditoriaLinkMl(cfg?.auditoriaLinkMlHorario),
    auditoriaLinkMlIntervaloDias: normalizeAuditoriaLinkMlIntervaloDias(cfg?.auditoriaLinkMlIntervaloDias),
    auditoriaLinkMlUltimaExecucaoChave: cfg?.auditoriaLinkMlUltimaExecucaoChave || null,
    auditoriaLinkMlUltimaExecucaoEm: cfg?.auditoriaLinkMlUltimaExecucaoEm || null,
    nuvemshopAtiva: !!cfg?.nuvemshopAtiva,
    nuvemshopLojaId: Number(cfg?.nuvemshopLojaId || 205449158),
    mercadoLivreLojaId: 205204423, // informativo, fixo por enquanto
    shopeeAtiva: !!cfg?.shopeeAtiva,
    shopeeLojaId: cfg?.shopeeLojaId ? Number(cfg.shopeeLojaId) : null,
  };
}

async function getConfig(): Promise<any> {
  let cfg = await prisma.blingConfig.findFirst();
  if (!cfg) cfg = await prisma.blingConfig.create({ data: {} });

  return {
    ...cfg,
    prefixos: Array.isArray(cfg.prefixos) ? (cfg.prefixos as any[]) : [],
    ...getProdutoDefaults(cfg),
    ...getAuditoriaDefaults(cfg),
  };
}

async function saveConfig(data: any) {
  const cfg = await prisma.blingConfig.findFirst();
  if (cfg) {
    await prisma.blingConfig.update({ where: { id: cfg.id }, data });
  } else {
    await prisma.blingConfig.create({ data });
  }
}

// Bling as vezes fica indisponivel e quem responde e o Cloudflare deles (504/502, pagina HTML
// gigante) em vez do Bling. Sem isso, essa pagina inteira (varios KB) virava a mensagem do erro
// — poluia os logs e podia estourar limite de tamanho de resposta em algum proxy no meio do caminho.
function resumirErroBling(corpo: string) {
  const texto = String(corpo || '').trim();
  if (/^<(!doctype|html)/i.test(texto)) {
    const tituloMatch = texto.match(/<title>([^<]*)<\/title>/i);
    return tituloMatch ? `Bling indisponivel no momento (${tituloMatch[1].trim()})` : 'Bling indisponivel no momento (resposta HTML inesperada)';
  }
  return texto.slice(0, 300);
}

// Controle de ritmo GLOBAL das chamadas ao Bling: o limite deles (3 por segundo) vale pro sistema todo, e antes cada
// tela/rotina/sessao disparava no proprio ritmo (relatorio de separacao + fila de anuncios + auditoria => 429).
// Cada chamada pega uma "vaga" espaçada em ~2,7/s; ao receber 429 o sistema inteiro esfria um instante.
const BLING_INTERVALO_VAGA_MS = 370;
let blingProximaVagaEm = 0;
async function blingAguardarVaga() {
  const agora = Date.now();
  const vaga = Math.max(agora, blingProximaVagaEm);
  blingProximaVagaEm = vaga + BLING_INTERVALO_VAGA_MS;
  if (vaga > agora) await sleep(vaga - agora);
}

export async function blingReq(pathUrl: string, options: any = {}, retries = 6): Promise<any> {
  const cfg = await getConfig();
  let token = cfg.accessToken;

  const doReq = async (currentToken: string) => {
    await blingAguardarVaga();
    return fetch(`${BLING_API}${pathUrl}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${currentToken}`,
      'Content-Type': 'application/json',
      // Exigido pelo Bling em TODA requisicao autenticada durante a migracao pro padrao JWT,
      // nao so na obtencao/renovacao do token (ver https://developer.bling.com.br/migracao-jwt).
      'enable-jwt': '1',
      ...(options.headers || {}),
    },
    });
  };

  let resp = await doReq(token);

  if (resp.status === 401 && cfg.refreshToken) {
    token = await refreshAccessToken();
    resp = await doReq(token);
  }

  if (resp.status === 429) {
    const err = await resp.text();
    if (/por dia/i.test(err)) {
      throw new Error(`Bling API 429: ${resumirErroBling(err)}`);
    }
    if (retries > 0) {
      // Limite POR SEGUNDO: o sistema inteiro para um instante (nao so esta chamada) e a espera cresce a cada tentativa.
      const espera = 1500 + (6 - retries) * 700;
      blingProximaVagaEm = Math.max(blingProximaVagaEm, Date.now() + espera);
      await sleep(espera);
      return blingReq(pathUrl, options, retries - 1);
    }
    throw new Error(`Bling API 429: ${resumirErroBling(err)}`);
  }

  // 502/503/504 costumam ser falha passageira do Bling/Cloudflare — vale uma nova tentativa
  // antes de desistir, igual ja fazemos pro 429.
  if ([502, 503, 504].includes(resp.status)) {
    const err = await resp.text();
    if (retries > 0) {
      await sleep(2000);
      return blingReq(pathUrl, options, retries - 1);
    }
    throw new Error(`Bling API ${resp.status}: ${resumirErroBling(err)}`);
  }

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`Bling API ${resp.status}: ${resumirErroBling(err)}`);
  }

  // Respostas sem corpo (ex.: DELETE -> 204 No Content) nao podem ser parseadas como JSON.
  const body = await resp.text();
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    return {};
  }
}

// Refresh token do Bling e' de uso unico: duas renovacoes simultaneas invalidam uma a outra. Quem chega durante uma
// renovacao em andamento espera e reaproveita o mesmo resultado.
let refreshEmAndamento: Promise<string> | null = null;
function refreshAccessToken(): Promise<string> {
  if (!refreshEmAndamento) {
    refreshEmAndamento = refreshAccessTokenReal().finally(() => { refreshEmAndamento = null; });
  }
  return refreshEmAndamento;
}

async function refreshAccessTokenReal(): Promise<string> {
  const cfg = await getConfig();
  if (!cfg.refreshToken) throw new Error('Sem refresh token. Reconecte o Bling.');

  const creds = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64');
  const resp = await fetch(BLING_OAUTH, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${creds}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'enable-jwt': '1',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: cfg.refreshToken,
    }).toString(),
  });

  if (!resp.ok) throw new Error('Falha ao renovar token. Reconecte o Bling.');

  const data = await resp.json() as any;
  await saveConfig({ accessToken: data.access_token, refreshToken: data.refresh_token });
  return data.access_token;
}

function resolverMotoId(sku: string, prefixos: any[]): number | null {
  if (!sku || !prefixos.length) return null;
  const normalizedSku = sku.toUpperCase();
  const ordered = [...prefixos].sort((a, b) => String(b.prefixo).length - String(a.prefixo).length);

  for (const { prefixo, motoId } of ordered) {
    if (normalizedSku.startsWith(String(prefixo).toUpperCase())) return Number(motoId);
  }

  return null;
}

function getBaseSku(value: any) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/-\d+$/, '');
}

function isBrunoAuthUser(req: any) {
  return String(req?.authUser?.username || '').trim().toLowerCase() === 'bruno';
}

function normalizeLocation(value: any) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text || null;
}

function normalizeDetranEtiqueta(value: any) {
  const text = String(value ?? '')
    .replace(/\s+/g, '')
    .trim()
    .toUpperCase();
  return text || null;
}

function normalizeMercadoLivreLink(value: any) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;

  const directMatch = raw.match(/https?:\/\/[^\s"'<>]+/i);
  if (directMatch) {
    const cleaned = directMatch[0].replace(/[)\],.;]+$/g, '');
    return /mercadolivre|mercadolibre/i.test(cleaned) ? cleaned : null;
  }

  const domainMatch = raw.match(/\b(?:www\.)?(?:produto\.)?mercadolivre\.com\.br\/[^\s"'<>]+/i)
    || raw.match(/\b(?:www\.)?(?:articulo\.)?mercadolibre\.com(?:\.[a-z]{2})?\/[^\s"'<>]+/i);
  if (!domainMatch) return null;

  const cleaned = domainMatch[0].replace(/[)\],.;]+$/g, '');
  return `https://${cleaned.replace(/^https?:\/\//i, '')}`;
}

function normalizeMercadoLivreItemCode(value: any) {
  const raw = String(value ?? '').toUpperCase();
  const direct = raw.match(/\bMLB[-_ ]?\d+\b/);
  if (direct) {
    return direct[0].replace(/[-_ ]+/g, '');
  }

  const permalink = raw.match(/\/(MLB[-_ ]?\d+)(?:[_/?#-]|$)/);
  return permalink ? permalink[1].replace(/[-_ ]+/g, '') : null;
}

// Remove "camposCustomizados" antes de varrer o objeto por um codigo MLB: esses campos sao texto
// livre (ex.: "URL de Referencia" de concorrente pra comparar preco) e podem conter o link de
// um anuncio de OUTRO vendedor por coincidencia — nunca sao a fonte real do vinculo do Bling.
function semCamposCustomizados(value: any) {
  if (!value || typeof value !== 'object') return value;
  const { camposCustomizados, ...resto } = value;
  return resto;
}

// Canais de venda conectados de verdade (Mercado Livre, Shopee, ...) — fonte AUTORITATIVA do
// idLoja/idCanalVenda a usar em /anuncios. O "loja.id" que vinha do vinculo legado
// (/produtos/lojas) e' outra coisa (visto na pratica: nao bate com nenhum anuncio real).
let canaisVendaMlCache: { expiresAt: number; ids: number[] } | null = null;
async function listarCanaisVendaMercadoLivre(): Promise<number[]> {
  if (canaisVendaMlCache && canaisVendaMlCache.expiresAt > Date.now()) return canaisVendaMlCache.ids;
  const data = await blingReq(`/canais-venda?limite=100&tipos[]=MercadoLivre&situacao=1`);
  const ids = normalizeApiArray(data?.data).map((c: any) => Number(c.id)).filter(Boolean);
  canaisVendaMlCache = { expiresAt: Date.now() + 10 * 60 * 1000, ids };
  return ids;
}

// Fonte nova e mais confiavel: a API de Anuncios do Bling (mesma coisa que a tela "Anuncios ja
// exportados" mostra), usando o(s) canal(is) de venda Mercado Livre de verdade como idLoja.
export async function resolveMercadoLivreItemIdViaAnuncios(produtoId: number, _lojaRows: any[]): Promise<string | null> {
  let idsCanais: number[] = [];
  try {
    idsCanais = await listarCanaisVendaMercadoLivre();
  } catch {
    return null;
  }
  if (!idsCanais.length) return null;

  for (const idLoja of idsCanais) {
    // Tenta com situacao=1 (Publicado) primeiro; se vier vazio, tenta sem filtro de situacao.
    const tentativas = [
      `/anuncios?idProduto=${produtoId}&limite=100&tipoIntegracao=MercadoLivre&idLoja=${idLoja}&situacao=1`,
      `/anuncios?idProduto=${produtoId}&limite=100&tipoIntegracao=MercadoLivre&idLoja=${idLoja}`,
    ];

    for (const url of tentativas) {
      try {
        const lista = await blingReq(url);
        const anuncios: any[] = normalizeApiArray(lista?.data);
        // O codigo do item ML (anuncioLoja.id) ja vem na propria listagem — NAO buscar o detalhe
        // em /anuncios/{id}: essa chamada sempre falha com 400 aqui porque exige um parametro
        // tipoIntegracao que este fluxo nao tem como preencher (confirmado via /bling/debug-ml-link).
        for (const anuncio of anuncios) {
          const code = findFirstMercadoLivreItemCode(anuncio);
          if (code) return code;
        }
      } catch { /* essa tentativa falhou — segue pra proxima */ }
    }
  }
  return null;
}

export function resolveBlingMercadoLivreItemId(produto: any, detail?: any, lojaRows: any[] = []) {
  return lojaRows.map((row: any) => findFirstMercadoLivreItemCode(row)).find(Boolean)
    || findFirstMercadoLivreItemCode(semCamposCustomizados(detail))
    || findFirstMercadoLivreItemCode(semCamposCustomizados(produto))
    || null;
}

export function buildMercadoLivreItemLink(code: string | null) {
  if (!code) return null;
  // O formato real do link exige hifen logo apos "MLB" (ex.: MLB-1234567890) — os codigos que
  // circulam pelo sistema ficam normalizados SEM hifen (MLB1234567890), entao precisa recolocar
  // aqui na hora de montar a URL, senao o Mercado Livre responde "pagina nao existe".
  const comHifen = code.replace(/^(MLB)(\d+)$/i, '$1-$2');
  return `https://produto.mercadolivre.com.br/${comHifen}`;
}

async function resolveMercadoLivrePublicLinkByItemCode(code: string | null) {
  if (!code) return null;
  const permalink = await getMercadoLivreItemPermalink(code);
  return permalink || buildMercadoLivreItemLink(code);
}

function findFirstMercadoLivreLink(value: any, seen = new WeakSet<object>()): string | null {
  if (value === null || value === undefined) return null;

  if (typeof value === 'string') {
    return normalizeMercadoLivreLink(value);
  }

  if (typeof value !== 'object') {
    return null;
  }

  if (seen.has(value)) return null;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFirstMercadoLivreLink(item, seen);
      if (found) return found;
    }
    return null;
  }

  for (const nested of Object.values(value)) {
    const found = findFirstMercadoLivreLink(nested, seen);
    if (found) return found;
  }

  return null;
}

function findFirstMercadoLivreItemCode(value: any, seen = new WeakSet<object>()): string | null {
  if (value === null || value === undefined) return null;

  if (typeof value === 'string') {
    return normalizeMercadoLivreItemCode(value);
  }

  if (typeof value !== 'object') {
    return null;
  }

  if (seen.has(value)) return null;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFirstMercadoLivreItemCode(item, seen);
      if (found) return found;
    }
    return null;
  }

  for (const nested of Object.values(value)) {
    const found = findFirstMercadoLivreItemCode(nested, seen);
    if (found) return found;
  }

  return null;
}

function getNestedValue(source: any, path: string[]) {
  return path.reduce((current, key) => (current === null || current === undefined ? undefined : current[key]), source);
}

function hasNestedProperty(source: any, path: string[]) {
  let current = source;
  for (const key of path) {
    if (current === null || current === undefined || !(key in current)) {
      return false;
    }
    current = current[key];
  }
  return true;
}

export function resolveBlingLocation(produto: any, detail?: any) {
  const candidates = [
    { source: produto, path: ['localizacao'] },
    { source: produto, path: ['estoque', 'localizacao'] },
    { source: produto, path: ['deposito', 'localizacao'] },
    { source: produto, path: ['armazenagem', 'localizacao'] },
    { source: detail, path: ['localizacao'] },
    { source: detail, path: ['estoque', 'localizacao'] },
    { source: detail, path: ['deposito', 'localizacao'] },
    { source: detail, path: ['armazenagem', 'localizacao'] },
  ];

  let resolved = false;

  for (const candidate of candidates) {
    if (!candidate.source) continue;
    if (!hasNestedProperty(candidate.source, candidate.path)) continue;

    resolved = true;
    const normalized = normalizeLocation(getNestedValue(candidate.source, candidate.path));
    if (normalized) {
      return { location: normalized, resolved: true };
    }
  }

  return { location: null, resolved };
}

function resolveBlingMercadoLivreLink(produto: any, detail?: any, lojaRows: any[] = []) {
  for (const row of lojaRows) {
    const found = findFirstMercadoLivreLink(row);
    if (found) {
      return { link: found, resolved: true };
    }
  }

  for (const source of [semCamposCustomizados(detail), semCamposCustomizados(produto)]) {
    if (!source) continue;
    const found = findFirstMercadoLivreLink(source);
    if (found) {
      return { link: found, resolved: true };
    }
  }

  return { link: null, resolved: false };
}

export async function resolveBlingMercadoLivreLinkWithFallback(
  produto: any,
  detail?: any,
  lojaRows: any[] = [],
  options?: {
    currentLink?: string | null;
    anuncioStatus?: { found?: boolean; isActive?: boolean | null } | null;
  },
) {
  const direct = resolveBlingMercadoLivreLink(produto, detail, lojaRows);
  const currentLink = normalizeMercadoLivreLink(options?.currentLink) || null;
  const currentItemCode = currentLink ? findFirstMercadoLivreItemCode(currentLink) : null;
  const directCode = findFirstMercadoLivreItemCode(direct.link);
  const knownItemCode = directCode
    || lojaRows.map((row: any) => findFirstMercadoLivreItemCode(row)).find(Boolean)
    || findFirstMercadoLivreItemCode(detail)
    || findFirstMercadoLivreItemCode(produto);

  if (currentLink && currentItemCode && knownItemCode && currentItemCode === knownItemCode) {
    return { link: currentLink, resolved: true };
  }

  const isKnownInactive = options?.anuncioStatus?.found && options?.anuncioStatus?.isActive === false;
  if (isKnownInactive) {
    if (currentLink) {
      return { link: currentLink, resolved: true };
    }

    if (direct.resolved && direct.link) {
      return { link: direct.link, resolved: true };
    }

    if (directCode) {
      return { link: buildMercadoLivreItemLink(directCode), resolved: true };
    }
  }

  if (directCode) {
    const publicLink = await resolveMercadoLivrePublicLinkByItemCode(directCode);
    if (publicLink) {
      return { link: publicLink, resolved: true };
    }
  }

  if (direct.resolved && direct.link) {
    return { link: direct.link, resolved: true };
  }

  for (const row of lojaRows) {
    const codeFromRow = findFirstMercadoLivreItemCode(row);
    if (codeFromRow) {
      const publicLink = await resolveMercadoLivrePublicLinkByItemCode(codeFromRow);
      if (publicLink) {
        return { link: publicLink, resolved: true };
      }
    }
  }

  const candidateRows = (lojaRows.filter((row) => isLikelyMercadoLivreLink(row)).length
    ? lojaRows.filter((row) => isLikelyMercadoLivreLink(row))
    : lojaRows);

  for (const row of candidateRows) {
    const anuncioId = Number(
      row?.idAnuncio
      || row?.anuncio?.id
      || row?.item?.id
      || row?.vinculo?.id
      || row?.id,
    );
    const lojaId = getProdutoLojaId(row);
    if (!anuncioId || !lojaId) continue;

    try {
      const anuncioDetail = await getMercadoLivreAnuncioDetail(anuncioId, lojaId);
      const detailLink = findFirstMercadoLivreLink(anuncioDetail);
      const detailCode = findFirstMercadoLivreItemCode(detailLink) || findFirstMercadoLivreItemCode(anuncioDetail);

      if (detailCode) {
        const publicLink = await resolveMercadoLivrePublicLinkByItemCode(detailCode);
        if (publicLink) {
          return { link: publicLink, resolved: true };
        }
      }

      if (detailLink) {
        return { link: detailLink, resolved: true };
      }
    } catch {
      // segue com os proximos vinculos
    }
  }

  const codeFromDetail = findFirstMercadoLivreItemCode(detail) || findFirstMercadoLivreItemCode(produto);
  if (codeFromDetail) {
    const publicLink = await resolveMercadoLivrePublicLinkByItemCode(codeFromDetail);
    if (publicLink) {
      return { link: publicLink, resolved: true };
    }
  }

  return direct;
}

function collectProdutoCustomFieldRows(...sources: any[]) {
  const rows: any[] = [];

  for (const source of sources) {
    const customFields = source?.camposCustomizados;
    if (!Array.isArray(customFields)) continue;

    for (const row of customFields) {
      if (row && typeof row === 'object') rows.push(row);
    }
  }

  return rows;
}

function getProdutoCustomFieldId(row: any) {
  const id = Number(row?.idCampoCustomizado ?? row?.campoCustomizado?.id ?? row?.campo?.id ?? 0);
  return Number.isFinite(id) && id > 0 ? id : 0;
}

function getProdutoCustomFieldValue(row: any) {
  return row?.valor ?? row?.value ?? row?.conteudo ?? null;
}

async function listBlingCustomFieldModules() {
  if (blingCustomFieldModuleCache.expiresAt > Date.now() && blingCustomFieldModuleCache.value.length) {
    return blingCustomFieldModuleCache.value;
  }

  const data = await blingReq('/campos-customizados/modulos') as any;
  const modules = normalizeApiArray(data?.data);
  blingCustomFieldModuleCache.expiresAt = Date.now() + BLING_CUSTOM_FIELDS_CACHE_TTL_MS;
  blingCustomFieldModuleCache.value = modules;
  return modules;
}

async function findProdutoCustomFieldModule() {
  const modules = await listBlingCustomFieldModules();
  const exact = modules.find((item) => normalizeText(String(item?.modulo || '')) === 'produtos');
  if (exact) return exact;

  return modules.find((item) => /produto/.test(normalizeText(`${item?.nome || ''} ${item?.modulo || ''}`))) || null;
}

async function listBlingCustomFieldsByModule(moduleId: number) {
  const cached = blingCustomFieldsByModuleCache.get(moduleId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const fields: any[] = [];
  let pagina = 1;

  while (true) {
    const data = await blingReq(`/campos-customizados/modulos/${moduleId}?pagina=${pagina}&limite=100`) as any;
    const rows = normalizeApiArray(data?.data);
    if (!rows.length) break;

    fields.push(...rows);
    if (rows.length < 100) break;

    pagina += 1;
    await sleep(150);
  }

  blingCustomFieldsByModuleCache.set(moduleId, {
    expiresAt: Date.now() + BLING_CUSTOM_FIELDS_CACHE_TTL_MS,
    value: fields,
  });

  return fields;
}

async function getBlingCustomFieldById(fieldId: number) {
  const id = Number(fieldId);
  if (!Number.isFinite(id) || id <= 0) return null;

  const cached = blingCustomFieldByIdCache.get(id);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  try {
    const data = await blingReq(`/campos-customizados/${id}`) as any;
    const field = data?.data || null;
    blingCustomFieldByIdCache.set(id, {
      expiresAt: Date.now() + BLING_CUSTOM_FIELDS_CACHE_TTL_MS,
      value: field,
    });
    return field;
  } catch {
    blingCustomFieldByIdCache.set(id, {
      expiresAt: Date.now() + 60 * 1000,
      value: null,
    });
    return null;
  }
}

async function getProdutoCustomFieldIdsByNormalizedNameFromRows(rows: any[], targetName: string) {
  const normalizedTarget = normalizeText(targetName);
  const fieldIds = Array.from(new Set(
    rows
      .map((row) => getProdutoCustomFieldId(row))
      .filter((id): id is number => Number.isFinite(id) && id > 0),
  ));

  if (!fieldIds.length) return [];

  const resolvedFields = await mapWithConcurrency(fieldIds, 4, async (id) => ({
    id,
    field: await getBlingCustomFieldById(id),
  }));

  const exact = resolvedFields
    .filter(({ field }) => normalizeText(String(field?.nome || '')) === normalizedTarget)
    .map(({ id }) => id);
  if (exact.length) return exact;

  return resolvedFields
    .filter(({ field }) => normalizeText(String(field?.nome || '')).includes(normalizedTarget))
    .map(({ id }) => id);
}

async function debugProdutoCustomFieldRows(rows: any[]) {
  const fieldIds = Array.from(new Set(
    rows
      .map((row) => getProdutoCustomFieldId(row))
      .filter((id): id is number => Number.isFinite(id) && id > 0),
  ));

  const fieldDebug = await mapWithConcurrency(fieldIds, 4, async (id) => {
    try {
      const data = await blingReq(`/campos-customizados/${id}`) as any;
      const field = data?.data || null;
      return {
        idCampoCustomizado: id,
        ok: true,
        nome: field?.nome || null,
        modulo: field?.modulo || null,
        tipoCampo: field?.tipoCampo || null,
      };
    } catch (e: any) {
      return {
        idCampoCustomizado: id,
        ok: false,
        error: e?.message || String(e),
      };
    }
  });

  let moduleDetranFields: any[] = [];
  let moduleDetranError: string | null = null;

  try {
    moduleDetranFields = await getProdutoCustomFieldsByNormalizedName('DETRAN');
  } catch (e: any) {
    moduleDetranError = e?.message || String(e);
  }

  return {
    rows: rows.map((row) => ({
      idCampoCustomizado: getProdutoCustomFieldId(row) || null,
      idVinculo: Number(row?.idVinculo || 0) || null,
      valor: getProdutoCustomFieldValue(row),
      item: row?.item ?? null,
      raw: row,
    })),
    fieldDebug,
    moduleDetranFields: moduleDetranFields.map((field) => ({
      id: Number(field?.id || 0) || null,
      nome: field?.nome || null,
      situacao: field?.situacao ?? null,
      modulo: field?.modulo || null,
      tipoCampo: field?.tipoCampo || null,
    })),
    moduleDetranError,
  };
}

async function getProdutoCustomFieldsByNormalizedName(targetName: string) {
  const moduleInfo = await findProdutoCustomFieldModule();
  const normalizedTarget = normalizeText(targetName);
  if (!moduleInfo?.id) return [];

  const fields = await listBlingCustomFieldsByModule(Number(moduleInfo.id));
  const exact = fields.filter((field) => normalizeText(String(field?.nome || '')) === normalizedTarget);
  if (exact.length) return exact;

  return fields.filter((field) => normalizeText(String(field?.nome || '')).includes(normalizedTarget));
}

async function resolveBlingDetranEtiqueta(produto: any, detail?: any) {
  const rows = collectProdutoCustomFieldRows(detail, produto);
  if (!rows.length) {
    return { etiqueta: null, resolved: false, fieldIds: [] as number[] };
  }

  try {
    let fieldIds = Array.from(new Set(
      rows
        .map((row) => getProdutoCustomFieldId(row))
        .filter((id): id is number => Number.isFinite(id) && id > 0 && BLING_DETRAN_CUSTOM_FIELD_IDS.has(id)),
    ));

    if (!fieldIds.length) {
      fieldIds = await getProdutoCustomFieldIdsByNormalizedNameFromRows(rows, 'DETRAN');
    }
    if (!fieldIds.length) {
      const fields = await getProdutoCustomFieldsByNormalizedName('DETRAN');
      fieldIds = Array.from(new Set(
        fields
          .map((field) => Number(field?.id || 0))
          .filter((id): id is number => Number.isFinite(id) && id > 0),
      ));
    }

    if (!fieldIds.length) {
      return { etiqueta: null, resolved: false, fieldIds: [] as number[] };
    }

    for (const row of rows) {
      const rowFieldId = getProdutoCustomFieldId(row);
      if (!rowFieldId || !fieldIds.includes(rowFieldId)) continue;

      const etiqueta = normalizeDetranEtiqueta(getProdutoCustomFieldValue(row));
      if (etiqueta) {
        return { etiqueta, resolved: true, fieldIds };
      }
    }

    return { etiqueta: null, resolved: true, fieldIds };
  } catch {
    return { etiqueta: null, resolved: false, fieldIds: [] as number[] };
  }
}

function parseDateStart(date: string) { return spDayStart(date); }
function parseDateEnd(date: string)   { return spDayEnd(date); }

function formatDateOnly(value: Date | string | null | undefined) {
  if (!value) return '';

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';

  return date.toISOString().split('T')[0];
}

function parseSkuList(value: any) {
  const raw = Array.isArray(value) ? value.join('\n') : String(value || '');
  const codes = raw
    .split(/[\n,;\t\r ]+/)
    .map((item) => getBaseSku(item))
    .filter(Boolean);

  return Array.from(new Set(codes));
}

function buildAuditoriaTraceSkuSet(value?: any) {
  const source = value === undefined ? AUDITORIA_TRACE_SKUS_DEFAULT : parseSkuList(value);
  return new Set(source.map((codigo) => getBaseSku(codigo)).filter(Boolean));
}

function matchesSku(idPeca: string, codigo: string) {
  return getBaseSku(idPeca) === getBaseSku(codigo);
}

function sameSkuValue(left: any, right: any) {
  return normalizeText(String(left || '')) === normalizeText(String(right || ''));
}

function findLinkedPecasByPedido(
  allPecas: any[],
  pedidoId: number | string,
  pedidoNum: string,
  skuBling: string,
  idBling: string,
  reservedIds: Set<number> = new Set<number>(),
) {
  const codigos = [skuBling, idBling].filter(Boolean);
  const candidates = allPecas.filter((peca) => {
    const samePedido = (pedidoId && String(peca.blingPedidoId || '') === String(pedidoId))
      || (pedidoNum && String(peca.blingPedidoNum || '') === String(pedidoNum));

    if (!samePedido || reservedIds.has(peca.id)) return false;
    if (!codigos.length) return true;

    return codigos.some((codigo) => matchesSku(peca.idPeca, codigo));
  });

  return candidates.sort((a, b) => {
    const exactA = codigos.some((codigo) => sameSkuValue(a.idPeca, codigo)) ? 1 : 0;
    const exactB = codigos.some((codigo) => sameSkuValue(b.idPeca, codigo)) ? 1 : 0;
    if (exactA !== exactB) return exactB - exactA;

    const soldA = !a.disponivel && !a.emPrejuizo ? 1 : 0;
    const soldB = !b.disponivel && !b.emPrejuizo ? 1 : 0;
    if (soldA !== soldB) return soldB - soldA;

    const diff = new Date(b.dataVenda || 0).getTime() - new Date(a.dataVenda || 0).getTime();
    return diff || b.id - a.id;
  });
}

function findSkuReferencePeca(allPecas: any[], skuBling: string, idBling: string) {
  const codigos = [skuBling, idBling].filter(Boolean);
  if (!codigos.length) return null;

  const candidates = allPecas.filter((peca) =>
    codigos.some((codigo) => matchesSku(peca.idPeca, codigo)),
  );

  return candidates.sort((a, b) => a.id - b.id)[0] || null;
}

function findAvailablePecaForVenda(
  allPecas: any[],
  skuBling: string,
  idBling: string,
  reservedIds: Set<number>,
) {
  const codigos = [skuBling, idBling].filter(Boolean);
  if (!codigos.length) return null;

  const candidates = allPecas
    .filter((peca) =>
      peca.disponivel
      && !peca.emPrejuizo
      && !reservedIds.has(peca.id)
      && codigos.some((codigo) => matchesSku(peca.idPeca, codigo)),
    )
    .sort((a, b) => a.id - b.id);

  return candidates[0] || null;
}

function findAvailablePecasForVenda(
  allPecas: any[],
  skuBling: string,
  idBling: string,
  reservedIds: Set<number>,
  quantidade: number,
) {
  const selected: any[] = [];
  const quantidadeDesejada = Math.max(0, Number(quantidade) || 0);

  for (let i = 0; i < quantidadeDesejada; i += 1) {
    const peca = findAvailablePecaForVenda(allPecas, skuBling, idBling, reservedIds);
    if (!peca) break;
    reservedIds.add(peca.id);
    selected.push(peca);
  }

  return selected;
}

export async function listPedidos(dataInicio?: string, dataFim?: string, situacoes?: number[]) {
  const pedidosMap = new Map<number, { id: number; situacao: ReturnType<typeof classifyOrderSituation> }>();
  let pagina = 1;

  while (true) {
    let url = `/pedidos/vendas?pagina=${pagina}&limite=100`;
    if (dataInicio) url += `&dataInicial=${dataInicio}`;
    if (dataFim) url += `&dataFinal=${dataFim}`;
    if (situacoes?.length) {
      for (const situacao of situacoes) {
        url += `&situacoes[]=${situacao}`;
      }
    }

    const data = await blingReq(url) as any;
    const pedidos = data?.data || [];
    if (!pedidos.length) break;

    for (const pedido of pedidos) {
      const id = Number(pedido?.id);
      if (id) {
        pedidosMap.set(id, {
          id,
          situacao: classifyOrderSituation(pedido),
        });
      }
    }

    if (pedidos.length < 100) break;
    pagina += 1;
    await sleep(300);
  }

  return Array.from(pedidosMap.values());
}

export async function findBlingProductsByCodes(codes: string[], opts: { forceRefresh?: boolean } = {}) {
  const uniqueCodes = Array.from(new Set(codes.map((code) => getBaseSku(code)).filter(Boolean)));
  const found = new Map<string, any>();
  const targetCodes = new Set<string>();
  let pagina = 1;

  for (const code of uniqueCodes) {
    const cached = opts.forceRefresh ? null : blingProductByCodeCache.get(code);
    if (cached && cached.expiresAt > Date.now() && cached.value) {
      found.set(code, cached.value);
      continue;
    }

    targetCodes.add(code);
  }

  // Limite de paginas de seguranca: sem isso, um codigo que nao existe mais no Bling faz o loop
  // varrer o catalogo inteiro (nunca acha pra tirar de targetCodes), deixando a requisicao aberta
  // por muito tempo — janela maior pra qualquer erro nao tratado em outro lugar do processo
  // derrubar o servidor no meio dela (ver process.on('unhandledRejection') em server.ts).
  const MAX_PAGINAS_BUSCA_PRODUTOS = 50;
  while (targetCodes.size > 0 && pagina <= MAX_PAGINAS_BUSCA_PRODUTOS) {
    const data = await blingReq(`/produtos?pagina=${pagina}&limite=100&criterio=2`) as any;
    const produtos = data?.data || [];
    if (!produtos.length) break;

    for (const produto of produtos) {
      const code = getBaseSku(produto?.codigo);
      if (!code || !targetCodes.has(code) || found.has(code)) continue;

      found.set(code, produto);
      blingProductByCodeCache.set(code, {
        expiresAt: Date.now() + BLING_PRODUCT_CACHE_TTL_MS,
        value: produto,
      });
      targetCodes.delete(code);
    }

    if (produtos.length < 100) break;
    pagina += 1;
    await sleep(250);
  }

  for (const unresolvedCode of Array.from(targetCodes)) {
    blingProductByCodeCache.set(unresolvedCode, {
      expiresAt: Date.now() + BLING_PRODUCT_CACHE_TTL_MS,
      value: null,
    });
  }

  return found;
}

export async function fetchBlingProductDetailById(id: number, opts: { forceRefresh?: boolean } = {}) {
  const cached = opts.forceRefresh ? null : blingProductDetailCache.get(id);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const data = await blingReq(`/produtos/${id}`) as any;
  const detail = data?.data || null;
  blingProductDetailCache.set(id, {
    expiresAt: Date.now() + BLING_PRODUCT_DETAIL_CACHE_TTL_MS,
    value: detail,
  });
  return detail;
}

function resolveBlingCoverImageUrl(detail: any) {
  const internas = Array.isArray(detail?.midia?.imagens?.internas) ? detail.midia.imagens.internas : [];
  const externas = Array.isArray(detail?.midia?.imagens?.externas) ? detail.midia.imagens.externas : [];

  for (const imagem of internas) {
    if (typeof imagem === 'string') {
      const link = String(imagem || '').trim();
      if (link) return link;
      continue;
    }

    const link = String(imagem?.link || '').trim();
    if (link) return link;

    const thumbLink = String(imagem?.linkMiniatura || '').trim();
    if (thumbLink) return thumbLink;
  }

  for (const imagem of externas) {
    if (typeof imagem === 'string') {
      const link = String(imagem || '').trim();
      if (link) return link;
      continue;
    }

    const link = String(imagem?.link || '').trim();
    if (link) return link;

    const thumbLink = String(imagem?.linkMiniatura || '').trim();
    if (thumbLink) return thumbLink;
  }

  const imagemUrl = String(detail?.imagemURL || '').trim();
  return imagemUrl || null;
}

function getRuntimeBatchOptions(options?: { batchSize?: number; pauseMs?: number }) {
  return {
    batchSize: Math.max(1, Number(options?.batchSize || 0) || 0),
    pauseMs: Math.max(0, Number(options?.pauseMs || 0) || 0),
  };
}

async function findBlingProductDetailsByIds(
  ids: number[],
  options?: { batchSize?: number; pauseMs?: number },
) {
  const uniqueIds = Array.from(new Set(ids.map((id) => Number(id)).filter(Boolean)));
  const details = new Map<number, any>();

  const runtime = getRuntimeBatchOptions(options);
  await processInBatches(
    uniqueIds,
    runtime.batchSize || uniqueIds.length || 1,
    runtime.pauseMs,
    async (batch) => {
      await mapWithConcurrency(batch, MERCADO_LIVRE_STATUS_CONCURRENCY, async (id) => {
        try {
          details.set(id, await fetchBlingProductDetailById(id));
        } catch {
          details.set(id, null);
        }

        return null;
      });
    },
  );

  return details;
}

function getBlingStockMaximum(detail: any) {
  const candidates = [
    detail?.estoque?.maximo,
    detail?.estoque?.saldoMaximo,
    detail?.estoqueMaximo,
    detail?.maximo,
  ];

  for (const candidate of candidates) {
    const value = toNumber(candidate, NaN);
    if (Number.isFinite(value) && value >= 0) return value;
  }

  return null;
}

function normalizeApiArray(data: any): any[] {
  if (Array.isArray(data)) return data as any[];
  if (Array.isArray(data?.data)) return data.data as any[];
  if (data && typeof data === 'object') return [data];
  return [];
}

function parseAnuncioStatus(value: any) {
  const rawCode = typeof value === 'object'
    ? Number(value?.id ?? value?.codigo ?? value?.value ?? value?.valor)
    : Number(value);
  const code = Number.isFinite(rawCode) ? rawCode : NaN;

  if (Number.isFinite(code)) {
    if (code === 1) return { code, label: 'Publicado', isActive: true };
    if (code === 2) return { code, label: 'Rascunho', isActive: false };
    if (code === 3) return { code, label: 'Pausado', isActive: false };
    if (code === 4) return { code, label: 'Com problema', isActive: false };
    return { code, label: String(value), isActive: false };
  }

  const text = String(extractSituationText(value) || '').trim();
  const normalized = normalizeText(text);
  if (!text) return null;

  if (/(^|[^a-z])(pausado|pausada)([^a-z]|$)/.test(normalized)) {
    return { code: 3, label: text, isActive: false };
  }
  if (/rascunh/.test(normalized)) {
    return { code: 2, label: text, isActive: false };
  }
  if (/(^|[^a-z])(inativo|inativa|finalizado|finalizada|encerrado|encerrada|cancelado|cancelada|suspenso|suspensa|bloqueado|bloqueada)([^a-z]|$)/.test(normalized)) {
    return { code: 4, label: text, isActive: false };
  }
  if (/revis/.test(normalized)) {
    return { code: 4, label: text, isActive: false };
  }
  if (/problema|erro|reprov/.test(normalized)) {
    return { code: 4, label: text, isActive: false };
  }
  if (/(^|[^a-z])(publicado|ativo|ativa)([^a-z]|$)/.test(normalized)) {
    return { code: 1, label: text, isActive: true };
  }

  return null;
}

function getProdutoLojaId(row: any) {
  const lojaId = Number(row?.loja?.id || row?.idLoja || 0);
  return Number.isFinite(lojaId) && lojaId > 0 ? lojaId : 0;
}

function getProdutoLojaIds(rows: any[]) {
  return Array.from(new Set(
    rows
      .map((row) => getProdutoLojaId(row))
      .filter((id): id is number => Number.isFinite(id) && id > 0),
  ));
}

function isLikelyMercadoLivreLink(row: any) {
  const codigo = String(row?.codigo || row?.codigoLoja || '').trim().toUpperCase();
  const lojaNome = normalizeText(String(row?.loja?.nome || row?.nomeLoja || ''));
  const lojaId = Number(row?.loja?.id || row?.idLoja || 0);
  // Verifica pelo código MLB, nome da loja ou ID conhecido do ML no Bling
  if (/^MLB/.test(codigo)) return true;
  if (/mercado ?livre/.test(lojaNome)) return true;
  // Rejeita explicitamente lojas conhecidas que não são ML
  // (ex: Nuvemshop codigo numerico simples sem prefixo ML)
  if (codigo && !/^ML/.test(codigo) && /^\d+$/.test(codigo)) return false;
  return false;
}

export async function fetchProdutoLojaLinksByProductId(productId: number, opts: { forceRefresh?: boolean } = {}) {
  const cached = opts.forceRefresh ? null : produtoLojaLinksCache.get(productId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.rows;
  }

  const data = await blingReq(`/produtos/lojas?pagina=1&limite=100&idProduto=${productId}`) as any;
  const rows: any[] = normalizeApiArray(data?.data);
  produtoLojaLinksCache.set(productId, {
    expiresAt: Date.now() + PRODUCT_STORE_LINK_CACHE_TTL_MS,
    rows,
  });
  return rows;
}

async function findProdutoLojaLinksByProductIds(ids: number[]) {
  const uniqueIds: number[] = Array.from(new Set(
    ids
      .map((id) => Number(id))
      .filter((id): id is number => Number.isFinite(id) && id > 0),
  ));
  const links = new Map<number, any[]>();

  await mapWithConcurrency(uniqueIds, MERCADO_LIVRE_STATUS_CONCURRENCY, async (productId) => {
    try {
      const rows = await fetchProdutoLojaLinksByProductId(productId);
      links.set(productId, rows);
    } catch {
      links.set(productId, []);
    }

    return null;
  });

  return links;
}

const MERCADO_LIVRE_SITUACOES = [1, 2, 3, 4];

async function listMercadoLivreAnunciosByProductStoreSituation(productId: number, lojaId: number, situacao: number) {
  const anuncios: any[] = [];
  let pagina = 1;

  while (true) {
    const data = await blingReq(
      `/anuncios?pagina=${pagina}&limite=100&idProduto=${productId}&tipoIntegracao=MercadoLivre&idLoja=${lojaId}&situacao=${situacao}`,
    ) as any;
    const rows = normalizeApiArray(data?.data);
    if (!rows.length) break;

    anuncios.push(...rows);

    if (rows.length < 100) break;
    pagina += 1;
    await sleep(120);
  }

  return anuncios;
}

async function listMercadoLivreAnunciosByStoreSituation(lojaId: number, situacao: number) {
  const anuncios: any[] = [];
  let pagina = 1;

  while (true) {
    const data = await blingReq(
      `/anuncios?pagina=${pagina}&limite=100&tipoIntegracao=MercadoLivre&idLoja=${lojaId}&situacao=${situacao}`,
    ) as any;
    const rows = normalizeApiArray(data?.data);
    if (!rows.length) break;

    anuncios.push(...rows);

    if (rows.length < 100) break;
    pagina += 1;
    await sleep(120);
  }

  return anuncios;
}

async function getMercadoLivreAnuncioDetail(idAnuncio: number, lojaId: number) {
  const data = await blingReq(`/anuncios/${idAnuncio}?tipoIntegracao=MercadoLivre&idLoja=${lojaId}`) as any;
  return data?.data || null;
}

function isLikelySameAnuncioTitle(produtoNome: string, anuncioTitulo: string) {
  const produto = normalizeTitle(produtoNome);
  const anuncio = normalizeTitle(anuncioTitulo);
  if (!produto || !anuncio) return false;
  if (produto === anuncio || produto.includes(anuncio) || anuncio.includes(produto)) return true;

  const tokens = produto.split(' ').filter((token) => token.length >= 4);
  if (!tokens.length) return false;

  const matched = tokens.filter((token) => anuncio.includes(token)).length;
  const minimum = Math.min(3, tokens.length);
  return matched >= minimum && matched >= Math.ceil(tokens.length * 0.6);
}

async function collectMercadoLivreStatusesForProduct(
  productId: number,
  lojaIds: number[],
  withDebug = false,
) {
  const collected: Array<{ code: number; label: string; isActive: boolean; anuncioId: number | null; lojaId: number }> = [];
  const consultas: Array<{
    lojaId: number;
    situacao: number;
    total: number;
    anuncioIds: number[];
      labels: string[];
      rows: Array<{ id: number | null; situacao: any; status: any }>;
      error?: string | null;
  }> = [];
  let hadErrors = false;

  for (const lojaId of lojaIds) {
    for (const situacao of MERCADO_LIVRE_SITUACOES) {
      try {
        const anuncios = await listMercadoLivreAnunciosByProductStoreSituation(productId, lojaId, situacao);

        if (withDebug) {
          consultas.push({
            lojaId,
            situacao,
            total: anuncios.length,
            anuncioIds: anuncios
              .map((anuncio) => Number(anuncio?.id || 0))
              .filter((id: number): id is number => Number.isFinite(id) && id > 0),
            labels: anuncios
              .map((anuncio) => String(extractSituationText(anuncio?.situacao ?? anuncio?.status ?? situacao) || '').trim())
              .filter((label: string): label is string => Boolean(label)),
            rows: anuncios.map((anuncio) => ({
              id: Number(anuncio?.id) || null,
              situacao: anuncio?.situacao ?? null,
              status: anuncio?.status ?? null,
            })),
            error: null,
          });
        }

        for (const anuncio of anuncios) {
          const parsed = parseAnuncioStatus(anuncio?.situacao ?? anuncio?.status ?? situacao);
          if (!parsed) continue;

          collected.push({
            ...parsed,
            anuncioId: Number(anuncio?.id) || null,
            lojaId,
          });
        }
      } catch (e: any) {
        hadErrors = true;
        if (withDebug) {
          consultas.push({
            lojaId,
            situacao,
            total: -1,
            anuncioIds: [],
            labels: ['erro'],
            rows: [],
            error: e?.message || String(e),
          });
        }
      }

      await sleep(120);
    }
  }

  return {
    collected,
    consultas,
    hadErrors,
  };
}

async function collectMercadoLivreStatusesFromLojaRows(
  lojaRows: any[],
  withDebug = false,
) {
  const seen = new Set<string>();
  const collected: Array<{ code: number; label: string; isActive: boolean; anuncioId: number | null; lojaId: number }> = [];
  const debugRows: Array<{
    lojaId: number | null;
    anuncioId: number | null;
    parsedLabel: string | null;
    parsedCode: number | null;
    parsedActive: boolean | null;
    error?: string | null;
  }> = [];
  let hadErrors = false;

  for (const row of lojaRows) {
    const lojaId = getProdutoLojaId(row);
    const anuncioId = Number(
      row?.idAnuncio
      || row?.anuncio?.id
      || row?.item?.id
      || row?.vinculo?.id
      || row?.id
      || 0,
    );

    if (!lojaId || !anuncioId) continue;

    const key = `${lojaId}:${anuncioId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    try {
      const anuncioDetail = await getMercadoLivreAnuncioDetail(anuncioId, lojaId);
      const parsed = parseAnuncioStatus(anuncioDetail?.status ?? anuncioDetail?.situacao ?? row?.status ?? row?.situacao);

      if (withDebug) {
        debugRows.push({
          lojaId,
          anuncioId,
          parsedLabel: parsed?.label || null,
          parsedCode: parsed?.code ?? null,
          parsedActive: parsed ? !!parsed.isActive : null,
          error: null,
        });
      }

      if (!parsed) continue;

      collected.push({
        ...parsed,
        anuncioId,
        lojaId,
      });
    } catch (e: any) {
      hadErrors = true;
      if (withDebug) {
        debugRows.push({
          lojaId,
          anuncioId,
          parsedLabel: null,
          parsedCode: null,
          parsedActive: null,
          error: e?.message || String(e),
        });
      }
    }
  }

  return {
    collected,
    debugRows,
    hadErrors,
  };
}

async function collectMercadoLivreStatusesStoreWideForProducts(
  productIds: number[],
  productStoreLinks: Map<number, any[]>,
) {
  const targetProductIds = new Set(
    productIds
      .map((id) => Number(id))
      .filter((id): id is number => Number.isFinite(id) && id > 0),
  );
  const collectedByProductId = new Map<number, Array<{
    code: number;
    label: string;
    isActive: boolean;
    anuncioId: number | null;
    lojaId: number;
  }>>();
  const lojaIds = new Set<number>();
  const anuncioIdToProductId = new Map<number, number>();
  let hadErrors = false;

  for (const productId of targetProductIds) {
    const lojaRows = productStoreLinks.get(productId) || [];
    for (const row of lojaRows) {
      const lojaId = getProdutoLojaId(row);
      if (lojaId) lojaIds.add(lojaId);

      const anuncioId = Number(
        row?.idAnuncio
        || row?.anuncio?.id
        || row?.item?.id
        || row?.vinculo?.id
        || row?.id
        || 0,
      );
      if (anuncioId > 0 && !anuncioIdToProductId.has(anuncioId)) {
        anuncioIdToProductId.set(anuncioId, productId);
      }
    }
  }

  for (const lojaId of lojaIds) {
    for (const situacao of MERCADO_LIVRE_SITUACOES) {
      try {
        const anuncios = await listMercadoLivreAnunciosByStoreSituation(lojaId, situacao);

        for (const anuncio of anuncios) {
          const anuncioId = Number(anuncio?.id || 0) || null;
          const productIdFromAnuncio = Number(
            anuncio?.produto?.id
            || anuncio?.produto?.idProduto
            || anuncio?.item?.produto?.id
            || anuncio?.item?.produto?.idProduto
            || 0,
          ) || null;
          const resolvedProductId = (
            (productIdFromAnuncio && targetProductIds.has(productIdFromAnuncio) ? productIdFromAnuncio : null)
            || (anuncioId ? anuncioIdToProductId.get(anuncioId) || null : null)
          );

          if (!resolvedProductId || !targetProductIds.has(resolvedProductId)) continue;

          const parsed = parseAnuncioStatus(anuncio?.situacao ?? anuncio?.status ?? situacao);
          if (!parsed) continue;

          const current = collectedByProductId.get(resolvedProductId) || [];
          current.push({
            ...parsed,
            anuncioId,
            lojaId,
          });
          collectedByProductId.set(resolvedProductId, current);
        }
      } catch {
        hadErrors = true;
      }

      await sleep(120);
    }
  }

  return {
    collectedByProductId,
    hadErrors,
  };
}

// Resolve o link público do ML a partir do blingProdutoId
// Usa o mesmo fluxo do botão "Atualizar Link ML" já existente no sistema
export async function resolveMLLinkForBlingProduct(blingProdutoId: number): Promise<{ link: string | null; itemId: string | null }> {
  try {
    const result = await collectMercadoLivreStatusByProductIds([blingProdutoId]);
    const status = result.statuses?.get(blingProdutoId);
    if (!status?.found || !status.anuncioIds?.length) return { link: null, itemId: null };

    const lojaId = status.lojaIds?.[0] || 205204423;

    for (const anuncioId of status.anuncioIds) {
      try {
        const anuncioDetail = await getMercadoLivreAnuncioDetail(anuncioId, lojaId);
        const detailLink = findFirstMercadoLivreLink(anuncioDetail);
        const detailCode = findFirstMercadoLivreItemCode(detailLink) || findFirstMercadoLivreItemCode(anuncioDetail);
        if (detailCode) {
          const publicLink = await resolveMercadoLivrePublicLinkByItemCode(detailCode);
          return { link: publicLink || detailLink, itemId: detailCode };
        }
        if (detailLink) return { link: detailLink, itemId: findFirstMercadoLivreItemCode(detailLink) };
      } catch { /* tenta proximo */ }
    }
  } catch { /* sem resultado */ }
  return { link: null, itemId: null };
}

export async function collectMercadoLivreStatusByProductIds(
  ids: number[],
  withDebug = false,
  options?: {
    batchSize?: number;
    pauseMs?: number;
    onProductProcessed?: (productId: number) => Promise<void> | void;
    onRetryProgress?: (payload: { attempt: number; unresolvedCount: number; totalIds: number }) => Promise<void> | void;
  },
) : Promise<MercadoLivreStatusCollectionResult> {

  const uniqueIds: number[] = Array.from(new Set(
    ids
      .map((id) => Number(id))
      .filter((id): id is number => Number.isFinite(id) && id > 0),
  ));
  const runtime = getRuntimeBatchOptions(options);
  const productStoreLinks = await findProdutoLojaLinksByProductIds(uniqueIds);
  const statuses = new Map<number, MercadoLivreStatusResult>();
  const debugByProductId = new Map<number, MercadoLivreStatusDebugInfo>();

  if (!withDebug) {
    const storeWide = await collectMercadoLivreStatusesStoreWideForProducts(uniqueIds, productStoreLinks);

    await processInBatches(
      uniqueIds,
      runtime.batchSize || uniqueIds.length || 1,
      runtime.pauseMs,
      async (batch) => {
        await mapWithConcurrency(batch, MERCADO_LIVRE_STATUS_CONCURRENCY, async (productId) => {
          const lojaRows = productStoreLinks.get(productId) || [];
          const lojaIds = getProdutoLojaIds(lojaRows);
          let collected = storeWide.collectedByProductId.get(productId) || [];

          if ((!collected.length || storeWide.hadErrors) && lojaRows.length) {
            const primary = await collectMercadoLivreStatusesForProduct(productId, lojaIds, false);
            collected = primary.collected;

            if ((!collected.length || primary.hadErrors) && lojaRows.length) {
              const fallback = await collectMercadoLivreStatusesFromLojaRows(lojaRows.filter(isLikelyMercadoLivreLink), false);
              if (fallback.collected.length) {
                collected = [...collected, ...fallback.collected];
              }
            }
          }

          const prioritized = collected.find((item) => !item.isActive) || collected.find((item) => item.isActive) || null;

          statuses.set(productId, prioritized
            ? {
                found: true,
                label: prioritized.label,
                isActive: prioritized.isActive,
                code: prioritized.code,
                anuncioIds: Array.from(new Set(collected.map((item) => item.anuncioId).filter(Boolean))) as number[],
                lojaIds: Array.from(new Set(collected.map((item) => item.lojaId))),
                initialFound: true,
                retryAttempts: 0,
                resolvedByRetry: false,
                retryHistory: [],
              }
            : {
                found: false,
                label: null,
                isActive: false,
                code: null,
                anuncioIds: [],
                lojaIds,
                initialFound: false,
                retryAttempts: 0,
                resolvedByRetry: false,
                retryHistory: [],
              });

          await options?.onProductProcessed?.(productId);

          return null;
        });
      },
    );

    let unresolvedIds = uniqueIds.filter((productId) => {
      const current = statuses.get(productId);
      const lojaRows = productStoreLinks.get(productId) || [];
      return lojaRows.length > 0 && !current?.found;
    });

    const retryBatchSize = Math.max(5, Math.min(25, runtime.batchSize || MERCADO_LIVRE_STATUS_CONCURRENCY));
    const retryPauseMs = Math.max(150, Math.min(Math.max(runtime.pauseMs, MERCADO_LIVRE_UNRESOLVED_RETRY_PAUSE_MS), 1000));

    for (let attempt = 0; attempt < MERCADO_LIVRE_UNRESOLVED_RETRY_ATTEMPTS && unresolvedIds.length; attempt += 1) {
      await options?.onRetryProgress?.({
        attempt: attempt + 1,
        unresolvedCount: unresolvedIds.length,
        totalIds: uniqueIds.length,
      });
      await processInBatches(
        unresolvedIds,
        retryBatchSize,
        retryPauseMs,
        async (batch) => {
          await mapWithConcurrency(batch, MERCADO_LIVRE_STATUS_CONCURRENCY, async (productId) => {
            const lojaRows = productStoreLinks.get(productId) || [];
            if (!lojaRows.length) return null;
            const current = statuses.get(productId);
            const retryHistory = Array.isArray(current?.retryHistory)
              ? [...current.retryHistory]
              : [];

            let collected: Array<{
              code: number;
              label: string;
              isActive: boolean;
              anuncioId: number | null;
              lojaId: number;
            }> = [];

            const detailFallback = await collectMercadoLivreStatusesFromLojaRows(lojaRows.filter(isLikelyMercadoLivreLink), false);
            if (detailFallback.collected.length) {
              collected = detailFallback.collected;
              const prioritized = collected.find((item) => !item.isActive) || collected.find((item) => item.isActive) || null;
              retryHistory.push({
                attempt: attempt + 1,
                source: 'detail_fallback',
                found: true,
                code: prioritized?.code ?? null,
                label: prioritized?.label ?? null,
              });
            } else {
              retryHistory.push({
                attempt: attempt + 1,
                source: 'detail_fallback',
                found: false,
                code: null,
                label: null,
              });
            }

            if (!collected.length) {
              const lojaIds = getProdutoLojaIds(lojaRows);
              const primary = await collectMercadoLivreStatusesForProduct(productId, lojaIds, false);
              if (primary.collected.length) {
                collected = primary.collected;
                const prioritized = collected.find((item) => !item.isActive) || collected.find((item) => item.isActive) || null;
                retryHistory.push({
                  attempt: attempt + 1,
                  source: 'product_store_query',
                  found: true,
                  code: prioritized?.code ?? null,
                  label: prioritized?.label ?? null,
                });
              } else {
                retryHistory.push({
                  attempt: attempt + 1,
                  source: 'product_store_query',
                  found: false,
                  code: null,
                  label: null,
                });
              }
            }

            if (!collected.length) {
              statuses.set(productId, {
                found: false,
                label: current?.label ?? null,
                isActive: current?.isActive ?? false,
                code: current?.code ?? null,
                anuncioIds: current?.anuncioIds || [],
                lojaIds: current?.lojaIds || getProdutoLojaIds(lojaRows),
                initialFound: current?.initialFound ?? false,
                retryAttempts: attempt + 1,
                resolvedByRetry: current?.resolvedByRetry ?? false,
                retryHistory,
              });
              return null;
            }

            const prioritized = collected.find((item) => !item.isActive) || collected.find((item) => item.isActive) || null;
            if (!prioritized) return null;

            statuses.set(productId, {
              found: true,
              label: prioritized.label,
              isActive: prioritized.isActive,
              code: prioritized.code,
              anuncioIds: Array.from(new Set(collected.map((item) => item.anuncioId).filter(Boolean))) as number[],
              lojaIds: Array.from(new Set(collected.map((item) => item.lojaId))),
              initialFound: current?.initialFound ?? false,
              retryAttempts: attempt + 1,
              resolvedByRetry: !(current?.initialFound ?? false),
              retryHistory,
            });

            return null;
          });
        },
      );

      unresolvedIds = unresolvedIds.filter((productId) => {
        const current = statuses.get(productId);
        return !current?.found;
      });

      if (unresolvedIds.length) {
        await sleep(Math.min(1500, retryPauseMs + (attempt * 75)));
      }
    }

    return {
      statuses,
      debugByProductId,
      productStoreLinks,
    };
  }

  for (const productId of uniqueIds) {
    const lojaRows = productStoreLinks.get(productId) || [];
    const lojaIds = getProdutoLojaIds(lojaRows);
    const primary = await collectMercadoLivreStatusesForProduct(productId, lojaIds, true);
    let collected = primary.collected;
    const consultas = [...primary.consultas];

    if ((!collected.length || primary.hadErrors) && lojaRows.length) {
      const fallback = await collectMercadoLivreStatusesFromLojaRows(lojaRows.filter(isLikelyMercadoLivreLink), true);
      if (fallback.collected.length) {
        collected = [...collected, ...fallback.collected];
      }
      if (fallback.debugRows.length) {
        consultas.push({
          lojaId: -1,
          situacao: -1,
          total: fallback.collected.length,
          anuncioIds: fallback.debugRows.map((row) => row.anuncioId).filter((id): id is number => Number.isFinite(Number(id)) && Number(id) > 0),
          labels: fallback.debugRows.map((row) => row.parsedLabel || '').filter(Boolean),
          rows: fallback.debugRows.map((row) => ({
            id: row.anuncioId,
            situacao: row.parsedCode,
            status: row.parsedLabel,
          })),
          error: fallback.hadErrors ? 'fallback_detail_partial_error' : null,
        });
      }
    }

    const prioritized = collected.find((item) => !item.isActive) || collected.find((item) => item.isActive) || null;

    statuses.set(productId, prioritized
      ? {
          found: true,
          label: prioritized.label,
          isActive: prioritized.isActive,
          code: prioritized.code,
          anuncioIds: Array.from(new Set(collected.map((item) => item.anuncioId).filter(Boolean))) as number[],
          lojaIds: Array.from(new Set(collected.map((item) => item.lojaId))),
          initialFound: true,
          retryAttempts: 0,
          resolvedByRetry: false,
          retryHistory: [],
        }
      : {
          found: false,
          label: null,
          isActive: false,
          code: null,
          anuncioIds: [],
          lojaIds,
          initialFound: false,
          retryAttempts: 0,
          resolvedByRetry: false,
          retryHistory: [],
        });

    if (withDebug) {
      debugByProductId.set(productId, {
        lojaIds,
        consultas,
      });
    }
  }

  return {
    statuses,
    debugByProductId,
    productStoreLinks,
  };
}

function createEmptyMercadoLivreStatusCollectionResult(): MercadoLivreStatusCollectionResult {
  return {
    statuses: new Map<number, MercadoLivreStatusResult>(),
    debugByProductId: new Map<number, MercadoLivreStatusDebugInfo>(),
    productStoreLinks: new Map<number, any[]>(),
  };
}

async function findMercadoLivreStatusByProductIds(
  ids: number[],
  options?: {
    batchSize?: number;
    pauseMs?: number;
    onProductProcessed?: (productId: number) => Promise<void> | void;
    onRetryProgress?: (payload: { attempt: number; unresolvedCount: number; totalIds: number }) => Promise<void> | void;
  },
) {
  const { statuses } = await collectMercadoLivreStatusByProductIds(ids, false, options);
  return statuses;
}

function classifyMarketplaceStatusText(text: string) {
  const label = String(text || '').trim();
  const normalized = normalizeText(label);
  const upper = label.toUpperCase();

  if (!label) {
    return { label: null, normalized: '', kind: 'unknown' as const };
  }

  if (upper === 'A' || upper === 'ATIVO' || upper === 'PUBLICADO') {
    return { label, normalized, kind: 'active' as const };
  }

  if (['P', 'PAUSADO', 'INATIVO', 'FINALIZADO', 'ENCERRADO', 'CANCELADO', 'RASCUNHO', 'BLOQUEADO', 'SUSPENSO'].includes(upper)) {
    return { label, normalized, kind: 'inactive' as const };
  }

  if (/inativ|pausad|finaliz|encerrad|cancel|exclu|rascunh|reprov|bloque|suspens|erro/.test(normalized)) {
    return { label, normalized, kind: 'inactive' as const };
  }

  if (/(^|[^a-z])(ativo|publicado|publicada|anuncio ativo|anuncio publicado)([^a-z]|$)/.test(normalized)) {
    return { label, normalized, kind: 'active' as const };
  }

  return { label, normalized, kind: 'unknown' as const };
}

function inferMarketplaceStatusFromText(text: string) {
  const label = String(text || '').trim();
  const normalized = normalizeText(label);
  const hasMlContext = hasMercadoLivreMarker(label);

  if (!hasMlContext) {
    return {
      label: null,
      normalized,
      isActive: false,
      found: false,
    };
  }

  if (/pausad|inativ|finaliz|encerrad|cancel|exclu|rascunh|reprov|bloque|suspens|desativ/.test(normalized)) {
    return {
      label,
      normalized,
      isActive: false,
      found: true,
    };
  }

  if (/(^|[^a-z])(ativo|publicado|publicada|anuncio ativo|anuncio publicado)([^a-z]|$)/.test(normalized) || /\bA\b/.test(label)) {
    return {
      label,
      normalized,
      isActive: true,
      found: true,
    };
  }

  return {
    label: null,
    normalized,
    isActive: false,
    found: false,
  };
}

function createLocalSkuResumo(sku: string) {
  return {
    sku,
    qtdTotalAnb: 0,
    qtdDisponivelAnb: 0,
    qtdVendidasAnb: 0,
    qtdVendidasAnoCorrente: 0,
    qtdPrejuizoAnb: 0,
    idsPecaPrejuizo: [] as string[],
    motivosPrejuizo: [] as string[],
    descricaoAnb: null as string | null,
    moto: null as string | null,
  };
}

function isVendaNoAnoCorrente(dataVenda: any) {
  if (!dataVenda) return false;
  const date = dataVenda instanceof Date ? dataVenda : new Date(dataVenda);
  if (Number.isNaN(date.getTime())) return false;
  return Number(getTimezoneDateParts(date).dateKey.slice(0, 4)) === Number(getTimezoneDateParts(new Date()).dateKey.slice(0, 4));
}

function buildLocalSkuResumoMap(codigos: string[], pecas: any[]) {
  const localMap = new Map<string, any>();

  for (const peca of pecas) {
    const baseSku = getBaseSku(peca.idPeca);
    if (!baseSku) continue;

    const current = localMap.get(baseSku) || createLocalSkuResumo(baseSku);
    current.qtdTotalAnb += 1;
    current.qtdDisponivelAnb += peca.disponivel && !peca.emPrejuizo ? 1 : 0;
    current.qtdVendidasAnb += !peca.disponivel && !peca.emPrejuizo ? 1 : 0;
    current.qtdVendidasAnoCorrente += !peca.disponivel && !peca.emPrejuizo && isVendaNoAnoCorrente(peca.dataVenda) ? 1 : 0;

    if (peca.emPrejuizo) {
      current.qtdPrejuizoAnb += 1;
      current.idsPecaPrejuizo.push(peca.idPeca);
      if (peca.prejuizo?.motivo) current.motivosPrejuizo.push(peca.prejuizo.motivo);
    }

    if (!current.descricaoAnb) current.descricaoAnb = peca.descricao || null;
    if (!current.moto && peca.moto) current.moto = `${peca.moto.marca} ${peca.moto.modelo}`;
    localMap.set(baseSku, current);
  }

  for (const codigo of codigos) {
    if (!localMap.has(codigo)) {
      localMap.set(codigo, createLocalSkuResumo(codigo));
    }
  }

  return localMap;
}

async function listPecasForComparacaoByCodes(codigos: string[]) {
  const whereOr = codigos.flatMap((codigo) => [
    { idPeca: codigo },
    { idPeca: { startsWith: `${codigo}-` } },
  ]);

  return prisma.peca.findMany({
    where: { OR: whereOr },
    select: {
      id: true,
      idPeca: true,
      descricao: true,
      localizacao: true,
      blingPedidoId: true,
      blingPedidoNum: true,
      detranEtiqueta: true,
      mercadoLivreItemId: true,
      mercadoLivreLink: true,
      disponivel: true,
      emPrejuizo: true,
      dataVenda: true,
      pesoLiquido: true,
      pesoBruto: true,
      largura: true,
      altura: true,
      profundidade: true,
      numeroPeca: true,
      fotoCapaArquivo: true,
      fotoCapaNome: true,
      prejuizo: { select: { motivo: true } },
      moto: { select: { marca: true, modelo: true } },
    },
    orderBy: { idPeca: 'asc' },
  });
}

async function loadLocalSkuResumoByCodes(codigos: string[]) {
  const uniqueCodes = Array.from(new Set(codigos.map((codigo) => getBaseSku(codigo)).filter(Boolean)));
  const pecas = uniqueCodes.length ? await listPecasForComparacaoByCodes(uniqueCodes) : [];
  return {
    codigos: uniqueCodes,
    pecas,
    localMap: buildLocalSkuResumoMap(uniqueCodes, pecas),
  };
}

async function loadAllLocalSkuResumo(escopo = 'full') {
  const pecas: any[] = await (prisma as any).peca.findMany({
    where: { sucata: false },
    select: {
      id: true,
      idPeca: true,
      descricao: true,
      localizacao: true,
      detranEtiqueta: true,
      mercadoLivreItemId: true,
      mercadoLivreLink: true,
      disponivel: true,
      emPrejuizo: true,
      dataVenda: true,
      prejuizo: { select: { motivo: true } },
      moto: { select: { marca: true, modelo: true } },
    },
    orderBy: { idPeca: 'asc' },
  });

  const todosCodigos = Array.from(new Set(
    pecas
      .map((peca) => getBaseSku(peca.idPeca))
      .filter(Boolean),
  )).sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));

  const localMap = buildLocalSkuResumoMap(todosCodigos, pecas);
  const normalizedEscopo = normalizeAuditoriaEscopo(escopo);
  const codigos = todosCodigos.filter((codigo) => {
    const local = localMap.get(codigo) || createLocalSkuResumo(codigo);
    if (normalizedEscopo === 'com_estoque') return local.qtdDisponivelAnb > 0;
    if (normalizedEscopo === 'com_estoque_mais_vendidos_ano') {
      return local.qtdDisponivelAnb > 0 || local.qtdVendidasAnoCorrente > 0;
    }
    return true;
  });

  return {
    codigos,
    todosCodigos,
    pecas,
    localMap,
  };
}

function buildDivergenciaPayload(
  codigo: string,
  local: any,
  qtdBling: number,
  descricaoBling: string | null,
  statusMercadoLivre: any,
  overrides: any,
) {
  return {
    sku: codigo,
    estoqueAnb: local.qtdDisponivelAnb,
    estoqueBling: qtdBling,
    qtdTotalAnb: local.qtdTotalAnb,
    qtdVendidasAnb: local.qtdVendidasAnb,
    qtdPrejuizoAnb: local.qtdPrejuizoAnb,
    idsPecaPrejuizo: Array.from(new Set(local.idsPecaPrejuizo)),
    motivosPrejuizo: Array.from(new Set(local.motivosPrejuizo)),
    descricaoAnb: local.descricaoAnb,
    descricaoBling,
    moto: local.moto,
    statusMercadoLivre: statusMercadoLivre.label,
    statusMercadoLivreAtivo: statusMercadoLivre.found ? statusMercadoLivre.isActive : null,
    ...overrides,
  };
}

async function syncPecaMetadataFromBling(
  localPecas: any[],
  produtosBling: Map<string, any>,
  detalhesBlingByProductId: Map<number, any>,
  productStoreLinksByProductId: Map<number, any[]>,
  options?: {
    syncLocalizacao?: boolean;
    syncDetran?: boolean;
    syncMercadoLivreItemId?: boolean;
    syncMercadoLivreLink?: boolean;
    syncCamposFisicos?: boolean;
    statusMercadoLivreByProductId?: Map<number, {
      found: boolean;
      label: string | null;
      isActive: boolean;
      code: number | null;
      anuncioIds: number[];
      lojaIds: number[];
    }>;
  },
) {
  if (!localPecas.length) return 0;

  const currentLinkBySku = new Map<string, string>();
  for (const peca of localPecas) {
    const skuBase = getBaseSku(peca.idPeca);
    const currentLink = String(peca.mercadoLivreLink || '').trim();
    if (!skuBase || !currentLink || currentLinkBySku.has(skuBase)) continue;
    currentLinkBySku.set(skuBase, currentLink);
  }

  const targetBySku = new Map<string, {
    location: string | null;
    locationResolved: boolean;
    detranEtiqueta: string | null;
    detranResolved: boolean;
    mercadoLivreItemId: string | null;
    mercadoLivreItemIdResolved: boolean;
    mercadoLivreLink: string | null;
    mercadoLivreLinkResolved: boolean;
    pesoLiquido: number | null;
    pesoBruto: number | null;
    largura: number | null;
    altura: number | null;
    profundidade: number | null;
    numeroPeca: string | null;
    camposFisicosResolved: boolean;
  }>();
  for (const peca of localPecas) {
    const skuBase = getBaseSku(peca.idPeca);
    if (!skuBase || targetBySku.has(skuBase)) continue;

    const produto = produtosBling.get(skuBase);
    if (!produto) continue;

    const detail = produto?.id ? (detalhesBlingByProductId.get(Number(produto.id)) || null) : null;
    const lojaRows = produto?.id ? (productStoreLinksByProductId.get(Number(produto.id)) || []) : [];
    const anuncioStatus = produto?.id
      ? (options?.statusMercadoLivreByProductId?.get(Number(produto.id)) || null)
      : null;
    const locationMeta = resolveBlingLocation(produto, detail);
    const detranMeta = options?.syncDetran
      ? await resolveBlingDetranEtiqueta(produto, detail)
      : { etiqueta: null, resolved: false };
    const mercadoLivreItemId = options?.syncMercadoLivreItemId || options?.syncMercadoLivreLink
      ? resolveBlingMercadoLivreItemId(produto, detail, lojaRows)
      : null;
    const mercadoLivreItemIdResolved = !!mercadoLivreItemId;
    const mercadoLivreLinkMeta = options?.syncMercadoLivreLink
      ? await resolveBlingMercadoLivreLinkWithFallback(produto, detail, lojaRows, {
          currentLink: currentLinkBySku.get(skuBase) || null,
          anuncioStatus,
        })
      : { link: null, resolved: false };

    // Campos físicos e número de peça do detalhe do Bling
    const camposCustomizados: any[] = Array.isArray(detail?.camposCustomizados) ? detail.camposCustomizados : [];
    const pesoLiquido = detail?.pesoLiquido != null ? Number(detail.pesoLiquido) : null;
    const pesoBruto = detail?.pesoBruto != null ? Number(detail.pesoBruto) : null;
    const largura = detail?.dimensoes?.largura != null ? Number(detail.dimensoes.largura) : null;
    const altura = detail?.dimensoes?.altura != null ? Number(detail.dimensoes.altura) : null;
    const profundidade = detail?.dimensoes?.profundidade != null ? Number(detail.dimensoes.profundidade) : null;
    const numeroPeca = camposCustomizados.find((c: any) => Number(c.idCampoCustomizado) === BLING_NUMERO_PECA_CAMPO_ID)?.valor || null;
    const camposFisicosResolved = options?.syncCamposFisicos && detail != null;

    if (!locationMeta.resolved && !detranMeta.resolved && !mercadoLivreItemIdResolved && !mercadoLivreLinkMeta.resolved && !camposFisicosResolved) continue;

    targetBySku.set(skuBase, {
      location: locationMeta.location,
      locationResolved: locationMeta.resolved,
      detranEtiqueta: detranMeta.etiqueta,
      detranResolved: detranMeta.resolved,
      mercadoLivreItemId,
      mercadoLivreItemIdResolved,
      pesoLiquido,
      pesoBruto,
      largura,
      altura,
      profundidade,
      numeroPeca,
      camposFisicosResolved: !!camposFisicosResolved,
      mercadoLivreLink: mercadoLivreLinkMeta.link,
      mercadoLivreLinkResolved: mercadoLivreLinkMeta.resolved,
    });
  }

  if (!targetBySku.size) return 0;

  const groupedUpdates = new Map<string, { ids: number[]; data: { localizacao?: string | null; detranEtiqueta?: string | null; mercadoLivreItemId?: string | null; mercadoLivreLink?: string | null; pesoLiquido?: number | null; pesoBruto?: number | null; largura?: number | null; altura?: number | null; profundidade?: number | null; numeroPeca?: string | null } }>();

  for (const peca of localPecas) {
    const skuBase = getBaseSku(peca.idPeca);
    if (!skuBase) continue;

    const target = targetBySku.get(skuBase);
    if (!target) continue;

    const data: { localizacao?: string | null; detranEtiqueta?: string | null; mercadoLivreItemId?: string | null; mercadoLivreLink?: string | null; pesoLiquido?: number | null; pesoBruto?: number | null; largura?: number | null; altura?: number | null; profundidade?: number | null; numeroPeca?: string | null } = {};

    if (options?.syncLocalizacao && target.locationResolved) {
      const currentLocation = normalizeLocation(peca.localizacao);
      if (currentLocation !== target.location) {
        data.localizacao = target.location;
      }
    }

    if (options?.syncDetran && target.detranResolved) {
      const currentDetran = normalizeDetranEtiqueta(peca.detranEtiqueta);
      if (currentDetran !== target.detranEtiqueta) {
        data.detranEtiqueta = target.detranEtiqueta;
      }
    }

    if (options?.syncMercadoLivreItemId && target.mercadoLivreItemIdResolved) {
      const currentItemId = String(peca.mercadoLivreItemId || '').trim().toUpperCase() || null;
      if (currentItemId !== target.mercadoLivreItemId) {
        data.mercadoLivreItemId = target.mercadoLivreItemId;
      }
    }

    if (options?.syncMercadoLivreLink && target.mercadoLivreLinkResolved) {
      const currentLink = String(peca.mercadoLivreLink || '').trim() || null;
      if (currentLink !== target.mercadoLivreLink) {
        data.mercadoLivreLink = target.mercadoLivreLink;
      }
    }

    if (options?.syncCamposFisicos && target.camposFisicosResolved) {
      if (target.pesoLiquido !== undefined) data.pesoLiquido = target.pesoLiquido;
      if (target.pesoBruto !== undefined) data.pesoBruto = target.pesoBruto;
      if (target.largura !== undefined) data.largura = target.largura;
      if (target.altura !== undefined) data.altura = target.altura;
      if (target.profundidade !== undefined) data.profundidade = target.profundidade;
      if (target.numeroPeca !== undefined) data.numeroPeca = target.numeroPeca;
    }

    if (!Object.keys(data).length) continue;

    const key = JSON.stringify(data);
    const currentGroup = groupedUpdates.get(key) || { ids: [], data };
    currentGroup.ids.push(Number(peca.id));
    groupedUpdates.set(key, currentGroup);
  }

  if (!groupedUpdates.size) return 0;

  await prisma.$transaction(
    Array.from(groupedUpdates.values()).map((group) => prisma.peca.updateMany({
      where: { id: { in: group.ids } },
      data: group.data,
    })),
  );

  return Array.from(groupedUpdates.values()).reduce((sum, group) => sum + group.ids.length, 0);
}

function getSkusMissingDetran(localPecas: any[]) {
  const pending = new Set<string>();

  for (const peca of localPecas) {
    const skuBase = getBaseSku(peca.idPeca);
    if (!skuBase) continue;
    if (!normalizeDetranEtiqueta(peca.detranEtiqueta)) {
      pending.add(skuBase);
    }
  }

  return pending;
}

async function compareProdutosBlingCodes(
  codigosInput: string[],
  options?: {
    batchSize?: number;
    pauseMs?: number;
    localMap?: Map<string, any>;
    localPecas?: any[];
    syncLocalizacao?: boolean;
    syncDetran?: boolean;
    syncMercadoLivreItemId?: boolean;
    syncMercadoLivreLink?: boolean;
    syncCamposFisicos?: boolean;
    nuvemshopAtiva?: boolean;
    nuvemshopLojaId?: number;
    nuvemshopStatusMap?: Map<string, NuvemshopAnuncioStatus>;
    suppressMarketplaceErrors?: boolean;
    auditarShopee?: boolean;
    auditarMagalu?: boolean;
    corrigirMagalu?: boolean; // zera o estoque do anuncio Magalu quando essa e a unica divergencia do SKU (so auditorias automaticas)
    traceSkus?: Set<string> | string[];
    onProgress?: (payload: { totalParaProcessar: number; totalProcessados: number; fase: string }) => Promise<void> | void;
  },
) {
  const codigos = Array.from(new Set(codigosInput.map((codigo) => getBaseSku(codigo)).filter(Boolean)));
  const totalParaProcessar = codigos.length;
  const traceSkuSet = options?.traceSkus instanceof Set
    ? options.traceSkus
    : new Set(Array.isArray(options?.traceSkus) ? options.traceSkus.map((codigo) => getBaseSku(codigo)).filter(Boolean) : []);
  const traceBySku = new Map<string, any>();
  let progressState = {
    totalParaProcessar,
    totalProcessados: 0,
    fase: 'Iniciando',
  };
  let lastProgressSignature = '';
  const warnings = new Set<string>();
  const emitProgress = async (patch: Partial<typeof progressState>) => {
    progressState = { ...progressState, ...patch };
    if (!options?.onProgress) return;
    const signature = `${progressState.totalParaProcessar}|${progressState.totalProcessados}|${progressState.fase}`;
    if (signature === lastProgressSignature) return;
    lastProgressSignature = signature;
    await options.onProgress(progressState);
  };
  if (!codigos.length) {
    await emitProgress({ totalProcessados: 0, fase: 'Concluido' });
    return {
      ok: true,
      totalConsultados: 0,
      totalDivergencias: 0,
      totalSemDivergencia: 0,
      divergencias: [],
      traceSkus: {},
    };
  }

  await emitProgress({ totalProcessados: 0, fase: 'Consultando catalogo do Bling' });

  const localLoaded = !options?.localMap || !options?.localPecas
    ? await loadLocalSkuResumoByCodes(codigos)
    : null;
  const localMap = options?.localMap || localLoaded?.localMap || new Map<string, any>();
  const localPecas = options?.localPecas || localLoaded?.pecas || [];
  const skusMissingDetran = options?.syncDetran ? getSkusMissingDetran(localPecas) : new Set<string>();
  const produtosBling = await findBlingProductsByCodes(codigos);
  const produtoIdsParaStatus = Array.from(new Set(
    codigos
      .map((codigo) => Number(produtosBling.get(codigo)?.id || 0))
    .filter((id): id is number => Number.isFinite(id) && id > 0),
  ));
  const productIdToCodeCount = new Map<number, number>();
  let codigosSemProdutoBling = 0;
  codigos.forEach((codigo) => {
    const productId = Number(produtosBling.get(codigo)?.id || 0);
    if (!productId) {
      codigosSemProdutoBling += 1;
      return;
    }
    productIdToCodeCount.set(productId, (productIdToCodeCount.get(productId) || 0) + 1);
  });
  const processedProductIds = new Set<number>();
  await emitProgress({
    totalProcessados: codigosSemProdutoBling,
    fase: produtoIdsParaStatus.length ? 'Consultando status do Mercado Livre' : 'Consolidando divergencias',
  });
  const produtoIdsParaDetalhe = Array.from(new Set(
    codigos
      .map((codigo) => {
        const produto = produtosBling.get(codigo);
        if (!produto?.id) return 0;

        const qtdBling = toNumber(produto?.estoque?.saldoVirtualTotal ?? produto?.estoque?.saldo ?? 0);
        const locationMeta = resolveBlingLocation(produto);
        const needsLocationDetail = !!options?.syncLocalizacao && !locationMeta.resolved;
        const needsDetranDetail = !!options?.syncDetran && skusMissingDetran.has(codigo);
        const needsCamposFisicos = !!options?.syncCamposFisicos;
        return qtdBling > 0 || needsLocationDetail || needsDetranDetail || needsCamposFisicos ? Number(produto.id) : 0;
      })
      .filter((id): id is number => Number.isFinite(id) && id > 0),
  ));

  const [mercadoLivreStatusData, detalhesBlingByProductId] = await Promise.all([
    (async () => {
      try {
        return await collectMercadoLivreStatusByProductIds(produtoIdsParaStatus, false, {
          batchSize: options?.batchSize,
          pauseMs: options?.pauseMs,
          onProductProcessed: async (productId) => {
            if (processedProductIds.has(productId)) return;
            processedProductIds.add(productId);
            await emitProgress({
              totalProcessados: Math.min(
                totalParaProcessar,
                codigosSemProdutoBling + Array.from(processedProductIds).reduce((sum, id) => sum + (productIdToCodeCount.get(id) || 0), 0),
              ),
              fase: 'Consultando status do Mercado Livre',
            });
          },
          onRetryProgress: async ({ attempt, unresolvedCount }) => {
            await emitProgress({
              totalProcessados: totalParaProcessar,
              fase: `Reprocessando ${unresolvedCount} pendente(s) no Mercado Livre (tentativa ${attempt}/${MERCADO_LIVRE_UNRESOLVED_RETRY_ATTEMPTS})`,
            });
          },
        });
      } catch (error: any) {
        if (!options?.suppressMarketplaceErrors) throw error;
        warnings.add(error?.message || 'Falha ao consultar status do Mercado Livre.');
        await emitProgress({
          totalProcessados: codigosSemProdutoBling,
          fase: 'Seguindo sem status do Mercado Livre',
        });
        return createEmptyMercadoLivreStatusCollectionResult();
      }
    })(),
    findBlingProductDetailsByIds(produtoIdsParaDetalhe, options),
  ]);
  const statusMercadoLivreByProductId = mercadoLivreStatusData.statuses;
  // productStoreLinks sempre populado — necessário para verificações de loja (ML, Nuvemshop)
  const productStoreLinksByProductId = mercadoLivreStatusData.productStoreLinks;

  if ((options?.syncLocalizacao || options?.syncDetran || options?.syncMercadoLivreItemId || options?.syncMercadoLivreLink || options?.syncCamposFisicos) && localPecas.length) {
    await syncPecaMetadataFromBling(localPecas, produtosBling, detalhesBlingByProductId, productStoreLinksByProductId, {
      syncLocalizacao: options?.syncLocalizacao,
      syncDetran: options?.syncDetran,
      syncMercadoLivreItemId: options?.syncMercadoLivreItemId,
      syncMercadoLivreLink: options?.syncMercadoLivreLink,
      syncCamposFisicos: options?.syncCamposFisicos,
      statusMercadoLivreByProductId,
    });
    }

    await emitProgress({
      totalProcessados: Math.min(totalParaProcessar, codigosSemProdutoBling + Array.from(processedProductIds).reduce((sum, id) => sum + (productIdToCodeCount.get(id) || 0), 0)),
      fase: 'Consolidando divergencias',
    });

    // Consulta Nuvemshop em lote se ativa (apenas SKUs com produto no Bling)
    let nuvemshopStatusMap: Map<string, NuvemshopAnuncioStatus> = options?.nuvemshopStatusMap || new Map();
    if (options?.nuvemshopAtiva && !options?.nuvemshopStatusMap) {
      try {
        await emitProgress({ totalProcessados: 0, fase: 'Consultando catalogo Nuvemshop' });
        // Busca catálogo completo paginado de uma vez — evita rate limit de 995 chamadas individuais
        nuvemshopStatusMap = await buildNuvemshopCatalogMap();
      } catch (e: any) {
        warnings.add(`Falha ao consultar Nuvemshop: ${e?.message || 'erro desconhecido'}`);
      }
    }

    // Shopee e Magalu: so anuncios ATIVOS, comparando o estoque de la com o nosso (falha aqui vira aviso, nunca derruba a auditoria)
    const marketplacesEstoque: Array<{ id: 'shopee' | 'magalu'; nome: string; mapa: Map<string, AnuncioEstoque> }> = [];
    if (options?.auditarShopee !== false) try {
      await emitProgress({ totalProcessados: 0, fase: 'Consultando anuncios Shopee' });
      const mapaShopee = await buscarEstoqueShopee((fase) => emitProgress({ totalProcessados: 0, fase }));
      if (mapaShopee) marketplacesEstoque.push({ id: 'shopee', nome: 'Shopee', mapa: mapaShopee });
    } catch (e: any) {
      warnings.add(`Falha ao consultar Shopee: ${e?.message || 'erro desconhecido'}`);
    }
    if (options?.auditarMagalu !== false) try {
      const comAnuncioMagalu = await skusComAnuncioMagalu();
      const candidatos = codigos.filter((c) => comAnuncioMagalu.has(c));
      if (candidatos.length) {
        await emitProgress({ totalProcessados: 0, fase: 'Consultando anuncios Magalu' });
        const r = await consultarEstoqueMagalu(candidatos, 350, (feitos, total) => emitProgress({ totalProcessados: 0, fase: `Consultando anuncios Magalu (${feitos} de ${total})` }));
        marketplacesEstoque.push({ id: 'magalu', nome: 'Magalu', mapa: r.mapa });
        if (r.falhas) warnings.add(`Magalu: ${r.falhas} SKU(s) sem leitura de estoque (${r.ultimoErro})`);
      }
    } catch (e: any) {
      warnings.add(`Falha ao consultar Magalu: ${e?.message || 'erro desconhecido'}`);
    }

    const divergencias: any[] = [];
    let processadosNaConsolidacao = 0;
    for (const codigo of codigos) {
      const local = localMap.get(codigo) || createLocalSkuResumo(codigo);
      const produtoBling = produtosBling.get(codigo);
      const qtdBling = produtoBling ? toNumber(produtoBling?.estoque?.saldoVirtualTotal ?? produtoBling?.estoque?.saldo ?? 0) : 0;
    const descricaoBling = produtoBling?.nome || null;
      let statusMercadoLivre = produtoBling?.id
      ? (statusMercadoLivreByProductId.get(Number(produtoBling.id)) || {
        found: false,
        label: null,
        isActive: false,
        code: null,
        anuncioIds: [],
        lojaIds: [],
        initialFound: false,
        retryAttempts: 0,
        resolvedByRetry: false,
        retryHistory: [],
      })
      : {
        found: false,
        label: null,
        isActive: false,
        code: null,
        anuncioIds: [],
        lojaIds: [],
        initialFound: false,
        retryAttempts: 0,
        resolvedByRetry: false,
        retryHistory: [],
      };
    if (!statusMercadoLivre.found && produtoBling?.id) {
      try {
        let lojaRowsFinal = productStoreLinksByProductId.get(Number(produtoBling.id)) || [];

        if (!lojaRowsFinal.length) {
          const productLinksFallback = await findProdutoLojaLinksByProductIds([Number(produtoBling.id)]);
          lojaRowsFinal = productLinksFallback.get(Number(produtoBling.id)) || [];
        }

        if (lojaRowsFinal.length) {
          let collectedFinal: Array<{
            code: number;
            label: string;
            isActive: boolean;
            anuncioId: number | null;
            lojaId: number;
          }> = [];

          const detailFallback = await collectMercadoLivreStatusesFromLojaRows(lojaRowsFinal.filter(isLikelyMercadoLivreLink), false);
          if (detailFallback.collected.length) {
            collectedFinal = detailFallback.collected;
          }

          if (!collectedFinal.length) {
            const lojaIdsFinal = getProdutoLojaIds(lojaRowsFinal);
            const queryFallback = await collectMercadoLivreStatusesForProduct(Number(produtoBling.id), lojaIdsFinal, false);
            if (queryFallback.collected.length) {
              collectedFinal = queryFallback.collected;
            }
          }

          if (collectedFinal.length) {
            const prioritizedFinal = collectedFinal.find((item) => !item.isActive) || collectedFinal.find((item) => item.isActive) || null;
            if (prioritizedFinal) {
              statusMercadoLivre = {
                found: true,
                label: prioritizedFinal.label,
                isActive: prioritizedFinal.isActive,
                code: prioritizedFinal.code,
                anuncioIds: Array.from(new Set(collectedFinal.map((item) => item.anuncioId).filter(Boolean))) as number[],
                lojaIds: Array.from(new Set(collectedFinal.map((item) => item.lojaId))),
                initialFound: statusMercadoLivre.initialFound,
                retryAttempts: Math.max(1, Number(statusMercadoLivre.retryAttempts || 0)),
                resolvedByRetry: true,
                retryHistory: [
                  ...(Array.isArray(statusMercadoLivre.retryHistory) ? statusMercadoLivre.retryHistory : []),
                  {
                    attempt: Math.max(1, Number(statusMercadoLivre.retryAttempts || 0) + 1),
                    source: detailFallback.collected.length ? 'detail_fallback' : 'product_store_query',
                    found: true,
                    code: prioritizedFinal.code,
                    label: prioritizedFinal.label,
                  },
                ],
              };
            }
          }
        }
      } catch (error: any) {
        if (!options?.suppressMarketplaceErrors) throw error;
        warnings.add(`Falha ao complementar status do Mercado Livre para ${codigo}: ${error?.message || 'erro desconhecido'}`);
      }
    }
    const estoqueMaximoBling = produtoBling?.id
      ? getBlingStockMaximum(detalhesBlingByProductId.get(Number(produtoBling.id)) || null)
      : null;
    const temEstoqueEmAlgumSistema = local.qtdDisponivelAnb > 0 || qtdBling > 0;

    // Verificação Nuvemshop: produto com estoque no ANB sem link na Nuvemshop
    const nuvemshopLojaId = Number(options?.nuvemshopLojaId || 205449158);
    const lojaRowsDoProduto = produtoBling?.id ? (productStoreLinksByProductId.get(Number(produtoBling.id)) || []) : [];
    const temLinkNuvemshop = lojaRowsDoProduto.some((row: any) => Number(row?.loja?.id || row?.idLoja) === nuvemshopLojaId);

    const divergenciasSku: any[] = [];
    const traceEntry = traceSkuSet.has(codigo)
      ? {
          sku: codigo,
          local: {
            qtdTotalAnb: local.qtdTotalAnb,
            qtdDisponivelAnb: local.qtdDisponivelAnb,
            qtdVendidasAnb: local.qtdVendidasAnb,
            qtdVendidasAnoCorrente: local.qtdVendidasAnoCorrente,
            qtdPrejuizoAnb: local.qtdPrejuizoAnb,
            idsPecaPrejuizo: Array.from(new Set(local.idsPecaPrejuizo || [])),
            descricaoAnb: local.descricaoAnb || null,
            moto: local.moto || null,
          },
          bling: {
            found: !!produtoBling,
            productId: Number(produtoBling?.id || 0) || null,
            codigo: produtoBling?.codigo || null,
            nome: descricaoBling,
            qtdBling,
            estoqueMaximoBling,
            productStoreLinksCount: produtoBling?.id
              ? (productStoreLinksByProductId.get(Number(produtoBling.id)) || []).length
              : 0,
          },
          mercadoLivre: {
            found: statusMercadoLivre.found,
            label: statusMercadoLivre.label,
            isActive: statusMercadoLivre.isActive,
            code: statusMercadoLivre.code,
            anuncioIds: statusMercadoLivre.anuncioIds || [],
            lojaIds: statusMercadoLivre.lojaIds || [],
            initialFound: !!statusMercadoLivre.initialFound,
            retryAttempts: Number(statusMercadoLivre.retryAttempts || 0),
            resolvedByRetry: !!statusMercadoLivre.resolvedByRetry,
            retryHistory: Array.isArray(statusMercadoLivre.retryHistory) ? statusMercadoLivre.retryHistory : [],
          },
          flags: {
            temEstoqueEmAlgumSistema,
          },
          final: {
            divergenciaTipos: [] as string[],
            divergenciaTitulos: [] as string[],
          },
        }
      : null;
      const finalizeTrace = () => {
        if (traceEntry) {
          traceEntry.final.divergenciaTipos = divergenciasSku.map((item) => item?.tipo || null).filter(Boolean);
          traceEntry.final.divergenciaTitulos = divergenciasSku.map((item) => item?.titulo || null).filter(Boolean);
          traceBySku.set(codigo, traceEntry);
        }
        if (divergenciasSku.length) divergencias.push(...divergenciasSku);
        processadosNaConsolidacao += 1;
        return divergenciasSku;
      };
    const deveAlertarPrejuizo = local.qtdPrejuizoAnb > 0 && (
      qtdBling > 0
      || (statusMercadoLivre.found && statusMercadoLivre.isActive)
    );

    if (deveAlertarPrejuizo) {
      divergenciasSku.push(buildDivergenciaPayload(codigo, local, qtdBling, descricaoBling, statusMercadoLivre, {
        tipo: 'peca_em_prejuizo',
        titulo: 'Peca em prejuizo no ANB',
        detalhe: `Esse SKU possui ${local.qtdPrejuizoAnb} item(ns) registrado(s) em prejuizo e precisa ser revisado na equalizacao.`,
      }));
    }

    // ── Divergências Nuvemshop ──────────────────────────────────────────────────
    if (options?.nuvemshopAtiva) {
      const ns = nuvemshopStatusMap.get(codigo);
      const temEstoque = local.qtdDisponivelAnb > 0 || qtdBling > 0;
      const emPrejuizo = local.qtdPrejuizoAnb > 0;

      if (produtoBling) {
        if (!temLinkNuvemshop && !ns?.encontrado) {
          // Caso 1: tem estoque mas não existe na Nuvemshop
          // Guarda dupla: só alerta se o Bling não tem link E consulta direta à Nuvemshop também não encontrou.
          // Evita falso positivo quando Bling falha silenciosamente no /produtos/lojas sob rate limit em massa.
          if (temEstoque) {
            divergenciasSku.push(buildDivergenciaPayload(codigo, local, qtdBling, descricaoBling, statusMercadoLivre, {
              tipo: 'sem_anuncio_nuvemshop',
              titulo: 'Sem anuncio na Nuvemshop',
              detalhe: 'Esse SKU tem estoque disponivel mas nao possui anuncio vinculado na Nuvemshop.',
            }));
          }
        } else if (ns && !ns.erro) {
          const temEstoqueNuvemshop = (ns.estoqueNuvemshop || 0) > 0;
          // Caso 2: tem estoque mas anuncio está pausado/inativo
          if (temEstoque && !ns.publicado) {
            divergenciasSku.push(buildDivergenciaPayload(codigo, local, qtdBling, descricaoBling, statusMercadoLivre, {
              tipo: 'nuvemshop_anuncio_inativo',
              titulo: 'Anuncio Nuvemshop inativo com estoque',
              detalhe: 'Esse SKU tem estoque disponivel mas o anuncio na Nuvemshop esta pausado ou inativo.',
            }));
          }
          // Caso 3: sem estoque mas anuncio está ativo COM estoque na Nuvemshop
          // (se Nuvemshop também está zerado, o produto aparece como "Esgotado" — sem divergência)
          if (!temEstoque && !emPrejuizo && ns.publicado && temEstoqueNuvemshop) {
            divergenciasSku.push(buildDivergenciaPayload(codigo, local, qtdBling, descricaoBling, statusMercadoLivre, {
              tipo: 'nuvemshop_anuncio_ativo_sem_estoque',
              titulo: 'Anuncio Nuvemshop ativo sem estoque',
              detalhe: 'Nao ha estoque disponivel no ANB nem no Bling, mas o anuncio na Nuvemshop segue ativo com estoque.',
            }));
          }
          // Caso 4: em prejuízo e anuncio ainda ativo
          if (emPrejuizo && ns.publicado && temEstoqueNuvemshop) {
            divergenciasSku.push(buildDivergenciaPayload(codigo, local, qtdBling, descricaoBling, statusMercadoLivre, {
              tipo: 'nuvemshop_anuncio_ativo_prejuizo',
              titulo: 'Anuncio Nuvemshop ativo com peca em prejuizo',
              detalhe: 'Esse SKU possui pecas em prejuizo e a Nuvemshop ainda mostra estoque disponivel no anuncio.',
            }));
          }
        }
      }
    }
    // ── Divergências Shopee / Magalu (somente anuncios ativos) ──────────────────────
    for (const mk of marketplacesEstoque) {
      const anuncio = mk.mapa.get(codigo);
      if (!anuncio?.ativo) continue;
      const temEstoqueAqui = local.qtdDisponivelAnb > 0 || qtdBling > 0;
      const extra = { marketplaceNome: mk.nome, estoqueMarketplace: anuncio.estoque, statusMarketplace: 'Ativo' };
      if (!temEstoqueAqui && anuncio.estoque > 0) {
        divergenciasSku.push(buildDivergenciaPayload(codigo, local, qtdBling, descricaoBling, statusMercadoLivre, {
          tipo: `${mk.id}_anuncio_ativo_sem_estoque`,
          titulo: `Anuncio ${mk.nome} ativo sem estoque`,
          detalhe: `Nao ha estoque disponivel no ANB nem no Bling, mas o anuncio na ${mk.nome} segue ativo com ${anuncio.estoque} unidade(s).`,
          ...extra,
        }));
      } else if (temEstoqueAqui && anuncio.estoque <= 0) {
        divergenciasSku.push(buildDivergenciaPayload(codigo, local, qtdBling, descricaoBling, statusMercadoLivre, {
          tipo: `${mk.id}_anuncio_ativo_zerado`,
          titulo: `Anuncio ${mk.nome} ativo zerado com estoque`,
          detalhe: `Ha estoque disponivel no sistema, mas o anuncio ativo na ${mk.nome} esta com estoque zerado (nao vende).`,
          ...extra,
        }));
      }
    }
    // ── Fim Divergências Shopee / Magalu ───────────────────────────────────────────────────────────────────────────────────────

    if (!produtoBling) {
      divergenciasSku.push(buildDivergenciaPayload(codigo, local, 0, descricaoBling, statusMercadoLivre, {
        tipo: 'nao_encontrado_bling',
        titulo: 'Nao encontrado no Bling',
        detalhe: 'Esse SKU existe no ANB, mas nao foi encontrado na busca do catalogo do Bling.',
        statusMercadoLivre: null,
        statusMercadoLivreAtivo: null,
      }));
        finalizeTrace();
        if (processadosNaConsolidacao % 25 === 0 || processadosNaConsolidacao === codigos.length) {
          await emitProgress({ totalProcessados: Math.max(progressState.totalProcessados, processadosNaConsolidacao), fase: 'Consolidando divergencias' });
        }
        continue;
      }

    if (temEstoqueEmAlgumSistema && statusMercadoLivre.found && !statusMercadoLivre.isActive) {
      divergenciasSku.push(buildDivergenciaPayload(codigo, local, qtdBling, descricaoBling, statusMercadoLivre, {
        tipo: 'status_ml_nao_ativo',
        titulo: 'Anuncio ML nao ativo',
        detalhe: 'Existe estoque no ANB ou no Bling, mas o status do Mercado Livre esta diferente de ativo.',
        statusMercadoLivreAtivo: false,
      }));
        finalizeTrace();
        if (processadosNaConsolidacao % 25 === 0 || processadosNaConsolidacao === codigos.length) {
          await emitProgress({ totalProcessados: Math.max(progressState.totalProcessados, processadosNaConsolidacao), fase: 'Consolidando divergencias' });
        }
        continue;
      }

    if (!temEstoqueEmAlgumSistema && statusMercadoLivre.found && statusMercadoLivre.isActive) {
      divergenciasSku.push(buildDivergenciaPayload(codigo, local, qtdBling, descricaoBling, statusMercadoLivre, {
        tipo: 'status_ml_publicado_sem_estoque',
        titulo: 'Anuncio ML publicado sem estoque',
        detalhe: 'Nao ha estoque disponivel no ANB nem no Bling, mas o anuncio do Mercado Livre segue publicado.',
        statusMercadoLivreAtivo: true,
      }));
        finalizeTrace();
        if (processadosNaConsolidacao % 25 === 0 || processadosNaConsolidacao === codigos.length) {
          await emitProgress({ totalProcessados: Math.max(progressState.totalProcessados, processadosNaConsolidacao), fase: 'Consolidando divergencias' });
        }
        continue;
      }

    if (!local.qtdTotalAnb) {
      divergenciasSku.push(buildDivergenciaPayload(codigo, local, qtdBling, descricaoBling, statusMercadoLivre, {
        tipo: 'nao_encontrado_anb',
        titulo: 'Nao encontrado no ANB',
        detalhe: 'Esse SKU foi encontrado no Bling, mas nao existe na sua base de pecas do ANB.',
        estoqueAnb: 0,
        qtdTotalAnb: 0,
        qtdVendidasAnb: 0,
        qtdPrejuizoAnb: 0,
        idsPecaPrejuizo: [],
        motivosPrejuizo: [],
        descricaoAnb: null,
        moto: null,
      }));
        finalizeTrace();
        if (processadosNaConsolidacao % 25 === 0 || processadosNaConsolidacao === codigos.length) {
          await emitProgress({ totalProcessados: Math.max(progressState.totalProcessados, processadosNaConsolidacao), fase: 'Consolidando divergencias' });
        }
        continue;
      }

    if (local.qtdDisponivelAnb > qtdBling) {
      divergenciasSku.push(buildDivergenciaPayload(codigo, local, qtdBling, descricaoBling, statusMercadoLivre, {
        tipo: 'estoque_anb_maior',
        titulo: 'Estoque ANB maior que Bling',
        detalhe: 'O ANB mostra mais pecas disponiveis que o saldo atual do Bling.',
      }));
        finalizeTrace();
        if (processadosNaConsolidacao % 25 === 0 || processadosNaConsolidacao === codigos.length) {
          await emitProgress({ totalProcessados: Math.max(progressState.totalProcessados, processadosNaConsolidacao), fase: 'Consolidando divergencias' });
        }
        continue;
      }

    if (estoqueMaximoBling !== null && qtdBling > estoqueMaximoBling) {
      divergenciasSku.push(buildDivergenciaPayload(codigo, local, qtdBling, descricaoBling, statusMercadoLivre, {
        tipo: 'estoque_bling_acima_maximo',
        titulo: 'Estoque Bling acima do maximo',
        detalhe: `O Bling esta com saldo ${qtdBling}, mas o estoque maximo configurado para esse produto e ${estoqueMaximoBling}.`,
      }));
        finalizeTrace();
        if (processadosNaConsolidacao % 25 === 0 || processadosNaConsolidacao === codigos.length) {
          await emitProgress({ totalProcessados: Math.max(progressState.totalProcessados, processadosNaConsolidacao), fase: 'Consolidando divergencias' });
        }
        continue;
      }

    if (local.qtdDisponivelAnb < qtdBling) {
      divergenciasSku.push(buildDivergenciaPayload(codigo, local, qtdBling, descricaoBling, statusMercadoLivre, {
        tipo: 'estoque_bling_maior',
        titulo: 'Estoque Bling maior que o permitido',
        detalhe: 'O Bling mostra mais saldo disponivel que a quantidade permitida pelo estoque atual do ANB.',
      }));
        finalizeTrace();
        if (processadosNaConsolidacao % 25 === 0 || processadosNaConsolidacao === codigos.length) {
          await emitProgress({ totalProcessados: Math.max(progressState.totalProcessados, processadosNaConsolidacao), fase: 'Consolidando divergencias' });
        }
        continue;
      }

      finalizeTrace();
      if (processadosNaConsolidacao % 25 === 0 || processadosNaConsolidacao === codigos.length) {
        await emitProgress({ totalProcessados: Math.max(progressState.totalProcessados, processadosNaConsolidacao), fase: 'Consolidando divergencias' });
      }
    }

    await emitProgress({ totalProcessados: totalParaProcessar, fase: 'Concluido' });

    // Correcao automatica (so auditorias automaticas): SKU cuja UNICA divergencia e "anuncio Magalu ativo sem estoque" (ANB e Bling zerados,
    // o Bling nao baixou o Magalu) tem o estoque do anuncio zerado direto na API do Magalu. So zera, nunca aumenta. A divergencia continua
    // na lista, marcada como corrigida, pra aparecer no e-mail/tela. Qualquer outra divergencia no SKU = nao mexe.
    if (options?.corrigirMagalu) {
      const porSku = new Map<string, any[]>();
      for (const d of divergencias) { const k = String(d.sku || ''); if (!porSku.has(k)) porSku.set(k, []); porSku.get(k)!.push(d); }
      let tentativas = 0;
      for (const [sku, lista] of Array.from(porSku.entries())) {
        if (lista.length !== 1 || lista[0].tipo !== 'magalu_anuncio_ativo_sem_estoque' || tentativas >= 50) continue;
        tentativas += 1;
        const d = lista[0];
        const antes = Number(d.estoqueMarketplace || 0);
        try {
          await magaluSetStock(sku, 0);
          d.corrigidoAutomaticamente = true;
          d.titulo = `${d.titulo} — corrigido automaticamente`;
          d.detalhe = `${d.detalhe} O estoque do anúncio no Magalu foi zerado automaticamente (tinha ${antes}).`;
          console.log(`[auditoria] Magalu ${sku}: estoque ${antes} -> 0 (corrigido automaticamente)`);
        } catch (e: any) {
          d.detalhe = `${d.detalhe} Tentativa de zerar automaticamente no Magalu falhou: ${String(e?.message || e).slice(0, 160)}`;
          console.error(`[auditoria] falha ao zerar estoque Magalu ${sku}:`, e?.message || e);
        }
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    // Injeta dados Nuvemshop em todas as divergências para exibição no email/tela
    if (options?.nuvemshopAtiva) {
      for (const div of divergencias) {
        const ns = nuvemshopStatusMap.get(div.sku);
        div.estoqueNuvemshop = ns?.estoqueNuvemshop ?? null;
        div.statusNuvemshop = ns ? (ns.publicado ? 'Ativo' : 'Pausado') : 'Nao encontrado';
      }
    }

    return {
      ok: true,
      totalConsultados: codigos.length,
      totalDivergencias: divergencias.length,
      totalSemDivergencia: codigos.length - divergencias.length,
      divergencias,
      traceSkus: Object.fromEntries(traceBySku.entries()),
      warnings: Array.from(warnings),
    };
}

function buildAuditoriaTraceResumo(
  local: { codigos: string[]; todosCodigos?: string[]; localMap: Map<string, any> },
  resultado: any,
  traceSkuSet: Set<string>,
) {
  const divergenciasPorSku = new Map<string, any[]>();
  for (const divergencia of Array.isArray(resultado?.divergencias) ? resultado.divergencias : []) {
    const sku = getBaseSku(divergencia?.sku);
    if (!sku) continue;
    const current = divergenciasPorSku.get(sku) || [];
    current.push(divergencia);
    divergenciasPorSku.set(sku, current);
  }

  const traceResultado = resultado?.traceSkus && typeof resultado.traceSkus === 'object'
    ? resultado.traceSkus
    : {};

  return Object.fromEntries(
    Array.from(traceSkuSet).map((sku) => {
      const localSku = local.localMap.get(sku) || createLocalSkuResumo(sku);
      const divergenciasSku = divergenciasPorSku.get(sku) || [];
      const compareTrace = traceResultado[sku] || null;

      return [
        sku,
        {
          sku,
          presenteEmTodosCodigos: Array.isArray(local.todosCodigos) ? local.todosCodigos.includes(sku) : local.codigos.includes(sku),
          presenteNoEscopoExecutado: local.codigos.includes(sku),
          local: {
            qtdTotalAnb: localSku.qtdTotalAnb,
            qtdDisponivelAnb: localSku.qtdDisponivelAnb,
            qtdVendidasAnb: localSku.qtdVendidasAnb,
            qtdVendidasAnoCorrente: localSku.qtdVendidasAnoCorrente,
            qtdPrejuizoAnb: localSku.qtdPrejuizoAnb,
            idsPecaPrejuizo: Array.from(new Set(localSku.idsPecaPrejuizo || [])),
            descricaoAnb: localSku.descricaoAnb || null,
            moto: localSku.moto || null,
          },
          compareTrace,
          divergenciaNaExecucao: divergenciasSku.map((item) => ({
            tipo: item?.tipo || null,
            titulo: item?.titulo || null,
            detalhe: item?.detalhe || null,
            statusMercadoLivre: item?.statusMercadoLivre || null,
            statusMercadoLivreAtivo: item?.statusMercadoLivreAtivo ?? null,
          })),
        },
      ];
    }),
  );
}

async function runTraceSkuComparison(rawSkus: any, rawMotoId: any, onProgress?: (payload: { totalParaProcessar: number; totalProcessados: number; fase: string }) => Promise<void> | void, canais?: { nuvemshop?: boolean; shopee?: boolean; magalu?: boolean; corrigirMagalu?: boolean }) {
  const cfg = await getConfig();
  const traceSkuSet = buildAuditoriaTraceSkuSet(rawSkus);
  const motoId = Number(rawMotoId) || 0;

  if (motoId) {
    const pecasDaMoto = await prisma.peca.findMany({
      where: { motoId },
      select: { idPeca: true },
      orderBy: { idPeca: 'asc' },
    });

    for (const peca of pecasDaMoto) {
      const codigo = getBaseSku(peca.idPeca);
      if (codigo) traceSkuSet.add(codigo);
    }
  }

  const requestedSkuSet = new Set(traceSkuSet);
  const traceCodigos = Array.from(traceSkuSet);
  if (!traceCodigos.length) {
    return {
      cfg,
      traceSkuSet,
      traceCodigos,
      localEscopo: null,
      resultado: null,
    };
  }

  const localEscopo = await loadAllLocalSkuResumo(cfg.auditoriaEscopo);
  const localCodesInScope = localEscopo.codigos.filter((codigo) => requestedSkuSet.has(codigo));
  const externalRequestedCodes = Array.from(requestedSkuSet).filter((codigo) => !localEscopo.localMap.has(codigo));
  // Inclui todos os SKUs solicitados — ignora filtro de escopo na consulta manual
  const codigosParaComparar = Array.from(new Set([...localCodesInScope, ...externalRequestedCodes, ...Array.from(requestedSkuSet)]));

  // Busca TODAS as pecas dos SKUs solicitados diretamente (sem filtro de escopo)
  // para garantir que campos físicos sejam atualizados mesmo em pecas vendidas
  const whereOr = Array.from(requestedSkuSet).flatMap((sku) => [
    { idPeca: sku },
    { idPeca: { startsWith: `${sku}-` } },
  ]);
  const localPecasTrace = whereOr.length > 0
    ? await prisma.peca.findMany({
        where: { OR: whereOr },
        select: {
          id: true, idPeca: true, descricao: true, localizacao: true,
          detranEtiqueta: true, mercadoLivreItemId: true, mercadoLivreLink: true,
          disponivel: true, emPrejuizo: true, dataVenda: true,
          pesoLiquido: true, pesoBruto: true, largura: true, altura: true,
          profundidade: true, numeroPeca: true,
        },
      })
    : localEscopo.pecas.filter((peca: any) => requestedSkuSet.has(getBaseSku(peca.idPeca)));

  if (!codigosParaComparar.length) {
    return {
      cfg,
      traceSkuSet,
      traceCodigos: codigosParaComparar,
      localEscopo,
      resultado: null,
    };
  }

  const resultadoAgregado = await compareProdutosBlingCodes(codigosParaComparar, {
    localMap: localEscopo.localMap,
    localPecas: localPecasTrace,
    syncLocalizacao: true,
    syncDetran: true,
    syncMercadoLivreItemId: true,
    syncMercadoLivreLink: false,
    syncCamposFisicos: true,
    nuvemshopAtiva: canais?.nuvemshop ?? cfg.nuvemshopAtiva,
    nuvemshopLojaId: cfg.nuvemshopLojaId,
    auditarShopee: canais?.shopee,
    auditarMagalu: canais?.magalu,
    corrigirMagalu: canais?.corrigirMagalu,
    suppressMarketplaceErrors: true,
    batchSize: Math.max(10, Math.min(cfg.consultaManualTamanhoLote, codigosParaComparar.length || 1)),
    pauseMs: cfg.consultaManualPausaMs,
    traceSkus: traceSkuSet,
    onProgress,
  });

  return {
    cfg,
    traceSkuSet,
    traceCodigos: codigosParaComparar,
    localEscopo,
    resultado: resultadoAgregado,
  };
}

function buildManualComparisonResponse(resultado: any) {
  const safeResultado = resultado || {
    totalConsultados: 0,
    totalDivergencias: 0,
    totalSemDivergencia: 0,
    divergencias: [],
    warnings: [],
  };

  return {
    ok: true,
    ...safeResultado,
    comparacao: safeResultado,
    warnings: Array.isArray(safeResultado?.warnings) ? safeResultado.warnings : [],
  };
}

function buildManualComparisonError(route: string, error: any) {
  return {
    ok: false,
    route,
    error: `[${route}] ${error?.message || 'Erro ao comparar produtos manualmente no Bling'}`,
    totalConsultados: 0,
    totalDivergencias: 0,
    totalSemDivergencia: 0,
    divergencias: [],
    comparacao: null,
    warnings: [],
  };
}

function collectMercadoLivreTexts(value: any, acc: string[] = [], inMlContext = false) {
  if (value === null || value === undefined) return acc;
  if (Array.isArray(value)) {
    value.forEach((item) => collectMercadoLivreTexts(item, acc, inMlContext));
    return acc;
  }
  if (typeof value !== 'object') return acc;

  const entriesText = extractSearchableText(value);
  const currentMlContext = inMlContext || hasMercadoLivreMarker(entriesText);

  if (currentMlContext) {
    const candidates = [
      extractSituationText((value as any).situacao),
      extractSituationText((value as any).status),
      extractSituationText((value as any).descricaoSituacao),
      extractSituationText((value as any).situacaoMarketplace),
      extractSituationText((value as any).statusMarketplace),
      extractSituationText((value as any).statusIntegracao),
      extractSituationText((value as any).situacaoAnuncio),
      extractSituationText((value as any).statusAnuncio),
      extractSituationText((value as any).anuncio),
      extractSituationText((value as any).anuncios),
      extractSituationText((value as any).vinculo),
      extractSituationText((value as any).vinculos),
      extractSituationText((value as any).marketplace),
      extractSituationText((value as any).canalVenda),
      extractSituationText((value as any).loja),
      extractSituationText((value as any).lojaVirtual),
      extractSituationText((value as any).codigoIntegracao),
      extractSituationText((value as any).idIntegracao),
      extractSituationText(value),
      extractSearchableText(value),
    ]
      .map((item) => String(item || '').trim())
      .filter(Boolean);

    acc.push(...candidates);
  }

  Object.values(value).forEach((nested) => collectMercadoLivreTexts(nested, acc, currentMlContext));
  return acc;
}

function collectMercadoLivreDebugSections(value: any, path = 'root', acc: Array<{ path: string; text: string }> = []) {
  if (value === null || value === undefined) return acc;
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectMercadoLivreDebugSections(item, `${path}[${index}]`, acc));
    return acc;
  }
  if (typeof value !== 'object') return acc;

  const entriesText = extractSearchableText(value).trim();
  if (entriesText && hasMercadoLivreMarker(entriesText)) {
    acc.push({
      path,
      text: entriesText.slice(0, 1200),
    });
  }

  for (const [key, nested] of Object.entries(value)) {
    collectMercadoLivreDebugSections(nested, `${path}.${key}`, acc);
  }

  return acc;
}

function resolveMercadoLivreStatus(produtoDetalhe: any) {
  const candidates = Array.from(new Set(
    collectMercadoLivreTexts(produtoDetalhe)
      .map((text) => String(text || '').trim())
      .filter(Boolean),
  ));

  let fallbackActiveCandidate: { label: string; normalized: string; isActive: boolean; found: boolean } | null = null;

  for (const candidate of candidates) {
    const classified = classifyMarketplaceStatusText(candidate);
    if (classified.kind === 'inactive') {
      return {
        label: classified.label,
        normalized: classified.normalized,
        isActive: false,
        found: true,
      };
    }

    if (classified.kind === 'active' && !fallbackActiveCandidate) {
      fallbackActiveCandidate = {
        label: classified.label,
        normalized: classified.normalized,
        isActive: true,
        found: true,
      };
    }
  }

  if (fallbackActiveCandidate) {
    return fallbackActiveCandidate;
  }

  const flattenedText = extractSearchableText(produtoDetalhe);
  const inferredFromFlat = inferMarketplaceStatusFromText(flattenedText);
  if (inferredFromFlat.found) {
    return inferredFromFlat;
  }

  if (candidates.length) {
    return {
      label: candidates[0],
      normalized: normalizeText(candidates[0]),
      isActive: false,
      found: true,
    };
  }

  return {
    label: null,
    normalized: '',
    isActive: false,
    found: false,
  };
}

function escapeHtml(value: any) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDateTimePtBr(value: Date | string | null | undefined) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';

  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: AUDITORIA_TIMEZONE,
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(date);
}

function getTimezoneDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: AUDITORIA_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const dateKey = `${map.year}-${map.month}-${map.day}`;
  const timeKey = `${map.hour}:${map.minute}`;
  return {
    dateKey,
    timeKey,
    runKey: `${dateKey}|${timeKey}`,
  };
}

function formatDateKey(date: Date) {
  return date.toISOString().split('T')[0];
}

function getAuditoriaPedidosAbertosDateRange() {
  const endKey = getTimezoneDateParts(new Date()).dateKey;
  const end = new Date(`${endKey}T00:00:00Z`);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 7);

  return {
    dataInicio: formatDateKey(start),
    dataFim: formatDateKey(end),
  };
}

function dateKeyToDayNumber(dateKey: string | null | undefined) {
  if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;
  const value = Date.parse(`${dateKey}T00:00:00Z`);
  return Number.isFinite(value) ? Math.floor(value / (24 * 60 * 60 * 1000)) : null;
}

function hasReachedAuditoriaLinkMlInterval(lastExecutionAt: Date | string | null | undefined, nowDateKey: string, intervalDays: number) {
  if (!lastExecutionAt) return true;
  const lastDateKey = getTimezoneDateParts(new Date(lastExecutionAt)).dateKey;
  const currentDay = dateKeyToDayNumber(nowDateKey);
  const lastDay = dateKeyToDayNumber(lastDateKey);
  if (currentDay === null || lastDay === null) return true;
  return currentDay - lastDay >= Math.max(1, intervalDays);
}

async function executeAuditoriaLinkMl(origem: 'manual' | 'auto' = 'manual') {
  const mercadoLivreConfig = await prisma.mercadoLivreConfig.findFirst({
    select: { accessToken: true },
  });
  if (!mercadoLivreConfig?.accessToken) {
    throw new Error('Mercado Livre nao conectado para atualizar links');
  }

  const pecas = await prisma.peca.findMany({
    where: {
      disponivel: true,
      mercadoLivreItemId: { not: null },
    },
    select: {
      id: true,
      mercadoLivreItemId: true,
      mercadoLivreLink: true,
    },
    orderBy: { id: 'asc' },
  });

  const rowsByItemId = new Map<string, Array<{ id: number; mercadoLivreLink: string | null }>>();
  for (const peca of pecas) {
    const itemId = normalizeMercadoLivreItemCode(peca.mercadoLivreItemId);
    if (!itemId) continue;
    const current = rowsByItemId.get(itemId) || [];
    current.push({
      id: Number(peca.id),
      mercadoLivreLink: String(peca.mercadoLivreLink || '').trim() || null,
    });
    rowsByItemId.set(itemId, current);
  }

  const itemIds = Array.from(rowsByItemId.keys());
  let totalAtualizadas = 0;
  let totalResolvidas = 0;
  let totalSemPermalink = 0;

  await processInBatches(
    itemIds,
    20,
    250,
    async (batch) => {
      await mapWithConcurrency(batch, 4, async (itemId) => {
        const permalink = await getMercadoLivreItemPermalink(itemId);
        if (!permalink) {
          totalSemPermalink += 1;
          return null;
        }

        totalResolvidas += 1;
        const targetRows = rowsByItemId.get(itemId) || [];
        const idsToUpdate = targetRows
          .filter((row) => (String(row.mercadoLivreLink || '').trim() || null) !== permalink)
          .map((row) => row.id);

        if (idsToUpdate.length) {
          await prisma.peca.updateMany({
            where: { id: { in: idsToUpdate } },
            data: { mercadoLivreLink: permalink },
          });
          totalAtualizadas += idsToUpdate.length;
        }

        return null;
      });
    },
  );

  const executedAt = new Date();
  await saveConfig({
    auditoriaLinkMlUltimaExecucaoEm: executedAt,
  });

  return {
    ok: true,
    origem,
    totalPecasDisponiveis: pecas.length,
    totalItensMl: itemIds.length,
    totalLinksResolvidos: totalResolvidas,
    totalSemPermalink,
    totalAtualizadas,
    executedAt,
  };
}

async function tickAuditoriaLinkMl() {
  if (auditoriaLinkMlSchedulerState.running) return;

  const cfg = await getConfig();
  if (!cfg.auditoriaLinkMlAtiva) return;

  const now = getTimezoneDateParts(new Date());
  if (now.timeKey !== cfg.auditoriaLinkMlHorario) return;
  if (cfg.auditoriaLinkMlUltimaExecucaoChave === now.runKey) return;
  if (!hasReachedAuditoriaLinkMlInterval(cfg.auditoriaLinkMlUltimaExecucaoEm, now.dateKey, cfg.auditoriaLinkMlIntervaloDias)) return;

  auditoriaLinkMlSchedulerState.running = true;
  try {
    await saveConfig({
      auditoriaLinkMlUltimaExecucaoChave: now.runKey,
      auditoriaLinkMlUltimaExecucaoEm: new Date(),
    });
    await executeAuditoriaLinkMl('auto');
  } finally {
    auditoriaLinkMlSchedulerState.running = false;
  }
}

function buildAuditoriaResumo(resultado: any) {
  const porTipo = (resultado?.divergencias || []).reduce((acc: Record<string, number>, item: any) => {
    const key = String(item?.tipo || 'outros');
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});

  const porMoto = (resultado?.divergencias || []).reduce((acc: Record<string, number>, item: any) => {
    const key = String(item?.moto || 'Sem moto');
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});

  return {
    totalConsultados: Number(resultado?.totalConsultados || 0),
    totalDivergencias: Number(resultado?.totalDivergencias || 0),
    totalSemDivergencia: Number(resultado?.totalSemDivergencia || 0),
    porTipo,
    porMoto,
  };
}

async function collectSkusPedidosAbertosParaAuditoria() {
  const { dataInicio, dataFim } = getAuditoriaPedidosAbertosDateRange();
  const pedidosMeta = await listPedidos(dataInicio, dataFim);
  const skus = new Set<string>();
  const pedidosAbertos: Array<{ pedidoId: number; pedidoNum: string; dataVenda: string; skus: string[] }> = [];

  for (const pedidoMeta of pedidosMeta) {
    const pedidoId = Number(pedidoMeta?.id || 0);
    if (!pedidoId) continue;

    await sleep(120);
    const detalhe = await blingReq(`/pedidos/vendas/${pedidoId}`) as any;
    const pedido = detalhe?.data || {};
    const situacaoDetalhe = classifyOrderSituation(pedido);
    const situacao = resolveSituacaoPedidoAberto(pedidoMeta?.situacao, situacaoDetalhe);
    if (!isSituacaoEmAberto(situacao)) continue;

    const skusPedido: string[] = Array.from(new Set<string>((Array.isArray(pedido?.itens) ? pedido.itens : [])
      .map((item: any) => getBaseSku(String(item?.produto?.codigo || item?.codigo || item?.sku || '').trim()))
      .filter((sku: any): sku is string => typeof sku === 'string' && Boolean(sku))));

    skusPedido.forEach((sku) => skus.add(sku));
    pedidosAbertos.push({
      pedidoId,
      pedidoNum: String(pedido?.numero || pedidoId || '').trim(),
      dataVenda: String(pedido?.data || '').split('T')[0] || '',
      skus: skusPedido,
    });
  }

  return {
    dataInicio,
    dataFim,
    pedidosAbertos,
    skus,
  };
}

async function aplicarFiltroPedidosAbertosAuditoria(resultado: any) {
  const divergenciasOriginais = Array.isArray(resultado?.divergencias) ? resultado.divergencias : [];
  if (!divergenciasOriginais.length) {
    return {
      resultado,
      resumoPedidosAbertos: {
        aplicado: false,
        motivo: 'Sem divergencias para revisar',
        totalDivergenciasIgnoradas: 0,
        skusIgnorados: [],
      },
    };
  }

  try {
    const consulta = await collectSkusPedidosAbertosParaAuditoria();
    const tiposIgnoraveis = new Set(['estoque_anb_maior']);
    const divergenciasIgnoradas: any[] = [];
    const divergenciasMantidas = divergenciasOriginais.filter((divergencia: any) => {
      const sku = getBaseSku(divergencia?.sku);
      const deveIgnorar = !!sku && consulta.skus.has(sku) && tiposIgnoraveis.has(String(divergencia?.tipo || ''));
      if (deveIgnorar) divergenciasIgnoradas.push(divergencia);
      return !deveIgnorar;
    });

    const skusIgnorados: string[] = Array.from(new Set<string>(divergenciasIgnoradas
      .map((item) => getBaseSku(item?.sku))
      .filter((sku: any): sku is string => typeof sku === 'string' && Boolean(sku)))).sort();
    const resultadoFiltrado = {
      ...resultado,
      totalDivergencias: divergenciasMantidas.length,
      totalSemDivergencia: Number(resultado?.totalConsultados || 0) - divergenciasMantidas.length,
      divergencias: divergenciasMantidas,
      warnings: Array.isArray(resultado?.warnings) ? resultado.warnings : [],
    };

    return {
      resultado: resultadoFiltrado,
      resumoPedidosAbertos: {
        aplicado: true,
        dataInicio: consulta.dataInicio,
        dataFim: consulta.dataFim,
        totalPedidosAbertos: consulta.pedidosAbertos.length,
        totalSkusPedidosAbertos: consulta.skus.size,
        totalDivergenciasIgnoradas: divergenciasIgnoradas.length,
        skusIgnorados,
        pedidosAbertos: consulta.pedidosAbertos
          .filter((pedido) => pedido.skus.some((sku) => skusIgnorados.includes(sku)))
          .map((pedido) => ({
            pedidoId: pedido.pedidoId,
            pedidoNum: pedido.pedidoNum,
            dataVenda: pedido.dataVenda,
            skus: pedido.skus.filter((sku) => skusIgnorados.includes(sku)),
          })),
      },
    };
  } catch (error: any) {
    return {
      resultado: {
        ...resultado,
        warnings: [
          ...(Array.isArray(resultado?.warnings) ? resultado.warnings : []),
          `Filtro de pedidos abertos nao aplicado: ${error?.message || 'erro desconhecido'}`,
        ],
      },
      resumoPedidosAbertos: {
        aplicado: false,
        erro: error?.message || String(error),
        totalDivergenciasIgnoradas: 0,
        skusIgnorados: [],
      },
    };
  }
}

function applyLiveAuditoriaProgress<T extends { id?: number; status?: string; resumo?: any }>(execucao: T | null | undefined): T | null | undefined {
  if (!execucao) return execucao;
  if (execucao.status !== 'executando') return execucao;
  if (!auditoriaSchedulerState.currentExecutionId || auditoriaSchedulerState.currentExecutionId !== Number(execucao.id || 0)) {
    return execucao;
  }

  return {
    ...execucao,
    resumo: {
      ...(execucao.resumo && typeof execucao.resumo === 'object' ? execucao.resumo : {}),
      progresso: auditoriaSchedulerState.currentProgress,
    },
  };
}

function resolveAuditoriaTone(color: string) {
  switch (String(color || '').toLowerCase()) {
    case '#b91c1c':
    case '#dc2626':
      return 'danger' as const;
    case '#16a34a':
      return 'success' as const;
    case '#d97706':
      return 'warning' as const;
    case '#2563eb':
      return 'info' as const;
    default:
      return 'neutral' as const;
  }
}

function getAuditoriaCardAccent(item: any) {
  if (item?.tipo === 'peca_em_prejuizo') return '#b91c1c';
  if (item?.tipo === 'nao_encontrado_anb') return '#2563eb';
  if (item?.tipo === 'nao_encontrado_bling') return '#d97706';
  return '#dc2626';
}

function getAuditoriaHtmlTitle(titulo: string) {
  const normalized = String(titulo || '').trim();
  return normalized.replace(/^ALERTA\s+ANB\s+Parts\s*-\s*/i, '').trim() || normalized;
}

function renderAuditoriaMetricCard(label: string, value: any, color = '#1f2937') {
  return renderEmailMetricCard(escapeHtml(label), escapeHtml(value), { tone: resolveAuditoriaTone(color) });
}

function renderAuditoriaEmailHtml(resultado: any, executedAt: Date | string, titulo: string) {
  const divergencias = Array.isArray(resultado?.divergencias) ? resultado.divergencias : [];
  const cards = divergencias.map((item: any) => {
    const statusColor = item?.statusMercadoLivreAtivo === false ? '#dc2626' : '#16a34a';
    const borderColor = item?.tipo === 'peca_em_prejuizo'
      ? '#b91c1c'
      : item?.tipo === 'nao_encontrado_anb'
        ? '#2563eb'
        : item?.tipo === 'nao_encontrado_bling'
          ? '#d97706'
          : '#dc2626';

    return `
      <div style="background:#ffffff;border:1px solid #dbe3ef;border-left:4px solid ${borderColor};border-radius:14px;padding:20px 20px 18px;margin-bottom:18px;">
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px;">
          <span style="font-family:monospace;font-size:12px;background:#f1f5f9;color:#64748b;padding:4px 8px;border-radius:6px;">${escapeHtml(item?.sku)}</span>
          <span style="font-size:12px;background:#fef2f2;color:${borderColor};padding:4px 8px;border-radius:6px;">${escapeHtml(item?.titulo)}</span>
          ${item?.statusMercadoLivre ? `<span style="font-size:12px;background:${item?.statusMercadoLivreAtivo === false ? '#fef2f2' : '#ecfdf3'};color:${statusColor};padding:4px 8px;border-radius:6px;">ML: ${escapeHtml(item.statusMercadoLivre)}</span>` : ''}
          ${item?.moto ? `<span style="font-size:12px;color:#94a3b8;">${escapeHtml(item.moto)}</span>` : ''}
        </div>
        <div style="font-size:18px;font-weight:700;color:#0f172a;margin-bottom:6px;">${escapeHtml(item?.descricaoAnb || item?.descricaoBling || 'Sem descricao')}</div>
        <div style="font-size:13px;color:#64748b;line-height:1.6;margin-bottom:14px;">${escapeHtml(item?.detalhe || '')}</div>
        <div style="display:grid;grid-template-columns:repeat(3,minmax(120px,1fr));gap:10px;">
          ${renderAuditoriaMetricCard('Estoque ANB', item?.estoqueAnb ?? 0)}
          ${renderAuditoriaMetricCard('Estoque Bling', item?.estoqueBling ?? 0)}
          ${renderAuditoriaMetricCard('Total no ANB', item?.qtdTotalAnb ?? 0)}
          ${renderAuditoriaMetricCard('Vendidas no ANB', item?.qtdVendidasAnb ?? 0)}
          ${renderAuditoriaMetricCard('Em prejuizo', item?.qtdPrejuizoAnb ?? 0, item?.qtdPrejuizoAnb ? '#b91c1c' : '#1f2937')}
          ${renderAuditoriaMetricCard('Status ML', item?.statusMercadoLivre || 'Nao identificado', statusColor)}
        </div>
      </div>
    `;
  }).join('');

  return `
    <div style="background:#f8fafc;padding:24px;font-family:Inter,Arial,sans-serif;color:#0f172a;">
      <div style="max-width:1040px;margin:0 auto;">
        <div style="background:#ffffff;border:1px solid #dbe3ef;border-radius:18px;padding:24px;margin-bottom:18px;">
          <div style="font-size:28px;font-weight:800;color:#dc2626;margin-bottom:8px;">ALERTA ANB Parts</div>
          <div style="font-size:16px;color:#334155;margin-bottom:8px;">Divergência de Produtos / Anúncios - Verifique</div>
          <div style="font-size:13px;color:#64748b;">Execução: ${escapeHtml(formatDateTimePtBr(executedAt))}</div>
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:18px;">
          ${renderAuditoriaMetricCard('Consultados', resultado?.totalConsultados || 0)}
          ${renderAuditoriaMetricCard('Divergentes', resultado?.totalDivergencias || 0, '#dc2626')}
          ${renderAuditoriaMetricCard('Sem divergencia', resultado?.totalSemDivergencia || 0, '#16a34a')}
        </div>
        ${cards || '<div style="background:#ecfdf3;border:1px solid #86efac;border-radius:14px;padding:18px 20px;color:#16a34a;font-weight:700;">Nenhuma divergência encontrada nesta execução.</div>'}
      </div>
    </div>
  `;
}

function renderAuditoriaEmailText(resultado: any, executedAt: Date | string) {
  const divergencias = Array.isArray(resultado?.divergencias) ? resultado.divergencias : [];
  const header = [
    'ALERTA ANB Parts - Divergência de Produtos / Anúncios - Verifique',
    `Execução: ${formatDateTimePtBr(executedAt)}`,
    `Consultados: ${resultado?.totalConsultados || 0}`,
    `Divergentes: ${resultado?.totalDivergencias || 0}`,
    `Sem divergência: ${resultado?.totalSemDivergencia || 0}`,
    '',
  ];

  const body = divergencias.map((item: any) => [
    `${item?.sku || 'SEM-SKU'} - ${item?.titulo || 'Divergência'}`,
    `${item?.descricaoAnb || item?.descricaoBling || 'Sem descricao'}`,
    `${item?.detalhe || ''}`,
    `Estoque ANB: ${item?.estoqueAnb ?? 0} | Estoque Bling: ${item?.estoqueBling ?? 0} | Total ANB: ${item?.qtdTotalAnb ?? 0} | Vendidas ANB: ${item?.qtdVendidasAnb ?? 0} | Prejuízo ANB: ${item?.qtdPrejuizoAnb ?? 0}`,
    `Status ML: ${item?.statusMercadoLivre || 'Nao identificado'}`,
    item?.moto ? `Moto: ${item.moto}` : '',
    '',
  ].filter(Boolean).join('\n')).join('\n');

  return [...header, body || 'Nenhuma divergência encontrada.'].join('\n');
}

function renderAuditoriaEmailHtmlConfigured(resultado: any, executedAt: Date | string, titulo: string) {
  const divergencias = Array.isArray(resultado?.divergencias) ? resultado.divergencias : [];
  const cards = divergencias.map((item: any) => {
    const statusColor = item?.statusMercadoLivreAtivo === false ? '#dc2626' : '#16a34a';
    const borderColor = item?.tipo === 'peca_em_prejuizo'
      ? '#b91c1c'
      : item?.tipo === 'nao_encontrado_anb'
        ? '#2563eb'
        : item?.tipo === 'nao_encontrado_bling'
          ? '#d97706'
          : '#dc2626';

    return `
      <div style="background:#ffffff;border:1px solid #dbe3ef;border-left:4px solid ${borderColor};border-radius:14px;padding:20px 20px 18px;margin-bottom:18px;">
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px;">
          <span style="font-family:monospace;font-size:12px;background:#f1f5f9;color:#64748b;padding:4px 8px;border-radius:6px;">${escapeHtml(item?.sku)}</span>
          <span style="font-size:12px;background:#fef2f2;color:${borderColor};padding:4px 8px;border-radius:6px;">${escapeHtml(item?.titulo)}</span>
          ${item?.statusMercadoLivre ? `<span style="font-size:12px;background:${item?.statusMercadoLivreAtivo === false ? '#fef2f2' : '#ecfdf3'};color:${statusColor};padding:4px 8px;border-radius:6px;">ML: ${escapeHtml(item.statusMercadoLivre)}</span>` : ''}
          ${item?.moto ? `<span style="font-size:12px;color:#94a3b8;">${escapeHtml(item.moto)}</span>` : ''}
        </div>
        <div style="font-size:18px;font-weight:700;color:#0f172a;margin-bottom:6px;">${escapeHtml(item?.descricaoAnb || item?.descricaoBling || 'Sem descricao')}</div>
        <div style="font-size:13px;color:#64748b;line-height:1.6;margin-bottom:14px;">${escapeHtml(item?.detalhe || '')}</div>
        <div style="display:grid;grid-template-columns:repeat(3,minmax(120px,1fr));gap:10px;">
          ${renderAuditoriaMetricCard('Estoque ANB', item?.estoqueAnb ?? 0)}
          ${renderAuditoriaMetricCard('Estoque Bling', item?.estoqueBling ?? 0)}
          ${renderAuditoriaMetricCard('Total no ANB', item?.qtdTotalAnb ?? 0)}
          ${renderAuditoriaMetricCard('Vendidas no ANB', item?.qtdVendidasAnb ?? 0)}
          ${renderAuditoriaMetricCard('Em prejuizo', item?.qtdPrejuizoAnb ?? 0, item?.qtdPrejuizoAnb ? '#b91c1c' : '#1f2937')}
          ${renderAuditoriaMetricCard('Status ML', item?.statusMercadoLivre || 'Nao identificado', statusColor)}
        </div>
      </div>
    `;
  }).join('');

  return `
    <div style="background:#f8fafc;padding:24px;font-family:Inter,Arial,sans-serif;color:#0f172a;">
      <div style="max-width:1040px;margin:0 auto;">
        <div style="background:#ffffff;border:1px solid #dbe3ef;border-radius:18px;padding:24px;margin-bottom:18px;">
          <div style="font-size:28px;font-weight:800;color:#dc2626;margin-bottom:8px;">ALERTA ANB Parts</div>
          <div style="font-size:16px;color:#334155;margin-bottom:8px;">${escapeHtml(titulo)}</div>
          <div style="font-size:13px;color:#64748b;">Execucao: ${escapeHtml(formatDateTimePtBr(executedAt))}</div>
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:18px;">
          ${renderAuditoriaMetricCard('Consultados', resultado?.totalConsultados || 0)}
          ${renderAuditoriaMetricCard('Divergentes', resultado?.totalDivergencias || 0, '#dc2626')}
          ${renderAuditoriaMetricCard('Sem divergencia', resultado?.totalSemDivergencia || 0, '#16a34a')}
        </div>
        ${cards || '<div style="background:#ecfdf3;border:1px solid #86efac;border-radius:14px;padding:18px 20px;color:#16a34a;font-weight:700;">Nenhuma divergencia encontrada nesta execucao.</div>'}
      </div>
    </div>
  `;
}

function renderAuditoriaEmailTextConfigured(resultado: any, executedAt: Date | string, titulo: string) {
  const divergencias = Array.isArray(resultado?.divergencias) ? resultado.divergencias : [];
  const header = [
    titulo,
    `Execucao: ${formatDateTimePtBr(executedAt)}`,
    `Consultados: ${resultado?.totalConsultados || 0}`,
    `Divergentes: ${resultado?.totalDivergencias || 0}`,
    `Sem divergencia: ${resultado?.totalSemDivergencia || 0}`,
    '',
  ];

  const body = divergencias.map((item: any) => [
    `${item?.sku || 'SEM-SKU'} - ${item?.titulo || 'Divergencia'}`,
    `${item?.descricaoAnb || item?.descricaoBling || 'Sem descricao'}`,
    `${item?.detalhe || ''}`,
    `Estoque ANB: ${item?.estoqueAnb ?? 0} | Estoque Bling: ${item?.estoqueBling ?? 0} | Total ANB: ${item?.qtdTotalAnb ?? 0} | Vendidas ANB: ${item?.qtdVendidasAnb ?? 0} | Prejuizo ANB: ${item?.qtdPrejuizoAnb ?? 0}`,
    `Status ML: ${item?.statusMercadoLivre || 'Nao identificado'}`,
    item?.moto ? `Moto: ${item.moto}` : '',
    '',
  ].filter(Boolean).join('\n')).join('\n');

  return [...header, body || 'Nenhuma divergencia encontrada.'].join('\n');
}

function renderAuditoriaEmailHtmlClean(resultado: any, executedAt: Date | string, titulo: string) {
  const divergencias = Array.isArray(resultado?.divergencias) ? resultado.divergencias : [];
  const cards = divergencias.map((item: any) => {
    const statusColor = item?.statusMercadoLivreAtivo === false ? '#dc2626' : '#16a34a';
    const borderColor = getAuditoriaCardAccent(item);

    return renderEmailPanel(`
      <div style="margin-bottom:10px;">
        ${renderEmailBadge(escapeHtml(item?.sku || 'SEM-SKU'), { tone: 'neutral', mono: true })}
        ${renderEmailBadge(escapeHtml(item?.titulo || 'Divergencia'), { tone: resolveAuditoriaTone(borderColor) })}
        ${item?.statusMercadoLivre ? renderEmailBadge(`ML: ${escapeHtml(item.statusMercadoLivre)}`, { tone: resolveAuditoriaTone(statusColor) }) : ''}
        ${item?.moto ? renderEmailBadge(escapeHtml(item.moto), { tone: 'neutral' }) : ''}
      </div>
      <div style="font-size:18px;line-height:1.4;font-weight:700;color:#0f172a;margin-bottom:6px;">${escapeHtml(item?.descricaoAnb || item?.descricaoBling || 'Sem descricao')}</div>
      <div style="font-size:13px;line-height:1.7;color:#475569;margin-bottom:14px;">${escapeHtml(item?.detalhe || '')}</div>
      <div style="padding-top:14px;border-top:1px solid #e2e8f0;">
        ${renderAuditoriaMetricCard('Estoque ANB', item?.estoqueAnb ?? 0)}
        ${renderAuditoriaMetricCard('Estoque Bling', item?.estoqueBling ?? 0)}
        ${renderAuditoriaMetricCard('Total no ANB', item?.qtdTotalAnb ?? 0)}
        ${renderAuditoriaMetricCard('Vendidas no ANB', item?.qtdVendidasAnb ?? 0)}
        ${renderAuditoriaMetricCard('Em prejuizo', item?.qtdPrejuizoAnb ?? 0, item?.qtdPrejuizoAnb ? '#b91c1c' : '#1f2937')}
        ${renderAuditoriaMetricCard('Status ML', item?.statusMercadoLivre || 'Nao identificado', statusColor)}
        ${item?.statusNuvemshop != null ? renderAuditoriaMetricCard('Total Nuvemshop', item?.estoqueNuvemshop ?? 0) : ''}
        ${item?.statusNuvemshop != null ? renderAuditoriaMetricCard('Status Nuvemshop', item.statusNuvemshop, item.statusNuvemshop === 'Ativo' ? '#16a34a' : item.statusNuvemshop === 'Pausado' ? '#dc2626' : '#64748b') : ''}
        ${item?.marketplaceNome ? renderAuditoriaMetricCard(`Total ${item.marketplaceNome}`, item?.estoqueMarketplace ?? 0, '#b91c1c') : ''}
        ${item?.marketplaceNome ? renderAuditoriaMetricCard(`Status ${item.marketplaceNome}`, item?.statusMarketplace || 'Ativo', '#16a34a') : ''}
      </div>
    `, { accentColor: borderColor, marginBottom: 18 });
  }).join('');

  return renderAlertEmailLayout({
    title: escapeHtml(getAuditoriaHtmlTitle(titulo)),
    subtitle: `Execucao: ${escapeHtml(formatDateTimePtBr(executedAt))}`,
    summaryHtml: [
      renderAuditoriaMetricCard('Consultados', resultado?.totalConsultados || 0),
      renderAuditoriaMetricCard('Divergentes', resultado?.totalDivergencias || 0, '#dc2626'),
      renderAuditoriaMetricCard('Sem divergencia', resultado?.totalSemDivergencia || 0, '#16a34a'),
    ].join(''),
    contentHtml: cards || renderEmailEmptyState('Nenhuma divergencia encontrada nesta execucao.', 'success'),
    maxWidth: 1040,
  });
}

async function sendAuditoriaEmail(config: any, resultado: any, executedAt: Date | string, tituloOverride?: string) {
  const apiKey = String(config?.resendApiKey || '').trim();
  const to = String(config?.auditoriaEmailDestinatario || '').trim();
  const from = String(config?.emailRemetente || DEFAULT_RESEND_FROM).trim() || DEFAULT_RESEND_FROM;
  const titulo = tituloOverride || String(config?.auditoriaEmailTitulo || DEFAULT_AUDITORIA_EMAIL_TITULO).trim() || DEFAULT_AUDITORIA_EMAIL_TITULO;
  const subject = buildDatedEmailSubject(titulo, DEFAULT_AUDITORIA_EMAIL_TITULO, executedAt);

  if (!apiKey) throw new Error('API Key do Resend nao configurada');
  if (!to) throw new Error('Email destinatario da auditoria nao configurado');

  return sendResendEmail({
    apiKey,
    from,
    to,
    subject,
    html: renderAuditoriaEmailHtmlClean(resultado, executedAt, titulo),
    text: renderAuditoriaEmailTextConfigured(resultado, executedAt, titulo),
  });
}

async function executeAuditoriaAutomatica(origem: 'manual' | 'auto' = 'manual') {
  const cfg = await getConfig();
  const emailConfig = await getConfiguracaoGeral();
  const executedAt = new Date();
  const assuntoAuditoria = buildDatedEmailSubject(
    emailConfig?.auditoriaEmailTitulo,
    DEFAULT_AUDITORIA_EMAIL_TITULO,
    executedAt,
  );
  const agend = await carregarAgendamentos();
  const verificarMadrugada = agend.madrugada.verificar;
  const local = await loadAllLocalSkuResumo(cfg.auditoriaEscopo);
  const traceSkuSet = buildAuditoriaTraceSkuSet();
  let progressSnapshot = {
    totalParaProcessar: local.codigos.length,
    totalProcessados: 0,
    fase: 'Aguardando inicio',
    atualizadoEm: new Date().toISOString(),
  };
  const execution = await prisma.auditoriaAutomaticaExecucao.create({
    data: {
      origem,
      status: 'executando',
      emailDestinatario: emailConfig.auditoriaEmailDestinatario || null,
      emailAssunto: assuntoAuditoria,
      totalSkus: local.codigos.length,
      resumo: JSON.parse(JSON.stringify({
        progresso: progressSnapshot,
      })),
    },
  });
  auditoriaSchedulerState.currentExecutionId = execution.id;
  auditoriaSchedulerState.currentProgress = progressSnapshot;

  try {
    let lastProgressPersistAt = 0;
    const persistProgress = async (
      payload: { totalParaProcessar: number; totalProcessados: number; fase: string },
      force = false,
    ) => {
      progressSnapshot = {
        totalParaProcessar: Math.max(0, Number(payload?.totalParaProcessar || progressSnapshot.totalParaProcessar || 0)),
        totalProcessados: Math.max(0, Number(payload?.totalProcessados || 0)),
        fase: String(payload?.fase || progressSnapshot.fase || 'Em execucao'),
        atualizadoEm: new Date().toISOString(),
      };
      auditoriaSchedulerState.currentProgress = progressSnapshot;

      const now = Date.now();
      if (!force && now - lastProgressPersistAt < 1500 && progressSnapshot.totalProcessados < progressSnapshot.totalParaProcessar) {
        return;
      }

      lastProgressPersistAt = now;
      await prisma.auditoriaAutomaticaExecucao.update({
        where: { id: execution.id },
        data: {
          totalSkus: progressSnapshot.totalParaProcessar,
          resumo: JSON.parse(JSON.stringify({
            progresso: progressSnapshot,
          })),
        },
      });
    };

    const resultadoAuditoria = await compareProdutosBlingCodes(local.codigos, {
      localMap: local.localMap,
      localPecas: local.pecas,
      syncLocalizacao: true,
      syncDetran: true,
      syncMercadoLivreItemId: true,
      syncMercadoLivreLink: false,
      syncCamposFisicos: true,
      nuvemshopAtiva: cfg.nuvemshopAtiva && verificarMadrugada.nuvemshop !== 'desligado',
      nuvemshopLojaId: cfg.nuvemshopLojaId,
      auditarShopee: verificarMadrugada.shopee !== 'desligado',
      auditarMagalu: verificarMadrugada.magalu !== 'desligado',
      corrigirMagalu: verificarMadrugada.magalu !== 'desligado',
      batchSize: cfg.auditoriaTamanhoLote,
      pauseMs: cfg.auditoriaPausaMs,
      traceSkus: traceSkuSet,
      onProgress: persistProgress,
    });
    const { resultado, resumoPedidosAbertos } = await aplicarFiltroPedidosAbertosAuditoria(aplicarVerificar(resultadoAuditoria, verificarMadrugada));
    await persistProgress({
      totalParaProcessar: resultado.totalConsultados,
      totalProcessados: resultado.totalConsultados,
      fase: 'Concluido',
    }, true);
    const resumo: any = JSON.parse(JSON.stringify({
      ...buildAuditoriaResumo(resultado),
      progresso: progressSnapshot,
      traceSkusMonitorados: buildAuditoriaTraceResumo(local, resultado, traceSkuSet),
      pedidosAbertosIgnorados: resumoPedidosAbertos,
    }));
    let emailEnviado = false;
    let emailErro: string | null = null;

    if (resultado.totalDivergencias > 0 && emailConfig.auditoriaEmailConfigurado && agend.madrugada.enviarEmail) {
      try {
        await sendAuditoriaEmail(emailConfig, resultado, executedAt);
        emailEnviado = true;
      } catch (error: any) {
        emailErro = error?.message || String(error);
      }
    }

    const updated = await prisma.auditoriaAutomaticaExecucao.update({
      where: { id: execution.id },
      data: {
        status: emailErro ? 'sucesso_parcial' : 'sucesso',
        finishedAt: new Date(),
        totalSkus: resultado.totalConsultados,
        totalDivergencias: resultado.totalDivergencias,
        totalSemDivergencia: resultado.totalSemDivergencia,
        emailEnviado,
        emailErro,
        resumo,
        divergencias: resultado.divergencias,
      },
    });

    return {
      ...updated,
      resumo,
      divergencias: resultado.divergencias,
    };
  } catch (error: any) {
    const updated = await prisma.auditoriaAutomaticaExecucao.update({
      where: { id: execution.id },
      data: {
        status: 'erro',
        finishedAt: new Date(),
        erro: error?.message || String(error),
        resumo: JSON.parse(JSON.stringify({
          progresso: progressSnapshot,
        })),
      },
    });

    return updated;
  } finally {
    auditoriaSchedulerState.currentExecutionId = 0;
    auditoriaSchedulerState.currentProgress = null;
  }
}

// ── Conferencia menor (durante o dia): horarios, periodo e o que verificar vem de Conf. Auditoria Automatica ──
const auditoriaRapidaState = { ultimasChaves: new Set<string>() };

// origem: 'auto' = agendada, 'manual' = botao (usa o periodo da conferencia), 'mes' = botao fixo "mes atual"
// confId: qual conferencia usar (padrao: a primeira)
async function executeAuditoriaRapida(origem: 'manual' | 'auto' | 'mes' = 'manual', confId?: string) {
  const cfg = await getConfig();
  const emailConfig = await getConfiguracaoGeral();
  const agend = await carregarAgendamentos();
  const executedAt = new Date();
  const conf: Conferencia | undefined = agend.conferencias.find((c) => c.id === confId) || agend.conferencias[0];
  if (!conf) throw new Error('Nenhuma conferencia configurada.');
  const periodo = origem === 'mes' ? { tipo: 'mes_atual' as const, dias: conf.periodo.dias } : conf.periodo;
  const { de, ate } = intervaloDoPeriodo(periodo, executedAt);
  const rotuloPeriodo = descreverPeriodo(periodo);
  const verificar = conf.verificar;
  const idConf = { confId: conf.id, nome: conf.nome };
  const tituloEmail = `ALERTA ANB Parts - ${conf.nome} (${rotuloPeriodo}) - Verifique`;
  const execution = await prisma.auditoriaAutomaticaExecucao.create({
    data: {
      origem: origem === 'auto' ? 'rapida_auto' : origem === 'mes' ? 'mes_manual' : 'rapida_manual',
      status: 'executando',
      emailDestinatario: emailConfig.auditoriaEmailDestinatario || null,
      emailAssunto: buildDatedEmailSubject(tituloEmail, DEFAULT_AUDITORIA_EMAIL_TITULO, executedAt),
      totalSkus: 0,
      resumo: JSON.parse(JSON.stringify({ progresso: { totalParaProcessar: 0, totalProcessados: 0, fase: conf.nome, atualizadoEm: new Date().toISOString() }, conferenciaRapida: idConf })),
    },
  });
  try {
    const vendidas = await prisma.peca.findMany({ where: { dataVenda: ate ? { gte: de, lt: ate } : { gte: de } }, select: { idPeca: true } });
    const skus = Array.from(new Set(vendidas.map((p: any) => getBaseSku(p.idPeca)).filter(Boolean))) as string[];
    await prisma.auditoriaAutomaticaExecucao.update({ where: { id: execution.id }, data: { totalSkus: skus.length } });
    // progresso visivel na tela (fase atual e quantos SKUs ja foram), gravado no maximo a cada ~1,5 s
    let ultimoSalvo = 0;
    const salvarProgresso = async (p: { totalParaProcessar: number; totalProcessados: number; fase: string }) => {
      if (Date.now() - ultimoSalvo < 1500) return;
      ultimoSalvo = Date.now();
      await prisma.auditoriaAutomaticaExecucao.update({
        where: { id: execution.id },
        data: { resumo: JSON.parse(JSON.stringify({ progresso: { totalParaProcessar: Math.max(skus.length, Number(p.totalParaProcessar) || 0), totalProcessados: Number(p.totalProcessados) || 0, fase: p.fase, atualizadoEm: new Date().toISOString() }, conferenciaRapida: idConf })) },
      }).catch(() => undefined);
    };
    await salvarProgresso({ totalParaProcessar: skus.length, totalProcessados: 0, fase: `Conferindo ${skus.length} SKU(s) vendidos` });
    const bruto: any = skus.length
      ? (await runTraceSkuComparison(skus, null, salvarProgresso, { nuvemshop: cfg.nuvemshopAtiva && verificar.nuvemshop !== 'desligado', shopee: verificar.shopee !== 'desligado', magalu: verificar.magalu !== 'desligado', corrigirMagalu: verificar.magalu !== 'desligado' })).resultado
      : null;
    const base = aplicarVerificar(bruto || { ok: true, totalConsultados: 0, totalDivergencias: 0, totalSemDivergencia: 0, divergencias: [], warnings: [] }, verificar);
    const { resultado, resumoPedidosAbertos } = await aplicarFiltroPedidosAbertosAuditoria(base);
    const resumo: any = JSON.parse(JSON.stringify({
      ...buildAuditoriaResumo(resultado),
      conferenciaRapida: { ...idConf, periodo: rotuloPeriodo, desde: de.toISOString(), ate: ate ? ate.toISOString() : null, skusVendidos: skus.length, verificado: descreverVerificar(verificar) },
      pedidosAbertosIgnorados: resumoPedidosAbertos,
    }));
    let emailEnviado = false;
    let emailErro: string | null = null;
    // sempre avisa quando ha divergencia, mesmo repetida da execucao anterior
    if (resultado.totalDivergencias > 0 && emailConfig.auditoriaEmailConfigurado && conf.enviarEmail) {
      try { await sendAuditoriaEmail(emailConfig, resultado, executedAt, tituloEmail); emailEnviado = true; } catch (error: any) { emailErro = error?.message || String(error); }
    }
    const updated = await prisma.auditoriaAutomaticaExecucao.update({
      where: { id: execution.id },
      data: {
        status: emailErro ? 'sucesso_parcial' : 'sucesso', finishedAt: new Date(),
        totalSkus: resultado.totalConsultados, totalDivergencias: resultado.totalDivergencias, totalSemDivergencia: resultado.totalSemDivergencia,
        emailEnviado, emailErro, resumo, divergencias: resultado.divergencias,
      },
    });
    return { ...updated, resumo, divergencias: resultado.divergencias };
  } catch (error: any) {
    return prisma.auditoriaAutomaticaExecucao.update({ where: { id: execution.id }, data: { status: 'erro', finishedAt: new Date(), erro: error?.message || String(error) } });
  }
}

// ── Verificacao automatica apos importar um cancelamento: 5 min depois, confere os SKUs envolvidos na auditoria (escopo fixo) ──
const ATRASO_VERIFICACAO_POS_CANCELAMENTO_MS = 5 * 60 * 1000;
const VERIFICAR_POS_CANCELAMENTO = { anbBling: true, ml: 'completo', nuvemshop: 'completo', shopee: 'estoque', magalu: 'estoque' } as const;

let verificacaoAgendadaPronta: Promise<void> | null = null;
function garantirTabelaVerificacaoAgendada() {
  if (!verificacaoAgendadaPronta) {
    verificacaoAgendadaPronta = prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "VerificacaoAgendada" (
      "id" SERIAL PRIMARY KEY, "origem" TEXT NOT NULL, "skus" TEXT NOT NULL, "pedidos" TEXT, "executarEm" TIMESTAMP NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'pendente', "execucaoId" INTEGER, "criadoEm" TIMESTAMP NOT NULL DEFAULT now())`)
      .then(() => undefined)
      .catch((e) => { verificacaoAgendadaPronta = null; throw e; });
  }
  return verificacaoAgendadaPronta;
}

// Agenda (no banco, sobrevive a deploy/reinicio) a verificacao dos SKUs envolvidos para daqui a 5 minutos.
async function agendarVerificacaoPosCancelamento(pecaIds: number[]) {
  await garantirTabelaVerificacaoAgendada();
  const rows = await prisma.$queryRawUnsafe<Array<{ idPeca: string; pedidoNum: string | null }>>(
    `SELECT p."idPeca", r."pedidoNum" FROM "PecaEmRevisao" r JOIN "Peca" p ON p."id" = r."pecaId" WHERE r."pecaId" = ANY($1::int[])`, pecaIds,
  ).catch(() => [] as Array<{ idPeca: string; pedidoNum: string | null }>);
  const skus = Array.from(new Set(rows.map((r) => getBaseSku(r.idPeca)).filter(Boolean)));
  if (!skus.length) return;
  const pedidos = Array.from(new Set(rows.map((r) => String(r.pedidoNum || '').trim()).filter(Boolean)));
  await prisma.$executeRawUnsafe(
    `INSERT INTO "VerificacaoAgendada" ("origem","skus","pedidos","executarEm") VALUES ('cancelamento',$1,$2, now() + ($3 || ' milliseconds')::interval)`,
    skus.join(','), pedidos.join(','), String(ATRASO_VERIFICACAO_POS_CANCELAMENTO_MS),
  );
}

// Agenda (no banco) a verificacao dos SKUs dos pedidos que acabaram de ser separados (PDF do Relatorio de Separacao ou "Marcar como Separado").
// Mesmo mecanismo do pos-cancelamento; nao duplica se ja ha uma verificacao de separacao pendente com os mesmos SKUs.
async function agendarVerificacaoPosSeparacao(pedidoIds: bigint[]) {
  if (!pedidoIds.length) return;
  await garantirTabelaVerificacaoAgendada();
  const pecas = await prisma.peca.findMany({
    where: { blingPedidoId: { in: pedidoIds.map((id) => String(id)) } },
    select: { idPeca: true, blingPedidoNum: true },
  });
  const skus = Array.from(new Set(pecas.map((p) => getBaseSku(p.idPeca)).filter(Boolean))).sort();
  if (!skus.length) return;
  const pedidos = Array.from(new Set(pecas.map((p) => String(p.blingPedidoNum || '').trim()).filter(Boolean)));
  const jaPendente = await prisma.$queryRawUnsafe<any[]>(`SELECT "id" FROM "VerificacaoAgendada" WHERE "origem" = 'separacao' AND "status" = 'pendente' AND "skus" = $1`, skus.join(','));
  if (jaPendente.length) return;
  await prisma.$executeRawUnsafe(
    `INSERT INTO "VerificacaoAgendada" ("origem","skus","pedidos","executarEm") VALUES ('separacao',$1,$2, now() + ($3 || ' milliseconds')::interval)`,
    skus.join(','), pedidos.join(','), String(ATRASO_VERIFICACAO_POS_CANCELAMENTO_MS),
  );
}

async function executeVerificacaoPosCancelamento(skus: string[], pedidos: string[], origemVerificacao: 'cancelamento' | 'separacao' = 'cancelamento') {
  const cfg = await getConfig();
  const emailConfig = await getConfiguracaoGeral();
  const executedAt = new Date();
  const verificar: any = VERIFICAR_POS_CANCELAMENTO;
  const rotuloPedidos = pedidos.length ? pedidos.map((p) => `#${p}`).join(', ') : '';
  const ehSeparacao = origemVerificacao === 'separacao';
  const motivo = ehSeparacao
    ? `Verificacao automatica apos a separacao ${pedidos.length > 1 ? 'dos pedidos' : 'do pedido'} ${rotuloPedidos || '(sem numero)'}.`
    : `Verificacao automatica devido a importacao do cancelamento${pedidos.length > 1 ? ' dos pedidos' : ' do pedido'} ${rotuloPedidos || '(sem numero)'}.`;
  const tituloEmail = `ALERTA ANB Parts - Verificacao automatica ${ehSeparacao ? 'pos-separacao' : 'pos-cancelamento'} ${rotuloPedidos} - Verifique`.replace(/\s+/g, ' ').trim();
  const execution = await prisma.auditoriaAutomaticaExecucao.create({
    data: {
      origem: ehSeparacao ? 'separacao_auto' : 'cancelamento_auto', status: 'executando', emailDestinatario: emailConfig.auditoriaEmailDestinatario || null,
      emailAssunto: buildDatedEmailSubject(tituloEmail, DEFAULT_AUDITORIA_EMAIL_TITULO, executedAt), totalSkus: skus.length,
      resumo: JSON.parse(JSON.stringify({ progresso: { totalParaProcessar: skus.length, totalProcessados: 0, fase: ehSeparacao ? 'Verificacao pos-separacao' : 'Verificacao pos-cancelamento', atualizadoEm: new Date().toISOString() }, verificacaoAutomatica: { motivo, pedidos, skus } })),
    },
  });
  try {
    let ultimoSalvo = 0;
    const salvarProgresso = async (p: { totalParaProcessar: number; totalProcessados: number; fase: string }) => {
      if (Date.now() - ultimoSalvo < 1500) return;
      ultimoSalvo = Date.now();
      await prisma.auditoriaAutomaticaExecucao.update({
        where: { id: execution.id },
        data: { resumo: JSON.parse(JSON.stringify({ progresso: { totalParaProcessar: Math.max(skus.length, Number(p.totalParaProcessar) || 0), totalProcessados: Number(p.totalProcessados) || 0, fase: p.fase, atualizadoEm: new Date().toISOString() }, verificacaoAutomatica: { motivo, pedidos, skus } })) },
      }).catch(() => undefined);
    };
    const bruto: any = (await runTraceSkuComparison(skus, null, salvarProgresso, { nuvemshop: cfg.nuvemshopAtiva, shopee: true, magalu: true, corrigirMagalu: true })).resultado;
    const base = aplicarVerificar(bruto || { ok: true, totalConsultados: 0, totalDivergencias: 0, totalSemDivergencia: 0, divergencias: [], warnings: [] }, verificar);
    const { resultado, resumoPedidosAbertos } = await aplicarFiltroPedidosAbertosAuditoria(base);
    const resumo: any = JSON.parse(JSON.stringify({
      ...buildAuditoriaResumo(resultado),
      verificacaoAutomatica: { motivo, pedidos, skus, verificado: descreverVerificar(verificar) },
      pedidosAbertosIgnorados: resumoPedidosAbertos,
    }));
    let emailEnviado = false;
    let emailErro: string | null = null;
    if (resultado.totalDivergencias > 0 && emailConfig.auditoriaEmailConfigurado) {
      try { await sendAuditoriaEmail(emailConfig, resultado, executedAt, tituloEmail); emailEnviado = true; } catch (error: any) { emailErro = error?.message || String(error); }
    }
    return await prisma.auditoriaAutomaticaExecucao.update({
      where: { id: execution.id },
      data: {
        status: emailErro ? 'sucesso_parcial' : 'sucesso', finishedAt: new Date(), totalSkus: resultado.totalConsultados, totalDivergencias: resultado.totalDivergencias,
        totalSemDivergencia: resultado.totalSemDivergencia, emailEnviado, emailErro, resumo, divergencias: resultado.divergencias,
      },
    });
  } catch (error: any) {
    return prisma.auditoriaAutomaticaExecucao.update({ where: { id: execution.id }, data: { status: 'erro', finishedAt: new Date(), erro: error?.message || String(error) } });
  }
}

// Roda (uma por vez) as verificacoes agendadas que ja venceram; se outra auditoria estiver rodando, espera o proximo minuto.
async function tickVerificacoesAgendadas() {
  if (auditoriaSchedulerState.running) return;
  await garantirTabelaVerificacaoAgendada();
  const vencidas = await prisma.$queryRawUnsafe<any[]>(`SELECT "id","origem","skus","pedidos" FROM "VerificacaoAgendada" WHERE "status" = 'pendente' AND "executarEm" <= now() ORDER BY "id" LIMIT 1`);
  if (!vencidas.length) return;
  const v = vencidas[0];
  const reservou = await prisma.$executeRawUnsafe(`UPDATE "VerificacaoAgendada" SET "status" = 'executando' WHERE "id" = $1 AND "status" = 'pendente'`, Number(v.id));
  if (!reservou) return;
  auditoriaSchedulerState.running = true;
  try {
    const exec: any = await executeVerificacaoPosCancelamento(String(v.skus).split(',').filter(Boolean), String(v.pedidos || '').split(',').filter(Boolean), v.origem === 'separacao' ? 'separacao' : 'cancelamento');
    await prisma.$executeRawUnsafe(`UPDATE "VerificacaoAgendada" SET "status" = 'concluida', "execucaoId" = $2 WHERE "id" = $1`, Number(v.id), Number(exec?.id || 0) || null);
  } catch (e) {
    await prisma.$executeRawUnsafe(`UPDATE "VerificacaoAgendada" SET "status" = 'erro' WHERE "id" = $1`, Number(v.id)).catch(() => undefined);
    throw e;
  } finally {
    auditoriaSchedulerState.running = false;
  }
}

async function tickAuditoriaRapida() {
  if (auditoriaSchedulerState.running) return;
  const agend = await carregarAgendamentos();
  const now = getTimezoneDateParts(new Date());
  const devidas = agend.conferencias.filter((c) => c.ativo && c.horarios.includes(now.timeKey) && !auditoriaRapidaState.ultimasChaves.has(`${c.id}|${now.runKey}`));
  if (!devidas.length) return;
  if (auditoriaRapidaState.ultimasChaves.size > 200) auditoriaRapidaState.ultimasChaves.clear();
  auditoriaSchedulerState.running = true;
  try {
    for (const conf of devidas) {
      auditoriaRapidaState.ultimasChaves.add(`${conf.id}|${now.runKey}`);
      // se o servidor reiniciou dentro do mesmo horario, nao repete
      const recente = await prisma.$queryRawUnsafe<any[]>(
        `SELECT 1 FROM "AuditoriaAutomaticaExecucao" WHERE "origem" = 'rapida_auto' AND "startedAt" > now() - interval '10 minutes' AND "resumo"::text LIKE $1 LIMIT 1`,
        `%"confId":"${conf.id}"%`,
      );
      if (recente.length) continue;
      await executeAuditoriaRapida('auto', conf.id);
    }
  } finally {
    auditoriaSchedulerState.running = false;
  }
}

async function tickAuditoriaAutomatica() {
  if (auditoriaSchedulerState.running) return;

  const cfg = await getConfig();
  if (!cfg.auditoriaAtiva) return;

  const now = getTimezoneDateParts(new Date());
  if (now.timeKey !== cfg.auditoriaHorario) return;
  if (cfg.auditoriaUltimaExecucaoChave === now.runKey) return;

  auditoriaSchedulerState.running = true;
  try {
    await saveConfig({
      auditoriaUltimaExecucaoChave: now.runKey,
      auditoriaUltimaExecucaoEm: new Date(),
    });
    await executeAuditoriaAutomatica('auto');
  } finally {
    auditoriaSchedulerState.running = false;
  }
}

// Mantem so os ultimos AUDITORIA_HISTORICO_RETENCAO_DIAS dias de "Historico de execucoes"
// (auditoria automatica do Bling). Roda no maximo 1x/dia; deleteMany por data e idempotente.
let auditoriaLimpezaHistoricoUltimoDia = '';

async function tickLimpezaHistoricoAuditoria() {
  const hojeKey = getTimezoneDateParts(new Date()).dateKey;
  if (auditoriaLimpezaHistoricoUltimoDia === hojeKey) return;
  auditoriaLimpezaHistoricoUltimoDia = hojeKey;

  const cutoff = new Date(Date.now() - AUDITORIA_HISTORICO_RETENCAO_DIAS * 24 * 60 * 60 * 1000);
  await prisma.auditoriaAutomaticaExecucao.deleteMany({ where: { startedAt: { lt: cutoff } } });
}

export function startBlingAuditoriaScheduler() {
  if (auditoriaSchedulerState.started) return;
  auditoriaSchedulerState.started = true;

  // execucoes que ficaram "executando" por reinicio/deploy do servidor nao terminam nunca: marca como interrompidas ao subir
  void prisma.auditoriaAutomaticaExecucao.updateMany({
    where: { status: 'executando' },
    data: { status: 'erro', finishedAt: new Date(), erro: 'Interrompida por reinicio do servidor (deploy).' },
  }).catch((error) => console.error('Falha ao encerrar execucoes de auditoria interrompidas:', error));

  const runTick = () => {
    tickAuditoriaAutomatica().catch((error) => {
      console.error('Falha na auditoria automatica do Bling:', error);
      auditoriaSchedulerState.running = false;
    });
    tickAuditoriaRapida().catch((error) => {
      console.error('Falha na conferencia rapida do Bling:', error);
      auditoriaSchedulerState.running = false;
    });
    tickVerificacoesAgendadas().catch((error) => {
      console.error('Falha na verificacao agendada pos-cancelamento:', error);
      auditoriaSchedulerState.running = false;
    });
    tickAuditoriaLinkMl().catch((error) => {
      console.error('Falha na rotina de link ML do Bling:', error);
      auditoriaLinkMlSchedulerState.running = false;
    });
    tickLimpezaHistoricoAuditoria().catch((error) => {
      console.error('Falha na limpeza do historico de auditoria automatica:', error);
    });
  };

  setTimeout(runTick, 10000);
  setInterval(runTick, AUDITORIA_SCHEDULER_INTERVAL_MS);
}

blingRouter.get('/config', async (_req, res, next) => {
  try {
    const cfg = await getConfig();
    res.json({
      clientId: cfg.clientId || '',
      clientSecret: cfg.clientSecret ? '********' : '',
      hasTokens: !!cfg.accessToken,
      connectedAt: cfg.connectedAt || null,
      prefixos: cfg.prefixos || [],
      fretePadrao: cfg.fretePadrao,
      taxaPadraoPct: cfg.taxaPadraoPct,
      nuvemshopAtiva: cfg.nuvemshopAtiva,
      nuvemshopLojaId: cfg.nuvemshopLojaId,
      mercadoLivreLojaId: 205204423,
    });
  } catch (e) {
    next(e);
  }
});

blingRouter.post('/config', async (req, res, next) => {
  try {
    const { clientId, clientSecret } = req.body;
    if (!clientId || !clientSecret) {
      return res.status(400).json({ error: 'clientId e clientSecret sao obrigatorios' });
    }

    await saveConfig({
      clientId,
      clientSecret,
      accessToken: '',
      refreshToken: '',
      connectedAt: null,
    });

    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

blingRouter.get('/config-produtos', async (_req, res, next) => {
  try {
    const cfg = await getConfig();
    res.json({
      prefixos: cfg.prefixos || [],
      fretePadrao: cfg.fretePadrao,
      taxaPadraoPct: cfg.taxaPadraoPct,
      shopeeAtiva: cfg.shopeeAtiva,
      shopeeLojaId: cfg.shopeeLojaId,
      magaluLojaId: (cfg as any).magaluLojaId,
    });
  } catch (e) {
    next(e);
  }
});

blingRouter.post('/config-produtos', async (req, res, next) => {
  try {
    const current = await getConfig();
    const prefixos = Array.isArray(req.body?.prefixos) ? req.body.prefixos : (current.prefixos || []);
    const fretePadrao = req.body?.fretePadrao !== undefined
      ? roundMoney(Math.max(0, toNumber(req.body?.fretePadrao, DEFAULT_FRETE_PADRAO)))
      : current.fretePadrao;
    const taxaPadraoPct = req.body?.taxaPadraoPct !== undefined
      ? roundMoney(Math.max(0, toNumber(req.body?.taxaPadraoPct, DEFAULT_TAXA_PADRAO_PCT)))
      : current.taxaPadraoPct;
    const shopeeAtiva = req.body?.shopeeAtiva == null ? current.shopeeAtiva : !!req.body.shopeeAtiva;
    const shopeeLojaId = req.body?.shopeeLojaId !== undefined
      ? (req.body.shopeeLojaId ? Number(req.body.shopeeLojaId) : null)
      : current.shopeeLojaId;
    const magaluLojaId = req.body?.magaluLojaId !== undefined
      ? (req.body.magaluLojaId ? Number(req.body.magaluLojaId) : null)
      : (current as any).magaluLojaId;

    await saveConfig({
      prefixos,
      fretePadrao,
      taxaPadraoPct,
      shopeeAtiva,
      shopeeLojaId,
      magaluLojaId,
    } as any);

    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

blingRouter.get('/auditoria-automatica/config', async (_req, res, next) => {
  try {
    const cfg = await getConfig();
    const generalConfig = await getConfiguracaoGeral();
    const ultimaExecucao = await prisma.auditoriaAutomaticaExecucao.findFirst({
      orderBy: { startedAt: 'desc' },
      select: {
        id: true,
        origem: true,
        status: true,
        startedAt: true,
        finishedAt: true,
        totalSkus: true,
        totalDivergencias: true,
        totalSemDivergencia: true,
        emailDestinatario: true,
        emailEnviado: true,
        emailErro: true,
        erro: true,
        resumo: true,
      },
    });

    res.json({
      auditoriaAtiva: cfg.auditoriaAtiva,
      auditoriaHorario: cfg.auditoriaHorario,
      auditoriaEscopo: cfg.auditoriaEscopo,
      auditoriaTamanhoLote: cfg.auditoriaTamanhoLote,
      auditoriaPausaMs: cfg.auditoriaPausaMs,
      consultaManualTamanhoLote: cfg.consultaManualTamanhoLote,
      consultaManualPausaMs: cfg.consultaManualPausaMs,
      auditoriaLinkMlAtiva: cfg.auditoriaLinkMlAtiva,
      auditoriaLinkMlHorario: cfg.auditoriaLinkMlHorario,
      auditoriaLinkMlIntervaloDias: cfg.auditoriaLinkMlIntervaloDias,
      auditoriaLinkMlUltimaExecucaoChave: cfg.auditoriaLinkMlUltimaExecucaoChave,
      auditoriaLinkMlUltimaExecucaoEm: cfg.auditoriaLinkMlUltimaExecucaoEm,
      auditoriaLinkMlExecutandoAgora: auditoriaLinkMlSchedulerState.running,
      nuvemshopAtiva: cfg.nuvemshopAtiva,
      nuvemshopLojaId: cfg.nuvemshopLojaId,
      resendApiKeyConfigured: !!generalConfig.resendApiKeyConfigured,
      auditoriaEmailConfigurado: !!generalConfig.auditoriaEmailConfigurado,
      detranEmailConfigurado: !!generalConfig.detranEmailConfigurado,
      configuracoesGeraisRemetente: generalConfig.emailRemetente || DEFAULT_RESEND_FROM,
      configuracoesGeraisAuditoriaDestinatario: generalConfig.auditoriaEmailDestinatario || '',
      configuracoesGeraisAuditoriaTitulo: generalConfig.auditoriaEmailTitulo || DEFAULT_AUDITORIA_EMAIL_TITULO,
      auditoriaUltimaExecucaoChave: cfg.auditoriaUltimaExecucaoChave,
      auditoriaUltimaExecucaoEm: cfg.auditoriaUltimaExecucaoEm,
      executandoAgora: auditoriaSchedulerState.running,
      ultimaExecucao: applyLiveAuditoriaProgress(ultimaExecucao),
    });
  } catch (e) {
    next(e);
  }
});

async function montarRelatorioAgendamentos() {
  const cfg = await getConfig();
  const agend = await carregarAgendamentos();
  const geral = await getConfiguracaoGeral();
  const escoposTxt: Record<string, string> = { full: 'Full (toda a base)', com_estoque: 'Somente com estoque', com_estoque_mais_vendidos_ano: 'Com estoque + vendidos no ano' };
  const ultima = async (origens: string[]) => {
    const e = await prisma.auditoriaAutomaticaExecucao.findFirst({ where: { origem: { in: origens } }, orderBy: { id: 'desc' }, select: { id: true, origem: true, status: true, startedAt: true, totalSkus: true, totalDivergencias: true, emailEnviado: true } });
    return e || null;
  };
  const ultimaConf = async (confId: string) => {
    const rows = await prisma.$queryRawUnsafe<any[]>(`SELECT "id", "origem", "status", "startedAt", "totalSkus", "totalDivergencias", "emailEnviado" FROM "AuditoriaAutomaticaExecucao" WHERE "origem" IN ('rapida_auto','rapida_manual','mes_manual') AND "resumo"::text LIKE $1 ORDER BY "id" DESC LIMIT 1`, `%"confId":"${confId}"%`);
    return rows[0] || null;
  };
  const destinatario = geral.auditoriaEmailDestinatario || '';
  const emailTxt = (enviar: boolean) => (!geral.auditoriaEmailConfigurado ? 'E-mail não configurado' : enviar ? `E-mail para ${destinatario} quando houver divergência` : 'Sem e-mail (só na tela)');
  const madrugadaHorarios = [cfg.auditoriaHorario];
  const linkHorarios = [cfg.auditoriaLinkMlHorario];
  return [
    {
      id: 'madrugada', tipo: 'madrugada', nome: 'Auditoria completa (madrugada)', ativo: !!cfg.auditoriaAtiva, horarios: madrugadaHorarios,
      proxima: cfg.auditoriaAtiva ? proximaExecucao(madrugadaHorarios) : null,
      escopo: escoposTxt[cfg.auditoriaEscopo] || cfg.auditoriaEscopo, periodo: null,
      verifica: descreverVerificar(agend.madrugada.verificar), email: emailTxt(agend.madrugada.enviarEmail),
      detalhe: `Lote de ${cfg.auditoriaTamanhoLote} SKUs, pausa de ${cfg.auditoriaPausaMs} ms`,
      ultima: await ultima(['auto', 'manual']),
    },
    ...(await Promise.all(agend.conferencias.map(async (c) => ({
      id: 'conf:' + c.id, nome: c.nome, tipo: 'conferencia', ativo: c.ativo && c.horarios.length > 0, horarios: c.horarios,
      proxima: c.ativo ? proximaExecucao(c.horarios) : null,
      escopo: 'Somente SKUs com peça vendida no período', periodo: descreverPeriodo(c.periodo),
      verifica: descreverVerificar(c.verificar), email: emailTxt(c.enviarEmail), detalhe: null,
      ultima: await ultimaConf(c.id),
    })))),
    {
      id: 'linkml', tipo: 'linkml', nome: 'Atualização de links do ML', ativo: !!cfg.auditoriaLinkMlAtiva, horarios: linkHorarios,
      proxima: cfg.auditoriaLinkMlAtiva ? proximaExecucao(linkHorarios) : null,
      escopo: 'Peças com estoque e item ID do ML', periodo: `A cada ${cfg.auditoriaLinkMlIntervaloDias} dia(s)`,
      verifica: ['Permalink dos anúncios ML'], email: 'Sem e-mail', detalhe: null,
      ultima: cfg.auditoriaLinkMlUltimaExecucaoEm ? { startedAt: cfg.auditoriaLinkMlUltimaExecucaoEm } : null,
    },
  ];
}

blingRouter.get('/auditoria-automatica/agendamentos', async (_req, res, next) => {
  try {
    res.json({ ok: true, config: await carregarAgendamentos(), relatorio: await montarRelatorioAgendamentos() });
  } catch (e) { next(e); }
});

blingRouter.post('/auditoria-automatica/agendamentos', async (req, res, next) => {
  try {
    const config = await salvarAgendamentos(req.body?.config ?? req.body);
    res.json({ ok: true, config, relatorio: await montarRelatorioAgendamentos() });
  } catch (e) { next(e); }
});

blingRouter.post('/auditoria-automatica/config', async (req, res, next) => {
  try {
    const cfgAtual = await getConfig();
    const auditoriaAtiva = req.body?.auditoriaAtiva == null ? cfgAtual.auditoriaAtiva : !!req.body?.auditoriaAtiva;
    const auditoriaHorario = normalizeHorarioAuditoria(req.body?.auditoriaHorario ?? cfgAtual.auditoriaHorario);
    const auditoriaEscopo = normalizeAuditoriaEscopo(req.body?.auditoriaEscopo ?? cfgAtual.auditoriaEscopo);
    const auditoriaTamanhoLote = Math.max(10, Math.min(500, Math.round(toNumber(req.body?.auditoriaTamanhoLote, cfgAtual.auditoriaTamanhoLote))));
    const auditoriaPausaMs = Math.max(0, Math.min(15000, Math.round(toNumber(req.body?.auditoriaPausaMs, cfgAtual.auditoriaPausaMs))));
    const consultaManualTamanhoLote = Math.max(10, Math.min(500, Math.round(toNumber(req.body?.consultaManualTamanhoLote, cfgAtual.consultaManualTamanhoLote))));
    const consultaManualPausaMs = Math.max(0, Math.min(15000, Math.round(toNumber(req.body?.consultaManualPausaMs, cfgAtual.consultaManualPausaMs))));
    const auditoriaLinkMlAtiva = req.body?.auditoriaLinkMlAtiva == null ? cfgAtual.auditoriaLinkMlAtiva : !!req.body?.auditoriaLinkMlAtiva;
    const auditoriaLinkMlHorario = normalizeHorarioAuditoriaLinkMl(req.body?.auditoriaLinkMlHorario ?? cfgAtual.auditoriaLinkMlHorario);
    const auditoriaLinkMlIntervaloDias = normalizeAuditoriaLinkMlIntervaloDias(req.body?.auditoriaLinkMlIntervaloDias ?? cfgAtual.auditoriaLinkMlIntervaloDias);
    const nuvemshopAtiva = req.body?.nuvemshopAtiva == null ? cfgAtual.nuvemshopAtiva : !!req.body?.nuvemshopAtiva;
    const nuvemshopLojaId = req.body?.nuvemshopLojaId != null ? Math.max(1, Number(req.body.nuvemshopLojaId) || 205449158) : cfgAtual.nuvemshopLojaId;

    const data: any = {
      auditoriaAtiva,
      auditoriaHorario,
      auditoriaEscopo,
      auditoriaTamanhoLote,
      auditoriaPausaMs,
      consultaManualTamanhoLote,
      consultaManualPausaMs,
      auditoriaLinkMlAtiva,
      auditoriaLinkMlHorario,
      auditoriaLinkMlIntervaloDias,
      nuvemshopAtiva,
      nuvemshopLojaId,
    };

    await saveConfig(data);
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

blingRouter.get('/auditoria-automatica/execucoes', async (req, res, next) => {
  try {
    const limit = Math.max(1, Math.min(50, Math.round(toNumber(req.query?.limit, 20))));
    const execucoes = await prisma.auditoriaAutomaticaExecucao.findMany({
      orderBy: { startedAt: 'desc' },
      take: limit,
      select: {
        id: true,
        origem: true,
        status: true,
        startedAt: true,
        finishedAt: true,
        totalSkus: true,
        totalDivergencias: true,
        totalSemDivergencia: true,
        emailDestinatario: true,
        emailEnviado: true,
        emailErro: true,
        erro: true,
        resumo: true,
      },
    });

    res.json({ ok: true, execucoes: execucoes.map((item) => applyLiveAuditoriaProgress(item)) });
  } catch (e) {
    next(e);
  }
});

blingRouter.get('/auditoria-automatica/execucoes/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID invalido' });

    const execucao = await prisma.auditoriaAutomaticaExecucao.findUnique({
      where: { id },
    });

    if (!execucao) return res.status(404).json({ error: 'Execucao nao encontrada' });
    res.json({ ok: true, execucao: applyLiveAuditoriaProgress(execucao) });
  } catch (e) {
    next(e);
  }
});

blingRouter.delete('/auditoria-automatica/execucoes', async (_req, res, next) => {
  try {
    if (auditoriaSchedulerState.running) {
      return res.status(409).json({ error: 'Nao e possivel limpar o historico durante uma execucao em andamento' });
    }

    const deleted = await prisma.auditoriaAutomaticaExecucao.deleteMany({});
    res.json({ ok: true, deleted: deleted.count });
  } catch (e) {
    next(e);
  }
});

blingRouter.delete('/auditoria-automatica/execucoes/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID invalido' });

    const execucao = await prisma.auditoriaAutomaticaExecucao.findUnique({
      where: { id },
      select: { id: true, status: true },
    });

    if (!execucao) {
      return res.status(404).json({ error: 'Execucao nao encontrada' });
    }

    if (execucao.status === 'executando' && auditoriaSchedulerState.running) {
      return res.status(409).json({ error: 'Nao e possivel excluir uma execucao em andamento' });
    }

    await prisma.auditoriaAutomaticaExecucao.delete({
      where: { id },
    });

    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

blingRouter.post('/auditoria-automatica/executar', async (_req, res, next) => {
  try {
    if (auditoriaSchedulerState.running) {
      return res.status(409).json({ error: 'Ja existe uma auditoria em andamento' });
    }

    auditoriaSchedulerState.running = true;
    try {
      const execucao = await executeAuditoriaAutomatica('manual');
      res.json({ ok: true, execucao });
    } finally {
      auditoriaSchedulerState.running = false;
    }
  } catch (e) {
    next(e);
  }
});

blingRouter.post('/auditoria-automatica/rapida/executar', async (req, res, next) => {
  try {
    if (auditoriaSchedulerState.running) return res.status(409).json({ error: 'Ja existe uma auditoria em andamento' });
    auditoriaSchedulerState.running = true;
    void executeAuditoriaRapida('manual', typeof req.body?.id === 'string' ? req.body.id : undefined)
      .catch((error) => console.error('Falha na conferencia rapida manual:', error))
      .finally(() => { auditoriaSchedulerState.running = false; });
    res.json({ ok: true, iniciada: true });
  } catch (e) { next(e); }
});

blingRouter.post('/auditoria-automatica/mes/executar', async (_req, res, next) => {
  try {
    if (auditoriaSchedulerState.running) return res.status(409).json({ error: 'Ja existe uma auditoria em andamento' });
    auditoriaSchedulerState.running = true;
    void executeAuditoriaRapida('mes')
      .catch((error) => console.error('Falha na conferencia do mes:', error))
      .finally(() => { auditoriaSchedulerState.running = false; });
    res.json({ ok: true, iniciada: true });
  } catch (e) { next(e); }
});

blingRouter.post('/auditoria-automatica/link-ml/executar', async (_req, res, next) => {
  try {
    if (auditoriaLinkMlSchedulerState.running) {
      return res.status(409).json({ error: 'Ja existe uma rotina de Link ML em andamento' });
    }

    auditoriaLinkMlSchedulerState.running = true;
    try {
      const resultado = await executeAuditoriaLinkMl('manual');
      res.json(resultado);
    } finally {
      auditoriaLinkMlSchedulerState.running = false;
    }
  } catch (e) {
    next(e);
  }
});

blingRouter.post('/auditoria-automatica/trace-skus', async (req, res, next) => {
  try {
    const { cfg, traceSkuSet, traceCodigos, localEscopo, resultado } = await runTraceSkuComparison(
      req.body?.skus || req.body?.codigos || req.body?.texto,
      req.body?.motoId,
    );

    if (!traceCodigos.length || !localEscopo || !resultado) {
      return res.status(400).json({ error: 'Informe pelo menos um ID de peca / SKU ou selecione uma moto para comparar' });
    }

    res.json({
      auditoriaEscopo: cfg.auditoriaEscopo,
      traceSkus: buildAuditoriaTraceResumo(localEscopo, resultado, traceSkuSet),
      ...buildManualComparisonResponse(resultado),
    });
  } catch (e: any) {
    res.json(buildManualComparisonError('trace-skus', e));
  }
});

blingRouter.get('/auditoria-automatica/execucoes/:id/trace-skus', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID invalido' });

    const execucao = await prisma.auditoriaAutomaticaExecucao.findUnique({
      where: { id },
      select: {
        id: true,
        origem: true,
        status: true,
        startedAt: true,
        resumo: true,
      },
    });

    if (!execucao) {
      return res.status(404).json({ error: 'Execucao nao encontrada' });
    }

    res.json({
      ok: true,
      execucaoId: execucao.id,
      origem: execucao.origem,
      status: execucao.status,
      startedAt: execucao.startedAt,
      traceSkus: (execucao.resumo as any)?.traceSkusMonitorados || {},
    });
  } catch (e) {
    next(e);
  }
});

blingRouter.get('/auth-url', async (_req, res, next) => {
  try {
    const cfg = await getConfig();
    if (!cfg.clientId) return res.status(400).json({ error: 'Configure o Client ID primeiro' });

    const redirect = process.env.BLING_REDIRECT_URI
      || `${process.env.BACKEND_URL || 'http://localhost:3333'}/bling/callback`;

    const url = `https://api.bling.com.br/Api/v3/oauth/authorize?response_type=code&client_id=${cfg.clientId}&state=anbparts&redirect_uri=${encodeURIComponent(redirect)}`;
    res.json({ url });
  } catch (e) {
    next(e);
  }
});

blingRouter.get('/callback', async (req, res, next) => {
  try {
    const { code } = req.query as any;
    if (!code) return res.status(400).send('Code nao recebido');

    const cfg = await getConfig();
    const redirect = process.env.BLING_REDIRECT_URI
      || `${process.env.BACKEND_URL || 'http://localhost:3333'}/bling/callback`;
    const creds = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64');

    const resp = await fetch(BLING_OAUTH, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${creds}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'enable-jwt': '1',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirect,
      }).toString(),
    });

    if (!resp.ok) {
      const err = await resp.text();
      return res.status(400).send(`Erro: ${err}`);
    }

    const data = await resp.json() as any;
    await saveConfig({
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      connectedAt: new Date(),
    });

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    res.redirect(`${frontendUrl}/bling?connected=true`);
  } catch (e) {
    next(e);
  }
});

blingRouter.get('/status', async (_req, res) => {
  try {
    await blingReq('/situacoes/modulos');
    res.json({ ok: true, empresa: 'Conectado' });
  } catch (e: any) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

blingRouter.delete('/disconnect', async (_req, res, next) => {
  try {
    await saveConfig({ accessToken: '', refreshToken: '', connectedAt: null });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

blingRouter.get('/prefixos', async (_req, res, next) => {
  try {
    const cfg = await getConfig();
    res.json(cfg.prefixos || []);
  } catch (e) {
    next(e);
  }
});

blingRouter.post('/prefixos', async (req, res, next) => {
  try {
    const { prefixos } = req.body;
    await saveConfig({ prefixos: Array.isArray(prefixos) ? prefixos : [] });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

const BLING_NUMERO_PECA_CAMPO_ID = 2821431;

blingRouter.post('/sync/produtos', async (req, res, next) => {
  try {
    const cfg = await getConfig();
    const prefixos = cfg.prefixos || [];
    const { motoIdFallback, dataInicio, dataFim } = req.body;

    const [existentes, motos] = await Promise.all([
      prisma.peca.findMany({ select: { idPeca: true } }),
      prisma.moto.findMany({
        select: { id: true, marca: true, modelo: true },
      }),
    ]);
    const skusExistentes = new Set(existentes.map((peca) => peca.idPeca));
    const motosMap = new Map(motos.map((moto) => [moto.id, moto]));

    let pagina = 1;
    const itens: any[] = [];

    while (true) {
      let url = `/produtos?pagina=${pagina}&limite=100&criterio=2`;
      if (dataInicio) url += `&dataInclusaoInicial=${dataInicio} 00:00:00`;
      if (dataFim) url += `&dataInclusaoFinal=${dataFim} 23:59:59`;

      const data = await blingReq(url) as any;
      const produtos = data?.data || [];
      if (!produtos.length) break;

      for (const produto of produtos) {
        const sku = produto.codigo || '';
        const idBling = `BL${String(produto.id).padStart(8, '0')}`;
        const jaExiste = skusExistentes.has(sku) || skusExistentes.has(idBling);

        let motoId = resolverMotoId(sku, prefixos);
        if (!motoId && motoIdFallback) motoId = Number(motoIdFallback);

        const moto = motoId ? motosMap.get(Number(motoId)) : null;
        const qtdEstoque = Number(produto.estoque?.saldoVirtualTotal || produto.estoque?.saldo || 0);
        const localizacao = resolveBlingLocation(produto).location;

        itens.push({
          id: produto.id,
          sku,
          nome: produto.nome || '',
          localizacao,
          preco: Number(produto.preco) || 0,
          qtdEstoque,
          motoId: motoId || null,
          moto: moto ? `${moto.marca} ${moto.modelo}` : null,
          jaExiste,
          semPrefixo: !motoId,
          // detalhes serão buscados abaixo para produtos novos
          pesoLiquido: null,
          pesoBruto: null,
          largura: null,
          altura: null,
          profundidade: null,
          numeroPeca: null,
          mercadoLivreLink: null,
        });
      }

      if (produtos.length < 100) break;
      pagina += 1;
      await sleep(300);
    }

    // Busca detalhes dos produtos NOVOS em lotes para obter campos físicos e customizados
    const novos = itens.filter((item) => !item.jaExiste);
    if (novos.length > 0) {
      const novosIds = novos.map((item) => Number(item.id));
      await processInBatches(novosIds, 5, 300, async (batch) => {
        await mapWithConcurrency(batch, 3, async (produtoId) => {
          try {
            const detalhe = await fetchBlingProductDetailById(produtoId);
            if (!detalhe) return null;
            const item = itens.find((i) => Number(i.id) === produtoId);
            if (!item) return null;

            item.pesoLiquido = detalhe.pesoLiquido != null ? Number(detalhe.pesoLiquido) : null;
            item.pesoBruto = detalhe.pesoBruto != null ? Number(detalhe.pesoBruto) : null;
            item.largura = detalhe.dimensoes?.largura != null ? Number(detalhe.dimensoes.largura) : null;
            item.altura = detalhe.dimensoes?.altura != null ? Number(detalhe.dimensoes.altura) : null;
            item.profundidade = detalhe.dimensoes?.profundidade != null ? Number(detalhe.dimensoes.profundidade) : null;
            const campos: any[] = Array.isArray(detalhe.camposCustomizados) ? detalhe.camposCustomizados : [];
            item.numeroPeca = campos.find((c: any) => Number(c.idCampoCustomizado) === BLING_NUMERO_PECA_CAMPO_ID)?.valor || null;
            const lojaRows = await fetchProdutoLojaLinksByProductId(produtoId);
            item.mercadoLivreLink = (await resolveBlingMercadoLivreLinkWithFallback(null, detalhe, lojaRows)).link || null;
          } catch {
            // ignora erros individuais
          }
          return null;
        });
      });
    }

    res.json({ ok: true, total: itens.length, itens });
  } catch (e) {
    next(e);
  }
});

// GET /bling/debug-ml-link?sku=HD01_0054 — diagnostico pontual: mostra exatamente de onde cada
// candidato a codigo ML esta vindo (lojaRows / detail / produto) pra achar a fonte do dado errado.
// So leitura, nao altera nada. Remover depois de resolver o caso do link com codigo trocado.
blingRouter.get('/debug-ml-link', async (req, res, next) => {
  try {
    const sku = getBaseSku(String(req.query?.sku || ''));
    if (!sku) return res.status(400).json({ error: 'Informe ?sku=' });

    const produtosByCode = await findBlingProductsByCodes([sku], { forceRefresh: true });
    const produto = produtosByCode.get(sku);
    if (!produto?.id) return res.json({ ok: true, sku, encontradoNoBling: false });

    const detail = await fetchBlingProductDetailById(Number(produto.id), { forceRefresh: true });
    const lojaRows = await fetchProdutoLojaLinksByProductId(Number(produto.id), { forceRefresh: true });

    const codigoPorLojaRow = lojaRows.map((row: any, idx: number) => ({ idx, codigo: findFirstMercadoLivreItemCode(row) }));
    const codigoDetail = findFirstMercadoLivreItemCode(detail);
    const codigoProduto = findFirstMercadoLivreItemCode(produto);
    const codigoViaAnuncios = await resolveMercadoLivreItemIdViaAnuncios(Number(produto.id), lojaRows);
    const resolvido = codigoViaAnuncios || resolveBlingMercadoLivreItemId(produto, detail, lojaRows);

    // Canais de venda ML de verdade (fonte do idLoja correto) + API de Anuncios pra cada um,
    // pra ver o formato real da resposta.
    let canaisVenda: any = null;
    const anunciosPorCanal: any[] = [];
    try {
      canaisVenda = await blingReq(`/canais-venda?limite=100&tipos[]=MercadoLivre&situacao=1`);
      const idsCanais: number[] = normalizeApiArray(canaisVenda?.data).map((c: any) => Number(c.id)).filter(Boolean);
      for (const idLoja of idsCanais) {
        let anunciosLista: any = null;
        let anunciosDetalhe: any[] = [];
        try {
          anunciosLista = await blingReq(`/anuncios?idProduto=${Number(produto.id)}&limite=100&tipoIntegracao=MercadoLivre&idLoja=${idLoja}`);
          const anuncioIds: number[] = normalizeApiArray(anunciosLista?.data).map((a: any) => Number(a.id)).filter(Boolean);
          anunciosDetalhe = await Promise.all(anuncioIds.map(async (id) => {
            try { return await blingReq(`/anuncios/${id}`); } catch (e: any) { return { erro: e?.message, id }; }
          }));
        } catch (e: any) {
          anunciosLista = { erro: e?.message };
        }
        anunciosPorCanal.push({ idLoja, anunciosLista, anunciosDetalhe });
      }
    } catch (e: any) {
      canaisVenda = { erro: e?.message };
    }

    res.json({
      ok: true,
      sku,
      produtoIdBling: produto.id,
      resolvido,
      codigoViaAnuncios,
      codigoPorLojaRow,
      codigoDetail,
      codigoProduto,
      canaisVenda,
      anunciosPorCanal,
      lojaRows,
      produto,
      detail,
    });
  } catch (e) {
    next(e);
  }
});

blingRouter.post('/atualizar-link-ml-skus', async (req, res, next) => {
  try {
    const skus: string[] = Array.isArray(req.body?.skus) ? req.body.skus : [];
    if (!skus.length) return res.status(400).json({ error: 'Informe ao menos um SKU' });

    const mercadoLivreConfig = await prisma.mercadoLivreConfig.findFirst({
      select: { accessToken: true },
    });
    if (!mercadoLivreConfig?.accessToken) {
      return res.status(400).json({ error: 'Mercado Livre nao conectado para atualizar links' });
    }

    // Busca TODAS as pecas disponiveis dos SKUs (com ou sem ML ID já salvo)
    const whereOr = skus.flatMap((sku) => [
      { idPeca: sku },
      { idPeca: { startsWith: `${sku}-` } },
    ]);
    const pecas = await prisma.peca.findMany({
      where: { AND: [{ OR: whereOr }, { disponivel: true }] },
      select: { id: true, idPeca: true, mercadoLivreItemId: true, mercadoLivreLink: true },
    });

    let totalAtualizadas = 0;
    let totalSemPermalink = 0;

    // Bling é a fonte de verdade: busca o ID atual do anúncio ML para todos os SKUs.
    // forceRefresh: este botao existe pra "puxar o vinculo certo agora" — ignora os caches
    // (produto/detalhe/lojas) que outras rotas podem ter deixado quentes com dado desatualizado.
    const skusBase = Array.from(new Set(pecas.map((p) => getBaseSku(p.idPeca)).filter(Boolean)));
    const produtosByCode = await findBlingProductsByCodes(skusBase, { forceRefresh: true });

    // Agrupa peças por SKU base para facilitar atualização
    const pecasBySkuBase = new Map<string, typeof pecas>();
    for (const peca of pecas) {
      const base = getBaseSku(peca.idPeca);
      if (!base) continue;
      const arr = pecasBySkuBase.get(base) || [];
      arr.push(peca);
      pecasBySkuBase.set(base, arr);
    }

    for (const [skuBase, produto] of produtosByCode.entries()) {
      if (!produto?.id) continue;

      const detail = await fetchBlingProductDetailById(Number(produto.id), { forceRefresh: true });
      const lojaRows = await fetchProdutoLojaLinksByProductId(Number(produto.id), { forceRefresh: true });

      // ID do anúncio atual no Bling — tenta primeiro a API de Anuncios (mais confiavel), cai
      // pro vinculo legado (/produtos/lojas, detail, produto) se ela nao achar nada.
      let itemIdBling = (await resolveMercadoLivreItemIdViaAnuncios(Number(produto.id), lojaRows))
        || resolveBlingMercadoLivreItemId(produto, detail, lojaRows);

      // Ultima tentativa antes de desistir: a mesma resolucao robusta do Pre-Cadastro (varre mais
      // candidatos em lojaRows/detail e tenta resolver o link publico) — cobre o caso de anuncio
      // recem-publicado que ainda nao apareceu em /anuncios nem no vinculo produtos/lojas.
      let linkResolvidoPeloFallback: string | null = null;
      if (!itemIdBling) {
        const resolved = await resolveBlingMercadoLivreLinkWithFallback(produto, detail, lojaRows);
        if (resolved.link) {
          linkResolvidoPeloFallback = resolved.link;
          itemIdBling = normalizeMercadoLivreItemCode(resolved.link);
        }
      }

      const pecasDeste = pecasBySkuBase.get(skuBase) || [];
      if (!pecasDeste.length) continue;

      if (itemIdBling) {
        // Tem anúncio no Bling: atualiza mercadoLivreItemId + permalink
        const permalink = linkResolvidoPeloFallback
          || await getMercadoLivreItemPermalink(itemIdBling)
          || buildMercadoLivreItemLink(itemIdBling);

        const ids = pecasDeste.map((p) => Number(p.id));
        await prisma.peca.updateMany({
          where: { id: { in: ids } },
          data: { mercadoLivreItemId: itemIdBling, mercadoLivreLink: permalink },
        });
        totalAtualizadas += ids.length;
      } else {
        // Bling não retornou ID ML: usa o ID já salvo no ANB só pra atualizar o permalink
        for (const peca of pecasDeste) {
          const itemIdAnb = normalizeMercadoLivreItemCode(peca.mercadoLivreItemId);
          if (!itemIdAnb) { totalSemPermalink += 1; continue; }

          const permalink = await getMercadoLivreItemPermalink(itemIdAnb);
          if (!permalink) { totalSemPermalink += 1; continue; }

          const currentLink = String(peca.mercadoLivreLink || '').trim() || null;
          if (currentLink !== permalink) {
            await prisma.peca.update({
              where: { id: Number(peca.id) },
              data: { mercadoLivreLink: permalink },
            });
            totalAtualizadas += 1;
          }
        }
      }
    }

    res.json({ ok: true, totalPecas: pecas.length, totalAtualizadas, totalSemPermalink });
  } catch (e) {
    next(e);
  }
});

blingRouter.post('/atualizar-foto-capa', async (req, res, next) => {
  try {
    if (!isBrunoAuthUser(req)) {
      return res.status(403).json({ error: 'Acesso restrito ao usuario Bruno' });
    }

    const skus = parseSkuList(req.body?.skus || req.body?.texto || req.body?.codigos);
    if (!skus.length) {
      return res.status(400).json({ error: 'Informe ao menos um SKU' });
    }

      const tamanhoLote = Math.max(1, Math.min(5, Math.round(toNumber(req.body?.tamanhoLote, 5) || 5)));
      const pausaMs = Math.max(250, Math.min(10000, Math.round(toNumber(req.body?.pausaMs, 300) || 300)));

    const atualizados: Array<{ sku: string; produtoId: number; fotoCapaNome: string; pecasAtualizadas: number }> = [];
    const semImagem: Array<{ sku: string; produtoId: number | null }> = [];
    const semPecaLocal: Array<{ sku: string }> = [];
    const erros: Array<{ sku: string; error: string }> = [];
    let totalPecasAtualizadas = 0;

    await processInBatches(skus, tamanhoLote, pausaMs, async (batch) => {
      const produtosByCode = await findBlingProductsByCodes(batch);
      const productIds = Array.from(new Set(
        Array.from(produtosByCode.values())
          .map((produto: any) => Number(produto?.id || 0))
          .filter(Boolean),
      ));
        const detalhesById = productIds.length
          ? await findBlingProductDetailsByIds(productIds, { batchSize: Math.min(3, productIds.length), pauseMs: 120 })
          : new Map<number, any>();

      const whereOr = batch.flatMap((sku) => [
        { idPeca: sku },
        { idPeca: { startsWith: `${sku}-` } },
      ]);
      const pecasLocais = whereOr.length
        ? await prisma.peca.findMany({
            where: { OR: whereOr },
            select: { id: true, idPeca: true },
          })
        : [];
      const pecasBySku = new Map<string, Array<{ id: number; idPeca: string }>>();
      for (const peca of pecasLocais) {
        const baseSku = getBaseSku(peca.idPeca);
        const current = pecasBySku.get(baseSku) || [];
        current.push({ id: Number(peca.id), idPeca: String(peca.idPeca) });
        pecasBySku.set(baseSku, current);
      }

      await mapWithConcurrency(batch, 1, async (sku) => {
        const pecasDoSku = pecasBySku.get(sku) || [];
        if (!pecasDoSku.length) {
          semPecaLocal.push({ sku });
          return null;
        }

        const produto = produtosByCode.get(sku);
        if (!produto) {
          erros.push({ sku, error: 'Produto nao encontrado no Bling' });
          return null;
        }

        const produtoId = Number(produto?.id || 0) || null;
        const detalhe = produtoId ? (detalhesById.get(produtoId) || null) : null;
        const imageUrl = resolveBlingCoverImageUrl(detalhe) || resolveBlingCoverImageUrl(produto);
        if (!detalhe && !imageUrl) {
          erros.push({ sku, error: 'Detalhe do produto nao retornado pelo Bling' });
          return null;
        }
        if (!imageUrl) {
          semImagem.push({ sku, produtoId });
          return null;
        }

        try {
          const downloaded = await downloadImageAsDataUrl(imageUrl);
          const fotoCapaNome = `${sku}_Capa.${downloaded.extension}`;
          const updated = await prisma.peca.updateMany({
            where: { id: { in: pecasDoSku.map((peca) => peca.id) } },
            data: {
              fotoCapaNome,
              fotoCapaArquivo: downloaded.dataUrl,
            },
          });

          totalPecasAtualizadas += Number(updated.count || 0);
          atualizados.push({
            sku,
            produtoId: Number(produtoId),
            fotoCapaNome,
            pecasAtualizadas: Number(updated.count || 0),
          });
        } catch (error: any) {
          erros.push({
            sku,
            error: error?.message || 'Falha ao atualizar a foto capa',
          });
        }

        return null;
      });
    });

    res.json({
      ok: true,
      totalProcessados: skus.length,
      totalAtualizados: atualizados.length,
      totalSemImagem: semImagem.length,
      totalSemPecaLocal: semPecaLocal.length,
      totalErros: erros.length,
      totalPecasAtualizadas,
      atualizados,
      semImagem,
      semPecaLocal,
      erros,
    });
  } catch (e) {
    next(e);
  }
});

blingRouter.get('/skus-da-moto', async (req, res, next) => {
  try {
    const motoId = Number(req.query.motoId);
    if (!motoId) return res.status(400).json({ error: 'Informe motoId' });

    const cfg = await getConfig();
    const escopo = cfg.auditoriaEscopo || 'full';

    // Busca SKUs base da moto
    const pecasDaMoto = await prisma.peca.findMany({
      where: { motoId },
      select: { idPeca: true },
      orderBy: { idPeca: 'asc' },
    });
    const skusDaMoto = new Set(pecasDaMoto.map((p: any) => getBaseSku(p.idPeca)).filter(Boolean));

    if (!skusDaMoto.size) return res.json({ ok: true, escopo, skus: [], total: 0 });

    // Filtra pelo escopo da auditoria
    const localEscopo = await loadAllLocalSkuResumo(escopo);
    const skusFiltrados = localEscopo.codigos.filter((codigo: string) => skusDaMoto.has(codigo));

    res.json({ ok: true, escopo, skus: skusFiltrados, total: skusFiltrados.length });
  } catch (e) {
    next(e);
  }
});

  blingRouter.post('/comparar-produtos', async (req, res, next) => {
    try {
      const { resultado, traceCodigos } = await runTraceSkuComparison(
        req.body?.codigos || req.body?.texto || req.body?.skus,
        req.body?.motoId,
      );

      if (!traceCodigos.length || !resultado) {
        return res.status(400).json({ error: 'Informe pelo menos um ID de peca / SKU ou selecione uma moto para comparar' });
      }
      res.json(buildManualComparisonResponse(resultado));
    } catch (e: any) {
      res.json(buildManualComparisonError('comparar-produtos', e));
    }
  });

blingRouter.post('/debug-status-produto', async (req, res, next) => {
  try {
    const codigo = getBaseSku(req.body?.codigo || req.body?.sku);
    if (!codigo) {
      return res.status(400).json({ error: 'Informe um codigo / SKU' });
    }

    const produtos = await findBlingProductsByCodes([codigo]);
    const produto = produtos.get(codigo);
    if (!produto?.id) {
      return res.status(404).json({ error: 'Produto nao encontrado no Bling', codigo });
    }

    const detalhes = await findBlingProductDetailsByIds([Number(produto.id)]);
    const detalhe = detalhes.get(Number(produto.id)) || null;
    const detranMeta = await resolveBlingDetranEtiqueta(produto, detalhe);
    const customFieldDebug = await debugProdutoCustomFieldRows(collectProdutoCustomFieldRows(detalhe, produto));
    const anuncioStatusData = await collectMercadoLivreStatusByProductIds([Number(produto.id)], true);
    const anuncioStatuses = anuncioStatusData.statuses;
    const produtoLojaLinks = await blingReq(`/produtos/lojas?pagina=1&limite=100&idProduto=${Number(produto.id)}`) as any;
    const lojaRows = normalizeApiArray(produtoLojaLinks?.data);
    const mercadoLivreLinkDirectMeta = resolveBlingMercadoLivreLink(produto, detalhe, lojaRows);
    const mercadoLivreLinkMeta = await resolveBlingMercadoLivreLinkWithFallback(produto, detalhe, lojaRows);
    const mercadoLivreItemCode = findFirstMercadoLivreItemCode(mercadoLivreLinkMeta.link)
      || findFirstMercadoLivreItemCode(mercadoLivreLinkDirectMeta.link)
      || lojaRows.map((row: any) => findFirstMercadoLivreItemCode(row)).find(Boolean)
      || findFirstMercadoLivreItemCode(detalhe)
      || findFirstMercadoLivreItemCode(produto);
    const mercadoLivrePermalinkFromApi = mercadoLivreItemCode
      ? await getMercadoLivreItemPermalink(mercadoLivreItemCode)
      : null;
    const mercadoLivreLinkRowsDebug = await Promise.all(lojaRows.map(async (row: any) => {
      const anuncioId = Number(
        row?.idAnuncio
        || row?.anuncio?.id
        || row?.item?.id
        || row?.vinculo?.id
        || row?.id
        || 0,
      );
      const lojaId = getProdutoLojaId(row);
      let anuncioDetail: any = null;

      if (anuncioId > 0 && lojaId > 0) {
        try {
          anuncioDetail = await getMercadoLivreAnuncioDetail(anuncioId, lojaId);
        } catch (error: any) {
          anuncioDetail = { error: error?.message || String(error) };
        }
      }

      const rowItemCode = findFirstMercadoLivreItemCode(row)
        || (anuncioDetail && !anuncioDetail.error ? findFirstMercadoLivreItemCode(anuncioDetail) : null);
      const permalinkFromItemApi = rowItemCode
        ? await getMercadoLivreItemPermalink(rowItemCode)
        : null;

      return {
        lojaId: lojaId || null,
        anuncioId: anuncioId || null,
        codigoLoja: String(row?.codigo || row?.codigoLoja || '').trim() || null,
        nomeLoja: String(row?.loja?.nome || row?.nomeLoja || '').trim() || null,
        isMercadoLivre: isLikelyMercadoLivreLink(row),
        directLinkFromRow: findFirstMercadoLivreLink(row),
        itemCodeFromRow: findFirstMercadoLivreItemCode(row),
        detailLinkFromAnuncio: anuncioDetail && !anuncioDetail.error ? findFirstMercadoLivreLink(anuncioDetail) : null,
        itemCodeFromAnuncio: anuncioDetail && !anuncioDetail.error ? findFirstMercadoLivreItemCode(anuncioDetail) : null,
        permalinkFromItemApi,
        anuncioDetail,
        raw: row,
      };
    }));
    const targetLojaIds = Array.from(new Set(
      lojaRows
        .map((row: any) => Number(row?.loja?.id || row?.idLoja || 0))
        .filter((id: number): id is number => Number.isFinite(id) && id > 0),
    ));
    const anunciosStoreWideDebug: Array<{
      lojaId: number;
      situacao: number;
      total: number;
      sample: Array<{ id: number | null; titulo: string | null; situacao: any }>;
      matchesByTitle: Array<{
        id: number | null;
        titulo: string | null;
        situacao: any;
        detalhe?: any;
      }>;
      error?: string | null;
    }> = [];

    for (const lojaId of targetLojaIds) {
      for (const situacao of MERCADO_LIVRE_SITUACOES) {
        try {
          const anuncios = await listMercadoLivreAnunciosByStoreSituation(lojaId, situacao);
          const matches = anuncios.filter((anuncio) => isLikelySameAnuncioTitle(produto.nome || '', String(anuncio?.titulo || '')));
          const detailedMatches = [];

          for (const anuncio of matches.slice(0, 5)) {
            let detalheAnuncio = null;
            const anuncioId = Number(anuncio?.id || 0);
            if (anuncioId) {
              try {
                detalheAnuncio = await getMercadoLivreAnuncioDetail(anuncioId, lojaId);
              } catch (detailError: any) {
                detalheAnuncio = { error: detailError?.message || String(detailError) };
              }
            }

            detailedMatches.push({
              id: anuncioId || null,
              titulo: String(anuncio?.titulo || '') || null,
              situacao: anuncio?.situacao ?? null,
              detalhe: detalheAnuncio,
            });
          }

          anunciosStoreWideDebug.push({
            lojaId,
            situacao,
            total: anuncios.length,
            sample: anuncios.slice(0, 5).map((anuncio) => ({
              id: Number(anuncio?.id) || null,
              titulo: String(anuncio?.titulo || '') || null,
              situacao: anuncio?.situacao ?? null,
            })),
            matchesByTitle: detailedMatches,
            error: null,
          });
        } catch (e: any) {
          anunciosStoreWideDebug.push({
            lojaId,
            situacao,
            total: -1,
            sample: [],
            matchesByTitle: [],
            error: e?.message || String(e),
          });
        }

        await sleep(120);
      }
    }
    const candidates = Array.from(new Set(
      collectMercadoLivreTexts(detalhe)
        .map((text) => String(text || '').trim())
        .filter(Boolean),
    ));
    const flattenedText = extractSearchableText(detalhe);
    const sections = collectMercadoLivreDebugSections(detalhe).slice(0, 40);

    res.json({
      ok: true,
      codigo,
      produtoId: Number(produto.id),
      nome: produto.nome || null,
      estoqueBling: toNumber(produto?.estoque?.saldoVirtualTotal ?? produto?.estoque?.saldo ?? 0),
      mercadoLivreLink: mercadoLivreLinkMeta.link,
      mercadoLivreLinkResolved: mercadoLivreLinkMeta.resolved,
      mercadoLivreLinkDirect: mercadoLivreLinkDirectMeta.link,
      mercadoLivreLinkDirectResolved: mercadoLivreLinkDirectMeta.resolved,
      mercadoLivreItemCode,
      mercadoLivrePermalinkFromApi,
      mercadoLivreLinkRowsDebug,
      detranEtiqueta: detranMeta.etiqueta,
      detranResolved: detranMeta.resolved,
      detranFieldIds: detranMeta.fieldIds,
      detranCustomFields: customFieldDebug.rows.map((row) => ({
        idCampoCustomizado: row.idCampoCustomizado,
        valor: row.valor,
      })),
      detranFieldDebug: customFieldDebug.fieldDebug,
      detranModuleFields: customFieldDebug.moduleDetranFields,
      detranModuleError: customFieldDebug.moduleDetranError,
      detalheCamposCustomizadosRaw: detalhe?.camposCustomizados ?? null,
      produtoCamposCustomizadosRaw: produto?.camposCustomizados ?? null,
      produtoLojaLinks: lojaRows,
      statusAnunciosApi: anuncioStatuses.get(Number(produto.id)) || null,
      anunciosApiDebug: anuncioStatusData.debugByProductId.get(Number(produto.id)) || null,
      anunciosStoreWideDebug,
      statusResolvido: resolveMercadoLivreStatus(detalhe),
      candidates: candidates.slice(0, 50),
      hasMlMarkerInFlatText: hasMercadoLivreMarker(flattenedText),
      flatTextExcerpt: flattenedText.slice(0, 4000),
      mlSections: sections,
    });
  } catch (e) {
    next(e);
  }
});

blingRouter.post('/comparar-produtos-csv', async (req, res, next) => {
  try {
    const linhas = Array.isArray(req.body?.linhas) ? req.body.linhas : [];
    const escopoAnb = String(req.body?.escopoAnb || 'full');
    const escopoArquivo = String(req.body?.escopoArquivo || 'full');

    if (!linhas.length) {
      return res.status(400).json({ error: 'Envie um CSV com pelo menos uma linha valida' });
    }

    const pecas = await prisma.peca.findMany({
      select: {
        idPeca: true,
        descricao: true,
        disponivel: true,
        emPrejuizo: true,
        moto: { select: { marca: true, modelo: true } },
      },
      orderBy: { idPeca: 'asc' },
    });

    const localMap = new Map<string, any>();
    for (const peca of pecas) {
      const baseSku = getBaseSku(peca.idPeca);
      if (!baseSku) continue;

      const current = localMap.get(baseSku) || {
        sku: baseSku,
        qtdTotalAnb: 0,
        qtdDisponivelAnb: 0,
        qtdVendidasAnb: 0,
        descricaoAnb: null,
        moto: null,
      };

      current.qtdTotalAnb += 1;
      current.qtdDisponivelAnb += peca.disponivel && !peca.emPrejuizo ? 1 : 0;
      current.qtdVendidasAnb += !peca.disponivel && !peca.emPrejuizo ? 1 : 0;
      if (!current.descricaoAnb) current.descricaoAnb = peca.descricao || null;
      if (!current.moto && peca.moto) current.moto = `${peca.moto.marca} ${peca.moto.modelo}`;

      localMap.set(baseSku, current);
    }

    const arquivoMap = new Map<string, any>();
    for (const linha of linhas) {
      const baseSku = getBaseSku(linha?.codigo);
      if (!baseSku) continue;

      const current = arquivoMap.get(baseSku) || {
        sku: baseSku,
        estoqueArquivo: 0,
        descricaoArquivo: null,
        situacaoArquivo: null,
        precoArquivo: null,
      };

      current.estoqueArquivo = roundMoney(current.estoqueArquivo + toNumber(linha?.estoque, 0));
      if (!current.descricaoArquivo && linha?.descricao) current.descricaoArquivo = String(linha.descricao).trim();
      if (!current.situacaoArquivo && linha?.situacao) current.situacaoArquivo = String(linha.situacao).trim();
      if (current.precoArquivo === null && linha?.preco !== undefined && linha?.preco !== null && String(linha.preco).trim() !== '') {
        current.precoArquivo = roundMoney(toNumber(linha.preco, 0));
      }

      arquivoMap.set(baseSku, current);
    }

    const filtraAnb = (item: any) => {
      if (escopoAnb === 'com_estoque') return item.qtdDisponivelAnb > 0;
      if (escopoAnb === 'sem_estoque') return item.qtdDisponivelAnb === 0;
      return true;
    };

    const filtraArquivo = (item: any) => {
      if (escopoArquivo === 'estoque_maior_zero') return item.estoqueArquivo > 0;
      if (escopoArquivo === 'estoque_igual_zero') return item.estoqueArquivo === 0;
      return true;
    };

    const skusAnb = Array.from(localMap.entries())
      .filter(([, item]) => filtraAnb(item))
      .map(([sku]) => sku);
    const skusArquivo = Array.from(arquivoMap.entries())
      .filter(([, item]) => filtraArquivo(item))
      .map(([sku]) => sku);
    const consultados = Array.from(new Set([...skusAnb, ...skusArquivo])).sort((a, b) =>
      a.localeCompare(b, 'pt-BR', { numeric: true }),
    );

    const divergencias = consultados.flatMap((sku) => {
      const local = localMap.get(sku) || {
        sku,
        qtdTotalAnb: 0,
        qtdDisponivelAnb: 0,
        qtdVendidasAnb: 0,
        descricaoAnb: null,
        moto: null,
      };
      const arquivo = arquivoMap.get(sku) || {
        sku,
        estoqueArquivo: 0,
        descricaoArquivo: null,
        situacaoArquivo: null,
        precoArquivo: null,
      };
      const existeNoAnbFiltrado = skusAnb.includes(sku);
      const existeNoArquivoFiltrado = skusArquivo.includes(sku);

      if (existeNoAnbFiltrado && !existeNoArquivoFiltrado) {
        return [{
          sku,
          tipo: 'nao_encontrado_csv',
          titulo: 'Nao encontrado no CSV filtrado',
          detalhe: 'Esse SKU aparece no recorte atual do ANB, mas nao apareceu no CSV do Bling dentro do filtro selecionado.',
          estoqueAnb: local.qtdDisponivelAnb,
          estoqueArquivo: arquivo.estoqueArquivo || 0,
          qtdTotalAnb: local.qtdTotalAnb,
          qtdVendidasAnb: local.qtdVendidasAnb,
          descricaoAnb: local.descricaoAnb,
          descricaoArquivo: arquivo.descricaoArquivo,
          moto: local.moto,
          situacaoArquivo: arquivo.situacaoArquivo,
          precoArquivo: arquivo.precoArquivo,
        }];
      }

      if (!existeNoAnbFiltrado && existeNoArquivoFiltrado) {
        return [{
          sku,
          tipo: 'nao_encontrado_anb',
          titulo: 'Nao encontrado no ANB filtrado',
          detalhe: 'Esse SKU aparece no CSV do Bling dentro do filtro selecionado, mas nao foi encontrado no recorte atual do ANB.',
          estoqueAnb: local.qtdDisponivelAnb,
          estoqueArquivo: arquivo.estoqueArquivo,
          qtdTotalAnb: local.qtdTotalAnb,
          qtdVendidasAnb: local.qtdVendidasAnb,
          descricaoAnb: local.descricaoAnb,
          descricaoArquivo: arquivo.descricaoArquivo,
          moto: local.moto,
          situacaoArquivo: arquivo.situacaoArquivo,
          precoArquivo: arquivo.precoArquivo,
        }];
      }

      if (local.qtdDisponivelAnb > arquivo.estoqueArquivo) {
        return [{
          sku,
          tipo: 'estoque_anb_maior',
          titulo: 'Estoque ANB maior que CSV',
          detalhe: 'O ANB mostra mais pecas disponiveis que o estoque encontrado no CSV do Bling.',
          estoqueAnb: local.qtdDisponivelAnb,
          estoqueArquivo: arquivo.estoqueArquivo,
          qtdTotalAnb: local.qtdTotalAnb,
          qtdVendidasAnb: local.qtdVendidasAnb,
          descricaoAnb: local.descricaoAnb,
          descricaoArquivo: arquivo.descricaoArquivo,
          moto: local.moto,
          situacaoArquivo: arquivo.situacaoArquivo,
          precoArquivo: arquivo.precoArquivo,
        }];
      }

      if (local.qtdDisponivelAnb < arquivo.estoqueArquivo) {
        return [{
          sku,
          tipo: 'estoque_csv_maior',
          titulo: 'Estoque CSV maior que ANB',
          detalhe: 'O CSV do Bling mostra mais saldo que a quantidade disponivel no ANB.',
          estoqueAnb: local.qtdDisponivelAnb,
          estoqueArquivo: arquivo.estoqueArquivo,
          qtdTotalAnb: local.qtdTotalAnb,
          qtdVendidasAnb: local.qtdVendidasAnb,
          descricaoAnb: local.descricaoAnb,
          descricaoArquivo: arquivo.descricaoArquivo,
          moto: local.moto,
          situacaoArquivo: arquivo.situacaoArquivo,
          precoArquivo: arquivo.precoArquivo,
        }];
      }

      return [];
    });

    res.json({
      ok: true,
      totalConsultados: consultados.length,
      totalDivergencias: divergencias.length,
      totalSemDivergencia: consultados.length - divergencias.length,
      totalAnbFiltrados: skusAnb.length,
      totalArquivoFiltrados: skusArquivo.length,
      divergencias,
    });
  } catch (e) {
    next(e);
  }
});

// Calculo do Relatorio de Vendas (pedidos agrupados com itens e valores). Usado pela rota e por Financeiro > Pendente Recebimento.
export async function montarRelatorioVendas(q: { dataDe?: any; dataAte?: any; pedido?: any; idPeca?: any; skipNomeCliente?: any; pedidosExatos?: string[] }) {
    const dataDe = String(q?.dataDe || '').trim();
    const dataAte = String(q?.dataAte || '').trim();
    const pedido = String(q?.pedido || '').trim();
    const idPeca = String(q?.idPeca || '').trim().toUpperCase();

    const andFilters: any[] = [
      { dataVenda: { not: null } },
      { blingPedidoNum: { not: null } },
      { disponivel: false },
      { emPrejuizo: false },
    ];

    // dataVenda e gravada como dia-calendario em UTC (new Date('YYYY-MM-DD') = meia-noite UTC),
    // entao o filtro usa limites de dia em UTC — nao no fuso de SP — senao a venda do proprio
    // dia (00:00Z) cai antes da janela de SP (03:00Z) e some do relatorio.
    if (dataDe) andFilters.push({ dataVenda: { gte: new Date(`${dataDe}T00:00:00.000Z`) } });
    if (dataAte) andFilters.push({ dataVenda: { lte: new Date(`${dataAte}T23:59:59.999Z`) } });
    if (pedido) {
      andFilters.push({
        blingPedidoNum: {
          contains: pedido,
          mode: 'insensitive',
        },
      });
    }
    if (idPeca) {
      andFilters.push({
        idPeca: {
          contains: idPeca,
          mode: 'insensitive',
        },
      });
    }
    if (Array.isArray(q?.pedidosExatos) && q.pedidosExatos.length) {
      andFilters.push({ blingPedidoNum: { in: q.pedidosExatos } });
    }

    const pecas = await (prisma as any).peca.findMany({
      where: { AND: andFilters },
      select: {
        id: true,
        idPeca: true,
        descricao: true,
        precoML: true,
        valorTaxas: true,
        valorFrete: true,
        valorLiq: true,
        dataVenda: true,
        blingPedidoId: true,
        blingPedidoNum: true,
        sucata: true,
        moto: {
          select: {
            id: true,
            marca: true,
            modelo: true,
          },
        },
      },
      orderBy: [
        { dataVenda: 'desc' },
        { blingPedidoNum: 'desc' },
        { idPeca: 'asc' },
      ],
    });

    // Busca nomes de clientes no Bling para cada pedido único que tem blingPedidoId
    // Só faz isso quando explicitamente solicitado (não no dashboard)
    const skipNomeCliente = q?.skipNomeCliente === true || q?.skipNomeCliente === 'true';
    const pedidoIdSet = new Set<string>();
    if (!skipNomeCliente) {
      for (const peca of pecas) {
        if (peca.blingPedidoId) pedidoIdSet.add(String(peca.blingPedidoId));
      }
    }
    const nomeClienteMap = new Map<string, string>();
    for (const pedidoId of pedidoIdSet) {
      try {
        // banco local primeiro (e passa a guardar o pedido, o que tambem permite mostrar o canal); so vai ao Bling se nao der
        const detalhe = await obterDetalhePedidoCache(pedidoId) as any;
        const nome = String(detalhe?.data?.contato?.nome || '').trim();
        if (nome) nomeClienteMap.set(pedidoId, nome);
      } catch { /* ignora falha individual */ }
    }

    const pedidosMap = new Map<string, any>();
    const totaisGerais = {
      totalPedidos: 0,
      totalItens: 0,
      precoML: 0,
      valorTaxas: 0,
      valorFrete: 0,
      valorLiq: 0,
    };
    // Sucata: varias pecas (chassis) podem representar 1 unica venda do pedido "SUCATA" —
    // conta e aparece como 1 item consolidado por pedido em vez de 1 por chassi selecionado.
    const sucataItemPorPedido = new Map<string, any>();

    for (const peca of pecas) {
      const pedidoNum = String(peca.blingPedidoNum || '').trim();
      if (!pedidoNum) continue;

      const item = {
        id: peca.id,
        idPeca: peca.idPeca,
        descricao: peca.descricao,
        dataVenda: formatDateOnly(peca.dataVenda),
        pedidoId: peca.blingPedidoId ? String(peca.blingPedidoId) : null,
        pedidoNum,
        motoId: peca.moto?.id ?? null,
        moto: peca.moto ? `${peca.moto.marca} ${peca.moto.modelo}` : null,
        precoML: roundMoney(toNumber(peca.precoML)),
        valorTaxas: roundMoney(toNumber(peca.valorTaxas)),
        valorFrete: roundMoney(toNumber(peca.valorFrete)),
        valorLiq: roundMoney(toNumber(peca.valorLiq)),
        // Brinde = peca vendida com tudo zerado dentro do pedido: aparece na lista, mas nao conta como item vendido.
        brinde: roundMoney(toNumber(peca.precoML)) === 0 && !(peca as any).sucata,
        sucata: Boolean((peca as any).sucata),
      };

      if (!pedidosMap.has(pedidoNum)) {
        const pedidoId = item.pedidoId;
        const nomeCliente = pedidoId ? (nomeClienteMap.get(pedidoId) || null) : null;
        pedidosMap.set(pedidoNum, {
          pedidoNum,
          pedidoId: item.pedidoId,
          nomeCliente,
          dataVenda: item.dataVenda,
          quantidadeItens: 0,
          subtotalPrecoML: 0,
          subtotalTaxas: 0,
          subtotalFrete: 0,
          subtotalValorLiq: 0,
          itens: [],
        });
      }

      const pedidoGroup = pedidosMap.get(pedidoNum);
      const ehSucata = Boolean((peca as any).sucata);

      if (ehSucata) {
        const itemExistente = sucataItemPorPedido.get(pedidoNum);
        if (itemExistente) {
          itemExistente.idPeca = `${itemExistente.idPeca}, ${item.idPeca}`;
          itemExistente.precoML = roundMoney(itemExistente.precoML + item.precoML);
          itemExistente.valorTaxas = roundMoney(itemExistente.valorTaxas + item.valorTaxas);
          itemExistente.valorFrete = roundMoney(itemExistente.valorFrete + item.valorFrete);
          itemExistente.valorLiq = roundMoney(itemExistente.valorLiq + item.valorLiq);
        } else {
          sucataItemPorPedido.set(pedidoNum, item);
          pedidoGroup.itens.push(item);
          pedidoGroup.quantidadeItens += 1;
          totaisGerais.totalItens += 1;
        }
      } else {
        pedidoGroup.itens.push(item);
        if (!item.brinde) {
          pedidoGroup.quantidadeItens += 1;
          totaisGerais.totalItens += 1;
        }
      }

      pedidoGroup.subtotalPrecoML = roundMoney(pedidoGroup.subtotalPrecoML + item.precoML);
      pedidoGroup.subtotalTaxas = roundMoney(pedidoGroup.subtotalTaxas + item.valorTaxas);
      pedidoGroup.subtotalFrete = roundMoney(pedidoGroup.subtotalFrete + item.valorFrete);
      pedidoGroup.subtotalValorLiq = roundMoney(pedidoGroup.subtotalValorLiq + item.valorLiq);

      totaisGerais.precoML = roundMoney(totaisGerais.precoML + item.precoML);
      totaisGerais.valorTaxas = roundMoney(totaisGerais.valorTaxas + item.valorTaxas);
      totaisGerais.valorFrete = roundMoney(totaisGerais.valorFrete + item.valorFrete);
      totaisGerais.valorLiq = roundMoney(totaisGerais.valorLiq + item.valorLiq);
    }

    const pedidos = Array.from(pedidosMap.values())
      .map((pedidoGroup) => ({
        ...pedidoGroup,
        itens: pedidoGroup.itens.sort((a: any, b: any) => a.idPeca.localeCompare(b.idPeca)),
      }))
      .sort((a, b) => {
        const dateDiff = new Date(b.dataVenda || 0).getTime() - new Date(a.dataVenda || 0).getTime();
        if (dateDiff) return dateDiff;
        return String(b.pedidoNum).localeCompare(String(a.pedidoNum), 'pt-BR', { numeric: true });
      });

    totaisGerais.totalPedidos = pedidos.length;

    // Canal de venda de cada pedido (etiqueta do marketplace na tela)
    const canalPorPedido = await canaisDosPedidos(pedidos.map((p: any) => p.pedidoId).filter(Boolean));
    for (const p of pedidos as any[]) (p as any).canal = canalPorPedido.get(String(p.pedidoId)) || null;

    return {
      filtros: {
        dataDe,
        dataAte,
        pedido,
        idPeca,
      },
      totaisGerais,
      pedidos,
    };
}

blingRouter.get('/relatorio-vendas', async (req, res, next) => {
  try {
    res.json({ ok: true, ...(await montarRelatorioVendas(req.query as any)) });
  } catch (e) {
    next(e);
  }
});

// POST /bling/ajustar-valores-pedido — ajusta valor da venda, taxa (R$ ou %) e/ou frete do pedido, rateando entre as pecas pelo Preco ML
blingRouter.post('/ajustar-valores-pedido', async (req, res, next) => {
  try {
    const { pedidoNum, valorVenda, freteAtualizado, valorAdicional, taxaValor, taxaPct } = req.body;
    if (!pedidoNum) return res.status(400).json({ error: 'pedidoNum obrigatorio' });

    const informado = (v: any) => v !== undefined && v !== null && v !== '';
    for (const v of [valorVenda, freteAtualizado, valorAdicional, taxaValor, taxaPct]) {
      if (informado(v) && !(Number.isFinite(Number(v)) && Number(v) >= 0)) {
        return res.status(400).json({ error: 'Valor invalido: use numeros maiores ou iguais a zero' });
      }
    }
    const ajustaFrete = informado(freteAtualizado) || informado(valorAdicional);
    const ajustaTaxa = informado(taxaValor) || informado(taxaPct);
    const ajustaVenda = informado(valorVenda);
    if (!ajustaVenda && !ajustaFrete && !ajustaTaxa) return res.status(400).json({ error: 'Informe o valor da venda, a taxa ou o frete' });

    // Busca todas as peças do pedido
    const pecas = await prisma.peca.findMany({
      where: {
        blingPedidoNum: { equals: String(pedidoNum), mode: 'insensitive' },
        disponivel: false,
        emPrejuizo: false,
        precoML: { gt: 0 }, // brinde (valores zerados) nao recebe taxa nem frete
      },
      select: { id: true, precoML: true, valorTaxas: true, valorFrete: true, valorLiq: true },
      orderBy: { id: 'asc' },
    });

    if (!pecas.length) return res.status(404).json({ error: 'Nenhuma peca encontrada para este pedido' });

    const totalPrecoML = roundMoney(pecas.reduce((s, p) => s + roundMoney(toNumber(p.precoML)), 0));
    const freteTotalAtual = roundMoney(pecas.reduce((s, p) => s + roundMoney(toNumber(p.valorFrete)), 0));
    const taxaTotalAtual = roundMoney(pecas.reduce((s, p) => s + roundMoney(toNumber(p.valorTaxas)), 0));

    const novoTotalVenda = ajustaVenda ? roundMoney(Number(valorVenda)) : totalPrecoML;
    if (ajustaVenda && novoTotalVenda <= 0) return res.status(400).json({ error: 'O valor da venda deve ser maior que zero' });

    const novoFreteTotal = !ajustaFrete ? freteTotalAtual
      : informado(freteAtualizado) ? roundMoney(Number(freteAtualizado))
      : roundMoney(freteTotalAtual + Number(valorAdicional));

    const novaTaxaTotal = !ajustaTaxa ? taxaTotalAtual
      : informado(taxaValor) ? roundMoney(Number(taxaValor))
      : roundMoney(novoTotalVenda * Number(taxaPct) / 100);

    if (novaTaxaTotal > novoTotalVenda) {
      return res.status(400).json({ error: 'A taxa nao pode ser maior que o valor da venda' });
    }

    // Rateio proporcional ao Preco ML (mesmo algoritmo da importação); a ultima peça absorve o arredondamento
    const ratear = (total: number) => {
      let distribuido = 0;
      return pecas.map((peca, i) => {
        const parte = i === pecas.length - 1
          ? roundMoney(total - distribuido)
          : roundMoney((roundMoney(toNumber(peca.precoML)) / totalPrecoML) * total);
        distribuido = roundMoney(distribuido + parte);
        return parte;
      });
    };
    // O que nao foi informado fica exatamente como esta em cada peça
    const fretes = ajustaFrete ? ratear(novoFreteTotal) : pecas.map((p) => roundMoney(toNumber(p.valorFrete)));
    const taxas = ajustaTaxa ? ratear(novaTaxaTotal) : pecas.map((p) => roundMoney(toNumber(p.valorTaxas)));

    const precos = ajustaVenda ? ratear(novoTotalVenda) : pecas.map((p) => roundMoney(toNumber(p.precoML)));
    if (precos.some((v) => v <= 0)) return res.status(400).json({ error: 'Valor da venda muito baixo para ratear entre os itens' });

    const updates = pecas.map((peca, i) => ({
      id: peca.id,
      precoML: precos[i],
      valorFrete: fretes[i],
      valorTaxas: taxas[i],
      valorLiq: roundMoney(precos[i] - fretes[i] - taxas[i]),
    }));

    // Aplica atualizações
    await prisma.$transaction(updates.map((upd) => prisma.peca.update({
      where: { id: upd.id },
      data: { precoML: upd.precoML, valorFrete: upd.valorFrete, valorTaxas: upd.valorTaxas, valorLiq: upd.valorLiq },
    })));

    res.json({
      ok: true,
      pedidoNum,
      vendaTotalAnterior: totalPrecoML,
      vendaTotalNova: novoTotalVenda,
      freteTotalAnterior: freteTotalAtual,
      freteTotalNovo: novoFreteTotal,
      taxaTotalAnterior: taxaTotalAtual,
      taxaTotalNova: novaTaxaTotal,
      pecasAtualizadas: updates.length,
      itens: updates,
    });
  } catch (e) {
    next(e);
  }
});

// POST /bling/devolucao-parcial { pedidoNum, pecaIds, nfDevolucao? } — devolve so alguns itens do pedido (que segue no Bling).
// Mesmo fluxo do cancelamento importado com nota: venda estornada, peca em Pendencias > Devolucoes (Em revisao) e estoque do Bling equalizado.
blingRouter.post('/devolucao-parcial', async (req, res, next) => {
  try {
    const pedidoNum = String(req.body?.pedidoNum || '').trim();
    const ids: number[] = Array.from(new Set<number>((Array.isArray(req.body?.pecaIds) ? req.body.pecaIds : []).map((x: any) => Number(x)).filter((x: number) => Number.isInteger(x) && x > 0)));
    const nfDevolucao = String(req.body?.nfDevolucao || '').trim().slice(0, 40) || null;
    if (!pedidoNum || !ids.length) return res.status(400).json({ error: 'Informe o pedido e ao menos um item' });

    const validas = await prisma.peca.findMany({
      where: {
        id: { in: ids }, blingPedidoNum: { equals: pedidoNum, mode: 'insensitive' },
        disponivel: false, emPrejuizo: false, precoML: { gt: 0 }, sucata: false,
      } as any,
      select: { id: true },
    });
    if (validas.length !== ids.length) {
      return res.status(400).json({ error: 'Algum item selecionado nao esta mais como venda deste pedido. Atualize o relatorio e tente de novo.' });
    }

    const defaults = getProdutoDefaults(await getConfig());
    const result = await cancelarVendaComDevolucaoEtiqueta(ids, {
      observacoes: `Devolucao parcial do pedido ${pedidoNum} (Relatorio de Vendas).`,
      enviarParaRevisao: true,
      devolucaoParcial: { nfDevolucao },
      resolveFinancials: (peca) => {
        const financials = calculateFinancials(toNumber(peca.precoML), defaults.fretePadrao, defaults.taxaPadraoPct);
        return { valorFrete: defaults.fretePadrao, valorTaxas: financials.taxaValor, valorLiq: financials.valorLiq };
      },
    });

    let avisoBling: string | null = null;
    let ajusteBling: string | null = null;
    try {
      const rev = await (await import('../lib/pecas-revisao')).processarSaidaBling(ids);
      ajusteBling = rev.ajustes.map((a) => a.texto).join(' | ') || null;
      if (rev.erros.length) avisoBling = `Estoque do Bling nao foi atualizado (tente de novo em Pendencias > Devolucoes): ${rev.erros.join(' | ')}`;
    } catch (e: any) {
      avisoBling = `Estoque do Bling nao foi atualizado: ${e?.message || e}`;
    }

    try { await agendarVerificacaoPosCancelamento(ids); } catch (e: any) { console.error('[devolucao-parcial] nao foi possivel agendar a verificacao:', e?.message || e); }

    res.json({ ok: true, ids, devolucoesCriadas: result.devolucoesCriadas, etiquetasPendentes: result.etiquetasPendentes, avisoBling, ajusteBling });
  } catch (e) {
    next(e);
  }
});

type SeparacaoPedidoRaw = {
  pedidoId: number;
  pedidoNum: string;
  dataVenda: string;
  statusLabel: string;
  nomeCliente: string | null;
  transportador: string | null;
  enderecoEntrega: string | null;
  observacoesInternas: string | null;
  itens: Array<{
    lineKey: string;
    produtoId: number | null;
    skuBling: string;
    idBling: string;
    baseSku: string;
    descricao: string;
    quantidade: number;
    trocaDe?: string | null;
  }>;
};

// Troca de SKU no relatorio de separacao: o pedido (e a nota/ML/Bling) continua com o SKU vendido, mas o relatorio e o PDF
// mostram o SKU que de fato vai ser enviado. Nao mexe em estoque nem no pedido do Bling.
let tabelaSeparacaoTrocaPronta = false;
async function garantirTabelaSeparacaoTroca() {
  if (tabelaSeparacaoTrocaPronta) return;
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "SeparacaoTroca" (
    "pedidoId" BIGINT NOT NULL,
    "skuOriginal" TEXT NOT NULL,
    "skuEnvio" TEXT NOT NULL,
    "criadoEm" TIMESTAMP(3) NOT NULL DEFAULT now(),
    PRIMARY KEY ("pedidoId","skuOriginal")
  )`);
  tabelaSeparacaoTrocaPronta = true;
}

async function carregarTrocasSeparacao(pedidoIds: number[]): Promise<Map<string, string>> {
  const mapa = new Map<string, string>();
  if (!pedidoIds.length) return mapa;
  try {
    await garantirTabelaSeparacaoTroca();
    const rows = await prisma.$queryRawUnsafe<Array<{ pedidoId: string; skuOriginal: string; skuEnvio: string }>>(
      `SELECT "pedidoId"::text AS "pedidoId", "skuOriginal", "skuEnvio" FROM "SeparacaoTroca" WHERE "pedidoId" = ANY($1::bigint[])`,
      pedidoIds.map(String),
    );
    for (const r of rows) mapa.set(`${r.pedidoId}|${getBaseSku(r.skuOriginal)}`, getBaseSku(r.skuEnvio));
  } catch (e: any) { console.error('[separacao-troca] leitura falhou:', e?.message || e); }
  return mapa;
}

// Detalhe do pedido (GET /pedidos/vendas/:id) guardado em memoria: a LISTAGEM de pedidos (que ja precisa do nome do cliente)
// o grava, e o RELATORIO de separacao o reaproveita em vez de chamar o Bling de novo. So volta ao Bling o pedido que
// nao estiver no cache (ou venceu). Limite de entradas pra nao crescer sem fim.
const PEDIDO_DETALHE_CACHE_TTL_MS = 30 * 60 * 1000;
const PEDIDO_DETALHE_CACHE_MAX = 600;
const pedidoDetalheCache = new Map<string, { expiraEm: number; detalhe: any }>();

async function obterDetalhePedidoCache(pedidoId: string | number, opts: { forceRefresh?: boolean } = {}): Promise<any> {
  const chave = String(pedidoId);
  const hit = pedidoDetalheCache.get(chave);
  if (!opts.forceRefresh && hit && hit.expiraEm > Date.now()) return hit.detalhe;
  // 1) banco local (pedido ja sincronizado: Pedidos/Clientes); 2) se ainda nao esta la, le no Bling e passa a guardar localmente
  let detalhe: any = null;
  if (!opts.forceRefresh) {
    try {
      const pedidosLib = await import('../lib/bling-pedidos');
      let local = await pedidosLib.lerDetalheLocal(chave);
      if (!local) { await pedidosLib.sincronizarPedido(chave); local = await pedidosLib.lerDetalheLocal(chave); }
      if (local) detalhe = { data: local };
    } catch { /* banco local indisponivel: cai no Bling */ }
  }
  if (!detalhe) detalhe = await blingReq(`/pedidos/vendas/${chave}`) as any;
  if (detalhe?.data) {
    if (pedidoDetalheCache.size >= PEDIDO_DETALHE_CACHE_MAX) {
      const maisAntiga = pedidoDetalheCache.keys().next().value;
      if (maisAntiga !== undefined) pedidoDetalheCache.delete(maisAntiga);
    }
    pedidoDetalheCache.set(chave, { expiraEm: Date.now() + PEDIDO_DETALHE_CACHE_TTL_MS, detalhe });
  }
  return detalhe;
}

// Aquece os caches de PRODUTO (busca por codigo + detalhe) dos itens dos pedidos listados, com validade maior que a padrao
// (2 min), pra o relatorio nao precisar varrer o catalogo do Bling na hora. Tem orcamento de tempo: o que nao der, o relatorio
// busca na hora.
const PRODUTO_PREAQUECIDO_TTL_MS = 30 * 60 * 1000;
async function preaquecerProdutosDoRelatorio(pedidoIds: Array<string | number>, orcamentoMs = 60_000) {
  const limite = Date.now() + orcamentoMs;
  const codigos = new Set<string>();
  const idsProduto = new Set<number>();
  for (const pid of pedidoIds) {
    const det = pedidoDetalheCache.get(String(pid));
    for (const item of (det?.detalhe?.data?.itens || [])) {
      const cod = getBaseSku(String(item?.produto?.codigo || item?.codigo || item?.sku || '').trim().toUpperCase());
      if (cod) codigos.add(cod);
      if (item?.produto?.id) idsProduto.add(Number(item.produto.id));
    }
  }
  try {
    if (codigos.size && Date.now() < limite) {
      const achados = await findBlingProductsByCodes(Array.from(codigos));
      achados.forEach((produto: any, codigo: string) => {
        const c = blingProductByCodeCache.get(codigo);
        if (c) c.expiresAt = Date.now() + PRODUTO_PREAQUECIDO_TTL_MS;
        if (produto?.id) idsProduto.add(Number(produto.id));
      });
    }
    for (const id of Array.from(idsProduto)) {
      if (Date.now() >= limite) break;
      await fetchBlingProductDetailById(id);
      const c = blingProductDetailCache.get(id);
      if (c) c.expiresAt = Date.now() + PRODUTO_PREAQUECIDO_TTL_MS;
    }
  } catch { /* pre-aquecimento e' so otimizacao: se falhar, o relatorio busca na hora */ }
}

// Canal de venda (Mercado Livre, Shopee, Magalu, Manual...) de cada pedido, lido do banco local de pedidos.
async function canaisDosPedidos(pedidoIds: Array<number | string>): Promise<Map<string, string>> {
  const mapa = new Map<string, string>();
  const ids = Array.from(new Set(pedidoIds.map((x) => String(x || '').trim()).filter((x) => /^\d+$/.test(x))));
  if (!ids.length) return mapa;
  try {
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string; canal: string | null }>>(`SELECT "id"::text AS id, "canal" FROM "BlingPedido" WHERE "id" = ANY($1::bigint[])`, ids);
    for (const r of rows) if (r.canal) mapa.set(String(r.id), String(r.canal));
  } catch { /* tabela local ainda nao criada: sem etiqueta de canal */ }
  return mapa;
}

async function buildRelatorioSeparacaoFromPedidoIds(
  pedidoIds: number[],
  options: {
    onlyOpen?: boolean;
    pedidosMetaById?: Map<number, any>;
    sortDirection?: 'asc' | 'desc';
    filtros: {
      dataInicio: string;
      dataFim: string;
      status: string;
    };
  },
) {
  const pedidoIdsUnicos = Array.from(new Set(
    pedidoIds
      .map((pedidoId) => Number(pedidoId || 0))
      .filter(Boolean),
  ));
  const pedidosRaw: SeparacaoPedidoRaw[] = [];
  const codigosSeparacao = new Set<string>();
  const consumirDevolvidos = await carregarItensDevolvidos();
  const trocasSeparacao = await carregarTrocasSeparacao(pedidoIdsUnicos);

  for (const pedidoId of pedidoIdsUnicos) {
    const detalhe = await obterDetalhePedidoCache(pedidoId) as any;
    const pedido = detalhe?.data || {};
    const pedidoMeta = options.pedidosMetaById?.get(pedidoId) || null;
    const situacaoDetalhe = classifyOrderSituation(pedido);
    const situacao = options.onlyOpen
      ? resolveSituacaoPedidoAberto(pedidoMeta?.situacao, situacaoDetalhe)
      : (situacaoDetalhe || pedidoMeta?.situacao || null);

    if (options.onlyOpen && !isSituacaoEmAberto(situacao)) continue;

    const statusLabel = situacao?.label || pedidoMeta?.situacao?.label || situacaoDetalhe?.label || 'Sem situacao';
    const pedidoNum = String(pedido?.numero || pedidoId || '').trim();
    const dataVenda = String(pedido?.data || '').split('T')[0] || '';
    const nomeCliente = String(pedido?.contato?.nome || '').trim() || null;
    const transportador = resolvePedidoTransportadorNome(pedido);
    const enderecoEntrega = resolvePedidoEnderecoEntregaLinha(pedido);
    const observacoesInternas = String(pedido?.observacoesInternas || '').trim() || null;

    const itens = (pedido?.itens || [])
      .map((item: any, lineIndex: number) => {
        const skuBling = String(item?.produto?.codigo || item?.codigo || item?.sku || '').trim().toUpperCase();
        const idBling = item?.produto?.id ? `BL${String(item.produto.id).padStart(8, '0')}` : '';
        const baseSku = getBaseSku(skuBling || idBling);

        if (baseSku) codigosSeparacao.add(baseSku);

        return {
          lineKey: `${pedidoId}-${lineIndex}-${baseSku || skuBling || idBling || 'item'}`,
          produtoId: item?.produto?.id ? Number(item.produto.id) : null,
          skuBling,
          idBling,
          baseSku,
          descricao: String(item?.produto?.nome || item?.descricao || '').trim(),
          quantidade: Math.max(1, Math.round(toNumber(item?.quantidade, 1))),
        };
      })
      .filter((item: any) => item.baseSku || item.skuBling || item.idBling)
      // desconta o que ja foi devolvido (devolucao parcial): essas unidades nao precisam ser separadas
      .map((item: any) => ({
        ...item,
        quantidade: item.quantidade - consumirDevolvidos(pedidoId, pedidoNum, (idPeca) => [item.skuBling, item.idBling].filter(Boolean).some((codigo) => matchesSku(idPeca, codigo)), item.quantidade),
      }))
      .filter((item: any) => item.quantidade > 0)
      // troca de SKU pedida no relatorio: passa a separar o SKU de envio no lugar do vendido
      .map((item: any) => {
        const skuEnvio = trocasSeparacao.get(`${pedidoId}|${item.baseSku}`);
        if (!skuEnvio || skuEnvio === item.baseSku) return item;
        codigosSeparacao.add(skuEnvio);
        return { ...item, trocaDe: item.baseSku, skuBling: skuEnvio, baseSku: skuEnvio, idBling: '', produtoId: null, descricao: '' };
      });

    // Brindes adicionados ao pedido pelo relatorio de vendas (nao existem no pedido do Bling): entram na separacao.
    const brindes: any[] = await prisma.peca.findMany({
      where: { blingPedidoId: String(pedidoId), precoML: 0, disponivel: false, sucata: false } as any,
      select: { idPeca: true, descricao: true },
    } as any);
    for (const brinde of brindes) {
      const baseSkuBrinde = getBaseSku(brinde.idPeca);
      if (!baseSkuBrinde) continue;
      codigosSeparacao.add(baseSkuBrinde);
      itens.push({
        lineKey: `${pedidoId}-brinde-${brinde.idPeca}`,
        produtoId: null,
        skuBling: baseSkuBrinde,
        idBling: '',
        baseSku: baseSkuBrinde,
        descricao: `BRINDE - ${String(brinde.descricao || '').trim()}`,
        quantidade: 1,
      });
    }

    if (!itens.length) continue;

    pedidosRaw.push({
      pedidoId,
      pedidoNum,
      dataVenda,
      statusLabel,
      nomeCliente,
      transportador,
      enderecoEntrega,
      observacoesInternas,
      itens,
    });
  }

  const canalPorPedido = await canaisDosPedidos(pedidosRaw.map((p) => p.pedidoId));
  const codigos = Array.from(codigosSeparacao);
  const todasPecas = codigos.length ? await listPecasForComparacaoByCodes(codigos) : [];
  const reservedVendaPecaIds = new Set<number>();
  const sortFactor = options.sortDirection === 'desc' ? -1 : 1;

  // Busca WM (Armazenagem) para todas as localizações das peças de uma vez
  const todasLocalizacoesPecas = Array.from(new Set(
    todasPecas.map((p: any) => String(p.localizacao || '').trim()).filter(Boolean),
  ));
  const wmAlocacoes = todasLocalizacoesPecas.length
    ? await prisma.boxStorageLocation.findMany({
        where: { localizacao: { in: todasLocalizacoesPecas } },
        include: { detail: { include: { posicao: { include: { area: true } } } } },
      })
    : [];
  const wmByLocalizacao = new Map<string, string>(
    wmAlocacoes.map((a: any) => [
      a.localizacao,
      `${a.detail.posicao.area.nome} › ${a.detail.posicao.nome} › ${a.detail.nome}`,
    ]),
  );

  const pedidosOrdenados = [...pedidosRaw].sort((a, b) => {
    const dateDiff = new Date(a.dataVenda || 0).getTime() - new Date(b.dataVenda || 0).getTime();
    if (dateDiff) return dateDiff * sortFactor;
    return String(a.pedidoNum || '').localeCompare(String(b.pedidoNum || ''), 'pt-BR', { numeric: true, sensitivity: 'base' }) * sortFactor;
  });

  const totaisGerais = {
    totalPedidos: 0,
    totalItens: 0,
    totalLinhas: 0,
    totalEtiquetasDetran: 0,
    totalLocalizacoesDivergentes: 0,
  };

  const pedidos = [];

  for (const pedidoRaw of pedidosOrdenados) {
    const itens = [];

    for (const item of pedidoRaw.itens) {
      const codigosItem = [item.skuBling, item.idBling].filter(Boolean);
      const pecaReferencia = findSkuReferencePeca(todasPecas, item.skuBling, item.idBling);
      // A posicao da peca vem so do ANB (fonte oficial): o relatorio nao consulta mais o produto no Bling.
      const localizacaoBling: string | null = null;
      const pecasVinculadasSku = findLinkedPecasByPedido(
        todasPecas,
        pedidoRaw.pedidoId,
        pedidoRaw.pedidoNum,
        item.skuBling,
        item.idBling,
        reservedVendaPecaIds,
      ).filter((peca) => !peca.emPrejuizo);
      const pecasVinculadasSelecionadas = pecasVinculadasSku.slice(0, item.quantidade);
      pecasVinculadasSelecionadas.forEach((peca) => reservedVendaPecaIds.add(peca.id));

      const quantidadeRestante = Math.max(0, item.quantidade - pecasVinculadasSelecionadas.length);
      const pecasDisponiveisSku = todasPecas
        .filter((peca) =>
          peca.disponivel
          && !peca.emPrejuizo
          && !reservedVendaPecaIds.has(peca.id)
          && codigosItem.some((codigo) => matchesSku(peca.idPeca, codigo)),
        )
        .sort((a, b) => a.id - b.id);
      const pecasOrdenadasParaSeparacao = pecasDisponiveisSku;
      const pecasDisponiveisSelecionadas = pecasOrdenadasParaSeparacao.slice(0, quantidadeRestante);
      pecasDisponiveisSelecionadas.forEach((peca) => reservedVendaPecaIds.add(peca.id));
      const pecasSelecionadas = [...pecasVinculadasSelecionadas, ...pecasDisponiveisSelecionadas];
      const etiquetasDetranDisponiveis = Array.from(new Set(
        [...pecasVinculadasSku, ...pecasDisponiveisSku]
          .map((peca) => normalizeDetranEtiqueta(peca.detranEtiqueta))
          .filter((etiqueta): etiqueta is string => Boolean(etiqueta)),
      ));
      const localizacoesAnb = Array.from(new Set(
        pecasSelecionadas
          .map((peca) => normalizeLocation(peca.localizacao))
          .filter((location): location is string => Boolean(location)),
      ));
      const localizacaoAnb = localizacoesAnb.join(' / ') || null;
      const localizacaoConfere = true;
      const detranRelatorio = etiquetasDetranDisponiveis.length > 1
        ? 'ENVIAR FOTO DA ETIQUETA DETRAN'
        : (etiquetasDetranDisponiveis[0] || '');

      if (detranRelatorio) totaisGerais.totalEtiquetasDetran += 1;
      if (!localizacaoConfere) totaisGerais.totalLocalizacoesDivergentes += 1;

      // Endereço WM: une os endereços únicos de cada localização selecionada
      const enderecosWM = Array.from(new Set(
        localizacoesAnb
          .map((loc) => wmByLocalizacao.get(loc))
          .filter((e): e is string => Boolean(e)),
      ));
      const enderecoWM = enderecosWM.join(' / ') || null;

      itens.push({
        lineKey: item.lineKey,
        skuBase: item.baseSku || getBaseSku(pecaReferencia?.idPeca || item.skuBling || item.idBling),
        skuBling: item.skuBling || null,
        skuSistema: pecasSelecionadas.map((peca) => peca.idPeca).join(' / ') || pecaReferencia?.idPeca || item.skuBling || item.idBling || '',
        quantidade: item.quantidade,
        descricao: item.descricao || pecaReferencia?.descricao || '',
        idsPecaAnb: pecasSelecionadas.map((peca) => peca.idPeca),
        localizacaoBling,
        localizacaoAnb,
        localizacaoConfere,
        enderecoWM,
        detranRelatorio,
        etiquetasDetranDisponiveis,
        pecaIdParaFoto: pecasSelecionadas[0]?.id || pecaReferencia?.id || null,
        trocaDe: (item as any).trocaDe || null,
      });

      totaisGerais.totalItens += item.quantidade;
      totaisGerais.totalLinhas += 1;
    }

    pedidos.push({
      pedidoId: pedidoRaw.pedidoId,
      pedidoNum: pedidoRaw.pedidoNum,
      dataVenda: pedidoRaw.dataVenda,
      statusLabel: pedidoRaw.statusLabel,
      nomeCliente: pedidoRaw.nomeCliente,
      canal: canalPorPedido.get(String(pedidoRaw.pedidoId)) || null,
      transportador: pedidoRaw.transportador,
      enderecoEntrega: pedidoRaw.enderecoEntrega,
      observacoesInternas: pedidoRaw.observacoesInternas,
      quantidadeItens: itens.reduce((sum, item) => sum + Number(item.quantidade || 0), 0),
      itens,
    });
  }

  totaisGerais.totalPedidos = pedidos.length;

  await enriquecerSeparacaoComTextoNfe(pedidos);

  return {
    ok: true,
    filtros: options.filtros,
    totaisGerais,
    pedidos,
    geradoEm: new Date().toISOString(),
  };
}

// Resolve o tipo DETRAN de uma peça: avulsa pelo tipoPecaAvulsa, cartela pela posição da etiqueta.
function resolveTipoPecaDetran(peca: any, templates?: Map<string, string>, bases?: Set<string> | null): string | null {
  return resolverTipoPecaNfe(peca, templates, bases);
}

// Para cada item do relatório, anexa o texto NF-e preenchido se o tipo da peça tiver template ativo.
async function enriquecerSeparacaoComTextoNfe(pedidos: any[]) {
  let templateRows: { tipo: string; template: string }[] = [];
  try {
    templateRows = await prisma.$queryRaw<{ tipo: string; template: string }[]>`
      SELECT "tipo", "template" FROM "TextoTipoPeca" WHERE "ativo" = true AND length(btrim("template")) > 0
    `;
  } catch {
    return; // tabela ainda nao migrada
  }
  if (!templateRows.length) return;
  const templates = new Map(templateRows.map((r) => [String(r.tipo), String(r.template)]));

  const pecaIds = Array.from(new Set(
    pedidos.flatMap((p) => (p.itens || []).map((it: any) => Number(it.pecaIdParaFoto))).filter((id: number) => id > 0),
  )) as number[];
  if (!pecaIds.length) return;

  const pecas = await (prisma as any).peca.findMany({
    where: { id: { in: pecaIds } },
    select: {
      id: true, motoId: true, idPeca: true, descricao: true, detranEtiqueta: true, tipoPecaAvulsa: true, numeroMotor: true,
      moto: { select: { marca: true, modelo: true, ano: true, cor: true, placa: true, chassi: true, renavam: true, cilindros: true, combustivel: true, cilindrada: true, potencia: true } },
    },
  });
  const { carregarBasesCartelaPorMoto } = await import('../lib/detran-cartela');
  const basesPorMoto = await carregarBasesCartelaPorMoto((pecas as any[]).map((p: any) => Number(p.motoId)));
  const pecaById = new Map((pecas as any[]).map((p: any) => [p.id, p]));

  for (const pedido of pedidos) {
    for (const item of (pedido.itens || [])) {
      const peca = pecaById.get(Number(item.pecaIdParaFoto));
      item.textoNfe = null;
      item.textoNfeTipo = null;
      if (!peca) continue;
      const tipo = resolveTipoPecaDetran(peca, templates, basesPorMoto.get(Number(peca.motoId)));
      const template = tipo ? templates.get(tipo) : null;
      if (!template) continue;
      item.textoNfeTipo = tipo;
      item.textoNfe = preencherTemplateNfe(template, { moto: peca.moto, peca });
    }
  }
}

// Cache (por processo) do nome do cliente de cada pedido — evita reconsultar o Bling a cada atualizacao da lista.
const nomeClientePedidoCache = new Map<string, string>();

blingRouter.get('/relatorio-separacao-manual/pedidos', async (req, res, next) => {
  try {
    const dataInicio = String(req.query?.dataInicio || '').trim();
    const dataFim = String(req.query?.dataFim || '').trim();
    // dataVenda e dia-calendario em UTC (ver /relatorio-vendas): filtra por limite de dia em UTC,
    // nao no fuso de SP, senao a venda do proprio dia (00:00Z) some num filtro de mesmo dia.
    const dataVendaFilter: any = { not: null };
    if (dataInicio) dataVendaFilter.gte = new Date(`${dataInicio}T00:00:00.000Z`);
    if (dataFim) dataVendaFilter.lte = new Date(`${dataFim}T23:59:59.999Z`);

    const pecas = await prisma.peca.findMany({
      where: {
        blingPedidoId: { not: null },
        blingPedidoNum: { not: null },
        dataVenda: dataVendaFilter,
        disponivel: false,
      },
      select: {
        id: true,
        blingPedidoId: true,
        blingPedidoNum: true,
        dataVenda: true,
        idPeca: true,
        descricao: true,
      },
      orderBy: [
        { dataVenda: 'desc' },
        { blingPedidoNum: 'desc' },
        { id: 'desc' },
      ],
    });

    const pedidosMap = new Map<string, {
      pedidoId: number;
      pedidoNum: string;
      dataVenda: string;
      quantidadeItens: number;
      itens: { sku: string; descricao: string }[];
    }>();

    for (const peca of pecas) {
      const pedidoId = Number(String(peca.blingPedidoId || '').trim());
      const pedidoNum = String(peca.blingPedidoNum || '').trim();
      if (!pedidoId || !pedidoNum) continue;

      const dataVenda = peca.dataVenda ? new Date(peca.dataVenda).toISOString().split('T')[0] : '';
      const key = `${pedidoId}::${pedidoNum}`;

      if (!pedidosMap.has(key)) {
        pedidosMap.set(key, {
          pedidoId,
          pedidoNum,
          dataVenda,
          quantidadeItens: 1,
          itens: [{ sku: peca.idPeca, descricao: peca.descricao }],
        });
        continue;
      }

      const current = pedidosMap.get(key)!;
      current.quantidadeItens += 1;
      current.itens.push({ sku: peca.idPeca, descricao: peca.descricao });
      if (!current.dataVenda && dataVenda) current.dataVenda = dataVenda;
    }

    const pedidos = Array.from(pedidosMap.values()).sort((a, b) => {
      const dateDiff = new Date(b.dataVenda || 0).getTime() - new Date(a.dataVenda || 0).getTime();
      if (dateDiff) return dateDiff;
      return String(b.pedidoNum || '').localeCompare(String(a.pedidoNum || ''), 'pt-BR', { numeric: true, sensitivity: 'base' });
    });

    // Nome do cliente (cache em memoria: o nome do pedido nao muda) e data de envio posterior, se houver.
    // Pedidos ainda sem nome em cache sao buscados no Bling um a um (limite de chamadas/s), no maximo 60 por requisicao.
    let consultasNovas = 0;
    for (const p of pedidos as any[]) {
      const chave = String(p.pedidoId);
      const detalheEmCache = (pedidoDetalheCache.get(chave)?.expiraEm || 0) > Date.now();
      if ((!nomeClientePedidoCache.has(chave) || !detalheEmCache) && consultasNovas < 60) {
        consultasNovas += 1;
        try {
          // Guarda o detalhe INTEIRO do pedido: o relatorio de separacao reaproveita (nao chama o Bling de novo).
          const detalhe = await obterDetalhePedidoCache(chave) as any;
          const nome = String(detalhe?.data?.contato?.nome || '').trim();
          if (nome) nomeClientePedidoCache.set(chave, nome);
        } catch { /* sem detalhe: aparece vazio e o relatorio tenta de novo so pra esse pedido */ }
      }
      p.nomeCliente = nomeClientePedidoCache.get(chave) || null;
    }
    const envios: any[] = await (prisma as any).blingPedidoEnvioPosterior.findMany({
      where: { pedidoId: { in: (pedidos as any[]).map((p) => BigInt(p.pedidoId)) } },
    }).catch(() => []);
    const envioPorPedido = new Map<string, string>(envios.map((e: any) => [String(e.pedidoId), new Date(e.envioPrevisto).toISOString().split('T')[0]]));
    await preencherEnvioPelaDataPrevista((pedidos as any[]).map((p) => p.pedidoId), envioPorPedido);
    for (const p of pedidos as any[]) p.envioPrevisto = envioPorPedido.get(String(p.pedidoId)) || null;
    const canalPorPedido = await canaisDosPedidos((pedidos as any[]).map((p) => p.pedidoId));
    for (const p of pedidos as any[]) p.canal = canalPorPedido.get(String(p.pedidoId)) || null;

    // Situacao no Bling (tabela local BlingPedido): cancelado nao entra na separacao; faturado = situacao Concluido.
    const situacaoPorPedido = new Map<string, { situacao: string; cancelado: boolean }>();
    try {
      const ids = Array.from(new Set((pedidos as any[]).map((p) => String(p.pedidoId)).filter((x) => /^\d+$/.test(x))));
      if (ids.length) {
        const rows = await prisma.$queryRawUnsafe<Array<{ id: string; situacao: string | null; cancelado: boolean | null }>>(
          `SELECT "id"::text AS id, "situacao", "cancelado" FROM "BlingPedido" WHERE "id" = ANY($1::bigint[])`, ids);
        for (const r of rows) situacaoPorPedido.set(String(r.id), { situacao: String(r.situacao || ''), cancelado: !!r.cancelado });
      }
    } catch { /* tabela local ainda nao criada: sem filtro nem marca de faturado */ }
    const pedidosVisiveis = (pedidos as any[]).filter((p) => {
      const s = situacaoPorPedido.get(String(p.pedidoId));
      return !(s && (s.cancelado || /cancel/i.test(s.situacao)));
    });
    for (const p of pedidosVisiveis) {
      const s = situacaoPorPedido.get(String(p.pedidoId));
      p.situacao = s?.situacao || null;
      p.faturado = !!s && /conclu/i.test(s.situacao);
    }

    res.json({
      ok: true,
      total: pedidosVisiveis.length,
      pedidos: pedidosVisiveis,
    });
  } catch (e) {
    next(e);
  }
});

// Envio posterior automatico: pedido do Mercado Livre com "data prevista" (Bling) depois do proximo dia util ja entra com a data.
// Cada pedido e tratado UMA vez: se voce mudar ou remover a data na tela, o automatico nao mexe mais nele.
let tabelaEnvioAutoOk = false;
async function garantirTabelaEnvioAuto() {
  if (tabelaEnvioAutoOk) return;
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "BlingEnvioAutomatico" ("pedidoId" BIGINT PRIMARY KEY, "criadoEm" TIMESTAMP(3) NOT NULL DEFAULT now())`);
  tabelaEnvioAutoOk = true;
}

async function marcarEnvioTratado(pedidoId: string | number) {
  await garantirTabelaEnvioAuto();
  await prisma.$executeRawUnsafe(`INSERT INTO "BlingEnvioAutomatico" ("pedidoId") VALUES ($1::bigint) ON CONFLICT ("pedidoId") DO NOTHING`, String(pedidoId));
}

function proximoDiaUtil(data: string) {
  const d = new Date(`${data}T12:00:00.000Z`);
  do { d.setUTCDate(d.getUTCDate() + 1); } while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}

async function preencherEnvioPelaDataPrevista(pedidoIds: Array<number | string>, envioPorPedido: Map<string, string>) {
  const ids = Array.from(new Set(pedidoIds.map((x) => String(x || '').trim()).filter((x) => /^\d+$/.test(x) && !envioPorPedido.has(x))));
  if (!ids.length) return;
  try {
    await garantirTabelaEnvioAuto();
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string; raw: string | null; canal: string | null }>>(
      `SELECT p."id"::text AS id, p."raw", p."canal" FROM "BlingPedido" p
        WHERE p."id" = ANY($1::bigint[]) AND NOT EXISTS (SELECT 1 FROM "BlingEnvioAutomatico" a WHERE a."pedidoId" = p."id")`, ids);
    const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
    for (const r of rows) {
      if (!/mercado|\bml\b/i.test(String(r.canal || ''))) continue;
      let pedido: any = null;
      try { pedido = JSON.parse(String(r.raw || '')); } catch { continue; }
      const venda = String(pedido?.data || '').slice(0, 10);
      const prevista = String(pedido?.dataPrevista || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(venda) || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(prevista)) continue;
      if (prevista <= proximoDiaUtil(venda) || prevista < hoje) continue;
      const envioPrevisto = new Date(`${prevista}T00:00:00.000Z`);
      await (prisma as any).blingPedidoEnvioPosterior.upsert({
        where: { pedidoId: BigInt(r.id) },
        create: { pedidoId: BigInt(r.id), envioPrevisto },
        update: {},
      });
      await marcarEnvioTratado(r.id);
      envioPorPedido.set(r.id, prevista);
    }
  } catch (e: any) { console.error('[envio posterior automatico] falhou:', e?.message || e); }
}

// POST /bling/pedido-envio-posterior — body: { pedidoId, envioPrevisto: 'YYYY-MM-DD' | null }. Define (ou remove, com null) a data em que
// um pedido ja separado/a separar sera efetivamente ENVIADO. Aparece como coluna e como "Separado - Envio posterior" no relatorio.
blingRouter.post('/pedido-envio-posterior', async (req, res, next) => {
  try {
    const pedidoId = Number(req.body?.pedidoId || 0);
    if (!pedidoId) return res.status(400).json({ ok: false, error: 'pedidoId obrigatorio' });
    const data = req.body?.envioPrevisto == null || req.body?.envioPrevisto === '' ? null : String(req.body.envioPrevisto).trim();
    if (data !== null && !/^\d{4}-\d{2}-\d{2}$/.test(data)) return res.status(400).json({ ok: false, error: 'envioPrevisto deve ser YYYY-MM-DD' });

    await marcarEnvioTratado(pedidoId);
    if (data === null) {
      await (prisma as any).blingPedidoEnvioPosterior.deleteMany({ where: { pedidoId: BigInt(pedidoId) } });
      return res.json({ ok: true, envioPrevisto: null });
    }
    const envioPrevisto = new Date(`${data}T00:00:00.000Z`);
    await (prisma as any).blingPedidoEnvioPosterior.upsert({
      where: { pedidoId: BigInt(pedidoId) },
      create: { pedidoId: BigInt(pedidoId), envioPrevisto },
      update: { envioPrevisto, atualizadoEm: new Date() },
    });
    res.json({ ok: true, envioPrevisto: data });
  } catch (e) {
    next(e);
  }
});

blingRouter.post('/relatorio-separacao-manual', async (req, res, next) => {
  try {
    const pedidoIds = Array.isArray(req.body?.pedidoIds)
      ? req.body.pedidoIds.map((pedidoId: any) => Number(pedidoId || 0)).filter(Boolean)
      : [];

    if (!pedidoIds.length) {
      return res.status(400).json({ ok: false, error: 'Selecione ao menos um pedido para o relatorio manual.' });
    }

    const dataInicio = String(req.body?.dataInicio || '').trim();
    const dataFim = String(req.body?.dataFim || '').trim();

    const relatorio = await buildRelatorioSeparacaoFromPedidoIds(pedidoIds, {
      onlyOpen: false,
      sortDirection: 'desc',
      filtros: {
        dataInicio,
        dataFim,
        status: 'Manual',
      },
    });

    res.json(relatorio);
  } catch (e) {
    next(e);
  }
});

// Troca de SKU de um item do pedido no relatorio de separacao. Devolve o pedido ja remontado com a troca aplicada.
async function pedidoSeparacaoRemontado(pedidoId: number) {
  const rel = await buildRelatorioSeparacaoFromPedidoIds([pedidoId], { onlyOpen: false, sortDirection: 'desc', filtros: { dataInicio: '', dataFim: '', status: 'Manual' } });
  return (rel.pedidos || []).find((p: any) => Number(p.pedidoId) === pedidoId) || null;
}

blingRouter.post('/relatorio-separacao-manual/troca', async (req, res, next) => {
  try {
    const pedidoId = Number(req.body?.pedidoId || 0);
    const skuOriginal = getBaseSku(req.body?.skuOriginal);
    const skuEnvio = getBaseSku(req.body?.skuEnvio);
    if (!pedidoId || !skuOriginal || !skuEnvio) return res.status(400).json({ ok: false, error: 'Informe o pedido, o SKU vendido e o SKU a enviar.' });
    if (skuOriginal === skuEnvio) return res.status(400).json({ ok: false, error: 'O SKU a enviar e igual ao SKU vendido.' });

    const pecas = (await listPecasForComparacaoByCodes([skuEnvio])).filter((peca: any) => matchesSku(peca.idPeca, skuEnvio));
    if (!pecas.length) return res.status(404).json({ ok: false, error: `SKU ${skuEnvio} nao encontrado no estoque.` });
    const disponiveis = pecas.filter((peca: any) => peca.disponivel && !peca.emPrejuizo).length;

    await garantirTabelaSeparacaoTroca();
    await prisma.$executeRawUnsafe(
      `INSERT INTO "SeparacaoTroca" ("pedidoId","skuOriginal","skuEnvio") VALUES ($1::bigint,$2,$3)
       ON CONFLICT ("pedidoId","skuOriginal") DO UPDATE SET "skuEnvio" = EXCLUDED."skuEnvio", "criadoEm" = now()`,
      String(pedidoId), skuOriginal, skuEnvio,
    );
    res.json({ ok: true, skuOriginal, skuEnvio, disponiveis, pedido: await pedidoSeparacaoRemontado(pedidoId) });
  } catch (e) {
    next(e);
  }
});

blingRouter.delete('/relatorio-separacao-manual/troca', async (req, res, next) => {
  try {
    const pedidoId = Number(req.body?.pedidoId || req.query?.pedidoId || 0);
    const skuOriginal = getBaseSku(req.body?.skuOriginal || req.query?.skuOriginal);
    if (!pedidoId || !skuOriginal) return res.status(400).json({ ok: false, error: 'Informe o pedido e o SKU vendido.' });
    await garantirTabelaSeparacaoTroca();
    await prisma.$executeRawUnsafe(`DELETE FROM "SeparacaoTroca" WHERE "pedidoId" = $1::bigint AND "skuOriginal" = $2`, String(pedidoId), skuOriginal);
    res.json({ ok: true, skuOriginal, pedido: await pedidoSeparacaoRemontado(pedidoId) });
  } catch (e) {
    next(e);
  }
});

blingRouter.post('/pedido-separacao', async (req, res, next) => {
  try {
    const pedidoIds: bigint[] = Array.isArray(req.body?.pedidoIds)
      ? req.body.pedidoIds.map((id: any) => BigInt(Number(id || 0))).filter((id: bigint) => id > 0n)
      : [];
    if (!pedidoIds.length) return res.status(400).json({ ok: false, error: 'pedidoIds obrigatorio' });

    const jaSeparados = await prisma.blingPedidoSeparacao.findMany({ where: { pedidoId: { in: pedidoIds } }, select: { pedidoId: true } });
    const jaSet = new Set(jaSeparados.map((r) => String(r.pedidoId)));
    const pedidoIdsNovos = pedidoIds.filter((id) => !jaSet.has(String(id)));

    await prisma.$transaction(
      pedidoIds.map((pedidoId: bigint) =>
        prisma.blingPedidoSeparacao.upsert({
          where: { pedidoId },
          create: { pedidoId, separadoEm: new Date() },
          update: { separadoEm: new Date() },
        })
      )
    );

    // Separou (PDF gerado ou marcado como separado): agenda a conferencia de estoque dos SKUs desses pedidos em todos os canais.
    // "migracao" = frontend reenviando status antigo do localStorage: so registra, nao audita.
    // Tambem so audita pedidos que ainda nao estavam separados (nao reagenda quem ja tinha separadoEm).
    try { if (!req.body?.migracao && pedidoIdsNovos.length) await agendarVerificacaoPosSeparacao(pedidoIdsNovos); } catch (e: any) { console.error('[separacao] nao foi possivel agendar a verificacao:', e?.message || e); }

    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

blingRouter.get('/pedido-separacao', async (req, res, next) => {
  try {
    const raw = String(req.query?.pedidoIds || '').trim();
    const pedidoIds = raw
      .split(',')
      .map((s) => BigInt(Number(s.trim()) || 0))
      .filter((id) => id > 0n);

    if (!pedidoIds.length) return res.json({ ok: true, separacoes: {} });

    const rows = await prisma.blingPedidoSeparacao.findMany({
      where: { pedidoId: { in: pedidoIds } },
    });

    const separacoes: Record<string, string> = {};
    for (const row of rows) {
      separacoes[String(row.pedidoId)] = row.separadoEm.toISOString();
    }

    res.json({ ok: true, separacoes });
  } catch (e) {
    next(e);
  }
});

// Relatorio de separacao de uma PROPOSTA comercial (ainda sem venda/transportadora): mesmo formato do relatorio de pedidos,
// so que as pecas vem dos itens da proposta e nada e reservado/vinculado — pega as pecas disponiveis do SKU.
blingRouter.get('/relatorio-separacao-proposta/:id', async (req, res, next) => {
  try {
    const { lerProposta } = await import('../lib/propostas-comerciais');
    const proposta: any = await lerProposta(String(req.params.id || '').replace(/\D/g, ''));
    if (!proposta) return res.status(404).json({ ok: false, error: 'Proposta nao encontrada.' });

    const itensProposta = (proposta.itens || [])
      .map((i: any, idx: number) => {
        const sku = String(i?.codigo || '').trim().toUpperCase();
        return {
          lineKey: `proposta-${proposta.id}-${idx}-${sku || 'item'}`,
          skuBling: sku,
          baseSku: getBaseSku(sku),
          descricao: String(i?.descricao || '').trim(),
          quantidade: Math.max(1, Math.round(toNumber(i?.quantidade, 1))),
        };
      });

    const codigos = Array.from(new Set(itensProposta.map((i: any) => i.baseSku).filter(Boolean))) as string[];
    const todasPecas: any[] = codigos.length ? await listPecasForComparacaoByCodes(codigos) : [];
    const localizacoes = Array.from(new Set(todasPecas.map((p: any) => String(p.localizacao || '').trim()).filter(Boolean)));
    const wmAlocacoes = localizacoes.length
      ? await prisma.boxStorageLocation.findMany({
          where: { localizacao: { in: localizacoes } },
          include: { detail: { include: { posicao: { include: { area: true } } } } },
        })
      : [];
    const wmByLocalizacao = new Map<string, string>(
      wmAlocacoes.map((a: any) => [a.localizacao, `${a.detail.posicao.area.nome} › ${a.detail.posicao.nome} › ${a.detail.nome}`]),
    );

    const reservadas = new Set<number>();
    let totalEtiquetasDetran = 0;
    const itens = itensProposta.map((item: any) => {
      const referencia = item.skuBling ? findSkuReferencePeca(todasPecas, item.skuBling, '') : null;
      const disponiveis = item.skuBling
        ? todasPecas
            .filter((peca) => peca.disponivel && !peca.emPrejuizo && !reservadas.has(peca.id) && matchesSku(peca.idPeca, item.skuBling))
            .sort((a, b) => a.id - b.id)
        : [];
      const selecionadas = disponiveis.slice(0, item.quantidade);
      selecionadas.forEach((peca) => reservadas.add(peca.id));
      const etiquetas = Array.from(new Set(
        disponiveis.map((peca) => normalizeDetranEtiqueta(peca.detranEtiqueta)).filter((e): e is string => Boolean(e)),
      ));
      const detranRelatorio = etiquetas.length > 1 ? 'ENVIAR FOTO DA ETIQUETA DETRAN' : (etiquetas[0] || '');
      if (detranRelatorio) totalEtiquetasDetran += 1;
      const locs = Array.from(new Set(selecionadas.map((peca) => normalizeLocation(peca.localizacao)).filter((l): l is string => Boolean(l))));
      const enderecos = Array.from(new Set(locs.map((l) => wmByLocalizacao.get(l)).filter((e): e is string => Boolean(e))));
      return {
        lineKey: item.lineKey,
        skuBase: item.baseSku || getBaseSku(referencia?.idPeca || ''),
        skuBling: item.skuBling || null,
        skuSistema: selecionadas.map((peca) => peca.idPeca).join(' / ') || referencia?.idPeca || item.skuBling || '',
        quantidade: item.quantidade,
        descricao: item.descricao || referencia?.descricao || '',
        idsPecaAnb: selecionadas.map((peca) => peca.idPeca),
        localizacaoBling: null,
        localizacaoAnb: locs.join(' / ') || null,
        localizacaoConfere: true,
        enderecoWM: enderecos.join(' / ') || null,
        detranRelatorio,
        etiquetasDetranDisponiveis: etiquetas,
        // falta de peca disponivel aparece no relatorio para o pessoal saber antes de ir coletar
        faltando: Math.max(0, item.quantidade - selecionadas.length),
        pecaIdParaFoto: selecionadas[0]?.id || referencia?.id || null,
      };
    });

    const totalItens = itens.reduce((sum: number, i: any) => sum + Number(i.quantidade || 0), 0);
    res.json({
      ok: true,
      filtros: { dataInicio: '', dataFim: '', status: 'Proposta' },
      totaisGerais: { totalPedidos: 1, totalItens, totalLinhas: itens.length, totalEtiquetasDetran, totalLocalizacoesDivergentes: 0 },
      pedidos: [{
        pedidoId: Number(proposta.id) || 0,
        pedidoNum: String(proposta.numero ?? proposta.id),
        dataVenda: String(proposta.data || '').slice(0, 10),
        statusLabel: String(proposta.situacao || ''),
        nomeCliente: String(proposta.clienteNome || '').trim() || null,
        canal: null,
        transportador: null,
        enderecoEntrega: null,
        observacoesInternas: String(proposta.observacaoInterna || '').trim() || null,
        quantidadeItens: totalItens,
        itens,
      }],
      geradoEm: new Date().toISOString(),
    });
  } catch (e) {
    next(e);
  }
});

blingRouter.get('/relatorio-separacao', async (req, res, next) => {
  try {
    const dataInicio = String(req.query?.dataInicio || '').trim();
    const dataFim = String(req.query?.dataFim || '').trim();
    const pedidosMeta = await listPedidos(dataInicio, dataFim);
    const pedidosMetaById = new Map(pedidosMeta.map((pedido) => [Number(pedido.id), pedido]));
    const pedidoIds = pedidosMeta.map((pedido) => Number(pedido.id)).filter(Boolean);
    // Pedidos novos ou com situacao alterada sao lidos no Bling e guardados no banco; os demais saem direto do banco.
    try { await (await import('../lib/bling-pedidos')).sincronizarAPartirDaLista(pedidosMeta); } catch (e: any) { console.error('[relatorio-separacao] atualizacao local falhou:', e?.message || e); }

    const relatorio = await buildRelatorioSeparacaoFromPedidoIds(pedidoIds, {
      onlyOpen: true,
      pedidosMetaById,
      sortDirection: 'asc',
      filtros: {
        dataInicio,
        dataFim,
        status: 'Em Aberto',
      },
    });

    res.json(relatorio);
  } catch (e) {
    next(e);
  }
});

blingRouter.post('/importar-produto', async (req, res, next) => {
  try {
    const { id, sku, nome, preco, motoId, frete, taxaPct, qtd, localizacao } = req.body;
    if (!motoId) return res.status(400).json({ error: 'motoId obrigatorio' });

    const cfg = await getConfig();
    const defaults = getProdutoDefaults(cfg);
    const precoML = toNumber(preco);
    const freteN = roundMoney(toNumber(frete, defaults.fretePadrao) || defaults.fretePadrao);
    const taxa = roundMoney(toNumber(taxaPct, defaults.taxaPadraoPct) || defaults.taxaPadraoPct);
    const { taxaValor, valorLiq } = calculateFinancials(precoML, freteN, taxa);
    const quantidade = Math.max(1, Number(qtd) || 1);
    let localizacaoNormalizada = normalizeLocation(localizacao);
    let detranEtiqueta = null;
    let mercadoLivreItemId = null;
    let mercadoLivreLink = null;
    let detail: any = null;

    let pesoLiquido: number | null = null;
    let pesoBruto: number | null = null;
    let largura: number | null = null;
    let altura: number | null = null;
    let profundidade: number | null = null;
    let numeroPeca: string | null = null;

    if (Number(id) > 0) {
      try {
        detail = await fetchBlingProductDetailById(Number(id));
        detranEtiqueta = (await resolveBlingDetranEtiqueta(null, detail)).etiqueta;
        const lojaRows = await fetchProdutoLojaLinksByProductId(Number(id));
        mercadoLivreItemId = resolveBlingMercadoLivreItemId(null, detail, lojaRows);
        mercadoLivreLink = (await resolveBlingMercadoLivreLinkWithFallback(null, detail, lojaRows)).link;
        if (!localizacaoNormalizada) {
          localizacaoNormalizada = resolveBlingLocation(null, detail).location;
        }
        // Campos físicos e número de peça
        pesoLiquido = detail?.pesoLiquido != null ? Number(detail.pesoLiquido) : null;
        pesoBruto = detail?.pesoBruto != null ? Number(detail.pesoBruto) : null;
        largura = detail?.dimensoes?.largura != null ? Number(detail.dimensoes.largura) : null;
        altura = detail?.dimensoes?.altura != null ? Number(detail.dimensoes.altura) : null;
        profundidade = detail?.dimensoes?.profundidade != null ? Number(detail.dimensoes.profundidade) : null;
        const campos: any[] = Array.isArray(detail?.camposCustomizados) ? detail.camposCustomizados : [];
        numeroPeca = campos.find((c: any) => Number(c.idCampoCustomizado) === BLING_NUMERO_PECA_CAMPO_ID)?.valor || null;
      } catch {
        if (!localizacaoNormalizada) localizacaoNormalizada = null;
      }
    }

    const skippedAll: boolean[] = [];
    for (let i = 0; i < quantidade; i += 1) {
      const skuBase = sku || `BL${String(id).padStart(8, '0')}`;
      const idPeca = i === 0 ? skuBase : `${skuBase}-${i + 1}`;
      const exists = await prisma.peca.findUnique({ where: { idPeca } });
      if (exists) {
        skippedAll.push(true);
        continue;
      }

      await prisma.peca.create({
        data: {
          idPeca,
          motoId: Number(motoId),
          descricao: nome || 'Produto Bling',
          precoML,
          valorFrete: freteN,
          valorTaxas: taxaValor,
          valorLiq,
          localizacao: localizacaoNormalizada,
          detranEtiqueta,
          mercadoLivreItemId,
          mercadoLivreLink,
          pesoLiquido,
          pesoBruto,
          largura,
          altura,
          profundidade,
          numeroPeca,
          disponivel: true,
          cadastro: new Date(),
        },
      });

      skippedAll.push(false);
    }

    res.json({
      ok: true,
      skipped: skippedAll.every(Boolean),
      criados: skippedAll.filter((item) => !item).length,
    });
  } catch (e) {
    next(e);
  }
});

// Monta a lista de vendas/cancelamentos do periodo (usada pelo botao "Buscar vendas" e pela importacao automatica).
// Pedidos pelo numero (ex.: "633", "630-635", "633, 640"): acha o id no banco local e, se nao achar, pergunta ao Bling.
async function resolverPedidoIdsPorNumeros(numeros: string[]): Promise<{ ids: number[]; naoEncontrados: string[] }> {
  const ids: number[] = [];
  const naoEncontrados: string[] = [];
  for (const n of numeros) {
    let id: number | null = null;
    try {
      const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(`SELECT "id"::text AS id FROM "BlingPedido" WHERE "numero" = $1 LIMIT 1`, n);
      if (rows[0]?.id) id = Number(rows[0].id);
    } catch { /* tabela local ainda nao existe: pergunta ao Bling */ }
    if (!id) {
      try {
        const r: any = await blingReq(`/pedidos/vendas?numero=${encodeURIComponent(n)}&limite=10`);
        const achado = (r?.data || []).find((p: any) => String(p?.numero ?? '').trim() === n);
        if (achado?.id) id = Number(achado.id);
      } catch { /* segue como nao encontrado */ }
    }
    if (id) ids.push(id); else naoEncontrados.push(n);
  }
  return { ids, naoEncontrados };
}

export async function montarItensSyncVendas(dataInicio: string, dataFim: string, pedidosNumeros?: string[]) {
    const cfg = await getConfig();
    const defaults = getProdutoDefaults(cfg);

    const todasPecas = await (prisma as any).peca.findMany({
      select: {
        id: true,
        idPeca: true,
        disponivel: true,
        emPrejuizo: true,
        sucata: true,
        precoML: true,
        valorFrete: true,
        valorTaxas: true,
        valorLiq: true,
        dataVenda: true,
        blingPedidoId: true,
        blingPedidoNum: true,
        moto: { select: { marca: true, modelo: true } },
      },
    });
    // lido depois das pecas: se uma devolucao parcial entrar no meio, o erro e para o lado seguro (nao vende de novo)
    const consumirDevolvidos = await carregarItensDevolvidos();
    const reservedVendaPecaIds = new Set<number>();
    const reservedCancelPecaIds = new Set<number>();
    // Pedidos "SUCATA" ja confirmados anteriormente (existe peca de sucata vinculada a esse
    // pedidoId) — evita que a linha SUCATA continue aparecendo como pendente pra sempre, ja que
    // ela nunca casa por SKU (nao tem Peca com idPeca = "SUCATA") como as vendas normais.
    const pedidosSucataResolvidos = new Set(
      todasPecas
        .filter((p: any) => p.sucata && p.blingPedidoId)
        .map((p: any) => String(p.blingPedidoId)),
    );

    // Com numero(s) de pedido informado(s), a data e ignorada: so esses pedidos sao consultados de novo no Bling.
    const porNumero = Array.isArray(pedidosNumeros) && pedidosNumeros.length > 0;
    const resolvidos = porNumero ? await resolverPedidoIdsPorNumeros(pedidosNumeros as string[]) : { ids: [] as number[], naoEncontrados: [] as string[] };
    const pedidosConcluidos = porNumero ? [] : await listPedidos(dataInicio, dataFim, [STATUS_ID_CONCLUIDO]);
    const pedidosGerais = porNumero ? [] : await listPedidos(dataInicio, dataFim);
    const pedidosGeraisMap = new Map(pedidosGerais.map((pedido) => [pedido.id, pedido]));
    const pedidosConcluidosMap = new Map(pedidosConcluidos.map((pedido) => [pedido.id, pedido]));
    const pedidoIds = porNumero ? Array.from(new Set(resolvidos.ids)) : Array.from(new Set([
      ...pedidosConcluidos.map((pedido) => pedido.id),
      ...pedidosGerais.map((pedido) => pedido.id),
    ]));
    const itens: any[] = [];

    for (const pedidoId of pedidoIds) {
      await sleep(150);

      const detalhe = await blingReq(`/pedidos/vendas/${pedidoId}`) as any;
      const pedido = detalhe?.data || {};
      const listSituacao = pedidosGeraisMap.get(pedidoId)?.situacao || pedidosConcluidosMap.get(pedidoId)?.situacao;
      const detailSituacao = classifyOrderSituation(pedido);
      const isCancelado = !!listSituacao?.isCancelado || detailSituacao.isCancelado;
      const statusLabel = listSituacao?.label && listSituacao.label !== 'Sem situacao'
        ? listSituacao.label
        : (detailSituacao.label || 'Sem situacao');
      const pedidoNum = pedido.numero || String(pedidoId);

      const dataVenda = (pedido.data || '').split('T')[0]
        || new Date().toISOString().split('T')[0];
      let taxaComissao = Number(pedido.taxas?.taxaComissao || 0);
      const valorBase = Number(pedido.taxas?.valorBase || 0);
      let taxaPct = valorBase > 0
        ? roundMoney((taxaComissao / valorBase) * 100)
        : 0;
      let fretePositivo = resolvePedidoFrete(pedido);

      // Troca de SKU feita no relatorio de separacao: a baixa (e os indicadores por moto) seguem o SKU que foi enviado.
      const trocasPedido = await carregarTrocasSeparacao([Number(pedidoId)]);
      const itensPedido = (pedido.itens || []).map((item: any) => {
        const skuOriginalLinha = item.produto?.codigo || item.codigo || item.sku || '';
        const skuTrocado = trocasPedido.get(`${pedidoId}|${getBaseSku(skuOriginalLinha)}`);
        const skuBling = skuTrocado || skuOriginalLinha;
        const idBling = !skuTrocado && item.produto?.id ? `BL${String(item.produto.id).padStart(8, '0')}` : '';
        const quantidade = Math.max(1, Math.round(toNumber(item.quantidade, 1)));
        const totalItem = roundMoney(
          toNumber(item.valorTotal ?? item.total ?? item.valorTotalItem, 0),
        );
        const precoVenda = roundMoney(toNumber(
          item.valorUnitario ?? item.precoUnitario ?? item.valor ?? item.preco,
          totalItem > 0 ? totalItem / quantidade : 0,
        ));
        const subtotal = totalItem > 0
          ? totalItem
          : roundMoney(precoVenda * quantidade);

        return {
          original: item,
          skuBling,
          idBling,
          quantidade,
          precoVenda,
          subtotal,
        };
      });

      const subtotais = itensPedido.map((item: any) => item.subtotal);
      {
        const subtotalItens = subtotais.reduce((sum: number, value: number) => sum + value, 0);
        const unidades = itensPedido.reduce((sum: number, item: any) => sum + item.quantidade, 0);
        // Magalu: comissao 9,9% + tarifa fixa por unidade (so quando o Bling nao trouxe a comissao)
        if (taxaComissao <= 0 && ehPedidoMagalu(pedido, cfg)) {
          taxaComissao = roundMoney(subtotalItens * (MAGALU_TAXA_PCT / 100) + MAGALU_TARIFA_FIXA * unidades);
          taxaPct = MAGALU_TAXA_PCT;
        }
        // frete que o cliente pagou por cima dos itens nao e custo do vendedor (quando o Bling informa o custo do frete, ele continua valendo)
        const custoFreteBling = roundMoney(Math.abs(toNumber(pedido?.taxas?.custoFrete, 0)));
        if (custoFreteBling <= 0 && clientePagouFrete(pedido, subtotalItens, fretePositivo)) fretePositivo = 0;
      }
      const fretesPorLinha = distributeProportionally(fretePositivo, subtotais);
      const taxasPorLinha = distributeProportionally(taxaComissao, subtotais);
      // Desconto do pedido (Bling: pedido.desconto = { valor, unidade: 'REAL'|'PERCENTUAL' }) —
      // e um desconto no total do PEDIDO, nao por item (o campo "desconto" de cada item ja esta
      // embutido no "valor" unitario). Distribui proporcionalmente pelos itens, igual frete/taxa.
      const descontoPedidoRaw = toNumber(pedido?.desconto?.valor, 0);
      const subtotalPedido = subtotais.reduce((sum: number, value: number) => sum + value, 0);
      const descontoPedidoValor = String(pedido?.desconto?.unidade || '').toUpperCase() === 'PERCENTUAL'
        ? roundMoney(subtotalPedido * (descontoPedidoRaw / 100))
        : roundMoney(descontoPedidoRaw);
      const descontosPorLinha = distributeProportionally(descontoPedidoValor, subtotais);

      for (const [lineIndex, itemInfo] of itensPedido.entries()) {
        const { original: item, skuBling, idBling, quantidade, precoVenda, subtotal } = itemInfo;
        const linkedPecas = findLinkedPecasByPedido(
          todasPecas,
          pedidoId,
          pedidoNum,
          skuBling,
          idBling,
          isCancelado ? reservedCancelPecaIds : new Set<number>(),
        );
        const linkedVendidas = linkedPecas.filter((peca) => !peca.disponivel && !peca.emPrejuizo);
        const pecaReferencia = findSkuReferencePeca(todasPecas, skuBling, idBling);

        const freteLinha = fretesPorLinha[lineIndex] || 0;
        const taxaLinha = taxasPorLinha[lineIndex] || 0;
        const fretesUnitarios = splitEvenly(freteLinha, quantidade);
        const taxasUnitarias = splitEvenly(taxaLinha, quantidade);
        const valorLiqUnitario = fretesUnitarios.map((freteUnitario, unitIndex) =>
          roundMoney(precoVenda - freteUnitario - (taxasUnitarias[unitIndex] || 0)));
        const baseKey = `${pedidoId}-${skuBling || idBling || 'item'}-${lineIndex}`;

        const getFallbackIdPeca = (unitIndex: number) => {
          const baseSku = skuBling || idBling || pecaReferencia?.idPeca || 'SEM-SKU';
          return quantidade > 1 ? `${baseSku} [${unitIndex + 1}]` : baseSku;
        };

        // Produto placa-holder "SUCATA": nao representa unidades individuais casaveis 1-a-1 com
        // pecas do estoque (a quantidade pode ser peso/kg ou qualquer contagem interna do Bling,
        // nao a quantidade de itens de sucata). Por isso gera 1 unica linha pro pedido inteiro, em
        // vez de explodir em "quantidade" linhas repetidas (o que gerava centenas de cards iguais
        // quando a quantidade vinha alta). A escolha de quais sucatas pendentes esse pedido
        // representa e feita manualmente na tela, na confirmacao da Importacao de Vendas.
        const ehSucataLinha = String(skuBling || '').trim().toUpperCase() === 'SUCATA';
        if (ehSucataLinha) {
          // Ja foi confirmada antes (tem Peca de sucata vinculada a esse pedidoId)? Nao gera
          // linha nenhuma — senao ficaria pendente pra sempre, ja que nao ha "SKU SUCATA" real
          // no estoque pra casar e detectar que ja foi baixada, diferente de uma venda normal.
          if (pedidosSucataResolvidos.has(String(pedidoId))) continue;

          // Preco*quantidade menos a fatia proporcional do desconto do PEDIDO (o desconto do
          // Bling e no total do pedido, nao por item — ver descontosPorLinha acima). Ex: 0,68 x
          // 178 = 121,04, desconto do pedido de 1,04 cai todo nessa linha (unico item) = 120,00.
          const descontoLinha = descontosPorLinha[lineIndex] || 0;
          const precoVendaLinha = roundMoney((subtotal > 0 ? subtotal : precoVenda * quantidade) - descontoLinha);
          const valorLiqLinha = roundMoney(precoVendaLinha - freteLinha - taxaLinha);
          itens.push({
            entryKey: `${baseKey}-${isCancelado ? 'cancel' : 'sale'}-sucata`,
            tipo: isCancelado ? 'CANCELAMENTO' : 'VENDA',
            statusLabel,
            pedidoId,
            pedidoNum,
            dataVenda,
            idPeca: 'SUCATA',
            descricao: item.produto?.nome || item.descricao || '',
            skuBling,
            quantidade,
            quantidadePedido: quantidade,
            quantidadeJaBaixada: 0,
            precoVenda: precoVendaLinha,
            frete: freteLinha,
            taxaPct,
            taxaValor: taxaLinha,
            valorLiq: valorLiqLinha,
            encontrada: false,
            baixaVinculada: false,
            jaVendida: false,
            jaEstornada: false,
            pecaId: null,
            pecaIds: [],
            moto: null,
            precoMLAtual: null,
            fretePadrao: defaults.fretePadrao,
            taxaPadraoPct: defaults.taxaPadraoPct,
            taxaPadraoValor: taxaLinha,
            valorLiqPadrao: valorLiqLinha,
          });
          continue;
        }

        // unidades desta linha que ja sairam do pedido por devolucao parcial (Relatorio de Vendas)
        const quantidadeDevolvida = consumirDevolvidos(
          pedidoId, pedidoNum,
          (idPeca) => [skuBling, idBling].filter(Boolean).some((codigo) => matchesSku(idPeca, codigo)),
          Math.max(0, quantidade - linkedVendidas.length),
        );

        if (isCancelado) {
          for (let unitIndex = 0; unitIndex < quantidade - quantidadeDevolvida; unitIndex += 1) {
            const pecaCancelada = linkedVendidas[unitIndex];
            const pecaDisplay = pecaCancelada || pecaReferencia;
            const precoBaseCancelamento = toNumber(pecaDisplay?.precoML, precoVenda);
            const valoresCancelamento = calculateFinancials(
              precoBaseCancelamento,
              defaults.fretePadrao,
              defaults.taxaPadraoPct,
            );

            if (pecaCancelada && !reservedCancelPecaIds.has(pecaCancelada.id)) {
              reservedCancelPecaIds.add(pecaCancelada.id);
            }

            itens.push({
              entryKey: `${baseKey}-cancel-${unitIndex}`,
              tipo: 'CANCELAMENTO',
              statusLabel,
              pedidoId,
              pedidoNum,
              dataVenda,
              idPeca: pecaCancelada?.idPeca || getFallbackIdPeca(unitIndex),
              descricao: item.produto?.nome || item.descricao || '',
              skuBling,
              quantidade: 1,
              quantidadePedido: quantidade,
              precoVenda,
              frete: fretesUnitarios[unitIndex] || 0,
              taxaPct,
              taxaValor: taxasUnitarias[unitIndex] || 0,
              valorLiq: valorLiqUnitario[unitIndex] || roundMoney(precoVenda),
              encontrada: !!pecaCancelada,
              baixaVinculada: !!pecaCancelada,
              semNotaSaida: pedidoSemNotaSaida(pedido),
              jaVendida: false,
              jaEstornada: false,
              pecaId: pecaCancelada?.id || null,
              pecaIds: pecaCancelada ? [pecaCancelada.id] : [],
              moto: (pecaCancelada?.moto || pecaReferencia?.moto) ? `${(pecaCancelada?.moto || pecaReferencia?.moto).marca} ${(pecaCancelada?.moto || pecaReferencia?.moto).modelo}` : null,
              precoMLAtual: pecaCancelada ? Number(pecaCancelada.precoML) : null,
              fretePadrao: defaults.fretePadrao,
              taxaPadraoPct: defaults.taxaPadraoPct,
              taxaPadraoValor: valoresCancelamento.taxaValor,
              valorLiqPadrao: valoresCancelamento.valorLiq,
            });
          }
          continue;
        }

        const quantidadeJaBaixada = linkedVendidas.length + quantidadeDevolvida;
        const pecasParaVenda = findAvailablePecasForVenda(
          todasPecas,
          skuBling,
          idBling,
          reservedVendaPecaIds,
          Math.max(0, quantidade - quantidadeJaBaixada),
        );

        for (let unitIndex = quantidadeJaBaixada; unitIndex < quantidade; unitIndex += 1) {
          const pendingIndex = unitIndex - quantidadeJaBaixada;
          const pecaVenda = pecasParaVenda[pendingIndex];
          const pecaDisplay = pecaVenda || pecaReferencia;

          itens.push({
            entryKey: `${baseKey}-sale-${unitIndex}`,
            tipo: 'VENDA',
            statusLabel,
            pedidoId,
            pedidoNum,
            dataVenda,
            idPeca: pecaVenda?.idPeca || getFallbackIdPeca(unitIndex),
            descricao: item.produto?.nome || item.descricao || '',
            skuBling,
            quantidade: 1,
            quantidadePedido: quantidade,
            quantidadeJaBaixada,
            precoVenda,
            frete: fretesUnitarios[unitIndex] || 0,
            taxaPct,
            taxaValor: taxasUnitarias[unitIndex] || 0,
            valorLiq: valorLiqUnitario[unitIndex] || roundMoney(precoVenda),
            encontrada: !!pecaVenda,
            baixaVinculada: false,
            jaVendida: false,
            jaEstornada: false,
            pecaId: pecaVenda?.id || null,
            pecaIds: pecaVenda ? [pecaVenda.id] : [],
            moto: (pecaVenda?.moto || pecaDisplay?.moto) ? `${(pecaVenda?.moto || pecaDisplay?.moto).marca} ${(pecaVenda?.moto || pecaDisplay?.moto).modelo}` : null,
            precoMLAtual: pecaDisplay ? Number(pecaDisplay.precoML) : null,
            fretePadrao: defaults.fretePadrao,
            taxaPadraoPct: defaults.taxaPadraoPct,
            taxaPadraoValor: taxasUnitarias[unitIndex] || 0,
            valorLiqPadrao: valorLiqUnitario[unitIndex] || roundMoney(precoVenda),
          });
        }
      }
    }

    return { ok: true, total: itens.length, defaults, itens, numerosNaoEncontrados: resolvidos.naoEncontrados };
}

blingRouter.post('/sync/vendas', async (req, res, next) => {
  try {
    const { dataInicio, dataFim } = req.body;
    // numero(s) do pedido: "633", "630-635" ou "633, 640" (ignora as datas)
    let numeros: string[] | undefined;
    const textoNumeros = String(req.body?.pedidos || '').trim();
    if (textoNumeros) {
      try { numeros = (await import('../lib/bling-pedidos')).interpretarNumeros(textoNumeros); }
      catch (e: any) { return res.status(400).json({ ok: false, error: e?.message || 'Numero de pedido invalido' }); }
    }
    res.json(await montarItensSyncVendas(dataInicio, dataFim, numeros));
  } catch (e) {
    next(e);
  }
});

// Da baixa (venda efetiva) nas pecas: usada pelo botao da tela de Vendas e pela importacao automatica.
// somenteDisponiveis: na importacao automatica so mexe em peca ainda disponivel (nunca reaplica uma venda ja baixada).
export async function baixarPecasVenda(p: { ids: number[]; dataVenda: any; pedidoId?: any; pedidoNum?: any; precoVenda: any; frete: any; taxaValor: any; valorLiq?: any; somenteDisponiveis?: boolean }) {
  const precoML = toNumber(p.precoVenda);
  const freteN = toNumber(p.frete);
  const taxas = toNumber(p.taxaValor);
  const vliq = p.valorLiq !== undefined
    ? toNumber(p.valorLiq)
    : roundMoney(precoML - freteN - taxas);
  const where: any = { id: { in: p.ids } };
  if (p.somenteDisponiveis) where.disponivel = true;

  const atualizadas = await prisma.peca.updateMany({
    where,
    data: {
      disponivel: false,
      emPrejuizo: false,
      dataVenda: new Date(p.dataVenda),
      blingPedidoId: p.pedidoId ? String(p.pedidoId) : null,
      blingPedidoNum: p.pedidoNum ? String(p.pedidoNum) : null,
      precoML,
      valorFrete: freteN,
      valorTaxas: taxas,
      valorLiq: vliq,
    },
  });

  // Aviso de venda por e-mail para marketplaces que nao avisam sozinhos (Magalu, Shopee...). Nao bloqueia a baixa.
  if (atualizadas.count > 0 && p.pedidoId) {
    void import('../lib/venda-marketplace-aviso')
      .then((m) => m.avisarVendaMarketplace({ pedidoId: p.pedidoId, pedidoNum: p.pedidoNum, dataVenda: p.dataVenda, pecaIds: p.ids }))
      .catch((error) => console.error('[venda-marketplace] falha ao avisar:', error?.message || error));
  }

  // Alerta de baixa DETRAN agora e' consolidado no digest periodico (Conf. E-mails -> Processo: Baixa Etiqueta DETRAN).
  let alertaNfeTextoEmailEnviado = false;
  let alertaNfeTextoEmailErro: string | null = null;
  if (atualizadas.count > 0) {
    try {
      const resultadoEmailNfeTexto = await sendNfeTextoEmailIfNeeded(p.ids);
      alertaNfeTextoEmailEnviado = !!resultadoEmailNfeTexto?.sent;
    } catch (error: any) {
      alertaNfeTextoEmailErro = error?.message || String(error);
    }
  }
  return {
    count: atualizadas.count,
    alertaDetranEmailEnviado: false,
    alertaDetranEmailErro: null as string | null,
    alertaNfeTextoEmailEnviado,
    alertaNfeTextoEmailErro,
  };
}

blingRouter.post('/baixar', async (req, res, next) => {
  try {
    const { pecaId, pecaIds, pedidoId, pedidoNum, dataVenda, precoVenda, frete, taxaValor, valorLiq } = req.body;
    const ids = Array.isArray(pecaIds) && pecaIds.length
      ? pecaIds.map((id: any) => Number(id)).filter(Boolean)
      : (pecaId ? [Number(pecaId)] : []);

    if (!ids.length || !dataVenda) {
      return res.status(400).json({ error: 'pecaId/pecaIds e dataVenda sao obrigatorios' });
    }

    const resultado = await baixarPecasVenda({ ids, dataVenda, pedidoId, pedidoNum, precoVenda, frete, taxaValor, valorLiq });
    res.json({
      ok: true,
      alertaDetranEmailEnviado: resultado.alertaDetranEmailEnviado,
      alertaDetranEmailErro: resultado.alertaDetranEmailErro,
      alertaNfeTextoEmailEnviado: resultado.alertaNfeTextoEmailEnviado,
      alertaNfeTextoEmailErro: resultado.alertaNfeTextoEmailErro,
    });
  } catch (e) {
    next(e);
  }
});

// ───────────── Importacao automatica das vendas (a cada 5 min, so hoje e ontem) ─────────────
// Faz o que o botao "Buscar vendas" + "Baixar" faz, mas so para VENDAS ja casadas com uma peca disponivel (valores padrao do
// Bling: preco, frete e taxa do pedido). Cancelamentos, sucata e itens nao encontrados continuam manuais pelo botao Vendas.
const importacaoVendasAutoStatus: any = { ultimaExecucao: null, periodo: null, vendasBaixadas: 0, ignoradas: 0, erro: null, rodando: false };
function dataSaoPaulo(offsetDias: number) {
  const d = new Date(Date.now() + offsetDias * 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export async function importarVendasAutomatico() {
  if (importacaoVendasAutoStatus.rodando) return;
  importacaoVendasAutoStatus.rodando = true;
  try {
    const dataFim = dataSaoPaulo(0);
    const dataInicio = dataSaoPaulo(-1);
    const resultado = await montarItensSyncVendas(dataInicio, dataFim);
    const candidatos = (resultado.itens as any[]).filter((i) => i.tipo === 'VENDA' && i.encontrada && !i.jaVendida && (i.pecaId || (i.pecaIds || []).length));
    let baixadas = 0;
    for (const item of candidatos) {
      const ids = (item.pecaIds && item.pecaIds.length ? item.pecaIds : [item.pecaId]).map((x: any) => Number(x)).filter(Boolean);
      const r = await baixarPecasVenda({
        ids, dataVenda: item.dataVenda, pedidoId: item.pedidoId, pedidoNum: item.pedidoNum,
        precoVenda: item.precoVenda, frete: item.frete, taxaValor: item.taxaValor, valorLiq: item.valorLiq,
        somenteDisponiveis: true,
      });
      if (r.count > 0) {
        baixadas += 1;
        console.log(`[bling/auto-vendas] baixa automatica: ${item.idPeca} · pedido ${item.pedidoNum}`);
      }
    }
    Object.assign(importacaoVendasAutoStatus, {
      ultimaExecucao: new Date().toISOString(), periodo: `${dataInicio} a ${dataFim}`,
      vendasBaixadas: baixadas, ignoradas: (resultado.itens as any[]).length - candidatos.length, erro: null,
    });
  } catch (e: any) {
    Object.assign(importacaoVendasAutoStatus, { ultimaExecucao: new Date().toISOString(), erro: e?.message || String(e) });
    console.error('[bling/auto-vendas] falhou:', e?.message || e);
  } finally {
    importacaoVendasAutoStatus.rodando = false;
  }
}

// Roda a importacao de vendas e espera terminar (se ja estiver rodando, espera essa execucao). Usada antes de equalizar o estoque do Bling,
// para o total do sistema ja contar as vendas mais recentes.
export async function garantirImportacaoVendasAtualizada() {
  const limite = Date.now() + 90_000;
  while (importacaoVendasAutoStatus.rodando && Date.now() < limite) await sleep(1500);
  await importarVendasAutomatico();
  if (importacaoVendasAutoStatus.erro) throw new Error(`Nao foi possivel atualizar a importacao de vendas: ${importacaoVendasAutoStatus.erro}`);
}

export function startImportacaoVendasAutomatica() {
  setTimeout(() => { void importarVendasAutomatico(); }, 3 * 60 * 1000);
  setInterval(() => { void importarVendasAutomatico(); }, 5 * 60 * 1000);
}

blingRouter.get('/importacao-automatica/status', (_req, res) => { res.json({ ok: true, ...importacaoVendasAutoStatus }); });

// Cancelamento SEM nota fiscal de saida emitida = cancelamento normal (a peca nunca saiu): nao e devolucao.
// O pedido de venda do Bling traz notaFiscal.id quando ha NF vinculada; sem NF o id vem 0/ausente.
function pedidoSemNotaSaida(pedido: any): boolean {
  if (!pedido || typeof pedido !== 'object') return false;
  const nf: any = pedido.notaFiscal;
  const idNf = Number(nf?.id ?? nf ?? 0);
  return !(Number.isFinite(idNf) && idNf > 0);
}

blingRouter.post('/aprovar-cancelamento', async (req, res, next) => {
  try {
    const { pecaId, pecaIds } = req.body;
    const ids = Array.isArray(pecaIds) && pecaIds.length
      ? pecaIds.map((id) => Number(id)).filter(Boolean)
      : (pecaId ? [Number(pecaId)] : []);
    if (!ids.length) return res.status(400).json({ error: 'pecaId/pecaIds obrigatorio' });

    const cfg = await getConfig();
    const defaults = getProdutoDefaults(cfg);
    const peca = await prisma.peca.findFirst({
      where: { id: { in: ids } },
      select: { id: true, precoML: true, blingPedidoId: true },
    });

    if (!peca) return res.status(404).json({ error: 'Peca nao encontrada' });

    const precoML = toNumber(peca.precoML);
    const financials = calculateFinancials(precoML, defaults.fretePadrao, defaults.taxaPadraoPct);

    // Confere no Bling (nao confia so na tela) se o pedido tem NF de saida. Sem NF = cancelamento normal. Se a consulta falhar, segue o fluxo antigo (devolucao).
    let semNotaSaida = false;
    try {
      if (peca.blingPedidoId) {
        const det = await blingReq(`/pedidos/vendas/${peca.blingPedidoId}`) as any;
        semNotaSaida = pedidoSemNotaSaida(det?.data);
      }
    } catch (e: any) { console.error('[cancelamento] nao foi possivel conferir a NF de saida:', e?.message || e); }

    if (semNotaSaida) {
      // Cancelamento normal: a peca volta ao estoque na hora, sem passar por Pendencias > Devolucoes e sem mexer no estoque do Bling
      // (o proprio Bling ja devolveu a unidade ao saldo ao cancelar o pedido; saldo do Bling e do sistema continuam iguais).
      const resultSimples = await cancelarVendaComDevolucaoEtiqueta(ids, {
        observacoes: 'Cancelamento de venda sem nota fiscal de saida (nao e devolucao).',
        cancelamentoSimples: true,
        resolveFinancials: () => ({
          valorFrete: defaults.fretePadrao,
          valorTaxas: financials.taxaValor,
          valorLiq: financials.valorLiq,
        }),
      });
      try { await agendarVerificacaoPosCancelamento(ids); } catch (e: any) { console.error('[cancelamento] nao foi possivel agendar a verificacao:', e?.message || e); }
      return res.json({
        ok: true, ids, defaults, semNotaSaida: true,
        devolucoesCriadas: resultSimples.devolucoesCriadas,
        etiquetasPendentes: resultSimples.etiquetasPendentes,
        avisoBling: null,
        ajusteBling: null,
      });
    }

    const result = await cancelarVendaComDevolucaoEtiqueta(ids, {
      observacoes: 'Cancelamento de venda aprovado pela tela Vendas Bling.',
      enviarParaRevisao: true,
      resolveFinancials: () => ({
        valorFrete: defaults.fretePadrao,
        valorTaxas: financials.taxaValor,
        valorLiq: financials.valorLiq,
      }),
    });

    // O Bling devolve a unidade ao saldo quando o pedido e cancelado; a peca fica em revisao, entao damos saida nessa quantidade (por SKU base)
    let avisoBling: string | null = null;
    let ajusteBling: string | null = null;
    try {
      const rev = await (await import('../lib/pecas-revisao')).processarSaidaBling(ids);
      ajusteBling = rev.ajustes.map((a) => a.texto).join(' | ') || null;
      if (rev.erros.length) avisoBling = `Estoque do Bling nao foi atualizado (tente de novo em Pendencias > Devolucoes): ${rev.erros.join(' | ')}`;
    } catch (e: any) {
      avisoBling = `Estoque do Bling nao foi atualizado: ${e?.message || e}`;
    }

    // Daqui a 5 minutos a auditoria confere os SKUs envolvidos (fica no log como verificacao automatica do cancelamento)
    try { await agendarVerificacaoPosCancelamento(ids); } catch (e: any) { console.error('[cancelamento] nao foi possivel agendar a verificacao:', e?.message || e); }

    res.json({
      ok: true,
      ids,
      defaults,
      devolucoesCriadas: result.devolucoesCriadas,
      etiquetasPendentes: result.etiquetasPendentes,
      avisoBling,
      ajusteBling,
    });
  } catch (e) {
    next(e);
  }
});
