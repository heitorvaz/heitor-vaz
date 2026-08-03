import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { listMembershipsForUser } from '@cockpit/db';
import { appRouter } from '@/server/trpc/root';
import { createTrpcContext } from '@/server/trpc/trpc';
import { getSql } from '@/server/db';
import { getSessionUser, readTenantCookies, resolveTenantContext } from '@/server/auth/session';

/**
 * Borda HTTP do tRPC.
 *
 * As telas do portal falam com o router por chamada direta, sem HTTP. Esta rota existe
 * para consumidor externo e para o `health.ping`, e por isso tambem resolve a sessao:
 * um procedure de dado chamado por aqui precisa do mesmo `TenantContext` que teria
 * dentro de um Server Component, nunca de um contexto mais permissivo.
 */
async function resolveTenant() {
  const user = await getSessionUser();

  if (user === null) {
    return null;
  }

  const memberships = await listMembershipsForUser(getSql(), user.id);
  const cookies = await readTenantCookies();

  return resolveTenantContext({
    user,
    memberships,
    isStartuStaff: false,
    requestedTenantId: cookies.tenantId,
    impersonating: cookies.impersonating,
  });
}

function handler(req: Request): Promise<Response> {
  return fetchRequestHandler({
    endpoint: '/api/trpc',
    req,
    router: appRouter,
    createContext: async () =>
      createTrpcContext({ headers: req.headers, tenant: await resolveTenant() }),
  });
}

export { handler as GET, handler as POST };
