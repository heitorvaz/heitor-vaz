import type { TenantRole } from '@cockpit/core';
import type { Sql, TransactionSql } from 'postgres';
import { withUserSession, type TenantContext } from '../context';
import { writeAuditLog } from './audit';

/**
 * Memberships e convites.
 *
 * O limite de admins e imposto por trigger no banco (`app.enforce_max_admins`), nao
 * aqui: validar so na aplicacao deixaria a regra passar por qualquer outro caminho de
 * escrita, incluindo o console da StartU.
 */

export interface MembershipRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly user_id: string;
  readonly role: TenantRole;
  readonly status: 'invited' | 'active' | 'revoked';
}

/** Erro claro quando o tenant ja bateu o `max_admins` configurado. */
export class MaxAdminsReachedError extends Error {
  readonly tenantId: string;

  constructor(tenantId: string, detail: string) {
    super(detail);
    this.name = 'MaxAdminsReachedError';
    this.tenantId = tenantId;
  }
}

interface PostgresError {
  readonly constraint_name?: string;
  readonly message?: string;
}

function isMaxAdminsViolation(error: unknown): error is PostgresError {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as PostgresError).constraint_name === 'memberships_max_admins'
  );
}

/**
 * Convida alguem para o tenant. O vinculo nasce em `invited` e so vira `active`
 * quando a pessoa aceita, o que e o fluxo de convite do Supabase Auth.
 */
export async function inviteMember(
  tx: TransactionSql,
  context: TenantContext,
  input: { readonly userId: string; readonly role: TenantRole },
): Promise<MembershipRow> {
  try {
    const rows = await tx<MembershipRow[]>`
      INSERT INTO memberships (tenant_id, user_id, role, status, invited_by)
      VALUES (${context.tenantId}, ${input.userId}, ${input.role}, 'invited', ${context.userId})
      RETURNING id, tenant_id, user_id, role, status
    `;

    const membership = rows[0];

    if (membership === undefined) {
      throw new Error('Convite nao criou membership.');
    }

    await writeAuditLog(tx, context, {
      action: 'membership.invited',
      targetType: 'membership',
      targetId: membership.id,
      after: { userId: input.userId, role: input.role },
    });

    return membership;
  } catch (error) {
    if (isMaxAdminsViolation(error)) {
      throw new MaxAdminsReachedError(context.tenantId, error.message ?? 'limite de admins');
    }

    throw error;
  }
}

export async function acceptInvite(
  tx: TransactionSql,
  context: TenantContext,
  membershipId: string,
): Promise<void> {
  await tx`
    UPDATE memberships
    SET status = 'active', accepted_at = now()
    WHERE id = ${membershipId} AND tenant_id = ${context.tenantId}
  `;

  await writeAuditLog(tx, context, {
    action: 'membership.accepted',
    targetType: 'membership',
    targetId: membershipId,
  });
}

export async function changeRole(
  tx: TransactionSql,
  context: TenantContext,
  input: { readonly membershipId: string; readonly role: TenantRole },
): Promise<void> {
  const before = await tx<{ role: TenantRole }[]>`
    SELECT role FROM memberships
    WHERE id = ${input.membershipId} AND tenant_id = ${context.tenantId}
  `;

  try {
    await tx`
      UPDATE memberships SET role = ${input.role}
      WHERE id = ${input.membershipId} AND tenant_id = ${context.tenantId}
    `;
  } catch (error) {
    if (isMaxAdminsViolation(error)) {
      throw new MaxAdminsReachedError(context.tenantId, error.message ?? 'limite de admins');
    }

    throw error;
  }

  await writeAuditLog(tx, context, {
    action: 'membership.role_changed',
    targetType: 'membership',
    targetId: input.membershipId,
    before: before[0] ?? null,
    after: { role: input.role },
  });
}

/**
 * Memberships ativas do usuario. E o que resolve o tenant no login: o tenant vem da
 * membership, nunca de subdominio (ARCHITECTURE.md secao 5.1).
 */
export async function listMembershipsForUser(
  sql: Sql,
  userId: string,
): Promise<readonly MembershipRow[]> {
  return withUserSession(sql, userId, async (tx) => {
    return tx<MembershipRow[]>`
      SELECT id, tenant_id, user_id, role, status
      FROM memberships
      WHERE user_id = ${userId} AND status = 'active'
      ORDER BY tenant_id
    `;
  });
}
