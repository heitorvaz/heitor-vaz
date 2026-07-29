import type { Actor } from './permissions';

/**
 * Visibilidade de agente, resolvida por uniao (ARCHITECTURE.md secao 2.2):
 *
 *   agentes_visiveis(user) =
 *       agent_access WHERE user_id = user
 *     u agent_access WHERE team_id IN (times do user)
 *     u agents WHERE owner_user_id = user
 *
 * Admin do tenant e staff da StartU enxergam todos. Esta funcao e o espelho em
 * TypeScript de `app.visible_agent_ids()`, para que a UI filtre antes de consultar e
 * o banco recuse de novo depois.
 */

export interface AgentVisibilityInput {
  readonly agent: {
    readonly id: string;
    readonly tenantId: string;
    readonly ownerUserId?: string | null;
  };
  /** Vinculos de `agent_access` que apontam para este agente. */
  readonly access: readonly {
    readonly agentId: string;
    readonly userId?: string | null;
    readonly teamId?: string | null;
  }[];
  /** Times do usuario dentro do tenant. */
  readonly userTeamIds: readonly string[];
}

export function canSeeAgent(actor: Actor, tenantId: string, input: AgentVisibilityInput): boolean {
  if (actor.isStartuStaff) {
    return true;
  }

  // O escopo do tenant vem antes de qualquer outra regra.
  if (input.agent.tenantId !== tenantId || actor.role === null) {
    return false;
  }

  if (actor.role === 'admin') {
    return true;
  }

  if (input.agent.ownerUserId === actor.userId) {
    return true;
  }

  const teams = new Set(input.userTeamIds);

  return input.access.some(
    (entry) =>
      entry.agentId === input.agent.id &&
      ((typeof entry.userId === 'string' && entry.userId === actor.userId) ||
        (typeof entry.teamId === 'string' && teams.has(entry.teamId))),
  );
}

/** Filtra uma lista de agentes pela mesma regra de uniao. */
export function filterVisibleAgents<
  T extends { id: string; tenantId: string; ownerUserId?: string | null },
>(
  actor: Actor,
  tenantId: string,
  agents: readonly T[],
  access: AgentVisibilityInput['access'],
  userTeamIds: readonly string[],
): T[] {
  return agents.filter((agent) => canSeeAgent(actor, tenantId, { agent, access, userTeamIds }));
}
