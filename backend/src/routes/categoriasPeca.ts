// /categorias-peca — cadastro das categorias de peca (Relatorios > Curva ABC) e classificacao dos SKUs com revisao.
import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { baseSkuCategoria, categoriasGravadasPorSku, classificadorAtual, definirFonteCategorias, fonteCategorias, garantirTabelasCategoriaPeca, listarCategoriasPeca, reaplicarRegras, sincronizarSkusNovos } from '../lib/categoriasPeca';

export const categoriasPecaRouter = Router();

const texto = (v: any, max = 8000) => String(v ?? '').trim().slice(0, max);

categoriasPecaRouter.get('/', async (_req, res, next) => {
  try {
    const categorias = await listarCategoriasPeca();
    const contagem = await prisma.$queryRaw<{ categoriaId: number; n: number }[]>`SELECT "categoriaId", COUNT(*)::int AS n FROM "SkuCategoriaPeca" GROUP BY "categoriaId"`;
    const porId = new Map(contagem.map((c) => [Number(c.categoriaId), Number(c.n)]));
    res.json({ ok: true, categorias: categorias.map((c) => ({ ...c, skus: porId.get(c.id) || 0 })) });
  } catch (e) { next(e); }
});

// body { id?, nome, itens, observacao, padrao } — sem id cria; com id altera.
categoriasPecaRouter.post('/', async (req, res, next) => {
  try {
    const id = Number(req.body?.id) || 0;
    const nome = texto(req.body?.nome, 80);
    const itens = texto(req.body?.itens);
    const observacao = texto(req.body?.observacao, 1000);
    const padrao = Boolean(req.body?.padrao);
    if (!nome) return res.status(400).json({ ok: false, error: 'Informe o nome da categoria.' });

    const atuais = await listarCategoriasPeca();
    if (atuais.some((c) => c.id !== id && c.nome.toLowerCase() === nome.toLowerCase())) {
      return res.status(400).json({ ok: false, error: 'Já existe uma categoria com esse nome.' });
    }
    const atual = atuais.find((c) => c.id === id);
    if (id && !atual) return res.status(404).json({ ok: false, error: 'Categoria não encontrada.' });
    if (atual?.padrao && !padrao) return res.status(400).json({ ok: false, error: 'Sempre precisa existir uma categoria padrão: marque outra como padrão primeiro.' });

    if (padrao) await prisma.$executeRaw`UPDATE "CategoriaPeca" SET "padrao" = false WHERE "padrao" = true`;
    if (id) {
      await prisma.$executeRaw`UPDATE "CategoriaPeca" SET "nome" = ${nome}, "itens" = ${itens}, "observacao" = ${observacao}, "padrao" = ${padrao}, "atualizadoEm" = now() WHERE "id" = ${id}`;
    } else {
      const ordem = atuais.reduce((m, c) => Math.max(m, c.ordem), 0) + 1;
      await prisma.$executeRaw`INSERT INTO "CategoriaPeca" ("nome", "ordem", "itens", "observacao", "padrao") VALUES (${nome}, ${ordem}, ${itens}, ${observacao}, ${padrao})`;
    }
    // mexeu em categoria/palavras: refaz sozinho tudo que veio de regra (o que voce escolheu a mao fica)
    const r = await reaplicarRegras();
    res.json({ ok: true, reclassificados: r.novos + r.alterados });
  } catch (e) { next(e); }
});

// Excluir: os SKUs gravados nela voltam a ficar sem categoria (aparecem de novo pra classificar).
categoriasPecaRouter.delete('/:id', async (req, res, next) => {
  try {
    await garantirTabelasCategoriaPeca();
    const id = Number(req.params.id) || 0;
    const atual = (await listarCategoriasPeca()).find((c) => c.id === id);
    if (!atual) return res.status(404).json({ ok: false, error: 'Categoria não encontrada.' });
    if (atual.padrao) return res.status(400).json({ ok: false, error: 'A categoria padrão não pode ser excluída. Marque outra como padrão antes.' });
    const liberados = await prisma.$executeRaw`DELETE FROM "SkuCategoriaPeca" WHERE "categoriaId" = ${id}`;
    await prisma.$executeRaw`DELETE FROM "CategoriaPeca" WHERE "id" = ${id}`;
    await reaplicarRegras(); // os SKUs que estavam nela caem em outra categoria pela regra
    res.json({ ok: true, skusLiberados: liberados });
  } catch (e) { next(e); }
});

// Todos os SKUs base (estoque, vendidos e pre-cadastro) com o que esta gravado e o que a regra sugere. Nao grava nada.
categoriasPecaRouter.get('/skus', async (_req, res, next) => {
  try {
    await sincronizarSkusNovos();
    const classificar = await classificadorAtual();
    const gravadas = await categoriasGravadasPorSku();
    const pecas = await prisma.peca.findMany({ select: { idPeca: true, descricao: true, motoId: true }, orderBy: { idPeca: 'asc' } });
    const cadastros: any[] = await (prisma as any).cadastroPeca.findMany({ where: { status: 'pre_cadastro' }, select: { idPeca: true, descricao: true, motoId: true }, orderBy: { idPeca: 'asc' } });
    const motos = await prisma.moto.findMany({ select: { id: true, marca: true, modelo: true }, orderBy: { id: 'desc' } });

    const itens = new Map<string, any>();
    const incluir = (linha: any, preCadastro: boolean) => {
      const sku = baseSkuCategoria(linha.idPeca);
      if (!sku || itens.has(sku)) return;
      const sugestao = classificar(linha.descricao || '');
      const g = gravadas.get(sku);
      itens.set(sku, {
        sku, descricao: linha.descricao || '', motoId: linha.motoId, preCadastro,
        categoriaId: g?.categoriaId ?? null, origem: g?.origem ?? null,
        sugestaoId: sugestao.categoriaId, termo: sugestao.termo, noPadrao: sugestao.noPadrao,
      });
    };
    pecas.forEach((p) => incluir(p, false));
    cadastros.forEach((c) => incluir(c, true));

    res.json({ ok: true, itens: Array.from(itens.values()), motos: motos.map((m) => ({ id: m.id, nome: `#${m.id} · ${m.marca} ${m.modelo}` })) });
  } catch (e) { next(e); }
});

// body { itens: [{ sku, categoriaId, origem }] } — grava a classificacao conferida na tela.
categoriasPecaRouter.post('/skus', async (req, res, next) => {
  try {
    const validas = new Set<number>((await listarCategoriasPeca()).map((c) => c.id));
    const porSku = new Map<string, { sku: string; categoriaId: number; origem: string }>();
    for (const i of (Array.isArray(req.body?.itens) ? req.body.itens : [])) {
      const sku = baseSkuCategoria(i?.sku);
      const categoriaId = Number(i?.categoriaId) || 0;
      if (sku && validas.has(categoriaId)) porSku.set(sku, { sku, categoriaId, origem: i?.origem === 'manual' ? 'manual' : 'regra' });
    }
    const lista = Array.from(porSku.values());
    for (let ini = 0; ini < lista.length; ini += 500) {
      const lote = lista.slice(ini, ini + 500);
      const valores: any[] = [];
      const linhas = lote.map((l, i) => {
        valores.push(l.sku, l.categoriaId, l.origem);
        const b = i * 3;
        return `($${b + 1}, $${b + 2}::int, $${b + 3}, now())`;
      });
      await prisma.$executeRawUnsafe(
        `INSERT INTO "SkuCategoriaPeca" ("sku", "categoriaId", "origem", "atualizadoEm") VALUES ${linhas.join(', ')}
         ON CONFLICT ("sku") DO UPDATE SET "categoriaId" = EXCLUDED."categoriaId", "origem" = EXCLUDED."origem", "atualizadoEm" = now()`,
        ...valores,
      );
    }
    res.json({ ok: true, gravados: lista.length });
  } catch (e) { next(e); }
});

// ── de onde os relatorios tiram as categorias: 'propria' (estas 11) ou 'nuvemshop' (jeito antigo) — troca na hora, sem deploy ──
categoriasPecaRouter.get('/config', async (_req, res, next) => {
  try { res.json({ ok: true, fonte: await fonteCategorias() }); } catch (e) { next(e); }
});
categoriasPecaRouter.post('/config', async (req, res, next) => {
  try {
    const fonte = req.body?.fonte === 'nuvemshop' ? 'nuvemshop' : 'propria';
    await definirFonteCategorias(fonte);
    res.json({ ok: true, fonte });
  } catch (e) { next(e); }
});

// Mapa SKU -> categoria pra telas (coluna do Estoque etc). Ja classifica os SKUs novos.
categoriasPecaRouter.get('/mapa', async (_req, res, next) => {
  try {
    await sincronizarSkusNovos();
    const categorias = (await listarCategoriasPeca()).map((c) => ({ id: c.id, nome: c.nome, ordem: c.ordem }));
    const gravadas = await categoriasGravadasPorSku();
    const porSku: Record<string, number> = {};
    gravadas.forEach((g, sku) => { porSku[sku] = g.categoriaId; });
    res.json({ ok: true, categorias, porSku });
  } catch (e) { next(e); }
});

// Sugestao pra uma descricao (campo Categoria do pre-cadastro). Nao grava.
categoriasPecaRouter.post('/sugerir', async (req, res, next) => {
  try {
    const classificar = await classificadorAtual();
    const s = classificar(texto(req.body?.descricao, 500));
    res.json({ ok: true, categoriaId: s.categoriaId, termo: s.termo, noPadrao: s.noPadrao });
  } catch (e) { next(e); }
});

// Categoria de 1 SKU. Se ainda nao tem, classifica pela descricao (?descricao= ou a do cadastro/estoque) e ja grava como 'regra'.
categoriasPecaRouter.get('/sku/:sku', async (req, res, next) => {
  try {
    const sku = baseSkuCategoria(req.params.sku);
    if (!sku) return res.status(400).json({ ok: false, error: 'Informe o SKU.' });
    const classificar = await classificadorAtual();
    const gravadas = await categoriasGravadasPorSku();
    let descricao = texto(req.query?.descricao, 500);
    if (!descricao) {
      const p = await prisma.peca.findFirst({ where: { idPeca: { startsWith: sku } }, select: { descricao: true } });
      const c: any = p ? null : await (prisma as any).cadastroPeca.findFirst({ where: { idPeca: { startsWith: sku } }, select: { descricao: true } });
      descricao = String(p?.descricao || c?.descricao || '');
    }
    const sugestao = classificar(descricao);
    let g = gravadas.get(sku);
    if (!g && sugestao.categoriaId) {
      await prisma.$executeRaw`INSERT INTO "SkuCategoriaPeca" ("sku", "categoriaId", "origem", "atualizadoEm") VALUES (${sku}, ${sugestao.categoriaId}, 'regra', now()) ON CONFLICT ("sku") DO NOTHING`;
      g = { categoriaId: sugestao.categoriaId, origem: 'regra' };
    }
    res.json({ ok: true, sku, categoriaId: g?.categoriaId ?? null, origem: g?.origem ?? null, sugestaoId: sugestao.categoriaId, termo: sugestao.termo, noPadrao: sugestao.noPadrao });
  } catch (e) { next(e); }
});

// body { categoriaId } = escolha manual (nunca mais mexida pela regra) | { auto: true, descricao } = volta pra regra e reclassifica pela descricao.
categoriasPecaRouter.post('/sku/:sku', async (req, res, next) => {
  try {
    const sku = baseSkuCategoria(req.params.sku);
    if (!sku) return res.status(400).json({ ok: false, error: 'Informe o SKU.' });
    const cats = await listarCategoriasPeca();
    let categoriaId = Number(req.body?.categoriaId) || 0;
    let origem = 'manual';
    if (req.body?.auto) {
      const gravadas = await categoriasGravadasPorSku();
      if (gravadas.get(sku)?.origem === 'manual' && !req.body?.forcar) return res.json({ ok: true, sku, categoriaId: gravadas.get(sku)!.categoriaId, origem: 'manual' });
      categoriaId = (await classificadorAtual())(texto(req.body?.descricao, 500)).categoriaId || 0;
      origem = 'regra';
    }
    if (!cats.some((c) => c.id === categoriaId)) return res.status(400).json({ ok: false, error: 'Categoria inválida.' });
    await prisma.$executeRaw`INSERT INTO "SkuCategoriaPeca" ("sku", "categoriaId", "origem", "atualizadoEm") VALUES (${sku}, ${categoriaId}, ${origem}, now()) ON CONFLICT ("sku") DO UPDATE SET "categoriaId" = EXCLUDED."categoriaId", "origem" = EXCLUDED."origem", "atualizadoEm" = now()`;
    res.json({ ok: true, sku, categoriaId, origem });
  } catch (e) { next(e); }
});
