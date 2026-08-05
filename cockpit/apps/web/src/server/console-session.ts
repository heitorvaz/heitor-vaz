import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { can } from '@cockpit/core';
import type { ConsoleContext } from '@cockpit/db';
import { findStartuStaffFlag } from '@cockpit/db';
import { getSql } from './db';
import { getSessionUser, readTenantCookies } from './auth/session';
import { createCaller } from './trpc/root';

/**
 * Sessao do Console StartU (ARCHITECTURE.md secao 6, bloco Console StartU).
 *
 * A guarda de rota do console e o unico lugar do sistema que responde **404** para uma
 * pessoa autenticada. Dentro do portal o codigo certo continua sendo 403, porque o
 * recurso existe e a pessoa esta la; aqui a propria existencia da area nao pode ser
 * revelada (DESIGN_BRIEF.md secao 6, e criterio de aceite do PR 11).
 *
 * Quem decide nao e esta camada: `is_startu_staff` vem do banco e a regra de acesso vem
 * de `can(..., 'console.access')` em packages/core, a mesma que a RLS espelha. Um staff
 * que esta impersonando um cliente **perde** o console dentro daquela sessao, e isso ja
 * estava escrito no dominio desde o PR 3.
 */

export type ConsoleCaller = ReturnType<typeof createCaller>;

export interface ConsoleSession {
  readonly user: { readonly id: string; readonly email: string };
  readonly context: ConsoleContext;
  readonly caller: ConsoleCaller;
}

export async function resolveConsoleSession(): Promise<ConsoleSession | null> {
  const user = await getSessionUser();

  if (user === null) {
    return null;
  }

  const [ehStaff, cookies, requestHeaders] = await Promise.all([
    findStartuStaffFlag(getSql(), user.id),
    readTenantCookies(),
    headers(),
  ]);

  const permitido = can(
    {
      userId: user.id,
      isStartuStaff: ehStaff,
      role: null,
      impersonating: cookies.impersonating,
    },
    'console.access',
  );

  if (!permitido) {
    return null;
  }

  const context: ConsoleContext = {
    userId: user.id,
    ip: requestHeaders.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
  };

  return {
    user,
    context,
    caller: createCaller({ headers: requestHeaders, tenant: null, console: context }),
  };
}

/**
 * Guarda usada por toda rota do console.
 *
 * `notFound()` produz a resposta 404 do Next, identica a de um endereco que nao existe.
 * Nao ha ramo que devolva 403, de proposito.
 */
export async function requireConsoleSession(): Promise<ConsoleSession> {
  const session = await resolveConsoleSession();

  if (session === null) {
    notFound();
  }

  return session;
}
