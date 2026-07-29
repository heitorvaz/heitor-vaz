/**
 * RBAC (ARCHITECTURE.md secao 2.2).
 *
 * Tres niveis de identidade, nao dois: `startu_staff` cross-tenant, `admin` do tenant
 * e `member` ou `viewer`. Isto aqui e dominio puro e espelha, em TypeScript, a mesma
 * regra que as politicas de RLS aplicam no banco. Ter a regra nos dois lugares e
 * proposital: e a defesa em profundidade que CLAUDE.md secao 4, regra 2, pede.
 */

export const TENANT_ROLES = ['admin', 'member', 'viewer'] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];

export const PERMISSIONS = [
  'tenant.manage',
  'members.manage',
  'teams.manage',
  'connections.manage',
  'agents.read',
  'agents.operate',
  'agent_access.manage',
  'budgets.manage',
  'alerts.manage',
  'costs.read',
  'audit.read',
  'console.access',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** Quem esta agindo, ja resolvido para um tenant especifico. */
export interface Actor {
  readonly userId: string;
  readonly isStartuStaff: boolean;
  /** Papel no tenant em questao. Null quando nao ha membership ativa. */
  readonly role: TenantRole | null;
  /** Quando o tenant esconde custo de quem nao e admin. */
  readonly hideCosts?: boolean;
  /** Verdadeiro quando um staff da StartU esta agindo no lugar de um tenant. */
  readonly impersonating?: boolean;
}

const ROLE_PERMISSIONS: Readonly<Record<TenantRole, readonly Permission[]>> = {
  admin: [
    'tenant.manage',
    'members.manage',
    'teams.manage',
    'connections.manage',
    'agents.read',
    'agents.operate',
    'agent_access.manage',
    'budgets.manage',
    'alerts.manage',
    'costs.read',
    'audit.read',
  ],
  member: ['agents.read', 'agents.operate', 'costs.read'],
  viewer: ['agents.read', 'costs.read'],
};

export function can(actor: Actor, permission: Permission): boolean {
  if (permission === 'console.access') {
    // O console e cross-tenant e nao e delegavel. Impersonando, o staff age como o
    // tenant e por isso perde o acesso ao console dentro daquela sessao.
    return actor.isStartuStaff && actor.impersonating !== true;
  }

  if (actor.isStartuStaff) {
    return true;
  }

  if (actor.role === null) {
    return false;
  }

  if (permission === 'costs.read' && actor.hideCosts === true && actor.role !== 'admin') {
    return false;
  }

  return ROLE_PERMISSIONS[actor.role].includes(permission);
}

/** Versao que lanca, para usar na borda de escrita. */
export class PermissionDeniedError extends Error {
  readonly permission: Permission;

  constructor(permission: Permission) {
    super(`Acao nao permitida: ${permission}.`);
    this.name = 'PermissionDeniedError';
    this.permission = permission;
  }
}

export function assertCan(actor: Actor, permission: Permission): void {
  if (!can(actor, permission)) {
    throw new PermissionDeniedError(permission);
  }
}
