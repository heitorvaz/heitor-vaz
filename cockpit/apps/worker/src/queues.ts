import type { RedisOptions } from 'ioredis';
import { INTERNAL_ID } from '@cockpit/core/brand';

/**
 * Namespace das chaves no Redis. Vem do identificador tecnico interno, nunca da
 * marca (CLAUDE.md secao 3), porque renomear fila em producao e caro.
 *
 * O BullMQ recusa `:` dentro do nome da fila, entao o namespace entra pela opcao
 * `prefix` e as chaves ficam como `cockpit:ingest-events:...`.
 */
export const QUEUE_PREFIX = INTERNAL_ID;

export const QUEUE_NAMES = {
  /** Eventos crus recebidos pelo ingest, aguardando normalize > price > persist. */
  ingestEvents: 'ingest-events',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/**
 * Conexao Redis para o BullMQ.
 *
 * `maxRetriesPerRequest: null` e exigencia do BullMQ para workers: sem isso o
 * ioredis derruba comandos bloqueantes durante uma reconexao.
 */
export function redisConnection(env: NodeJS.ProcessEnv = process.env): RedisOptions & {
  url: string;
} {
  const url = env['REDIS_URL']?.trim();

  if (url === undefined || url.length === 0) {
    throw new Error(
      'REDIS_URL nao esta definida. Copie .env.example para .env na raiz do repositorio.',
    );
  }

  return { url, maxRetriesPerRequest: null };
}
