import type { Sql } from 'postgres';
import type { RateLimiter } from './rate-limit';
import { VerifiedKeyCache } from './auth/verified-key-cache';
import type { PayloadModeCache } from './payload-mode';

/**
 * Dependencias injetadas na aplicacao.
 *
 * Tudo o que fala com o mundo entra por aqui, para que o teste de contrato consiga
 * montar o app inteiro sem Redis e sem BullMQ, mas com Postgres de verdade, que e onde
 * a idempotencia realmente e provada.
 */

export interface QueuePublisher {
  /** Enfileira eventos ja normalizados. Deve resolver rapido: esta no caminho dos 100 ms. */
  publish(jobs: readonly QueueJob[]): Promise<void>;
}

export interface QueueJob {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly eventRawId: string;
  /**
   * Evento canonico ja submetido ao modo de payload do tenant. Nunca vai para coluna do
   * Postgres, e no modo `none` chega aqui sem o bloco `payload`.
   */
  readonly event: unknown;
}

export interface IngestDeps {
  readonly sql: Sql;
  readonly queue: QueuePublisher;
  readonly rateLimiter: RateLimiter;
  readonly keyCache: VerifiedKeyCache;
  readonly payloadModeCache: PayloadModeCache;
  /** Instante de referencia, injetavel para testar a janela de replay. */
  readonly now?: () => number;
}

export function createKeyCache(): VerifiedKeyCache {
  return new VerifiedKeyCache();
}
