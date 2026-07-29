import type { TransactionSql } from 'postgres';
import type { TenantContext } from '../context';

/**
 * Escrita no `audit_log`.
 *
 * Toda acao mutante grava, sem excecao (CLAUDE.md secao 4, regra 4). A tabela e
 * imutavel por trigger, entao nao ha update nem delete aqui de proposito.
 */

export type AuditActorType = 'user' | 'startu' | 'system' | 'api_key';

export interface AuditEntry {
  readonly action: string;
  readonly targetType?: string | null;
  readonly targetId?: string | null;
  readonly before?: unknown;
  readonly after?: unknown;
  /** Sobrescreve o tenant alvo. Usado em acao cross-tenant da StartU. */
  readonly tenantId?: string | null;
  readonly actorType?: AuditActorType;
}

export async function writeAuditLog(
  tx: TransactionSql,
  context: TenantContext,
  entry: AuditEntry,
): Promise<{ id: string }> {
  const actorType: AuditActorType = entry.actorType ?? (context.isStartuStaff ? 'startu' : 'user');
  const tenantId = entry.tenantId === undefined ? context.tenantId : entry.tenantId;

  const rows = await tx<{ id: string }[]>`
    INSERT INTO audit_log (tenant_id, actor_type, actor_id, action, target_type, target_id, before, after, ip)
    VALUES (
      ${tenantId},
      ${actorType},
      ${context.userId},
      ${entry.action},
      ${entry.targetType ?? null},
      ${entry.targetId ?? null},
      ${entry.before === undefined ? null : JSON.stringify(entry.before)},
      ${entry.after === undefined ? null : JSON.stringify(entry.after)},
      ${context.ip ?? null}
    )
    RETURNING id
  `;

  const row = rows[0];

  if (row === undefined) {
    throw new Error('audit_log nao registrou a acao.');
  }

  return row;
}

export async function listAuditLog(
  tx: TransactionSql,
  context: TenantContext,
  options: { readonly limit?: number } = {},
): Promise<
  ReadonlyArray<{
    id: string;
    action: string;
    actor_type: AuditActorType;
    actor_id: string | null;
    target_type: string | null;
    target_id: string | null;
  }>
> {
  return tx`
    SELECT id, action, actor_type, actor_id, target_type, target_id
    FROM audit_log
    WHERE tenant_id = ${context.tenantId}
    ORDER BY at DESC
    LIMIT ${options.limit ?? 100}
  `;
}
