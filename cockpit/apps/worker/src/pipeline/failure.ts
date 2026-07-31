import { withServiceRole } from '@cockpit/db';
import type { Sql } from 'postgres';
import { PipelineFatalError } from './errors';

/**
 * Registro de falha em `events_raw.error`.
 *
 * O contrato do PR: erro em qualquer etapa devolve o job para a fila com backoff e,
 * depois de esgotar as tentativas, a mensagem fica gravada no evento. Evento nenhum
 * some em silencio (PARTITIONING.md secao 8, item 3).
 *
 * Gravar a cada tentativa seria ruido: o cliente veria erro em um evento que a proxima
 * tentativa vai resolver. Por isso a gravacao acontece so no fim da linha, que e uma de
 * duas situacoes: acabaram as tentativas, ou a falha e fatal e nenhuma tentativa vai
 * mudar o resultado.
 */

/** `events_raw.error` e texto livre, mas a coluna nao e lugar de stack trace inteiro. */
export const MAX_ERROR_MESSAGE_LENGTH = 2000;

/**
 * Nomes de erro que nao melhoram com retentativa.
 *
 * A checagem por nome existe alem do `instanceof` porque o erro atravessa a fronteira do
 * BullMQ, que pode entrega-lo reconstruido, sem o prototipo original. `UnrecoverableError`
 * esta na lista porque e o que o worker lanca para o BullMQ parar de tentar.
 */
const FATAL_ERROR_NAMES: ReadonlySet<string> = new Set([
  'PipelineFatalError',
  'InvalidJobError',
  'ClockSkewError',
  'UnknownEventError',
  'UnknownAgentError',
  'UnrecoverableError',
]);

export function isFatalFailure(error: unknown): boolean {
  if (error instanceof PipelineFatalError) {
    return true;
  }

  return error instanceof Error && FATAL_ERROR_NAMES.has(error.name);
}

export interface FailureContext {
  /** Tentativas ja consumidas, incluindo a que acabou de falhar. */
  readonly attemptsMade: number;
  readonly maxAttempts: number;
  readonly error: unknown;
}

export function shouldRecordFailure(context: FailureContext): boolean {
  return isFatalFailure(context.error) || context.attemptsMade >= context.maxAttempts;
}

/** Mensagem legivel para a tela de conexoes, sem stack e sem objeto cru. */
export function describeFailure(error: unknown): string {
  const message =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : `Falha desconhecida: ${String(error)}`;

  return message.length > MAX_ERROR_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`
    : message;
}

export interface RecordEventFailureInput {
  readonly tenantId: string;
  readonly eventRawId: string;
  readonly message: string;
}

/**
 * Grava a falha no evento bruto.
 *
 * `processed_at` continua nulo: o evento nao foi processado, e e isso que o mantem na
 * fila de pendentes do `events_raw_unprocessed_idx`. Devolve `false` quando nenhuma linha
 * casou, que significa evento de outro tenant ou id inexistente.
 */
export async function recordEventFailure(
  sql: Sql,
  input: RecordEventFailureInput,
): Promise<boolean> {
  return withServiceRole(sql, async (tx) => {
    const rows = await tx<{ id: string }[]>`
      UPDATE events_raw
      SET error = ${input.message}
      WHERE tenant_id = ${input.tenantId}
        AND id = ${input.eventRawId}
      RETURNING id
    `;

    return rows.length > 0;
  });
}
