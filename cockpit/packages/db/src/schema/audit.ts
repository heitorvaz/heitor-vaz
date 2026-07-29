import { sql } from 'drizzle-orm';
import { index, inet, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { auditActorType } from './enums';
import { tenants } from './tenancy';

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Log imutavel de toda acao mutante (CLAUDE.md secao 4, regra 4).
 *
 * `tenant_id` e nulo apenas em acao cross-tenant da StartU que ainda nao tem alvo,
 * como o provisionamento de um tenant novo. Impersonation sempre grava o tenant alvo.
 *
 * A imutabilidade e garantida por trigger, nao por convencao: update e delete sao
 * bloqueados no banco.
 */
export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'set null' }),
    actorType: auditActorType('actor_type').notNull(),
    actorId: uuid('actor_id'),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    before: jsonb('before'),
    after: jsonb('after'),
    ip: inet('ip'),
    at: timestamptz('at')
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    index('audit_log_tenant_at_idx').on(table.tenantId, table.at),
    index('audit_log_actor_idx').on(table.actorId),
  ],
);
