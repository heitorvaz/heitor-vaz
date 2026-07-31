import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { INTERNAL_ID } from '@cockpit/core/brand';
import type { QueueJob, QueuePublisher } from './deps';

/**
 * Publicacao na fila.
 *
 * Nomes iguais aos do worker (`apps/worker/src/queues.ts`): namespace vem do
 * identificador tecnico interno, nunca da marca, e o BullMQ recusa `:` dentro do nome
 * da fila, entao o namespace entra pela opcao `prefix`.
 */

export const QUEUE_PREFIX = INTERNAL_ID;
export const INGEST_EVENTS_QUEUE = 'ingest-events';

export function createQueuePublisher(
  redisUrl: string,
): QueuePublisher & { close(): Promise<void> } {
  const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue(INGEST_EVENTS_QUEUE, { connection, prefix: QUEUE_PREFIX });

  return {
    async publish(jobs: readonly QueueJob[]): Promise<void> {
      await queue.addBulk(
        jobs.map((job) => ({
          name: 'event',
          data: job,
          opts: {
            // Idempotencia tambem na fila: o mesmo `events_raw.id` nunca vira dois jobs.
            jobId: job.eventRawId,
            attempts: 5,
            backoff: { type: 'exponential' as const, delay: 1_000 },
            removeOnComplete: 1_000,
            removeOnFail: 5_000,
          },
        })),
      );
    },

    async close(): Promise<void> {
      await queue.close();
      await connection.quit();
    },
  };
}

/**
 * Publicador que apenas acumula, para teste e para desenvolvimento sem Redis.
 *
 * Nao e mock silencioso: quem usa sabe que os jobs ficam so na memoria, e a suite
 * inspeciona o que foi publicado.
 */
export function createInMemoryQueuePublisher(): QueuePublisher & {
  readonly published: QueueJob[];
} {
  const published: QueueJob[] = [];

  return {
    published,
    publish(jobs: readonly QueueJob[]): Promise<void> {
      published.push(...jobs);
      return Promise.resolve();
    },
  };
}
