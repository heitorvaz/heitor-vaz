import { type CanonicalEvent } from '../event/schema';
import { NormalizationError, UnknownConnectorError, type NormalizationIssue } from './errors';
import { normalizeHttp, type NormalizeItemResult } from './http';

/**
 * Normalizacao: qualquer formato de origem vira evento canonico.
 *
 * Cada conector registra o seu normalizer aqui. O generico HTTP e o unico do PR 2;
 * o de pull do n8n entra no PR 6, sem precisar tocar neste arquivo.
 */

export type Normalizer = (raw: unknown) => readonly NormalizeItemResult[];

const normalizers = new Map<string, Normalizer>([['http', normalizeHttp]]);

/** Registra um normalizer de conector. Sobrescreve o anterior de mesmo tipo. */
export function registerNormalizer(connectorType: string, normalizer: Normalizer): void {
  normalizers.set(connectorType, normalizer);
}

export function hasNormalizer(connectorType: string): boolean {
  return normalizers.has(connectorType);
}

/**
 * Normaliza sem lancar, devolvendo o resultado item a item.
 *
 * E o que o ingest usa para responder 207 num lote parcialmente invalido, aceitando
 * o que deu certo e explicando o que nao deu.
 */
export function safeNormalize(raw: unknown, connectorType: string): readonly NormalizeItemResult[] {
  const normalizer = normalizers.get(connectorType);

  if (normalizer === undefined) {
    throw new UnknownConnectorError(connectorType);
  }

  return normalizer(raw);
}

/**
 * Normaliza um payload cru para eventos canonicos.
 *
 * Lanca `NormalizationError` se qualquer item do lote for invalido. Nada de descartar
 * evento em silencio: o detalhe por item vem junto do erro.
 */
export function normalize(raw: unknown, connectorType: string): CanonicalEvent[] {
  const results = safeNormalize(raw, connectorType);
  const issues: NormalizationIssue[] = [];
  const events: CanonicalEvent[] = [];

  for (const result of results) {
    if (result.ok) {
      events.push(result.event);
    } else {
      issues.push(...result.issues);
    }
  }

  if (issues.length > 0) {
    const total = results.length;
    const rejected = total - events.length;
    throw new NormalizationError(
      `${rejected} de ${total} evento(s) invalido(s) para o conector "${connectorType}".`,
      issues,
    );
  }

  return events;
}

export { NormalizationError, UnknownConnectorError };
export type { NormalizationIssue, NormalizeItemResult };
export { normalizeHttp, unwrapBatch } from './http';
