import type { CanonicalEvent } from '@cockpit/core';
import type { N8nExecution } from './api';
import type { N8nClient } from './client';
import { pollBoundary, type N8nPullConfig, type N8nPullCursor } from './cursor';
import { normalizeN8nExecutions } from './normalize';

/**
 * Caminhada paginada sobre `GET /api/v1/executions` (ARCHITECTURE.md secao 3, porta 2).
 *
 * A funcao devolve uma pagina por vez, e nao a lista inteira, porque o cursor precisa ser
 * gravado a cada pagina enfileirada. E isso que faz a retomada apos falha nao perder nem
 * duplicar: se a pagina 3 falhar, as paginas 1 e 2 ja estao enfileiradas e o cursor ja
 * aponta para a 3, entao a proxima execucao do job comeca exatamente dali. Se ela
 * comecasse do inicio, a idempotencia de `events_raw` ainda impediria a duplicata, mas o
 * trabalho seria refeito toda vez que o backlog fosse maior que o teto de paginas.
 *
 * O raciocinio sobre a fronteira, a folga e a marca d'agua esta em `cursor.ts`.
 */

export interface N8nPollPage {
  /** Eventos canonicos ja validados desta pagina, prontos para a fila do ingest. */
  readonly events: readonly CanonicalEvent[];
  /** Execucoes que a normalizacao recusou, com o motivo. Nao somem em silencio. */
  readonly rejected: readonly N8nRejectedExecution[];
  /** Cursor a gravar depois de enfileirar esta pagina. */
  readonly cursor: N8nPullCursor;
  /** Verdadeiro quando esta foi a ultima pagina da caminhada. */
  readonly done: boolean;
  readonly pageNumber: number;
}

export interface N8nRejectedExecution {
  readonly executionId: string | null;
  readonly reason: string;
}

export interface N8nPollOptions {
  readonly client: N8nClient;
  readonly config: N8nPullConfig;
  readonly now: Date;
}

/**
 * Percorre as paginas necessarias, da mais recente para tras.
 *
 * Cada iteracao ja traz o cursor correto para o estado alcancado, entao quem consome so
 * precisa enfileirar e gravar, nessa ordem.
 */
export async function* pollN8nExecutions(
  options: N8nPollOptions,
): AsyncGenerator<N8nPollPage, void, void> {
  const { client, config, now } = options;
  const boundary = pollBoundary(config, now).getTime();

  let cursor: string | null = config.cursor.pending_cursor;
  let highWaterMark: string | null = config.cursor.high_water_mark;
  let page = 0;

  while (page < config.max_pages) {
    page += 1;

    const response = await client.listExecutions({
      cursor,
      limit: config.page_size,
      includeData: true,
    });

    // A marca d'agua candidata sai da primeira pagina de uma caminhada nova, que e a
    // mais recente que a instancia tem. Numa caminhada retomada ela ja foi decidida na
    // execucao anterior do job e nao pode ser recalculada: as paginas de agora sao mais
    // velhas, e rebaixa-la faria a proxima leitura reprocessar o que ja passou.
    if (highWaterMark === null) {
      highWaterMark = newestStartedAt(response.data);
    }

    const fresh = response.data.filter((execution) => isFresh(execution, boundary));
    const { events, rejected } = normalizePage(fresh);

    const nextCursor = response.nextCursor ?? null;
    // Fim da caminhada por dois motivos independentes: acabou a paginacao da instancia,
    // ou a pagina inteira ja esta abaixo da fronteira. A segunda condicao olha a pagina
    // toda, e nao o primeiro item velho, porque a ordem da API e por id e nao por data.
    const done = nextCursor === null || (response.data.length > 0 && fresh.length === 0);

    cursor = nextCursor;

    yield {
      events,
      rejected,
      cursor: done
        ? {
            started_after: latest(config.cursor.started_after, highWaterMark),
            pending_cursor: null,
            high_water_mark: null,
          }
        : {
            // A marca d'agua NAO avanca enquanto a caminhada nao termina: o que foi lido
            // ate aqui e o topo, e o miolo continua pendente.
            started_after: config.cursor.started_after,
            pending_cursor: nextCursor,
            high_water_mark: highWaterMark,
          },
      done,
      pageNumber: page,
    };

    if (done) {
      return;
    }
  }
}

/**
 * Marca d'agua nova, garantindo que ela nunca ande para tras.
 *
 * Uma leitura que nao encontrou nada novo termina com a marca d'agua candidata igual a
 * execucao mais recente da instancia, que pode ser mais velha que a marca ja gravada
 * (instancia parada ha dias). Deixar o valor recuar faria a leitura seguinte varrer de
 * novo um intervalo ja fechado, para sempre.
 */
function latest(current: string | null, candidate: string | null): string | null {
  if (candidate === null) {
    return current;
  }

  if (current === null) {
    return candidate;
  }

  return Date.parse(candidate) > Date.parse(current) ? candidate : current;
}

function isFresh(execution: N8nExecution, boundary: number): boolean {
  const startedAt = execution.startedAt === undefined ? NaN : Date.parse(execution.startedAt);

  // Execucao sem `startedAt` legivel nao tem como ser comparada com a fronteira. Ela
  // segue adiante e e a normalizacao que a recusa, com motivo, em vez de sumir aqui.
  if (Number.isNaN(startedAt)) {
    return true;
  }

  return startedAt > boundary;
}

function newestStartedAt(executions: readonly N8nExecution[]): string | null {
  let newest: number | null = null;

  for (const execution of executions) {
    const startedAt = execution.startedAt === undefined ? NaN : Date.parse(execution.startedAt);

    if (!Number.isNaN(startedAt) && (newest === null || startedAt > newest)) {
      newest = startedAt;
    }
  }

  return newest === null ? null : new Date(newest).toISOString();
}

function normalizePage(executions: readonly N8nExecution[]): {
  readonly events: readonly CanonicalEvent[];
  readonly rejected: readonly N8nRejectedExecution[];
} {
  const events: CanonicalEvent[] = [];
  const rejected: N8nRejectedExecution[] = [];

  normalizeN8nExecutions(executions).forEach((result, index) => {
    if (result.ok) {
      events.push(result.event);
      return;
    }

    const execution = executions[index];

    rejected.push({
      executionId: execution === undefined ? null : String(execution.id),
      reason: result.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; '),
    });
  });

  return { events, rejected };
}
