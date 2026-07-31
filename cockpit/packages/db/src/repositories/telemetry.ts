import type { Money, PricingSource, RunStatus, SpanType } from '@cockpit/core';
import type { Sql } from 'postgres';

/**
 * Persistencia de telemetria, usada pelo worker (ARCHITECTURE.md secoes 2.3 e 3.2).
 *
 * Duas coisas moldam este arquivo.
 *
 * 1. O worker entra por `withServiceRole`, que ignora RLS. Por isso todo filtro por
 *    `tenant_id` aqui e explicito e obrigatorio (CLAUDE.md secao 4, regra 1)
 * 2. `runs` e `spans` sao particionadas por mes em `started_at`, entao toda consulta
 *    carrega um recorte de tempo para o Postgres podar particao em vez de varrer o
 *    historico inteiro (packages/db/PARTITIONING.md)
 *
 * `upsertRun`, `replaceSpans` e `upsertAgentMetricsDaily` sao feitos para rodar na
 * mesma transacao: e o que garante que span sem run nunca exista e que a metrica do dia
 * enxergue o run recem gravado.
 */

/**
 * Janela usada para reencontrar um run ja gravado.
 *
 * Sai da secao 2 do PARTITIONING.md. Sem ela a busca por
 * (tenant_id, agent_id, external_run_id) varreria todas as particoes, porque a chave de
 * particao nao estaria no filtro. Sete dias cobrem com folga qualquer run vivo e
 * costumam podar tudo menos dois meses.
 */
export const RUN_RESOLVE_WINDOW_DAYS = 7;

export interface UpsertRunInput {
  readonly tenantId: string;
  readonly agentId: string;
  /** Id da execucao na origem. A unicidade de negocio e (tenant, agent, este campo). */
  readonly externalRunId: string;
  /**
   * Instante do evento que esta sendo processado.
   *
   * Ancora a janela de busca e e o ultimo recurso para `started_at`. Nunca use `now()`
   * no lugar dele: o relogio da ingestao espalharia o mesmo run por particoes
   * diferentes.
   */
  readonly eventAt: Date;
  readonly status: RunStatus;
  /** `started_at` que o evento trouxe. Null quando o evento nao informa. */
  readonly startedAt?: Date | null;
  readonly endedAt?: Date | null;
  readonly durationMs?: number | null;
  readonly parentRunId?: string | null;
  readonly endUserRef?: string | null;
  readonly channel?: string | null;
  readonly inputRef?: string | null;
  readonly outputRef?: string | null;
  /** Null significa evento sem uso reportado, que e diferente de uso zero. */
  readonly tokensIn?: number | null;
  readonly tokensOut?: number | null;
  readonly tokensCached?: number | null;
  readonly costUsd?: Money | null;
  readonly costBrl?: Money | null;
  /** Cambio congelado no registro, com a data da cotacao usada (regra 8 do CLAUDE.md). */
  readonly fxRate?: string | null;
  readonly fxRateDate?: string | null;
  readonly pricingSource?: PricingSource | null;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
  readonly tags?: readonly string[] | null;
  readonly metadata?: Record<string, unknown> | null;
}

export interface UpsertedRun {
  readonly id: string;
  /** O `started_at` que ficou gravado, que pode nao ser o do evento atual. */
  readonly startedAt: Date;
}

interface RunKeyRow {
  readonly id: string;
  readonly started_at: Date;
}

/**
 * Grava ou atualiza um run, de forma idempotente por
 * (tenant_id, agent_id, external_run_id).
 *
 * O ponto delicado e o `started_at`. Ele e a chave de particao e entra na unica por
 * imposicao do Postgres, entao o mesmo run gravado duas vezes com `started_at`
 * diferente passaria pela unica e viraria duas linhas. A secao 2 do PARTITIONING.md
 * fecha isso com duas regras, e as duas estao aqui:
 *
 * 1. o `started_at` e imutavel depois do primeiro evento. A derivacao para um run novo
 *    e `startedAt` do evento, depois `endedAt - durationMs`, depois `eventAt`
 * 2. antes de inserir, procura o run existente na janela de sete dias e reaproveita o
 *    `started_at` dele
 *
 * O passo 2 vale tambem quando o evento traz `started_at`, e nao so quando ele falta.
 * Sem isso, um evento de fim que derive `started_at` de `endedAt - durationMs` com um
 * milissegundo de diferenca do valor original criaria um segundo run.
 */
export async function upsertRun(sql: Sql, input: UpsertRunInput): Promise<UpsertedRun> {
  const existing = await findRunKey(sql, input);
  const startedAt = existing?.started_at ?? deriveStartedAt(input) ?? input.eventAt;

  const tokensIn = input.tokensIn ?? null;
  const tokensOut = input.tokensOut ?? null;
  const tokensCached = input.tokensCached ?? null;
  const pricingSource = input.pricingSource ?? null;
  const tags = input.tags === undefined || input.tags === null ? null : [...input.tags];
  const metadata =
    input.metadata === undefined || input.metadata === null ? null : JSON.stringify(input.metadata);

  const rows = await sql<RunKeyRow[]>`
    INSERT INTO runs (
      tenant_id, agent_id, external_run_id, parent_run_id, status,
      started_at, ended_at, duration_ms, end_user_ref, channel,
      input_ref, output_ref, tokens_in, tokens_out, tokens_cached,
      cost_usd, cost_brl, fx_rate, fx_rate_date, pricing_source,
      error_code, error_message, tags, metadata
    ) VALUES (
      ${input.tenantId}, ${input.agentId}, ${input.externalRunId},
      ${input.parentRunId ?? null}, ${input.status},
      ${startedAt}, ${input.endedAt ?? null}, ${input.durationMs ?? null},
      ${input.endUserRef ?? null}, ${input.channel ?? null},
      ${input.inputRef ?? null}, ${input.outputRef ?? null},
      COALESCE(${tokensIn}::integer, 0),
      COALESCE(${tokensOut}::integer, 0),
      COALESCE(${tokensCached}::integer, 0),
      ${input.costUsd ?? null}, ${input.costBrl ?? null},
      ${input.fxRate ?? null}, ${input.fxRateDate ?? null},
      COALESCE(${pricingSource}::pricing_source, 'unpriced'),
      ${input.errorCode ?? null}, ${input.errorMessage ?? null},
      COALESCE(${tags}::text[], ARRAY[]::text[]),
      COALESCE(${metadata}::jsonb, '{}'::jsonb)
    )
    ON CONFLICT (tenant_id, agent_id, external_run_id, started_at) DO UPDATE SET
      -- Escada de precedencia do status. running e o unico estado nao terminal, e e
      -- tambem o que o worker deduz de um evento que nao afirma desfecho nenhum
      -- (step.completed, metric.custom). Sem esta guarda, um passo que chega depois do
      -- fim do run rebaixaria success para running e derrubaria runs_success no rollup,
      -- que deriva de runs. Desfecho novo continua sobrescrevendo desfecho antigo: a
      -- origem pode corrigir de success para error.
      status         = CASE
                         WHEN EXCLUDED.status = 'running' AND runs.status <> 'running'
                           THEN runs.status
                         ELSE EXCLUDED.status
                       END,
      parent_run_id  = COALESCE(EXCLUDED.parent_run_id, runs.parent_run_id),
      ended_at       = COALESCE(EXCLUDED.ended_at, runs.ended_at),
      duration_ms    = COALESCE(EXCLUDED.duration_ms, runs.duration_ms),
      end_user_ref   = COALESCE(EXCLUDED.end_user_ref, runs.end_user_ref),
      channel        = COALESCE(EXCLUDED.channel, runs.channel),
      input_ref      = COALESCE(EXCLUDED.input_ref, runs.input_ref),
      output_ref     = COALESCE(EXCLUDED.output_ref, runs.output_ref),
      tokens_in      = COALESCE(${tokensIn}::integer, runs.tokens_in),
      tokens_out     = COALESCE(${tokensOut}::integer, runs.tokens_out),
      tokens_cached  = COALESCE(${tokensCached}::integer, runs.tokens_cached),
      cost_usd       = COALESCE(EXCLUDED.cost_usd, runs.cost_usd),
      cost_brl       = COALESCE(EXCLUDED.cost_brl, runs.cost_brl),
      fx_rate        = COALESCE(EXCLUDED.fx_rate, runs.fx_rate),
      fx_rate_date   = COALESCE(EXCLUDED.fx_rate_date, runs.fx_rate_date),
      pricing_source = COALESCE(${pricingSource}::pricing_source, runs.pricing_source),
      error_code     = COALESCE(EXCLUDED.error_code, runs.error_code),
      error_message  = COALESCE(EXCLUDED.error_message, runs.error_message),
      tags           = COALESCE(${tags}::text[], runs.tags),
      metadata       = COALESCE(${metadata}::jsonb, runs.metadata)
    RETURNING id, started_at
  `;

  // O RETURNING de um ON CONFLICT DO UPDATE sempre traz uma linha.
  const row = rows[0]!;

  return { id: row.id, startedAt: row.started_at };
}

/**
 * Procura o run ja gravado, com o recorte de tempo que permite podar particao.
 *
 * A ancora e o instante do evento, e a janela e simetrica em volta dele. Olhar so para
 * tras (`started_at <= eventAt`) parece bastar, porque evento anterior do mesmo run
 * aconteceu antes deste, mas nao basta: o `started_at` gravado nem sempre e o instante
 * real do inicio. Um `run.finished` que chega primeiro grava
 * `ended_at - duration_ms`, e `duration_ms` arredondado para baixo poe esse valor alguns
 * milissegundos **depois** do inicio real. O `run.started` que vier em seguida traz um
 * `ts` anterior a isso, nao acha a linha, e insere uma segunda: mesmo run, dois
 * `started_at`, duas linhas, e o rollup contando dois. Com concorrencia no worker a
 * inversao de ordem entre eventos de um mesmo lote e comum, entao isso nao e caso raro.
 *
 * A janela simetrica custa uma particao a mais na poda e fecha o buraco por completo. A
 * ordem crescente e o desempate para base que ja acumulou duplicata antes desta correcao:
 * converge sempre para o `started_at` mais antigo, que e o mais proximo do inicio real.
 */
async function findRunKey(sql: Sql, input: UpsertRunInput): Promise<RunKeyRow | undefined> {
  const rows = await sql<RunKeyRow[]>`
    SELECT id, started_at
    FROM runs
    WHERE tenant_id = ${input.tenantId}
      AND agent_id = ${input.agentId}
      AND external_run_id = ${input.externalRunId}
      AND started_at >= ${input.eventAt}::timestamptz
                        - make_interval(days => ${RUN_RESOLVE_WINDOW_DAYS})
      AND started_at <= ${input.eventAt}::timestamptz
                        + make_interval(days => ${RUN_RESOLVE_WINDOW_DAYS})
    ORDER BY started_at ASC
    LIMIT 1
  `;

  return rows[0];
}

function deriveStartedAt(input: UpsertRunInput): Date | null {
  const informed = input.startedAt ?? null;

  if (informed !== null) {
    return informed;
  }

  const endedAt = input.endedAt ?? null;
  const durationMs = input.durationMs ?? null;

  if (endedAt !== null && durationMs !== null) {
    return new Date(endedAt.getTime() - durationMs);
  }

  return null;
}

export interface SpanInput {
  /** Chave de particao. Quando o passo nao informa, o worker herda o do run. */
  readonly startedAt: Date;
  readonly seq: number;
  readonly type: SpanType;
  readonly name: string;
  readonly parentSpanId?: string | null;
  readonly durationMs?: number | null;
  /** Status livre vindo da origem (`ok`, `error`, `retry`), nao o enum de run. */
  readonly status?: string | null;
  readonly provider?: string | null;
  readonly model?: string | null;
  readonly tokensIn?: number | null;
  readonly tokensOut?: number | null;
  readonly tokensCached?: number | null;
  readonly costUsd?: Money | null;
  readonly payloadRef?: string | null;
  readonly metadata?: Record<string, unknown> | null;
}

export interface ReplaceSpansInput {
  readonly tenantId: string;
  readonly runId: string;
  /** O `started_at` que `upsertRun` devolveu, nao o do evento. */
  readonly runStartedAt: Date;
  readonly spans: readonly SpanInput[];
}

/**
 * Troca todos os spans de um run.
 *
 * Apagar e regravar, em vez de inserir por cima, e o que faz reprocessar um evento nao
 * duplicar a waterfall do run detail. Span nao tem chave de negocio estavel vinda da
 * origem, entao nao ha `ON CONFLICT` possivel: `seq` e ordem dentro do run e pode mudar
 * entre duas normalizacoes do mesmo payload.
 *
 * O DELETE carrega janela pelo mesmo motivo do `upsertRun`: sem recorte em `started_at`
 * ele varreria todas as particoes de `spans`.
 */
export async function replaceSpans(sql: Sql, input: ReplaceSpansInput): Promise<number> {
  await sql`
    DELETE FROM spans
    WHERE tenant_id = ${input.tenantId}
      AND run_id = ${input.runId}
      AND started_at >= ${input.runStartedAt}::timestamptz
                        - make_interval(days => ${RUN_RESOLVE_WINDOW_DAYS})
      AND started_at <= ${input.runStartedAt}::timestamptz
                        + make_interval(days => ${RUN_RESOLVE_WINDOW_DAYS})
  `;

  if (input.spans.length === 0) {
    return 0;
  }

  const rows = input.spans.map((span) => ({
    tenant_id: input.tenantId,
    run_id: input.runId,
    parent_span_id: span.parentSpanId ?? null,
    seq: span.seq,
    type: span.type,
    name: span.name,
    started_at: span.startedAt,
    duration_ms: span.durationMs ?? null,
    status: span.status ?? null,
    provider: span.provider ?? null,
    model: span.model ?? null,
    tokens_in: span.tokensIn ?? 0,
    tokens_out: span.tokensOut ?? 0,
    tokens_cached: span.tokensCached ?? 0,
    cost_usd: span.costUsd ?? null,
    payload_ref: span.payloadRef ?? null,
    metadata: JSON.stringify(span.metadata ?? {}),
  }));

  await sql`INSERT INTO spans ${sql(rows)}`;

  return rows.length;
}

export interface UpsertAgentMetricsDailyInput {
  readonly tenantId: string;
  readonly agentId: string;
  /** Dia em UTC, `YYYY-MM-DD`. Sai do `started_at` do run, nunca do relogio local. */
  readonly day: string;
}

export interface AgentMetricsDailyRow {
  readonly tenantId: string;
  readonly agentId: string;
  readonly day: string;
  readonly runs: number;
  readonly runsSuccess: number;
  readonly runsError: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  /** Null quando nenhum run do dia pode ser precificado. Nunca zero por omissao. */
  readonly costUsd: Money | null;
  readonly costBrl: Money | null;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
}

interface RawMetricsRow {
  readonly tenant_id: string;
  readonly agent_id: string;
  readonly day: string;
  readonly runs: string | number;
  readonly runs_success: string | number;
  readonly runs_error: string | number;
  readonly tokens_in: string | number;
  readonly tokens_out: string | number;
  readonly cost_usd: string | null;
  readonly cost_brl: string | null;
  readonly p50_ms: number | null;
  readonly p95_ms: number | null;
}

/**
 * Recalcula o rollup do dia a partir de `runs`.
 *
 * Este e o ponto do PR em que reprocessamento morde. A forma obvia, somar delta
 * (`runs = runs + 1`), quebra o criterio de aceite do PR 5: o mesmo evento entrando
 * duas vezes contaria dois runs. Nenhum ajuste em cima da soma resolve de verdade, ele
 * so muda o problema de lugar, porque exigiria saber o estado anterior daquele run
 * especifico dentro do acumulado.
 *
 * A escolha aqui e outra: a metrica nao acumula, ela **deriva**. O dia inteiro e
 * recalculado a partir de `runs`, que ja e idempotente por
 * (tenant_id, agent_id, external_run_id). Se o run nao mudou, o agregado nao muda, e
 * reprocessar vira operacao sem efeito por construcao, sem depender de o worker acertar
 * a contagem. De quebra, p50 e p95 so existem assim: percentil nao e somavel, entao
 * delta nunca daria conta deles.
 *
 * O preco e um agregado por evento processado em vez de um UPDATE de contador. Ele e
 * barato: o recorte por dia poda tudo menos uma particao e cai no
 * `runs_tenant_agent_started_idx`.
 *
 * `sum` do Postgres ignora nulo e devolve nulo quando tudo e nulo, que e exatamente a
 * semantica que a coluna pede: dia sem nenhum run precificado fica nulo em vez de zero
 * (CLAUDE.md secao 4, regra 9). Run sem preco continua visivel na fila do console pelo
 * `runs_unpriced_idx`, entao ele nao some por ficar de fora da soma.
 */
export async function upsertAgentMetricsDaily(
  sql: Sql,
  input: UpsertAgentMetricsDailyInput,
): Promise<AgentMetricsDailyRow> {
  const rows = await sql<RawMetricsRow[]>`
    INSERT INTO agent_metrics_daily (
      tenant_id, agent_id, day, runs, runs_success, runs_error,
      tokens_in, tokens_out, cost_usd, cost_brl, p50_ms, p95_ms
    )
    SELECT
      ${input.tenantId}::uuid,
      ${input.agentId}::uuid,
      ${input.day}::date,
      count(*),
      count(*) FILTER (WHERE r.status = 'success'),
      count(*) FILTER (WHERE r.status = 'error'),
      COALESCE(sum(r.tokens_in), 0),
      COALESCE(sum(r.tokens_out), 0),
      sum(r.cost_usd),
      sum(r.cost_brl),
      percentile_disc(0.5)  WITHIN GROUP (ORDER BY r.duration_ms),
      percentile_disc(0.95) WITHIN GROUP (ORDER BY r.duration_ms)
    FROM runs r
    WHERE r.tenant_id = ${input.tenantId}
      AND r.agent_id = ${input.agentId}
      -- O dia e sempre UTC. Sem o AT TIME ZONE explicito a fronteira sairia no fuso da
      -- sessao e o rollup mudaria de resultado conforme quem chamou.
      AND r.started_at >= (${input.day}::date)::timestamp AT TIME ZONE 'UTC'
      AND r.started_at <  (${input.day}::date + 1)::timestamp AT TIME ZONE 'UTC'
    ON CONFLICT (tenant_id, agent_id, day) DO UPDATE SET
      runs         = EXCLUDED.runs,
      runs_success = EXCLUDED.runs_success,
      runs_error   = EXCLUDED.runs_error,
      tokens_in    = EXCLUDED.tokens_in,
      tokens_out   = EXCLUDED.tokens_out,
      cost_usd     = EXCLUDED.cost_usd,
      cost_brl     = EXCLUDED.cost_brl,
      p50_ms       = EXCLUDED.p50_ms,
      p95_ms       = EXCLUDED.p95_ms
    RETURNING
      tenant_id, agent_id,
      -- Coluna date volta do driver como Date, que nao e o que AgentMetricsDailyRow.day
      -- promete. O cast devolve o mesmo YYYY-MM-DD que entrou, em UTC, e evita que quem
      -- le a linha reconverta a data pelo fuso da maquina.
      day::text AS day,
      runs, runs_success, runs_error,
      tokens_in, tokens_out, cost_usd, cost_brl, p50_ms, p95_ms
  `;

  const row = rows[0]!;

  return {
    tenantId: row.tenant_id,
    agentId: row.agent_id,
    day: row.day,
    runs: Number(row.runs),
    runsSuccess: Number(row.runs_success),
    runsError: Number(row.runs_error),
    // int8 volta como string no driver, entao a conversao e explicita.
    tokensIn: Number(row.tokens_in),
    tokensOut: Number(row.tokens_out),
    costUsd: row.cost_usd,
    costBrl: row.cost_brl,
    p50Ms: row.p50_ms,
    p95Ms: row.p95_ms,
  };
}

export interface MarkEventProcessedInput {
  readonly tenantId: string;
  readonly eventId: string;
  /** Ponteiro do payload em object storage. Null quando o tenant guarda `none`. */
  readonly payloadRef?: string | null;
}

/**
 * Fecha o evento bruto.
 *
 * `error` volta a nulo porque reprocessar com sucesso resolve a falha anterior, e
 * deixar o texto antigo faria a tela de conexoes mostrar erro de um evento que ja
 * processou. `payload_ref` so e sobrescrito quando o chamador tem um, para nao apagar
 * o ponteiro de um payload que continua em object storage.
 *
 * Devolve `false` quando nada foi atualizado, o que significa evento de outro tenant ou
 * id inexistente. Nao lanca: quem chama decide se manda para a DLQ.
 */
export async function markEventProcessed(
  sql: Sql,
  input: MarkEventProcessedInput,
): Promise<boolean> {
  const rows = await sql<{ id: string }[]>`
    UPDATE events_raw
    SET processed_at = now(),
        payload_ref = COALESCE(${input.payloadRef ?? null}, payload_ref),
        error = NULL
    WHERE tenant_id = ${input.tenantId}
      AND id = ${input.eventId}
    RETURNING id
  `;

  return rows.length > 0;
}
