import { afterAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createConnection } from '@cockpit/db';
import { databaseAvailable } from '@cockpit/db/testing/database-available';
import {
  cleanupCreated,
  createMembership,
  createTenant,
  createUser,
} from '@cockpit/db/testing/fixtures';
import { createCaller } from '@/server/trpc/root';
import { NAO_ENCONTRADO } from '@/server/trpc/trpc';

/**
 * Criterio de aceite do PR 11, lado do servidor: usuario sem `is_startu_staff` recebe
 * **404** em toda rota do console, nunca 403.
 *
 * A diferenca nao e cosmetica. 403 confirma que a area existe e que a pessoa nao tem
 * permissao; 404 nao revela nem a existencia do console (DESIGN_BRIEF.md secao 6). Por
 * isso a asercao aqui e sobre o **codigo** devolvido, e nao apenas sobre a recusa.
 *
 * Os atores sao reais e a RLS esta ligada: quem responde se alguem e staff e o banco,
 * nao o contexto que a aplicacao monta. Sem banco a suite e pulada com aviso em vez de
 * passar em silencio (CLAUDE.md secao 6).
 */

const temBanco = await databaseAvailable();
const suite = temBanco ? describe : describe.skip;

const sql: Sql = createConnection({ max: 4 });

/** Tenants nascidos do proprio provisionamento, fora do fixture. */
const provisionados: string[] = [];

afterAll(async () => {
  if (temBanco) {
    if (provisionados.length > 0) {
      await sql.begin(async (tx) => {
        await tx.unsafe('SET LOCAL ROLE cockpit_maintenance');
        await tx`DELETE FROM audit_log WHERE tenant_id = ANY(${provisionados})`;
      });

      await sql`DELETE FROM tenants WHERE id = ANY(${provisionados})`;
    }

    await cleanupCreated(sql);
  }

  await sql.end({ timeout: 5 });
});

suite('rotas do console no tRPC', () => {
  it('admin de tenant recebe 404 em toda rota do console, nunca 403', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const caller = createCaller({
      headers: new Headers(),
      tenant: null,
      // O contexto de console so nasce depois da guarda de rota confirmar `is_startu_staff`
      // no banco. Para um admin comum ele e sempre nulo, e o procedure traduz isso em 404.
      console: null,
    });

    const rotas = [
      () => caller.console.tenants({ days: 30 }),
      () => caller.console.modelPricing({}),
      () => caller.console.unpricedModels({ days: 30 }),
      () => caller.console.parsingErrors({ days: 30 }),
      () =>
        caller.console.provisionTenant({
          slug: 'nao-deve-existir',
          name: 'Nao Deve Existir',
          adminEmail: null,
        }),
      () => caller.console.inviteFirstAdmin({ tenantId: tenant.id, email: admin.email }),
      () =>
        caller.console.createModelPrice({
          provider: 'openai',
          model: 'nao-deve-entrar',
          effectiveFrom: '2026-01-01',
          inputPer1m: '1.00',
          outputPer1m: '2.00',
          cachedInputPer1m: null,
        }),
    ];

    for (const chamar of rotas) {
      // A mensagem entra na asercao de proposito. Sem ela, um router que nem existe
      // tambem devolveria NOT_FOUND, e o teste passaria sem provar nada.
      await expect(chamar()).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: NAO_ENCONTRADO,
      });
    }

    const vazou = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total FROM tenants WHERE slug = 'nao-deve-existir'
    `;

    expect(vazou[0]?.total).toBe('0');
  });

  it('contexto de console forjado nao passa: quem responde pelo papel e o banco', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    // O ator afirma ser do console. A guarda de rota nunca montaria este contexto para
    // ele, mas o procedure nao confia nela: `withConsoleSession` reconfere no banco.
    const caller = createCaller({
      headers: new Headers(),
      tenant: null,
      console: { userId: admin.id, ip: '203.0.113.9' },
    });

    await expect(caller.console.tenants({ days: 30 })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: NAO_ENCONTRADO,
    });
  });

  it('staff enxerga os tenants e cada acao dele grava audit_log com o tenant alvo', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const outro = await createTenant(sql);
    const futuroAdmin = await createUser(sql);

    const caller = createCaller({
      headers: new Headers(),
      tenant: null,
      console: { userId: staff.id, ip: '203.0.113.11' },
    });

    const lista = await caller.console.tenants({ days: 30 });

    expect(lista.tenants.map((linha) => linha.id)).toContain(outro.id);

    const provisionado = await caller.console.provisionTenant({
      slug: `trpc-${staff.id.slice(0, 8)}`,
      name: 'Cliente pelo tRPC',
      adminEmail: futuroAdmin.email,
    });

    provisionados.push(provisionado.id);

    const auditoria = await sql<{ action: string; tenant_id: string | null; ip: string | null }[]>`
      SELECT action, tenant_id, host(ip) AS ip
      FROM audit_log
      WHERE tenant_id = ${provisionado.id}
      ORDER BY at
    `;

    expect(auditoria.map((linha) => linha.action)).toEqual([
      'tenant.provisioned',
      'membership.invited',
    ]);
    expect(auditoria.every((linha) => linha.tenant_id === provisionado.id)).toBe(true);
    expect(auditoria[0]?.ip).toBe('203.0.113.11');
  });
});
