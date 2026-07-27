import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import { QUEUE_NAMES, QUEUE_PREFIX, redisConnection } from './queues';

/**
 * Consumidores de fila.
 *
 * PR 1 sobe o processo conectado ao Redis, sem nenhum handler de dominio. O
 * pipeline normalize > price > persist > rollup e o PR 5.
 */

const { url, ...options } = redisConnection();
const connection = new IORedis(url, options);

const worker = new Worker(
  QUEUE_NAMES.ingestEvents,
  async (job) => {
    console.warn(`Job ${job.id} recebido. Nenhum handler registrado ainda (chega no PR 5).`);
  },
  { connection, prefix: QUEUE_PREFIX },
);

worker.on('ready', () => {
  console.warn(`worker ouvindo a fila "${QUEUE_PREFIX}:${QUEUE_NAMES.ingestEvents}"`);
});

worker.on('error', (error) => {
  console.error('worker falhou:', error.message);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void worker
      .close()
      .then(() => connection.quit())
      .then(() => process.exit(0));
  });
}
