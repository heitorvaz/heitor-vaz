/**
 * Pipeline de processamento de evento.
 *
 * Superficie publica do modulo: `src/index.ts` monta as pecas e o resto do worker so
 * conhece este barril.
 */

export {
  ClockSkewError,
  InvalidJobError,
  PipelineFatalError,
  UnknownAgentError,
  UnknownEventError,
} from './errors';
export { jobIdentity, parseIngestJob } from './job';
export type { IngestJob } from './job';
export {
  MAX_FUTURE_SKEW_MS,
  assertPlausibleStartedAt,
  buildRunUpsert,
  buildSpans,
  deriveStartedAt,
  runRefOf,
  stepsOfEvent,
  usageOfEvent,
} from './run';
export type { BuildRunUpsertInput, BuildSpansInput } from './run';
export { PRICING_CATALOG_TTL_MS, createPricingCatalogCache, loadPricingCatalog } from './catalog';
export type { PricingCatalogSource } from './catalog';
export { TENANT_CONFIG_TTL_MS, createTenantConfigCache, loadTenantConfig } from './tenant-config';
export type { TenantConfig, TenantConfigSource } from './tenant-config';
export { payloadRefCodec } from './ref-codec';
export { writePayloads } from './payload';
export type { PayloadRefs, WritePayloadsInput } from './payload';
export {
  MAX_ERROR_MESSAGE_LENGTH,
  describeFailure,
  isFatalFailure,
  recordEventFailure,
  shouldRecordFailure,
} from './failure';
export type { FailureContext, RecordEventFailureInput } from './failure';
export { createEventProcessor } from './process';
export type { EventProcessor, EventProcessorDeps, ProcessedEvent } from './process';
