import { canonicalEventSchema, type CanonicalEvent } from '../event/schema';
import { type NormalizationIssue } from './errors';

/**
 * Normalizer generico HTTP.
 *
 * E a porta 1 da ingestao (ARCHITECTURE.md secao 3): qualquer coisa que consiga
 * fazer um POST e um agente conectavel. Como o corpo ja chega no formato canonico,
 * o trabalho aqui e desembrulhar o lote e validar, nao traduzir.
 *
 * Formatos aceitos no corpo:
 * - um evento unico
 * - um array de eventos
 * - `{ "events": [...] }`, que e como varias ferramentas embrulham lote
 */

/** Resultado por item, para o ingest montar a resposta 207 do lote. */
export type NormalizeItemResult =
  | { readonly ok: true; readonly index: number; readonly event: CanonicalEvent }
  | { readonly ok: false; readonly index: number; readonly issues: readonly NormalizationIssue[] };

export function unwrapBatch(raw: unknown): readonly unknown[] {
  if (Array.isArray(raw)) {
    return raw;
  }

  if (isRecord(raw) && Array.isArray(raw['events'])) {
    return raw['events'];
  }

  return [raw];
}

export function normalizeHttp(raw: unknown): readonly NormalizeItemResult[] {
  return unwrapBatch(raw).map((item, index) => {
    const parsed = canonicalEventSchema.safeParse(item);

    if (parsed.success) {
      return { ok: true, index, event: parsed.data };
    }

    return {
      ok: false,
      index,
      issues: parsed.error.issues.map((issue) => ({
        index,
        path: issue.path.join('.'),
        message: issue.message,
      })),
    };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
