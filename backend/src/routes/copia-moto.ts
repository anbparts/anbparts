// Copiar Moto: monta um rascunho com as pecas de uma moto (origem) para revisar e criar em massa no Pre-Cadastro de outra
// moto (destino). A criacao usa a mesma funcao do cadastro manual (injetada por cadastro.ts).
import { registrarAutorCadastro } from './relatorio-operacional';
import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { blingReq, fetchBlingProductDetailById, resolveBlingLocation } from './bling';
import { mercadoLivreReq } from '../lib/mercado-livre';

type Deps = {
  criarPreCadastro: (dados: any, opts?: { aguardarPasta?: boolean }) => Promise<{ status: number; body: any }>;
  proximoIdMoto: (motoId: number) => Promise<{ sugestao: string | null }>;
};

const BLING_NUMERO_PECA_CAMPO_ID = 2821431;
const BLING_URL_REF_CAMPO_ID = 3066410;
const CAMPOS = ['descricaoPeca', 'precoVenda', 'condicao', 'peso', 'dimensoes', 'numeroPeca', 'estoque', 'categoriaML', 'urlRef', 'localizacao'];
// Campos que o usuario pode alterar na revisao.
const EDITAVEIS = ['titulo', 'descricaoPeca', 'precoVenda', 'condicao', 'peso', 'largura', 'altura', 'profundidade', 'numeroPeca', 'localizacao', 'estoque', 'urlRef', 'sucata', 'pecaRestrita', 'detranEtiqueta', 'tipoPecaAvulsa', 'numeroMotor'];
const NUMERICOS = ['precoVenda', 'peso', 'largura', 'altura', 'profundidade', 'estoque'];

let tabelas: Promise<void> | null = null;
function garantirTabelas(): Promise<void> {
  if (!tabelas) {
    tabelas = (async () => {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CopiaMoto" (
        "id" SERIAL PRIMARY KEY, "origemId" INTEGER NOT NULL, "destinoId" INTEGER NOT NULL,
        "campos" JSONB NOT NULL, "status" TEXT NOT NULL DEFAULT 'aberta',
        "criadoEm" TIMESTAMPTZ NOT NULL DEFAULT now(), "criadoPor" TEXT)`);
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CopiaMotoItem" (
        "id" SERIAL PRIMARY KEY, "copiaId" INTEGER NOT NULL, "ordem" INTEGER NOT NULL, "skuOrigem" TEXT NOT NULL,
        "dados" JSONB NOT NULL, "original" JSONB NOT NULL, "extra" JSONB NOT NULL DEFAULT '{}',
        "status" TEXT NOT NULL DEFAULT 'pendente', "carregado" BOOLEAN NOT NULL DEFAULT false,
        "skuCriado" TEXT, "cadastroId" INTEGER, "erro" TEXT, "historico" JSONB NOT NULL DEFAULT '[]',
        "atualizadoEm" TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE ("copiaId", "skuOrigem"))`);
    })().catch((e) => { tabelas = null; throw e; });
  }
  return tabelas;
}

const usuario = (req: any) => String(req.authUser?.username || '').trim() || null;
const baseSku = (v: any) => String(v || '').replace(/-\d+$/, '').toUpperCase().trim();
const espacos = (v: any) => String(v || '').replace(/\s+/g, ' ').trim();
const norm = (v: any) => espacos(v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
const textoPlano = (v: any) => norm(String(v || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' '));
const numero = (v: any) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const positivo = (v: any) => { const n = numero(v); return n != null && n > 0 ? n : null; };
const escaparRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Separa o titulo em: parte (nome da peca, sem a moto) e marcador de usado ("- Usado", "Usado", "Usd"), que volta no fim.
// A moto e' removida de qualquer posicao: pelo sufixo configurado ou por "marca modelo ano" / "modelo ano" etc.
function separarTitulo(titulo: string, moto: any): { parte: string; usado: string; ok: boolean } {
  let t = espacos(titulo);
  let usado = '';
  const marcado = t.match(/(?:\s*[-–—]\s*|\s+)(?:usad[oa]|usd)(?![A-Za-zÀ-ÿ])\.?/i);
  if (marcado && marcado.index !== undefined) {
    usado = marcado[0].trim();
    t = espacos(`${t.slice(0, marcado.index)} ${t.slice(marcado.index + marcado[0].length)}`);
  }

  const sufixo = espacos(moto?.sufixoTitulo);
  const marca = espacos(moto?.marca);
  const modelo = espacos(moto?.modelo);
  const ano = String(moto?.ano || '');
  const comMarca = sufixo && marca && !norm(sufixo).startsWith(norm(marca)) ? `${marca} ${sufixo}` : '';
  // o ano no titulo nem sempre e' o do cadastro da moto: procura tambem o sufixo sem o ano
  const sufixoSemAno = espacos(sufixo.replace(/(?:\s+(?:19|20)\d{2}(?:\s*[\/-]\s*\d{2,4})?)+$/, ''));
  const candidatos = [comMarca, sufixo, sufixoSemAno, `${marca} ${modelo} ${ano}`, `${marca} ${modelo}`, `${modelo} ${ano}`, modelo]
    .map((c) => norm(c))
    .filter((c) => c.length >= 4)
    .sort((a, b) => b.length - a.length);

  const limpar = (v: string) => espacos(v).replace(/^[-–—|,\s]+|[-–—|,\s]+$/g, '').trim();
  const nt = norm(t);
  for (const c of candidatos) {
    const achado = nt.match(new RegExp(`(^|[^A-Z0-9])${escaparRegex(c)}(?![A-Z0-9])`));
    if (achado && achado.index !== undefined) {
      const i = achado.index + achado[1].length;
      // leva junto o ano (ou faixa "2019/2022") que sobrar logo depois do nome da moto, inclusive cortado no fim
      const resto = t.slice(i + c.length)
        .replace(/^(?:\s*[-–—\/,aàAÀ]?\s*(?:19|20)\d{2}(?:\s*[\/-]\s*\d{2,4})?(?![A-Za-z0-9]))+/, '')
        .replace(/^\s+(?:19|20)\d?$/, '');
      return { parte: limpar(`${t.slice(0, i)} ${resto}`), usado, ok: true };
    }
  }
  // titulo de 60 caracteres que cortou o nome da moto no meio
  if (espacos(titulo).length >= 56) {
    for (const c of candidatos) {
      for (let k = c.length - 1; k >= 4; k -= 1) {
        const pedaco = c.slice(0, k).trim();
        if (nt.endsWith(` ${pedaco}`)) return { parte: limpar(t.slice(0, t.length - pedaco.length)), usado, ok: true };
      }
    }
  }
  return { parte: limpar(t), usado, ok: false };
}

// parte + sufixo do destino + marcador de usado. Passando de 60, encolhe o marcador antes de mexer no nome:
// "- Usado" > "Usado" > "Usd" > sem marcador. So se ainda nao couber o nome da peca e' encurtado.
function montarTitulo(parte: string, sufixo: string, usado: string) {
  const palavra = usado.replace(/^[-–—]\s*/, '');
  const opcoes = usado ? [usado, palavra, /^usd/i.test(palavra) ? palavra : 'Usd', ''] : [''];
  for (const marcador of opcoes) {
    const completo = espacos(`${parte} ${sufixo || ''} ${marcador}`);
    if (completo.length <= 60) return { titulo: completo, cortado: false };
  }
  const fim = espacos(sufixo);
  const sobra = Math.max(0, 60 - fim.length - 1);
  let curta = parte.slice(0, sobra);
  if (parte.charAt(sobra) !== ' ' && curta.lastIndexOf(' ') > 0) curta = curta.slice(0, curta.lastIndexOf(' '));
  return { titulo: espacos(`${curta} ${fim}`).slice(0, 60).trim(), cortado: true };
}

function adaptarTexto(texto: string, origem: any, destino: any): { texto: string; aviso: string | null } {
  const modeloDestino = String(destino.descricaoModelo || '');
  if (!textoPlano(texto)) return { texto: modeloDestino, aviso: null };
  // texto igual ao modelo padrao da origem: usa o modelo padrao do destino (como no cadastro manual)
  if (modeloDestino && textoPlano(texto) === textoPlano(origem.descricaoModelo)) return { texto: modeloDestino, aviso: null };
  let novo = texto;
  const trocas: [string, string][] = [
    [espacos(origem.sufixoTitulo), espacos(destino.sufixoTitulo)],
    [espacos(`${origem.marca} ${origem.modelo}`), espacos(`${destino.marca} ${destino.modelo}`)],
  ];
  for (const [de, para] of trocas) {
    if (de && para) novo = novo.replace(new RegExp(escaparRegex(de), 'gi'), () => para);
  }
  const modelo = norm(origem.modelo);
  const cita = modelo && norm(destino.modelo) !== modelo && textoPlano(novo).includes(modelo);
  return { texto: novo, aviso: cita ? `O texto do anúncio ainda cita "${origem.modelo}"` : null };
}

// Escreve o numero da peca na linha "Codigo PN Original:" do texto configurado na moto.
function preencherPN(texto: string, numeroPeca: any): string {
  const pn = String(numeroPeca || '').trim();
  if (!pn) return texto;
  return texto.replace(
    /(C(?:o|ó|&oacute;)digo(?:\s|&nbsp;)*PN(?:(?:\s|&nbsp;)*Original)?(?:\s|&nbsp;|<\/?(?:b|strong|span|u|i|em)\b[^>]*>)*:(?:[ \t\u00a0]|&nbsp;|<\/?(?:b|strong|span|u|i|em)\b[^>]*>)*)([^<\r\n]*)/i,
    (_tudo, inicio) => `${/:$/.test(inicio) ? `${inicio} ` : inicio}${pn}`,
  );
}

async function carregarMoto(id: number) {
  return (prisma as any).moto.findUnique({
    where: { id },
    select: { id: true, marca: true, modelo: true, ano: true, placa: true, dataCompra: true, sufixoTitulo: true, descricaoModelo: true },
  });
}

async function carregarPrefixos(): Promise<Map<number, string>> {
  const cfg = await prisma.blingConfig.findFirst();
  const lista: any[] = (cfg?.prefixos as any) || [];
  return new Map(lista.filter((p) => String(p.prefixo || '').trim()).map((p) => [Number(p.motoId), String(p.prefixo).toUpperCase().trim()]));
}

// Etapas concluidas do Fluxo Desmontagem (etapa 1 = data de compra). Desmontagem em aberto = menos de 10.
async function etapasPorMoto(motos: { id: number; dataCompra: any }[]): Promise<Map<number, number>> {
  let rows: any[] = [];
  try {
    rows = await prisma.$queryRawUnsafe<any[]>(`SELECT "motoId", "etapa" FROM "MotoFluxoEtapa" WHERE "etapa" BETWEEN 2 AND 10`);
  } catch { rows = []; }
  const mapa = new Map<number, number>(motos.map((m) => [m.id, m.dataCompra ? 1 : 0]));
  for (const r of rows) mapa.set(Number(r.motoId), (mapa.get(Number(r.motoId)) || 0) + 1);
  return mapa;
}

async function buscarCategoriaML(titulo: string): Promise<{ id: string; nome: string } | null> {
  try {
    const data = await mercadoLivreReq(`/sites/MLB/domain_discovery/search?q=${encodeURIComponent(`${titulo} moto`)}&limit=5`);
    const m = Array.isArray(data) ? data[0] : null;
    return m?.category_id ? { id: String(m.category_id), nome: String(m.category_name || '') } : null;
  } catch {
    return null;
  }
}

// Produtos do Bling pelos codigos, ativos (criterio 2) e inativos (criterio 3): peca vendida pode estar inativa.
async function buscarProdutosBling(skus: string[]): Promise<Map<string, any>> {
  const achados = new Map<string, any>();
  for (const criterio of [2, 3]) {
    const faltam = skus.filter((s) => !achados.has(s));
    for (let i = 0; i < faltam.length; i += 50) {
      const filtro = faltam.slice(i, i + 50).map((c) => `&codigos[]=${encodeURIComponent(c)}`).join('');
      const r: any = await blingReq(`/produtos?pagina=1&limite=100&criterio=${criterio}${filtro}`);
      for (const produto of r?.data || []) {
        const sku = baseSku(produto?.codigo);
        if (sku && !achados.has(sku)) achados.set(sku, produto);
      }
    }
  }
  return achados;
}

// Le os itens de origem (estoque + pre-cadastro) e monta o rascunho ja adaptado para o destino.
async function montarItens(origem: any, destino: any, campos: string[]) {
  const [pecas, cadastros] = await Promise.all([
    prisma.peca.findMany({ where: { motoId: origem.id }, orderBy: { id: 'asc' } }) as Promise<any[]>,
    (prisma as any).cadastroPeca.findMany({ where: { motoId: origem.id }, orderBy: { id: 'asc' } }) as Promise<any[]>,
  ]);

  const grupos = new Map<string, { pecas: any[]; cadastro: any | null }>();
  const grupo = (sku: string) => {
    let g = grupos.get(sku);
    if (!g) { g = { pecas: [], cadastro: null }; grupos.set(sku, g); }
    return g;
  };
  for (const p of pecas) grupo(baseSku(p.idPeca)).pecas.push(p);
  for (const c of cadastros) grupo(baseSku(c.idPeca)).cadastro = c;
  grupos.delete('');

  const skus = Array.from(grupos.keys()).sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
  let produtos = new Map<string, any>();
  let avisoBling: string | null = null;
  try {
    produtos = await buscarProdutosBling(skus);
  } catch (e: any) {
    avisoBling = `Não consegui consultar os preços no Bling (${e?.message || 'erro'}). Os preços vieram do cadastro antigo.`;
  }

  const usa = (c: string) => campos.includes(c);
  const itens = skus.map((sku, ordem) => {
    const g = grupos.get(sku)!;
    const c = g.cadastro;
    const unidades = g.pecas.slice().sort((a, b) => String(a.idPeca).localeCompare(String(b.idPeca), 'pt-BR', { numeric: true }));
    const p = unidades.find((u) => baseSku(u.idPeca) === String(u.idPeca).toUpperCase()) || unidades[0] || null;
    const produto = produtos.get(sku) || null;

    const tituloOrigem = espacos(c?.descricao || p?.descricao || produto?.nome || sku);
    const { parte, usado, ok } = separarTitulo(tituloOrigem, origem);
    const { titulo, cortado } = montarTitulo(parte, destino.sufixoTitulo || '', usado);

    const emPrejuizo = unidades.filter((u) => u.emPrejuizo).length;
    const restrita = Boolean(c?.pecaRestrita) || (unidades.length > 0 && emPrejuizo === unidades.length);
    const sucata = !restrita && (Boolean(c?.sucata) || (unidades.length > 0 && unidades.every((u) => u.sucata)));

    const avisos: string[] = [];
    if (!ok) avisos.push('Nome da moto de origem não encontrado no título: revise');
    if (cortado) avisos.push('Nome da peça encurtado para caber em 60 caracteres');
    if (emPrejuizo && emPrejuizo < unidades.length) avisos.push(`${emPrejuizo} de ${unidades.length} unidades da origem estão em prejuízo`);
    if (unidades.some((u) => u.detranEtiqueta) || c?.detranEtiqueta) avisos.push('Na origem tinha etiqueta Detran: informe a nova, se houver');

    // Texto do anuncio: o configurado na moto de destino. So copia o da origem se pedido, ou se o destino nao tiver texto.
    const textoDestino = String(destino.descricaoModelo || '');
    const daOrigem = usa('descricaoPeca') || !textoPlano(textoDestino);
    let texto = textoDestino;
    if (daOrigem) {
      const r = adaptarTexto(String(c?.descricaoPeca || ''), origem, destino);
      texto = r.texto;
      if (c?.descricaoPeca && r.aviso) avisos.push(r.aviso);
      if (!textoPlano(textoDestino)) avisos.push('A moto de destino não tem texto configurado no cadastro');
    }

    const precoFonte = positivo(produto?.preco) ?? positivo(c?.precoVenda)
      ?? positivo((unidades.find((u) => u.disponivel && !u.emPrejuizo) || p)?.precoML) ?? 0;

    const dados = {
      titulo,
      descricaoPeca: texto,
      precoVenda: usa('precoVenda') ? precoFonte : 0,
      condicao: usa('condicao') ? (c?.condicao || 'usado') : 'usado',
      peso: usa('peso') ? (positivo(c?.peso) ?? positivo(p?.pesoLiquido) ?? positivo(p?.pesoBruto)) : null,
      largura: usa('dimensoes') ? (positivo(c?.largura) ?? positivo(p?.largura)) : null,
      altura: usa('dimensoes') ? (positivo(c?.altura) ?? positivo(p?.altura)) : null,
      profundidade: usa('dimensoes') ? (positivo(c?.profundidade) ?? positivo(p?.profundidade)) : null,
      numeroPeca: usa('numeroPeca') ? (c?.numeroPeca || p?.numeroPeca || '') : '',
      localizacao: usa('localizacao') ? (c?.localizacao || p?.localizacao || '') : '',
      estoque: usa('estoque') ? (unidades.length || Number(c?.estoque) || 1) : 1,
      categoriaMLId: usa('categoriaML') ? (c?.categoriaMLId || '') : '',
      categoriaMLNome: usa('categoriaML') ? (c?.categoriaMLNome || '') : '',
      urlRef: usa('urlRef') ? (c?.urlRef || '') : '',
      sucata,
      pecaRestrita: restrita,
      detranEtiqueta: '',
      tipoPecaAvulsa: '',
      numeroMotor: '',
    };

    if (!daOrigem) dados.descricaoPeca = preencherPN(dados.descricaoPeca, dados.numeroPeca);

    // sem pre-cadastro antigo: texto, medidas e numero da peca vem do detalhe do Bling (carregado depois, em lotes)
    const precisaDetalhe = !c && !!produto?.id;
    return { ordem, skuOrigem: sku, dados, extra: { avisos, blingId: produto?.id ? Number(produto.id) : null }, carregado: !precisaDetalhe };
  });

  return { itens, avisoBling };
}

async function completarComBling(item: any, campos: string[], origem: any, destino: any) {
  const usa = (c: string) => campos.includes(c);
  const detail: any = await fetchBlingProductDetailById(Number(item.extra?.blingId));
  if (!detail) throw new Error('Produto não encontrado no Bling');
  const custom: any[] = Array.isArray(detail.camposCustomizados) ? detail.camposCustomizados : [];
  const campo = (id: number) => String(custom.find((x: any) => Number(x?.idCampoCustomizado) === id)?.valor ?? '').trim();
  const dados = { ...item.dados };
  const avisos: string[] = [...(item.extra?.avisos || [])];
  const daOrigem = usa('descricaoPeca') || !textoPlano(destino.descricaoModelo);
  if (daOrigem && detail.descricaoCurta) {
    const r = adaptarTexto(String(detail.descricaoCurta), origem, destino);
    dados.descricaoPeca = r.texto;
    if (r.aviso) avisos.push(r.aviso);
  }
  if (usa('peso')) dados.peso = dados.peso ?? positivo(detail.pesoLiquido) ?? positivo(detail.pesoBruto);
  if (usa('dimensoes')) {
    dados.largura = dados.largura ?? positivo(detail.dimensoes?.largura);
    dados.altura = dados.altura ?? positivo(detail.dimensoes?.altura);
    dados.profundidade = dados.profundidade ?? positivo(detail.dimensoes?.profundidade);
  }
  if (usa('numeroPeca')) dados.numeroPeca = dados.numeroPeca || campo(BLING_NUMERO_PECA_CAMPO_ID);
  if (!daOrigem) dados.descricaoPeca = preencherPN(dados.descricaoPeca, dados.numeroPeca);
  if (usa('urlRef')) dados.urlRef = dados.urlRef || campo(BLING_URL_REF_CAMPO_ID);
  if (usa('precoVenda') && !dados.precoVenda) dados.precoVenda = positivo(detail.preco) ?? 0;
  if (usa('localizacao') && !dados.localizacao) {
    try { dados.localizacao = resolveBlingLocation({ codigo: item.skuOrigem } as any, detail).location || ''; } catch { /* sem localizacao */ }
  }
  return { dados, extra: { ...item.extra, avisos } };
}

// Unidades criadas antes de um erro/interrupcao: nao deixa o item preso em "processando".
async function liberarInterrompidos(copiaId: number) {
  await prisma.$executeRawUnsafe(
    `UPDATE "CopiaMotoItem" SET "status" = 'erro', "erro" = 'Criação interrompida. Confira no Pré-Cadastro se o SKU foi criado antes de tentar de novo.'
      WHERE "copiaId" = $1 AND "status" = 'processando' AND "atualizadoEm" < now() - interval '3 minutes'`, copiaId);
}

async function buscarCopia(id: number) {
  const rows = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "CopiaMoto" WHERE "id" = $1`, id);
  return rows[0] || null;
}

async function buscarItem(id: number) {
  const rows = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "CopiaMotoItem" WHERE "id" = $1`, id);
  return rows[0] || null;
}

const nomeMoto = (m: any) => (m ? espacos(`${m.marca} ${m.modelo} ${m.ano || ''}`) : 'Moto removida');

export function criarCopiaMotoRouter(deps: Deps) {
  const router = Router();
  router.use(async (_req, _res, next) => { try { await garantirTabelas(); next(); } catch (e) { next(e); } });

  // Motos para escolher origem (todas) e destino (desmontagem em aberto).
  router.get('/motos', async (_req, res, next) => {
    try {
      const motos: any[] = await (prisma as any).moto.findMany({
        select: { id: true, marca: true, modelo: true, ano: true, dataCompra: true, sufixoTitulo: true },
        orderBy: { id: 'desc' },
      });
      const [prefixos, etapas, pecas, cadastros] = await Promise.all([
        carregarPrefixos(),
        etapasPorMoto(motos),
        prisma.peca.findMany({ select: { motoId: true, idPeca: true } }),
        (prisma as any).cadastroPeca.findMany({ select: { motoId: true, idPeca: true } }) as Promise<any[]>,
      ]);
      const skus = new Map<number, Set<string>>();
      for (const r of [...pecas, ...cadastros]) {
        const set = skus.get(r.motoId) || new Set<string>();
        set.add(baseSku(r.idPeca));
        skus.set(r.motoId, set);
      }
      res.json({
        ok: true,
        motos: motos.map((m) => ({
          id: m.id, nome: nomeMoto(m), sufixo: m.sufixoTitulo || '', prefixo: prefixos.get(m.id) || '',
          skus: skus.get(m.id)?.size || 0, etapas: etapas.get(m.id) || 0, emAberto: (etapas.get(m.id) || 0) < 10,
        })),
      });
    } catch (e) { next(e); }
  });

  // Lista das copias (andamento e historico).
  router.get('/', async (_req, res, next) => {
    try {
      const rows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT c."id", c."origemId", c."destinoId", c."status", c."criadoPor", c."criadoEm",
                COUNT(i."id")::int AS "total",
                COUNT(i."id") FILTER (WHERE i."status" = 'criado')::int AS "criados",
                COUNT(i."id") FILTER (WHERE i."status" IN ('pendente','processando'))::int AS "pendentes",
                COUNT(i."id") FILTER (WHERE i."status" = 'erro')::int AS "erros",
                COUNT(i."id") FILTER (WHERE i."status" = 'descartado')::int AS "descartados",
                MAX(i."atualizadoEm") AS "atualizadoEm"
           FROM "CopiaMoto" c LEFT JOIN "CopiaMotoItem" i ON i."copiaId" = c."id"
          GROUP BY c."id" ORDER BY c."id" DESC`);
      const motos: any[] = await (prisma as any).moto.findMany({ select: { id: true, marca: true, modelo: true, ano: true } });
      const porId = new Map(motos.map((m) => [m.id, m]));
      res.json({ ok: true, copias: rows.map((r) => ({ ...r, origem: nomeMoto(porId.get(r.origemId)), destino: nomeMoto(porId.get(r.destinoId)) })) });
    } catch (e) { next(e); }
  });

  // Inicia uma copia.
  router.post('/', async (req, res, next) => {
    try {
      const origemId = Number(req.body?.origemId);
      const destinoId = Number(req.body?.destinoId);
      const campos = (Array.isArray(req.body?.campos) ? req.body.campos : []).map(String).filter((c: string) => CAMPOS.includes(c));
      if (!origemId || !destinoId) return res.status(400).json({ error: 'Escolha a moto de origem e a de destino.' });
      if (origemId === destinoId) return res.status(400).json({ error: 'Origem e destino precisam ser motos diferentes.' });
      const [origem, destino, prefixos] = await Promise.all([carregarMoto(origemId), carregarMoto(destinoId), carregarPrefixos()]);
      if (!origem || !destino) return res.status(404).json({ error: 'Moto não encontrada.' });
      if (((await etapasPorMoto([destino])).get(destino.id) || 0) >= 10) return res.status(400).json({ error: 'A moto de destino já concluiu a desmontagem.' });
      if (!prefixos.get(destino.id)) return res.status(400).json({ error: 'A moto de destino não tem prefixo de SKU (Motos > Conf. Prefixo).' });
      if (!espacos(destino.sufixoTitulo)) return res.status(400).json({ error: 'A moto de destino não tem sufixo de título. Configure antes de copiar.' });

      const aberta = await prisma.$queryRawUnsafe<any[]>(
        `SELECT "id" FROM "CopiaMoto" WHERE "origemId" = $1 AND "destinoId" = $2 AND "status" = 'aberta'
            AND EXISTS (SELECT 1 FROM "CopiaMotoItem" i WHERE i."copiaId" = "CopiaMoto"."id" AND i."status" IN ('pendente','erro','processando'))`,
        origemId, destinoId);
      if (aberta.length) return res.json({ ok: true, id: aberta[0].id, jaExistia: true });

      const { itens, avisoBling } = await montarItens(origem, destino, campos);
      if (!itens.length) return res.status(400).json({ error: 'A moto de origem não tem peças cadastradas.' });

      const criada = await prisma.$queryRawUnsafe<any[]>(
        `INSERT INTO "CopiaMoto" ("origemId","destinoId","campos","criadoPor") VALUES ($1,$2,$3::jsonb,$4) RETURNING "id"`,
        origemId, destinoId, JSON.stringify(campos), usuario(req));
      const copiaId = Number(criada[0].id);
      for (const item of itens) {
        const json = JSON.stringify(item.dados);
        await prisma.$executeRawUnsafe(
          `INSERT INTO "CopiaMotoItem" ("copiaId","ordem","skuOrigem","dados","original","extra","carregado") VALUES ($1,$2,$3,$4::jsonb,$4::jsonb,$5::jsonb,$6)`,
          copiaId, item.ordem, item.skuOrigem, json, JSON.stringify(item.extra), item.carregado);
      }
      res.status(201).json({ ok: true, id: copiaId, avisoBling });
    } catch (e) { next(e); }
  });

  // Detalhe de uma copia, com os itens.
  router.get('/:id', async (req, res, next) => {
    try {
      const copia = await buscarCopia(Number(req.params.id));
      if (!copia) return res.status(404).json({ error: 'Cópia não encontrada.' });
      await liberarInterrompidos(copia.id);
      const [itens, origem, destino, pecas, cadastros] = await Promise.all([
        prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "CopiaMotoItem" WHERE "copiaId" = $1 ORDER BY "ordem"`, copia.id),
        carregarMoto(copia.origemId),
        carregarMoto(copia.destinoId),
        prisma.peca.findMany({ where: { motoId: copia.destinoId }, select: { idPeca: true, descricao: true } }),
        (prisma as any).cadastroPeca.findMany({ where: { motoId: copia.destinoId }, select: { idPeca: true, descricao: true } }) as Promise<any[]>,
      ]);
      // avisa quando o destino ja tem uma peca com o mesmo nome (fora as criadas por esta copia)
      const chave = (titulo: string) => norm(separarTitulo(titulo, destino).parte);
      const criadosAqui = new Set(itens.map((i) => baseSku(i.skuCriado)).filter(Boolean));
      const existentes = new Map<string, string>();
      for (const r of [...pecas, ...cadastros]) {
        const sku = baseSku(r.idPeca);
        if (!criadosAqui.has(sku)) existentes.set(chave(r.descricao), sku);
      }
      res.json({
        ok: true,
        copia: { ...copia, origem: nomeMoto(origem), destino: nomeMoto(destino), sufixoDestino: destino?.sufixoTitulo || '' },
        itens: itens.map((i) => ({ ...i, jaExiste: i.status === 'criado' ? null : existentes.get(chave(i.dados.titulo)) || null })),
      });
    } catch (e) { next(e); }
  });

  // Carrega do Bling os itens que ainda faltam (em lotes pequenos; a tela chama ate zerar).
  router.post('/:id/carregar', async (req, res, next) => {
    try {
      const copia = await buscarCopia(Number(req.params.id));
      if (!copia) return res.status(404).json({ error: 'Cópia não encontrada.' });
      const lote = await prisma.$queryRawUnsafe<any[]>(
        `SELECT * FROM "CopiaMotoItem" WHERE "copiaId" = $1 AND "carregado" = false ORDER BY "ordem" LIMIT 5`, copia.id);
      const [origem, destino] = await Promise.all([carregarMoto(copia.origemId), carregarMoto(copia.destinoId)]);
      for (const item of lote) {
        let novo = { dados: item.dados, extra: item.extra };
        try {
          novo = await completarComBling(item, copia.campos, origem, destino);
        } catch (e: any) {
          novo.extra = { ...item.extra, avisos: [...(item.extra?.avisos || []), `Não carregou do Bling: ${e?.message || 'erro'}`] };
        }
        const json = JSON.stringify(novo.dados);
        await prisma.$executeRawUnsafe(
          `UPDATE "CopiaMotoItem" SET "dados" = $2::jsonb, "original" = $2::jsonb, "extra" = $3::jsonb, "carregado" = true WHERE "id" = $1 AND "carregado" = false`,
          item.id, json, JSON.stringify(novo.extra));
      }
      const falta = await prisma.$queryRawUnsafe<any[]>(`SELECT COUNT(*)::int AS "n" FROM "CopiaMotoItem" WHERE "copiaId" = $1 AND "carregado" = false`, copia.id);
      res.json({ ok: true, restantes: falta[0].n });
    } catch (e) { next(e); }
  });

  // Ajuste manual de um item (fica no historico).
  router.put('/itens/:itemId', async (req, res, next) => {
    try {
      const item = await buscarItem(Number(req.params.itemId));
      if (!item) return res.status(404).json({ error: 'Item não encontrado.' });
      if (item.status === 'criado' || item.status === 'processando') return res.status(400).json({ error: 'Este item já foi enviado ao Pré-Cadastro.' });
      const dados = { ...item.dados };
      const mudancas: any[] = [];
      const em = new Date().toISOString();
      for (const campo of EDITAVEIS) {
        if (req.body?.[campo] === undefined) continue;
        let valor: any = req.body[campo];
        if (NUMERICOS.includes(campo)) {
          valor = numero(String(valor ?? '').replace(',', '.'));
          if (campo === 'estoque') valor = Math.max(1, Math.trunc(valor || 1));
          if (campo === 'precoVenda') valor = valor || 0;
        } else if (campo === 'sucata' || campo === 'pecaRestrita') {
          valor = Boolean(valor);
        } else {
          valor = String(valor ?? '').trim();
          if (campo === 'titulo') valor = valor.slice(0, 60);
          if (campo === 'detranEtiqueta') valor = valor.toUpperCase();
        }
        const antes = dados[campo] ?? (NUMERICOS.includes(campo) ? null : '');
        if (String(antes ?? '') === String(valor ?? '')) continue;
        dados[campo] = valor;
        mudancas.push({ em, por: usuario(req), campo, de: antes, para: valor });
      }
      // mudou o numero da peca: atualiza tambem a linha do codigo PN no texto
      if (mudancas.some((m) => m.campo === 'numeroPeca') && !mudancas.some((m) => m.campo === 'descricaoPeca')) {
        dados.descricaoPeca = preencherPN(String(dados.descricaoPeca || ''), dados.numeroPeca);
      }
      if (dados.sucata && dados.pecaRestrita) return res.status(400).json({ error: 'Marque Sucata ou Restrita, não as duas.' });
      if (!dados.titulo) return res.status(400).json({ error: 'O título não pode ficar vazio.' });
      if (mudancas.length) {
        await prisma.$executeRawUnsafe(
          `UPDATE "CopiaMotoItem" SET "dados" = $2::jsonb, "historico" = "historico" || $3::jsonb, "atualizadoEm" = now() WHERE "id" = $1`,
          item.id, JSON.stringify(dados), JSON.stringify(mudancas));
      }
      res.json({ ok: true, item: { ...item, dados, historico: [...item.historico, ...mudancas] } });
    } catch (e) { next(e); }
  });

  // Descarta ou restaura itens.
  router.post('/:id/situacao', async (req, res, next) => {
    try {
      const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger);
      const descartar = req.body?.status === 'descartado';
      if (!ids.length) return res.status(400).json({ error: 'Selecione ao menos um item.' });
      const log = JSON.stringify([{ em: new Date().toISOString(), por: usuario(req), campo: 'situacao', de: descartar ? 'na lista' : 'descartado', para: descartar ? 'descartado' : 'na lista' }]);
      await prisma.$executeRawUnsafe(
        `UPDATE "CopiaMotoItem" SET "status" = $3, "erro" = NULL, "historico" = "historico" || $4::jsonb, "atualizadoEm" = now()
          WHERE "copiaId" = $1 AND "id" = ANY($2::int[]) AND "status" = ANY($5::text[])`,
        Number(req.params.id), ids, descartar ? 'descartado' : 'pendente', log, descartar ? ['pendente', 'erro'] : ['descartado']);
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  // Cria UM item no Pre-Cadastro (a tela chama um por vez, com barra de progresso). O ID do SKU e' gerado aqui.
  router.post('/itens/:itemId/processar', async (req, res, next) => {
    try {
      const travado = await prisma.$queryRawUnsafe<any[]>(
        `UPDATE "CopiaMotoItem" SET "status" = 'processando', "erro" = NULL, "atualizadoEm" = now()
          WHERE "id" = $1 AND "status" IN ('pendente','erro') AND "carregado" = true RETURNING *`,
        Number(req.params.itemId));
      const item = travado[0];
      if (!item) return res.status(409).json({ ok: false, error: 'Item já enviado, descartado ou ainda carregando.' });

      const falhar = async (mensagem: string) => {
        await prisma.$executeRawUnsafe(`UPDATE "CopiaMotoItem" SET "status" = 'erro', "erro" = $2, "atualizadoEm" = now() WHERE "id" = $1`, item.id, mensagem);
        res.json({ ok: false, error: mensagem });
      };

      try {
        const copia = await buscarCopia(item.copiaId);
        const destino = await carregarMoto(copia.destinoId);
        const d = item.dados;
        const etiquetas = String(d.detranEtiqueta || '').split('/').map((e: string) => e.trim()).filter(Boolean);
        const avulsas = etiquetas.filter((e: string) => { const m = e.replace(/\s+/g, '').match(/(\d{3})$/); return !m || Number(m[1]) < 1 || Number(m[1]) > 34; });
        if (avulsas.length && !d.tipoPecaAvulsa) return await falhar('Selecione o Tipo de Peça da etiqueta avulsa.');

        const { sugestao } = await deps.proximoIdMoto(copia.destinoId);
        if (!sugestao) return await falhar('A moto de destino não tem prefixo de SKU.');

        let categoria = d.categoriaMLId ? { id: d.categoriaMLId, nome: d.categoriaMLNome } : null;
        if (!categoria) categoria = await buscarCategoriaML(d.titulo);

        const r = await deps.criarPreCadastro({
          motoId: copia.destinoId,
          idPeca: sugestao,
          descricao: d.titulo,
          descricaoPecaTitulo: separarTitulo(d.titulo, destino).parte || d.titulo,
          descricaoPeca: d.descricaoPeca || null,
          precoVenda: Number(d.precoVenda) || 0,
          condicao: d.condicao,
          peso: d.peso, largura: d.largura, altura: d.altura, profundidade: d.profundidade,
          numeroPeca: d.numeroPeca || null,
          numeroMotor: d.numeroMotor || null,
          detranEtiqueta: etiquetas.length ? etiquetas.join(' / ') : null,
          tipoPecaAvulsa: avulsas.length ? d.tipoPecaAvulsa : null,
          tiposEtiqueta: avulsas.reduce((acc: Record<string, string>, e: string) => { acc[e.toUpperCase()] = d.tipoPecaAvulsa; return acc; }, {}),
          localizacao: d.localizacao || null,
          estoque: Number(d.estoque) || 1,
          categoriaMLId: categoria?.id || null,
          categoriaMLNome: categoria?.nome || null,
          urlRef: d.urlRef || null,
          pecaRestrita: Boolean(d.pecaRestrita),
          sucata: Boolean(d.sucata),
        }, { aguardarPasta: true });

        if (r.status >= 300) return await falhar(String(r.body?.error || 'Erro ao criar o pré-cadastro'));

        await registrarAutorCadastro(r.body.id, usuario(req));

        const avisos: string[] = [];
        if (r.body?._pastaOk === false) avisos.push('A pasta no Drive não foi criada: confira');
        await prisma.$executeRawUnsafe(
          `UPDATE "CopiaMotoItem" SET "status" = 'criado', "skuCriado" = $2, "cadastroId" = $3, "extra" = "extra" || $4::jsonb, "historico" = "historico" || $5::jsonb, "atualizadoEm" = now() WHERE "id" = $1`,
          item.id, sugestao, Number(r.body.id), JSON.stringify({ avisosCriacao: avisos }),
          JSON.stringify([{ em: new Date().toISOString(), por: usuario(req), campo: 'situacao', de: 'na lista', para: `criado como ${sugestao}` }]));
        res.json({ ok: true, sku: sugestao, avisos });
      } catch (e: any) {
        await falhar(String(e?.message || 'Erro ao criar o pré-cadastro'));
      }
    } catch (e) { next(e); }
  });

  // Desiste da copia. O que ja foi criado no Pre-Cadastro continua la, e fica no historico.
  router.delete('/:id', async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const criados = await prisma.$queryRawUnsafe<any[]>(`SELECT COUNT(*)::int AS "n" FROM "CopiaMotoItem" WHERE "copiaId" = $1 AND "status" IN ('criado','processando')`, id);
      if (criados[0].n > 0) {
        await prisma.$executeRawUnsafe(`DELETE FROM "CopiaMotoItem" WHERE "copiaId" = $1 AND "status" NOT IN ('criado','processando')`, id);
        await prisma.$executeRawUnsafe(`UPDATE "CopiaMoto" SET "status" = 'encerrada' WHERE "id" = $1`, id);
        return res.json({ ok: true, encerrada: true, criados: criados[0].n });
      }
      await prisma.$executeRawUnsafe(`DELETE FROM "CopiaMotoItem" WHERE "copiaId" = $1`, id);
      await prisma.$executeRawUnsafe(`DELETE FROM "CopiaMoto" WHERE "id" = $1`, id);
      res.json({ ok: true, encerrada: false });
    } catch (e) { next(e); }
  });

  return router;
}
