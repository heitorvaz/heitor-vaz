import { sql } from 'drizzle-orm';
import {
  check,
  customType,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { agentAccessLevel, agentPlatform, agentStatus, connectionStatus } from './enums';
import { teams, tenants, users } from './tenancy';

const citext = customType<{ data: string }>({ dataType: () => 'citext' });
const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * `connections` e `agents` nao estao na lista de tabelas do PR 3 no backlog, mas o
 * criterio de aceite pede um teste provando que member nao enxerga agente sem
 * `agent_access`. Sem estas duas tabelas esse teste nao tem sujeito, e `agent_access`
 * ficaria com chave estrangeira apontando para o nada.
 *
 * Ficam aqui apenas com as colunas de identidade e escopo. Telemetria, ingestao e
 * controle continuam nos PRs 4, 5 e 10.
 */
export const connections = pgTable(
  'connections',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    connectorType: text('connector_type').notNull(),
    name: text('name').notNull(),
    status: connectionStatus('status').notNull().default('pending'),
    config: jsonb('config')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /**
     * Ponteiro para o cofre, nunca o segredo em si (CLAUDE.md secao 4, regra 7). O
     * cofre com criptografia envelope entra no PR 10.
     */
    credentialsRef: text('credentials_ref'),
    lastEventAt: timestamptz('last_event_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamptz('created_at')
      .notNull()
      .default(sql`now()`),
  },
  (table) => [index('connections_tenant_idx').on(table.tenantId)],
);

export const agents = pgTable(
  'agents',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id').references(() => connections.id, { onDelete: 'set null' }),
    externalId: text('external_id'),
    /** Chave estavel vinda da telemetria. Unica dentro do tenant. */
    key: citext('key').notNull(),
    name: text('name'),
    description: text('description'),
    category: text('category'),
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    status: agentStatus('status').notNull().default('discovered'),
    platform: agentPlatform('platform').notNull(),
    metadata: jsonb('metadata')
      .notNull()
      .default(sql`'{}'::jsonb`),
    firstSeenAt: timestamptz('first_seen_at'),
    lastSeenAt: timestamptz('last_seen_at'),
  },
  (table) => [
    uniqueIndex('agents_tenant_key_key').on(table.tenantId, table.key),
    index('agents_tenant_idx').on(table.tenantId),
    index('agents_owner_idx').on(table.ownerUserId),
  ],
);

/**
 * Acesso explicito de um usuario ou de um time a um agente.
 *
 * A visibilidade de member resolve por uniao de tres origens (ARCHITECTURE.md secao
 * 2.2): acesso direto, acesso por time e ownership do agente.
 */
export const agentAccess = pgTable(
  'agent_access',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    level: agentAccessLevel('level').notNull().default('view'),
    createdAt: timestamptz('created_at')
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    // Um vinculo e para usuario ou para time, nunca os dois e nunca nenhum.
    check(
      'agent_access_subject_exclusive',
      sql`num_nonnulls(${table.userId}, ${table.teamId}) = 1`,
    ),
    uniqueIndex('agent_access_agent_user_key')
      .on(table.agentId, table.userId)
      .where(sql`${table.userId} is not null`),
    uniqueIndex('agent_access_agent_team_key')
      .on(table.agentId, table.teamId)
      .where(sql`${table.teamId} is not null`),
    index('agent_access_user_idx').on(table.userId),
  ],
);
