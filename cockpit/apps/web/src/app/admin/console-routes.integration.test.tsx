import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Sql } from 'postgres';
import { createConnection } from '@cockpit/db';
import { databaseAvailable } from '@cockpit/db/testing/database-available';
import type * as sessionModule from '@/server/auth/session';
import {
  cleanupCreated,
  createAgent,
  createMembership,
  createTenant,
  createUser,
} from '@cockpit/db/testing/fixtures';

/**
 * Criterio de aceite do PR 11: **usuario sem `is_startu_staff` recebe 404 em toda rota
 * do console, nao 403.**
 *
 * Sem Playwright neste ambiente, o teste segue o caminho de
 * `components/portal/agents-list.integration.test.tsx`: atores reais no banco, RLS
 * ligada, e a asercao sobre o que a rota **entrega**. Aqui isso significa duas coisas
 * diferentes para os dois atores:
 *
 * - para o admin comum, a rota lanca o erro de 404 do Next, com o digest
 *   `NEXT_HTTP_ERROR_FALLBACK;404`. E o mesmo objeto que o framework converte em
 *   resposta 404, entao afirmar sobre ele e afirmar sobre o codigo devolvido
 * - para o staff, a rota renderiza, e o HTML entregue contem o cliente do outro tenant
 *
 * A unica coisa dublada e `getSessionUser`, pelo motivo ja registrado no PR 7: o magic
 * link do Supabase exige uma instancia real para emitir o cookie assinado, e um desvio
 * de autenticacao no teste seria um buraco pior que a ausencia dele. Tudo o que decide
 * acesso continua vindo do banco: `is_startu_staff` e lido de `users` e as leituras
 * passam pelas policies.
 */

const temBanco = await databaseAvailable();
const suite = temBanco ? describe : describe.skip;

const sql: Sql = createConnection({ max: 4 });

/** Usuario que `getSessionUser` devolve na chamada corrente. */
let sessaoAtual: { id: string; email: string } | null = null;

vi.mock('@/server/auth/supabase', () => ({
  createSupabaseServerClient: async () => null,
  readSupabaseEnv: () => null,
}));

vi.mock('@/server/auth/session', async (importOriginal) => {
  const original = await importOriginal<typeof sessionModule>();

  return {
    ...original,
    getSessionUser: async () => sessaoAtual,
    readTenantCookies: async () => ({ tenantId: null, impersonating: false }),
  };
});

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ 'x-forwarded-for': '203.0.113.10' }),
  cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
}));

const { default: ConsoleLayout } = await import('./layout');
const { default: ConsolePage } = await import('./page');
const { default: PrecosPage } = await import('./precos/page');
const { default: FilasPage } = await import('./filas/page');
const { default: ProvisionarPage } = await import('./provisionar/page');

afterAll(async () => {
  if (temBanco) {
    await cleanupCreated(sql);
  }

  await sql.end({ timeout: 5 });
});

beforeEach(() => {
  sessaoAtual = null;
});

/** Digest que o Next usa para transformar `notFound()` em resposta 404. */
const DIGEST_404 = 'NEXT_HTTP_ERROR_FALLBACK;404';

const rotas = [
  { nome: 'layout', abrir: () => ConsoleLayout({ children: null }) },
  { nome: 'clientes', abrir: () => ConsolePage({ searchParams: Promise.resolve({}) }) },
  { nome: 'precos', abrir: () => PrecosPage({ searchParams: Promise.resolve({}) }) },
  { nome: 'filas', abrir: () => FilasPage({ searchParams: Promise.resolve({}) }) },
  { nome: 'provisionar', abrir: () => ProvisionarPage({ searchParams: Promise.resolve({}) }) },
] as const;

suite('guarda das rotas do console', () => {
  it('admin de tenant recebe 404 em toda rota do console, e nunca um 403', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    sessaoAtual = { id: admin.id, email: admin.email };

    for (const rota of rotas) {
      const erro = await capturarErro(rota.abrir);

      expect(erro, `rota ${rota.nome} deveria recusar`).not.toBeNull();
      expect((erro as { digest?: string }).digest, `rota ${rota.nome}`).toBe(DIGEST_404);
      // 403 diria que a area existe. O criterio de aceite proibe exatamente isso.
      expect(JSON.stringify(erro)).not.toContain('403');
    }
  });

  it('visitante sem sessao tambem recebe 404, e nao um redirecionamento para o login', async () => {
    sessaoAtual = null;

    const erro = await capturarErro(rotas[0].abrir);

    expect((erro as { digest?: string }).digest).toBe(DIGEST_404);
  });

  it('staff abre o console e ve no HTML entregue o cliente de outro tenant', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const tenant = await createTenant(sql, { name: 'Cliente Visivel No Console' });

    await createAgent(sql, { tenantId: tenant.id, key: 'agente-do-cliente' });

    sessaoAtual = { id: staff.id, email: staff.email };

    const html = renderToStaticMarkup(
      await ConsolePage({ searchParams: Promise.resolve({}) as never }),
    );

    expect(html).toContain('Cliente Visivel No Console');
    // Cliente com agente e sem admin precisa aparecer com a acao, e nao como saudavel.
    expect(html).toContain('sem administrador');
  });

  it('a mesma tela nao entrega nada quando quem pede e o admin do proprio tenant', async () => {
    const tenant = await createTenant(sql, { name: 'Cliente Que Nao Vaza' });
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    sessaoAtual = { id: admin.id, email: admin.email };

    const erro = await capturarErro(() =>
      ConsolePage({ searchParams: Promise.resolve({}) as never }),
    );

    expect((erro as { digest?: string }).digest).toBe(DIGEST_404);
  });
});

async function capturarErro(abrir: () => unknown): Promise<unknown> {
  try {
    await abrir();

    return null;
  } catch (error) {
    return error;
  }
}
