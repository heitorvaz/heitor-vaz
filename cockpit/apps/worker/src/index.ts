import { Queue, UnrecoverableError, Worker, type Job } from 'bullmq';
import IORedis from 'ioredis';
import { createConnection } from '@cockpit/db';
import { QUEUE_NAMES, QUEUE_PREFIX, redisConnection } from './queues';
import { createIngestQueuePublisher } from './publisher';
import {
  MAINTENANCE_CONCURRENCY,
  SCHEDULED_JOBS,
  N8N_POLL_JOB_NAME,
  pollN8nConnections,
} from './jobs/index';
import { createFilesystemCredentialVault } from './vault/filesystem';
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

/**
 * Cofre de credenciais do cliente.
 *
 * Arquivo local fora do banco de aplicacao, pelo mesmo raciocinio do payload: o segredo
 * ja sai do Postgres agora (CLAUDE.md secao 4, regra 7), e a criptografia envelope com
 * chave por tenant troca so a implementacao da porta no PR 10 (ver `vault/port.ts`).
 */
const VAULT_ROOT_DIR = process.env['VAULT_ROOT_DIR']?.trim() || '.data/vault';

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
 * Fila de tarefas periodicas.
 *
 * Separada da fila de eventos porque as duas tem perfil oposto: a de eventos e curta e
 * paralela, a de manutencao e longa e serial. Um poll que demore nao pode ocupar as oito
 * vagas que existem para processar telemetria.
 */
const maintenanceQueue = new Queue(QUEUE_NAMES.maintenance, { connection, prefix: QUEUE_PREFIX });
const publisher = createIngestQueuePublisher(connection);
const vault = createFilesystemCredentialVault({ rootDir: VAULT_ROOT_DIR });

const maintenanceWorker = new Worker(
  QUEUE_NAMES.maintenance,
  async (job) => {
    if (job.name !== N8N_POLL_JOB_NAME) {
      // Job desconhecido nao e erro recuperavel: ele veio de uma versao diferente do
      // codigo ou de um agendamento antigo que ficou no Redis.
      throw new UnrecoverableError(`job de manutencao desconhecido: ${job.name}`);
    }

    const result = await pollN8nConnections({ sql, queue: publisher, vault });

    return {
      connections: result.connections.length,
      enqueued: result.enqueued,
      failures: result.failures.length,
    };
  },
  { connection, prefix: QUEUE_PREFIX, concurrency: MAINTENANCE_CONCURRENCY },
);

maintenanceWorker.on('error', (error) => {
  console.error('worker de manutencao falhou:', error.message);
});

/**
 * Agendamento repetivel.
 *
 * `upsertJobScheduler` e idempotente pela chave, entao subir varias replicas do worker
 * nao cria varios agendamentos, e mudar o intervalo no codigo reconfigura o existente em
 * vez de acumular um segundo.
 */
async function scheduleJobs(): Promise<void> {
  for (const scheduled of SCHEDULED_JOBS) {
    await maintenanceQueue.upsertJobScheduler(
      scheduled.key,
      { every: scheduled.everyMs },
      { name: scheduled.jobName, opts: { removeOnComplete: 100, removeOnFail: 500 } },
    );

    console.warn(
      `job "${scheduled.jobName}" agendado a cada ${Math.round(scheduled.everyMs / 1000)}s`,
    );
  }

  console.warn(`cofre de credenciais em disco local: ${VAULT_ROOT_DIR}.`);
}

void scheduleJobs().catch((error: unknown) => {
  console.error(
    'nao foi possivel agendar as tarefas periodicas:',
    error instanceof Error ? error.message : String(error),
  );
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
    void Promise.all([worker.close(), maintenanceWorker.close()])
      .then(() => Promise.all([publisher.close(), maintenanceQueue.close()]))
      .then(() => connection.quit())
      .then(() => sql.end({ timeout: 5 }))
      .then(() => process.exit(0));
  });
}
