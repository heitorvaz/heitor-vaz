import Link from 'next/link';
import type { ConsoleTenantsView } from '@cockpit/db';
import { CostValue } from '@/components/portal/cost-value';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { formatInteger, formatSince } from '@/lib/format';
import { resolveTenantHealth } from '@/lib/console-health';

/**
 * Lista de clientes do console, sem sessao e sem acesso a dado.
 *
 * Recebe as linhas ja lidas pelo repositorio e apenas desenha, pelo mesmo motivo de
 * `AgentsList`: o teste consegue renderizar a tela de verdade com um ator real e
 * afirmar sobre o HTML entregue, sem navegador.
 *
 * Duas decisoes de leitura, as duas herdadas do briefing.
 *
 * 1. **A saude vem antes do numero.** A primeira coisa da linha e a frase que diz o que
 *    fazer com aquele cliente, e nao o volume. Um cliente com muito volume e sem admin
 *    continua sendo um problema
 * 2. **O custo do mes ocupa o lugar do MRR de consumo.** A spec pede MRR, mas nada no
 *    schema permite deriva-lo: nao existe contrato nem faturamento em nenhum dos doze
 *    PRs. O rotulo diz "custo do mes" porque e isso que o numero e
 */
export function TenantsList({
  view,
  dias,
}: {
  readonly view: ConsoleTenantsView;
  readonly dias: number;
}) {
  if (view.tenants.length === 0) {
    return (
      <EmptyState
        title="Nenhum cliente provisionado ainda"
        description="O console comeca vazio. Provisione o primeiro cliente e convide o administrador dele para que a conta passe a receber telemetria."
        action={{ label: 'Provisionar cliente', href: '/admin/provisionar' }}
      />
    );
  }

  return (
    <ul className="divide-border divide-y border-y">
      {view.tenants.map((tenant) => {
        const saude = resolveTenantHealth(tenant);

        return (
          <li key={tenant.id} className="py-4">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:gap-6">
              <div className="min-w-0 lg:flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-medium">{tenant.name}</span>
                  <Badge tone={saude.tone}>{saude.label}</Badge>
                </div>
                <p className="text-muted-foreground mt-1 truncate text-xs">
                  {tenant.slug} · {formatInteger(tenant.activeMembers)} membro(s) ativo(s) ·{' '}
                  {formatInteger(tenant.agents)} agente(s)
                </p>
                <p className="text-muted-foreground mt-1 max-w-prose text-xs">{saude.detail}</p>
              </div>

              <div className="lg:w-36 lg:shrink-0">
                <p className="text-muted-foreground text-xs">Ultima telemetria</p>
                <p className="text-sm">{formatSince(tenant.lastSeenAt)}</p>
              </div>

              <div className="lg:w-32 lg:shrink-0">
                <p className="text-muted-foreground text-xs">Execucoes em {dias} dias</p>
                <p className="tabular text-sm">
                  {formatInteger(tenant.runs)}
                  {tenant.runsError > 0 && (
                    <span className="text-danger"> · {formatInteger(tenant.runsError)} erro</span>
                  )}
                </p>
              </div>

              <div className="lg:w-44 lg:shrink-0">
                <p className="text-muted-foreground text-xs">Custo do mes</p>
                <CostValue
                  costUsd={tenant.monthCostUsd}
                  unpricedRuns={tenant.monthUnpricedRuns}
                  className="text-sm"
                />
              </div>

              <div className="flex gap-3 lg:w-40 lg:shrink-0 lg:justify-end">
                {tenant.admins === 0 && (
                  <Link
                    href={`/admin/provisionar?tenantId=${tenant.id}`}
                    className="text-accent text-sm font-medium underline underline-offset-4"
                  >
                    Convidar admin
                  </Link>
                )}
                <ImpersonationForm tenantId={tenant.id} tenantName={tenant.name} />
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Entrada da impersonation.
 *
 * E um formulario com POST, e nao um link, porque a acao muda estado e grava auditoria.
 * O motivo e opcional e vai junto para o `audit_log`: quem le a auditoria seis meses
 * depois precisa saber por que alguem entrou na conta do cliente.
 */
function ImpersonationForm({
  tenantId,
  tenantName,
}: {
  readonly tenantId: string;
  readonly tenantName: string;
}) {
  return (
    <form action="/api/impersonation/start" method="post" className="flex items-start gap-2">
      <input type="hidden" name="tenantId" value={tenantId} />
      <label className="sr-only" htmlFor={`motivo-${tenantId}`}>
        Motivo do acesso a conta {tenantName}
      </label>
      <input
        id={`motivo-${tenantId}`}
        name="reason"
        type="text"
        placeholder="Motivo"
        className="border-border w-28 rounded-md border px-2 py-1 text-xs"
      />
      <button
        type="submit"
        className="border-border rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap"
      >
        Acessar conta
      </button>
    </form>
  );
}
