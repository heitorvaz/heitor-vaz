import type {
  CanonicalEvent,
  Money,
  PricedUsage,
  RunRef,
  RunStatus,
  Step,
  UsageEntry,
} from '@cockpit/core';
import type { SpanInput, UpsertRunInput } from '@cockpit/db';
import { ClockSkewError, InvalidJobError } from './errors';

/**
 * Montagem do run e dos spans a partir do evento canonico.
 *
 * Tudo aqui e funcao pura: mesma entrada, mesma saida, sem banco, sem relogio e sem
 * storage. E o que permite testar a derivacao de `started_at` e a recusa de data absurda
 * sem subir nada, e e onde mora a parte do PR que mais quebra em producao se estiver
 * errada.
 */

/**
 * Tolerancia de relogio adiantado na origem.
 *
 * Secao 8 do PARTITIONING.md, regra 4: acima disso o evento e recusado com erro
 * explicito, nunca ajustado para caber na particao.
 */
export const MAX_FUTURE_SKEW_MS = 48 * 60 * 60 * 1000;

/** Run do evento, quando existe. `agent.heartbeat` e `metric.custom` podem nao ter. */
export function runRefOf(event: CanonicalEvent): RunRef | null {
  return 'run' in event && event.run !== undefined ? event.run : null;
}

/**
 * Consumo declarado pelo evento.
 *
 * Devolve `null` quando o evento nao traz `usage`, que e diferente de trazer lista
 * vazia: o primeiro caso significa "nao sei o consumo" e nao pode zerar o que ja esta
 * gravado, o segundo significa "consumo nenhum".
 */
export function usageOfEvent(event: CanonicalEvent): readonly UsageEntry[] | null {
  return 'usage' in event && event.usage !== undefined ? event.usage : null;
}

/**
 * Passos que o evento carrega.
 *
 * `step.completed` traz um passo unico em `step`; os eventos de run trazem a waterfall
 * inteira em `steps`.
 */
export function stepsOfEvent(event: CanonicalEvent): readonly Step[] {
  const many = 'steps' in event && event.steps !== undefined ? event.steps : [];
  const single = event.type === 'step.completed' ? [event.step] : [];

  return [...many, ...single];
}

/**
 * `started_at` do run, na ordem da secao 2 do PARTITIONING.md.
 *
 * `run.started_at`, depois `ended_at - duration_ms`, depois o `ts` do evento. Nunca
 * `now()`: o relogio da ingestao espalharia o mesmo run por particoes diferentes, e o
 * `started_at` e chave de particao e parte da unica.
 */
export function deriveStartedAt(run: RunRef, ts: string): Date {
  if (run.started_at !== undefined) {
    return parseInstant(run.started_at, 'run.started_at');
  }

  if (run.ended_at !== undefined && run.duration_ms !== undefined) {
    return new Date(parseInstant(run.ended_at, 'run.ended_at').getTime() - run.duration_ms);
  }

  return parseInstant(ts, 'ts');
}

/** Recusa data absurda. Relogio adiantado na origem nao vira dado ajustado. */
export function assertPlausibleStartedAt(startedAt: Date, now: Date, externalRunId: string): void {
  const skewMs = startedAt.getTime() - now.getTime();

  if (skewMs > MAX_FUTURE_SKEW_MS) {
    const horas = Math.round(skewMs / 3_600_000);

    throw new ClockSkewError(
      `started_at do run "${externalRunId}" esta ${horas} horas no futuro, ` +
        'acima da tolerancia de 48 horas. Provavel relogio adiantado na origem. ' +
        'O evento nao e processado e a data nao e ajustada.',
      startedAt,
    );
  }
}

export function parseInstant(value: string, field: string): Date {
  const at = new Date(value);

  if (Number.isNaN(at.getTime())) {
    throw new InvalidJobError(`${field} nao e um instante valido: "${value}".`);
  }

  return at;
}

export interface BuildRunUpsertInput {
  readonly tenantId: string;
  readonly agentId: string;
  readonly event: CanonicalEvent;
  readonly run: RunRef;
  /** Ja derivado por `deriveStartedAt` e conferido por `assertPlausibleStartedAt`. */
  readonly startedAt: Date;
  /** Null quando o evento nao reporta consumo, e ai o custo gravado nao muda. */
  readonly priced: PricedUsage | null;
  readonly inputRef?: string | null;
  readonly outputRef?: string | null;
}

/**
 * Monta a entrada de `upsertRun`.
 *
 * Campo que o evento nao carrega vira `null`, e nao zero nem string vazia: o repositorio
 * faz `COALESCE(novo, existente)` em toda coluna anulavel, entao `null` significa "este
 * evento nao sabe" e preserva o que ja se sabia. Um `run.started` chegando depois de um
 * `run.finished` nao pode zerar tokens nem apagar custo.
 */
export function buildRunUpsert(input: BuildRunUpsertInput): UpsertRunInput {
  const { event, run, startedAt, priced } = input;
  const usage = usageOfEvent(event);
  const timing = deriveTiming(run, startedAt);

  return {
    tenantId: input.tenantId,
    agentId: input.agentId,
    externalRunId: run.id,
    eventAt: parseInstant(event.ts, 'ts'),
    status: resolveStatus(event, run),
    startedAt,
    endedAt: timing.endedAt,
    durationMs: timing.durationMs,
    parentRunId: run.parent_id ?? null,
    endUserRef: run.end_user_ref ?? null,
    channel: run.channel ?? null,
    inputRef: input.inputRef ?? null,
    outputRef: input.outputRef ?? null,
    tokensIn: usage === null ? null : sumTokens(usage, 'tokens_in'),
    tokensOut: usage === null ? null : sumTokens(usage, 'tokens_out'),
    tokensCached: usage === null ? null : sumTokens(usage, 'tokens_cached'),
    // Os cinco campos de preco andam juntos: custo, taxa, data da taxa e origem sao
    // congelados no registro para o historico nao mudar quando o cambio mudar
    // (CLAUDE.md secao 4, regra 8).
    costUsd: priced?.costUsd ?? null,
    costBrl: priced?.costBrl ?? null,
    fxRate: priced?.fxRate ?? null,
    fxRateDate: priced?.fxRateDate ?? null,
    pricingSource: priced?.pricingSource ?? null,
    errorCode: event.type === 'run.failed' ? (event.error?.code ?? null) : null,
    errorMessage: event.type === 'run.failed' ? (event.error?.message ?? null) : null,
    tags: event.tags ?? null,
    metadata: buildMetadata(event),
  };
}

export interface BuildSpansInput {
  readonly event: CanonicalEvent;
  /** O `started_at` que `upsertRun` devolveu, que e a chave de particao do run. */
  readonly runStartedAt: Date;
  /**
   * Preco de um passo que nao trouxe `cost_usd`. Entra por injecao porque precificar
   * depende do catalogo, que e do banco, e este modulo e puro.
   */
  readonly priceStep: (step: Step) => Money | null;
}

/**
 * Monta os spans do evento.
 *
 * O passo sem `started_at` herda o do run: `started_at` e chave de particao em `spans`
 * tambem, entao nao existe span sem ela, e o unico instante conhecido e confiavel do
 * passo e o do run que o contem.
 *
 * `sourceIndex` e a posicao do passo dentro deste evento e e metade da identidade estavel
 * do span (a outra metade e o `event_id`, que o pipeline passa para `upsertSpans`). Ela
 * nao pode sair de `seq`: `seq` vem da origem e pode repetir entre dois passos do mesmo
 * evento, e ai dois passos diferentes disputariam a mesma identidade e um sumiria. A
 * posicao no payload e deterministica para o mesmo evento e unica dentro dele, que e o
 * que a identidade pede.
 */
export function buildSpans(input: BuildSpansInput): readonly SpanInput[] {
  return stepsOfEvent(input.event).map((step, index) => ({
    startedAt:
      step.started_at === undefined
        ? input.runStartedAt
        : parseInstant(step.started_at, 'step.started_at'),
    sourceIndex: index,
    // A ordem de chegada e o desempate quando a origem nao numera os passos.
    seq: step.seq ?? index,
    type: step.type,
    name: step.name,
    durationMs: step.duration_ms ?? null,
    status: step.status ?? null,
    provider: step.provider ?? null,
    model: step.model ?? null,
    tokensIn: step.tokens_in ?? null,
    tokensOut: step.tokens_out ?? null,
    tokensCached: step.tokens_cached ?? null,
    costUsd: step.cost_usd ?? input.priceStep(step),
    metadata: step.metadata ?? null,
  }));
}

/**
 * Status do run.
 *
 * O evento manda quando diz o status. Quando nao diz, o tipo do evento resolve, e
 * `step.completed` e `metric.custom` significam run em andamento: eles nao afirmam
 * desfecho nenhum.
 */
function resolveStatus(event: CanonicalEvent, run: RunRef): RunStatus {
  if (run.status !== undefined) {
    return run.status;
  }

  switch (event.type) {
    case 'run.finished':
      return 'success';
    case 'run.failed':
      return 'error';
    default:
      return 'running';
  }
}

/**
 * Fim e duracao do run.
 *
 * Um lado deriva do outro quando so um chega, porque `duration_ms` alimenta p50 e p95 do
 * rollup e `ended_at` alimenta a tela. Nao ha invencao aqui: e a mesma aritmetica que a
 * secao 2 do PARTITIONING.md usa para `started_at`, com a diferenca de que fim anterior
 * ao inicio nao vira duracao negativa, e sim ausencia de duracao.
 */
function deriveTiming(
  run: RunRef,
  startedAt: Date,
): { readonly endedAt: Date | null; readonly durationMs: number | null } {
  const informedEnd =
    run.ended_at === undefined ? null : parseInstant(run.ended_at, 'run.ended_at');
  const informedDuration = run.duration_ms ?? null;

  if (informedEnd === null && informedDuration === null) {
    return { endedAt: null, durationMs: null };
  }

  if (informedEnd === null) {
    return {
      endedAt: new Date(startedAt.getTime() + (informedDuration ?? 0)),
      durationMs: informedDuration,
    };
  }

  if (informedDuration !== null) {
    return { endedAt: informedEnd, durationMs: informedDuration };
  }

  const elapsed = informedEnd.getTime() - startedAt.getTime();

  return { endedAt: informedEnd, durationMs: elapsed >= 0 ? elapsed : null };
}

/**
 * Metadados do run.
 *
 * A metrica de negocio de `metric.custom` entra sob `business` porque nao ha coluna para
 * ela e ela e o unico conteudo daquele evento (ARCHITECTURE.md secao 3.1). Descartar
 * seria perder o dado que liga custo a resultado.
 */
function buildMetadata(event: CanonicalEvent): Record<string, unknown> | null {
  const base = event.metadata ?? null;
  const business = 'business' in event && event.business !== undefined ? event.business : null;

  if (business === null) {
    return base;
  }

  return { ...(base ?? {}), business };
}

function sumTokens(
  usage: readonly UsageEntry[],
  field: 'tokens_in' | 'tokens_out' | 'tokens_cached',
): number {
  return usage.reduce((total, entry) => total + entry[field], 0);
}
