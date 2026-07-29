import { describe, expect, it } from 'vitest';
import {
  PermissionDeniedError,
  assertCan,
  can,
  type Actor,
  type Permission,
  type TenantRole,
} from './permissions';

function actor(overrides: Partial<Actor> = {}): Actor {
  return {
    userId: 'u1',
    isStartuStaff: false,
    role: 'member',
    ...overrides,
  };
}

describe('can, por papel', () => {
  const matriz: ReadonlyArray<{
    readonly permissao: Permission;
    readonly admin: boolean;
    readonly member: boolean;
    readonly viewer: boolean;
  }> = [
    { permissao: 'tenant.manage', admin: true, member: false, viewer: false },
    { permissao: 'members.manage', admin: true, member: false, viewer: false },
    { permissao: 'teams.manage', admin: true, member: false, viewer: false },
    { permissao: 'connections.manage', admin: true, member: false, viewer: false },
    { permissao: 'agent_access.manage', admin: true, member: false, viewer: false },
    { permissao: 'budgets.manage', admin: true, member: false, viewer: false },
    { permissao: 'alerts.manage', admin: true, member: false, viewer: false },
    { permissao: 'audit.read', admin: true, member: false, viewer: false },
    { permissao: 'agents.read', admin: true, member: true, viewer: true },
    { permissao: 'agents.operate', admin: true, member: true, viewer: false },
    { permissao: 'costs.read', admin: true, member: true, viewer: true },
  ];

  for (const linha of matriz) {
    const esperado: Readonly<Record<TenantRole, boolean>> = {
      admin: linha.admin,
      member: linha.member,
      viewer: linha.viewer,
    };

    for (const role of ['admin', 'member', 'viewer'] as const) {
      it(`${role} e ${esperado[role] ? 'permitido' : 'negado'} em ${linha.permissao}`, () => {
        expect(can(actor({ role }), linha.permissao)).toBe(esperado[role]);
      });
    }
  }
});

describe('can, sem membership', () => {
  it('nega tudo quando o papel e nulo', () => {
    expect(can(actor({ role: null }), 'agents.read')).toBe(false);
    expect(can(actor({ role: null }), 'tenant.manage')).toBe(false);
  });
});

describe('can, staff da StartU', () => {
  it('passa em qualquer permissao de tenant', () => {
    const staff = actor({ isStartuStaff: true, role: null });

    expect(can(staff, 'tenant.manage')).toBe(true);
    expect(can(staff, 'audit.read')).toBe(true);
  });

  it('acessa o console', () => {
    expect(can(actor({ isStartuStaff: true, role: null }), 'console.access')).toBe(true);
  });

  it('perde o console enquanto impersona, porque ali age como o tenant', () => {
    const impersonando = actor({ isStartuStaff: true, role: null, impersonating: true });

    expect(can(impersonando, 'console.access')).toBe(false);
    expect(can(impersonando, 'agents.read')).toBe(true);
  });

  it('nao staff nunca acessa o console', () => {
    expect(can(actor({ role: 'admin' }), 'console.access')).toBe(false);
  });
});

describe('can, hide_costs', () => {
  it('esconde custo de member e viewer quando o tenant configura', () => {
    expect(can(actor({ role: 'member', hideCosts: true }), 'costs.read')).toBe(false);
    expect(can(actor({ role: 'viewer', hideCosts: true }), 'costs.read')).toBe(false);
  });

  it('admin continua vendo custo', () => {
    expect(can(actor({ role: 'admin', hideCosts: true }), 'costs.read')).toBe(true);
  });
});

describe('assertCan', () => {
  it('nao lanca quando permitido', () => {
    expect(() => assertCan(actor({ role: 'admin' }), 'members.manage')).not.toThrow();
  });

  it('lanca PermissionDeniedError nomeando a permissao', () => {
    try {
      assertCan(actor({ role: 'viewer' }), 'members.manage');
      expect.unreachable('deveria ter lancado');
    } catch (error) {
      expect(error).toBeInstanceOf(PermissionDeniedError);
      expect((error as PermissionDeniedError).permission).toBe('members.manage');
    }
  });
});
