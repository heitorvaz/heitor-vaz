import type { TransactionSql } from 'postgres';
import type { TenantContext } from '../context';

/**
 * Leitura de agentes.
 *
 * O filtro por `tenant_id` esta explicito na query mesmo com a RLS ativa. Sao duas
 * camadas de proposito: se um dia uma politica for afrouxada por engano, a aplicacao
 * ainda nao vaza dado de outro tenant.
 */

export interface AgentRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly key: string;
  readonly name: string | null;
  readonly status: string;
  readonly platform: string;
  readonly owner_user_id: string | null;
}

export async function listAgents(
  tx: TransactionSql,
  context: TenantContext,
): Promise<readonly AgentRow[]> {
  return tx<AgentRow[]>`
    SELECT id, tenant_id, key, name, status, platform, owner_user_id
    FROM agents
    WHERE tenant_id = ${context.tenantId}
    ORDER BY key
  `;
}

export async function findAgentByKey(
  tx: TransactionSql,
  context: TenantContext,
  key: string,
): Promise<AgentRow | undefined> {
  const rows = await tx<AgentRow[]>`
    SELECT id, tenant_id, key, name, status, platform, owner_user_id
    FROM agents
    WHERE tenant_id = ${context.tenantId} AND key = ${key}
    LIMIT 1
  `;

  return rows[0];
}

/** Times do usuario dentro do tenant, insumo da regra de visibilidade por uniao. */
export async function listUserTeamIds(
  tx: TransactionSql,
  context: TenantContext,
): Promise<readonly string[]> {
  const rows = await tx<{ team_id: string }[]>`
    SELECT team_id
    FROM team_members
    WHERE tenant_id = ${context.tenantId} AND user_id = ${context.userId}
  `;

  return rows.map((row) => row.team_id);
}
