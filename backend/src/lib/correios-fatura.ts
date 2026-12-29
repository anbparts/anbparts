// Despesa automatica do frete dos Correios: acompanha a previa do ciclo (16 a 15) e, quando a fatura oficial sai,
// grava valor/vencimento reais, codigo de barras e boleto na mesma despesa e avisa por e-mail.
import { prisma } from './prisma';
import { HOST_CORREIOS, lerConfigCorreios, motivoCorreios } from './correios-api';
import { compressPdfDataUrl } from './pdf-compression';
import { acharLinhaDigitavel, acharPixCopiaECola, extrairTextoPdf } from './pdf-texto';
import { getConfiguracaoGeral } from './configuracoes-gerais';
import { listarCategoriasDespesa } from './despesa-categorias';
import { buildDatedEmailSubject, renderAlertEmailLayout, renderEmailPanel, sendResendEmail } from './email';

const INICIO_AUTOMATICO = '2027-01-05';
const HORA_EXECUCAO = 7;
const TITULO_PADRAO = 'ANB Parts - Fatura dos Correios fechada';
const txt = (v: any) => String(v ?? '').trim();

type Ciclo = { inicio: Date; fim: Date; chave: string; vencimento: Date };

const utc = (ano: number, mes: number, dia: number) => new Date(Date.UTC(ano, mes, dia));
const iso = (d: Date) => d.toISOString().slice(0, 10);
const ddmm = (d: Date) => `${iso(d).slice(8, 10)}/${iso(d).slice(5, 7)}`;
const dataBr = (d: Date) => `${ddmm(d)}/${d.getUTCFullYear()}`;
const moeda = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const descricaoDoCiclo = (c: Ciclo) => `Frete Correios - Contrato ANB - ${ddmm(c.inicio)} a ${ddmm(c.fim)}`;

// ciclo que fecha no dia 15 informado (ano/mes do fechamento)
function cicloQueFechaEm(ano: number, mes: number): Ciclo {
  const fim = utc(ano, mes, 15);
  return { inicio: utc(ano, mes - 1, 16), fim, chave: `correios-fatura:${iso(fim)}`, vencimento: utc(ano, mes + 1, 5) };
}

function agoraSaoPaulo() {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const v = (t: string) => p.find((x) => x.type === t)?.value || '';
  return { dia: `${v('year')}-${v('month')}-${v('day')}`, hora: Number(v('hour')) };
}

function lerData(valor: any): Date | null {
  const s = txt(valor);
  const br = /^(\d{2})[\/-](\d{2})[\/-](\d{4})/.exec(s);
  if (br) return utc(Number(br[3]), Number(br[2]) - 1, Number(br[1]));
  const en = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return en ? utc(Number(en[1]), Number(en[2]) - 1, Number(en[3])) : null;
}

async function garantirTabelas() {
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CorreiosFaturaConfig" (
    "id" INTEGER PRIMARY KEY, "emailAtivo" BOOLEAN NOT NULL DEFAULT false, "emailDestinatario" TEXT, "emailTitulo" TEXT,
    "ultimaExecucaoDia" TEXT, "ultimaExecucaoEm" TIMESTAMP, "ultimoResultado" TEXT)`);
  await prisma.$executeRawUnsafe(`INSERT INTO "CorreiosFaturaConfig" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CorreiosFaturaDespesa" (
    "chave" TEXT PRIMARY KEY, "fatura" TEXT, "emailEnviadoEm" TIMESTAMP, "atualizadoEm" TIMESTAMP NOT NULL DEFAULT now())`);
}

export async function lerConfigFaturaCorreios() {
  await garantirTabelas();
  const [c] = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "CorreiosFaturaConfig" WHERE "id" = 1`);
  return {
    emailAtivo: !!c?.emailAtivo,
    emailDestinatario: txt(c?.emailDestinatario),
    emailTitulo: txt(c?.emailTitulo) || TITULO_PADRAO,
    ultimaExecucaoEm: c?.ultimaExecucaoEm || null,
    ultimoResultado: txt(c?.ultimoResultado),
    inicioAutomatico: INICIO_AUTOMATICO,
  };
}

export async function salvarConfigFaturaCorreios(dados: any) {
  const atual = await lerConfigFaturaCorreios();
  await prisma.$executeRawUnsafe(
    `UPDATE "CorreiosFaturaConfig" SET "emailAtivo" = $1, "emailDestinatario" = $2, "emailTitulo" = $3 WHERE "id" = 1`,
    dados?.emailAtivo !== undefined ? !!dados.emailAtivo : atual.emailAtivo,
    dados?.emailDestinatario !== undefined ? txt(dados.emailDestinatario) : atual.emailDestinatario,
    dados?.emailTitulo !== undefined ? txt(dados.emailTitulo) || TITULO_PADRAO : atual.emailTitulo,
  );
  return lerConfigFaturaCorreios();
}

type Acesso = { contrato: string; dr: string; chaves: string[] };

async function acessoCorreios(): Promise<Acesso> {
  const cfg = await lerConfigCorreios();
  const chaves = [cfg.chaveServicos, cfg.chaveContrato].filter(Boolean);
  if (!cfg.numeroContrato || !chaves.length) throw new Error('Salve o numero do contrato e a chave de faturas em Conf. Conexoes > Correios.');
  return { contrato: cfg.numeroContrato, dr: cfg.drContrato || '74', chaves };
}

// tenta cada chave; devolve a primeira resposta aceita (ou a ultima recusa)
async function chamarCorreios(acesso: Acesso, caminho: string, method = 'GET') {
  let ultima = { ok: false, status: 0, dados: null as any, buffer: Buffer.alloc(0) };
  for (const chave of acesso.chaves) {
    const r = await fetch(`${HOST_CORREIOS}${caminho}`, { method, headers: { Authorization: `Bearer ${chave}`, Accept: 'application/json, application/pdf, */*' }, signal: AbortSignal.timeout(30000) });
    const buffer = Buffer.from(await r.arrayBuffer());
    const corpo = buffer.toString('utf8');
    let dados: any = corpo.slice(0, 500);
    try { dados = JSON.parse(corpo); } catch { /* arquivo ou texto */ }
    ultima = { ok: r.ok, status: r.status, dados, buffer };
    if (r.ok || (r.status !== 401 && r.status !== 403)) break;
  }
  return ultima;
}

// valor em aberto do contrato, lido do extrato sintetico da previa
async function lerValorDaPrevia(acesso: Acesso): Promise<number> {
  const pedido = await chamarCorreios(acesso, `/faturas/v1/previas?tipoPrevia=SINTETICO&contrato=${acesso.contrato}&dr=${acesso.dr}`, 'POST');
  if (!pedido.ok || !pedido.dados?.id) throw new Error(`Previa recusada: ${motivoCorreios(pedido)}`);
  const caminho = `/faturas/v1/processamentos/${encodeURIComponent(pedido.dados.id)}`;
  let status = pedido.dados.status;
  for (let i = 0; i < 20 && !['SUCESSO', 'ERRO', 'EXCLUIDO'].includes(status); i++) {
    await new Promise((ok) => setTimeout(ok, 3000));
    const r = await chamarCorreios(acesso, caminho);
    if (r.ok) status = r.dados?.status;
  }
  if (status !== 'SUCESSO') throw new Error(`Os Correios nao entregaram a previa (status ${status || 'desconhecido'}).`);
  const arquivo = await chamarCorreios(acesso, `${caminho}/file`);
  if (!arquivo.ok) throw new Error(`Nao consegui baixar a previa: ${motivoCorreios(arquivo)}`);
  const texto = extrairTextoPdf(arquivo.buffer);
  const m = /Total Geral do Contrato[\s\S]{0,80}?R\$\s*([\d.]+,\d{2})/.exec(texto);
  if (!m) throw new Error('A previa veio, mas nao achei o "Total Geral do Contrato" no PDF.');
  return Number(m[1].replace(/\./g, '').replace(',', '.'));
}

async function listarFaturas(acesso: Acesso): Promise<any[]> {
  const dia = (d: number) => iso(new Date(Date.now() + d * 86400000)).split('-').reverse().join('-');
  const r = await chamarCorreios(acesso, `/faturas/v1/faturas?contrato=${acesso.contrato}&dr=${acesso.dr}&dataInicial=${dia(-120)}&dataFinal=${dia(60)}`);
  if (r.ok) return Array.isArray(r.dados) ? r.dados : [];
  if (r.status === 404) return []; // FAT-001: ainda nao ha fatura
  throw new Error(`Faturas recusadas: ${motivoCorreios(r)}`);
}

async function baixarBoleto(acesso: Acesso, f: any): Promise<Buffer | null> {
  const q = new URLSearchParams({ tipoDocumento: txt(f.tipoDocumento), drFatura: txt(f.drFatura || f.dr).padStart(5, '0'), itemFatura: txt(f.itemFatura).padStart(3, '0') });
  const r = await chamarCorreios(acesso, `/faturas/v1/faturas/${encodeURIComponent(txt(f.fatura || f.id))}/boleto/pdf?${q}`);
  if (!r.ok) return null;
  if (r.buffer.subarray(0, 4).toString() === '%PDF') return r.buffer;
  const base64 = txt(typeof r.dados === 'string' ? r.buffer.toString('utf8') : r.dados?.dados || r.dados?.arquivo).replace(/^"|"$/g, '');
  const pdf = Buffer.from(base64, 'base64');
  return pdf.subarray(0, 4).toString() === '%PDF' ? pdf : null;
}

async function categoriaDeFrete() {
  const categorias = await listarCategoriasDespesa();
  return categorias.find((c) => c.nome.toLowerCase() === 'fretes de envio')?.nome || 'Fretes de Envio';
}

async function atualizarDespesaDaPrevia(ciclo: Ciclo, valor: number) {
  const atual = await prisma.despesa.findUnique({ where: { importChave: ciclo.chave }, select: { id: true, statusPagamento: true, valor: true } });
  if (!atual) {
    if (valor <= 0) return 'Previa zerada: nenhuma despesa criada.';
    await prisma.despesa.create({ data: {
      data: ciclo.vencimento, detalhes: descricaoDoCiclo(ciclo), categoria: await categoriaDeFrete(), valor,
      importOrigem: 'correios', importChave: ciclo.chave, statusPagamento: 'pendente',
      observacao: 'Valor provisorio (previa dos Correios). Atualiza sozinho ate a fatura fechar.',
    } });
    return `Despesa criada: ${descricaoDoCiclo(ciclo)} - ${moeda(valor)}.`;
  }
  if (atual.statusPagamento === 'pago') return 'Despesa do ciclo ja esta paga: nao alterei.';
  if (Number(atual.valor) === valor || valor <= 0) return `Previa sem mudanca (${moeda(Number(atual.valor))}).`;
  await prisma.despesa.update({ where: { id: atual.id }, data: { valor } });
  return `Previa atualizada: ${descricaoDoCiclo(ciclo)} - ${moeda(valor)}.`;
}

async function enviarAviso(item: { descricao: string; fatura: string; valor: number; vencimento: Date; codigoBarras: string | null; pix: string | null; boleto: Buffer | null }) {
  const cfg = await lerConfigFaturaCorreios();
  if (!cfg.emailAtivo || !cfg.emailDestinatario) return false;
  const geral = await getConfiguracaoGeral();
  if (!geral.resendApiKey || !geral.emailRemetente) return false;

  const linhas: Array<[string, string]> = [
    ['Fatura', item.fatura], ['Valor', moeda(item.valor)], ['Vencimento', dataBr(item.vencimento)],
    ['Codigo de barras', item.codigoBarras || 'Nao consegui ler. Preencha a mao a partir do boleto.'],
  ];
  if (item.pix) linhas.push(['Pix copia e cola', item.pix]);
  if (!item.boleto) linhas.push(['Boleto', 'Os Correios nao entregaram o PDF. Baixe no portal.']);

  await sendResendEmail({
    apiKey: geral.resendApiKey,
    from: geral.emailRemetente,
    to: cfg.emailDestinatario,
    subject: buildDatedEmailSubject(cfg.emailTitulo, TITULO_PADRAO),
    html: renderAlertEmailLayout({
      title: 'Fatura dos Correios fechada',
      subtitle: item.descricao,
      contentHtml: renderEmailPanel(linhas.map(([r, v]) => `<div style="margin-bottom:10px;"><div style="font-size:11px;text-transform:uppercase;color:#64748b;">${r}</div><div style="font-size:14px;word-break:break-all;">${v}</div></div>`).join('')),
    }),
    text: [item.descricao, ...linhas.map(([r, v]) => `${r}: ${v}`)].join('\n'),
    attachments: item.boleto ? [{ filename: `boleto-correios-${item.fatura}.pdf`, content: item.boleto.toString('base64') }] : undefined,
  });
  return true;
}

async function aplicarFaturaOficial(acesso: Acesso, f: any): Promise<string> {
  const numero = txt(f.fatura || f.id);
  const vencimento = lerData(f.vencimento);
  const valor = Number(f.valor);
  if (!numero || !vencimento || !(valor > 0)) return '';

  // o ciclo e o ultimo dia 15 antes do vencimento (vence dia 5 do mes seguinte)
  const mes = vencimento.getUTCDate() > 15 ? vencimento.getUTCMonth() : vencimento.getUTCMonth() - 1;
  const ciclo = cicloQueFechaEm(vencimento.getUTCFullYear(), mes);
  const identificador = `${numero}/${txt(f.itemFatura)}`;

  // uma segunda fatura no mesmo ciclo vira outra despesa
  const [outra] = await prisma.$queryRawUnsafe<any[]>(`SELECT "fatura" FROM "CorreiosFaturaDespesa" WHERE "chave" = $1`, ciclo.chave);
  const chave = outra?.fatura && outra.fatura !== identificador ? `${ciclo.chave}:${identificador}` : ciclo.chave;

  const [estado] = await prisma.$queryRawUnsafe<any[]>(`SELECT "fatura", "emailEnviadoEm" FROM "CorreiosFaturaDespesa" WHERE "chave" = $1`, chave);
  const atual = await prisma.despesa.findUnique({ where: { importChave: chave }, select: { id: true, statusPagamento: true, codigoBarras: true, chavePix: true, anexoNome: true } });
  const aplicada = estado?.fatura === identificador && atual?.codigoBarras && atual?.anexoNome;
  if (aplicada && estado?.emailEnviadoEm) return '';

  const boleto = await baixarBoleto(acesso, f);
  let codigoBarras: string | null = null;
  let pix: string | null = null;
  if (boleto) {
    try {
      const texto = extrairTextoPdf(boleto);
      codigoBarras = acharLinhaDigitavel(texto);
      pix = acharPixCopiaECola(texto);
    } catch { /* boleto segue anexado mesmo sem leitura */ }
  }
  const anexo = boleto ? { anexoNome: `boleto-correios-${numero}.pdf`, anexoArquivo: await compressPdfDataUrl(`data:application/pdf;base64,${boleto.toString('base64')}`) } : null;

  const observacao = `Fatura Correios ${numero} (oficial).`;
  if (!atual) {
    await prisma.despesa.create({ data: {
      data: vencimento, detalhes: descricaoDoCiclo(ciclo), categoria: await categoriaDeFrete(), valor,
      importOrigem: 'correios', importChave: chave, statusPagamento: 'pendente', observacao,
      codigoBarras, chavePix: pix, ...(anexo || {}),
    } });
  } else {
    await prisma.despesa.update({ where: { id: atual.id }, data: {
      // so grava valor/vencimento na primeira vez: depois disso um ajuste manual seu fica
      ...(atual.statusPagamento === 'pago' || estado?.fatura === identificador ? {} : { data: vencimento, valor, observacao }),
      ...(codigoBarras && !atual.codigoBarras ? { codigoBarras } : {}),
      ...(pix && !atual.chavePix ? { chavePix: pix } : {}),
      ...(anexo && !atual.anexoNome ? anexo : {}),
    } });
  }
  await prisma.$executeRawUnsafe(
    `INSERT INTO "CorreiosFaturaDespesa" ("chave","fatura") VALUES ($1,$2) ON CONFLICT ("chave") DO UPDATE SET "fatura" = EXCLUDED."fatura", "atualizadoEm" = now()`,
    chave, identificador,
  );

  let aviso = '';
  if (!estado?.emailEnviadoEm) {
    try {
      if (await enviarAviso({ descricao: descricaoDoCiclo(ciclo), fatura: numero, valor, vencimento, codigoBarras: codigoBarras || atual?.codigoBarras || null, pix, boleto })) {
        await prisma.$executeRawUnsafe(`UPDATE "CorreiosFaturaDespesa" SET "emailEnviadoEm" = now() WHERE "chave" = $1`, chave);
        aviso = ' E-mail enviado.';
      }
    } catch (e: any) {
      aviso = ` E-mail falhou: ${e?.message || e}.`;
    }
  }
  if (aplicada && !aviso) return '';
  return `Fatura ${numero} aplicada: ${moeda(valor)}, vence ${dataBr(vencimento)}.${codigoBarras ? '' : ' Sem codigo de barras.'}${aviso}`;
}

async function processar() {
  const acesso = await acessoCorreios();
  const resultados: string[] = [];

  for (const f of await listarFaturas(acesso)) {
    if (txt(f.dataCancelamento)) continue;
    const r = await aplicarFaturaOficial(acesso, f);
    if (r) resultados.push(r);
  }

  const { dia } = agoraSaoPaulo();
  const [ano, mes, diaDoMes] = dia.split('-').map(Number);
  const ciclo = cicloQueFechaEm(ano, diaDoMes > 15 ? mes : mes - 1);
  const anterior = cicloQueFechaEm(ano, (diaDoMes > 15 ? mes : mes - 1) - 1);

  // logo apos o dia 15 a previa ainda pode trazer o ciclo anterior: espera a fatura dele (ou ate o dia 25)
  const despesaAnterior = await prisma.despesa.findUnique({ where: { importChave: anterior.chave }, select: { id: true } });
  const [faturaAnterior] = await prisma.$queryRawUnsafe<any[]>(`SELECT "fatura" FROM "CorreiosFaturaDespesa" WHERE "chave" = $1`, anterior.chave);
  if (despesaAnterior && !faturaAnterior && diaDoMes >= 16 && diaDoMes <= 25) {
    resultados.push('Aguardando a fatura do ciclo anterior antes de abrir o novo.');
  } else {
    resultados.push(await atualizarDespesaDaPrevia(ciclo, await lerValorDaPrevia(acesso)));
  }
  return resultados.join(' ');
}

let emAndamento = false;

export async function rodarFaturaCorreios() {
  if (emAndamento) throw new Error('Ja esta rodando. Aguarde um minuto.');
  emAndamento = true;
  await garantirTabelas();
  let resultado = '';
  try {
    resultado = await processar();
    return resultado;
  } catch (e: any) {
    resultado = `Falhou: ${e?.message || e}`;
    throw e;
  } finally {
    emAndamento = false;
    await prisma.$executeRawUnsafe(`UPDATE "CorreiosFaturaConfig" SET "ultimaExecucaoEm" = now(), "ultimoResultado" = $1 WHERE "id" = 1`, resultado.slice(0, 1000)).catch(() => null);
  }
}

// 1x por dia, a partir das 7h (Sao Paulo), comecando em INICIO_AUTOMATICO
export function startCorreiosFaturaScheduler() {
  const tick = async () => {
    try {
      const { dia, hora } = agoraSaoPaulo();
      if (dia < INICIO_AUTOMATICO || hora < HORA_EXECUCAO || emAndamento) return;
      await garantirTabelas();
      // marca o dia antes de rodar, pra nao repetir
      const marcou = await prisma.$executeRawUnsafe(`UPDATE "CorreiosFaturaConfig" SET "ultimaExecucaoDia" = $1 WHERE "id" = 1 AND "ultimaExecucaoDia" IS DISTINCT FROM $1`, dia);
      if (marcou) await rodarFaturaCorreios();
    } catch (e: any) {
      console.error('[correios-fatura]', e?.message || e);
    }
  };
  setInterval(tick, 15 * 60 * 1000);
  setTimeout(tick, 90 * 1000);
}
