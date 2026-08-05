/**
 * Jobs periodicos do worker.
 *
 * Nenhum deles consome a fila de eventos: sao tarefas agendadas. Superficie publica do
 * modulo, no mesmo padrao de `src/pipeline/index.ts`.
 *
 * ATENCAO: dos cinco, apenas `pollN8nConnections` e agendado por `src/index.ts` (ver
 * `schedule.ts`). Os tres de manutencao continuam sem agendamento: quem cria a particao
 * do mes seguinte e o `cron.schedule` da secao 5 do PARTITIONING.md, e onde ele nao
 * estiver ligado a folga de dois meses da migration `0007` e todo o prazo que existe
 * antes de o evento comecar a cair na particao default.
 *
 * O sincronismo do catalogo de precos segue o mesmo padrao e tem, alem disso, um ponto
 * de entrada executavel em `run-model-pricing-sync.ts`, para um agendador externo poder
 * chama-lo uma vez por dia sem que o worker precise carregar um agendador proprio.
 */

export {
  MAX_PARTITION_MONTHS_AHEAD,
  PARTITION_MONTHS_AHEAD,
  ensureTelemetryPartitions,
} from './ensure-partitions';
export type { EnsureTelemetryPartitionsResult } from './ensure-partitions';
export {
  formatDefaultPartitionAlert,
  inspectDefaultPartitions,
  monitorDefaultPartitions,
} from './default-partition';
export type {
  DefaultPartitionBucket,
  DefaultPartitionReport,
  MonitorDefaultPartitionsOptions,
  PartitionedTable,
} from './default-partition';
export {
  DEFAULT_MODEL_PRICING_SOURCE_URL,
  MAX_REPRICINGS_PER_RUN,
  SOURCE_TIMEOUT_MS,
  TOKEN_PRICED_MODES,
  parseLiteLlmCatalog,
  resolveSourceUrl,
  syncModelPricingCatalog,
} from './model-pricing-sync';
export type {
  ChangedModelPrice,
  ConflictedModelPrice,
  ModelPricingSyncDeps,
  ModelPricingSyncOptions,
  ModelPricingSyncResult,
  ParsedModelPrice,
  ParsedPriceSource,
  SkipReason,
  SkippedModel,
} from './model-pricing-sync';
export {
  RETENTION_SWEEP_DAYS,
  createTenantRetentionTargets,
  expiredDayPrefixes,
  purgeExpiredPayloads,
} from './retention';
export type {
  ExpiredDayPrefixesInput,
  PayloadRetentionDeps,
  PayloadRetentionOptions,
  PayloadRetentionResult,
  PurgeFailure,
  RetentionTarget,
  RetentionTargetSource,
  TenantPurgeResult,
} from './retention';
export {
  N8N_POLL_INTERVAL_MS,
  N8N_POLL_JOB_NAME,
  N8nPollConfigurationError,
  describeConnectionFailure,
  pollN8nConnections,
} from './n8n-poll';
export type {
  N8nClientInput,
  N8nConnectionPollResult,
  N8nPollDeps,
  N8nPollFailure,
  N8nPollOptions,
  N8nPollResult,
} from './n8n-poll';
export { MAINTENANCE_CONCURRENCY, SCHEDULED_JOBS } from './schedule';
export type { ScheduledJob } from './schedule';
