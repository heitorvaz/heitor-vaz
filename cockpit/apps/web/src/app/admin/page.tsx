import { requireConsoleSession } from '@/server/console-session';
import { PeriodPicker, parsePeriodo } from '@/components/portal/period-picker';
import { TenantsList } from '@/components/console/tenants-list';
import { CostValue } from '@/components/portal/cost-value';
import { formatInteger } from '@/lib/format';

/**
 * Lista de clientes com saude, volume e custo (ARCHITECTURE.md secao 6).
 *
 * A abertura e uma frase com o que existe hoje, e nao uma grade de cartoes iguais: o
 * console tem uma pergunta so na entrada, que e "qual cliente precisa de mim agora"
 * (DESIGN_BRIEF.md secao 6). O total de custo do mes vem depois, subordinado.
 */
export default async function ConsolePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireConsoleSession();

  const params = await searchParams;
  const dias = parsePeriodo(params['dias']);
  const view = await session.caller.console.tenants({ days: dias });

  return (
    <>
      <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Clientes</h1>
          <p className="text-muted-foreground mt-1 max-w-prose text-sm">
            {view.totals.tenants === 0
              ? 'Nenhum cliente provisionado ainda.'
              : `${formatInteger(view.totals.tenants)} cliente(s) provisionado(s), ${formatInteger(view.totals.runs)} execucao(oes) nos ultimos ${dias} dias.`}
          </p>
        </div>
        <PeriodPicker atual={dias} basePath="/admin" />
      </div>

      {view.totals.tenants > 0 && (
        <div className="mb-8">
          <p className="text-muted-foreground text-xs">Custo do mes corrente, todos os clientes</p>
          <CostValue
            costUsd={view.totals.monthCostUsd}
            unpricedRuns={view.totals.unpricedRuns}
            size="destaque"
          />
          <p className="text-muted-foreground mt-1 max-w-prose text-xs">
            Este e o custo de consumo apurado, e nao receita. Nao ha contrato, preco de assinatura
            nem faturamento no modelo de dados, entao um MRR aqui seria um numero inventado.
          </p>
        </div>
      )}

      <TenantsList view={view} dias={dias} />
    </>
  );
}
