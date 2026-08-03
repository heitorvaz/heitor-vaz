import { headers } from 'next/headers';
import { listMembershipsForUser } from '@cockpit/db';
import type { TenantContext } from '@cockpit/db';
import { getSql } from './db';
import { getSessionUser, readTenantCookies, resolveTenantContext } from './auth/session';
import { createCaller } from './trpc/root';

/**
 * Ponte entre a sessao do Supabase e o caller do tRPC usado pelos Server Components.
 *
 * As telas do portal sao Server Components e chamam o router direto, sem passar por
 * HTTP. Isso evita um round trip por tela e mantem o dado fora do bundle do cliente,
 * que importa aqui porque parte dele e payload de cliente.
 */

export type PortalCaller = ReturnType<typeof createCaller>;

export interface PortalSession {
  readonly user: { readonly id: string; readonly email: string };
  readonly tenant: TenantContext;
  readonly caller: PortalCaller;
}

/**
 * Motivo pelo qual nao ha sessao utilizavel.
 *
 * Os tres casos levam a telas diferentes, entao nao podem colapsar num booleano:
 * sem Supabase configurado e problema de ambiente, sem login e redirecionamento, e
 * sem membership e um convite que ninguem aceitou.
 */
export type PortalSessionProblem = 'sem-login' | 'sem-membership';

export async function resolvePortalSession(): Promise<PortalSession | PortalSessionProblem> {
  const user = await getSessionUser();

  if (user === null) {
    return 'sem-login';
  }

  const sql = getSql();
  const memberships = await listMembershipsForUser(sql, user.id);
  const cookies = await readTenantCookies();
  const requestHeaders = await headers();

  const tenant = resolveTenantContext({
    user,
    memberships,
    // `is_startu_staff` mora em `users` e o console cross-tenant so entra no PR 11.
    // Ate la o portal trata todo mundo como membro do proprio tenant, que e o caminho
    // conservador: nunca conceder acesso mais amplo do que o PR entregou.
    isStartuStaff: false,
    requestedTenantId: cookies.tenantId,
    impersonating: cookies.impersonating,
    ip: requestHeaders.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
  });

  if (tenant === null) {
    return 'sem-membership';
  }

  return {
    user,
    tenant,
    caller: createCaller({ headers: requestHeaders, tenant }),
  };
}
