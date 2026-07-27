import { initTRPC } from '@trpc/server';
import superjson from 'superjson';

/**
 * Inicializacao do tRPC, a API interna do portal.
 *
 * PR 1 entrega o contexto vazio. O `TenantContext`, o resolvedor de permissao e os
 * procedures protegidos entram no PR 3, e e la que passa a valer a regra de que
 * nenhuma query roda sem `tenant_id` (CLAUDE.md secao 4, regra 1).
 */
export interface TrpcContext {
  readonly headers: Headers;
}

export function createTrpcContext(opts: { readonly headers: Headers }): TrpcContext {
  return { headers: opts.headers };
}

const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
});

export const createTrpcRouter = t.router;
export const createCallerFactory = t.createCallerFactory;
export const publicProcedure = t.procedure;
