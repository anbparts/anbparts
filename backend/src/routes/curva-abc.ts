import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { sugerirCategoriasSemIA } from '../lib/sugestaoCategoria';
import { fonteCategorias, linhasCategoriaPropria } from '../lib/categoriasPeca';

export const curvaAbcRouter = Router();

export function baseSku(value: any) {
  return String(value || '').replace(/-\d+$/, '').toUpperCase().trim();
}

type ModoAbc = 'todas' | 'principal' | 'especifica';
type Contexto = { mapa: Map<string, string>; modo: ModoAbc; parentByNome: Map<string, string> };

// Carrega mapa de unificação, modo de contagem e a hierarquia (nome→nome do pai) da Nuvemshop.
// Com as categorias de peca da ANB (fonte 'propria') cada SKU tem 1 categoria so: nao ha unificacao nem modo de contagem.
export async function carregarUnificacao(): Promise<Contexto> {
  const mapa = new Map<string, string>();
  const parentByNome = new Map<string, string>();
  let modo: ModoAbc = 'todas';
  if ((await fonteCategorias()) === 'propria') return { mapa, modo, parentByNome };
  try {
    const rows = await prisma.$queryRaw<{ origem: string; destino: string }[]>`
      SELECT "origem", "destino" FROM "CategoriaUnificacao"
    `;
    for (const r of rows) {
      const o = String(r.origem || '').trim().toLowerCase();
      const d = String(r.destino || '').trim();
      if (o && d) mapa.set(o, d);
    }
  } catch { /* tabela ainda nao migrada */ }
  try {
    const cfg = await prisma.$queryRaw<{ curvaAbcModoMultiplas: string }[]>`
      SELECT "curvaAbcModoMultiplas" FROM "ConfiguracaoGeral"
    `;
    const m = cfg?.[0]?.curvaAbcModoMultiplas;
    if (m === 'principal' || m === 'especifica') modo = m;
  } catch { /* coluna ainda nao migrada */ }
  try {
    const cats = await prisma.$queryRaw<{ categoriaId: string; nome: string; parentId: string }[]>`
      SELECT "categoriaId", "nome", "parentId" FROM "NuvemshopCategoria"
    `;
    const idToNome = new Map<string, string>();
    for (const c of cats) idToNome.set(String(c.categoriaId), String(c.nome || '').trim());
    for (const c of cats) {
      const nomeL = String(c.nome || '').trim().toLowerCase();
      const paiNome = c.parentId ? idToNome.get(String(c.parentId)) : '';
      if (nomeL && paiNome) parentByNome.set(nomeL, paiNome.trim().toLowerCase());
    }
  } catch { /* tabela ainda nao migrada */ }
  return { mapa, modo, parentByNome };
}

// Aplica a unificação a um nome de categoria (usa o destino se houver regra).
function unificarNome(mapa: Map<string, string>, nome: string) {
  const limpo = String(nome || '').trim();
  return mapa.get(limpo.toLowerCase()) || limpo;
}

// No modo "especifica": remove das categorias de um SKU as que são ancestrais (pai/avô)
// de outra categoria presente — a peça fica só na(s) mais específica(s).
function removerAncestrais(nomes: string[], parentByNome: Map<string, string>): string[] {
  if (nomes.length < 2) return nomes;
  const ehAncestralDeOutro = (candidato: string) => {
    const alvo = candidato.trim().toLowerCase();
    return nomes.some((outro) => {
      if (outro.trim().toLowerCase() === alvo) return false;
      let cur = parentByNome.get(outro.trim().toLowerCase());
      const guard = new Set<string>();
      while (cur && !guard.has(cur)) {
        if (cur === alvo) return true;
        guard.add(cur);
        cur = parentByNome.get(cur);
      }
      return false;
    });
  };
  return nomes.filter((n) => !ehAncestralDeOutro(n));
}

// Profundidade de um nome na hierarquia (nº de ancestrais) — quanto maior, mais específica.
function profundidade(nome: string, parentByNome: Map<string, string>): number {
  let d = 0;
  let cur = parentByNome.get(String(nome || '').trim().toLowerCase());
  const guard = new Set<string>();
  while (cur && !guard.has(cur)) { d++; guard.add(cur); cur = parentByNome.get(cur); }
  return d;
}

// Categorias efetivas de um SKU aplicando modo + unificação (usada pelo relatório e pelo drill-down).
export function categoriasEfetivas(rawNomes: string[] | undefined, ctx: Contexto): string[] {
  if (!rawNomes || !rawNomes.length) return ['Sem categoria'];

  // "Mais específica": SEMPRE 1 categoria por SKU (nunca conta 2x). Remove os pais quando há filha
  // e, se ainda sobrar mais de uma, escolhe a mais específica (maior profundidade na hierarquia).
  if (ctx.modo === 'especifica') {
    let nomes = removerAncestrais(rawNomes, ctx.parentByNome);
    if (!nomes.length) nomes = rawNomes;
    let escolhida = nomes[0];
    let melhorProf = profundidade(escolhida, ctx.parentByNome);
    for (const n of nomes.slice(1)) {
      const p = profundidade(n, ctx.parentByNome);
      if (p > melhorProf) { escolhida = n; melhorProf = p; }
    }
    const u = unificarNome(ctx.mapa, escolhida); // respeita o agrupamento que você configurou
    return [u || 'Sem categoria'];
  }

  const out: string[] = [];
  for (const n of rawNomes) {
    const u = unificarNome(ctx.mapa, n);
    if (u && !out.includes(u)) out.push(u);
  }
  if (!out.length) return ['Sem categoria'];
  if (ctx.modo === 'principal') return [out[0]]; // conta só na 1ª categoria
  return out; // 'todas'
}

// Linhas sku/categoria que alimentam os relatorios: as categorias de peca da ANB (padrao) ou as da Nuvemshop (jeito antigo),
// conforme a chave em Curva ABC > Categorias de Peça. Pode lancar erro se a tabela da Nuvemshop nao existir (quem chama trata).
async function linhasCategoria(): Promise<{ sku: string; nome: string; atualizadoEm: Date }[]> {
  if ((await fonteCategorias()) === 'propria') return linhasCategoriaPropria();
  return prisma.$queryRaw<{ sku: string; nome: string; atualizadoEm: Date }[]>`
    SELECT "sku", "nome", "atualizadoEm" FROM "SkuCategoria" ORDER BY "id" ASC
  `;
}

// Carrega, pra TODOS os SKUs com categoria na Nuvemshop/manual, as categorias efetivas ja
// aplicando modo (todas/principal/especifica) + unificacao configurados na Curva ABC. Reusado
// fora deste arquivo (ex.: Faturamento Geral) pra que qualquer drill-down "por categoria"
// bata exatamente com o que esta configurado aqui, sem duplicar a regra em outro lugar.
export async function carregarCategoriasEfetivasPorSku(): Promise<Map<string, string[]>> {
  const ctx = await carregarUnificacao();
  let catRows: { sku: string; nome: string }[] = [];
  try {
    catRows = await linhasCategoria();
  } catch {
    return new Map();
  }
  const rawPorSku = new Map<string, string[]>();
  for (const r of catRows) {
    const sku = baseSku(r.sku);
    if (!rawPorSku.has(sku)) rawPorSku.set(sku, []);
    const nome = String(r.nome || '').trim();
    if (nome && !rawPorSku.get(sku)!.includes(nome)) rawPorSku.get(sku)!.push(nome);
  }
  const categoriasPorSku = new Map<string, string[]>();
  for (const [sku, raw] of rawPorSku.entries()) categoriasPorSku.set(sku, categoriasEfetivas(raw, ctx));
  return categoriasPorSku;
}

// GET /curva-abc/relatorio?motoId=&dataDe=&dataAte=
// Agrega as pecas por categoria (tabela SkuCategoria, alimentada pela tela Produtos Nuvemshop).
// SKU com multiplas categorias conta em todas (modo padrao da Entrega 1); os totais gerais
// usam pecas unicas. Periodo filtra apenas as VENDAS (dataVenda); estoque e sempre o atual.
curvaAbcRouter.get('/relatorio', async (req, res, next) => {
  try {
    const motoId = Number(req.query?.motoId) || 0;
    const dataDe = String(req.query?.dataDe || '').trim();
    const dataAte = String(req.query?.dataAte || '').trim();
    const skuFiltro = baseSku(req.query?.sku);
    const vendaDe = dataDe ? new Date(`${dataDe}T00:00:00.000Z`) : null;
    const vendaAte = dataAte ? new Date(`${dataAte}T23:59:59.999Z`) : null;

    const ctx = await carregarUnificacao();
    const modo = ctx.modo;

    // Categorias por SKU (raw SQL: tolera client Prisma local desatualizado).
    // ORDER BY id: preserva a ordem de cadastro — no modo 'principal' vale a 1ª categoria do SKU.
    let catRows: { sku: string; nome: string; atualizadoEm: Date }[] = [];
    try {
      catRows = await linhasCategoria();
    } catch {
      return res.json({ ok: true, semTabela: true, categorias: [], totais: null, atualizadoEm: null });
    }

    // Nomes CRUS por SKU (modo/unificação são aplicados depois por categoriasEfetivas).
    const rawPorSku = new Map<string, string[]>();
    let atualizadoEm: Date | null = null;
    for (const r of catRows) {
      const sku = baseSku(r.sku);
      if (!rawPorSku.has(sku)) rawPorSku.set(sku, []);
      const nome = String(r.nome || '').trim();
      if (nome && !rawPorSku.get(sku)!.includes(nome)) rawPorSku.get(sku)!.push(nome);
      if (r.atualizadoEm && (!atualizadoEm || r.atualizadoEm > atualizadoEm)) atualizadoEm = r.atualizadoEm;
    }
    const categoriasPorSku = new Map<string, string[]>();
    for (const [sku, raw] of rawPorSku.entries()) categoriasPorSku.set(sku, categoriasEfetivas(raw, ctx));

    const pecas = await prisma.peca.findMany({
      where: {
        emPrejuizo: false,
        ...(motoId ? { motoId } : {}),
        ...(skuFiltro ? { idPeca: { startsWith: skuFiltro } } : {}),
      },
      select: { idPeca: true, descricao: true, disponivel: true, dataVenda: true, precoML: true, valorLiq: true },
    });

    type Agg = {
      skus: Set<string>; unidades: number; emEstoque: number; vendidas: number;
      receita: number; receitaLiq: number;
    };
    const novoAgg = (): Agg => ({ skus: new Set(), unidades: 0, emEstoque: 0, vendidas: 0, receita: 0, receitaLiq: 0 });
    const porCategoria = new Map<string, Agg>();
    const geral = novoAgg();

    for (const p of pecas) {
      const sku = baseSku(p.idPeca);
      const vendidaNoPeriodo = !p.disponivel && !!p.dataVenda
        && (!vendaDe || p.dataVenda >= vendaDe)
        && (!vendaAte || p.dataVenda <= vendaAte);
      const receita = vendidaNoPeriodo ? Number(p.precoML) || 0 : 0;
      const receitaLiq = vendidaNoPeriodo ? Number(p.valorLiq) || 0 : 0;

      // Já resolvido por categoriasEfetivas (aplica modo todas/principal/especifica + unificação).
      const nomes = categoriasPorSku.get(sku) || ['Sem categoria'];
      for (const nome of nomes) {
        if (!porCategoria.has(nome)) porCategoria.set(nome, novoAgg());
        const agg = porCategoria.get(nome)!;
        agg.skus.add(sku);
        agg.unidades += 1;
        if (p.disponivel) agg.emEstoque += 1;
        if (vendidaNoPeriodo) { agg.vendidas += 1; agg.receita += receita; agg.receitaLiq += receitaLiq; }
      }

      // Totais gerais por peca unica (sem duplicar por categoria)
      geral.skus.add(sku);
      geral.unidades += 1;
      if (p.disponivel) geral.emEstoque += 1;
      if (vendidaNoPeriodo) { geral.vendidas += 1; geral.receita += receita; geral.receitaLiq += receitaLiq; }
    }

    const round2 = (n: number) => Math.round(n * 100) / 100;
    const categorias = Array.from(porCategoria.entries()).map(([nome, a]) => ({
      nome,
      skus: a.skus.size,
      unidades: a.unidades,
      emEstoque: a.emEstoque,
      vendidas: a.vendidas,
      receita: round2(a.receita),
      receitaLiq: round2(a.receitaLiq),
      giroPct: a.unidades ? Math.round((a.vendidas / a.unidades) * 100) : 0,
    }));

    const skusCategorizado = new Set(Array.from(geral.skus).filter((s) => categoriasPorSku.has(s))).size;

    // Detalhe do SKU filtrado: categorias cruas (Nuvemshop/manual) × onde ele conta (após modo+unificação)
    let skuInfo: any = null;
    if (skuFiltro) {
      const desc = pecas.find((p) => baseSku(p.idPeca) === skuFiltro)?.descricao || '';
      const raw = rawPorSku.get(skuFiltro) || [];
      const efetivas = raw.length ? categoriasEfetivas(raw, ctx) : ['Sem categoria'];
      skuInfo = {
        sku: skuFiltro,
        descricao: desc,
        encontrada: pecas.some((p) => baseSku(p.idPeca) === skuFiltro),
        categoriasNuvemshop: raw,
        contaEm: efetivas,
        emVariasCategorias: efetivas.filter((n) => n !== 'Sem categoria').length > 1,
      };
    }

    res.json({
      ok: true,
      atualizadoEm,
      modo,
      skuInfo,
      categorias,
      totais: {
        categorias: categorias.filter((c) => c.nome !== 'Sem categoria').length,
        skus: geral.skus.size,
        skusCategorizado,
        skusSemCategoria: geral.skus.size - skusCategorizado,
        unidades: geral.unidades,
        emEstoque: geral.emEstoque,
        vendidas: geral.vendidas,
        receita: round2(geral.receita),
        receitaLiq: round2(geral.receitaLiq),
        giroPct: geral.unidades ? Math.round((geral.vendidas / geral.unidades) * 100) : 0,
      },
    });
  } catch (e) { next(e); }
});

// GET /curva-abc/markup?motoId= — Estoque > Markup (so o Bruno). Custo = precoCompra da moto (nao existe custo por peca/segmento),
// entao cada segmento mostra quanto vende/liquida e quanto do CUSTO DA MOTO ele "paga". Segmentos = mesmas categorias (com
// unificacao e modo) da Curva ABC. Vendidas e estoque sao separados; pecas em prejuizo e sucata ficam de fora.
// Sem motoId devolve so o resumo das motos (comparativo); com motoId devolve tambem os segmentos com as pecas.
curvaAbcRouter.get('/markup', async (req: any, res, next) => {
  try {
    const u = req.authUser || {};
    const permEstoque = u.permissions?.estoque;
    const liberado = String(u.username || '').trim().toLowerCase() === 'bruno' || Boolean(u.isAdmin) || (Array.isArray(permEstoque) && permEstoque.includes('markup'));
    if (!liberado) return res.status(403).json({ ok: false, error: 'Seu usuario nao tem permissao para a aba Markup.' });
    const motoId = Number(req.query?.motoId) || 0;
    const num = (v: any) => Number(v) || 0;
    type Lado = { qtd: number; bruto: number; liq: number };
    const lado = (): Lado => ({ qtd: 0, bruto: 0, liq: 0 });

    const motos = await prisma.moto.findMany({ select: { id: true, marca: true, modelo: true, ano: true, cor: true, precoCompra: true }, orderBy: { id: 'desc' } });
    const pecas = await prisma.peca.findMany({
      where: { emPrejuizo: false, sucata: false } as any, // cast: client Prisma local pode estar desatualizado (sucata existe no schema)
      select: { id: true, idPeca: true, motoId: true, descricao: true, disponivel: true, dataVenda: true, precoML: true, valorLiq: true },
    });

    const resumo = new Map<number, { vendidas: Lado; estoque: Lado }>();
    for (const m of motos) resumo.set(m.id, { vendidas: lado(), estoque: lado() });
    for (const p of pecas) {
      const r = resumo.get(p.motoId);
      if (!r) continue;
      const l = p.disponivel ? r.estoque : r.vendidas;
      l.qtd += 1; l.bruto += num(p.precoML); l.liq += num(p.valorLiq);
    }
    // codigo (prefixo do SKU) configurado pra cada moto, o mesmo que aparece na 1a coluna da pagina Motos
    const cfgPrefixos: any = await prisma.blingConfig.findFirst({ select: { prefixos: true } }).catch(() => null);
    const prefixoPorMoto = new Map<number, string>(
      (Array.isArray(cfgPrefixos?.prefixos) ? cfgPrefixos.prefixos : []).filter((p: any) => p?.motoId && p?.prefixo).map((p: any) => [Number(p.motoId), String(p.prefixo).toUpperCase()] as [number, string]),
    );
    const lista = motos.map((m) => {
      const r = resumo.get(m.id)!;
      return {
        id: m.id,
        prefixo: prefixoPorMoto.get(m.id) || null,
        nome: `${m.marca} ${m.modelo}${m.ano ? ` ${m.ano}` : ''}${m.cor ? ` · ${m.cor}` : ''}`,
        custo: num(m.precoCompra),
        vendidas: r.vendidas,
        estoque: r.estoque,
      };
    }).filter((m) => m.vendidas.qtd + m.estoque.qtd > 0);

    if (!motoId) return res.json({ ok: true, motos: lista });

    const moto = lista.find((m) => m.id === motoId);
    if (!moto) return res.json({ ok: true, motos: lista, moto: null, segmentos: [] });

    const categoriasPorSku = await carregarCategoriasEfetivasPorSku();
    type PecaDet = { id: number; sku: string; descricao: string; vendida: boolean; precoML: number; valorLiq: number; dataVenda: string | null };
    const porSegmento = new Map<string, { nome: string; vendidas: Lado; estoque: Lado; pecas: PecaDet[] }>();
    for (const p of pecas) {
      if (p.motoId !== motoId) continue;
      const nomes = categoriasPorSku.get(baseSku(p.idPeca)) || ['Sem categoria'];
      for (const nome of nomes) {
        if (!porSegmento.has(nome)) porSegmento.set(nome, { nome, vendidas: lado(), estoque: lado(), pecas: [] });
        const seg = porSegmento.get(nome)!;
        const l = p.disponivel ? seg.estoque : seg.vendidas;
        l.qtd += 1; l.bruto += num(p.precoML); l.liq += num(p.valorLiq);
        seg.pecas.push({ id: p.id, sku: p.idPeca, descricao: p.descricao, vendida: !p.disponivel, precoML: num(p.precoML), valorLiq: num(p.valorLiq), dataVenda: p.dataVenda ? new Date(p.dataVenda).toISOString().slice(0, 10) : null });
      }
    }
    const segmentos = Array.from(porSegmento.values()).sort((a, b) => (b.vendidas.bruto + b.estoque.bruto) - (a.vendidas.bruto + a.estoque.bruto));
    res.json({ ok: true, motos: lista, moto, segmentos });
  } catch (e) { next(e); }
});

// GET /curva-abc/categorias-nomes — nomes de categorias distintos (autocomplete da categorização manual)
curvaAbcRouter.get('/categorias-nomes', async (_req, res, next) => {
  try {
    let rows: { nome: string }[] = [];
    try {
      rows = await prisma.$queryRaw<{ nome: string }[]>`
        SELECT DISTINCT "nome" FROM "SkuCategoria" WHERE "nome" <> '' ORDER BY "nome" ASC
      `;
    } catch {
      return res.json({ ok: true, nomes: [] });
    }
    res.json({ ok: true, nomes: rows.map((r) => r.nome).filter(Boolean) });
  } catch (e) { next(e); }
});

// GET /curva-abc/pecas?motoId=&semCategoria=1 — peças da moto (INCLUI vendidas) com sua categoria atual.
// Usado na aba de categorização manual. Agrupa por SKU base.
curvaAbcRouter.get('/pecas', async (req, res, next) => {
  try {
    const motoId = Number(req.query?.motoId) || 0;
    const soSemCategoria = String(req.query?.semCategoria || '') === '1';
    if (!motoId) return res.status(400).json({ ok: false, error: 'motoId obrigatorio' });

    // Categorias por SKU (com origem)
    let catRows: { sku: string; nome: string; origem: string }[] = [];
    try {
      catRows = await prisma.$queryRaw<{ sku: string; nome: string; origem: string }[]>`
        SELECT "sku", "nome", "origem" FROM "SkuCategoria"
      `;
    } catch {
      catRows = [];
    }
    const catPorSku = new Map<string, { nome: string; origem: string }[]>();
    for (const r of catRows) {
      const sku = baseSku(r.sku);
      if (!catPorSku.has(sku)) catPorSku.set(sku, []);
      const nome = String(r.nome || '').trim();
      if (nome && !catPorSku.get(sku)!.some((c) => c.nome === nome)) {
        catPorSku.get(sku)!.push({ nome, origem: r.origem || 'nuvemshop' });
      }
    }

    const pecas = await prisma.peca.findMany({
      where: { motoId },
      select: { idPeca: true, descricao: true, disponivel: true, dataVenda: true },
      orderBy: { idPeca: 'asc' },
    });

    type Item = { sku: string; descricao: string; emEstoque: boolean; vendida: boolean; qtd: number; categorias: { nome: string; origem: string }[] };
    const porBase = new Map<string, Item>();
    for (const p of pecas) {
      const sku = baseSku(p.idPeca);
      if (!porBase.has(sku)) {
        porBase.set(sku, { sku, descricao: p.descricao || '', emEstoque: false, vendida: false, qtd: 0, categorias: catPorSku.get(sku) || [] });
      }
      const it = porBase.get(sku)!;
      it.qtd += 1;
      if (p.disponivel) it.emEstoque = true; else it.vendida = true;
      if (!it.descricao && p.descricao) it.descricao = p.descricao;
    }

    let itens = Array.from(porBase.values());
    if (soSemCategoria) itens = itens.filter((i) => i.categorias.length === 0);

    res.json({
      ok: true,
      itens,
      total: porBase.size,
      semCategoria: Array.from(porBase.values()).filter((i) => i.categorias.length === 0).length,
    });
  } catch (e) { next(e); }
});

// POST /curva-abc/pecas/categorias — define as categorias MANUAIS de um SKU base.
// Body: { sku, categorias: string[] }. Substitui apenas as linhas origem='manual' do SKU;
// as de origem 'nuvemshop' ficam intactas.
curvaAbcRouter.post('/pecas/categorias', async (req, res, next) => {
  try {
    const sku = baseSku(req.body?.sku);
    const nomes: string[] = Array.isArray(req.body?.categorias)
      ? Array.from(new Set(req.body.categorias.map((c: any) => String(c || '').trim()).filter(Boolean)))
      : [];
    if (!sku) return res.status(400).json({ ok: false, error: 'sku obrigatorio' });

    try {
      await prisma.$executeRaw`DELETE FROM "SkuCategoria" WHERE "sku" = ${sku} AND "origem" = 'manual'`;
      for (const nome of nomes) {
        const categoriaId = `manual:${nome.toLowerCase()}`;
        await prisma.$executeRaw`
          INSERT INTO "SkuCategoria" ("sku", "categoriaId", "nome", "origem", "atualizadoEm")
          VALUES (${sku}, ${categoriaId}, ${nome}, 'manual', now())
          ON CONFLICT ("sku", "categoriaId") DO UPDATE SET "nome" = EXCLUDED."nome", "origem" = 'manual', "atualizadoEm" = now()
        `;
      }
    } catch (e: any) {
      return res.status(500).json({ ok: false, error: 'Tabela de categorias indisponivel: ' + (e?.message || String(e)) });
    }

    res.json({ ok: true, sku, categorias: nomes });
  } catch (e) { next(e); }
});

// POST /curva-abc/pecas/sugerir-categorias — body { motoId }. Sugestao SEM IA (sem tokens) pras pecas da moto sem categoria:
// categoria da Nuvemshop ja mapeada, codigo igual em outros marketplaces, pecas parecidas ja categorizadas e regras de palavra-chave.
// Nao grava nada: a tela mostra as candidatas e o Bruno ajusta/salva (POST /pecas/categorias).
curvaAbcRouter.post('/pecas/sugerir-categorias', async (req, res, next) => {
  try {
    const motoId = Number(req.body?.motoId) || 0;
    if (!motoId) return res.status(400).json({ ok: false, error: 'motoId obrigatorio' });
    const r = await sugerirCategoriasSemIA(motoId);
    res.json({ ok: true, ...r });
  } catch (e) { next(e); }
});

// Raiz de um nome de categoria para agrupamento automático: tira "(...)" e o prefixo "Outras Peças".
function raizCategoria(nome: string) {
  return String(nome || '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')          // remove "(dianteira, lateral, traseira)"
    .replace(/^outras?\s+pe[çc]as?\s+(de\s+)?/i, '') // remove "Outras Peças (de) "
    .replace(/\s+/g, ' ')
    .trim();
}

// GET /curva-abc/unificacao — mapa atual + modo + sugestões automáticas por padrão de nome.
curvaAbcRouter.get('/unificacao', async (_req, res, next) => {
  try {
    const { mapa, modo } = await carregarUnificacao();

    // Nomes distintos existentes + contagem de SKUs por nome
    let nomes: { nome: string; skus: number }[] = [];
    try {
      nomes = await prisma.$queryRaw<{ nome: string; skus: number }[]>`
        SELECT "nome", COUNT(DISTINCT "sku")::int AS "skus"
        FROM "SkuCategoria" WHERE "nome" <> '' GROUP BY "nome" ORDER BY "nome" ASC
      `;
    } catch {
      return res.json({ ok: true, semTabela: true, modo, itens: [], sugestoes: [] });
    }

    const mapaAtual: Record<string, string> = {};
    for (const [origemLower, destino] of mapa.entries()) mapaAtual[origemLower] = destino;

    const itens = nomes.map((n) => ({
      origem: n.nome,
      skus: Number(n.skus) || 0,
      destino: mapa.get(n.nome.trim().toLowerCase()) || '',
    }));

    // Sugestões automáticas: agrupa nomes que compartilham a mesma raiz (só quando ainda não mapeados).
    const porRaiz = new Map<string, string[]>();
    for (const n of nomes) {
      const raiz = raizCategoria(n.nome);
      if (!raiz) continue;
      if (!porRaiz.has(raiz)) porRaiz.set(raiz, []);
      porRaiz.get(raiz)!.push(n.nome);
    }
    const sugestoes: { origem: string; destino: string }[] = [];
    for (const [raiz, lista] of porRaiz.entries()) {
      // sugere quando há mais de um nome na raiz OU o nome difere da raiz (ex.: "Escape (traseiro)" -> "Escape")
      const vale = lista.length > 1 || lista.some((nm) => nm.trim().toLowerCase() !== raiz.toLowerCase());
      if (!vale) continue;
      for (const nm of lista) {
        if (nm.trim().toLowerCase() === raiz.toLowerCase() && lista.length === 1) continue;
        // não sugere se já está mapeado exatamente para essa raiz
        if ((mapa.get(nm.trim().toLowerCase()) || '') === raiz) continue;
        sugestoes.push({ origem: nm, destino: raiz });
      }
    }

    res.json({ ok: true, modo, itens, sugestoes });
  } catch (e) { next(e); }
});

// POST /curva-abc/unificacao — salva o mapa completo e o modo.
// Body: { mapa: [{origem, destino}], modo: 'todas'|'principal'|'especifica' }
curvaAbcRouter.post('/unificacao', async (req, res, next) => {
  try {
    const mapa: { origem: string; destino: string }[] = Array.isArray(req.body?.mapa) ? req.body.mapa : [];
    const modo = (req.body?.modo === 'principal' || req.body?.modo === 'especifica') ? req.body.modo : 'todas';

    try {
      await prisma.$executeRaw`DELETE FROM "CategoriaUnificacao"`;
      for (const m of mapa) {
        const origem = String(m?.origem || '').trim();
        const destino = String(m?.destino || '').trim();
        if (!origem || !destino || origem.toLowerCase() === destino.toLowerCase()) continue;
        await prisma.$executeRaw`
          INSERT INTO "CategoriaUnificacao" ("origem", "destino", "atualizadoEm")
          VALUES (${origem}, ${destino}, now())
          ON CONFLICT ("origem") DO UPDATE SET "destino" = EXCLUDED."destino", "atualizadoEm" = now()
        `;
      }
      await prisma.$executeRaw`UPDATE "ConfiguracaoGeral" SET "curvaAbcModoMultiplas" = ${modo}`;
    } catch (e: any) {
      return res.status(500).json({ ok: false, error: 'Falha ao salvar unificacao: ' + (e?.message || String(e)) });
    }

    res.json({ ok: true, modo, total: mapa.length });
  } catch (e) { next(e); }
});

// POST /curva-abc/modo — salva SÓ o modo de contagem (independente da tabela de unificação).
// Body: { modo: 'todas'|'principal'|'especifica' }
curvaAbcRouter.post('/modo', async (req, res, next) => {
  try {
    const modo = (req.body?.modo === 'principal' || req.body?.modo === 'especifica') ? req.body.modo : 'todas';
    try {
      await prisma.$executeRaw`UPDATE "ConfiguracaoGeral" SET "curvaAbcModoMultiplas" = ${modo}`;
    } catch (e: any) {
      return res.status(500).json({ ok: false, error: 'Falha ao salvar modo: ' + (e?.message || String(e)) });
    }
    res.json({ ok: true, modo });
  } catch (e) { next(e); }
});

// POST /curva-abc/hierarquia — espelha a árvore de categorias da Nuvemshop (id, nome, parentId).
// Alimentada pela página (que já carrega /nuvemshop/categorias) para o modo "mais específica".
curvaAbcRouter.post('/hierarquia', async (req, res, next) => {
  try {
    const categorias: { id: any; nome: any; parentId: any }[] = Array.isArray(req.body?.categorias) ? req.body.categorias : [];
    try {
      await prisma.$executeRaw`DELETE FROM "NuvemshopCategoria"`;
      for (const c of categorias) {
        const id = String(c?.id ?? '').trim();
        const nome = String(c?.nome ?? '').trim();
        if (!id || !nome) continue;
        const parentId = String(c?.parentId ?? '').trim();
        await prisma.$executeRaw`
          INSERT INTO "NuvemshopCategoria" ("categoriaId", "nome", "parentId", "atualizadoEm")
          VALUES (${id}, ${nome}, ${parentId}, now())
          ON CONFLICT ("categoriaId") DO UPDATE SET "nome" = EXCLUDED."nome", "parentId" = EXCLUDED."parentId", "atualizadoEm" = now()
        `;
      }
    } catch (e: any) {
      return res.status(500).json({ ok: false, error: 'Falha ao salvar hierarquia: ' + (e?.message || String(e)) });
    }
    res.json({ ok: true, total: categorias.length });
  } catch (e) { next(e); }
});

// GET /curva-abc/categoria-detalhe?nome=&motoId=&dataDe=&dataAte= — drill-down de uma categoria (já unificada).
curvaAbcRouter.get('/categoria-detalhe', async (req, res, next) => {
  try {
    const nomeAlvo = String(req.query?.nome || '').trim();
    if (!nomeAlvo) return res.status(400).json({ ok: false, error: 'nome obrigatorio' });
    const motoId = Number(req.query?.motoId) || 0;
    const dataDe = String(req.query?.dataDe || '').trim();
    const dataAte = String(req.query?.dataAte || '').trim();
    const vendaDe = dataDe ? new Date(`${dataDe}T00:00:00.000Z`) : null;
    const vendaAte = dataAte ? new Date(`${dataAte}T23:59:59.999Z`) : null;

    const ctx = await carregarUnificacao();
    const ehSemCategoria = nomeAlvo.toLowerCase() === 'sem categoria';

    let catRows: { sku: string; nome: string }[] = [];
    try {
      catRows = await linhasCategoria();
    } catch { catRows = []; }

    const rawPorSku = new Map<string, string[]>();
    for (const r of catRows) {
      const sku = baseSku(r.sku);
      if (!rawPorSku.has(sku)) rawPorSku.set(sku, []);
      const nome = String(r.nome || '').trim();
      if (nome && !rawPorSku.get(sku)!.includes(nome)) rawPorSku.get(sku)!.push(nome);
    }
    const categoriasPorSku = new Map<string, string[]>();
    for (const [sku, raw] of rawPorSku.entries()) categoriasPorSku.set(sku, categoriasEfetivas(raw, ctx));

    const pecas = await prisma.peca.findMany({
      where: { emPrejuizo: false, ...(motoId ? { motoId } : {}) },
      select: {
        idPeca: true, descricao: true, disponivel: true, dataVenda: true, precoML: true, valorLiq: true,
        moto: { select: { marca: true, modelo: true } },
      },
      orderBy: { idPeca: 'asc' },
    });

    // Pertence à categoria (já resolvido por categoriasEfetivas conforme o modo)
    const pertence = (sku: string) => {
      const lista = categoriasPorSku.get(sku);
      if (!lista || (lista.length === 1 && lista[0] === 'Sem categoria')) return ehSemCategoria;
      return lista.some((n) => n.toLowerCase() === nomeAlvo.toLowerCase());
    };

    const round2 = (n: number) => Math.round(n * 100) / 100;
    const porSkuBase = new Map<string, any>();
    const vendasPorMes = new Map<string, { vendidas: number; receita: number }>();

    for (const p of pecas) {
      const sku = baseSku(p.idPeca);
      if (!pertence(sku)) continue;
      const vendida = !p.disponivel && !!p.dataVenda
        && (!vendaDe || p.dataVenda >= vendaDe) && (!vendaAte || p.dataVenda <= vendaAte);
      if (!porSkuBase.has(sku)) {
        porSkuBase.set(sku, {
          sku, descricao: p.descricao || '', moto: p.moto ? `${p.moto.marca} ${p.moto.modelo}` : '',
          emEstoque: 0, vendidas: 0, receita: 0, receitaLiq: 0, ultimaVenda: null as Date | null,
        });
      }
      const it = porSkuBase.get(sku);
      if (p.disponivel) it.emEstoque += 1;
      if (vendida) {
        it.vendidas += 1;
        it.receita += Number(p.precoML) || 0;
        it.receitaLiq += Number(p.valorLiq) || 0;
        if (!it.ultimaVenda || (p.dataVenda && p.dataVenda > it.ultimaVenda)) it.ultimaVenda = p.dataVenda;
        const mes = (p.dataVenda as Date).toISOString().slice(0, 7);
        if (!vendasPorMes.has(mes)) vendasPorMes.set(mes, { vendidas: 0, receita: 0 });
        const vm = vendasPorMes.get(mes)!;
        vm.vendidas += 1; vm.receita += Number(p.precoML) || 0;
      }
    }

    const itens = Array.from(porSkuBase.values())
      .map((it) => ({ ...it, receita: round2(it.receita), receitaLiq: round2(it.receitaLiq) }))
      .sort((a, b) => b.receita - a.receita || b.vendidas - a.vendidas);

    const serieMeses = Array.from(vendasPorMes.entries())
      .map(([mes, v]) => ({ mes, vendidas: v.vendidas, receita: round2(v.receita) }))
      .sort((a, b) => a.mes.localeCompare(b.mes));

    res.json({ ok: true, nome: nomeAlvo, itens, serieMeses });
  } catch (e) { next(e); }
});
