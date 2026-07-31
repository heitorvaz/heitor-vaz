import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import type { TenantRole } from '@cockpit/core';
import type { TenantContext } from '../context';

/**
 * Fixtures dos testes de integracao.
 *
 * Inserem com o dono da conexao, fora da RLS, justamente para que o teste possa depois
 * tentar ler com o papel `authenticated` e provar que a politica barra.
 */

export interface SeededUser {
  readonly id: string;
  readonly email: string;
}

export async function createUser(
  sql: Sql,
  options: { readonly isStartuStaff?: boolean; readonly name?: string } = {},
): Promise<SeededUser> {
  const id = randomUUID();
  const email = `${id}@exemplo.test`;

  await sql`
    INSERT INTO users (id, email, name, is_startu_staff)
    VALUES (${id}, ${email}, ${options.name ?? null}, ${options.isStartuStaff ?? false})
  `;

  createdUsers.add(id);

  return { id, email };
}

export async function createTenant(
  sql: Sql,
  options: { readonly maxAdmins?: number; readonly name?: string } = {},
): Promise<{ readonly id: string; readonly slug: string }> {
  const id = randomUUID();
  const slug = `t-${id.slice(0, 8)}`;

  await sql`
    INSERT INTO tenants (id, slug, name, max_admins)
    VALUES (${id}, ${slug}, ${options.name ?? slug}, ${options.maxAdmins ?? 1})
  `;

  createdTenants.add(id);

  return { id, slug };
}

export async function createMembership(
  sql: Sql,
  input: {
    readonly tenantId: string;
    readonly userId: string;
    readonly role: TenantRole;
    readonly status?: 'invited' | 'active' | 'revoked';
  },
): Promise<{ readonly id: string }> {
  const rows = await sql<{ id: string }[]>`
    INSERT INTO memberships (tenant_id, user_id, role, status, accepted_at)
    VALUES (
      ${input.tenantId}, ${input.userId}, ${input.role},
      ${input.status ?? 'active'}, now()
    )
    RETURNING id
  `;

  return rows[0]!;
}

export async function createAgent(
  sql: Sql,
  input: {
    readonly tenantId: string;
    readonly key: string;
    readonly ownerUserId?: string | null;
  },
): Promise<{ readonly id: string }> {
  const rows = await sql<{ id: string }[]>`
    INSERT INTO agents (tenant_id, key, name, platform, status, owner_user_id)
    VALUES (
      ${input.tenantId}, ${input.key}, ${input.key}, 'n8n', 'active',
      ${input.ownerUserId ?? null}
    )
    RETURNING id
  `;

  return rows[0]!;
}

export async function grantAgentAccess(
  sql: Sql,
  input: {
    readonly tenantId: string;
    readonly agentId: string;
    readonly userId?: string;
    readonly teamId?: string;
  },
): Promise<void> {
  await sql`
    INSERT INTO agent_access (tenant_id, agent_id, user_id, team_id, level)
    VALUES (
      ${input.tenantId}, ${input.agentId},
      ${input.userId ?? null}, ${input.teamId ?? null}, 'view'
    )
  `;
}

export async function createTeam(
  sql: Sql,
  input: { readonly tenantId: string; readonly name: string },
): Promise<{ readonly id: string }> {
  const rows = await sql<{ id: string }[]>`
    INSERT INTO teams (tenant_id, name) VALUES (${input.tenantId}, ${input.name})
    RETURNING id
  `;

  return rows[0]!;
}

export async function addTeamMember(
  sql: Sql,
  input: { readonly tenantId: string; readonly teamId: string; readonly userId: string },
): Promise<void> {
  await sql`
    INSERT INTO team_members (tenant_id, team_id, user_id)
    VALUES (${input.tenantId}, ${input.teamId}, ${input.userId})
  `;
}

export function contextFor(input: {
  readonly tenantId: string;
  readonly userId: string;
  readonly role: TenantRole | null;
  readonly isStartuStaff?: boolean;
  readonly impersonating?: boolean;
}): TenantContext {
  return {
    tenantId: input.tenantId,
    userId: input.userId,
    role: input.role,
    isStartuStaff: input.isStartuStaff ?? false,
    impersonating: input.impersonating ?? false,
    ip: '203.0.113.10',
  };
}

/**
 * Ids criados por esta suite.
 *
 * A limpeza e escopada de proposito. Um TRUNCATE global apagaria o que outra suite
 * criou, e as suites de integracao dos varios pacotes rodam em paralelo contra o mesmo
 * banco. Todas as asercoes aqui ja sao por tenant, entao nada depende de banco vazio.
 */
const createdTenants = new Set<string>();
const createdUsers = new Set<string>();

/**
 * Apaga apenas o que esta suite criou. O cascade cuida das tabelas filhas.
 *
 * O expurgo do `audit_log` assume `cockpit_maintenance`, que e o unico papel
 * autorizado a apagar auditoria (migration 0005). Sem isso o gatilho de imutabilidade
 * barraria o SET NULL em cascata que a remocao do tenant dispara.
 */
export async function cleanupCreated(sql: Sql): Promise<void> {
  const tenants = [...createdTenants];
  const users = [...createdUsers];

  createdTenants.clear();
  createdUsers.clear();

  if (tenants.length > 0) {
    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE cockpit_maintenance');
      await tx`DELETE FROM audit_log WHERE tenant_id = ANY(${tenants})`;
    });

    await sql`DELETE FROM tenants WHERE id = ANY(${tenants})`;
  }

  if (users.length > 0) {
    await sql`DELETE FROM users WHERE id = ANY(${users})`;
  }
}
