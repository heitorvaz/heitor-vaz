import { N8N_POLL_INTERVAL_MS, N8N_POLL_JOB_NAME } from './n8n-poll';

/**
 * Descricao do que e agendado na fila de manutencao.
 *
 * Fica separado da fiacao de proposito: `src/index.ts` monta Redis, Postgres e cofre, e
 * este modulo diz apenas **o que** roda e **de quanto em quanto tempo**. E o que permite
 * testar o agendamento sem subir processo nenhum.
 *
 * Os tres jobs de manutencao que ja existiam (particao, particao default e retencao)
 * continuam sem agendamento, como registrado em `jobs/index.ts`. Este PR nao os liga: a
 * folga de dois meses das particoes ainda segura o caso deles, e agenda-los junto
 * misturaria duas decisoes operacionais diferentes no mesmo PR. O que entra aqui e so o
 * poll do n8n, porque um connector de pull que nao e chamado por ninguem nao existe.
 */

export interface ScheduledJob {
  /** Nome do agendador repetivel no BullMQ. Estavel: mudar cria um agendamento novo. */
  readonly key: string;
  readonly jobName: string;
  readonly everyMs: number;
}

export const SCHEDULED_JOBS: readonly ScheduledJob[] = [
  {
    key: `${N8N_POLL_JOB_NAME}-scheduler`,
    jobName: N8N_POLL_JOB_NAME,
    everyMs: N8N_POLL_INTERVAL_MS,
  },
];

/**
 * Sobreposicao de execucoes.
 *
 * O intervalo e maior que o tempo esperado de uma passada, mas uma instancia lenta pode
 * estourar. A protecao esta na concorrencia 1 do worker de manutencao e no `FOR UPDATE`
 * de `markConnectionError`, nao em um lock proprio: duas passadas simultaneas na mesma
 * conexao continuariam corretas (a idempotencia cobre), so seriam desperdicio.
 */
export const MAINTENANCE_CONCURRENCY = 1;
