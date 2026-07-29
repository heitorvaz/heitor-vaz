import { describe, expect, it } from 'vitest';
import { resolveTenantContext } from './session';

const user = { id: 'u1', email: 'ana@exemplo.com.br' };

describe('resolveTenantContext', () => {
  it('usa a primeira membership quando nenhum tenant foi pedido', () => {
    const context = resolveTenantContext({
      user,
      memberships: [
        { tenant_id: 't1', role: 'admin' },
        { tenant_id: 't2', role: 'member' },
      ],
      isStartuStaff: false,
    });

    expect(context).toMatchObject({ tenantId: 't1', role: 'admin', impersonating: false });
  });

  it('respeita o tenant pedido quando o usuario tem membership nele', () => {
    const context = resolveTenantContext({
      user,
      memberships: [
        { tenant_id: 't1', role: 'admin' },
        { tenant_id: 't2', role: 'member' },
      ],
      isStartuStaff: false,
      requestedTenantId: 't2',
    });

    expect(context).toMatchObject({ tenantId: 't2', role: 'member' });
  });

  it('devolve null quando o usuario pede um tenant em que nao tem membership', () => {
    const context = resolveTenantContext({
      user,
      memberships: [{ tenant_id: 't1', role: 'admin' }],
      isStartuStaff: false,
      requestedTenantId: 't-de-outro',
    });

    expect(context).toBeNull();
  });

  it('devolve null quando nao ha membership nenhuma', () => {
    expect(resolveTenantContext({ user, memberships: [], isStartuStaff: false })).toBeNull();
  });

  it('staff impersonando entra em qualquer tenant, sem papel e com a marca ligada', () => {
    const context = resolveTenantContext({
      user,
      memberships: [],
      isStartuStaff: true,
      requestedTenantId: 't-do-cliente',
      impersonating: true,
      ip: '203.0.113.10',
    });

    expect(context).toEqual({
      tenantId: 't-do-cliente',
      userId: 'u1',
      role: null,
      isStartuStaff: true,
      impersonating: true,
      ip: '203.0.113.10',
    });
  });

  it('nao staff nao consegue impersonar nem pedindo', () => {
    const context = resolveTenantContext({
      user,
      memberships: [{ tenant_id: 't1', role: 'admin' }],
      isStartuStaff: false,
      requestedTenantId: 't-de-outro',
      impersonating: true,
    });

    expect(context).toBeNull();
  });
});
