import { sql } from 'drizzle-orm';
import { index, pgTable, text, timestamp, uniqueIndex, uuid, boolean } from 'drizzle-orm/pg-core';
import { connections } from './agents';
import { tenants, users } from './tenancy';

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Chaves de ingestao (ARCHITECTURE.md secao 8).
 *
 * A chave em si nunca e persistida: guardamos apenas o hash Argon2 e um prefixo
 * curto, que serve para identificar a chave na UI e para achar o candidato no banco
 * sem varrer a tabela (CLAUDE.md secao 4, regra 7).
 *
 * O prefixo publico (`sk_live_` ou `sk_test_`) nao carrega marca, por decisao de
 * CLAUDE.md secao 3.
 */
export const ingestKeys = pgTable(
  'ingest_keys',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    /** Trecho identificavel da chave, do tipo `sk_live_a1b2c3d4`. Nao e segredo. */
    keyPrefix: text('key_prefix').notNull(),
    /** Hash Argon2id da chave completa. */
    keyHash: text('key_hash').notNull(),
    /**
     * Ponteiro para o segredo de HMAC no cofre. Nulo enquanto o segredo for derivado
     * da propria chave por HKDF, que e o comportamento do PR 4. O cofre entra no PR 10.
     */
    hmacSecretRef: text('hmac_secret_ref'),
    scopes: text('scopes')
      .array()
      .notNull()
      .default(sql`ARRAY['events:write']::text[]`),
    lastUsedAt: timestamptz('last_used_at'),
    revokedAt: timestamptz('revoked_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamptz('created_at')
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    uniqueIndex('ingest_keys_prefix_key').on(table.keyPrefix),
    index('ingest_keys_tenant_idx').on(table.tenantId),
    index('ingest_keys_connection_idx').on(table.connectionId),
  ],
);

/**
 * Recebimento bruto, usado para idempotencia (CLAUDE.md secao 4, regra 6).
 *
 * `payload_ref` e um ponteiro para object storage e nasce nulo: o ingest nao sobe
 * payload, quem faz isso e o worker no PR 5. Em nenhum momento o conteudo bruto entra
 * em coluna do Postgres (regra 3).
 */
export const eventsRaw = pgTable(
  'events_raw',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => connections.id, { onDelete: 'cascade' }),
    /** `event_id` que o cliente mandou. E a chave da idempotencia. */
    externalEventId: text('external_event_id').notNull(),
    eventType: text('event_type').notNull(),
    agentKey: text('agent_key'),
    receivedAt: timestamptz('received_at')
      .notNull()
      .default(sql`now()`),
    payloadRef: text('payload_ref'),
    signatureOk: boolean('signature_ok').notNull().default(false),
    processedAt: timestamptz('processed_at'),
    error: text('error'),
  },
  (table) => [
    // A garantia de idempotencia exigida pela spec.
    uniqueIndex('events_raw_connection_event_key').on(table.connectionId, table.externalEventId),
    index('events_raw_tenant_received_idx').on(table.tenantId, table.receivedAt),
    index('events_raw_unprocessed_idx')
      .on(table.receivedAt)
      .where(sql`${table.processedAt} is null`),
  ],
);
