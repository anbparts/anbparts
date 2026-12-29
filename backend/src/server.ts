import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { armazenagemRouter } from './routes/armazenagem';
import { authRouter } from './routes/auth';
import { pendenteRecebimentoRouter } from './routes/pendenteRecebimento';
import { fipeRouter } from './routes/fipe';
import { preferenciasRouter } from './routes/preferencias';
import { anthropicConfigRouter } from './routes/anthropicConfig';
import { blingRouter, startBlingAuditoriaScheduler , startImportacaoVendasAutomatica } from './routes/bling';
import { cadastroRouter } from './routes/cadastro';
import { configuracoesGeraisRouter } from './routes/configuracoes-gerais';
import { configuracoesUsuariosRouter } from './routes/configuracoes-usuarios';
import { confMetaRouter } from './routes/conf-meta';
import { confCorreiosRouter } from './routes/conf-correios';
import { melhorEnvioRouter } from './routes/melhorenvio';
import { startRenovacaoMelhorEnvio } from './lib/melhorenvio';
import { confSeparacaoRouter } from './routes/conf-separacao';
import { confTextoPecaRouter } from './routes/conf-texto-peca';
import { curvaAbcRouter } from './routes/curva-abc';
import { categoriasPecaRouter } from './routes/categoriasPeca';
import { relatorioOperacionalRouter } from './routes/relatorio-operacional';
import { devolucoesRouter } from './routes/devolucoes';
import { devolucaoHistoricoRouter } from './routes/devolucaoHistorico';
import { empresaRouter } from './routes/empresa';
import { etiquetasDetranRouter } from './routes/etiquetas-detran';
import { etiquetasRouter } from './routes/etiquetas';
import { ativosRouter } from './routes/ativos';
import { faturamentoRouter } from './routes/faturamento';
import { financeiroRouter, startFinanceiroSchedulers } from './routes/financeiro';
import { googleDriveRouter } from './routes/google-drive';
import { importRouter } from './routes/import';
import { inventarioRouter } from './routes/inventario';
import { mercadoLivreRouter, startMercadoLivreScheduler } from './routes/mercado-livre';
import { motosRouter } from './routes/motos';
import { notificacoesRouter } from './routes/notificacoes';
import { nuvemshopRouter } from './routes/nuvemshop';
import { nuvemshopAnuncioRouter } from './routes/nuvemshopAnuncio';
import { anuncioAjusteRouter } from './routes/anuncioAjuste';
import { anuncioVinculosRouter } from './routes/anuncioVinculos';
import { anuncioListaRouter } from './routes/anuncioLista';
import { brindeRouter } from './routes/brinde';
import { termoRetiradaRouter } from './routes/termoRetirada';
import { fornecedoresRouter } from './routes/fornecedores';
import { oficinasRouter } from './routes/oficinas';
import { solicitacoesRouter } from './routes/solicitacoes';
import { monitorConexoesRouter } from './routes/monitor-conexoes';
import { startMonitorConexoesScheduler } from './lib/monitor-conexoes';
import { mlAnuncioRouter } from './routes/mlAnuncio';import { aquecerFolhasMoto } from './lib/mlCategorias';
import { pecasRouter, startLimpezaFotosPecaScheduler } from './routes/pecas';
import { sucataRouter } from './routes/sucata';
import { shopeeRouter } from './routes/shopee';
import { etiquetasTransporteRouter } from './routes/etiquetas-transporte';
import { olxRouter, startOlxScheduler } from './routes/olx';
import { blingPedidosRouter } from './routes/blingPedidos';
import { startBlingPedidosScheduler } from './lib/bling-pedidos';
import { propostasComerciaisRouter } from './routes/propostas-comerciais';
import { startPropostasScheduler } from './lib/propostas-comerciais';
import { magaluRouter } from './routes/magalu';
import { authMiddleware } from './middlewares/auth';
import { errorMiddleware } from './middlewares/error';
import { startFotosPendentesWhatsappScheduler } from './lib/fotos-pendentes-whatsapp';
import { startFotosDrivePendentesScheduler } from './lib/fotos-drive-aviso';
import { startDetranBaixaDigestScheduler } from './lib/detran-baixa-digest';
import { startDetranAtivacaoDigestScheduler } from './lib/detran-ativacao-digest';
import { startReversaoPrecoDescontoScheduler } from './lib/reversao-preco-desconto';
import { startCorreiosFaturaScheduler } from './lib/correios-fatura';
import { startCorreiosEntregaScheduler } from './lib/correios-entregas';

// Sem esses handlers, uma promise rejeitada sem .catch() em QUALQUER lugar do processo
// (nao so nessa requisicao) derruba o Node inteiro (padrao desde o Node 15). O Railway reinicia
// (ON_FAILURE), mas quem estava com uma requisicao aberta na hora recebe um "Internal Server
// Error" em texto puro do proxy, em vez do JSON de erro do errorMiddleware — foi exatamente
// esse o sintoma reportado no relatorio de separacao manual. Loga pra dar pra achar a causa raiz
// da proxima vez, e evita a queda no caso de unhandledRejection (isolado aquele fluxo async).
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  process.exit(1);
});

const app = express();

app.use(cors({
  origin: process.env.FRONTEND_URL || '*',
  credentials: true,
}));

app.use(express.json({ limit: '35mb' }));

app.get('/health', (_, res) => res.json({ ok: true, ts: new Date() }));
app.use('/auth', authRouter);
app.use(authMiddleware);

app.use('/armazenagem', armazenagemRouter);
app.use('/bling', blingRouter);
app.use('/fipe', fipeRouter);
app.use('/preferencias', preferenciasRouter);
app.use('/anthropic', anthropicConfigRouter);
app.use('/pendencias', pendenteRecebimentoRouter);
app.use('/pendente-recebimento', pendenteRecebimentoRouter); // nome antigo (compatibilidade)
app.use('/cadastro', cadastroRouter);
app.use('/configuracoes-gerais', configuracoesGeraisRouter);
app.use('/configuracoes', configuracoesUsuariosRouter);
app.use('/conf-meta', confMetaRouter);
app.use('/conf-correios', confCorreiosRouter);
app.use('/melhorenvio', melhorEnvioRouter);
startRenovacaoMelhorEnvio();
app.use('/conf-separacao', confSeparacaoRouter);
app.use('/conf-texto-peca', confTextoPecaRouter);
app.use('/curva-abc', curvaAbcRouter);
app.use('/categorias-peca', categoriasPecaRouter);
app.use('/relatorio-operacional', relatorioOperacionalRouter);
app.use('/devolucoes', devolucoesRouter);
app.use('/devolucoes-historico', devolucaoHistoricoRouter);
app.use('/empresa', empresaRouter);
app.use('/etiquetas-detran', etiquetasDetranRouter);
app.use('/etiquetas', etiquetasRouter);
app.use('/etiquetas-transporte', etiquetasTransporteRouter);
app.use('/ativos', ativosRouter);
app.use('/faturamento', faturamentoRouter);
app.use('/financeiro', financeiroRouter);
app.use('/google', googleDriveRouter);
app.use('/google-drive', googleDriveRouter);
app.use('/import', importRouter);
app.use('/inventario', inventarioRouter);
app.use('/mercado-livre', mercadoLivreRouter);
app.use('/mercado-livre', mlAnuncioRouter);app.use('/motos', motosRouter);
app.use('/notificacoes', notificacoesRouter);
app.use('/nuvemshop', nuvemshopRouter);
app.use('/nuvemshop', nuvemshopAnuncioRouter);
app.use('/anuncio-ajuste', anuncioAjusteRouter);
app.use('/anuncio-vinculos', anuncioVinculosRouter);
app.use('/anuncio-lista', anuncioListaRouter);
app.use('/brinde', brindeRouter);
app.use('/termo-retirada', termoRetiradaRouter);
app.use('/fornecedores', fornecedoresRouter);
app.use('/oficinas', oficinasRouter);
app.use('/solicitacoes', solicitacoesRouter);
app.use('/monitor-conexoes', monitorConexoesRouter);
app.use('/pecas', pecasRouter);
app.use('/sucata', sucataRouter);
app.use('/shopee', shopeeRouter);
app.use('/olx', olxRouter);
app.use('/bling-pedidos', blingPedidosRouter);
app.use('/propostas-comerciais', propostasComerciaisRouter);
app.use('/magalu', magaluRouter);

app.use(errorMiddleware);

const port = Number(process.env.PORT) || 3333;
app.listen(port, () => {
  startBlingAuditoriaScheduler();
  startFinanceiroSchedulers();
  startMercadoLivreScheduler();
  aquecerFolhasMoto(); // espelho das categorias de moto do ML (aba Anuncio) — carga fria leva ~10-20s
  startLimpezaFotosPecaScheduler();
  startFotosPendentesWhatsappScheduler();
  startFotosDrivePendentesScheduler();
  startDetranBaixaDigestScheduler();
  startDetranAtivacaoDigestScheduler();
  startReversaoPrecoDescontoScheduler();
  startMonitorConexoesScheduler();
  startOlxScheduler();
  startBlingPedidosScheduler();
  startPropostasScheduler();
  startCorreiosFaturaScheduler();
  startCorreiosEntregaScheduler();
  startImportacaoVendasAutomatica();
  console.log(`ANB Backend rodando na porta ${port}`);
});
