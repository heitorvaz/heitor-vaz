import { headers } from 'next/headers';
import { findStartuStaffFlag, findTenantName, listMembershipsForUser } from '@cockpit/db';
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
  /** Nome do tenant, para o banner de impersonation nao mostrar um uuid a um humano. */
  readonly tenantName: string | null;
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

  const [memberships, ehStaff, cookies, requestHeaders] = await Promise.all([
    listMembershipsForUser(sql, user.id),
    // A partir do PR 11 o portal le `is_startu_staff` de verdade. Isso nao amplia acesso
    // sozinho: sem membership e sem impersonation ativa, `resolveTenantContext` continua
    // devolvendo null e o staff ve o mesmo aviso de conta sem vinculo. O que muda e que
    // a impersonation iniciada no console passa a resolver para um contexto valido.
    findStartuStaffFlag(sql, user.id),
    readTenantCookies(),
    headers(),
  ]);

  const tenant = resolveTenantContext({
    user,
    memberships,
    isStartuStaff: ehStaff,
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
    // Uma consulta a mais so quando ela muda alguma coisa na tela: fora da
    // impersonation o nome do tenant nao aparece em lugar nenhum do shell.
    tenantName: tenant.impersonating ? await findTenantName(sql, user.id, tenant.tenantId) : null,
    caller: createCaller({ headers: requestHeaders, tenant }),
  };
}
