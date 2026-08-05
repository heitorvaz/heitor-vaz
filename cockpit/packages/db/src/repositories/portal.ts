import type { Money, RunStatus, SpanType } from '@cockpit/core';
import type { TransactionSql } from 'postgres';
import type { TenantContext } from '../context';

/**
 * Leitura do portal (ARCHITECTURE.md secao 6, bloco "Portal do cliente").
 *
 * Este e o unico caminho por onde as telas do PR 7 chegam a dado. Nenhuma rota e
 * nenhum componente monta SQL (CLAUDE.md secao 4, regra 1).
 *
 * Tres decisoes moldam o arquivo inteiro.
 *
 * 1. **Filtro por `tenant_id` explicito em toda query**, mesmo com a RLS ativa. A
 *    politica `runs_read` ja restringe por tenant e por `app.visible_agent_ids()`, mas
 *    a aplicacao nao delega isolamento para uma unica camada
 * 2. **Recorte de tempo obrigatorio.** `runs` e `spans` sao particionadas por mes em
 *    `started_at`. Consulta sem janela varre o historico inteiro
 *    (packages/db/PARTITIONING.md)
 * 3. **Custo desconhecido nunca vira zero.** `sum` do Postgres ignora nulo, entao um
 *    periodo com um run precificado e um sem preco somaria so o primeiro e devolveria
 *    um numero **menor que o real** com cara de exato. Por isso toda estrutura que
 *    carrega custo carrega junto `unpricedRuns`, e quem desenha a tela e obrigado a
 *    decidir o que fazer com ele (DESIGN_BRIEF.md secao 9.1)
 */

/** Janela padrao para reencontrar um run pelo id, em dias. */
export const RUN_LOOKUP_WINDOW_DAYS = 180;

export interface PeriodInput {
  /** Inclusivo. */
  readonly from: Date;
  /** Exclusivo, para a fronteira do dia nao contar duas vezes. */
  readonly to: Date;
}

/**
 * Agregado de um recorte, com o custo sempre acompanhado da contagem do que ficou de
 * fora dele.
 *
 * `costUsd` nulo significa "nenhum run precificado", e nao "custo zero". `costUsd`
 * preenchido com `unpricedRuns > 0` significa "este total esta incompleto". Sao casos
 * diferentes e a UI trata os dois de forma diferente.
 */
export interface CostAggregate {
  readonly costUsd: Money | null;
  readonly costBrl: Money | null;
  /** Runs do recorte que o motor de precos nao soube precificar. */
  readonly unpricedRuns: number;
}

export interface OverviewTotals extends CostAggregate {
  readonly runs: number;
  readonly runsSuccess: number;
  readonly runsError: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  /** Agentes com pelo menos um run no periodo. */
  readonly activeAgents: number;
  /** Agentes visiveis para este ator, tenham executado ou nao. */
  readonly visibleAgents: number;
}

export interface DailyPoint extends CostAggregate {
  /** `YYYY-MM-DD` em UTC. */
  readonly day: string;
  readonly runs: number;
  readonly runsError: number;
}

export interface AgentRanking extends CostAggregate {
  readonly agentId: string;
  readonly key: string;
  readonly name: string | null;
  readonly runs: number;
  readonly runsError: number;
}

export interface OverviewData {
  readonly totals: OverviewTotals;
  readonly series: readonly DailyPoint[];
  readonly topByCost: readonly AgentRanking[];
  readonly topByError: readonly AgentRanking[];
}

interface RawDailyRow {
  readonly day: string;
  readonly runs: string;
  readonly runs_success: string;
  readonly runs_error: string;
  readonly tokens_in: string;
  readonly tokens_out: string;
  readonly cost_usd: string | null;
  readonly cost_brl: string | null;
}

interface RawAgentAggregateRow extends RawDailyRow {
  readonly agent_id: string;
  readonly key: string;
  readonly name: string | null;
}

interface RawUnpricedRow {
  readonly agent_id: string;
  readonly day: string;
  readonly runs: string;
}

/**
 * Contagem de runs sem preco por agente e por dia.
 *
 * Sai de `runs`, e nao do rollup, porque `agent_metrics_daily` guarda a soma de custo
 * mas nao quantos runs ficaram de fora dela. Cai no indice parcial `runs_unpriced_idx`,
 * entao le so as linhas que interessam mesmo em tabela grande.
 */
async function loadUnpricedRuns(
  tx: TransactionSql,
  context: TenantContext,
  period: PeriodInput,
  agentId?: string,
): Promise<readonly RawUnpricedRow[]> {
  return tx<RawUnpricedRow[]>`
    SELECT
      agent_id,
      to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
      count(*)::text AS runs
    FROM runs
    WHERE tenant_id = ${context.tenantId}
      AND pricing_source = 'unpriced'
      AND started_at >= ${period.from}
      AND started_at <  ${period.to}
      ${agentId === undefined ? tx`` : tx`AND agent_id = ${agentId}`}
    GROUP BY agent_id, day
  `;
}

function sumUnpriced(rows: readonly RawUnpricedRow[]): number {
  return rows.reduce((total, row) => total + Number(row.runs), 0);
}

function indexUnpricedBy(
  rows: readonly RawUnpricedRow[],
  field: 'agent_id' | 'day',
): ReadonlyMap<string, number> {
  const index = new Map<string, number>();

  for (const row of rows) {
    index.set(row[field], (index.get(row[field]) ?? 0) + Number(row.runs));
  }

  return index;
}

/**
 * Overview do tenant (ARCHITECTURE.md secao 6).
 *
 * Le do rollup `agent_metrics_daily`, que ja e derivado de `runs` e por isso nao
 * duplica em reprocessamento. A RLS de `agent_metrics_daily` restringe por
 * `app.visible_agent_ids()`, entao um member ve o overview do proprio recorte de
 * agentes, e nao o do tenant inteiro. Isso e proposital: um total que inclui agente que
 * a pessoa nao pode abrir vira numero que ela nao consegue auditar.
 */
export async function getOverview(
  tx: TransactionSql,
  context: TenantContext,
  period: PeriodInput,
  options: { readonly agentId?: string | null } = {},
): Promise<OverviewData> {
  // Recorte opcional por agente. Ele existe para a tela de Custos poder filtrar sem
  // duplicar esta agregacao: sem o filtro o comportamento e exatamente o de antes.
  const agentId = options.agentId ?? null;

  const [byDay, byAgent, unpriced, visible] = await Promise.all([
    tx<RawDailyRow[]>`
      SELECT
        day::text AS day,
        COALESCE(sum(runs), 0)::text         AS runs,
        COALESCE(sum(runs_success), 0)::text AS runs_success,
        COALESCE(sum(runs_error), 0)::text   AS runs_error,
        COALESCE(sum(tokens_in), 0)::text    AS tokens_in,
        COALESCE(sum(tokens_out), 0)::text   AS tokens_out,
        sum(cost_usd)::text                  AS cost_usd,
        sum(cost_brl)::text                  AS cost_brl
      FROM agent_metrics_daily
      WHERE tenant_id = ${context.tenantId}
        AND day >= (${period.from}::timestamptz AT TIME ZONE 'UTC')::date
        AND day <  (${period.to}::timestamptz AT TIME ZONE 'UTC')::date
        ${agentId === null ? tx`` : tx`AND agent_id = ${agentId}`}
      GROUP BY day
      ORDER BY day
    `,
    tx<RawAgentAggregateRow[]>`
      SELECT
        m.agent_id,
        a.key::text AS key,
        a.name,
        ''::text AS day,
        COALESCE(sum(m.runs), 0)::text         AS runs,
        COALESCE(sum(m.runs_success), 0)::text AS runs_success,
        COALESCE(sum(m.runs_error), 0)::text   AS runs_error,
        COALESCE(sum(m.tokens_in), 0)::text    AS tokens_in,
        COALESCE(sum(m.tokens_out), 0)::text   AS tokens_out,
        sum(m.cost_usd)::text                  AS cost_usd,
        sum(m.cost_brl)::text                  AS cost_brl
      FROM agent_metrics_daily m
      JOIN agents a ON a.id = m.agent_id AND a.tenant_id = m.tenant_id
      WHERE m.tenant_id = ${context.tenantId}
        AND m.day >= (${period.from}::timestamptz AT TIME ZONE 'UTC')::date
        AND m.day <  (${period.to}::timestamptz AT TIME ZONE 'UTC')::date
        ${agentId === null ? tx`` : tx`AND m.agent_id = ${agentId}`}
      GROUP BY m.agent_id, a.key, a.name
    `,
    loadUnpricedRuns(tx, context, period, agentId ?? undefined),
    tx<{ total: string }[]>`
      SELECT count(*)::text AS total
      FROM agents
      WHERE tenant_id = ${context.tenantId}
        AND status <> 'archived'
    `,
  ]);

  const unpricedByDay = indexUnpricedBy(unpriced, 'day');
  const unpricedByAgent = indexUnpricedBy(unpriced, 'agent_id');

  const series: DailyPoint[] = byDay.map((row) => ({
    day: row.day,
    runs: Number(row.runs),
    runsError: Number(row.runs_error),
    costUsd: row.cost_usd,
    costBrl: row.cost_brl,
    unpricedRuns: unpricedByDay.get(row.day) ?? 0,
  }));

  const rankings: AgentRanking[] = byAgent.map((row) => ({
    agentId: row.agent_id,
    key: row.key,
    name: row.name,
    runs: Number(row.runs),
    runsError: Number(row.runs_error),
    costUsd: row.cost_usd,
    costBrl: row.cost_brl,
    unpricedRuns: unpricedByAgent.get(row.agent_id) ?? 0,
  }));

  const totals: OverviewTotals = {
    runs: sumField(byDay, 'runs'),
    runsSuccess: sumField(byDay, 'runs_success'),
    runsError: sumField(byDay, 'runs_error'),
    tokensIn: sumField(byDay, 'tokens_in'),
    tokensOut: sumField(byDay, 'tokens_out'),
    costUsd: sumMoneyColumn(byDay, 'cost_usd'),
    costBrl: sumMoneyColumn(byDay, 'cost_brl'),
    unpricedRuns: sumUnpriced(unpriced),
    activeAgents: rankings.filter((row) => row.runs > 0).length,
    visibleAgents: Number(visible[0]?.total ?? '0'),
  };

  return {
    totals,
    series,
    // A ordenacao nao sai do Postgres porque o ranking mistura duas fontes: o custo vem
    // do rollup e a contagem de nao precificados vem de `runs`. A comparacao e feita em
    // inteiro de micro unidades, nunca em ponto flutuante, e custo nulo desce para o fim
    // em vez de ser tratado como zero.
    topByCost: [...rankings].sort(compareByCostDesc).slice(0, 5),
    topByError: [...rankings]
      .filter((row) => row.runsError > 0)
      .sort((a, b) => b.runsError - a.runsError)
      .slice(0, 5),
  };
}

function sumField(rows: readonly RawDailyRow[], field: keyof RawDailyRow): number {
  return rows.reduce((total, row) => total + Number(row[field] ?? 0), 0);
}

/**
 * Soma uma coluna de dinheiro preservando a distincao entre nulo e zero.
 *
 * Devolve null quando **nenhuma** linha tem valor, que e o caso "nada precificado".
 * Uma linha com valor e outra sem produz a soma das que existem, e a incompletude e
 * comunicada por `unpricedRuns`, nunca escondida dentro do numero.
 */
function sumMoneyColumn(
  rows: readonly RawDailyRow[],
  field: 'cost_usd' | 'cost_brl',
): Money | null {
  const values = rows.map((row) => row[field]).filter((value): value is string => value !== null);

  if (values.length === 0) {
    return null;
  }

  // Escala fixa de 6 casas, a mesma de `numeric(14,6)`. Somar como numero perderia
  // precisao; somar como inteiro de micro unidades nao perde.
  const micros = values.reduce((total, value) => total + toMicros(value), 0n);

  return fromMicros(micros);
}

const MONEY_SCALE = 6;

function toMicros(value: string): bigint {
  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const [whole = '0', fraction = ''] = unsigned.split('.');
  const padded = fraction.padEnd(MONEY_SCALE, '0').slice(0, MONEY_SCALE);
  const micros = BigInt(whole) * 10n ** BigInt(MONEY_SCALE) + BigInt(padded === '' ? '0' : padded);

  return negative ? -micros : micros;
}

function fromMicros(micros: bigint): string {
  const negative = micros < 0n;
  const abs = negative ? -micros : micros;
  const divisor = 10n ** BigInt(MONEY_SCALE);
  const whole = abs / divisor;
  const fraction = (abs % divisor).toString().padStart(MONEY_SCALE, '0');

  return `${negative ? '-' : ''}${whole.toString()}.${fraction}`;
}

function compareByCostDesc(a: AgentRanking, b: AgentRanking): number {
  if (a.costUsd === null && b.costUsd === null) {
    return b.runs - a.runs;
  }

  if (a.costUsd === null) {
    return 1;
  }

  if (b.costUsd === null) {
    return -1;
  }

  const diff = toMicros(b.costUsd) - toMicros(a.costUsd);

  return diff > 0n ? 1 : diff < 0n ? -1 : 0;
}

export interface PortalAgentRow extends CostAggregate {
  readonly id: string;
  readonly key: string;
  readonly name: string | null;
  readonly status: string;
  readonly platform: string;
  readonly ownerUserId: string | null;
  readonly ownerName: string | null;
  readonly lastSeenAt: Date | null;
  readonly runs: number;
  readonly runsSuccess: number;
  readonly runsError: number;
  /** Execucoes por dia no periodo, na ordem cronologica. Insumo da faixa de atividade. */
  readonly activity: readonly { readonly day: string; readonly runs: number }[];
}

interface RawPortalAgentRow {
  readonly id: string;
  readonly key: string;
  readonly name: string | null;
  readonly status: string;
  readonly platform: string;
  readonly owner_user_id: string | null;
  readonly owner_name: string | null;
  readonly last_seen_at: Date | null;
  readonly runs: string;
  readonly runs_success: string;
  readonly runs_error: string;
  readonly cost_usd: string | null;
  readonly cost_brl: string | null;
}

/**
 * Lista de agentes ja com o agregado do periodo.
 *
 * `LEFT JOIN` com o rollup e proposital: agente recem descoberto, sem nenhuma execucao,
 * precisa aparecer na lista. Ele e justamente o que pede acao do admin
 * (DESIGN_BRIEF.md secao 6, "discovered"). Some-lo por falta de metrica seria esconder
 * trabalho pendente.
 */
export async function listPortalAgents(
  tx: TransactionSql,
  context: TenantContext,
  period: PeriodInput,
  options: { readonly agentId?: string } = {},
): Promise<readonly PortalAgentRow[]> {
  const somenteAgente = options.agentId ?? null;

  const [rows, activity, unpriced] = await Promise.all([
    tx<RawPortalAgentRow[]>`
      SELECT
        a.id,
        a.key::text AS key,
        a.name,
        a.status::text     AS status,
        a.platform::text   AS platform,
        a.owner_user_id,
        u.name             AS owner_name,
        a.last_seen_at,
        COALESCE(sum(m.runs), 0)::text         AS runs,
        COALESCE(sum(m.runs_success), 0)::text AS runs_success,
        COALESCE(sum(m.runs_error), 0)::text   AS runs_error,
        sum(m.cost_usd)::text                  AS cost_usd,
        sum(m.cost_brl)::text                  AS cost_brl
      FROM agents a
      LEFT JOIN users u ON u.id = a.owner_user_id
      LEFT JOIN agent_metrics_daily m
        ON m.agent_id = a.id
       AND m.tenant_id = a.tenant_id
       AND m.day >= (${period.from}::timestamptz AT TIME ZONE 'UTC')::date
       AND m.day <  (${period.to}::timestamptz AT TIME ZONE 'UTC')::date
      WHERE a.tenant_id = ${context.tenantId}
        ${somenteAgente === null ? tx`` : tx`AND a.id = ${somenteAgente}`}
      GROUP BY a.id, a.key, a.name, a.status, a.platform, a.owner_user_id, u.name, a.last_seen_at
      ORDER BY a.status = 'discovered' DESC, a.key
    `,
    tx<{ agent_id: string; day: string; runs: string }[]>`
      SELECT agent_id, day::text AS day, runs::text AS runs
      FROM agent_metrics_daily
      WHERE tenant_id = ${context.tenantId}
        AND day >= (${period.from}::timestamptz AT TIME ZONE 'UTC')::date
        AND day <  (${period.to}::timestamptz AT TIME ZONE 'UTC')::date
        ${somenteAgente === null ? tx`` : tx`AND agent_id = ${somenteAgente}`}
      ORDER BY day
    `,
    loadUnpricedRuns(tx, context, period, somenteAgente ?? undefined),
  ]);

  const unpricedByAgent = indexUnpricedBy(unpriced, 'agent_id');
  const activityByAgent = new Map<string, { day: string; runs: number }[]>();

  for (const row of activity) {
    const list = activityByAgent.get(row.agent_id) ?? [];
    list.push({ day: row.day, runs: Number(row.runs) });
    activityByAgent.set(row.agent_id, list);
  }

  return rows.map((row) => ({
    id: row.id,
    key: row.key,
    name: row.name,
    status: row.status,
    platform: row.platform,
    ownerUserId: row.owner_user_id,
    ownerName: row.owner_name,
    lastSeenAt: row.last_seen_at,
    runs: Number(row.runs),
    runsSuccess: Number(row.runs_success),
    runsError: Number(row.runs_error),
    costUsd: row.cost_usd,
    costBrl: row.cost_brl,
    unpricedRuns: unpricedByAgent.get(row.id) ?? 0,
    activity: activityByAgent.get(row.id) ?? [],
  }));
}

export interface ModelBreakdownRow extends CostAggregate {
  readonly provider: string | null;
  readonly model: string | null;
  readonly spans: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly tokensCached: number;
}

export interface ErrorSignatureRow {
  readonly code: string | null;
  readonly signature: string;
  readonly runs: number;
  readonly lastSeenAt: Date;
  /** Um run representativo, para abrir o detalhe sem passar por busca. */
  readonly sampleRunId: string;
  readonly sampleStartedAt: Date;
}

export interface LatencyBucket {
  readonly label: string;
  readonly runs: number;
}

export interface AgentDetail {
  readonly agent: PortalAgentRow;
  readonly series: readonly DailyPoint[];
  readonly latency: readonly LatencyBucket[];
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly byModel: readonly ModelBreakdownRow[];
  readonly errorSignatures: readonly ErrorSignatureRow[];
}

/**
 * Faixas de latencia da distribuicao.
 *
 * Sao degraus fixos, e nao um histograma de largura igual, porque a duracao de um run
 * varia em ordens de grandeza: um passo de 12 ms ao lado de um de 40 s
 * (DESIGN_BRIEF.md secao 6). Faixa de largura igual poria tudo na primeira barra.
 */
const LATENCY_BUCKETS: readonly { readonly label: string; readonly maxMs: number | null }[] = [
  { label: 'ate 1s', maxMs: 1_000 },
  { label: '1s a 5s', maxMs: 5_000 },
  { label: '5s a 15s', maxMs: 15_000 },
  { label: '15s a 60s', maxMs: 60_000 },
  { label: 'acima de 60s', maxMs: null },
];

export async function getAgentDetail(
  tx: TransactionSql,
  context: TenantContext,
  agentId: string,
  period: PeriodInput,
): Promise<AgentDetail | null> {
  // Filtra no banco em vez de listar todos e procurar em memoria: a tela de um agente
  // nao pode custar uma varredura proporcional ao numero de agentes do tenant.
  const agents = await listPortalAgents(tx, context, period, { agentId });
  const agent = agents[0];

  if (agent === undefined) {
    return null;
  }

  const [byDay, unpriced, latency, percentiles, byModel, errors] = await Promise.all([
    tx<RawDailyRow[]>`
      SELECT
        day::text AS day,
        runs::text         AS runs,
        runs_success::text AS runs_success,
        runs_error::text   AS runs_error,
        tokens_in::text    AS tokens_in,
        tokens_out::text   AS tokens_out,
        cost_usd::text     AS cost_usd,
        cost_brl::text     AS cost_brl
      FROM agent_metrics_daily
      WHERE tenant_id = ${context.tenantId}
        AND agent_id = ${agentId}
        AND day >= (${period.from}::timestamptz AT TIME ZONE 'UTC')::date
        AND day <  (${period.to}::timestamptz AT TIME ZONE 'UTC')::date
      ORDER BY day
    `,
    loadUnpricedRuns(tx, context, period, agentId),
    loadLatencyBuckets(tx, context, agentId, period),
    tx<{ p50: number | null; p95: number | null }[]>`
      SELECT
        percentile_disc(0.5)  WITHIN GROUP (ORDER BY duration_ms) AS p50,
        percentile_disc(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95
      FROM runs
      WHERE tenant_id = ${context.tenantId}
        AND agent_id = ${agentId}
        AND started_at >= ${period.from}
        AND started_at <  ${period.to}
        AND duration_ms IS NOT NULL
    `,
    tx<
      {
        provider: string | null;
        model: string | null;
        spans: string;
        tokens_in: string;
        tokens_out: string;
        tokens_cached: string;
        cost_usd: string | null;
        unpriced_spans: string;
      }[]
    >`
      SELECT
        s.provider,
        s.model,
        count(*)::text                       AS spans,
        COALESCE(sum(s.tokens_in), 0)::text     AS tokens_in,
        COALESCE(sum(s.tokens_out), 0)::text    AS tokens_out,
        COALESCE(sum(s.tokens_cached), 0)::text AS tokens_cached,
        sum(s.cost_usd)::text                AS cost_usd,
        count(*) FILTER (WHERE s.cost_usd IS NULL)::text AS unpriced_spans
      FROM spans s
      JOIN runs r
        ON r.id = s.run_id
       AND r.tenant_id = s.tenant_id
       AND r.started_at >= ${period.from}
       AND r.started_at <  ${period.to}
      WHERE s.tenant_id = ${context.tenantId}
        AND r.agent_id = ${agentId}
        AND s.started_at >= ${period.from}
        AND s.started_at <  ${period.to}
        AND s.type = 'llm'
      GROUP BY s.provider, s.model
      ORDER BY count(*) DESC
    `,
    tx<
      {
        code: string | null;
        signature: string;
        runs: string;
        last_seen_at: Date;
        sample_run_id: string;
        sample_started_at: Date;
      }[]
    >`
      SELECT
        error_code AS code,
        -- Assinatura do erro: uuid e numero viram '#' para que 400 execucoes falhando
        -- pelo mesmo motivo virem uma linha com contador, e nao 400 linhas
        -- (DESIGN_BRIEF.md secao 6).
        left(
          regexp_replace(
            COALESCE(error_message, '(sem mensagem)'),
            '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9]+',
            '#',
            'g'
          ),
          200
        ) AS signature,
        count(*)::text        AS runs,
        max(started_at)       AS last_seen_at,
        (array_agg(id ORDER BY started_at DESC))[1]         AS sample_run_id,
        (array_agg(started_at ORDER BY started_at DESC))[1] AS sample_started_at
      FROM runs
      WHERE tenant_id = ${context.tenantId}
        AND agent_id = ${agentId}
        AND status IN ('error', 'timeout')
        AND started_at >= ${period.from}
        AND started_at <  ${period.to}
      GROUP BY error_code, signature
      ORDER BY count(*) DESC
      LIMIT 20
    `,
  ]);

  const unpricedByDay = indexUnpricedBy(unpriced, 'day');

  return {
    agent,
    series: byDay.map((row) => ({
      day: row.day,
      runs: Number(row.runs),
      runsError: Number(row.runs_error),
      costUsd: row.cost_usd,
      costBrl: row.cost_brl,
      unpricedRuns: unpricedByDay.get(row.day) ?? 0,
    })),
    latency,
    p50Ms: percentiles[0]?.p50 ?? null,
    p95Ms: percentiles[0]?.p95 ?? null,
    byModel: byModel.map((row) => ({
      provider: row.provider,
      model: row.model,
      spans: Number(row.spans),
      tokensIn: Number(row.tokens_in),
      tokensOut: Number(row.tokens_out),
      tokensCached: Number(row.tokens_cached),
      costUsd: row.cost_usd,
      // Span nao guarda custo em reais: a conversao com cambio congelado vive no run
      // (CLAUDE.md secao 4, regra 8). Inventar a conversao aqui produziria um valor sem
      // taxa registrada, que e exatamente o que a regra proibe.
      costBrl: null,
      // Span de LLM sem `cost_usd` e custo desconhecido, nao custo zero. Sem esta
      // contagem o breakdown por modelo mostraria um total menor que o real com cara de
      // exato (DESIGN_BRIEF.md secao 9.1).
      unpricedRuns: Number(row.unpriced_spans),
    })),
    errorSignatures: errors.map((row) => ({
      code: row.code,
      signature: row.signature,
      runs: Number(row.runs),
      lastSeenAt: row.last_seen_at,
      sampleRunId: row.sample_run_id,
      sampleStartedAt: row.sample_started_at,
    })),
  };
}

async function loadLatencyBuckets(
  tx: TransactionSql,
  context: TenantContext,
  agentId: string,
  period: PeriodInput,
): Promise<readonly LatencyBucket[]> {
  const rows = await tx<{ bucket: number; runs: string }[]>`
    SELECT
      CASE
        WHEN duration_ms <  1000  THEN 0
        WHEN duration_ms <  5000  THEN 1
        WHEN duration_ms < 15000  THEN 2
        WHEN duration_ms < 60000  THEN 3
        ELSE 4
      END AS bucket,
      count(*)::text AS runs
    FROM runs
    WHERE tenant_id = ${context.tenantId}
      AND agent_id = ${agentId}
      AND started_at >= ${period.from}
      AND started_at <  ${period.to}
      AND duration_ms IS NOT NULL
    GROUP BY bucket
  `;

  const byBucket = new Map(rows.map((row) => [Number(row.bucket), Number(row.runs)]));

  return LATENCY_BUCKETS.map((bucket, index) => ({
    label: bucket.label,
    runs: byBucket.get(index) ?? 0,
  }));
}

export interface RunListItem {
  readonly id: string;
  readonly agentId: string;
  readonly agentKey: string;
  readonly agentName: string | null;
  readonly externalRunId: string;
  readonly status: RunStatus;
  readonly startedAt: Date;
  readonly durationMs: number | null;
  readonly channel: string | null;
  readonly costUsd: Money | null;
  readonly costBrl: Money | null;
  readonly pricingSource: string;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly errorCode: string | null;
}

export interface ListRunsInput extends PeriodInput {
  readonly agentId?: string | null;
  readonly status?: RunStatus | null;
  readonly limit?: number;
  /** Pagina a partir deste instante, exclusivo. Vem do ultimo item da pagina anterior. */
  readonly before?: Date | null;
  /**
   * Desempate do cursor: id do ultimo item da pagina anterior.
   *
   * Sem ele, um cursor apenas por `started_at` **perde execucao**. Dois runs podem
   * compartilhar o mesmo instante de inicio: a unica de `runs` e por
   * (tenant, agent, external_run_id, started_at), entao nada impede dois agentes, ou o
   * mesmo agente com execucoes distintas, de comecarem no mesmo milissegundo. Com
   * `started_at < before` as duas linhas ficariam de fora da pagina seguinte, e o
   * usuario nunca saberia. A ordem passa a ser (started_at DESC, id DESC), que e total.
   */
  readonly beforeId?: string | null;
}

export interface RunPage {
  readonly items: readonly RunListItem[];
  /** `startedAt` do ultimo item, para a proxima pagina. Null quando acabou. */
  readonly nextBefore: Date | null;
  /** Id do ultimo item, que desempata instantes iguais. Null quando acabou. */
  readonly nextBeforeId: string | null;
}

const DEFAULT_RUN_PAGE_SIZE = 50;
const MAX_RUN_PAGE_SIZE = 200;

/**
 * Pagina de execucoes, mais recentes primeiro.
 *
 * A paginacao e por `started_at`, e nao por OFFSET, porque `started_at` e a chave de
 * particao: o cursor vira recorte e o Postgres continua podando particao a cada pagina.
 */
export async function listRuns(
  tx: TransactionSql,
  context: TenantContext,
  input: ListRunsInput,
): Promise<RunPage> {
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_RUN_PAGE_SIZE, 1), MAX_RUN_PAGE_SIZE);
  const agentId = input.agentId ?? null;
  const status = input.status ?? null;
  const before = input.before ?? null;
  const beforeId = input.beforeId ?? null;

  const rows = await tx<
    {
      id: string;
      agent_id: string;
      agent_key: string;
      agent_name: string | null;
      external_run_id: string;
      status: RunStatus;
      started_at: Date;
      duration_ms: number | null;
      channel: string | null;
      cost_usd: string | null;
      cost_brl: string | null;
      pricing_source: string;
      tokens_in: number;
      tokens_out: number;
      error_code: string | null;
    }[]
  >`
    SELECT
      r.id, r.agent_id,
      a.key::text AS agent_key,
      a.name      AS agent_name,
      r.external_run_id, r.status, r.started_at, r.duration_ms, r.channel,
      r.cost_usd, r.cost_brl, r.pricing_source::text AS pricing_source,
      r.tokens_in, r.tokens_out, r.error_code
    FROM runs r
    JOIN agents a ON a.id = r.agent_id AND a.tenant_id = r.tenant_id
    WHERE r.tenant_id = ${context.tenantId}
      AND r.started_at >= ${input.from}
      AND r.started_at <  ${input.to}
      ${agentId === null ? tx`` : tx`AND r.agent_id = ${agentId}`}
      ${status === null ? tx`` : tx`AND r.status = ${status}`}
      ${
        before === null
          ? tx``
          : beforeId === null
            ? tx`AND r.started_at < ${before}`
            : tx`AND (r.started_at, r.id) < (${before}, ${beforeId}::uuid)`
      }
    ORDER BY r.started_at DESC, r.id DESC
    LIMIT ${limit + 1}
  `;

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  return {
    items: page.map((row) => ({
      id: row.id,
      agentId: row.agent_id,
      agentKey: row.agent_key,
      agentName: row.agent_name,
      externalRunId: row.external_run_id,
      status: row.status,
      startedAt: row.started_at,
      durationMs: row.duration_ms,
      channel: row.channel,
      costUsd: row.cost_usd,
      costBrl: row.cost_brl,
      pricingSource: row.pricing_source,
      tokensIn: row.tokens_in,
      tokensOut: row.tokens_out,
      errorCode: row.error_code,
    })),
    nextBefore: hasMore ? (page[page.length - 1]?.started_at ?? null) : null,
    nextBeforeId: hasMore ? (page[page.length - 1]?.id ?? null) : null,
  };
}

export interface SpanRow {
  readonly id: string;
  readonly parentSpanId: string | null;
  readonly seq: number;
  readonly type: SpanType;
  readonly name: string;
  readonly startedAt: Date;
  readonly durationMs: number | null;
  readonly status: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly tokensCached: number;
  readonly costUsd: Money | null;
  readonly payloadRef: string | null;
}

export interface RunDetail {
  readonly id: string;
  readonly agentId: string;
  readonly agentKey: string;
  readonly agentName: string | null;
  readonly agentPlatform: string;
  readonly externalRunId: string;
  readonly parentRunId: string | null;
  readonly status: RunStatus;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
  readonly durationMs: number | null;
  readonly channel: string | null;
  readonly endUserRef: string | null;
  readonly inputRef: string | null;
  readonly outputRef: string | null;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly tokensCached: number;
  readonly costUsd: Money | null;
  readonly costBrl: Money | null;
  readonly fxRate: string | null;
  readonly fxRateDate: string | null;
  readonly pricingSource: string;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly tags: readonly string[];
  readonly metadata: Record<string, unknown>;
  readonly spans: readonly SpanRow[];
  /** Spans do run cujo custo o motor de precos nao soube calcular. */
  readonly unpricedSpans: number;
}

/**
 * Detalhe de uma execucao.
 *
 * `startedAtHint` existe por causa do particionamento: com ele a consulta toca uma
 * particao so. Sem ele (link vindo de um alerta antigo, por exemplo) a busca cai numa
 * janela limitada por `RUN_LOOKUP_WINDOW_DAYS`, que ainda poda a maior parte do
 * historico. Nao existe caminho sem recorte nenhum, de proposito.
 */
export async function getRunDetail(
  tx: TransactionSql,
  context: TenantContext,
  runId: string,
  options: { readonly startedAtHint?: Date | null; readonly now?: Date } = {},
): Promise<RunDetail | null> {
  const hint = options.startedAtHint ?? null;
  const now = options.now ?? new Date();

  const janelaLarga = {
    from: new Date(now.getTime() - RUN_LOOKUP_WINDOW_DAYS * 24 * 60 * 60 * 1000),
    to: new Date(now.getTime() + 60 * 60 * 1000),
  };

  // Com a dica, a consulta toca uma particao so. Se ela nao encontrar nada, a busca e
  // refeita na janela larga antes de concluir que o run nao existe: uma dica errada ou
  // truncada num link colado a mao devolveria 404 para uma execucao que esta la, e
  // "nao encontrada" e uma afirmacao forte demais para se apoiar num parametro de URL.
  const encontrado =
    hint === null
      ? await buscarRun(tx, context, runId, janelaLarga)
      : ((await buscarRun(tx, context, runId, {
          from: new Date(hint.getTime() - 1000),
          to: new Date(hint.getTime() + 1000),
        })) ?? (await buscarRun(tx, context, runId, janelaLarga)));

  if (encontrado === undefined) {
    return null;
  }

  return montarDetalhe(tx, context, encontrado);
}

interface RawRunDetailRow {
  readonly id: string;
  readonly agent_id: string;
  readonly agent_key: string;
  readonly agent_name: string | null;
  readonly agent_platform: string;
  readonly external_run_id: string;
  readonly parent_run_id: string | null;
  readonly status: RunStatus;
  readonly started_at: Date;
  readonly ended_at: Date | null;
  readonly duration_ms: number | null;
  readonly channel: string | null;
  readonly end_user_ref: string | null;
  readonly input_ref: string | null;
  readonly output_ref: string | null;
  readonly tokens_in: number;
  readonly tokens_out: number;
  readonly tokens_cached: number;
  readonly cost_usd: string | null;
  readonly cost_brl: string | null;
  readonly fx_rate: string | null;
  readonly fx_rate_date: string | null;
  readonly pricing_source: string;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly tags: string[];
  readonly metadata: Record<string, unknown>;
}

async function buscarRun(
  tx: TransactionSql,
  context: TenantContext,
  runId: string,
  janela: PeriodInput,
): Promise<RawRunDetailRow | undefined> {
  const rows = await tx<RawRunDetailRow[]>`
    SELECT
      r.id, r.agent_id,
      a.key::text      AS agent_key,
      a.name           AS agent_name,
      a.platform::text AS agent_platform,
      r.external_run_id, r.parent_run_id, r.status, r.started_at, r.ended_at,
      r.duration_ms, r.channel, r.end_user_ref, r.input_ref, r.output_ref,
      r.tokens_in, r.tokens_out, r.tokens_cached,
      r.cost_usd, r.cost_brl, r.fx_rate, r.fx_rate_date,
      r.pricing_source::text AS pricing_source,
      r.error_code, r.error_message, r.tags, r.metadata
    FROM runs r
    JOIN agents a ON a.id = r.agent_id AND a.tenant_id = r.tenant_id
    WHERE r.tenant_id = ${context.tenantId}
      AND r.id = ${runId}
      AND r.started_at >= ${janela.from}
      AND r.started_at <  ${janela.to}
    LIMIT 1
  `;

  return rows[0];
}

async function montarDetalhe(
  tx: TransactionSql,
  context: TenantContext,
  run: RawRunDetailRow,
): Promise<RunDetail> {
  const spans = await tx<
    {
      id: string;
      parent_span_id: string | null;
      seq: number;
      type: SpanType;
      name: string;
      started_at: Date;
      duration_ms: number | null;
      status: string | null;
      provider: string | null;
      model: string | null;
      tokens_in: number;
      tokens_out: number;
      tokens_cached: number;
      cost_usd: string | null;
      payload_ref: string | null;
    }[]
  >`
    SELECT
      id, parent_span_id, seq, type, name, started_at, duration_ms, status,
      provider, model, tokens_in, tokens_out, tokens_cached, cost_usd, payload_ref
    FROM spans
    WHERE tenant_id = ${context.tenantId}
      AND run_id = ${run.id}
      AND started_at >= ${new Date(run.started_at.getTime() - 24 * 60 * 60 * 1000)}
      AND started_at <  ${new Date(run.started_at.getTime() + 24 * 60 * 60 * 1000)}
    ORDER BY seq, started_at
  `;

  return {
    id: run.id,
    agentId: run.agent_id,
    agentKey: run.agent_key,
    agentName: run.agent_name,
    agentPlatform: run.agent_platform,
    externalRunId: run.external_run_id,
    parentRunId: run.parent_run_id,
    status: run.status,
    startedAt: run.started_at,
    endedAt: run.ended_at,
    durationMs: run.duration_ms,
    channel: run.channel,
    endUserRef: run.end_user_ref,
    inputRef: run.input_ref,
    outputRef: run.output_ref,
    tokensIn: run.tokens_in,
    tokensOut: run.tokens_out,
    tokensCached: run.tokens_cached,
    costUsd: run.cost_usd,
    costBrl: run.cost_brl,
    fxRate: run.fx_rate,
    fxRateDate: run.fx_rate_date,
    pricingSource: run.pricing_source,
    errorCode: run.error_code,
    errorMessage: run.error_message,
    tags: run.tags,
    metadata: run.metadata,
    spans: spans.map((span) => ({
      id: span.id,
      parentSpanId: span.parent_span_id,
      seq: span.seq,
      type: span.type,
      name: span.name,
      startedAt: span.started_at,
      durationMs: span.duration_ms,
      status: span.status,
      provider: span.provider,
      model: span.model,
      tokensIn: span.tokens_in,
      tokensOut: span.tokens_out,
      tokensCached: span.tokens_cached,
      costUsd: span.cost_usd,
      payloadRef: span.payload_ref,
    })),
    unpricedSpans: spans.filter((span) => span.type === 'llm' && span.cost_usd === null).length,
  };
}
