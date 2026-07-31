import { canonicalEventSchema, type CanonicalEvent } from '@cockpit/core';
import { InvalidJobError } from './errors';

/**
 * Entrada do pipeline: o job publicado pelo ingest em `apps/ingest/src/queue.ts`.
 *
 * O evento ja foi validado la, entao aqui nao existe regra de validacao nova: o que
 * existe e a fronteira de processo. O job atravessou o Redis como JSON, e do lado de ca
 * ele chega como `unknown` de verdade, com o formato que a versao anterior do ingest
 * publicava, com um campo renomeado no meio de um deploy, ou com lixo de um teste manual.
 * Por isso a forma e conferida contra o mesmo `canonicalEventSchema` do dominio, e nao
 * contra uma copia das regras: schema duplicado envelhece separado do original.
 *
 * O `parse` tambem aplica os defaults do schema (`tokens_in`, `tokens_out` e
 * `tokens_cached` zerados no `usage`), o que deixa o resto do pipeline sem `?? 0`
 * espalhado.
 */
export interface IngestJob {
  readonly tenantId: string;
  readonly connectionId: string;
  /** `events_raw.id`. E por ele que o fim do processamento e registrado. */
  readonly eventRawId: string;
  readonly event: CanonicalEvent;
}

export function parseIngestJob(data: unknown): IngestJob {
  if (typeof data !== 'object' || data === null) {
    throw new InvalidJobError(`Job da fila nao e um objeto: recebido ${describeType(data)}.`);
  }

  const job = data as Record<string, unknown>;
  const tenantId = requireId(job['tenantId'], 'tenantId');
  const connectionId = requireId(job['connectionId'], 'connectionId');
  const eventRawId = requireId(job['eventRawId'], 'eventRawId');
  const parsed = canonicalEventSchema.safeParse(job['event']);

  if (!parsed.success) {
    const detalhe = parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.') || '(raiz)'}: ${issue.message}`)
      .join('; ');

    throw new InvalidJobError(`Evento do job nao e canonico: ${detalhe}.`);
  }

  return { tenantId, connectionId, eventRawId, event: parsed.data };
}

/**
 * Identidade do evento sem validar o resto.
 *
 * Serve ao registro de falha: um job que quebrou justamente por ter formato inesperado
 * ainda pode carregar tenant e evento suficientes para gravar `events_raw.error`, e
 * abrir mao disso seria perder o unico rastro que o cliente ve na tela de conexoes.
 */
export function jobIdentity(
  data: unknown,
): { readonly tenantId: string; readonly eventRawId: string } | null {
  if (typeof data !== 'object' || data === null) {
    return null;
  }

  const job = data as Record<string, unknown>;
  const tenantId = job['tenantId'];
  const eventRawId = job['eventRawId'];

  if (typeof tenantId !== 'string' || typeof eventRawId !== 'string') {
    return null;
  }

  if (tenantId.length === 0 || eventRawId.length === 0) {
    return null;
  }

  return { tenantId, eventRawId };
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InvalidJobError(`Job da fila sem "${field}": recebido ${describeType(value)}.`);
  }

  return value;
}

function describeType(value: unknown): string {
  return value === null ? 'null' : typeof value;
}
