// Etiqueta de transporte (PDF 100x150 mm para a impressora termica), gerada a partir dos pedidos selecionados no
// Relatorio de Separacao - PDF. Shopee (API da Shopee, ZPL -> PDF), Mercado Livre (/shipment_labels, PDF do proprio ML)
// e pedido manual ou da Nuvemshop (etiqueta nossa de postagem + DANFE simplificada). Mercado Livre com frete por nossa conta segue o caminho do manual.
import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { listarEtiquetaTransporteLog, lerEtiquetaTransporteLog } from '../lib/etiqueta-transporte-log';
import { magaluReqBruto } from '../lib/magalu-api';
import { diagnosticoEtiquetaShopee, etiquetaMagalu, etiquetaMercadoLivre, etiquetaShopee } from '../lib/etiqueta-transporte';
import { etiquetaPedidoManual, etiquetaSoMelhorEnvio } from '../lib/etiqueta-manual';

export const etiquetasTransporteRouter = Router();

// "Numero loja virtual" do pedido no Bling = order_sn da Shopee. Se a base local nao tem, le o detalhe do pedido (local, depois Bling).
async function numeroLojaDoPedido(id: string, gravado: string | null): Promise<string> {
  const direto = String(gravado || '').trim();
  if (direto) return direto;
  try {
    const lib: any = await import('../lib/bling-pedidos');
    const d = await lib.lerDetalheLocal(id);
    const v = String(d?.numeroLoja || d?.numeroPedidoLoja || '').trim();
    if (v) return v;
  } catch { /* segue para o Bling */ }
  try {
    const bling: any = await import('./bling');
    const r = await bling.blingReq(`/pedidos/vendas/${id}`);
    return String(r?.data?.numeroLoja || r?.data?.numeroPedidoLoja || '').trim();
  } catch { return ''; }
}

const ehShopee = (canal: any) => /shopee|shoppe/i.test(String(canal || ''));
const ehML = (canal: any) => /mercado\s*livre|mercadolivre|meli/i.test(String(canal || ''));
const ehMagalu = (canal: any) => /magalu|magazine/i.test(String(canal || ''));
const ehNuvemshop = (canal: any) => /nuvem|tiendanube/i.test(String(canal || '')); // loja propria: a etiqueta e' a nossa (Melhor Envio / Correios), igual ao manual

// POST /etiquetas-transporte/pedidos { pedidoIds: number[] }
// Cada pedido e' resolvido pelo seu marketplace (Shopee / Mercado Livre / Magalu); sai 1 PDF por pedido.
// -> { ok, arquivos:[{canal,pedidoNum,pdfBase64,total}], pdfBase64 (1o arquivo), total, ignorados:[{pedidoNum,motivo}], falhas:[{pedidoNum,orderSn,motivo}], avisos:[] }
etiquetasTransporteRouter.post('/pedidos', async (req, res, next) => {
  try {
    const ids: string[] = Array.isArray(req.body?.pedidoIds) ? req.body.pedidoIds.map((x: any) => String(Number(x) || '')).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ ok: false, error: 'Selecione ao menos um pedido.' });

    // XML da NF importado na tela (por id do pedido) e "gerar sem DANFE" para o que ficar faltando
    const xmls: Record<string, string> = req.body?.xmls || {};
    const semDanfe = !!req.body?.semDanfe;

    const rows = await prisma.$queryRawUnsafe<Array<{ id: string; numero: string | null; numeroLoja: string | null; canal: string | null; clienteNome: string | null }>>(
      `SELECT "id"::text AS id, "numero", "numeroLoja", "canal", "clienteNome" FROM "BlingPedido" WHERE "id" = ANY($1::bigint[])`, ids,
    );
    const porId = new Map(rows.map((r) => [String(r.id), r]));

    const ignorados: { pedidoNum: string; motivo: string }[] = [];
    const shopeePorSn = new Map<string, string>(); // order_sn -> numero do pedido no sistema
    const mlPorRef = new Map<string, string>();    // id do pedido no ML -> numero do pedido no sistema
    const manuais: { id: string; pedidoNum: string; origem?: string }[] = [];
    const idPorRefML = new Map<string, string>();  // id do pedido no ML -> id do pedido no Bling
    const magaluPorCodigo = new Map<string, string>(); // codigo do pedido no Magalu -> numero do pedido no sistema
    for (const id of ids) {
      const r = porId.get(id);
      const num = r?.numero || id;
      if (!r) { ignorados.push({ pedidoNum: num, motivo: 'Pedido nao encontrado na base local (atualize a lista).' }); continue; }
      if (!String(r.canal || '').trim() || /^manual$/i.test(String(r.canal).trim()) || ehNuvemshop(r.canal)) { manuais.push({ id, pedidoNum: num }); continue; }
      const shopee = ehShopee(r.canal);
      const ml = ehML(r.canal);
      const magalu = ehMagalu(r.canal);
      if (!shopee && !ml && !magalu) { ignorados.push({ pedidoNum: num, motivo: `Canal ${r.canal || 'desconhecido'}: etiqueta disponivel so para Shopee, Mercado Livre, Magalu e pedido manual.` }); continue; }
      const sn = await numeroLojaDoPedido(id, r.numeroLoja);
      if (!sn) { ignorados.push({ pedidoNum: num, motivo: 'Pedido sem o numero da loja (id do pedido no marketplace).' }); continue; }
      (shopee ? shopeePorSn : ml ? mlPorRef : magaluPorCodigo).set(sn, num);
      if (ml) idPorRefML.set(sn, id);
    }
    if (!shopeePorSn.size && !mlPorRef.size && !magaluPorCodigo.size && !manuais.length) {
      return res.status(400).json({ ok: false, error: 'Nenhum dos pedidos selecionados e da Shopee, do Mercado Livre, do Magalu (ou falta o numero da loja) ou manual.', ignorados });
    }

    const falhas: { pedidoNum: string; orderSn: string; motivo: string }[] = [];
    const avisos: string[] = [];
    const erros: string[] = [];

    // 1 PDF por pedido (nao agrupa): cada pedido e' resolvido sozinho no seu marketplace.
    const arquivosPedido: { canal: string; pedidoNum: string; pdfBase64: string; total: number }[] = [];
    for (const [sn, pedidoNum] of Array.from(mlPorRef.entries())) {
      try {
        const r = await etiquetaMercadoLivre([sn]);
        // frete por nossa conta: Melhor Envio se o frete foi comprado la, senao a nossa etiqueta (mesmo caminho do manual)
        if (r.porNossaConta.length) manuais.push({ id: idPorRefML.get(sn)!, pedidoNum, origem: 'Mercado Livre (frete por nossa conta)' });
        for (const x of r.falhas) falhas.push({ pedidoNum, orderSn: x.orderSn, motivo: `Mercado Livre: ${x.motivo}` });
        if (r.resultado) { arquivosPedido.push({ canal: 'Mercado Livre', pedidoNum, pdfBase64: r.resultado.pdf.toString('base64'), total: 1 }); avisos.push(...r.resultado.avisos); }
      } catch (e: any) { falhas.push({ pedidoNum, orderSn: sn, motivo: `Mercado Livre: ${e?.message || e}` }); }
    }
    const precisaXml: { pedidoId: string; pedidoNum: string; cliente: string; motivo: string }[] = [];
    for (const m of manuais) {
      const pendente = (motivo: string) => precisaXml.push({ pedidoId: m.id, pedidoNum: m.pedidoNum, cliente: porId.get(m.id)?.clienteNome || '', motivo });
      try {
        const xml = xmls[m.id];
        // ML com frete nosso: primeiro o que ja esta no Melhor Envio; senao, o caminho do manual
        const r = (m.origem ? await etiquetaSoMelhorEnvio(m.id, m.pedidoNum, avisos, xml) : null) || await etiquetaPedidoManual(m.id, m.pedidoNum, xml);
        if (r.faltaNota && !semDanfe) { pendente(r.faltaNota); continue; }
        r.pdfs.forEach((a, i) => arquivosPedido.push({ canal: 'Manual', pedidoNum: a.nome, pdfBase64: a.pdf.toString('base64'), total: i === 0 ? 1 : 0 }));
        if ('avisos' in r) avisos.push(...(r as any).avisos.filter((t: string) => !avisos.includes(t)));
      } catch (e: any) {
        const msg = String(e?.message || e);
        if (xmls[m.id] && /XML/.test(msg)) pendente(msg);
        else falhas.push({ pedidoNum: m.pedidoNum, orderSn: m.id, motivo: `${m.origem || 'Manual'}: ${msg}` });
      }
    }
    // falta nota: a tela pede os XMLs antes de gerar o PDF
    if (precisaXml.length) return res.json({ ok: true, precisaXml, arquivos: [], total: 0 });
    for (const [sn, pedidoNum] of Array.from(shopeePorSn.entries())) {
      try {
        const r = await etiquetaShopee([sn]);
        for (const x of r.falhas) falhas.push({ pedidoNum, orderSn: x.orderSn, motivo: `Shopee: ${x.motivo}` });
        if (r.resultado) { arquivosPedido.push({ canal: 'Shopee', pedidoNum, pdfBase64: r.resultado.pdf.toString('base64'), total: 1 }); avisos.push(...r.resultado.avisos); }
      } catch (e: any) { falhas.push({ pedidoNum, orderSn: sn, motivo: `Shopee: ${e?.message || e}` }); }
    }
    for (const [codigo, pedidoNum] of Array.from(magaluPorCodigo.entries())) {
      try {
        const r = await etiquetaMagalu(codigo);
        arquivosPedido.push({ canal: 'Magalu', pedidoNum, pdfBase64: r.pdf.toString('base64'), total: 1 });
      } catch (e: any) { falhas.push({ pedidoNum, orderSn: codigo, motivo: `Magalu: ${e?.message || e}` }); }
    }
    const arquivos = arquivosPedido;

    if (!arquivos.length) {
      return res.status(502).json({ ok: false, error: erros.join(' | ') || 'Nenhuma etiqueta foi gerada.', falhas, ignorados });
    }
    for (const e of erros) avisos.push(`Nao gerado - ${e}`);
    res.json({
      ok: true,
      arquivos,
      pdfBase64: arquivos[0].pdfBase64,
      total: arquivos.reduce((t, a) => t + a.total, 0),
      ignorados, falhas, avisos,
    });
  } catch (e: any) {
    res.status(502).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /etiquetas-transporte/shopee/diagnostico { orderSn } — o que a Shopee responde sobre os documentos desse pedido
etiquetasTransporteRouter.post('/shopee/diagnostico', async (req, res) => {
  try {
    const sn = String(req.body?.orderSn || '').trim();
    if (!sn) return res.status(400).json({ ok: false, error: 'Informe o orderSn.' });
    res.json({ ok: true, ...(await diagnosticoEtiquetaShopee(sn)) });
  } catch (e: any) {
    res.status(502).json({ ok: false, error: String(e?.message || e) });
  }
});

// Registro interno do que os marketplaces devolveram (para analise posterior)
// GET /etiquetas-transporte/log                -> lista (sem os arquivos)
// GET /etiquetas-transporte/log/:id/bruto      -> arquivo original devolvido pelo marketplace (.txt/.zip/.pdf)
// GET /etiquetas-transporte/log/:id/pdf        -> PDF gerado pelo sistema
// GET /etiquetas-transporte/log/:id/detalhes   -> respostas/parametros registrados (JSON)
etiquetasTransporteRouter.get('/log', async (_req, res) => {
  try { res.json({ ok: true, itens: await listarEtiquetaTransporteLog() }); }
  catch (e: any) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
});
etiquetasTransporteRouter.get('/log/:id/:parte', async (req, res) => {
  try {
    const r = await lerEtiquetaTransporteLog(Number(req.params.id));
    if (!r) return res.status(404).json({ ok: false, error: 'Registro nao encontrado.' });
    const parte = req.params.parte;
    if (parte === 'detalhes') return res.json({ ok: true, canal: r.canal, referencias: r.referencias, tipoDocumento: r.tipoDocumento, formatoOrigem: r.formatoOrigem, detalhes: r.detalhes ? JSON.parse(r.detalhes) : null });
    const b64 = parte === 'pdf' ? r.pdfBase64 : parte === 'bruto' ? r.brutoBase64 : null;
    if (!b64) return res.status(404).json({ ok: false, error: 'Esse registro nao tem essa parte.' });
    const nome = parte === 'pdf' ? `etiqueta-${r.id}.pdf` : (r.brutoNome || `bruto-${r.id}.bin`);
    res.setHeader('Content-Type', /\.pdf$/i.test(nome) ? 'application/pdf' : 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${nome}"`);
    res.send(Buffer.from(b64, 'base64'));
  } catch (e: any) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
});

// GET /etiquetas-transporte/magalu/diagnostico?pedido=683 (sem ?pedido usa o ultimo pedido Magalu)
// So LEITURA: mostra a entrega como o Magalu devolve (sem os dados do comprador), para achar os codigos que a Smart Label pede,
// e chama a Smart Label com corpo VAZIO (nao gera etiqueta) so para ver se a permissao esta liberada.
const DADOS_DO_COMPRADOR = /^(customer|buyer|recipient|receiver|contact|contacts|phone|phones|email|document|documents|address|addresses|billing)$/i;
const semComprador = (v: any): any => {
  if (Array.isArray(v)) return v.map(semComprador);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, DADOS_DO_COMPRADOR.test(k) ? '(oculto)' : semComprador(x)]));
};
etiquetasTransporteRouter.get('/magalu/diagnostico', async (req, res) => {
  try {
    const numero = String(req.query.pedido || '').trim();
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string; numero: string | null; numeroLoja: string | null }>>(
      numero
        ? `SELECT "id"::text AS id, "numero", "numeroLoja" FROM "BlingPedido" WHERE "numero"::text = $1`
        : `SELECT "id"::text AS id, "numero", "numeroLoja" FROM "BlingPedido" WHERE "canal" ILIKE '%magalu%' ORDER BY "id" DESC`,
      ...(numero ? [numero] : []),
    );
    const pedido = rows[0];
    if (!pedido) return res.status(404).json({ ok: false, error: 'Pedido Magalu nao encontrado.' });
    const codigo = await numeroLojaDoPedido(pedido.id, pedido.numeroLoja);

    const chamar = async (path: string, init?: { method?: string; body?: any; hostOverride?: string }) => {
      try {
        const r = await magaluReqBruto(path, init);
        const texto = r.buffer.toString('utf8');
        let corpo: any = texto.slice(0, 3000);
        try { corpo = semComprador(JSON.parse(texto)); } catch { /* nao e JSON */ }
        return { status: r.status, corpo };
      } catch (e: any) { return { erro: String(e?.message || e) }; }
    };

    res.json({
      ok: true,
      pedido: pedido.numero,
      codigoMagalu: codigo,
      pedidoMagalu: codigo ? await chamar(`/seller/v1/orders/${encodeURIComponent(codigo)}`) : null,
      smartLabelPermissao: await chamar('/logistic/smart-label/v1/labels/generate', { method: 'POST', body: {}, hostOverride: 'https://services.magalu.com' }),
    });
  } catch (e: any) {
    res.status(502).json({ ok: false, error: String(e?.message || e) });
  }
});
