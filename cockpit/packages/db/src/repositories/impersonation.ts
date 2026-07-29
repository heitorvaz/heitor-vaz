import type { Sql } from 'postgres';
import { withUserSession, type TenantContext } from '../context';
import { writeAuditLog } from './audit';

/**
 * Impersonation da StartU (ARCHITECTURE.md secao 6, bloco Console StartU).
 *
 * Tres garantias, todas obrigatorias:
 * 1. so `is_startu_staff` consegue iniciar
 * 2. toda sessao gera registro em `audit_log` com o tenant alvo
 * 3. o contexto devolvido carrega `impersonating: true`, que a UI usa para manter o
 *    banner permanente na tela
 */

export class NotStartuStaffError extends Error {
  constructor() {
    super('Apenas staff da StartU pode impersonar um tenant.');
    this.name = 'NotStartuStaffError';
  }
}

export interface StartImpersonationInput {
  readonly staffUserId: string;
  readonly targetTenantId: string;
  readonly reason?: string;
  readonly ip?: string | null;
}

/**
 * Inicia a sessao de impersonation e devolve o `TenantContext` a ser usado dali em
 * diante. O registro de auditoria e escrito na mesma transacao: se ele falhar, a
 * impersonation nao acontece.
 */
export async function startImpersonation(
  sql: Sql,
  input: StartImpersonationInput,
): Promise<TenantContext> {
  return withUserSession(sql, input.staffUserId, async (tx) => {
    const rows = await tx<{ is_startu_staff: boolean }[]>`
      SELECT is_startu_staff FROM users WHERE id = ${input.staffUserId}
    `;

    if (rows[0]?.is_startu_staff !== true) {
      throw new NotStartuStaffError();
    }

    const context: TenantContext = {
      tenantId: input.targetTenantId,
      userId: input.staffUserId,
      role: null,
      isStartuStaff: true,
      impersonating: true,
      ip: input.ip ?? null,
    };

    await writeAuditLog(tx, context, {
      action: 'tenant.impersonation_started',
      targetType: 'tenant',
      targetId: input.targetTenantId,
      actorType: 'startu',
      after: { reason: input.reason ?? null },
    });

    return context;
  });
}

export async function stopImpersonation(sql: Sql, context: TenantContext): Promise<void> {
  await withUserSession(sql, context.userId, async (tx) => {
    await writeAuditLog(tx, context, {
      action: 'tenant.impersonation_stopped',
      targetType: 'tenant',
      targetId: context.tenantId,
      actorType: 'startu',
    });
  });
}
