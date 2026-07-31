import type { Redis } from 'ioredis';
import { INTERNAL_ID } from '@cockpit/core/brand';

/**
 * Rate limit por chave (ARCHITECTURE.md secao 8).
 *
 * Janela fixa em Redis, contada com um `INCR` mais `PEXPIRE` na primeira ocorrencia.
 * Duas chamadas em pipeline, submilissegundo, o que cabe no orcamento de 100 ms.
 *
 * Janela fixa tem a borda conhecida, em que o cliente pode emitir ate o dobro da
 * cota na virada. Para proteger o ingest de rajada isso basta, e o custo de manter
 * um sliding window por chave nao se paga nesta fase.
 */

export interface RateLimitOptions {
  readonly limit: number;
  readonly windowMs: number;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly limit: number;
  /** Segundos ate a janela virar, para o header `Retry-After`. */
  readonly retryAfterSeconds: number;
}

export const DEFAULT_RATE_LIMIT: RateLimitOptions = {
  limit: 600,
  windowMs: 60_000,
};

export interface RateLimiter {
  consume(identifier: string, cost?: number): Promise<RateLimitResult>;
}

export function createRedisRateLimiter(
  redis: Redis,
  options: RateLimitOptions = DEFAULT_RATE_LIMIT,
): RateLimiter {
  return {
    async consume(identifier: string, cost = 1): Promise<RateLimitResult> {
      const window = Math.floor(Date.now() / options.windowMs);
      const redisKey = `${INTERNAL_ID}:ratelimit:${identifier}:${window}`;

      const results = await redis
        .multi()
        .incrby(redisKey, cost)
        .pexpire(redisKey, options.windowMs, 'NX')
        .exec();

      const used = Number(results?.[0]?.[1] ?? cost);
      const allowed = used <= options.limit;

      return {
        allowed,
        remaining: Math.max(0, options.limit - used),
        limit: options.limit,
        retryAfterSeconds: Math.ceil((options.windowMs - (Date.now() % options.windowMs)) / 1000),
      };
    },
  };
}

/**
 * Limitador em memoria, para desenvolvimento local e teste.
 *
 * Nao serve para producao com mais de uma instancia: cada processo teria a propria
 * contagem. Fica explicito aqui para ninguem cair nisso por engano.
 */
export function createInMemoryRateLimiter(
  options: RateLimitOptions = DEFAULT_RATE_LIMIT,
): RateLimiter {
  const counters = new Map<string, number>();

  return {
    consume(identifier: string, cost = 1): Promise<RateLimitResult> {
      const window = Math.floor(Date.now() / options.windowMs);
      const counterKey = `${identifier}:${window}`;
      const used = (counters.get(counterKey) ?? 0) + cost;

      counters.set(counterKey, used);

      // Limpeza preguicosa: janelas antigas somem quando a chave muda.
      for (const key of counters.keys()) {
        if (!key.endsWith(`:${window}`)) {
          counters.delete(key);
        }
      }

      return Promise.resolve({
        allowed: used <= options.limit,
        remaining: Math.max(0, options.limit - used),
        limit: options.limit,
        retryAfterSeconds: Math.ceil((options.windowMs - (Date.now() % options.windowMs)) / 1000),
      });
    },
  };
}
