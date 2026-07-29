import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { customType } from 'drizzle-orm/pg-core';
import { membershipRole, membershipStatus, tenantStatus } from './enums';

/** `citext` deixa slug e e-mail imunes a diferenca de caixa. */
const citext = customType<{ data: string }>({
  dataType: () => 'citext',
});

/** Datas sempre em UTC no banco (CLAUDE.md secao 7). */
const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const tenants = pgTable('tenants', {
  id: uuid('id')
    .primaryKey()
    .default(sql`gen_random_uuid()`),
  slug: citext('slug').notNull().unique(),
  name: text('name').notNull(),
  cnpj: text('cnpj'),
  plan: text('plan').notNull().default('consulting'),
  /**
   * Regra de negocio, nao estrutural: o cliente pede um admin so, mas o dia que pedir
   * dois nao pode exigir migration (ARCHITECTURE.md secao 2.2).
   */
  maxAdmins: integer('max_admins').notNull().default(1),
  status: tenantStatus('status').notNull().default('active'),
  settings: jsonb('settings')
    .notNull()
    .default(sql`'{}'::jsonb`),
  retentionDays: integer('retention_days').notNull().default(90),
  createdAt: timestamptz('created_at')
    .notNull()
    .default(sql`now()`),
});

export const users = pgTable('users', {
  /** Mesmo id do usuario no Supabase Auth, para `auth.uid()` casar direto. */
  id: uuid('id').primaryKey(),
  email: citext('email').notNull().unique(),
  name: text('name'),
  avatarUrl: text('avatar_url'),
  /** Terceiro nivel de identidade, cross-tenant (ARCHITECTURE.md secao 2.2). */
  isStartuStaff: boolean('is_startu_staff').notNull().default(false),
  createdAt: timestamptz('created_at')
    .notNull()
    .default(sql`now()`),
});

export const memberships = pgTable(
  'memberships',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: membershipRole('role').notNull(),
    status: membershipStatus('status').notNull().default('invited'),
    invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
    invitedAt: timestamptz('invited_at')
      .notNull()
      .default(sql`now()`),
    acceptedAt: timestamptz('accepted_at'),
  },
  (table) => [
    uniqueIndex('memberships_tenant_user_key').on(table.tenantId, table.userId),
    index('memberships_user_idx').on(table.userId),
  ],
);

export const teams = pgTable(
  'teams',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdAt: timestamptz('created_at')
      .notNull()
      .default(sql`now()`),
  },
  (table) => [uniqueIndex('teams_tenant_name_key').on(table.tenantId, table.name)],
);

export const teamMembers = pgTable(
  'team_members',
  {
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /**
     * Redundante em relacao a `teams.tenant_id`, mas presente de proposito: sem ele a
     * politica de RLS desta tabela precisaria de join, e a regra do projeto e que toda
     * tabela filtre por `tenant_id` (CLAUDE.md secao 4, regras 1 e 2).
     */
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    createdAt: timestamptz('created_at')
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.userId] }),
    index('team_members_user_idx').on(table.userId),
    check('team_members_tenant_not_null', sql`${table.tenantId} is not null`),
  ],
);
