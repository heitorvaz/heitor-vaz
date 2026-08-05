import { NextResponse } from 'next/server';
import { cookies, headers } from 'next/headers';
import { NotStartuStaffError, startImpersonation } from '@cockpit/db';
import { ACTIVE_TENANT_COOKIE, IMPERSONATION_COOKIE, getSessionUser } from '@/server/auth/session';
import { getSql } from '@/server/db';

/**
 * Entrada da impersonation, disparada pelo console (ARCHITECTURE.md secao 6).
 *
 * A auditoria e a verificacao de papel vivem em `startImpersonation`, do PR 3: ele
 * confere `is_startu_staff` no banco e grava `audit_log` com o tenant alvo **na mesma
 * transacao**. Se o registro falhar, a sessao nao comeca. Esta rota so traduz isso em
 * cookie e redirecionamento.
 *
 * Recusa e 404, e nao 403, pela mesma razao das telas do console: a existencia da area
 * cross tenant nao e revelada.
 */
export async function POST(request: Request): Promise<Response> {
  const user = await getSessionUser();

  if (user === null) {
    return new NextResponse(null, { status: 404 });
  }

  const form = await request.formData();
  const tenantId = String(form.get('tenantId') ?? '').trim();
  const motivo = String(form.get('reason') ?? '').trim();

  if (tenantId === '') {
    return new NextResponse(null, { status: 404 });
  }

  const requestHeaders = await headers();

  try {
    await startImpersonation(getSql(), {
      staffUserId: user.id,
      targetTenantId: tenantId,
      ...(motivo === '' ? {} : { reason: motivo }),
      ip: requestHeaders.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
    });
  } catch (error) {
    if (error instanceof NotStartuStaffError) {
      return new NextResponse(null, { status: 404 });
    }

    throw error;
  }

  const store = await cookies();

  // `httpOnly` e `sameSite: lax` porque estes dois cookies decidem em nome de quem a
  // aplicacao age. Script nenhum precisa le-los, e requisicao vinda de outro site nao
  // pode carrega-los num POST.
  const opcoes = { httpOnly: true, sameSite: 'lax', path: '/', secure: ehProducao() } as const;

  store.set(ACTIVE_TENANT_COOKIE, tenantId, opcoes);
  store.set(IMPERSONATION_COOKIE, '1', opcoes);

  return NextResponse.redirect(new URL('/', new URL(request.url).origin), { status: 303 });
}

function ehProducao(): boolean {
  return process.env.NODE_ENV === 'production';
}
