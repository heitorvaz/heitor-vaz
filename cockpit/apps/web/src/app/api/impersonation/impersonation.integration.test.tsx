import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Sql } from 'postgres';
import { createConnection } from '@cockpit/db';
import { databaseAvailable } from '@cockpit/db/testing/database-available';
import type * as sessionModule from '@/server/auth/session';
import {
  cleanupCreated,
  createMembership,
  createTenant,
  createUser,
} from '@cockpit/db/testing/fixtures';
import { ACTIVE_TENANT_COOKIE, IMPERSONATION_COOKIE } from '@/server/auth/session';
import { ImpersonationBanner } from '@/components/impersonation-banner';

/**
 * Impersonation pelo console (ARCHITECTURE.md secao 6, e PR 3).
 *
 * O PR 11 nao reescreve a impersonation: ele liga a que ja existia a uma interface. Por
 * isso o que este teste precisa provar nao e a auditoria em si, ja coberta em
 * `packages/db/src/tenancy.integration.test.ts`, e sim que **a entrada pelo console
 * continua passando por ela**, e que a saida da porta da frente e 404 para quem nao e
 * staff.
 *
 * Os cookies sao dublados porque `cookies()` do Next so existe dentro de uma requisicao
 * real. Tudo o que decide acesso continua vindo do banco.
 */

const temBanco = await databaseAvailable();
const suite = temBanco ? describe : describe.skip;

const sql: Sql = createConnection({ max: 4 });

let sessaoAtual: { id: string; email: string } | null = null;
const cookiesGravados = new Map<string, string>();
const cookiesLidos = new Map<string, string>();

vi.mock('@/server/auth/supabase', () => ({
  createSupabaseServerClient: async () => null,
  readSupabaseEnv: () => null,
}));

vi.mock('@/server/auth/session', async (importOriginal) => {
  const original = await importOriginal<typeof sessionModule>();

  return {
    ...original,
    getSessionUser: async () => sessaoAtual,
    readTenantCookies: async () => ({
      tenantId: cookiesLidos.get(original.ACTIVE_TENANT_COOKIE) ?? null,
      impersonating: cookiesLidos.get(original.IMPERSONATION_COOKIE) === '1',
    }),
  };
});

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-forwarded-for': '203.0.113.44' }),
  cookies: async () => ({
    get: (nome: string) => {
      const value = cookiesLidos.get(nome);

      return value === undefined ? undefined : { name: nome, value };
    },
    set: (nome: string, valor: string) => {
      cookiesGravados.set(nome, valor);
    },
    delete: (nome: string) => {
      cookiesGravados.delete(nome);
      cookiesLidos.delete(nome);
    },
  }),
}));

const { POST: iniciar } = await import('./start/route');
const { POST: encerrar } = await import('./stop/route');

afterAll(async () => {
  if (temBanco) {
    await cleanupCreated(sql);
  }

  await sql.end({ timeout: 5 });
});

beforeEach(() => {
  sessaoAtual = null;
  cookiesGravados.clear();
  cookiesLidos.clear();
});

function pedido(tenantId: string, motivo?: string): Request {
  const form = new FormData();
  form.set('tenantId', tenantId);

  if (motivo !== undefined) {
    form.set('reason', motivo);
  }

  return new Request('http://localhost:3000/api/impersonation/start', {
    method: 'POST',
    body: form,
  });
}

suite('impersonation pela porta do console', () => {
  it('staff entra na conta do cliente e a entrada fica registrada com o tenant alvo', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const cliente = await createTenant(sql);

    sessaoAtual = { id: staff.id, email: staff.email };

    const resposta = await iniciar(pedido(cliente.id, 'chamado 4821'));

    expect(resposta.status).toBe(303);
    expect(cookiesGravados.get(ACTIVE_TENANT_COOKIE)).toBe(cliente.id);
    expect(cookiesGravados.get(IMPERSONATION_COOKIE)).toBe('1');

    const registros = await sql<
      { action: string; tenant_id: string; actor_type: string; after: { reason: string } | null }[]
    >`
      SELECT action, tenant_id, actor_type::text AS actor_type, after
      FROM audit_log
      WHERE tenant_id = ${cliente.id}
      ORDER BY at
    `;

    expect(registros.map((linha) => linha.action)).toEqual(['tenant.impersonation_started']);
    expect(registros[0]?.actor_type).toBe('startu');
    expect(registros[0]?.after?.reason).toBe('chamado 4821');
  });

  it('admin de tenant recebe 404 ao tentar entrar em qualquer conta, inclusive na propria', async () => {
    const [alfa, beta] = await Promise.all([createTenant(sql), createTenant(sql)]);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: alfa.id, userId: admin.id, role: 'admin' });

    sessaoAtual = { id: admin.id, email: admin.email };

    for (const alvo of [alfa.id, beta.id]) {
      const resposta = await iniciar(pedido(alvo));

      expect(resposta.status).toBe(404);
    }

    expect(cookiesGravados.size).toBe(0);

    const registros = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total
      FROM audit_log
      WHERE actor_id = ${admin.id} AND action LIKE 'tenant.impersonation%'
    `;

    expect(registros[0]?.total).toBe('0');
  });

  it('cookie forjado por quem nao e staff nao vira encerramento auditado', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    sessaoAtual = { id: admin.id, email: admin.email };
    cookiesLidos.set(ACTIVE_TENANT_COOKIE, tenant.id);
    cookiesLidos.set(IMPERSONATION_COOKIE, '1');

    const resposta = await encerrar(
      new Request('http://localhost:3000/api/impersonation/stop', { method: 'POST' }),
    );

    expect(resposta.status).toBe(303);

    const registros = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total
      FROM audit_log
      WHERE actor_id = ${admin.id} AND action = 'tenant.impersonation_stopped'
    `;

    expect(registros[0]?.total).toBe('0');
  });

  it('staff encerra a sessao, a saida e auditada e os dois cookies somem', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const cliente = await createTenant(sql);

    sessaoAtual = { id: staff.id, email: staff.email };
    cookiesLidos.set(ACTIVE_TENANT_COOKIE, cliente.id);
    cookiesLidos.set(IMPERSONATION_COOKIE, '1');
    cookiesGravados.set(ACTIVE_TENANT_COOKIE, cliente.id);
    cookiesGravados.set(IMPERSONATION_COOKIE, '1');

    const resposta = await encerrar(
      new Request('http://localhost:3000/api/impersonation/stop', { method: 'POST' }),
    );

    expect(resposta.status).toBe(303);
    expect(resposta.headers.get('location')).toContain('/admin');
    expect(cookiesGravados.size).toBe(0);

    const registros = await sql<{ action: string }[]>`
      SELECT action FROM audit_log
      WHERE tenant_id = ${cliente.id} AND actor_id = ${staff.id}
    `;

    expect(registros.map((linha) => linha.action)).toEqual(['tenant.impersonation_stopped']);
  });
});

describe('banner permanente de impersonation', () => {
  it('avisa em nome de quem a sessao age e oferece a saida, sem botao de fechar', () => {
    const html = renderToStaticMarkup(
      <ImpersonationBanner
        context={{ impersonating: true, tenantId: 'ec52e3f4-0000-4000-8000-000000000001' }}
        tenantName="Acme Industria"
      />,
    );

    expect(html).toContain('Acme Industria');
    expect(html).toContain('registrado na auditoria');
    expect(html).toContain('/api/impersonation/stop');
    // O uuid nao aparece quando ha nome: quem le o aviso e uma pessoa.
    expect(html).not.toContain('ec52e3f4');
    // Nao existe dispensar. O risco e justamente alguem esquecer que esta la dentro.
    expect(html).not.toContain('Dispensar');
  });

  it('fora da impersonation nao existe banner nenhum na marcacao', () => {
    const html = renderToStaticMarkup(
      <ImpersonationBanner context={{ impersonating: false, tenantId: 'qualquer' }} />,
    );

    expect(html).toBe('');
  });
});
