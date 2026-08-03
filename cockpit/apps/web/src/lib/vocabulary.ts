/**
 * Rotulos de dominio em portugues, com a semantica de cor de cada estado.
 *
 * Cinco estados de execucao mais quatro de agente e onde nasce proliferacao de cor sem
 * sistema (DESIGN_BRIEF.md secao 11). Por isso a cor nao e escolhida por estado, e sim
 * por **tom**: apenas quatro tons existem, e todo estado cai em um deles. Nenhum estado
 * e comunicado so por cor; o rotulo em texto vem sempre junto.
 */

export type Tone = 'neutro' | 'positivo' | 'atencao' | 'critico';

export interface Rotulo {
  readonly label: string;
  readonly tone: Tone;
}

const RUN_STATUS: Readonly<Record<string, Rotulo>> = {
  running: { label: 'em execucao', tone: 'neutro' },
  success: { label: 'sucesso', tone: 'positivo' },
  error: { label: 'erro', tone: 'critico' },
  timeout: { label: 'tempo esgotado', tone: 'critico' },
  cancelled: { label: 'cancelada', tone: 'atencao' },
};

export function runStatusLabel(status: string): Rotulo {
  return RUN_STATUS[status] ?? { label: status, tone: 'neutro' };
}

const AGENT_STATUS: Readonly<Record<string, Rotulo>> = {
  // `discovered` e o unico que pede acao: apareceu sozinho pela telemetria e ninguem
  // nomeou ainda (DESIGN_BRIEF.md secao 6).
  discovered: { label: 'aguardando nome', tone: 'atencao' },
  active: { label: 'ativo', tone: 'positivo' },
  paused: { label: 'pausado', tone: 'atencao' },
  archived: { label: 'arquivado', tone: 'neutro' },
};

export function agentStatusLabel(status: string): Rotulo {
  return AGENT_STATUS[status] ?? { label: status, tone: 'neutro' };
}

/**
 * Plataformas de origem.
 *
 * O enum e fechado no banco, mas a lista aqui aceita valor desconhecido de proposito:
 * um valor novo no banco nao pode quebrar a tela.
 */
const PLATFORM: Readonly<Record<string, string>> = {
  n8n: 'n8n',
  leavo: 'Leavo.ai',
  http: 'HTTP',
  openai_assistant: 'OpenAI Assistants',
  langchain: 'LangChain',
  crewai: 'CrewAI',
  custom: 'proprio',
  paperclip: 'Paperclip',
};

export function platformLabel(platform: string): string {
  return PLATFORM[platform] ?? platform;
}

const SPAN_TYPE: Readonly<Record<string, string>> = {
  llm: 'modelo',
  tool: 'ferramenta',
  http: 'HTTP',
  retrieval: 'busca',
  agent: 'agente',
  decision: 'decisao',
  human: 'humano',
};

export function spanTypeLabel(type: string): string {
  return SPAN_TYPE[type] ?? type;
}

/**
 * Origem do preco gravada no run.
 *
 * `unpriced` nao e falha do sistema, e modelo que ainda nao esta no catalogo. Modelo
 * novo sai toda semana, entao este caso e rotina e o texto precisa dizer isso sem
 * parecer defeito (DESIGN_BRIEF.md secao 9.1).
 */
export function pricingSourceLabel(source: string): Rotulo {
  switch (source) {
    case 'event':
      return { label: 'custo informado na origem', tone: 'neutro' };
    case 'catalog':
      return { label: 'custo calculado pelo catalogo', tone: 'neutro' };
    case 'unpriced':
      return { label: 'modelo sem preco no catalogo', tone: 'atencao' };
    default:
      return { label: source, tone: 'neutro' };
  }
}

/** Canal e texto livre: a interface precisa aguentar um valor que nunca viu. */
export function channelLabel(channel: string | null): string {
  if (channel === null || channel.trim() === '') {
    return 'sem canal';
  }

  const conhecidos: Readonly<Record<string, string>> = {
    whatsapp: 'WhatsApp',
    teams: 'Teams',
    api: 'API',
    cron: 'agendado',
  };

  return conhecidos[channel] ?? channel;
}
