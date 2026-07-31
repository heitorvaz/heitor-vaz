export { createConnection, createDb } from './client';
export type { Db, DbClientOptions } from './client';
export { requireDatabaseUrl } from './env';
export * as schema from './schema/index';

export { APP_DB_ROLE, withTenantContext, withUserSession } from './context';
export type { TenantContext } from './context';

export { listAuditLog, writeAuditLog } from './repositories/audit';
export type { AuditActorType, AuditEntry } from './repositories/audit';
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
  INGEST_DB_ROLE,
  createIngestKey,
  findIngestKeyByPrefix,
  recordEvents,
  touchIngestKey,
  upsertAgents,
  withServiceRole,
} from './repositories/ingest';
export type {
  DiscoveredAgent,
  IngestKeyRow,
  RecordEventInput,
  RecordedEvent,
} from './repositories/ingest';
