import { TRPCError, initTRPC } from '@trpc/server';
import superjson from 'superjson';
import type { Permission } from '@cockpit/core';
import { can } from '@cockpit/core';
import type { TenantContext } from '@cockpit/db';
import { withTenantContext } from '@cockpit/db';
import type { TransactionSql } from 'postgres';
import { getSql } from '../db';

/**
 * Inicializacao do tRPC, a API interna do portal.
 *
 * A partir do PR 7 o contexto carrega o `TenantContext` resolvido da sessao. Nenhum
 * procedure de dado roda sem ele, que e como a regra 1 do CLAUDE.md secao 4 fica
 * imposta pelo tipo, e nao pela disciplina de quem escreve a rota.
 */
export interface TrpcContext {
  readonly headers: Headers;
  /** Null quando nao ha sessao, ou quando o usuario nao tem membership ativa. */
  readonly tenant: TenantContext | null;
}

export function createTrpcContext(opts: {
  readonly headers: Headers;
  readonly tenant?: TenantContext | null;
}): TrpcContext {
  return { headers: opts.headers, tenant: opts.tenant ?? null };
}

const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
});

export const createTrpcRouter = t.router;
export const createCallerFactory = t.createCallerFactory;
export const publicProcedure = t.procedure;

/**
 * Procedure autenticado, com transacao aberta na identidade do ator.
 *
 * O `tx` que chega ao resolver ja teve `SET LOCAL ROLE authenticated` e os claims
 * publicados na sessao do Postgres, entao as politicas de RLS valem dentro dele. Uma
 * transacao por chamada e proposital: e o escopo em que a configuracao vive e morre,
 * sem vazar para a proxima query que pegar a mesma conexao do pool.
 */
export const tenantProcedure = t.procedure.use(async ({ ctx, next }) => {
  if (ctx.tenant === null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Sessao ausente ou sem acesso a nenhum tenant.',
    });
  }

  const tenant = ctx.tenant;

  return withTenantContext(getSql(), tenant, (tx: TransactionSql) =>
    next({ ctx: { ...ctx, tenant, tx } }),
  );
});

/**
 * Exige uma permissao especifica alem da sessao.
 *
 * Dentro do tenant o codigo correto e 403: a pessoa esta autenticada e o recurso
 * existe. O 404 que a spec pede e exclusivo das rotas do console cross-tenant, onde a
 * propria existencia da area nao pode ser revelada (DESIGN_BRIEF.md secao 6).
 */
export function requirePermission(permission: Permission) {
  return tenantProcedure.use(({ ctx, next }) => {
    const allowed = can(
      {
        userId: ctx.tenant.userId,
        isStartuStaff: ctx.tenant.isStartuStaff,
        role: ctx.tenant.role,
        impersonating: ctx.tenant.impersonating,
      },
      permission,
    );

    if (!allowed) {
      throw new TRPCError({ code: 'FORBIDDEN', message: `Acao nao permitida: ${permission}.` });
    }

    return next();
  });
}
