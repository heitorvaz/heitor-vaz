import { describe, expect, it } from 'vitest';
import { canSeeAgent, filterVisibleAgents } from './agent-visibility';
import type { Actor } from './permissions';

const TENANT = 'tenant-alfa';
const OUTRO_TENANT = 'tenant-beta';

function member(userId = 'u1'): Actor {
  return { userId, isStartuStaff: false, role: 'member' };
}

const agente = { id: 'a1', tenantId: TENANT, ownerUserId: null };

describe('canSeeAgent', () => {
  it('member nao ve agente sem nenhum vinculo', () => {
    expect(canSeeAgent(member(), TENANT, { agent: agente, access: [], userTeamIds: [] })).toBe(
      false,
    );
  });

  it('admin ve todos os agentes do tenant', () => {
    const admin: Actor = { userId: 'u1', isStartuStaff: false, role: 'admin' };

    expect(canSeeAgent(admin, TENANT, { agent: agente, access: [], userTeamIds: [] })).toBe(true);
  });

  it('acesso direto libera', () => {
    expect(
      canSeeAgent(member(), TENANT, {
        agent: agente,
        access: [{ agentId: 'a1', userId: 'u1' }],
        userTeamIds: [],
      }),
    ).toBe(true);
  });

  it('acesso por time libera', () => {
    expect(
      canSeeAgent(member(), TENANT, {
        agent: agente,
        access: [{ agentId: 'a1', teamId: 'time-1' }],
        userTeamIds: ['time-1'],
      }),
    ).toBe(true);
  });

  it('acesso de um time que o usuario nao integra nao libera', () => {
    expect(
      canSeeAgent(member(), TENANT, {
        agent: agente,
        access: [{ agentId: 'a1', teamId: 'time-1' }],
        userTeamIds: ['time-2'],
      }),
    ).toBe(false);
  });

  it('ownership libera', () => {
    expect(
      canSeeAgent(member(), TENANT, {
        agent: { id: 'a1', tenantId: TENANT, ownerUserId: 'u1' },
        access: [],
        userTeamIds: [],
      }),
    ).toBe(true);
  });

  it('acesso concedido a outro usuario nao vaza', () => {
    expect(
      canSeeAgent(member(), TENANT, {
        agent: agente,
        access: [{ agentId: 'a1', userId: 'outro' }],
        userTeamIds: [],
      }),
    ).toBe(false);
  });

  it('acesso apontando para outro agente nao vale', () => {
    expect(
      canSeeAgent(member(), TENANT, {
        agent: agente,
        access: [{ agentId: 'a2', userId: 'u1' }],
        userTeamIds: [],
      }),
    ).toBe(false);
  });

  it('o escopo do tenant vem antes de qualquer vinculo', () => {
    // Mesmo com acesso direto, agente de outro tenant nunca aparece.
    expect(
      canSeeAgent(member(), TENANT, {
        agent: { id: 'a1', tenantId: OUTRO_TENANT, ownerUserId: 'u1' },
        access: [{ agentId: 'a1', userId: 'u1' }],
        userTeamIds: [],
      }),
    ).toBe(false);
  });

  it('staff da StartU ve qualquer agente', () => {
    const staff: Actor = { userId: 's1', isStartuStaff: true, role: null };

    expect(
      canSeeAgent(staff, TENANT, {
        agent: { id: 'a1', tenantId: OUTRO_TENANT },
        access: [],
        userTeamIds: [],
      }),
    ).toBe(true);
  });
});

describe('filterVisibleAgents', () => {
  it('devolve so o que a uniao libera', () => {
    const agentes = [
      { id: 'a1', tenantId: TENANT, ownerUserId: null },
      { id: 'a2', tenantId: TENANT, ownerUserId: 'u1' },
      { id: 'a3', tenantId: TENANT, ownerUserId: null },
    ];

    const visiveis = filterVisibleAgents(
      member(),
      TENANT,
      agentes,
      [{ agentId: 'a3', teamId: 'time-1' }],
      ['time-1'],
    );

    expect(visiveis.map((a) => a.id)).toEqual(['a2', 'a3']);
  });
});
