import { UnrecoverableError, Worker, type Job } from 'bullmq';
import IORedis from 'ioredis';
import { createConnection } from '@cockpit/db';
import { QUEUE_NAMES, QUEUE_PREFIX, redisConnection } from './queues';
import { createFilesystemPayloadStorage } from './storage/filesystem';
import {
  createEventProcessor,
  createPricingCatalogCache,
  createTenantConfigCache,
  describeFailure,
  isFatalFailure,
  jobIdentity,
  payloadRefCodec,
  recordEventFailure,
  shouldRecordFailure,
} from './pipeline/index';

/**
 * Consumidor da fila de eventos.
 *
 * O processo e so a fiacao: quem sabe processar um evento e `src/pipeline`. Aqui ficam a
 * conexao com Redis e Postgres, a escolha do armazenamento de payload e a politica de
 * falha, que e a parte que o pipeline nao consegue decidir sozinho porque depende do
 * numero de tentativas que a fila concede.
 */

/**
 * Armazenamento de payload.
 *
 * Disco local enquanto nao houver credencial de R2 (ver `storage/port.ts`). A escolha
 * aparece no log de partida de proposito: rodar com armazenamento local sem saber disso
 * seria descobrir na hora errada que o payload nao esta replicado.
 */
const PAYLOAD_ROOT_DIR = process.env['PAYLOAD_ROOT_DIR']?.trim() || '.data/payloads';

/** Eventos processados em paralelo por processo. */
const CONCURRENCY = 8;

const { url, ...options } = redisConnection();
const connection = new IORedis(url, options);
const sql = createConnection({ max: CONCURRENCY + 2 });

const storage = createFilesystemPayloadStorage({
  rootDir: PAYLOAD_ROOT_DIR,
  refCodec: payloadRefCodec,
});

const processor = createEventProcessor({
  sql,
  storage,
  catalog: createPricingCatalogCache(sql),
  tenantConfig: createTenantConfigCache(sql),
});

const worker = new Worker(
  QUEUE_NAMES.ingestEvents,
  async (job) => {
    try {
      const result = await processor.process(job.data);

      // O retorno fica gravado no job concluido, entao ele leva so o essencial para
      // investigar depois: nada de payload e nada de dado pessoal.
      return {
        runId: result.runId,
        spans: result.spans,
        pricingSource: result.pricingSource,
        payloadMode: result.payloadMode,
      };
    } catch (error) {
      // Job malformado, relogio adiantado na origem e evento inexistente nao melhoram na
      // quinta tentativa. `UnrecoverableError` interrompe o backoff e leva direto para o
      // registro de falha, que acontece no ouvinte abaixo.
      if (isFatalFailure(error)) {
        throw new UnrecoverableError(describeFailure(error));
      }

      throw error;
    }
  },
  { connection, prefix: QUEUE_PREFIX, concurrency: CONCURRENCY },
);

worker.on('ready', () => {
  console.warn(`worker ouvindo a fila "${QUEUE_PREFIX}:${QUEUE_NAMES.ingestEvents}"`);
  console.warn(`payload em disco local: ${PAYLOAD_ROOT_DIR}. R2 entra quando houver credencial.`);
});

worker.on('failed', (job, error) => {
  void handleFailure(job, error);
});

worker.on('error', (error) => {
  console.error('worker falhou:', error.message);
});

/**
 * Ultima parada de um job que falhou.
 *
 * So grava quando nao ha mais tentativa pela frente, senao o cliente veria erro em um
 * evento que a proxima tentativa resolve. Sem tenant e sem id do evento nao ha onde
 * gravar, e ai resta o log: e o unico caso em que a falha nao chega ao banco, e ele
 * significa que o job nem parecia com o que o ingest publica.
 */
async function handleFailure(job: Job | undefined, error: Error): Promise<void> {
  const message = describeFailure(error);

  if (job === undefined) {
    console.error(`job desconhecido falhou: ${message}`);
    return;
  }

  const attemptsMade = job.attemptsMade;
  const maxAttempts = job.opts.attempts ?? 1;

  if (!shouldRecordFailure({ attemptsMade, maxAttempts, error })) {
    console.warn(`job ${job.id} falhou (tentativa ${attemptsMade}/${maxAttempts}): ${message}`);
    return;
  }

  const identity = jobIdentity(job.data);

  if (identity === null) {
    console.error(`job ${job.id} falhou sem identidade de evento: ${message}`);
    return;
  }

  try {
    const recorded = await recordEventFailure(sql, {
      tenantId: identity.tenantId,
      eventRawId: identity.eventRawId,
      message,
    });

    if (!recorded) {
      console.error(`evento ${identity.eventRawId} nao encontrado para registrar: ${message}`);
      return;
    }

    console.error(`evento ${identity.eventRawId} marcado com erro: ${message}`);
  } catch (failure) {
    console.error(
      `nao foi possivel gravar events_raw.error de ${identity.eventRawId}: ${describeFailure(failure)}`,
    );
  }
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void worker
      .close()
      .then(() => connection.quit())
      .then(() => sql.end({ timeout: 5 }))
      .then(() => process.exit(0));
  });
}
