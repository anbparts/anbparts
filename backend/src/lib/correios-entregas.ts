// Verificacao diaria das etiquetas dos Correios ainda em aberto: consulta o rastreio e avisa por e-mail o que foi entregue.
import { prisma } from './prisma';
import { listarPrePostagens, rastrearObjeto } from './correios-api';
import { getConfiguracaoGeral } from './configuracoes-gerais';
import { buildDatedEmailSubject, renderAlertEmailLayout, renderEmailPanel, sendResendEmail } from './email';

const TITULO_PADRAO = 'ANB Parts - Correios: peça entregue';
const HORARIO_PADRAO = '08:00';
const txt = (v: any) => String(v ?? '').trim();
const horarioValido = (v: any) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(txt(v)) ? txt(v) : HORARIO_PADRAO);
const html = (v: any) => txt(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function garantirTabelas() {
  await listarPrePostagens(); // cria a tabela das etiquetas, se ainda nao existir
  await prisma.$executeRawUnsafe(`ALTER TABLE "CorreiosPrePostagem" ADD COLUMN IF NOT EXISTS "entregueEm" TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS "entregaAvisadaEm" TIMESTAMPTZ`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CorreiosEntregaConfig" (
    "id" INTEGER PRIMARY KEY, "ativo" BOOLEAN NOT NULL DEFAULT false, "horario" TEXT, "emailDestinatario" TEXT, "emailTitulo" TEXT,
    "ultimaExecucaoDia" TEXT, "ultimaExecucaoEm" TIMESTAMP, "ultimoResultado" TEXT)`);
  await prisma.$executeRawUnsafe(`INSERT INTO "CorreiosEntregaConfig" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING`);
}

export async function lerConfigEntregas() {
  await garantirTabelas();
  const [c] = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "CorreiosEntregaConfig" WHERE "id" = 1`);
  return {
    ativo: !!c?.ativo,
    horario: horarioValido(c?.horario),
    emailDestinatario: txt(c?.emailDestinatario),
    emailTitulo: txt(c?.emailTitulo) || TITULO_PADRAO,
    ultimoResultado: txt(c?.ultimoResultado),
  };
}

export async function salvarConfigEntregas(dados: any) {
  const atual = await lerConfigEntregas();
  const ativo = dados?.ativo !== undefined ? !!dados.ativo : atual.ativo;
  const horario = dados?.horario !== undefined ? horarioValido(dados.horario) : atual.horario;
  // mudou o horario ou reativou: pode rodar de novo hoje
  const liberar = horario !== atual.horario || (ativo && !atual.ativo);
  await prisma.$executeRawUnsafe(
    `UPDATE "CorreiosEntregaConfig" SET "ativo" = $1, "horario" = $2, "emailDestinatario" = $3, "emailTitulo" = $4,
       "ultimaExecucaoDia" = CASE WHEN $5 THEN NULL ELSE "ultimaExecucaoDia" END WHERE "id" = 1`,
    ativo, horario,
    dados?.emailDestinatario !== undefined ? txt(dados.emailDestinatario) : atual.emailDestinatario,
    dados?.emailTitulo !== undefined ? txt(dados.emailTitulo) || TITULO_PADRAO : atual.emailTitulo,
    liberar,
  );
  return lerConfigEntregas();
}

type Entrega = { id: number; pedidoNum: string; codigoObjeto: string; tipo: string; servico: string; cliente: string; local: string; evento: string };

async function enviarAviso(entregas: Entrega[]) {
  const cfg = await lerConfigEntregas();
  const geral = await getConfiguracaoGeral();
  if (!cfg.emailDestinatario) throw new Error('informe o e-mail destinatario');
  if (!geral.resendApiKey || !geral.emailRemetente) throw new Error('Resend nao configurado');

  const titulo = (e: Entrega) => `Pedido #${e.pedidoNum} - ${e.tipo === 'reversa' ? 'Devolução (logística reversa) recebida' : 'Peça entregue ao cliente'}`;
  const detalhe = (e: Entrega) => [`Cliente: ${e.cliente || '-'}${e.local ? ` (${e.local})` : ''}`, `${e.servico || 'Correios'} - objeto ${e.codigoObjeto}`, e.evento];

  await sendResendEmail({
    apiKey: geral.resendApiKey,
    from: geral.emailRemetente,
    to: cfg.emailDestinatario,
    subject: buildDatedEmailSubject(cfg.emailTitulo, TITULO_PADRAO),
    html: renderAlertEmailLayout({
      title: 'Entregas dos Correios',
      subtitle: `${entregas.length} objeto(s) entregue(s)`,
      contentHtml: entregas.map((e) => renderEmailPanel(`<div style="font-size:15px;font-weight:700;margin-bottom:6px;">${html(titulo(e))}</div>${detalhe(e).map((l) => `<div style="font-size:13px;color:#475569;">${html(l)}</div>`).join('')}`)).join(''),
    }),
    text: entregas.map((e) => [titulo(e), ...detalhe(e)].join('\n')).join('\n\n'),
  });
}

async function processar() {
  // ainda em aberto: etiqueta valida, com objeto, sem aviso de entrega, dos ultimos 90 dias
  const abertas = await prisma.$queryRawUnsafe<any[]>(
    `SELECT c."id", c."pedidoNum", c."codigoObjeto", c."servico", COALESCE(c."tipo",'ida') AS tipo,
            p."clienteNome" AS cliente, p."entregaCidade" AS cidade, p."entregaUf" AS uf
       FROM "CorreiosPrePostagem" c LEFT JOIN "BlingPedido" p ON p."id" = c."pedidoId"::bigint
      WHERE c."status" = 'ativa' AND c."entregaAvisadaEm" IS NULL AND COALESCE(c."codigoObjeto",'') <> ''
        AND c."criadoEm" > now() - interval '90 days'
      ORDER BY c."id"`,
  );

  const entregas: Entrega[] = [];
  let falhas = 0;
  let ultimaFalha = '';
  for (const r of abertas) {
    try {
      const rastro = await rastrearObjeto(String(r.codigoObjeto));
      if (!rastro.eventos.length) continue; // ainda nao postado
      await prisma.$executeRawUnsafe(
        `UPDATE "CorreiosPrePostagem" SET "statusCorreios" = $1, "statusEm" = now(), "entregueEm" = CASE WHEN $2 THEN COALESCE("entregueEm", now()) ELSE "entregueEm" END WHERE "id" = $3`,
        // depois do 1o movimento pos-postagem (ou entregue), "Postado" some e fica so o ultimo evento
        rastro.entregue || rastro.eventos.length > 1 ? rastro.ultimoEvento : `Postado - ${rastro.ultimoEvento}`, rastro.entregue, r.id,
      );
      if (rastro.entregue) {
        entregas.push({ id: r.id, pedidoNum: txt(r.pedidoNum), codigoObjeto: txt(r.codigoObjeto), tipo: r.tipo, servico: txt(r.servico), cliente: txt(r.cliente), local: [txt(r.cidade), txt(r.uf)].filter(Boolean).join('/'), evento: rastro.ultimoEvento });
      }
    } catch (e: any) {
      falhas++;
      ultimaFalha = String(e?.message || e);
    }
  }

  let resultado = `${abertas.length} etiqueta(s) em aberto verificada(s), ${entregas.length} entregue(s).`;
  if (entregas.length) {
    // so marca como avisada se o e-mail sair; senao tenta de novo na proxima execucao
    try {
      await enviarAviso(entregas);
      for (const e of entregas) await prisma.$executeRawUnsafe(`UPDATE "CorreiosPrePostagem" SET "entregaAvisadaEm" = now() WHERE "id" = $1`, e.id);
      resultado += ' E-mail enviado.';
    } catch (e: any) {
      resultado += ` E-mail nao enviado: ${e?.message || e}.`;
    }
  }
  if (falhas) resultado += ` ${falhas} sem resposta do rastreio: ${ultimaFalha}`;
  return resultado;
}

let emAndamento = false;

export async function verificarEntregasCorreios() {
  if (emAndamento) throw new Error('Ja esta verificando. Aguarde um pouco.');
  emAndamento = true;
  let resultado = '';
  try {
    await garantirTabelas();
    resultado = await processar();
    return resultado;
  } catch (e: any) {
    resultado = `Falhou: ${e?.message || e}`;
    throw e;
  } finally {
    emAndamento = false;
    await prisma.$executeRawUnsafe(`UPDATE "CorreiosEntregaConfig" SET "ultimaExecucaoEm" = now(), "ultimoResultado" = $1 WHERE "id" = 1`, resultado.slice(0, 1000)).catch(() => null);
  }
}

// 1x por dia, no horario configurado (Sao Paulo), quando ativado
export function startCorreiosEntregaScheduler() {
  const tick = async () => {
    try {
      if (emAndamento) return;
      const cfg = await lerConfigEntregas();
      if (!cfg.ativo) return;
      const agora = new Date();
      const dia = agora.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const hora = agora.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as any);
      if (hora < cfg.horario) return;
      // marca o dia antes de rodar, pra nao repetir
      const marcou = await prisma.$executeRawUnsafe(`UPDATE "CorreiosEntregaConfig" SET "ultimaExecucaoDia" = $1 WHERE "id" = 1 AND "ultimaExecucaoDia" IS DISTINCT FROM $1`, dia);
      if (marcou) await verificarEntregasCorreios();
    } catch (e: any) {
      console.error('[correios-entregas]', e?.message || e);
    }
  };
  setInterval(tick, 60 * 1000);
}
