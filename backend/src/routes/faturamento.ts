import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { getSaldoMercadoPagoPersistido } from './mercado-livre';
import { carregarCategoriasEfetivasPorSku } from './curva-abc';

export const faturamentoRouter = Router();

function getBaseSku(value: string | null | undefined) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/-\d+$/, '');
}

function normalizeDespesaCategoria(value: any) {
  return String(value ?? '').trim().toLowerCase();
}

// Dashboard: lê APENAS o saldo persistido (gravado 1x/dia pelo job das 7:30). Sem consulta ao vivo
// ao Mercado Pago — por isso é instantâneo e nunca fica "demorando para responder".
async function loadDashboardMercadoPagoSaldo() {
  try {
    const persistido = await getSaldoMercadoPagoPersistido();
    if (persistido?.resumo) {
      return { ...persistido.resumo, atualizadoEm: persistido.atualizadoEm ? persistido.atualizadoEm.toISOString() : null };
    }
    return {
      connected: true,
      aguardandoPrimeira: true,
      error: 'Saldo ainda nao atualizado. E calculado 1x por dia (rotina das 7:30).',
      consultadoEm: new Date().toISOString(),
    };
  } catch (error: any) {
    return {
      connected: true,
      error: String(error?.message || 'Nao foi possivel ler o saldo do Mercado Pago.'),
      consultadoEm: new Date().toISOString(),
    };
  }
}

// GET /faturamento/geral — receita líquida mensal (Valor Líquido = já descontado taxa+frete)
faturamentoRouter.get('/geral', async (req, res, next) => {
  try {
    const pecas: any[] = await (prisma as any).peca.findMany({
      where: { disponivel: false, emPrejuizo: false, dataVenda: { not: null }, precoML: { gt: 0 } }, // brinde (valor 0) nao conta como venda
      select: { valorLiq: true, precoML: true, dataVenda: true, sucata: true, blingPedidoNum: true }
    });

    // Sucata: varios chassis (pecas) podem representar 1 unica venda do mesmo pedido —
    // conta como 1 unidade no "qtd" em vez de 1 por chassi, mas soma a receita normalmente.
    const pedidosSucataContadosPorMes = new Set<string>();

    const por_mes: Record<string, any> = {};
    pecas.forEach(p => {
      if (!p.dataVenda) return;
      const d = new Date(p.dataVenda);
      const key = `${d.getFullYear()}-${d.getMonth() + 1}`;
      if (!por_mes[key]) por_mes[key] = { receita: 0, receitaLiq: 0, qtd: 0, mes: d.getMonth() + 1, ano: d.getFullYear() };
      por_mes[key].receita    += Number(p.precoML);   // bruta
      por_mes[key].receitaLiq += Number(p.valorLiq);  // líquida

      const ehSucata = Boolean(p.sucata);
      const pedidoNum = String(p.blingPedidoNum || '').trim();
      const chaveSucata = `${key}::${pedidoNum}`;
      const contaComoItem = !ehSucata || !pedidoNum || !pedidosSucataContadosPorMes.has(chaveSucata);
      if (ehSucata && pedidoNum) pedidosSucataContadosPorMes.add(chaveSucata);
      if (contaComoItem) por_mes[key].qtd += 1;
    });

    res.json(Object.values(por_mes).sort((a, b) =>
      a.ano !== b.ano ? a.ano - b.ano : a.mes - b.mes
    ));
  } catch (e) { next(e); }
});

// GET /faturamento/vendas-por-dia — quantidade de vendas por dia (calendario). Mesma contagem do /geral:
// brinde (valor 0) nao conta e sucata de um mesmo pedido no mesmo dia conta 1 so.
faturamentoRouter.get('/vendas-por-dia', async (req, res, next) => {
  try {
    const pecas: any[] = await (prisma as any).peca.findMany({
      where: { disponivel: false, emPrejuizo: false, dataVenda: { not: null }, precoML: { gt: 0 } },
      select: { dataVenda: true, sucata: true, blingPedidoNum: true },
    });
    const sucataContada = new Set<string>();
    const dias: Record<string, number> = {};
    for (const p of pecas) {
      if (!p.dataVenda) continue;
      const dia = new Date(p.dataVenda).toISOString().slice(0, 10);
      const pedidoNum = String(p.blingPedidoNum || '').trim();
      if (p.sucata && pedidoNum) {
        const chave = `${dia}::${pedidoNum}`;
        if (sucataContada.has(chave)) continue;
        sucataContada.add(chave);
      }
      dias[dia] = (dias[dia] || 0) + 1;
    }
    res.json({ ok: true, dias });
  } catch (e) { next(e); }
});

// GET /faturamento/por-moto — receita por moto/mês
faturamentoRouter.get('/por-moto', async (req, res, next) => {
  try {
    const pecas: any[] = await (prisma as any).peca.findMany({
      where: { disponivel: false, emPrejuizo: false, dataVenda: { not: null }, precoML: { gt: 0 } }, // brinde (valor 0) nao conta como venda
      select: { valorLiq: true, precoML: true, dataVenda: true, sucata: true, blingPedidoNum: true, moto: { select: { id: true, marca: true, modelo: true } } }
    });
    const blingCfg = await prisma.blingConfig.findFirst({ select: { prefixos: true } });
    const prefixos: any[] = Array.isArray(blingCfg?.prefixos) ? (blingCfg!.prefixos as any[]) : [];
    const prefixoPorMoto = new Map<number, string>(
      prefixos.filter((p) => p?.motoId && p?.prefixo).map((p) => [Number(p.motoId), String(p.prefixo).toUpperCase()]),
    );

    // Sucata: um unico pedido pode ter chassis de varias motos diferentes (1 chassi de cada).
    // A receita e' dividida normalmente entre as motos, mas a CONTAGEM tem que valer 1 unica vez
    // no total do periodo (nao 1 por moto tocada) — por isso o set e' global por pedido/mes,
    // sem entrar o motoId na chave: so a primeira moto encontrada daquele pedido ganha o "+1".
    const pedidosSucataJaContadosNoMes = new Set<string>();

    const por_moto_mes: Record<string, any> = {};
    pecas.forEach(p => {
      if (!p.dataVenda) return;
      const d = new Date(p.dataVenda);
      const key = `${p.moto.id}-${d.getFullYear()}-${d.getMonth() + 1}`;
      if (!por_moto_mes[key]) por_moto_mes[key] = {
        motoId: p.moto.id,
        skuPrefix: prefixoPorMoto.get(p.moto.id) || null,
        moto: `${p.moto.marca} ${p.moto.modelo}`,
        mes: d.getMonth() + 1, ano: d.getFullYear(),
        receita: 0, receitaLiq: 0, qtd: 0
      };
      por_moto_mes[key].receita    += Number(p.precoML);
      por_moto_mes[key].receitaLiq += Number(p.valorLiq);

      const ehSucata = Boolean(p.sucata);
      const pedidoNum = String(p.blingPedidoNum || '').trim();
      const chaveSucataMes = `${d.getFullYear()}-${d.getMonth() + 1}::${pedidoNum}`;
      const contaComoItem = !ehSucata || !pedidoNum || !pedidosSucataJaContadosNoMes.has(chaveSucataMes);
      if (ehSucata && pedidoNum) pedidosSucataJaContadosNoMes.add(chaveSucataMes);
      if (contaComoItem) por_moto_mes[key].qtd += 1;
    });

    res.json(Object.values(por_moto_mes).sort((a, b) =>
      a.ano !== b.ano ? a.ano - b.ano : a.mes - b.mes
    ));
  } catch (e) { next(e); }
});

// GET /faturamento/tempo-giro — tempo entre cadastro da peca e a venda (dias) e valor da venda,
// peca a peca. Retorna dado bruto (1 linha por peca vendida) pra o frontend montar distribuicao
// por faixa (tempo de giro e por valor) e medias/contagens gerais/por SKU/por moto, com os mesmos
// filtros de ano/mes/marca/moto da aba estoque.
faturamentoRouter.get('/tempo-giro', async (req, res, next) => {
  try {
    const pecas = await prisma.peca.findMany({
      where: { disponivel: false, emPrejuizo: false, dataVenda: { not: null }, precoML: { gt: 0 } }, // brinde (valor 0) nao conta como venda
      select: {
        idPeca: true, descricao: true, cadastro: true, dataVenda: true, precoML: true,
        moto: { select: { id: true, marca: true, modelo: true, ano: true } },
      },
    });
    const blingCfgGiro = await prisma.blingConfig.findFirst({ select: { prefixos: true } });
    const prefixosGiro: any[] = Array.isArray(blingCfgGiro?.prefixos) ? (blingCfgGiro!.prefixos as any[]) : [];
    const prefixoPorMotoGiro = new Map<number, string>(
      prefixosGiro.filter((p) => p?.motoId && p?.prefixo).map((p) => [Number(p.motoId), String(p.prefixo).toUpperCase()]),
    );

    const linhas = pecas
      .map((p) => {
        const cad = new Date(p.cadastro);
        const venda = new Date(p.dataVenda as Date);
        // `dataVenda` e' so DATA (00:00 UTC) e `cadastro` tem HORA: comparar os instantes derrubava venda no MESMO dia do cadastro
        // (venda 00:00 < cadastro 13:07). Compara por DIA de calendario (cadastro no horario de Brasilia, UTC-3).
        const diaCad = new Date(cad.getTime() - 3 * 3600000).toISOString().slice(0, 10);
        const diaVenda = venda.toISOString().slice(0, 10);
        const diasGiro = Math.max(0, Math.round((Date.parse(diaVenda) - Date.parse(diaCad)) / 86400000));
        return {
          idPeca: p.idPeca,
          descricao: p.descricao || '',
          skuBase: getBaseSku(p.idPeca),
          motoId: p.moto.id,
          skuPrefix: prefixoPorMotoGiro.get(p.moto.id) || null,
          moto: `${p.moto.marca} ${p.moto.modelo}`,
          motoAno: p.moto.ano,
          cadastro: p.cadastro,
          dataVenda: p.dataVenda,
          anoVenda: venda.getFullYear(),
          mesVenda: venda.getMonth() + 1,
          diasGiro,
          diaCad,
          diaVenda,
          valor: Number(p.precoML),
        };
      })
      // venda ANTES do dia do cadastro seria dado inconsistente (ex.: migracao antiga) — nao entra na analise.
      .filter((l) => l.diaVenda >= l.diaCad);

    res.json({ ok: true, linhas });
  } catch (e) { next(e); }
});

// GET /faturamento/provisao — projecao de payback por moto: receita liquida acumulada (pecas
// vendidas) vs precoCompra da moto, com ritmo de venda (R$/dia e pecas/dia) desde a 1a venda,
// pra estimar em quantos dias a moto se paga e em quantos dias o estoque restante se esgota.
faturamentoRouter.get('/provisao', async (req, res, next) => {
  try {
    const motos = await prisma.moto.findMany({
      select: { id: true, marca: true, modelo: true, ano: true, precoCompra: true },
    });
    const pecas = await prisma.peca.findMany({
      where: { emPrejuizo: false },
      select: { motoId: true, disponivel: true, valorLiq: true, dataVenda: true },
    });
    const blingCfg = await prisma.blingConfig.findFirst({ select: { prefixos: true } });
    const prefixos: any[] = Array.isArray(blingCfg?.prefixos) ? (blingCfg!.prefixos as any[]) : [];
    const prefixoPorMoto = new Map<number, string>(
      prefixos.filter((p) => p?.motoId && p?.prefixo).map((p) => [Number(p.motoId), String(p.prefixo).toUpperCase()]),
    );

    const porMoto = new Map<number, { receitaLiq: number; qtdVendida: number; qtdEstoque: number; primeiraVenda: Date | null; ultimaVenda: Date | null }>();
    for (const moto of motos) {
      porMoto.set(moto.id, { receitaLiq: 0, qtdVendida: 0, qtdEstoque: 0, primeiraVenda: null, ultimaVenda: null });
    }
    for (const p of pecas) {
      const agg = porMoto.get(p.motoId);
      if (!agg) continue;
      if (p.disponivel) {
        agg.qtdEstoque += 1;
      } else {
        // Vendida = disponivel:false, igual o resto do sistema conta (ex: GET /motos). Nao exige
        // dataVenda preenchida — uma peca pode ficar indisponivel um pouco antes da data de
        // venda ser registrada (sync em etapas), e antes so contava aqui se tivesse dataVenda,
        // fazendo a peca "sumir" do calculo (nem estoque, nem vendida) e a receita ficar a menor.
        agg.receitaLiq += Number(p.valorLiq);
        agg.qtdVendida += 1;
        if (p.dataVenda) {
          const venda = new Date(p.dataVenda);
          if (!agg.primeiraVenda || venda < agg.primeiraVenda) agg.primeiraVenda = venda;
          if (!agg.ultimaVenda || venda > agg.ultimaVenda) agg.ultimaVenda = venda;
        }
      }
    }

    const linhas = motos.map((moto) => {
      const agg = porMoto.get(moto.id)!;
      return {
        motoId: moto.id,
        skuPrefix: prefixoPorMoto.get(moto.id) || null,
        moto: `${moto.marca} ${moto.modelo}`,
        marca: moto.marca,
        motoAno: moto.ano,
        precoCompra: Number(moto.precoCompra),
        receitaLiq: agg.receitaLiq,
        qtdVendida: agg.qtdVendida,
        qtdEstoque: agg.qtdEstoque,
        primeiraVenda: agg.primeiraVenda,
        ultimaVenda: agg.ultimaVenda,
      };
    });

    res.json({ ok: true, linhas });
  } catch (e) { next(e); }
});

// GET /faturamento/mapa-categorias — SKU base -> categorias efetivas, exatamente como
// configurado na Curva ABC (modo todas/principal/especifica + unificacao). Usado pelo
// drill-down "por categoria" das abas Tempo de Giro / Por Valor do Faturamento Geral.
faturamentoRouter.get('/mapa-categorias', async (req, res, next) => {
  try {
    const mapa = await carregarCategoriasEfetivasPorSku();
    const obj: Record<string, string[]> = {};
    for (const [sku, categorias] of mapa.entries()) obj[sku] = categorias;
    res.json({ ok: true, mapa: obj });
  } catch (e) { next(e); }
});

// GET /faturamento/dashboard
faturamentoRouter.get('/dashboard', async (req, res, next) => {
  try {
    const [totalMotos, totalPecas, pecasVendidas, pecasDisp, motos, despesas, mercadoLivreSaldo, totalPrejuizo] = await Promise.all([
      prisma.moto.count(),
      prisma.peca.count(),
      (prisma as any).peca.findMany({ where: { disponivel: false, emPrejuizo: false, dataVenda: { not: null } }, select: { precoML: true, valorLiq: true, valorTaxas: true, valorFrete: true, sucata: true } }) as Promise<any[]>,
      (prisma as any).peca.findMany({ where: { disponivel: true, emPrejuizo: false }, select: { idPeca: true, precoML: true, valorLiq: true, sucata: true } }) as Promise<any[]>,
      prisma.moto.findMany({ select: { precoCompra: true } }),
      prisma.despesa.findMany({ select: { valor: true, categoria: true } }),
      loadDashboardMercadoPagoSaldo(),
      prisma.peca.count({ where: { emPrejuizo: true } }),
    ]);

    const receitaBruta  = pecasVendidas.reduce((s, p) => s + Number(p.precoML), 0);
    const receitaLiq    = pecasVendidas.reduce((s, p) => s + Number(p.valorLiq), 0);
    const comissaoML    = pecasVendidas.reduce((s, p) => s + Number(p.valorTaxas), 0);
    const frete         = pecasVendidas.reduce((s, p) => s + Number(p.valorFrete), 0);
    const valorEst      = pecasDisp.reduce((s, p) => s + Number(p.precoML), 0);
    const valorEstLiq   = pecasDisp.reduce((s, p) => s + Number(p.valorLiq), 0);
    // As quantidades seguem a tela de Estoque (sem sucata); os valores em dinheiro continuam com tudo.
    const dispSemSucata = pecasDisp.filter((p) => !p.sucata);
    const vendidasSemSucata = pecasVendidas.filter((p) => !p.sucata);
    const totalIdsDisponiveis = new Set(
      dispSemSucata
        .map((p) => getBaseSku(p.idPeca))
        .filter(Boolean),
    ).size;

    // CMV = preços de compra + despesas categoria Moto
    const investido     = motos.reduce((s, m) => s + Number(m.precoCompra), 0);
    const comprasMoto   = despesas.filter(d => normalizeDespesaCategoria(d.categoria) === 'moto').reduce((s, d) => s + Number(d.valor), 0);
    const cmv           = investido + comprasMoto;

    // Despesas operacionais (sem categoria Moto)
    const totalDesp     = despesas.filter(d => normalizeDespesaCategoria(d.categoria) !== 'moto').reduce((s, d) => s + Number(d.valor), 0);

    res.json({
      totalMotos,
      totalPecas,
      totalDisponivel: dispSemSucata.length,
      totalIdsDisponiveis,
      totalVendidas:   vendidasSemSucata.length,
      sucataEstoque:   pecasDisp.length - dispSemSucata.length,
      sucataVendidas:  pecasVendidas.length - vendidasSemSucata.length,
      totalPrejuizo,
      receitaBruta,
      receitaLiq,
      comissaoML,
      frete,
      valorEst,
      valorEstLiq,
      investido,
      cmv,
      totalDesp,
      lucroOp: receitaLiq - cmv - totalDesp,
      mercadoLivreSaldo,
    });
  } catch (e) { next(e); }
});

// GET /faturamento/estoque-percentual — % do estoque vendido por mês/moto
faturamentoRouter.get('/estoque-percentual', async (req, res, next) => {
  try {
    // Buscar todas as peças com dados necessários (excluindo prejuízos e sucata — sucata nao
    // tem valor declarado enquanto em estoque, so ganha precoML/valorLiq na venda, o que
    // distorce o % (aparenta vender mais do que "tinha" em estoque).
    const pecas: any[] = await (prisma as any).peca.findMany({
      where: { emPrejuizo: false, sucata: false },
      select: {
        valorLiq: true,
        precoML:  true,
        cadastro: true,
        dataVenda: true,
        disponivel: true,
        moto: { select: { id: true, marca: true, modelo: true, ano: true } },
      },
    });

    // Determinar range de meses existentes nas vendas
    const mesesVenda = pecas
      .filter(p => p.dataVenda)
      .map(p => {
        const d = new Date(p.dataVenda!);
        return { ano: d.getFullYear(), mes: d.getMonth() + 1 };
      });

    if (mesesVenda.length === 0) { res.json({ meses: [], porMoto: [], consolidado: [] }); return; }

    // Range de meses: do mais antigo ao mais recente com venda
    const minAno  = Math.min(...mesesVenda.map(m => m.ano));
    const minMes  = Math.min(...mesesVenda.filter(m => m.ano === minAno).map(m => m.mes));
    const maxAno  = Math.max(...mesesVenda.map(m => m.ano));
    const maxMes  = Math.max(...mesesVenda.filter(m => m.ano === maxAno).map(m => m.mes));

    // Gerar lista de meses no range
    const meses: { ano: number; mes: number; key: string }[] = [];
    let a = minAno, m = minMes;
    while (a < maxAno || (a === maxAno && m <= maxMes)) {
      meses.push({ ano: a, mes: m, key: `${a}-${String(m).padStart(2, '0')}` });
      m++; if (m > 12) { m = 1; a++; }
    }

    // Agrupar peças por moto
    const motoMap: Record<number, { id: number; nome: string; pecas: typeof pecas }> = {};
    for (const p of pecas) {
      const mid = p.moto.id;
      if (!motoMap[mid]) {
        motoMap[mid] = {
          id: mid,
          nome: `${p.moto.marca} ${p.moto.modelo}${p.moto.ano ? ' ' + p.moto.ano : ''}`,
          pecas: [],
        };
      }
      motoMap[mid].pecas.push(p);
    }

    // Para cada moto × mês: calcular estoque início do mês e vendas do mês
    const porMoto: any[] = [];
    const consolidadoMap: Record<string, { estoqueInicio: number; vendido: number; qtdVendida: number }> = {};

    for (const motoData of Object.values(motoMap)) {
      for (const { ano, mes, key } of meses) {
        const inicioMes = new Date(ano, mes - 1, 1);
        const fimMes    = new Date(ano, mes, 1);

        // Estoque no início do mês: cadastrado antes do início do mês
        // E (ainda disponível OU foi vendida durante ou depois do início do mês)
        const estoqueInicioPecas = motoData.pecas.filter(p => {
          const cad = new Date(p.cadastro);
          if (cad >= inicioMes) return false;
          if (p.disponivel) return true;
          if (!p.dataVenda) return false;
          return new Date(p.dataVenda) >= inicioMes;
        });

        // Vendas no mês
        const vendidasMes = motoData.pecas.filter(p => {
          if (!p.dataVenda) return false;
          const dv = new Date(p.dataVenda);
          return dv >= inicioMes && dv < fimMes;
        });

        const estoqueInicio = estoqueInicioPecas.reduce((s, p) => s + Number(p.valorLiq || p.precoML), 0);
        const vendido       = vendidasMes.reduce((s, p) => s + Number(p.valorLiq), 0);
        const percentual    = estoqueInicio > 0 ? (vendido / estoqueInicio) * 100 : 0;

        if (estoqueInicio > 0 || vendido > 0) {
          porMoto.push({
            motoId: motoData.id,
            moto:   motoData.nome,
            ano, mes, key,
            estoqueInicio: Math.round(estoqueInicio * 100) / 100,
            vendido:       Math.round(vendido * 100) / 100,
            qtdVendida:    vendidasMes.length,
            percentual:    Math.round(percentual * 10) / 10,
          });
        }

        // Consolidado
        if (!consolidadoMap[key]) consolidadoMap[key] = { estoqueInicio: 0, vendido: 0, qtdVendida: 0 };
        consolidadoMap[key].estoqueInicio += estoqueInicio;
        consolidadoMap[key].vendido       += vendido;
        consolidadoMap[key].qtdVendida    += vendidasMes.length;
      }
    }

    // Consolidado final
    const consolidado = meses
      .filter(({ key }) => consolidadoMap[key])
      .map(({ ano, mes, key }) => {
        const c = consolidadoMap[key];
        return {
          ano, mes, key,
          estoqueInicio: Math.round(c.estoqueInicio * 100) / 100,
          vendido:       Math.round(c.vendido * 100) / 100,
          qtdVendida:    c.qtdVendida,
          percentual:    c.estoqueInicio > 0
            ? Math.round((c.vendido / c.estoqueInicio) * 1000) / 10
            : 0,
        };
      });

    res.json({ meses: meses.map(m => m.key), porMoto, consolidado });
  } catch (e) { next(e); }
});
