import { API_BASE } from './api-base';

const BASE = API_BASE;

async function req<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...options?.headers },
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || 'Erro na requisição');
  }
  return res.json();
}

function buildQueryString(params?: Record<string, any>) {
  if (!params) return '';

  const searchParams = new URLSearchParams();

  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return;

    if (Array.isArray(value)) {
      value
        .filter((item) => item !== undefined && item !== null && item !== '')
        .forEach((item) => searchParams.append(key, String(item)));
      return;
    }

    searchParams.set(key, String(value));
  });

  const query = searchParams.toString();
  return query ? `?${query}` : '';
}

// MOTOS
export const api = {
  motos: {
    list:   ()              => req<any[]>('/motos'),
    get:    (id: number)    => req<any>(`/motos/${id}`),
    detranEtiquetas: (id: number) => req<any>(`/motos/${id}/detran-etiquetas`),
    anexos: (id: number) => req<any>(`/motos/${id}/anexos`),
    anexo: (id: number, key: string, label?: string) => req<any>(`/motos/${id}/anexos/${encodeURIComponent(key)}${label ? `?label=${encodeURIComponent(label)}` : ''}`),
    replaceAnexo: (id: number, key: string, anexo: { name: string; dataUrl: string }) => req<any>(`/motos/${id}/anexos/${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify(anexo) }),
    updateAnexos: (id: number, anexos: any, removidos?: string[]) => req<any>(`/motos/${id}/anexos`, {
      method: 'PUT',
      body: JSON.stringify({ anexos, removidos }),
    }),
    setDetranEtiquetaStatus: (pecaId: number, status: 'ativa' | 'baixada') => req<any>(`/motos/pecas/${pecaId}/detran-status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),
    create: (data: any)     => req<any>('/motos', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: number, data: any) => req<any>(`/motos/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    delete: (id: number)    => req<any>(`/motos/${id}`, { method: 'DELETE' }),
  },
  pecas: {
    list:   (params?: Record<string, any>) => req<any>(`/pecas${buildQueryString(params)}`),
    get:    (id: number) => req<any>(`/pecas/${id}`),
    caixas: () => req<any>('/pecas/caixas'),
    sugerirId: (motoId: number) => req<any>(`/pecas/sugestao-id?motoId=${motoId}`),
    create: (data: any)     => req<any>('/pecas', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: number, data: any) => req<any>(`/pecas/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    uploadFotoCapa: (id: number, data: any) => req<any>(`/pecas/${id}/foto-capa`, { method: 'PATCH', body: JSON.stringify(data) }),
    vender: (id: number, data: any) => req<any>(`/pecas/${id}/vender`, { method: 'PATCH', body: JSON.stringify(data) }),
    marcarPrejuizo: (id: number, data: any) => req<any>(`/pecas/${id}/prejuizo`, { method: 'PATCH', body: JSON.stringify(data) }),
    cancelarVenda: (id: number) => req<any>(`/pecas/${id}/cancelar-venda`, { method: 'PATCH' }),
    bulkDelete: (ids: number[]) => req<any>('/pecas/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) }),
    delete: (id: number)    => req<any>(`/pecas/${id}`, { method: 'DELETE' }),
  },
  sucata: {
    list: (status: 'pendente' | 'vendida') => req<any>(`/sucata?status=${status}`),
  },
  inventario: {
    atual: () => req<any>('/inventario/atual'),
    opcoes: () => req<any>('/inventario/opcoes'),
    novo: (data?: { modo?: 'completo' | 'parcial'; caixasSelecionadas?: string[] }) => req<any>('/inventario/novo', {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),
    cancelarAtual: () => req<any>('/inventario/atual', { method: 'DELETE' }),
    caixa: (caixa: string, inventarioId?: number) => {
      const qs = inventarioId ? `?inventarioId=${inventarioId}` : '';
      return req<any>(`/inventario/caixas/${encodeURIComponent(caixa)}${qs}`);
    },
    confirmarItem: (id: number) => req<any>(`/inventario/itens/${id}/confirmar`, { method: 'POST' }),
    registrarDiferenca: (id: number, tipo: 'nao_localizado' | 'diferenca_estoque') => req<any>(`/inventario/itens/${id}/diferenca`, {
      method: 'POST',
      body: JSON.stringify({ tipo }),
    }),
    finalizarCaixa: (caixa: string, inventarioId: number) => req<any>(`/inventario/caixas/${encodeURIComponent(caixa)}/finalizar`, {
      method: 'POST',
      body: JSON.stringify({ inventarioId }),
    }),
    finalizar: (id: number) => req<any>(`/inventario/${id}/finalizar`, { method: 'POST' }),
    logs: (params?: Record<string, any>) => {
      const qs = params ? '?' + new URLSearchParams(params).toString() : '';
      return req<any>(`/inventario/logs${qs}`);
    },
    log: (id: number) => req<any>(`/inventario/logs/${id}`),
    buscarSku: (sku: string) => req<any>(`/inventario/buscar-sku?sku=${encodeURIComponent(sku)}`),
    excluirLog: (id: number) => req<any>(`/inventario/logs/${id}`, { method: 'DELETE' }),
  },
  faturamento: {
    dashboard: () => req<any>('/faturamento/dashboard'),
    geral:     () => req<any[]>('/faturamento/geral'),
    porMoto:   () => req<any[]>('/faturamento/por-moto'),
  },
  financeiro: {
    dre: (params?: Record<string, any>) => {
      const qs = params ? '?' + new URLSearchParams(params).toString() : '';
      return req<any>(`/financeiro/dre${qs}`);
    },
    dreLancamentos: (params: Record<string, any>) => {
      return req<any>(`/financeiro/dre/lancamentos?${new URLSearchParams(params).toString()}`);
    },
    fluxoCaixa: (params?: Record<string, any>) => {
      const qs = params ? '?' + new URLSearchParams(params).toString() : '';
      return req<any>(`/financeiro/fluxo-caixa${qs}`);
    },
    fluxoCaixaLancamentos: (params: Record<string, any>) => {
      return req<any>(`/financeiro/fluxo-caixa/lancamentos?${new URLSearchParams(params).toString()}`);
    },
    despesasReceita: (params?: Record<string, any>) => {
      const qs = params ? '?' + new URLSearchParams(params).toString() : '';
      return req<any>(`/financeiro/despesas-receita${qs}`);
    },
    painelDespesasReceita: {
      get: () => req<{ ok: boolean; linhas: string[] }>('/financeiro/despesas-receita/painel-config'),
      save: (linhas: string[]) => req<{ ok: boolean; linhas: string[] }>('/financeiro/despesas-receita/painel-config', { method: 'POST', body: JSON.stringify({ linhas }) }),
    },
    categoriasDespesa: {
      list: () => req<any>('/financeiro/categorias-despesa'),
      create: (data: { nome: string; grupo: string; tipo: string }) => req<any>('/financeiro/categorias-despesa', { method: 'POST', body: JSON.stringify(data) }),
      update: (data: { nome: string; grupo?: string; tipo?: string; ativa?: boolean }) => req<any>('/financeiro/categorias-despesa', { method: 'PUT', body: JSON.stringify(data) }),
    },
    despesas: {
      list: () => req<any[]>('/financeiro/despesas'),
      getAnexo: (id: number) => req<{ nome: string | null; dataUrl: string }>(`/financeiro/despesas/${id}/anexo`),
      getComprovante: (id: number) => req<{ nome: string | null; dataUrl: string }>(`/financeiro/despesas/${id}/comprovante`),
      create: (data: any) => req<any>('/financeiro/despesas', { method: 'POST', body: JSON.stringify(data) }),
      update: (id: number, data: any) => req<any>(`/financeiro/despesas/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
      setStatus: (id: number, data: any) => req<any>(`/financeiro/despesas/${id}/status`, { method: 'PATCH', body: JSON.stringify(data) }),
      bulkDelete: (ids: number[]) => req<any>('/financeiro/despesas/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) }),
      bulkCategoria: (ids: number[], categoria: string) => req<any>('/financeiro/despesas/bulk-categoria', { method: 'POST', body: JSON.stringify({ ids, categoria }) }),
      delete: (id: number, scope?: 'single' | 'future_series') => req<any>(`/financeiro/despesas/${id}${scope ? `?scope=${scope}` : ''}`, { method: 'DELETE' }),
      solicitarRelatorioMercadoPago: (data: any) => req<any>('/mercado-livre/mercado-pago/despesas/request-release-report', { method: 'POST', body: JSON.stringify(data) }),
      previewImportacaoMercadoPago: (data: any) => req<any>('/mercado-livre/mercado-pago/despesas/preview-csv', { method: 'POST', body: JSON.stringify(data) }),
      importarMercadoPagoCsv: (data: any) => req<any>('/mercado-livre/mercado-pago/despesas/import-csv', { method: 'POST', body: JSON.stringify(data) }),
    },
    investimentos: {
      list: () => req<any[]>('/financeiro/investimentos'),
      create: (data: any) => req<any>('/financeiro/investimentos', { method: 'POST', body: JSON.stringify(data) }),
      update: (id: number, data: any) => req<any>(`/financeiro/investimentos/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
      clear: () => req<any>('/financeiro/investimentos', { method: 'DELETE' }),
      delete: (id: number) => req<any>(`/financeiro/investimentos/${id}`, { method: 'DELETE' }),
    },
    prejuizos: {
      list: () => req<any[]>('/financeiro/prejuizos'),
      update: (id: number, data: any) => req<any>(`/financeiro/prejuizos/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
      delete: (id: number) => req<any>(`/financeiro/prejuizos/${id}`, { method: 'DELETE' }),
      enviarSucata: (ids: number[]) => req<any>('/financeiro/prejuizos/enviar-sucata', { method: 'POST', body: JSON.stringify({ ids }) }),
    },
  },
  configuracoesGerais: {
    get: () => req<any>('/configuracoes-gerais'),
    save: (data: any) => req<any>('/configuracoes-gerais', { method: 'POST', body: JSON.stringify(data) }),
  },
  empresa: {
    get: () => req<any>('/empresa'),
    anexo: (key: string) => req<any>(`/empresa/anexos/${encodeURIComponent(key)}`),
    save: (data: any) => req<any>('/empresa', { method: 'POST', body: JSON.stringify(data) }),
    senhas: {
      list: () => req<{ ok: boolean; itens: any[] }>('/empresa/senhas'),
      revelar: (id: number) => req<{ ok: boolean; senha: string }>(`/empresa/senhas/${id}/senha`),
      create: (data: any) => req<{ ok: boolean; item: any }>('/empresa/senhas', { method: 'POST', body: JSON.stringify(data) }),
      update: (id: number, data: any) => req<{ ok: boolean; item: any }>(`/empresa/senhas/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
      delete: (id: number) => req<{ ok: boolean }>(`/empresa/senhas/${id}`, { method: 'DELETE' }),
    },
  },
  // Stub legado — módulo Detran removido, mantido só para não quebrar build das páginas antigas
  detran: {
    dashboard:        () => Promise.resolve({}),
    getConfig:        () => Promise.resolve({ config: {} }),
    saveConfig:       (_data: any) => Promise.resolve({}),
    execucoes:        (_params?: any) => Promise.resolve({ execucoes: [] }),
    execucao:         (_id: number) => Promise.resolve(null),
    artifactUrl:      (_id: number, _kind: string, _index?: number) => '',
    createExecucao:   (_data: any) => Promise.resolve({}),
    updateEtapa:      (_id: number, _step: string, _data: any) => Promise.resolve({}),
    finalizarExecucao:(_id: number, _data: any) => Promise.resolve({}),
    deleteExecucao:   (_id: number) => Promise.resolve({}),
  },
  mercadoLivre: {
    getConfig: () => req<any>('/mercado-livre/config'),
    saveConfig: (data: any) => req<any>('/mercado-livre/config', { method: 'POST', body: JSON.stringify(data) }),
    authUrl: () => req<any>('/mercado-livre/auth-url'),
    status: () => req<any>('/mercado-livre/status'),
    disconnect: () => req<any>('/mercado-livre/disconnect', { method: 'DELETE' }),
    authUrlMercadoPago: () => req<any>('/mercado-livre/mercado-pago/auth-url'),
    statusMercadoPago: () => req<any>('/mercado-livre/mercado-pago/status'),
    syncReportsMercadoPago: () => req<any>('/mercado-livre/mercado-pago/reports/sync', { method: 'POST' }),
    saveRotinaMercadoPago: (data: any) => req<any>('/mercado-livre/mercado-pago/rotina', { method: 'POST', body: JSON.stringify(data) }),
    disconnectMercadoPago: () => req<any>('/mercado-livre/mercado-pago/disconnect', { method: 'DELETE' }),
    perguntas: () => req<any[]>('/mercado-livre/perguntas'),
    syncPerguntas: () => req<any>('/mercado-livre/perguntas/sync', { method: 'POST' }),
    historicoPerguntasAnuncio: (itemId: string) => req<any>(`/mercado-livre/perguntas/anuncios/${encodeURIComponent(itemId)}/historico`),
    buscarHistoricoPerguntas: (q: string) => req<any>(`/mercado-livre/perguntas/historico?q=${encodeURIComponent(q)}`),
    responderPergunta: (questionId: string, text: string) => req<any>(`/mercado-livre/perguntas/${questionId}/responder`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),
    excluirPergunta: (questionId: string) => req<any>(`/mercado-livre/perguntas/${questionId}`, {
      method: 'DELETE',
    }),
    visitasHoje: () => req<any>('/mercado-livre/visitas-hoje'),
  },
  confCorreios: {
    get: () => req<any>('/conf-correios'),
    save: (data: any) => req<any>('/conf-correios', { method: 'POST', body: JSON.stringify(data) }),
    consultar: () => req<any>('/conf-correios/consultar', { method: 'POST' }),
    faturas: () => req<any>('/conf-correios/faturas', { method: 'POST' }),
    previa: () => req<any>('/conf-correios/previa', { method: 'POST' }),
    faturaDespesa: () => req<any>('/conf-correios/fatura-despesa'),
    salvarFaturaDespesa: (data: any) => req<any>('/conf-correios/fatura-despesa', { method: 'POST', body: JSON.stringify(data) }),
    rodarFaturaDespesa: () => req<any>('/conf-correios/fatura-despesa/rodar', { method: 'POST' }),
    entregas: () => req<any>('/conf-correios/entregas'),
    salvarEntregas: (data: any) => req<any>('/conf-correios/entregas', { method: 'POST', body: JSON.stringify(data) }),
    rodarEntregas: () => req<any>('/conf-correios/entregas/rodar', { method: 'POST' }),
    testarChave: () => req<any>('/conf-correios/testar-chave', { method: 'POST' }),
  },
  melhorEnvio: {
    get: () => req<any>('/melhorenvio'),
    save: (data: any) => req<any>('/melhorenvio', { method: 'POST', body: JSON.stringify(data) }),
    autorizar: (code: string) => req<any>('/melhorenvio/autorizar', { method: 'POST', body: JSON.stringify({ code }) }),
    envios: () => req<any>('/melhorenvio/envios'),
  },
  confMeta: {
    get: () => req<any>('/conf-meta'),
    save: (data: any) => req<any>('/conf-meta', { method: 'POST', body: JSON.stringify(data) }),
    templates: () => req<any>('/conf-meta/templates'),
    testar: (data: any) => req<any>('/conf-meta/testar', { method: 'POST', body: JSON.stringify(data) }),
    dryRunFotos: () => req<any>('/conf-meta/fotos-pendentes/dry-run'),
  },
  confTextoPeca: {
    get: () => req<any>('/conf-texto-peca'),
    save: (data: any) => req<any>('/conf-texto-peca', { method: 'POST', body: JSON.stringify(data) }),
    remove: (tipo: string) => req<any>(`/conf-texto-peca/${encodeURIComponent(tipo)}`, { method: 'DELETE' }),
  },
  confSeparacao: {
    list: () => req<any>('/conf-separacao'),
    criarTransportadora: (nome: string) => req<any>('/conf-separacao', { method: 'POST', body: JSON.stringify({ nome }) }),
    renomearTransportadora: (id: number, nome: string) => req<any>(`/conf-separacao/${id}`, { method: 'PUT', body: JSON.stringify({ nome }) }),
    removerTransportadora: (id: number) => req<any>(`/conf-separacao/${id}`, { method: 'DELETE' }),
    adicionarObservacao: (transportadoraId: number, texto: string) => req<any>(`/conf-separacao/${transportadoraId}/observacoes`, { method: 'POST', body: JSON.stringify({ texto }) }),
    editarObservacao: (obsId: number, texto: string) => req<any>(`/conf-separacao/observacoes/${obsId}`, { method: 'PUT', body: JSON.stringify({ texto }) }),
    removerObservacao: (obsId: number) => req<any>(`/conf-separacao/observacoes/${obsId}`, { method: 'DELETE' }),
  },
  bling: {
    relatorioVendas: (params?: Record<string, any>) => {
      const qs = params ? '?' + new URLSearchParams(params).toString() : '';
      return req<any>(`/bling/relatorio-vendas${qs}`);
    },
    atualizarFotoCapa: (data: any) => req<any>('/bling/atualizar-foto-capa', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  },
  cadastroConfig: {
    get: () => req<{ cadastroMotoIdDefault: number | null }>('/cadastro/config'),
    save: (cadastroMotoIdDefault: number | null) => req<any>('/cadastro/config', {
      method: 'POST',
      body: JSON.stringify({ cadastroMotoIdDefault }),
    }),
  },
  import: {
    motos: (data: any[]) => req<any>('/import/motos', { method: 'POST', body: JSON.stringify(data) }),
    pecas: (data: any[]) => req<any>('/import/pecas', { method: 'POST', body: JSON.stringify(data) }),
    despesas: (data: any[]) => req<any>('/import/despesas', { method: 'POST', body: JSON.stringify(data) }),
    investimentos: (data: any[]) => req<any>('/import/investimentos', { method: 'POST', body: JSON.stringify(data) }),
  },
};
