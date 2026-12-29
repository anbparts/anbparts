import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { getConfiguracaoGeral } from '../lib/configuracoes-gerais';
import { lerConfigFaturaCorreios, rodarFaturaCorreios, salvarConfigFaturaCorreios } from '../lib/correios-fatura';
import { lerConfigEntregas, salvarConfigEntregas, verificarEntregasCorreios } from '../lib/correios-entregas';

export const confCorreiosRouter = Router();

// Conf. Conexoes -> Correios: guarda o codigo de acesso das APIs (CWS) e consulta o que a conta tem (contrato, cartao, servicos).
// Restrito ao Bruno. O codigo de acesso e o token nunca sao devolvidos ao front.
const HOST = 'https://api.correios.com.br';
const txt = (v: any) => String(v ?? '').trim();

confCorreiosRouter.use((req: any, res, next) => {
  if (txt(req.authUser?.username).toLowerCase() !== 'bruno') return res.status(403).json({ ok: false, error: 'Acesso permitido somente para o administrador.' });
  next();
});

async function lerConfig() {
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "CorreiosConfig" (
    "id" INTEGER PRIMARY KEY, "usuario" TEXT, "codigoAcesso" TEXT, "cartaoPostagem" TEXT, "atualizadoEm" TIMESTAMP NOT NULL DEFAULT now())`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "CorreiosConfig" ADD COLUMN IF NOT EXISTS "numeroContrato" TEXT, ADD COLUMN IF NOT EXISTS "codigoAdministrativo" TEXT, ADD COLUMN IF NOT EXISTS "chavePrepostagem" TEXT, ADD COLUMN IF NOT EXISTS "chaveContrato" TEXT, ADD COLUMN IF NOT EXISTS "codigoPac" TEXT, ADD COLUMN IF NOT EXISTS "codigoSedex" TEXT, ADD COLUMN IF NOT EXISTS "drContrato" TEXT, ADD COLUMN IF NOT EXISTS "chaveServicos" TEXT`);
  const [c] = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "CorreiosConfig" WHERE "id" = 1`);
  return { usuario: txt(c?.usuario), codigoAcesso: txt(c?.codigoAcesso), cartaoPostagem: txt(c?.cartaoPostagem), numeroContrato: txt(c?.numeroContrato), codigoAdministrativo: txt(c?.codigoAdministrativo), chavePrepostagem: txt(c?.chavePrepostagem), chaveContrato: txt(c?.chaveContrato), codigoPac: txt(c?.codigoPac), codigoSedex: txt(c?.codigoSedex), drContrato: txt(c?.drContrato), chaveServicos: txt(c?.chaveServicos) };
}

type CorreiosCfg = { usuario: string; codigoAcesso: string; cartaoPostagem: string; numeroContrato: string; codigoAdministrativo: string; chavePrepostagem: string; chaveContrato: string; codigoPac: string; codigoSedex: string; drContrato: string; chaveServicos: string };
const paraTela = (c: CorreiosCfg) => ({ ok: true, usuario: c.usuario, cartaoPostagem: c.cartaoPostagem, numeroContrato: c.numeroContrato, codigoAdministrativo: c.codigoAdministrativo, codigoConfigurado: !!c.codigoAcesso, chaveConfigurada: !!c.chavePrepostagem, chaveContratoConfigurada: !!c.chaveContrato, codigoPac: c.codigoPac, codigoSedex: c.codigoSedex, drContrato: c.drContrato, chaveServicosConfigurada: !!c.chaveServicos });

confCorreiosRouter.get('/', async (_req, res, next) => {
  try { res.json(paraTela(await lerConfig())); } catch (e) { next(e); }
});

// Codigo de acesso em branco mantem o que ja esta salvo.
confCorreiosRouter.post('/', async (req, res, next) => {
  try {
    const atual = await lerConfig();
    const novo = {
      usuario: txt(req.body?.usuario).replace(/\s/g, ''),
      codigoAcesso: txt(req.body?.codigoAcesso) || atual.codigoAcesso,
      cartaoPostagem: txt(req.body?.cartaoPostagem).replace(/\D/g, ''),
      numeroContrato: txt(req.body?.numeroContrato).replace(/\D/g, ''),
      codigoAdministrativo: txt(req.body?.codigoAdministrativo).replace(/\D/g, ''),
      chavePrepostagem: txt(req.body?.chavePrepostagem) || atual.chavePrepostagem, // em branco mantem a salva; nunca volta pra tela
      chaveContrato: txt(req.body?.chaveContrato) || atual.chaveContrato,
      chaveServicos: txt(req.body?.chaveServicos) || atual.chaveServicos,
      codigoPac: txt(req.body?.codigoPac).replace(/\D/g, ''),
      codigoSedex: txt(req.body?.codigoSedex).replace(/\D/g, ''),
      drContrato: txt(req.body?.drContrato).replace(/\D/g, ''),
    };
    await prisma.$executeRawUnsafe(
      `INSERT INTO "CorreiosConfig" ("id","usuario","codigoAcesso","cartaoPostagem","numeroContrato","codigoAdministrativo","chavePrepostagem","chaveContrato","codigoPac","codigoSedex","drContrato","chaveServicos") VALUES (1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT ("id") DO UPDATE SET "usuario"=EXCLUDED."usuario","codigoAcesso"=EXCLUDED."codigoAcesso","cartaoPostagem"=EXCLUDED."cartaoPostagem","numeroContrato"=EXCLUDED."numeroContrato","codigoAdministrativo"=EXCLUDED."codigoAdministrativo","chavePrepostagem"=EXCLUDED."chavePrepostagem","chaveContrato"=EXCLUDED."chaveContrato","codigoPac"=EXCLUDED."codigoPac","codigoSedex"=EXCLUDED."codigoSedex","drContrato"=EXCLUDED."drContrato","chaveServicos"=EXCLUDED."chaveServicos","atualizadoEm"=now()`,
      novo.usuario, novo.codigoAcesso, novo.cartaoPostagem, novo.numeroContrato, novo.codigoAdministrativo, novo.chavePrepostagem, novo.chaveContrato, novo.codigoPac, novo.codigoSedex, novo.drContrato, novo.chaveServicos,
    );
    res.json(paraTela(novo));
  } catch (e) { next(e); }
});

async function chamar(url: string, init: RequestInit): Promise<{ status: number; ok: boolean; dados: any }> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(25000) });
  const corpo = await r.text();
  let dados: any = corpo;
  try { dados = JSON.parse(corpo); } catch { dados = corpo.slice(0, 500); }
  return { status: r.status, ok: r.ok, dados };
}

const motivo = (r: { status: number; dados: any }) => {
  const m = Array.isArray(r.dados?.msgs) ? r.dados.msgs.join(' | ') : txt(typeof r.dados === 'string' ? r.dados : r.dados?.message);
  return `HTTP ${r.status}${m ? ` - ${m}` : ''}`;
};

// tira da resposta o que e sigiloso antes de mandar pra tela
const semSegredo = (d: any) => {
  if (!d || typeof d !== 'object') return d;
  const { token, chv, ip, certificado, id, ...resto } = d;
  return resto;
};

// POST /conf-correios/testar-chave — usa a chave de acesso (cartao de postagem) como Bearer numa consulta so de leitura da API de pre-postagem.
// Nao cria nada. 401/403 = chave recusada ou sem permissao; qualquer outra resposta mostra que a chave foi reconhecida.
confCorreiosRouter.post('/testar-chave', async (_req, res) => {
  try {
    const cfg = await lerConfig();
    if (!cfg.chavePrepostagem) return res.status(400).json({ ok: false, error: 'Salve a chave de acesso antes de testar.' });
    const r = await chamar(`${HOST}/prepostagem/v1/prepostagens?page=0&size=1`, { headers: { Authorization: `Bearer ${cfg.chavePrepostagem}`, Accept: 'application/json' } });
    const reconhecida = r.status !== 401 && r.status !== 403;
    res.json({ ok: true, reconhecida, status: r.status, resposta: typeof r.dados === 'string' ? r.dados.slice(0, 400) : JSON.stringify(r.dados).slice(0, 600) });
  } catch (e: any) {
    res.status(400).json({ ok: false, error: `Nao consegui falar com os Correios: ${e?.message || e}` });
  }
});

const itens = (d: any): any[] => (Array.isArray(d) ? d : Array.isArray(d?.itens) ? d.itens : []);

// Sem o login (usuario + codigo de acesso), tenta ler o contrato com as chaves de acesso ja salvas. So leitura.
async function consultarPorChave(cfg: CorreiosCfg) {
  const geral: any = await getConfiguracaoGeral();
  const doUsuario = cfg.usuario.replace(/\D/g, '');
  const cnpj = doUsuario.length === 14 ? doUsuario : txt(geral.empresaCnpj).replace(/\D/g, '');
  if (cnpj.length !== 14) return { falhas: ['CNPJ da empresa nao encontrado nas configuracoes.'] };
  if (!cfg.numeroContrato) return { falhas: ['Numero do contrato nao salvo.'] };

  const falhas: string[] = [];
  for (const [nome, chave] of [['Chave de faturas e rastreio', cfg.chaveServicos], ['Chave do contrato', cfg.chaveContrato], ['Chave do cartao de postagem', cfg.chavePrepostagem]]) {
    if (!chave) { falhas.push(`${nome}: nao salva.`); continue; }
    const ler = (caminho: string) => chamar(`${HOST}/meucontrato/v1/empresas/${cnpj}/contratos/${cfg.numeroContrato}${caminho}`, { headers: { Authorization: `Bearer ${chave}`, Accept: 'application/json' } });
    const primeira = await ler('/servicos?page=0&size=100');
    if (!primeira.ok) { falhas.push(`${nome}: ${motivo(primeira)}`); continue; }
    const servicos = itens(primeira.dados);
    for (let page = 1; page < 10 && itens(primeira.dados).length === 100; page++) {
      const r = await ler(`/servicos?page=${page}&size=100`);
      if (!r.ok) break;
      servicos.push(...itens(r.dados));
      if (itens(r.dados).length < 100) break;
    }
    const rcart = await ler('/cartoes?page=0&size=20');
    const avisos = [`Contrato lido com a ${nome.toLowerCase()} (login com codigo de acesso nao usado).`];
    if (!rcart.ok) avisos.push(`Cartoes: ${motivo(rcart)}`);
    return { ok: true, cnpj, contratos: [{ nuContrato: cfg.numeroContrato, cartoes: itens(rcart.dados), servicos }], avisos, usuario: null, cartao: null };
  }
  return { falhas };
}

// POST /conf-correios/faturas — so leitura: faturas dos ultimos 120 dias ate 60 dias a frente, como os Correios devolvem.
confCorreiosRouter.post('/faturas', async (_req, res) => {
  try {
    const cfg = await lerConfig();
    if (!cfg.numeroContrato) return res.status(400).json({ ok: false, error: 'Salve o numero do contrato antes.' });
    const chaves = [['chave de faturas e rastreio', cfg.chaveServicos], ['chave do contrato', cfg.chaveContrato], ['chave do cartao de postagem', cfg.chavePrepostagem]].filter((c) => c[1]);
    if (!chaves.length) return res.status(400).json({ ok: false, error: 'Salve a chave de acesso do contrato antes.' });
    const dia = (deslocamento: number) => new Date(Date.now() + deslocamento * 86400000).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }).replace(/\//g, '-');
    const dr = cfg.drContrato || '74';
    const consulta = `contrato=${cfg.numeroContrato}&dr=${dr}&dataInicial=${dia(-120)}&dataFinal=${dia(60)}`;
    const falhas: string[] = [];
    for (const [nome, chave] of chaves) {
      const r = await chamar(`${HOST}/faturas/v1/faturas?${consulta}`, { headers: { Authorization: `Bearer ${chave}`, Accept: 'application/json' } });
      if (r.ok) return res.json({ ok: true, lidoCom: nome, consulta, resposta: r.dados });
      falhas.push(`${nome}: ${motivo(r)}`);
    }
    res.status(400).json({ ok: false, error: `Nao consegui ler as faturas (${consulta}). ${falhas.join(' | ')}` });
  } catch (e: any) {
    res.status(400).json({ ok: false, error: `Nao consegui falar com os Correios: ${e?.message || e}` });
  }
});

// Despesa automatica da fatura: configuracao do e-mail e execucao manual
confCorreiosRouter.get('/fatura-despesa', async (_req, res, next) => {
  try { res.json(await lerConfigFaturaCorreios()); } catch (e) { next(e); }
});
confCorreiosRouter.post('/fatura-despesa', async (req, res, next) => {
  try { res.json(await salvarConfigFaturaCorreios(req.body)); } catch (e) { next(e); }
});
confCorreiosRouter.post('/fatura-despesa/rodar', async (_req, res) => {
  try { res.json({ ok: true, resultado: await rodarFaturaCorreios() }); }
  catch (e: any) { res.status(400).json({ ok: false, error: e?.message || String(e) }); }
});

// Aviso de entrega: configuracao e verificacao manual das etiquetas em aberto
confCorreiosRouter.get('/entregas', async (_req, res, next) => {
  try { res.json(await lerConfigEntregas()); } catch (e) { next(e); }
});
confCorreiosRouter.post('/entregas', async (req, res, next) => {
  try { res.json(await salvarConfigEntregas(req.body)); } catch (e) { next(e); }
});
confCorreiosRouter.post('/entregas/rodar', async (_req, res) => {
  try { res.json({ ok: true, resultado: await verificarEntregasCorreios() }); }
  catch (e: any) { res.status(400).json({ ok: false, error: e?.message || String(e) }); }
});

// POST /conf-correios/previa — pede a previa do extrato sintetico (fatura em aberto) e devolve o arquivo como os Correios geram.
confCorreiosRouter.post('/previa', async (_req, res) => {
  try {
    const cfg = await lerConfig();
    if (!cfg.numeroContrato) return res.status(400).json({ ok: false, error: 'Salve o numero do contrato antes.' });
    const chaves = [['chave de faturas e rastreio', cfg.chaveServicos], ['chave do contrato', cfg.chaveContrato]].filter((c) => c[1]);
    if (!chaves.length) return res.status(400).json({ ok: false, error: 'Salve a chave de faturas e rastreio antes.' });
    const consulta = `tipoPrevia=SINTETICO&contrato=${cfg.numeroContrato}&dr=${cfg.drContrato || '74'}`;
    const falhas: string[] = [];
    for (const [nome, chave] of chaves) {
      const headers = { Authorization: `Bearer ${chave}`, Accept: 'application/json' };
      const pedido = await chamar(`${HOST}/faturas/v1/previas?${consulta}`, { method: 'POST', headers });
      if (!pedido.ok || !pedido.dados?.id) { falhas.push(`${nome}: ${motivo(pedido)}`); continue; }

      const url = `${HOST}/faturas/v1/processamentos/${encodeURIComponent(pedido.dados.id)}`;
      let situacao: any = pedido.dados;
      for (let i = 0; i < 20 && !['SUCESSO', 'ERRO', 'EXCLUIDO'].includes(situacao?.status); i++) {
        await new Promise((ok) => setTimeout(ok, 3000));
        const r = await chamar(url, { headers });
        if (r.ok) situacao = r.dados;
      }
      if (situacao?.status !== 'SUCESSO') {
        return res.status(400).json({ ok: false, error: `Os Correios nao entregaram a previa. Status: ${situacao?.status || 'sem status'}. ${txt(situacao?.erro)}` });
      }

      const r = await fetch(`${url}/file`, { headers: { Authorization: `Bearer ${chave}`, Accept: '*/*' }, signal: AbortSignal.timeout(25000) });
      const bytes = Buffer.from(await r.arrayBuffer());
      if (!r.ok) return res.status(400).json({ ok: false, error: `Nao consegui baixar a previa (HTTP ${r.status}) ${bytes.toString('utf8').slice(0, 300)}` });
      return res.json({
        ok: true,
        lidoCom: nome,
        nomeArquivo: situacao.nomeArquivo || null,
        tipoArquivo: situacao.tiporquivo || r.headers.get('content-type'),
        tamanho: bytes.length,
        inicio: bytes.subarray(0, 6000).toString('utf8'),
        arquivoBase64: bytes.toString('base64'),
      });
    }
    res.status(400).json({ ok: false, error: `Nao consegui pedir a previa (${consulta}). ${falhas.join(' | ')}` });
  } catch (e: any) {
    res.status(400).json({ ok: false, error: `Nao consegui falar com os Correios: ${e?.message || e}` });
  }
});

// POST /conf-correios/consultar — autentica e levanta contratos, cartoes de postagem e servicos. So leitura.
confCorreiosRouter.post('/consultar', async (_req, res) => {
  try {
    const cfg = await lerConfig();
    const temLogin = !!(cfg.usuario && cfg.codigoAcesso);
    const basic = `Basic ${Buffer.from(`${cfg.usuario}:${cfg.codigoAcesso}`).toString('base64')}`;
    const autenticar = (caminho: string, corpo?: any) => chamar(`${HOST}/token/v1/autentica${caminho}`, {
      method: 'POST', headers: { Authorization: basic, Accept: 'application/json', 'Content-Type': 'application/json' }, body: corpo ? JSON.stringify(corpo) : undefined,
    });

    const login = temLogin ? await autenticar('') : null;
    if (!login?.ok || !login.dados?.token) {
      const porChave: any = await consultarPorChave(cfg);
      if (porChave.ok) return res.json(porChave);
      const doLogin = login ? `Login com codigo de acesso: ${motivo(login)}` : 'Login com codigo de acesso: nao configurado';
      return res.status(400).json({ ok: false, error: `Nao consegui ler o contrato. ${[doLogin, ...porChave.falhas].join(' | ')}` });
    }

    const cnpj = txt(login.dados.cnpj) || cfg.usuario.replace(/\D/g, '');
    const avisos: string[] = [];
    let tokenAtual: string = login.dados.token;
    const ler = (caminho: string) => chamar(`${HOST}/meucontrato/v1/empresas/${cnpj}${caminho}`, { headers: { Authorization: `Bearer ${tokenAtual}`, Accept: 'application/json' } });
    const lista = (d: any): any[] => (Array.isArray(d) ? d : Array.isArray(d?.itens) ? d.itens : []);

    // com o cartao informado, o token do cartao e' o que enxerga o contrato e as APIs restritas (pre-postagem)
    let tokenCartao: any = null;
    const usarCartao = async (numero: string) => {
      const r = await autenticar('/cartaopostagem', { numero });
      if (r.ok && r.dados?.token) { tokenCartao = semSegredo(r.dados); tokenAtual = r.dados.token; }
      else avisos.push(`Cartao ${numero}: ${motivo(r)}`);
    };
    if (cfg.cartaoPostagem) await usarCartao(cfg.cartaoPostagem);

    const contratos: any[] = [];
    const rc = await ler('/contratos');
    if (!rc.ok) avisos.push(`Consulta de contratos: ${motivo(rc)}`);
    for (const c of lista(rc.dados).slice(0, 5)) {
      const numero = txt(c?.nuContrato);
      const rcart = await ler(`/contratos/${numero}/cartoes?page=0&size=20`);
      if (!rcart.ok) avisos.push(`Cartoes do contrato ${numero}: ${motivo(rcart)}`);
      contratos.push({ ...c, cartoes: lista(rcart.dados) });
    }

    // sem cartao salvo: usa o primeiro encontrado so para esta consulta
    const cartaoDescoberto = txt(contratos.find((c) => c.cartoes.length)?.cartoes[0]?.nuCartaoPostagem);
    if (!tokenCartao && !cfg.cartaoPostagem && cartaoDescoberto) await usarCartao(cartaoDescoberto);

    for (const c of contratos) {
      const rs = await ler(`/contratos/${txt(c.nuContrato)}/servicos?page=0&size=100`);
      if (!rs.ok) avisos.push(`Servicos do contrato ${txt(c.nuContrato)}: ${motivo(rs)}`);
      c.servicos = lista(rs.dados);
    }

    res.json({ ok: true, cnpj, contratos, avisos, usuario: semSegredo(login.dados), cartao: tokenCartao });
  } catch (e: any) {
    res.status(400).json({ ok: false, error: `Nao consegui falar com os Correios: ${e?.message || e}` });
  }
});
