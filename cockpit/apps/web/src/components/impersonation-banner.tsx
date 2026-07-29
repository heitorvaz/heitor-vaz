import type { TenantContext } from '@cockpit/db';

/**
 * Banner permanente de impersonation (ARCHITECTURE.md secao 6, bloco Console StartU).
 *
 * Regra: enquanto a sessao for impersonada, o aviso fica na tela o tempo inteiro. Nao
 * e um toast que some, nem algo que o usuario possa fechar, porque o risco e
 * exatamente alguem esquecer que esta agindo dentro da conta de um cliente.
 */
export function ImpersonationBanner({
  context,
  tenantName,
}: {
  readonly context: Pick<TenantContext, 'impersonating' | 'tenantId'>;
  readonly tenantName?: string | null;
}) {
  if (!context.impersonating) {
    return null;
  }

  return (
    <div
      role="alert"
      className="sticky top-0 z-50 flex flex-wrap items-center justify-between gap-3 bg-amber-500 px-4 py-2 text-sm font-medium text-amber-950"
    >
      <span>
        Voce esta agindo como a conta {tenantName ?? context.tenantId}. Tudo o que fizer aqui fica
        registrado na auditoria do cliente.
      </span>
      <form action="/api/impersonation/stop" method="post">
        <button
          type="submit"
          className="rounded-md bg-amber-950/10 px-2.5 py-1 text-xs font-semibold underline-offset-2 hover:underline"
        >
          Encerrar sessao
        </button>
      </form>
    </div>
  );
}
