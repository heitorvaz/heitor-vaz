export { createConnection, createDb } from './client';
export type { Db, DbClientOptions } from './client';
export { requireDatabaseUrl } from './env';
export * as schema from './schema/index';

export { APP_DB_ROLE, withTenantContext, withUserSession } from './context';
export type { TenantContext } from './context';

export { listAuditLog, writeAuditLog, writeSystemAuditLog } from './repositories/audit';
export type { AuditActorType, AuditEntry, SystemAuditEntry } from './repositories/audit';
export {
  POLLABLE_STATUSES,
  findConnection,
  listConnectionsByConnector,
  markConnectionActive,
  markConnectionError,
  saveConnectionConfig,
} from './repositories/connections';
export type {
  ConnectionRow,
  ConnectionStatus,
  ConnectionStatusInput,
  SaveConnectionConfigInput,
} from './repositories/connections';
export { findAgentByKey, listAgents, listUserTeamIds } from './repositories/agents';
export type { AgentRow } from './repositories/agents';
export {
  MaxAdminsReachedError,
  acceptInvite,
  changeRole,
  inviteMember,
  listMembershipsForUser,
} from './repositories/memberships';
export type { MembershipRow } from './repositories/memberships';
export {
  NotStartuStaffError,
  startImpersonation,
  stopImpersonation,
} from './repositories/impersonation';
export type { StartImpersonationInput } from './repositories/impersonation';
export {
  assertStartuStaff,
  createModelPrice,
  findStartuStaffFlag,
  findTenantName,
  inviteFirstAdmin,
  listConsoleTenants,
  listModelPricing,
  listParsingErrors,
  listUnpricedModels,
  provisionTenant,
  withConsoleSession,
} from './repositories/console';
export type {
  ConsoleContext,
  ConsolePeriodInput,
  ConsoleTenantRow,
  ConsoleTenantTotals,
  ConsoleTenantsView,
  CreateModelPriceInput,
  FirstAdminOutcome,
  ModelPriceRow,
  ParsingErrorRow,
  ProvisionTenantInput,
  ProvisionedTenant,
  UnpricedModelRow,
  UnpricedQueue,
} from './repositories/console';
export {
  INGEST_DB_ROLE,
  createIngestKey,
  findIngestKeyByPrefix,
  recordEvents,
  touchIngestKey,
  upsertAgents,
  withServiceRole,
  withServiceRoleTransaction,
} from './repositories/ingest';
export type {
  DiscoveredAgent,
  IngestKeyRow,
  RecordEventInput,
  RecordedEvent,
} from './repositories/ingest';
export {
  DEFAULT_PAYLOAD_MODE,
  PAYLOAD_MODE_SETTING,
  findTenantPayloadMode,
} from './repositories/tenants';
export {
  COST_COMPARISON_MONTHS,
  MAX_COST_COMPARISON_MONTHS,
  comparisonStart,
  getCostBreakdown,
} from './repositories/costs';
export type {
  CostAgentRow,
  CostBreakdown,
  CostBreakdownInput,
  CostModelRow,
  CostMonthRow,
  CostProviderRow,
} from './repositories/costs';
export {
  findOpenModelPrice,
  syncModelPrice,
  writeModelPriceVersion,
} from './repositories/pricing-catalog';
export type {
  ModelPriceActor,
  ModelPriceOrigin,
  ModelPriceSyncOutcome,
  ModelPriceVersionInput,
  ModelPriceVersionRow,
} from './repositories/pricing-catalog';
export {
  RUN_LOOKUP_WINDOW_DAYS,
  getAgentDetail,
  getOverview,
  getRunDetail,
  listPortalAgents,
  listRuns,
} from './repositories/portal';
export type {
  AgentDetail,
  AgentRanking,
  CostAggregate,
  DailyPoint,
  ErrorSignatureRow,
  LatencyBucket,
  ListRunsInput,
  ModelBreakdownRow,
  OverviewData,
  OverviewTotals,
  PeriodInput,
  PortalAgentRow,
  RunDetail,
  RunListItem,
  RunPage,
  SpanRow,
} from './repositories/portal';
export {
  RUN_RESOLVE_WINDOW_DAYS,
  markEventProcessed,
  upsertAgentMetricsDaily,
  upsertRun,
  upsertSpans,
} from './repositories/telemetry';
export type {
  AgentMetricsDailyRow,
  MarkEventProcessedInput,
  SpanInput,
  UpsertSpansInput,
  UpsertAgentMetricsDailyInput,
  UpsertRunInput,
  UpsertedRun,
} from './repositories/telemetry';
