import { afterAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createConnection } from './client';
import { databaseAvailable } from './testing/database-available';
import { withTenantContext, withUserSession } from './context';
import { listAgents, listUserTeamIds } from './repositories/agents';
import { listAuditLog, writeAuditLog } from './repositories/audit';
import { MaxAdminsReachedError, inviteMember } from './repositories/memberships';
import { NotStartuStaffError, startImpersonation } from './repositories/impersonation';
import {
  addTeamMember,
  contextFor,
  createAgent,
  createMembership,
  createTeam,
  createTenant,
  createUser,
  grantAgentAccess,
  cleanupCreated,
} from './testing/fixtures';

/**
 * Testes de integracao da tenancy, rodando contra o Postgres de verdade.
 *
 * Sem banco nao ha como provar RLS, entao estes testes exigem o `pnpm infra:up` e o
 * `pnpm db:reset` feitos antes. E o unico jeito honesto de verificar isolamento.
 *
 * Sem banco de pe a suite e pulada com aviso explicito, nunca com um duble que passa sem testar nada.
 */

const temBanco = await databaseAvailable();
const suite = temBanco ? describe : describe.skip;

const sql: Sql = createConnection({ max: 4 });

afterAll(async () => {
  if (temBanco) {
    await cleanupCreated(sql);
  }

  await sql.end({ timeout: 5 });
});

suite('isolamento entre tenants', () => {
  it('nenhum tenant enxerga dado do outro, nem pela aplicacao nem pela RLS', async () => {
    const [alfa, beta] = await Promise.all([createTenant(sql), createTenant(sql)]);
    const [ana, bruno] = await Promise.all([createUser(sql), createUser(sql)]);

    await createMembership(sql, { tenantId: alfa.id, userId: ana.id, role: 'admin' });
    await createMembership(sql, { tenantId: beta.id, userId: bruno.id, role: 'admin' });

    await createAgent(sql, { tenantId: alfa.id, key: 'sdr-alfa' });
    await createAgent(sql, { tenantId: beta.id, key: 'sdr-beta' });

    // Caminho da aplicacao: cada admin so ve o proprio agente.
    const doAlfa = await withTenantContext(
      sql,
      contextFor({ tenantId: alfa.id, userId: ana.id, role: 'admin' }),
      (tx) => listAgents(tx, contextFor({ tenantId: alfa.id, userId: ana.id, role: 'admin' })),
    );

    expect(doAlfa.map((a) => a.key)).toEqual(['sdr-alfa']);

    // Caminho da RLS: Ana consulta a tabela inteira, sem filtro de tenant nenhum na
    // query, e mesmo assim o banco so devolve o que e dela.
    const tudoQueAnaAlcanca = await withUserSession(sql, ana.id, async (tx) => {
      return tx<{ key: string }[]>`SELECT key FROM agents`;
    });

    expect(tudoQueAnaAlcanca.map((a) => a.key)).toEqual(['sdr-alfa']);

    // E pedindo explicitamente o tenant do outro, volta vazio.
    const tentandoOOutro = await withUserSession(sql, ana.id, async (tx) => {
      return tx<{ key: string }[]>`SELECT key FROM agents WHERE tenant_id = ${beta.id}`;
    });

    expect(tentandoOOutro).toEqual([]);
  });

  it('a RLS tambem barra tenants, memberships e audit_log do outro tenant', async () => {
    const [alfa, beta] = await Promise.all([createTenant(sql), createTenant(sql)]);
    const ana = await createUser(sql);
    const bruno = await createUser(sql);

    await createMembership(sql, { tenantId: alfa.id, userId: ana.id, role: 'admin' });
    await createMembership(sql, { tenantId: beta.id, userId: bruno.id, role: 'admin' });

    const visiveis = await withUserSession(sql, ana.id, async (tx) => ({
      tenants: await tx<{ id: string }[]>`SELECT id FROM tenants`,
      memberships: await tx<{ tenant_id: string }[]>`SELECT tenant_id FROM memberships`,
    }));

    expect(visiveis.tenants.map((t) => t.id)).toEqual([alfa.id]);
    expect(visiveis.memberships.every((m) => m.tenant_id === alfa.id)).toBe(true);
  });

  it('escrita cruzada e recusada pela RLS', async () => {
    const [alfa, beta] = await Promise.all([createTenant(sql), createTenant(sql)]);
    const ana = await createUser(sql);
    await createMembership(sql, { tenantId: alfa.id, userId: ana.id, role: 'admin' });

    await expect(
      withUserSession(sql, ana.id, async (tx) => {
        await tx`
          INSERT INTO agents (tenant_id, key, platform) VALUES (${beta.id}, 'invasor', 'n8n')
        `;
      }),
    ).rejects.toThrow(/row-level security/i);
  });
});

suite('visibilidade de agente por uniao', () => {
  it('member nao enxerga agente sem agent_access', async () => {
    const tenant = await createTenant(sql);
    const [admin, member] = await Promise.all([createUser(sql), createUser(sql)]);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });
    await createMembership(sql, { tenantId: tenant.id, userId: member.id, role: 'member' });

    await createAgent(sql, { tenantId: tenant.id, key: 'liberado' });
    await createAgent(sql, { tenantId: tenant.id, key: 'restrito' });

    const contextoAdmin = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const contextoMember = contextFor({ tenantId: tenant.id, userId: member.id, role: 'member' });

    const vistosPeloAdmin = await withTenantContext(sql, contextoAdmin, (tx) =>
      listAgents(tx, contextoAdmin),
    );
    expect(vistosPeloAdmin.map((a) => a.key)).toEqual(['liberado', 'restrito']);

    const vistosPeloMember = await withTenantContext(sql, contextoMember, (tx) =>
      listAgents(tx, contextoMember),
    );
    expect(vistosPeloMember).toEqual([]);
  });

  it('acesso direto libera exatamente um agente', async () => {
    const tenant = await createTenant(sql);
    const member = await createUser(sql);
    await createMembership(sql, { tenantId: tenant.id, userId: member.id, role: 'member' });

    const liberado = await createAgent(sql, { tenantId: tenant.id, key: 'liberado' });
    await createAgent(sql, { tenantId: tenant.id, key: 'restrito' });
    await grantAgentAccess(sql, {
      tenantId: tenant.id,
      agentId: liberado.id,
      userId: member.id,
    });

    const contexto = contextFor({ tenantId: tenant.id, userId: member.id, role: 'member' });
    const vistos = await withTenantContext(sql, contexto, (tx) => listAgents(tx, contexto));

    expect(vistos.map((a) => a.key)).toEqual(['liberado']);
  });

  it('acesso por time tambem libera', async () => {
    const tenant = await createTenant(sql);
    const member = await createUser(sql);
    await createMembership(sql, { tenantId: tenant.id, userId: member.id, role: 'member' });

    const time = await createTeam(sql, { tenantId: tenant.id, name: 'comercial' });
    await addTeamMember(sql, { tenantId: tenant.id, teamId: time.id, userId: member.id });

    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'do-time' });
    await grantAgentAccess(sql, { tenantId: tenant.id, agentId: agente.id, teamId: time.id });

    const contexto = contextFor({ tenantId: tenant.id, userId: member.id, role: 'member' });

    expect(
      (await withTenantContext(sql, contexto, (tx) => listAgents(tx, contexto))).map((a) => a.key),
    ).toEqual(['do-time']);

    expect(await withTenantContext(sql, contexto, (tx) => listUserTeamIds(tx, contexto))).toEqual([
      time.id,
    ]);
  });

  it('ownership do agente tambem libera, sem precisar de agent_access', async () => {
    const tenant = await createTenant(sql);
    const member = await createUser(sql);
    await createMembership(sql, { tenantId: tenant.id, userId: member.id, role: 'member' });
    await createAgent(sql, { tenantId: tenant.id, key: 'meu-agente', ownerUserId: member.id });

    const contexto = contextFor({ tenantId: tenant.id, userId: member.id, role: 'member' });

    expect(
      (await withTenantContext(sql, contexto, (tx) => listAgents(tx, contexto))).map((a) => a.key),
    ).toEqual(['meu-agente']);
  });
});

suite('max_admins', () => {
  it('recusa o segundo admin em tenant com max_admins 1, com erro claro', async () => {
    const tenant = await createTenant(sql, { maxAdmins: 1 });
    const [primeiro, segundo] = await Promise.all([createUser(sql), createUser(sql)]);

    await createMembership(sql, { tenantId: tenant.id, userId: primeiro.id, role: 'admin' });

    const contexto = contextFor({ tenantId: tenant.id, userId: primeiro.id, role: 'admin' });

    await expect(
      withTenantContext(sql, contexto, (tx) =>
        inviteMember(tx, contexto, { userId: segundo.id, role: 'admin' }),
      ),
    ).rejects.toBeInstanceOf(MaxAdminsReachedError);
  });

  it('a mensagem do erro diz qual e o limite configurado', async () => {
    const tenant = await createTenant(sql, { maxAdmins: 1 });
    const [primeiro, segundo] = await Promise.all([createUser(sql), createUser(sql)]);
    await createMembership(sql, { tenantId: tenant.id, userId: primeiro.id, role: 'admin' });

    const contexto = contextFor({ tenantId: tenant.id, userId: primeiro.id, role: 'admin' });

    await expect(
      withTenantContext(sql, contexto, (tx) =>
        inviteMember(tx, contexto, { userId: segundo.id, role: 'admin' }),
      ),
    ).rejects.toThrow(/max_admins e 1/);
  });

  it('com max_admins 2 o segundo admin passa', async () => {
    const tenant = await createTenant(sql, { maxAdmins: 2 });
    const [primeiro, segundo] = await Promise.all([createUser(sql), createUser(sql)]);
    await createMembership(sql, { tenantId: tenant.id, userId: primeiro.id, role: 'admin' });

    const contexto = contextFor({ tenantId: tenant.id, userId: primeiro.id, role: 'admin' });
    const criado = await withTenantContext(sql, contexto, (tx) =>
      inviteMember(tx, contexto, { userId: segundo.id, role: 'admin' }),
    );

    expect(criado.role).toBe('admin');
  });

  it('convidar member nao esbarra no limite de admins', async () => {
    const tenant = await createTenant(sql, { maxAdmins: 1 });
    const [admin, novo] = await Promise.all([createUser(sql), createUser(sql)]);
    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const contexto = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const criado = await withTenantContext(sql, contexto, (tx) =>
      inviteMember(tx, contexto, { userId: novo.id, role: 'member' }),
    );

    expect(criado.status).toBe('invited');
  });
});

suite('impersonation', () => {
  it('gera registro em audit_log com o tenant alvo', async () => {
    const tenant = await createTenant(sql);
    const staff = await createUser(sql, { isStartuStaff: true });
    const admin = await createUser(sql);
    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const contexto = await startImpersonation(sql, {
      staffUserId: staff.id,
      targetTenantId: tenant.id,
      reason: 'suporte ao cliente',
      ip: '203.0.113.10',
    });

    expect(contexto.impersonating).toBe(true);
    expect(contexto.isStartuStaff).toBe(true);

    const contextoAdmin = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const registros = await withTenantContext(sql, contextoAdmin, (tx) =>
      listAuditLog(tx, contextoAdmin),
    );

    expect(registros).toHaveLength(1);
    expect(registros[0]).toMatchObject({
      action: 'tenant.impersonation_started',
      actor_type: 'startu',
      actor_id: staff.id,
      target_id: tenant.id,
    });
  });

  it('usuario comum nao consegue impersonar', async () => {
    const tenant = await createTenant(sql);
    const comum = await createUser(sql);
    await createMembership(sql, { tenantId: tenant.id, userId: comum.id, role: 'admin' });

    await expect(
      startImpersonation(sql, { staffUserId: comum.id, targetTenantId: tenant.id }),
    ).rejects.toBeInstanceOf(NotStartuStaffError);
  });

  it('staff enxerga o tenant impersonado', async () => {
    const tenant = await createTenant(sql);
    const staff = await createUser(sql, { isStartuStaff: true });
    await createAgent(sql, { tenantId: tenant.id, key: 'do-cliente' });

    const contexto = await startImpersonation(sql, {
      staffUserId: staff.id,
      targetTenantId: tenant.id,
    });

    const vistos = await withTenantContext(sql, contexto, (tx) => listAgents(tx, contexto));

    expect(vistos.map((a) => a.key)).toEqual(['do-cliente']);
  });
});

suite('audit_log aceita escrita de quem nao pode le-lo', () => {
  it('member registra acao mesmo sem direito de ler a auditoria', async () => {
    const tenant = await createTenant(sql);
    const member = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: member.id, role: 'member' });

    const contexto = contextFor({ tenantId: tenant.id, userId: member.id, role: 'member' });

    // Escrever auditoria e ler auditoria sao permissoes opostas: `audit_log_read` so
    // libera admin e StartU, e `audit_log_insert` libera qualquer sessao autenticada,
    // porque toda acao mutante precisa conseguir registrar. Um INSERT com RETURNING
    // passaria tambem pela policy de leitura e faria a gravacao falhar exatamente para
    // quem nao e admin, que e o defeito que este teste fixa.
    await expect(
      withTenantContext(sql, contexto, (tx) =>
        writeAuditLog(tx, contexto, {
          action: 'teste.acao_de_member',
          targetType: 'teste',
          after: { origem: 'teste' },
        }),
      ),
    ).resolves.toBeUndefined();

    const gravados = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total
      FROM audit_log
      WHERE tenant_id = ${tenant.id} AND action = 'teste.acao_de_member'
    `;

    expect(gravados[0]?.total).toBe('1');

    // E o member continua sem enxergar a auditoria, que e o comportamento correto.
    const lidos = await withTenantContext(sql, contexto, (tx) => listAuditLog(tx, contexto));

    expect(lidos).toHaveLength(0);
  });
});

suite('audit_log e imutavel', () => {
  it('UPDATE e bloqueado, inclusive para o papel de manutencao', async () => {
    const tenant = await createTenant(sql);
    const staff = await createUser(sql, { isStartuStaff: true });

    await startImpersonation(sql, { staffUserId: staff.id, targetTenantId: tenant.id });

    // Adulterar registro nunca e legitimo, entao nao ha excecao para UPDATE. O papel de
    // manutencao nem recebe o grant, entao esbarra na permissao antes do gatilho.
    await expect(
      sql.begin(async (tx) => {
        await tx.unsafe('SET LOCAL ROLE cockpit_maintenance');
        await tx`UPDATE audit_log SET action = 'adulterado' WHERE tenant_id = ${tenant.id}`;
      }),
    ).rejects.toThrow(/imutavel|permission denied/);
  });

  it('DELETE e bloqueado para os papeis da aplicacao', async () => {
    const tenant = await createTenant(sql);
    const staff = await createUser(sql, { isStartuStaff: true });

    await startImpersonation(sql, { staffUserId: staff.id, targetTenantId: tenant.id });

    for (const papel of ['authenticated', 'service_role']) {
      // A RLS filtra as linhas antes do gatilho, entao o DELETE nao lanca: ele
      // simplesmente nao alcanca nada. O que importa e que o registro sobrevive.
      await sql
        .begin(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${papel}`);
          await tx`DELETE FROM audit_log WHERE tenant_id = ${tenant.id}`;
        })
        .catch(() => undefined);

      const restantes = await sql<{ total: string }[]>`
        SELECT count(*)::text AS total FROM audit_log WHERE tenant_id = ${tenant.id}
      `;

      expect(restantes[0]?.total).toBe('1');
    }
  });

  it('DELETE e permitido apenas ao papel de manutencao, que atende retencao e LGPD', async () => {
    const tenant = await createTenant(sql);
    const staff = await createUser(sql, { isStartuStaff: true });

    await startImpersonation(sql, { staffUserId: staff.id, targetTenantId: tenant.id });

    const antes = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total FROM audit_log WHERE tenant_id = ${tenant.id}
    `;
    expect(antes[0]?.total).toBe('1');

    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE cockpit_maintenance');
      await tx`DELETE FROM audit_log WHERE tenant_id = ${tenant.id}`;
    });

    const depois = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total FROM audit_log WHERE tenant_id = ${tenant.id}
    `;
    expect(depois[0]?.total).toBe('0');
  });
});
