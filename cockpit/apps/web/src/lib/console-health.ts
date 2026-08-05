import type { Tone } from '@/lib/vocabulary';

/**
 * Saude de um cliente na lista do console (ARCHITECTURE.md secao 6).
 *
 * A regra que orienta este arquivo: **saude nao e um numero, e a frase que diz o que
 * fazer**. Um selo verde ao lado de um cliente que nunca mandou um evento seria a pior
 * leitura possivel, porque parece confirmacao de que esta tudo certo.
 *
 * Por isso a funcao devolve um rotulo curto mais o motivo, e nunca um score: score
 * agrega sinais que pedem acoes diferentes e some com todos eles.
 *
 * A ordem das checagens e a ordem de urgencia. Um cliente sem admin **e** com agente
 * parado aparece como sem admin, porque e a unica das duas coisas que ninguem do lado
 * do cliente consegue resolver sozinho.
 */

export interface TenantHealthSignals {
  readonly status: string;
  readonly admins: number;
  readonly agents: number;
  readonly silentAgents: number;
  readonly runs: number;
  readonly runsError: number;
  readonly parsingErrors: number;
  readonly lastSeenAt: Date | null;
}

export interface TenantHealth {
  readonly label: string;
  readonly tone: Tone;
  readonly detail: string;
}

/** Acima deste percentual de erro no periodo, o cliente entra em atencao. */
export const PISO_TAXA_ERRO = 10;

/** Execucoes minimas para a taxa de erro deixar de ser ruido. */
export const PISO_AMOSTRA_ERRO = 20;

export function resolveTenantHealth(sinais: TenantHealthSignals): TenantHealth {
  if (sinais.status !== 'active') {
    return {
      label: sinais.status === 'suspended' ? 'suspenso' : 'arquivado',
      tone: 'neutro',
      detail: 'Conta fora de operacao. Nenhum evento novo e esperado.',
    };
  }

  if (sinais.admins === 0) {
    return {
      label: 'sem administrador',
      tone: 'critico',
      detail:
        'Ninguem do lado do cliente consegue convidar membros nem criar conexao. Convide o primeiro admin.',
    };
  }

  if (sinais.agents === 0) {
    return {
      label: 'sem agente',
      tone: 'atencao',
      detail:
        'Nenhum agente foi descoberto ainda. Agente aparece sozinho na primeira telemetria de uma conexao configurada.',
    };
  }

  if (sinais.lastSeenAt === null) {
    return {
      label: 'sem telemetria',
      tone: 'atencao',
      detail: 'Existem agentes cadastrados, mas nenhuma execucao chegou ate agora.',
    };
  }

  if (sinais.silentAgents > 0) {
    return {
      label:
        sinais.silentAgents === 1
          ? '1 agente em silencio'
          : `${sinais.silentAgents} agentes em silencio`,
      tone: 'atencao',
      detail:
        'Agente ativo sem execucao nas ultimas 48 h. E o incidente que passa mais tempo sem ser notado.',
    };
  }

  if (sinais.parsingErrors > 0) {
    return {
      label: 'evento com erro',
      tone: 'atencao',
      detail: `${sinais.parsingErrors} evento(s) chegaram e nao puderam ser processados. Confira a fila de parsing.`,
    };
  }

  const taxaErro = sinais.runs === 0 ? 0 : (sinais.runsError / sinais.runs) * 100;

  if (sinais.runs >= PISO_AMOSTRA_ERRO && taxaErro > PISO_TAXA_ERRO) {
    return {
      label: 'erro acima do normal',
      tone: 'atencao',
      detail: `${taxaErro.toFixed(1)}% das execucoes do periodo falharam.`,
    };
  }

  if (sinais.runs === 0) {
    return {
      label: 'sem execucao no periodo',
      tone: 'neutro',
      detail: 'Ha telemetria historica, mas nada dentro da janela escolhida.',
    };
  }

  return {
    label: 'operando',
    tone: 'positivo',
    detail: 'Agentes reportando, sem silencio e sem erro acima do normal no periodo.',
  };
}
