import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { TRPCError } from '@trpc/server';
import { resolvePortalSession } from '@/server/portal-session';
import { SpanWaterfall } from '@/components/portal/span-waterfall';
import { CostValue } from '@/components/portal/cost-value';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { Panel, SectionTitle } from '@/components/ui/panel';
import { formatBrl, formatDateTime, formatDuration, formatTokens } from '@/lib/format';
import { channelLabel, platformLabel, pricingSourceLabel, runStatusLabel } from '@/lib/vocabulary';

/**
 * Detalhe da execucao (ARCHITECTURE.md secao 6).
 *
 * A tela mais densa do produto, e a que precisa funcionar no telefone, porque o alerta
 * chega no celular e e de la que a pessoa abre a execucao que falhou
 * (DESIGN_BRIEF.md secao 12).
 *
 * O parametro `em` carrega o `started_at` da execucao. Ele nao e cosmetico: `runs` e
 * particionada por mes nessa coluna, e com a dica a consulta toca uma particao so. Sem
 * ele a busca ainda funciona, dentro de uma janela limitada.
 */
export default async function ExecucaoPage({
  params,
  searchParams,
}: {
  params: Promise<{ runId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await resolvePortalSession();

  if (typeof session === 'string') {
    redirect(session === 'sem-login' ? '/login' : '/');
  }

  const { runId } = await params;
  const bruto = (await searchParams)['em'];
  const em = Array.isArray(bruto) ? bruto[0] : bruto;
  const hint = em === undefined ? null : new Date(em);

  const run = await session.caller.portal
    .run({ runId, startedAtHint: hint !== null && !Number.isNaN(hint.getTime()) ? hint : null })
    .catch((error: unknown) => {
      if (error instanceof TRPCError && error.code === 'NOT_FOUND') {
        return null;
      }

      throw error;
    });

  if (run === null) {
    notFound();
  }

  const status = runStatusLabel(run.status);
  const preco = pricingSourceLabel(run.pricingSource);
  const businessKeys = Object.entries(run.metadata);

  return (
    <>
      <Link
        href={`/agentes/${run.agentId}`}
        className="text-muted-foreground text-sm hover:underline"
      >
        {run.agentName ?? run.agentKey}
      </Link>

      <div className="mt-2 mb-8">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight">Execucao {run.externalRunId}</h1>
          <Badge tone={status.tone}>{status.label}</Badge>
        </div>
        <p className="text-muted-foreground mt-1 text-sm">
          {formatDateTime(run.startedAt)} · {formatDuration(run.durationMs)} ·{' '}
          {channelLabel(run.channel)} · {platformLabel(run.agentPlatform)}
        </p>
      </div>

      {run.status === 'running' && (
        <EmptyState
          tone="atencao"
          className="mb-8"
          title="Esta execucao ainda nao reportou desfecho"
          description="Ou ela esta em andamento agora, ou o agente morreu sem enviar o evento de fim. As duas situacoes aparecem iguais aqui, porque o sistema so sabe o que a origem reportou."
        />
      )}

      <dl className="divide-border grid gap-px divide-y sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4">
        <div className="py-4 sm:px-5 sm:py-0 sm:first:pl-0">
          <dt className="text-muted-foreground text-sm">Custo em dolar</dt>
          <dd className="mt-1">
            <CostValue
              costUsd={run.costUsd}
              unpricedRuns={run.pricingSource === 'unpriced' ? 1 : 0}
            />
          </dd>
          <p className="text-muted-foreground mt-1 text-xs">{preco.label}</p>
        </div>

        <div className="py-4 sm:px-5 sm:py-0">
          <dt className="text-muted-foreground text-sm">Custo em reais</dt>
          <dd className="tabular mt-1 text-base font-medium">{formatBrl(run.costBrl)}</dd>
          {run.fxRate !== null && (
            // O cambio fica visivel com a data efetivamente usada, que pode ser
            // anterior a do run quando cai em fim de semana ou feriado. Quem for
            // auditar a fatura precisa disso (DESIGN_BRIEF.md secao 9.3).
            <p className="text-muted-foreground mt-1 text-xs">
              convertido a {Number(run.fxRate).toFixed(4)}
              {run.fxRateDate !== null && ` (cotacao de ${run.fxRateDate})`}
            </p>
          )}
        </div>

        <div className="py-4 sm:px-5 sm:py-0">
          <dt className="text-muted-foreground text-sm">Tokens</dt>
          <dd className="tabular mt-1 text-base font-medium">
            {formatTokens(run.tokensIn)} / {formatTokens(run.tokensOut)}
          </dd>
          <p className="text-muted-foreground mt-1 text-xs">
            entrada / saida
            {run.tokensCached > 0 && `, ${formatTokens(run.tokensCached)} vindos de cache`}
          </p>
        </div>

        <div className="py-4 sm:px-5 sm:py-0">
          <dt className="text-muted-foreground text-sm">Passos</dt>
          <dd className="tabular mt-1 text-base font-medium">{run.spans.length}</dd>
          {run.unpricedSpans > 0 && (
            <p className="text-warning mt-1 text-xs">{run.unpricedSpans} sem preco no catalogo</p>
          )}
        </div>
      </dl>

      {run.errorMessage !== null && (
        <Panel className="border-danger/40 bg-danger/5 mt-8 p-5">
          <p className="text-danger text-sm font-medium">{run.errorCode ?? 'Erro sem codigo'}</p>
          <pre className="text-foreground mt-2 max-w-full overflow-x-auto text-sm whitespace-pre-wrap">
            {run.errorMessage}
          </pre>
        </Panel>
      )}

      <Panel className="mt-8 p-6">
        <SectionTitle hint="A largura e a posicao sao proporcionais ao tempo real. Passo muito curto recebe largura minima para continuar visivel, e a duracao exata fica sempre escrita ao lado.">
          Cascata dos passos
        </SectionTitle>

        {run.spans.length === 0 ? (
          <EmptyState
            title="Esta execucao nao reportou passos"
            description="A origem enviou apenas o resultado da execucao, sem detalhar os passos internos. Conectores que expoem passo a passo mostram a cascata completa aqui."
          />
        ) : (
          <SpanWaterfall
            spans={run.spans}
            runStartedAt={run.startedAt}
            runDurationMs={run.durationMs}
          />
        )}
      </Panel>

      <div className="mt-10 grid gap-10 lg:grid-cols-2">
        <div>
          <SectionTitle>Entrada e saida</SectionTitle>
          <PayloadState
            inputRef={run.inputRef}
            outputRef={run.outputRef}
            startedAt={run.startedAt}
          />
        </div>

        <div>
          <SectionTitle hint="Chaves livres, definidas por quem envia a telemetria. O sistema nao interpreta o significado delas.">
            Dados de negocio
          </SectionTitle>

          {businessKeys.length === 0 ? (
            <EmptyState
              title="Nenhum dado de negocio nesta execucao"
              description="O bloco de negocio e opcional no evento canonico. Ele e onde o cliente coloca o que importa para ele, como lead qualificado ou ticket resolvido."
            />
          ) : (
            <dl className="divide-border divide-y border-y">
              {businessKeys.map(([chave, valor]) => (
                <div key={chave} className="flex items-baseline justify-between gap-4 py-2.5">
                  <dt className="text-muted-foreground min-w-0 truncate text-sm">{chave}</dt>
                  <dd className="tabular shrink-0 text-sm font-medium">{formatValor(valor)}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      </div>

      {run.tags.length > 0 && (
        <div className="mt-10 flex flex-wrap items-center gap-2">
          {run.tags.map((tag) => (
            <Badge key={tag}>{tag}</Badge>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * Estado da entrada e da saida.
 *
 * Sao tres situacoes distintas e nenhuma delas e defeito (DESIGN_BRIEF.md secoes 9.7 e
 * 9.8): o tenant pode ter escolhido nao guardar payload, o payload pode ter expirado
 * por TTL, ou ele existe e esta guardado. Tratar as tres como "vazio" faria uma
 * configuracao deliberada de privacidade parecer falha do sistema.
 *
 * A leitura do conteudo em si depende do object storage e entra junto com a tela de
 * conexoes; aqui o que importa e nao mentir sobre o motivo da ausencia.
 */
function PayloadState({
  inputRef,
  outputRef,
  startedAt,
}: {
  readonly inputRef: string | null;
  readonly outputRef: string | null;
  readonly startedAt: Date;
}) {
  if (inputRef === null && outputRef === null) {
    const dias = Math.floor((Date.now() - startedAt.getTime()) / (24 * 60 * 60 * 1000));

    if (dias > 30) {
      return (
        <EmptyState
          title="O conteudo desta execucao ja expirou"
          description={`Ela aconteceu ha ${dias} dias e o payload tem prazo de retencao curto, definido por cliente. Os numeros continuam aqui para sempre; o conteudo, nao. Isto e retencao funcionando, e nao perda de dado.`}
        />
      );
    }

    return (
      <EmptyState
        title="Nenhum conteudo guardado para esta execucao"
        description="A empresa pode ter configurado o modo de retencao para nao guardar payload nenhum, que e uma escolha deliberada de privacidade. Tambem pode ser que a origem simplesmente nao envie entrada e saida."
      />
    );
  }

  return (
    <dl className="divide-border divide-y border-y">
      <div className="py-3">
        <dt className="text-muted-foreground text-sm">Entrada</dt>
        <dd className="mt-1 text-sm">
          {inputRef === null ? (
            <span className="text-muted-foreground italic">nao guardada</span>
          ) : (
            <span className="text-muted-foreground">
              guardada em object storage, com os dados pessoais ja mascarados na ingestao
            </span>
          )}
        </dd>
      </div>
      <div className="py-3">
        <dt className="text-muted-foreground text-sm">Saida</dt>
        <dd className="mt-1 text-sm">
          {outputRef === null ? (
            <span className="text-muted-foreground italic">nao guardada</span>
          ) : (
            <span className="text-muted-foreground">
              guardada em object storage, com os dados pessoais ja mascarados na ingestao
            </span>
          )}
        </dd>
      </div>
    </dl>
  );
}

/** O bloco de negocio aceita string, numero e booleano, e a UI precisa aguentar os tres. */
function formatValor(valor: unknown): string {
  if (typeof valor === 'boolean') {
    return valor ? 'sim' : 'nao';
  }

  if (valor === null || valor === undefined) {
    return 'sem valor';
  }

  if (typeof valor === 'object') {
    return JSON.stringify(valor);
  }

  return String(valor);
}
