import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { TRPCError } from '@trpc/server';
import { resolvePortalSession } from '@/server/portal-session';
import { PeriodPicker, parsePeriodo } from '@/components/portal/period-picker';
import { VolumeCostChart } from '@/components/charts/volume-cost-chart';
import { CostValue } from '@/components/portal/cost-value';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { Panel, SectionTitle } from '@/components/ui/panel';
import { cn } from '@/lib/utils';
import {
  formatDateTime,
  formatDuration,
  formatInteger,
  formatSince,
  formatSuccessRate,
  formatTokens,
} from '@/lib/format';
import { agentStatusLabel, platformLabel, runStatusLabel } from '@/lib/vocabulary';

/**
 * Detalhe do agente (ARCHITECTURE.md secao 6).
 *
 * O bloco de erros e o que muda a vida de quem opera: 400 execucoes falhando pelo mesmo
 * motivo viram uma linha com contador, e nao 400 linhas (DESIGN_BRIEF.md secao 6). O
 * agrupamento acontece no banco, por assinatura da mensagem com numero e uuid
 * normalizados.
 */
export default async function AgenteDetalhePage({
  params,
  searchParams,
}: {
  params: Promise<{ agentId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await resolvePortalSession();

  if (typeof session === 'string') {
    redirect(session === 'sem-login' ? '/login' : '/');
  }

  const { agentId } = await params;
  const dias = parsePeriodo((await searchParams)['dias']);

  const detalhe = await session.caller.portal
    .agent({ agentId, days: dias })
    .catch((error: unknown) => {
      if (error instanceof TRPCError && error.code === 'NOT_FOUND') {
        return null;
      }

      throw error;
    });

  if (detalhe === null) {
    notFound();
  }

  const execucoes = await session.caller.portal.runs({ agentId, days: dias, limit: 25 });

  const { agent } = detalhe;
  const status = agentStatusLabel(agent.status);
  const sucesso = formatSuccessRate(agent.runsSuccess, agent.runs);
  const maiorFaixa = detalhe.latency.reduce((max, faixa) => Math.max(max, faixa.runs), 0);

  return (
    <>
      <Link href="/agentes" className="text-muted-foreground text-sm hover:underline">
        Agentes
      </Link>

      <div className="mt-2 mb-8 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-xl font-semibold tracking-tight">{agent.name ?? agent.key}</h1>
            <Badge tone={status.tone}>{status.label}</Badge>
          </div>
          <p className="text-muted-foreground mt-1 text-sm">
            {agent.key} · {platformLabel(agent.platform)} · ultima execucao{' '}
            {formatSince(agent.lastSeenAt)}
          </p>
        </div>

        <PeriodPicker atual={dias} basePath={`/agentes/${agentId}`} />
      </div>

      <dl className="divide-border grid gap-px divide-y sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4">
        <Metric termo="Execucoes" valor={formatInteger(agent.runs)} />
        <Metric
          termo="Taxa de sucesso"
          valor={sucesso.text}
          nota={
            agent.runs > 0 && !sucesso.confiavel
              ? 'amostra pequena demais para tirar conclusao'
              : undefined
          }
        />
        <Metric
          termo="Latencia p50 e p95"
          valor={
            detalhe.p50Ms === null
              ? 'sem duracao'
              : `${formatDuration(detalhe.p50Ms)} / ${formatDuration(detalhe.p95Ms)}`
          }
        />
        <div className="py-4 sm:px-5 sm:py-0 sm:first:pl-0">
          <dt className="text-muted-foreground text-sm">Custo no periodo</dt>
          <dd className="mt-1">
            <CostValue costUsd={agent.costUsd} unpricedRuns={agent.unpricedRuns} />
          </dd>
        </div>
      </dl>

      <Panel className="mt-8 p-6">
        <SectionTitle>Execucoes e custo por dia</SectionTitle>
        {detalhe.series.length === 0 ? (
          <EmptyState
            title="Nenhuma execucao no periodo escolhido"
            description="Isto pode ser o filtro, e nao o agente. Amplie a janela antes de concluir que ele parou."
          />
        ) : (
          <VolumeCostChart points={detalhe.series} />
        )}
      </Panel>

      <div className="mt-10 grid gap-10 lg:grid-cols-2">
        <div>
          <SectionTitle hint="Faixas em degraus, e nao de largura igual: a duracao varia em ordens de grandeza e faixa uniforme empilharia tudo na primeira barra.">
            Distribuicao de latencia
          </SectionTitle>

          {maiorFaixa === 0 ? (
            <EmptyState
              title="Nenhuma execucao com duracao informada"
              description="A origem nao reportou duracao nas execucoes deste periodo. O campo e opcional no evento canonico."
            />
          ) : (
            <ul className="space-y-2">
              {detalhe.latency.map((faixa) => (
                <li key={faixa.label} className="flex items-center gap-3">
                  <span className="text-muted-foreground w-28 shrink-0 text-xs">{faixa.label}</span>
                  <span className="bg-muted h-2.5 min-w-0 flex-1 overflow-hidden rounded-full">
                    <span
                      className="bg-series-3 block h-full rounded-full"
                      style={{ width: `${Math.round((faixa.runs / maiorFaixa) * 100)}%` }}
                    />
                  </span>
                  <span className="tabular w-12 shrink-0 text-right text-xs">
                    {formatInteger(faixa.runs)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div>
          <SectionTitle hint="Custo por modelo sai dos passos de LLM da execucao. Passo sem preco no catalogo aparece marcado em vez de contar como zero.">
            Consumo por modelo
          </SectionTitle>

          {detalhe.byModel.length === 0 ? (
            <EmptyState
              title="Nenhum passo de modelo registrado"
              description="Este agente nao reportou passos do tipo modelo no periodo, ou a origem envia apenas o total da execucao sem detalhar os passos."
            />
          ) : (
            <ul className="divide-border divide-y">
              {detalhe.byModel.map((linha) => (
                <li
                  key={`${linha.provider ?? 'sem-provider'}-${linha.model ?? 'sem-modelo'}`}
                  className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">
                      {linha.model ?? 'modelo nao informado'}
                    </p>
                    <p className="text-muted-foreground text-xs">
                      {linha.provider ?? 'provider nao informado'} · {formatTokens(linha.tokensIn)}{' '}
                      entrada / {formatTokens(linha.tokensOut)} saida
                      {linha.tokensCached > 0 && (
                        <> · {formatTokens(linha.tokensCached)} em cache</>
                      )}
                    </p>
                  </div>
                  <CostValue
                    costUsd={linha.costUsd}
                    unpricedRuns={linha.unpricedRuns}
                    className="text-sm"
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="mt-10">
        <SectionTitle hint="Agrupados por assinatura da mensagem. Identificadores variaveis sao normalizados, entao a mesma falha repetida vira uma linha com contador.">
          Erros recorrentes
        </SectionTitle>

        {detalhe.errorSignatures.length === 0 ? (
          <EmptyState
            title="Nenhuma execucao com erro no periodo"
            description="Vale conferir se o periodo cobre a janela que voce quer auditar antes de considerar o agente saudavel."
          />
        ) : (
          <ul className="divide-border divide-y border-y">
            {detalhe.errorSignatures.map((erro) => (
              <li key={`${erro.code ?? 'sem-codigo'}-${erro.signature}`} className="py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <p className="min-w-0 flex-1 text-sm">
                    <span className="text-danger font-medium">{erro.code ?? 'sem codigo'}</span>{' '}
                    <span className="text-muted-foreground">{erro.signature}</span>
                  </p>
                  <span className="tabular shrink-0 text-sm font-medium">
                    {formatInteger(erro.runs)}x
                  </span>
                </div>
                <p className="text-muted-foreground mt-1 text-xs">
                  ultima vez {formatSince(erro.lastSeenAt)} ·{' '}
                  <Link
                    href={`/execucoes/${erro.sampleRunId}?em=${erro.sampleStartedAt.toISOString()}`}
                    className="hover:underline"
                  >
                    abrir uma execucao que falhou assim
                  </Link>
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="mt-10">
        <SectionTitle>Execucoes recentes</SectionTitle>

        {execucoes.items.length === 0 ? (
          <EmptyState
            title="Nenhuma execucao no periodo escolhido"
            description="Amplie a janela de tempo para ver execucoes mais antigas deste agente."
          />
        ) : (
          <ul className="divide-border divide-y border-y">
            {execucoes.items.map((run) => {
              const rotulo = runStatusLabel(run.status);

              return (
                <li key={run.id}>
                  <Link
                    href={`/execucoes/${run.id}?em=${run.startedAt.toISOString()}`}
                    className="hover:bg-muted/60 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md px-2 py-3 transition-colors"
                  >
                    <Badge tone={rotulo.tone} className={cn('shrink-0')}>
                      {rotulo.label}
                    </Badge>
                    <span className="tabular text-sm">{formatDateTime(run.startedAt)}</span>
                    <span className="text-muted-foreground tabular text-sm">
                      {formatDuration(run.durationMs)}
                    </span>
                    <span className="ml-auto text-sm">
                      <CostValue
                        costUsd={run.costUsd}
                        unpricedRuns={run.pricingSource === 'unpriced' ? 1 : 0}
                      />
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </>
  );
}

function Metric({
  termo,
  valor,
  nota,
}: {
  readonly termo: string;
  readonly valor: string;
  readonly nota?: string | undefined;
}) {
  return (
    <div className="py-4 sm:px-5 sm:py-0 sm:first:pl-0">
      <dt className="text-muted-foreground text-sm">{termo}</dt>
      <dd className="tabular mt-1 text-base font-medium">{valor}</dd>
      {nota !== undefined && <p className="text-muted-foreground mt-1 text-xs">{nota}</p>}
    </div>
  );
}
