// Regras (sem IA) das categorias de peca da Curva ABC. Arquivo sem dependencias: so texto.
//
// Como decide: cada categoria tem uma lista de itens/termos. Vale o termo que aparece PRIMEIRO na descricao (o titulo
// comeca pelo nome da peca: "Suporte do Farol" e' suporte, nao farol). Empate na mesma posicao: ganha o termo mais
// longo ("Bomba de Combustivel" ganha de "Bomba"; "Eixo Seletor" ganha de "Eixo"). Nada casou: categoria padrao.

export type CategoriaRegra = { id: number; nome: string; itens: string; padrao: boolean; ordem: number };
export type SugestaoCategoriaPeca = { categoriaId: number | null; termo: string; noPadrao: boolean };

const LIGACAO = new Set(['de', 'do', 'da', 'dos', 'das', 'd', 'e', 'em', 'no', 'na', 'o', 'a']);

function singular(p: string): string {
  if (p.length <= 3) return p;
  if (p.endsWith('oes') || p.endsWith('aes')) return `${p.slice(0, -3)}ao`;
  if (p.endsWith('ais')) return `${p.slice(0, -3)}al`;
  if (p.endsWith('eis')) return `${p.slice(0, -3)}el`;
  if (p.endsWith('ois')) return `${p.slice(0, -3)}ol`;
  if (p.endsWith('ores') || p.endsWith('zes')) return p.slice(0, -2);
  if (p.endsWith('ns')) return `${p.slice(0, -2)}m`; // carenagens -> carenagem
  if (p.endsWith('s')) return p.slice(0, -1);
  return p;
}

export function palavras(texto: string): string[] {
  return String(texto || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((p) => p && !LIGACAO.has(p))
    .map(singular);
}

// 1 termo por linha (virgula tambem separa).
export function termosDe(itens: string): { texto: string; toks: string[] }[] {
  return String(itens || '')
    .split(/[\n,;]+/)
    .map((t) => ({ texto: t.trim(), toks: palavras(t) }))
    .filter((t) => t.toks.length > 0);
}

function posicao(alvo: string[], termo: string[]): number {
  for (let i = 0; i + termo.length <= alvo.length; i++) {
    if (termo.every((t, j) => alvo[i + j] === t)) return i;
  }
  return -1;
}

export function criarClassificador(categorias: CategoriaRegra[]) {
  const ordenadas = [...categorias].sort((a, b) => a.ordem - b.ordem || a.id - b.id);
  const base = ordenadas.map((c) => ({ id: c.id, termos: termosDe(c.itens) }));
  const padrao = ordenadas.find((c) => c.padrao)?.id ?? null;

  return (descricao: string): SugestaoCategoriaPeca => {
    const alvo = palavras(descricao);
    let melhor: { id: number; pos: number; tam: number; termo: string } | null = null;
    for (const c of base) {
      for (const t of c.termos) {
        const pos = posicao(alvo, t.toks);
        if (pos < 0) continue;
        if (!melhor || pos < melhor.pos || (pos === melhor.pos && t.toks.length > melhor.tam)) {
          melhor = { id: c.id, pos, tam: t.toks.length, termo: t.texto };
        }
      }
    }
    if (melhor) return { categoriaId: melhor.id, termo: melhor.termo, noPadrao: false };
    return { categoriaId: padrao, termo: '', noPadrao: true };
  };
}

// Carga inicial: as 11 categorias do documento do Bruno (+ sinonimos e os nomes reais usados no estoque). Depois disso, quem manda e' a tela.
export const CATEGORIAS_INICIAIS: { nome: string; observacao: string; padrao?: boolean; itens: string[] }[] = [
  {
    nome: 'Motor e Câmbio',
    observacao: 'Tudo que compõe o motor e o câmbio. Não considerar componentes elétricos, sensores, atuadores nem bobinas.',
    itens: [
      'Motor', 'Cabeçote', 'Cilindro', 'Bloco do Motor', 'Pistão', 'Biela', 'Bomba d\'Água', 'Bomba de Óleo', 'Corrente de Comando', 'Tensor', 'Esticador', 'Tensionador', 'Acionador de Corrente', 'Tensor da Corrente de Comando',
      'Comando de Válvulas', 'Eixo Comando', 'Árvore de Comando', 'Árvore', 'Eixo Árvore', 'Virabrequim', 'Polia Virabrequim', 'Anéis', 'Válvulas', 'Válvula Termostática', 'Termostática', 'Balancim', 'Balanceiro', 'Eixo Balanceiro', 'Tucho', 'Mancal', 'Pescador', 'Balacin', 'Carcaça', 'Admissão', 'Vareta',
      'Carter', 'Junta', 'Respiro', 'Suspiro', 'Jato', 'Resfriador', 'Trocador de Calor', 'Radiador', 'Volante', 'Volante Magnético', 'Rotor', 'Rotor Magnético', 'Magneto', 'Compensador', 'Pinhão Compensador',
      'Câmbio', 'Caixa de Câmbio', 'Caixa de Marcha', 'Engrenagem', 'Eixo Seletor', 'Seletor', 'Seletora', 'Eixo Primário', 'Eixo Secundário', 'Eixo do Câmbio', 'Eixo Virabrequim', 'Eixo Mudança', 'Eixo Trambulador', 'Eixo Cardan', 'Eixo Bomba', 'Estrela', 'Trambulador', 'Garfo Seletor', 'Garfo Câmbio', 'Guia', 'Guia Limitadora',
      'Embreagem', 'Disco de Embreagem', 'Cilindro Embreagem', 'Campana', 'Impulsora', 'Cardan', 'Diferencial', 'Correia', 'Transmissão',
      'Tampa do Motor', 'Tampa Lateral do Motor', 'Tampa do Cabeçote', 'Tampa de Válvulas', 'Tampa da Embreagem', 'Tampa do Estator', 'Tampa do Magneto', 'Tampa do Pinhão', 'Tampa Primária', 'Tampa Inspeção', 'Tampa Pulsador', 'Tampa Drive', 'Tampa Suspiro', 'Coletor de Admissão',
    ],
  },
  {
    nome: 'Carenagem',
    observacao: 'Carenagens plásticas, acabamentos, capas (inclusive de corrente) e porta objetos.',
    itens: ['Carenagem', 'Carenagens Plásticas', 'Rabeta', 'Rabeira', 'Tampa Lateral', 'Tampa Farol', 'Aleta', 'Aba', 'Emblema', 'Logo', 'Defletor', 'Defletora', 'Spoiler', 'Moldura', 'Grade', 'Máscara', 'Assoalho', 'Console', 'Bico Dianteiro', 'Bico Frontal', 'Bico', 'Acabamento', 'Capa', 'Capa de Corrente', 'Porta Objetos', 'Porta Luvas', 'Porta Treco'],
  },
  {
    nome: 'Módulo',
    observacao: 'Módulos, ECU, ECM e antenas.',
    itens: ['Módulo', 'ECU', 'ECM', 'CDI', 'Central de Injeção', 'Central ABS', 'Central', 'Antena'],
  },
  {
    nome: 'Sensores',
    observacao: 'Sensores, atuadores (bico injetor, inclusive TBI), boias de tanque e regulador de pressão.',
    itens: ['Sensor', 'Atuador', 'Bico Injetor', 'Injetor', 'TBI', 'Corpo de Borboleta', 'Corpo de Injeção', 'Flauta', 'Flauta de Injeção', 'Motor de Passo', 'Servo Motor', 'Sonda Lambda', 'Boia', 'Regulador de Pressão', 'Solenoide', 'Válvula Solenoide', 'Canister Solenoide', 'Válvula Canister', 'Válvula Comutação', 'Carcaça Acelerador', 'Acelerador Eletrônico'],
  },
  {
    nome: 'Escapamento',
    observacao: 'Coletores, ponteiras e curvas de escape.',
    itens: ['Escapamento', 'Escape', 'Coletor', 'Ponteira', 'Curva', 'Silencioso', 'Silenciador', 'Catalisador'],
  },
  { nome: 'Pneu', observacao: 'Apenas os pneus.', itens: ['Pneu'] },
  { nome: 'Roda', observacao: 'Apenas as rodas.', itens: ['Roda'] },
  { nome: 'Suspensão', observacao: 'Bengalas e amortecedores.', itens: ['Bengala', 'Amortecedor', 'Suspensão', 'Garfo', 'Pró-Link'] },
  {
    nome: 'Elétrica',
    observacao: 'Chicotes, setas, painéis, punhos, chaves, estatores, retificadores, bobinas, faróis, bateria, interruptores etc.',
    itens: [
      'Chicote', 'Seta', 'Pisca', 'Painel', 'Punho', 'Kit Chave', 'Chave', 'Chave de Ignição', 'Cilindro da Chave', 'Cebolinha', 'Carcaça Painel', 'Fob', 'Estator', 'Retificador', 'Regulador Retificador', 'Regulador de Voltagem', 'Bobina', 'Cabo de Vela', 'Cachimbo de Vela', 'Fusível',
      'Ventoinha', 'Motor da Ventoinha', 'Motor de Arranque', 'Motor de Partida', 'Farol', 'Lanterna', 'Lâmpada', 'Luz', 'Luzes', 'Iluminação', 'Indicador', 'Led', 'Tomada', 'Buzina', 'Sirene', 'Alarme', 'Bomba de Combustível', 'Relé', 'Alternador',
      'Cabo Positivo', 'Cabo Negativo', 'Cabo Terra', 'Cabo Aterramento', 'Cabo Motor', 'Cabo da Bateria', 'Bateria', 'Interruptor', 'Botão', 'Alto Falante', 'Auto Falante', 'Falante', 'Imobilizador', 'Manômetro', 'Voltímetro', 'Marcador', 'Multimídia', 'Tela', 'GPS',
    ],
  },
  {
    nome: 'Parafuso',
    observacao: 'Kits de parafusos, parafusos, eixos e abraçadeiras/braçadeiras.',
    itens: ['Kit Parafusos', 'Parafuso', 'Prisioneiro', 'Eixo', 'Abraçadeira', 'Braçadeira', 'Porca', 'Arruela', 'Presilha', 'Fixador'],
  },
  {
    nome: 'Carroceria',
    padrao: true,
    observacao: 'Banco, guidão, tanque, suportes, pedaleiras, relação, freios, protetores etc. Também recebe tudo que não se encaixar nas outras categorias.',
    itens: [
      'Banco', 'Guidão', 'Tanque de Combustível', 'Tanque', 'Tampa do Tanque', 'Suporte de Motor', 'Suporte', 'Coxim', 'Balança', 'Pedaleira', 'Pedal de Câmbio', 'Pedal de Freio', 'Mesa', 'Manete', 'Manopla', 'Paralama', 'Para Lama', 'Retrovisor',
      'Kit Relação', 'Relação', 'Coroa', 'Pinhão', 'Polia', 'Corrente', 'Reservatório', 'Reservatório de Óleo', 'Cabo de Acelerador', 'Cabo de Embreagem', 'Manicoto', 'Peso de Guidão', 'Ponteira de Guidão', 'Caixa de Ar', 'Caixa de Bateria', 'Cinta', 'Bolha',
      'Protetor', 'Proteção', 'Protetor de Carter', 'Protetor de Escape', 'Protetor de Motor', 'Slider', 'Mata Cachorro', 'Trava', 'Tranca', 'Fechadura', 'Cavalete', 'Descanso Lateral', 'Aranha', 'Alforge', 'Alça', 'Estribo', 'Bacalhau', 'Plataforma', 'Chassi', 'Quadro', 'Duto',
      'Cilindro de Freio', 'Cilindro Mestre', 'Cilindro Burrinho', 'Burrinho', 'Cilindro Reservatório', 'Disco de Freio', 'Disco', 'Pastilha', 'Pinça de Freio', 'Pinça', 'Flexível de Freio', 'Vareta Pedal', 'Guia Cabo', 'Guia Sensor', 'Guia Flexível', 'Flange',
      'Malas Laterais', 'Mala', 'Baú', 'Top Case', 'Mangueira', 'Filtro de Ar', 'Manual', 'Rolamento', 'Retentor', 'Bucha', 'Espaçador', 'Cubo',
    ],
  },
];
