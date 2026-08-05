import {
  createPricingEngine,
  maskEventColumns,
  toIsoDate,
  type Money,
  type PayloadMode,
  type PricedUsage,
  type PricingSource,
  type Step,
  type UnpricedModel,
} from '@cockpit/core';
import {
  markEventProcessed,
  upsertAgentMetricsDaily,
  upsertRun,
  upsertAgents,
  upsertSpans,
  withServiceRole,
  type AgentMetricsDailyRow,
} from '@cockpit/db';
import type { Sql } from 'postgres';
import type { PayloadStorage } from '../storage/port';
import type { PricingCatalogSource } from './catalog';
import { UnknownAgentError, UnknownEventError } from './errors';
import { parseIngestJob, type IngestJob } from './job';
import { writePayloads, type PayloadRefs } from './payload';
import {
  assertPlausibleStartedAt,
  buildRunUpsert,
  buildSpans,
  deriveStartedAt,
  parseInstant,
  runRefOf,
  usageOfEvent,
} from './run';
import type { TenantConfigSource } from './tenant-config';

/**
 * O pipeline do worker, ponta a ponta (ARCHITECTURE.md secoes 2.3 e 3.2).
 *
 * A ordem e normalize, price, persist, payload, rollup e fecha o evento. Duas escolhas
 * de desenho merecem explicacao.
 *
 * **Uma transacao so, do agente ate o `markEventProcessed`.** Span sem run nunca existe,
 * o rollup enxerga o run recem gravado, e uma falha no meio nao deixa o evento marcado
 * como processado. O preco e que a subida do payload acontece com a transacao aberta:
 * ela precisa do id do run para montar a chave, e o id so existe depois do `upsertRun`.
 * Inverter a ordem custaria uma chave que nao identifica o run, e a chave e o que faz o
 * reprocessamento sobrescrever em vez de acumular.
 *
 * **Nada aqui depende de o worker acertar contagem.** Run e idempotente por
 * (tenant, agent, external_run_id), span e idempotente por
 * (tenant, run, source_event_id, source_index), e o rollup deriva o dia inteiro de
 * `runs`. Reprocessar o mesmo evento e, por construcao, operacao sem efeito.
 */

export interface EventProcessorDeps {
  readonly sql: Sql;
  readonly storage: PayloadStorage;
  readonly catalog: PricingCatalogSource;
  readonly tenantConfig: TenantConfigSource;
  /** Injetavel para o teste provar a recusa de data absurda sem esperar 48 horas. */
  readonly now?: () => Date;
}

export interface ProcessedEvent {
  readonly eventRawId: string;
  readonly tenantId: string;
  readonly agentId: string;
  /** Null para evento sem run, como `agent.heartbeat`. */
  readonly runId: string | null;
  readonly runStartedAt: Date | null;
  readonly spans: number;
  readonly payloadMode: PayloadMode;
  /** Null quando o evento nao reporta consumo, e portanto nao precifica nada. */
  readonly pricingSource: PricingSource | null;
  /** Alimenta a fila de modelos sem preco do console StartU. */
  readonly unpricedModels: readonly UnpricedModel[];
  readonly metrics: AgentMetricsDailyRow | null;
}

export interface EventProcessor {
  process(data: unknown): Promise<ProcessedEvent>;
}

export function createEventProcessor(deps: EventProcessorDeps): EventProcessor {
  const now = deps.now ?? (() => new Date());

  return {
    async process(data: unknown): Promise<ProcessedEvent> {
      const job = parseIngestJob(data);

      // Catalogo e configuracao ficam fora da transacao: os dois vem de cache e uma
      // eventual ida ao banco nao precisa segurar a transacao de escrita.
      const [config, catalog] = await Promise.all([
        deps.tenantConfig.load(job.tenantId),
        deps.catalog.load(),
      ]);

      // Antes de qualquer derivacao, e nao so antes do INSERT: e daqui que saem
      // `runs.error_message`, `runs.metadata`, `runs.tags`, `spans.name` e
      // `spans.metadata`, e nenhuma delas passa por object storage. Nos modos `none` e
      // `masked` o dado pessoal nao pode chegar a coluna nenhuma (ARCHITECTURE.md secao
      // 8). O ingest ja aplica a mesma regra antes de publicar na fila; repetir aqui
      // cobre origem que nao passa pelo ingest, como o connector de pull, e mascarar duas
      // vezes tem o mesmo resultado de mascarar uma.
      const event = maskEventColumns(job.event, config.payloadMode);
      const engine = createPricingEngine(catalog);
      const run = runRefOf(event);
      const startedAt =
        run === null ? parseInstant(event.ts, 'ts') : deriveStartedAt(run, event.ts);

      if (run !== null) {
        assertPlausibleStartedAt(startedAt, now(), run.id);
      }

      const usage = usageOfEvent(event);
      // O instante do run, e nao o de agora, e o que congela preco e cambio: e isso que
      // impede o historico de mudar sozinho quando o cambio mudar.
      const priced: PricedUsage | null =
        usage === null ? null : engine.priceUsage(usage, startedAt);
      const priceStep = (step: Step): Money | null => priceSingleStep(engine, step, startedAt);
      const storedAt = now();

      return withServiceRole(deps.sql, async (tx) => {
        const agentId = await resolveAgentId(tx, job);

        if (run === null) {
          const refs = await writePayloads(deps.storage, {
            tenantId: job.tenantId,
            eventRawId: job.eventRawId,
            runId: null,
            event,
            mode: config.payloadMode,
            retentionDays: config.retentionDays,
            storedAt,
          });

          await finishEvent(tx, job, refs);

          return {
            eventRawId: job.eventRawId,
            tenantId: job.tenantId,
            agentId,
            runId: null,
            runStartedAt: null,
            spans: 0,
            payloadMode: refs.mode,
            pricingSource: priced?.pricingSource ?? null,
            unpricedModels: priced?.unpricedModels ?? [],
            metrics: null,
          };
        }

        const upsertInput = buildRunUpsert({
          tenantId: job.tenantId,
          agentId,
          event,
          run,
          startedAt,
          priced,
        });

        const persisted = await upsertRun(tx, upsertInput);

        // O `started_at` gravado manda: ele pode ser o do primeiro evento do run, e nao o
        // que este evento derivou. Span e rollup precisam da mesma chave de particao.
        const spans = buildSpans({ event, runStartedAt: persisted.startedAt, priceStep });

        // O upsert e por evento de origem: este evento so acrescenta ou atualiza os spans
        // que ele mesmo trouxe. Passo de outro evento do mesmo run nao e tocado, entao um
        // `step.completed` atrasado nao apaga mais a waterfall do `run.finished`.
        const spanCount = await upsertSpans(tx, {
          tenantId: job.tenantId,
          runId: persisted.id,
          runStartedAt: persisted.startedAt,
          sourceEventId: event.event_id,
          spans,
        });

        const refs = await writePayloads(deps.storage, {
          tenantId: job.tenantId,
          eventRawId: job.eventRawId,
          runId: persisted.id,
          event,
          mode: config.payloadMode,
          retentionDays: config.retentionDays,
          storedAt,
        });

        // Segundo upsert so quando ha ponteiro para gravar. A chave do payload depende do
        // id do run, que nasce no upsert anterior, entao os dois passos nao colapsam em um.
        if (refs.inputRef !== null || refs.outputRef !== null) {
          await upsertRun(tx, {
            ...upsertInput,
            inputRef: refs.inputRef,
            outputRef: refs.outputRef,
          });
        }

        const metrics = await upsertAgentMetricsDaily(tx, {
          tenantId: job.tenantId,
          agentId,
          // O dia sai do `started_at` do run em UTC, nunca do relogio de quem processa.
          day: toIsoDate(persisted.startedAt),
        });

        await finishEvent(tx, job, refs);

        return {
          eventRawId: job.eventRawId,
          tenantId: job.tenantId,
          agentId,
          runId: persisted.id,
          runStartedAt: persisted.startedAt,
          spans: spanCount,
          payloadMode: refs.mode,
          pricingSource: priced?.pricingSource ?? null,
          unpricedModels: priced?.unpricedModels ?? [],
          metrics,
        };
      });
    },
  };
}

/**
 * Resolve o agente do evento.
 *
 * O mesmo upsert do auto provisionamento do ingest (ARCHITECTURE.md secao 3, porta 1),
 * repetido aqui de proposito: ele avanca `last_seen_at` e deixa o worker funcionar para
 * origem que nao passa pelo ingest, como o connector de pull. Agente ja conhecido so
 * volta pelo RETURNING.
 */
async function resolveAgentId(tx: Sql, job: IngestJob): Promise<string> {
  const [agent] = await upsertAgents(tx, {
    tenantId: job.tenantId,
    connectionId: job.connectionId,
    agents: [{ key: job.event.agent.key, platform: job.event.agent.platform }],
  });

  if (agent === undefined) {
    throw new UnknownAgentError(
      `Nao foi possivel resolver o agente "${job.event.agent.key}" do tenant ${job.tenantId}.`,
    );
  }

  return agent.id;
}

/**
 * Fecha o evento bruto.
 *
 * Linha ausente e inconsistencia, nao caso normal: o job so existe porque o ingest
 * gravou `events_raw`. Falhar aqui derruba a transacao inteira, o que e melhor do que
 * gravar run e rollup e deixar o evento eternamente pendente.
 */
async function finishEvent(tx: Sql, job: IngestJob, refs: PayloadRefs): Promise<void> {
  const marked = await markEventProcessed(tx, {
    tenantId: job.tenantId,
    eventId: job.eventRawId,
    payloadRef: refs.eventRef,
  });

  if (!marked) {
    throw new UnknownEventError(
      `events_raw ${job.eventRawId} nao existe no tenant ${job.tenantId}. ` +
        'O job nao casa com nenhum evento registrado.',
    );
  }
}

/**
 * Custo de um passo que nao trouxe `cost_usd`.
 *
 * Passa pelo mesmo motor do run, entao modelo desconhecido devolve nulo em vez de zero.
 * Cache maior que a entrada e inconsistencia da origem: o schema canonico so garante a
 * relacao em `usage`, e sem essa guarda o passo viraria custo negativo.
 */
function priceSingleStep(
  engine: ReturnType<typeof createPricingEngine>,
  step: Step,
  at: Date,
): Money | null {
  if (step.provider === undefined || step.model === undefined) {
    return null;
  }

  const tokensIn = step.tokens_in ?? 0;
  const tokensCached = step.tokens_cached ?? 0;

  if (tokensCached > tokensIn) {
    return null;
  }

  const [line] = engine.priceUsage(
    [
      {
        provider: step.provider,
        model: step.model,
        tokens_in: tokensIn,
        tokens_out: step.tokens_out ?? 0,
        tokens_cached: tokensCached,
      },
    ],
    at,
  ).lines;

  return line?.costUsd ?? null;
}
