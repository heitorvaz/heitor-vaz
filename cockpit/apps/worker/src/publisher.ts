import { Queue } from 'bullmq';
import type IORedis from 'ioredis';
import { QUEUE_NAMES, QUEUE_PREFIX, type QueueJob, type QueuePublisher } from './queues';

/**
 * Publicador na fila de eventos, do lado do worker.
 *
 * Igual ao do ingest em opcoes e em semantica, e isso e requisito e nao coincidencia: o
 * connector de pull entrega na mesma fila, com o mesmo `jobId`, o mesmo numero de
 * tentativas e o mesmo backoff. Um evento que chegou pela porta 2 nao pode se comportar
 * diferente de um que chegou pela porta 1 depois de entrar na fila.
 *
 * `jobId` e o `events_raw.id`, que ja e unico e ja e a unidade de reprocessamento: o
 * mesmo evento nunca vira dois jobs (CLAUDE.md secao 4, regra 6).
 */
export function createIngestQueuePublisher(
  connection: IORedis,
): QueuePublisher & { close(): Promise<void> } {
  const queue = new Queue(QUEUE_NAMES.ingestEvents, { connection, prefix: QUEUE_PREFIX });

  return {
    async publish(jobs: readonly QueueJob[]): Promise<void> {
      await queue.addBulk(
        jobs.map((job) => ({
          name: 'event',
          data: job,
          opts: {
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
    },
  };
}

/**
 * Publicador que apenas acumula, para teste.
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
