/**
 * Jobs de manutencao da telemetria.
 *
 * Nenhum deles consome a fila de eventos: sao tarefas periodicas. Superficie publica do
 * modulo, no mesmo padrao de `src/pipeline/index.ts`.
 *
 * ATENCAO: `src/index.ts` ainda **nao** agenda nenhum dos tres. Enquanto a fiacao nao
 * existir, quem cria a particao do mes seguinte e o `cron.schedule` da secao 5 do
 * PARTITIONING.md, e onde ele nao estiver ligado a folga de dois meses da migration
 * `0007` e todo o prazo que existe antes de o evento comecar a cair na particao default.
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
