import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ArrowRight } from 'lucide-react';
import { resolvePortalSession } from '@/server/portal-session';
import { PeriodPicker, parsePeriodo } from '@/components/portal/period-picker';
import { VolumeCostChart } from '@/components/charts/volume-cost-chart';
import { CostValue } from '@/components/portal/cost-value';
import { EmptyState } from '@/components/ui/empty-state';
import { Panel, SectionTitle } from '@/components/ui/panel';
import {
  estaSilencioso,
  formatInteger,
  formatSince,
  formatSuccessRate,
  formatUsd,
} from '@/lib/format';

/**
 * Visao geral (ARCHITECTURE.md secao 6).
 *
 * A spec pede cinco metricas e o piso de qualidade recusa exatamente a solucao obvia
 * para elas: grade de cartoes iguais com numero grande e rotulo pequeno
 * (DESIGN_BRIEF.md secao 11). As duas coisas sao conciliaveis, e a saida adotada aqui e
 * hierarquia de verdade em vez de grade:
 *
 * - a **frase de abertura** responde "esta tudo bem?" em linguagem, que e como a
 *   pergunta e feita na cabeca de quem abre a tela. Ela carrega volume, erro e custo
 * - logo abaixo dela vem o que **pede acao hoje**, quando existe: agente parado e o
 *   incidente mais caro e menos percebido da operacao, entao ele domina quando aparece,
 *   e simplesmente nao ocupa espaco quando nao ha
 * - o **grafico** e o elemento dominante permanente, porque a pergunta seguinte e
 *   sempre "isso esta subindo ou descendo?"
 * - as metricas restantes ficam **subordinadas**, numa faixa de texto, com peso menor
 *   que o da frase e o do grafico. Elas continuam presentes e localizaveis em segundos,
 *   que e o criterio de cobertura, sem virarem cinco caixas do mesmo tamanho disputando
 *   a atencao e, no fim, sem nenhuma vencendo
 *
 * As cinco metricas da spec estao todas aqui: execucoes, taxa de sucesso, custo contra
 * budget, custo por execucao e agentes ativos.
 */
export default async function OverviewPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await resolvePortalSession();

  if (typeof session === 'string') {
    redirect(session === 'sem-login' ? '/login' : '/');
  }

  const params = await searchParams;
  const dias = parsePeriodo(params['dias']);

  const [overview, agentes] = await Promise.all([
    session.caller.portal.overview({ days: dias }),
    session.caller.portal.agents({ days: dias }),
  ]);

  const { totals } = overview;
  const parados = agentes.filter(
    (agente) => agente.status === 'active' && estaSilencioso(agente.lastSeenAt),
  );
  const semNome = agentes.filter((agente) => agente.status === 'discovered');
  const sucesso = formatSuccessRate(totals.runsSuccess, totals.runs);

  return (
    <>
      <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-xl font-semibold tracking-tight">Visao geral</h1>
        <PeriodPicker atual={dias} basePath="/" />
      </div>

      {totals.visibleAgents === 0 ? (
        <EmptyState
          title="Nenhum agente visivel para voce ainda"
          description="Ou a empresa ainda nao conectou nenhuma origem de telemetria, ou os agentes que existem nao foram liberados para o seu acesso. Nos dois casos quem resolve e um administrador da conta."
        />
      ) : (
        <>
          <p className="max-w-prose text-lg leading-relaxed text-balance">
            {totals.runs === 0 ? (
              <>
                Nenhuma execucao chegou nos ultimos {dias} dias, mesmo com{' '}
                {formatInteger(totals.visibleAgents)}{' '}
                {totals.visibleAgents === 1 ? 'agente cadastrado' : 'agentes cadastrados'}.
              </>
            ) : (
              <>
                Nos ultimos {dias} dias houve{' '}
                <strong className="font-semibold">{formatInteger(totals.runs)} execucoes</strong> em{' '}
                {formatInteger(totals.activeAgents)}{' '}
                {totals.activeAgents === 1 ? 'agente' : 'agentes'},{' '}
                {totals.runsError === 0 ? (
                  'nenhuma com erro'
                ) : (
                  <>
                    <strong className="text-danger font-semibold">
                      {formatInteger(totals.runsError)} com erro
                    </strong>
                  </>
                )}
                , ao custo de{' '}
                <CostValue costUsd={totals.costUsd} unpricedRuns={totals.unpricedRuns} />.
              </>
            )}
          </p>

          {(parados.length > 0 || semNome.length > 0) && (
            <div className="mt-6 space-y-3">
              {parados.length > 0 && (
                <EmptyState
                  tone="atencao"
                  title={
                    parados.length === 1
                      ? '1 agente ativo parou de executar'
                      : `${formatInteger(parados.length)} agentes ativos pararam de executar`
                  }
                  description={`Sem execucao ha mais de 48 horas: ${parados
                    .slice(0, 4)
                    .map(
                      (agente) =>
                        `${agente.name ?? agente.key} (${formatSince(agente.lastSeenAt)})`,
                    )
                    .join(
                      ', ',
                    )}. Agente parado costuma passar despercebido por dias, e e o incidente mais caro da operacao.`}
                  action={{ label: 'Ver a lista de agentes', href: '/agentes' }}
                />
              )}

              {semNome.length > 0 && (
                <EmptyState
                  tone="atencao"
                  title={
                    semNome.length === 1
                      ? '1 agente apareceu sozinho e ainda nao tem nome'
                      : `${formatInteger(semNome.length)} agentes apareceram sozinhos e ainda nao tem nome`
                  }
                  description="Eles foram criados pela propria telemetria e estao identificados apenas pela chave tecnica. Nomear agora evita que a lista fique ilegivel quando ela crescer."
                  action={{ label: 'Nomear agentes', href: '/agentes' }}
                />
              )}
            </div>
          )}

          <Panel className="mt-8 p-6">
            <SectionTitle hint="Barra e contagem de execucoes, linha e custo em dolar. Os dois eixos sao independentes de proposito: custo subindo com volume caindo costuma significar troca de modelo.">
              Execucoes e custo por dia
            </SectionTitle>

            {overview.series.length === 0 ? (
              <EmptyState
                title="Nenhuma execucao no periodo escolhido"
                description="Isto pode ser o filtro, e nao o agente. Experimente ampliar a janela para 90 dias antes de concluir que nada rodou."
              />
            ) : (
              <VolumeCostChart points={overview.series} />
            )}
          </Panel>

          <dl className="divide-border mt-8 grid gap-px divide-y sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4">
            <Metric
              termo="Taxa de sucesso"
              valor={sucesso.text}
              nota={
                totals.runs === 0
                  ? undefined
                  : sucesso.confiavel
                    ? `${formatInteger(totals.runsSuccess)} de ${formatInteger(totals.runs)} execucoes`
                    : `apenas ${formatInteger(totals.runs)} execucoes no periodo, amostra pequena demais para tirar conclusao`
              }
            />

            <Metric
              termo="Custo por execucao"
              valor={
                totals.costUsd === null || totals.runs === 0
                  ? 'sem preco'
                  : formatUsd(String(Number(totals.costUsd) / totals.runs))
              }
              nota={
                totals.unpricedRuns > 0
                  ? `${formatInteger(totals.unpricedRuns)} execucoes ficaram de fora por falta de preco`
                  : undefined
              }
            />

            <Metric
              termo="Custo contra budget"
              valor="sem budget"
              // Zero aqui seria mentira: nao ha budget configurado, e nao um budget de
              // zero. O convite a configurar e o conteudo correto do vazio
              // (DESIGN_BRIEF.md secao 10).
              nota="nenhum budget definido ainda, entao nao ha limite a comparar"
            />

            <Metric
              termo="Agentes ativos"
              valor={formatInteger(totals.activeAgents)}
              nota={`de ${formatInteger(totals.visibleAgents)} visiveis para voce`}
            />
          </dl>

          <div className="mt-10 grid gap-8 lg:grid-cols-2">
            <div>
              <SectionTitle hint="Ordenado pelo custo do periodo. Agente sem preco no catalogo desce para o fim da lista em vez de contar como zero.">
                Onde o dinheiro esta indo
              </SectionTitle>

              {overview.topByCost.length === 0 ? (
                <EmptyState
                  title="Nada a ranquear ainda"
                  description="O ranking aparece quando houver execucao precificada no periodo."
                />
              ) : (
                <ul className="divide-border divide-y">
                  {overview.topByCost.map((agente) => (
                    <li
                      key={agente.agentId}
                      className="flex items-baseline justify-between gap-4 py-3"
                    >
                      <Link
                        href={`/agentes/${agente.agentId}`}
                        className="min-w-0 truncate text-sm font-medium hover:underline"
                      >
                        {agente.name ?? agente.key}
                      </Link>
                      <CostValue costUsd={agente.costUsd} unpricedRuns={agente.unpricedRuns} />
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <SectionTitle hint="Ordenado pela quantidade de execucoes com erro no periodo.">
                Onde esta falhando
              </SectionTitle>

              {overview.topByError.length === 0 ? (
                <EmptyState
                  title="Nenhuma execucao com erro no periodo"
                  description="Vale conferir se o periodo escolhido cobre a janela que voce quer auditar."
                />
              ) : (
                <ul className="divide-border divide-y">
                  {overview.topByError.map((agente) => (
                    <li
                      key={agente.agentId}
                      className="flex items-baseline justify-between gap-4 py-3"
                    >
                      <Link
                        href={`/agentes/${agente.agentId}`}
                        className="min-w-0 truncate text-sm font-medium hover:underline"
                      >
                        {agente.name ?? agente.key}
                      </Link>
                      <span className="tabular text-danger shrink-0 text-sm font-medium">
                        {formatInteger(agente.runsError)} de {formatInteger(agente.runs)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <Link
            href="/agentes"
            className="text-accent mt-10 inline-flex items-center gap-2 text-sm font-medium hover:underline"
          >
            Ver todos os agentes
            <ArrowRight aria-hidden className="size-4" />
          </Link>
        </>
      )}
    </>
  );
}

/**
 * Metrica subordinada.
 *
 * Escala menor que a da frase de abertura e a do grafico de proposito. O template
 * recusado pelo piso e "numero grande, rotulo pequeno, estatistica de apoio" repetido
 * em caixas iguais; aqui o numero e do tamanho do corpo do texto e a caixa nao existe.
 */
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
