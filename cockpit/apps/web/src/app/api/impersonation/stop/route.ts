import { NextResponse } from 'next/server';
import { cookies, headers } from 'next/headers';
import { findStartuStaffFlag, stopImpersonation } from '@cockpit/db';
import {
  ACTIVE_TENANT_COOKIE,
  IMPERSONATION_COOKIE,
  getSessionUser,
  readTenantCookies,
} from '@/server/auth/session';
import { getSql } from '@/server/db';

/**
 * Saida da impersonation, disparada pelo botao do banner permanente.
 *
 * Duas decisoes moldam a rota.
 *
 * 1. **O encerramento e auditado antes de os cookies sairem.** Limpar primeiro deixaria
 *    a sessao anonima em caso de falha na escrita, e o `audit_log` ficaria com um inicio
 *    sem o fim correspondente
 * 2. **O papel e reconferido no banco.** Cookie e dado do cliente: qualquer pessoa
 *    consegue forjar `cockpit_impersonating=1`. Isso nao concede acesso a nada, porque
 *    `resolveTenantContext` so aceita impersonation de quem e staff de verdade, mas sem
 *    esta checagem daria para poluir a auditoria com um encerramento inventado
 *
 * O cookie de tenant tambem e removido, e nao so o de impersonation: mante-lo faria a
 * proxima requisicao pedir um tenant do qual o staff nao e membro.
 */
export async function POST(request: Request): Promise<Response> {
  const user = await getSessionUser();
  const origem = new URL(request.url).origin;

  if (user === null) {
    return NextResponse.redirect(new URL('/login', origem), { status: 303 });
  }

  const [cookiesAtuais, requestHeaders, store] = await Promise.all([
    readTenantCookies(),
    headers(),
    cookies(),
  ]);

  const sql = getSql();
  const tenantAtivo = cookiesAtuais.impersonating ? cookiesAtuais.tenantId : null;

  if (tenantAtivo !== null && (await findStartuStaffFlag(sql, user.id))) {
    await stopImpersonation(sql, {
      tenantId: tenantAtivo,
      userId: user.id,
      role: null,
      isStartuStaff: true,
      impersonating: true,
      ip: requestHeaders.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
    });
  }

  store.delete(IMPERSONATION_COOKIE);
  store.delete(ACTIVE_TENANT_COOKIE);

  return NextResponse.redirect(new URL('/admin', origem), { status: 303 });
}
