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
  /** Tarefas periodicas: particao, retencao e leitura das instancias dos clientes. */
  maintenance: 'maintenance',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/**
 * Publicacao na fila de eventos.
 *
 * O ingest tem a sua propria implementacao desta mesma ideia
 * (`apps/ingest/src/queue.ts`). Aqui existe porque o connector de pull publica **na mesma
 * fila** sem passar pelo ingest: a instancia do cliente nao faz POST nenhum, e o worker e
 * quem vai buscar (ARCHITECTURE.md secao 3, porta 2). O formato do job e identico, entao o
 * consumidor nao sabe nem precisa saber por qual porta o evento entrou.
 */
export interface QueueJob {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly eventRawId: string;
  /** Evento canonico ja submetido ao modo de payload do tenant. */
  readonly event: unknown;
}

export interface QueuePublisher {
  publish(jobs: readonly QueueJob[]): Promise<void>;
}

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
