import { compareMoney, sumMoney, type Money } from '@cockpit/core';
import type { TransactionSql } from 'postgres';
import type { TenantContext } from '../context';
import {
  getOverview,
  listPortalAgents,
  type CostAggregate,
  type DailyPoint,
  type OverviewTotals,
  type PeriodInput,
} from './portal';

/**
 * Leitura da tela de Custos (ARCHITECTURE.md secao 6, bloco "Portal do cliente").
 *
 * A tela pede breakdown por agente, por modelo, por provedor e por periodo, mais o
 * comparativo mes a mes. Tres decisoes moldam o arquivo.
 *
 * 1. **Uma funcao so, para a tela e para o export.** `getCostBreakdown` e o unico
 *    caminho: a tela desenha o que ela devolve e o CSV e o PDF escrevem o que ela
 *    devolve, com os mesmos filtros. Duas consultas parecidas escritas em lugares
 *    diferentes divergiriam no primeiro ajuste, e o cliente receberia um arquivo que nao
 *    bate com a tela de onde ele clicou
 * 2. **As agregacoes que ja existem sao a base.** Total, serie diaria e recorte por
 *    agente saem de `getOverview` e de `listPortalAgents`, com o mesmo tratamento de
 *    custo parcial. O que nasce aqui e so o que nao existia: modelo, provedor e mes
 * 3. **Custo desconhecido continua sendo tres estados.** `CostAggregate` acompanha toda
 *    linha, entao nulo, parcial e zero seguem distinguiveis do repositorio ate o PDF
 *    (DESIGN_BRIEF.md secao 9.1)
 */

/** Meses cobertos pelo comparativo, contando o mes em que o periodo termina. */
export const COST_COMPARISON_MONTHS = 6;

/** Teto do comparativo. Janela maior varreria particao de `runs` sem ganho de leitura. */
export const MAX_COST_COMPARISON_MONTHS = 24;

export interface CostBreakdownInput extends PeriodInput {
  /** Recorta o relatorio inteiro em um agente. Null e o tenant inteiro. */
  readonly agentId?: string | null;
  readonly months?: number;
}

export interface CostAgentRow extends CostAggregate {
  readonly agentId: string;
  readonly key: string;
  readonly name: string | null;
  readonly runs: number;
  readonly runsError: number;
}

/**
 * Linha de modelo.
 *
 * `unpricedRuns` aqui conta **passos** de LLM sem custo, e nao execucoes, pela mesma
 * razao de `getAgentDetail`: o recorte por modelo so existe no span. O nome vem de
 * `CostAggregate` para a UI tratar incompletude de um jeito so.
 */
export interface CostModelRow extends CostAggregate {
  readonly provider: string | null;
  readonly model: string | null;
  readonly spans: number;
  readonly runs: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly tokensCached: number;
}

export interface CostProviderRow extends CostAggregate {
  readonly provider: string | null;
  /** Modelos distintos vistos deste provedor no periodo. */
  readonly models: number;
  readonly spans: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly tokensCached: number;
}

export interface CostMonthRow extends CostAggregate {
  /** `YYYY-MM` em UTC. A conversao para America/Sao_Paulo e so na apresentacao. */
  readonly month: string;
  readonly runs: number;
  /**
   * Verdadeiro quando o mes ainda nao terminou dentro do recorte lido.
   *
   * Sem esta marca, comparar o mes corrente pela metade com o mes anterior inteiro
   * produziria uma queda de custo que nunca aconteceu.
   */
  readonly partial: boolean;
}

export interface CostBreakdown {
  readonly totals: OverviewTotals;
  readonly byDay: readonly DailyPoint[];
  readonly byAgent: readonly CostAgentRow[];
  readonly byModel: readonly CostModelRow[];
  readonly byProvider: readonly CostProviderRow[];
  readonly byMonth: readonly CostMonthRow[];
  /** Eco dos filtros aplicados, para o export declarar o recorte que ele representa. */
  readonly filters: {
    readonly from: Date;
    readonly to: Date;
    readonly agentId: string | null;
    readonly months: number;
  };
}

interface RawModelRow {
  readonly provider: string | null;
  readonly model: string | null;
  readonly spans: string;
  readonly runs: string;
  readonly tokens_in: string;
  readonly tokens_out: string;
  readonly tokens_cached: string;
  readonly cost_usd: string | null;
  readonly unpriced_spans: string;
}

interface RawMonthRow {
  readonly month: string;
  readonly runs: string;
  readonly cost_usd: string | null;
  readonly cost_brl: string | null;
}

/**
 * Breakdown completo de custo do periodo.
 *
 * Todas as consultas filtram `tenant_id` explicitamente, mesmo com a RLS ativa
 * (CLAUDE.md secao 4, regra 1). O recorte de visibilidade por agente continua sendo o da
 * RLS: um member ve o custo do proprio recorte, e nao o do tenant inteiro, exatamente
 * como no overview.
 */
export async function getCostBreakdown(
  tx: TransactionSql,
  context: TenantContext,
  input: CostBreakdownInput,
): Promise<CostBreakdown> {
  const period: PeriodInput = { from: input.from, to: input.to };
  const agentId = input.agentId ?? null;
  const months = clampMonths(input.months ?? COST_COMPARISON_MONTHS);
  const monthsFrom = comparisonStart(input.to, months);

  const [overview, agentes, modelos, meses, mesesSemPreco] = await Promise.all([
    getOverview(tx, context, period, { agentId }),
    listPortalAgents(tx, context, period, agentId === null ? {} : { agentId }),
    loadModelBreakdown(tx, context, period, agentId),
    tx<RawMonthRow[]>`
      SELECT
        to_char(day, 'YYYY-MM')      AS month,
        COALESCE(sum(runs), 0)::text AS runs,
        sum(cost_usd)::text          AS cost_usd,
        sum(cost_brl)::text          AS cost_brl
      FROM agent_metrics_daily
      WHERE tenant_id = ${context.tenantId}
        AND day >= (${monthsFrom}::timestamptz AT TIME ZONE 'UTC')::date
        AND day <  (${input.to}::timestamptz AT TIME ZONE 'UTC')::date
        ${agentId === null ? tx`` : tx`AND agent_id = ${agentId}`}
      GROUP BY month
      ORDER BY month
    `,
    // Cai no indice parcial `runs_unpriced_idx`, criado no PR 5. Sem esta contagem o
    // comparativo mostraria um mes com total menor que o real com cara de exato.
    tx<{ month: string; runs: string }[]>`
      SELECT
        to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month,
        count(*)::text AS runs
      FROM runs
      WHERE tenant_id = ${context.tenantId}
        AND pricing_source = 'unpriced'
        AND started_at >= ${monthsFrom}
        AND started_at <  ${input.to}
        ${agentId === null ? tx`` : tx`AND agent_id = ${agentId}`}
      GROUP BY month
    `,
  ]);

  return {
    totals: overview.totals,
    byDay: overview.series,
    // Agente sem nenhuma execucao no periodo nao contribui com custo nenhum, e mante-lo
    // na tabela encheria o relatorio de linhas zeradas. Ele continua visivel na tela de
    // Agentes, que e onde a ausencia de execucao e a informacao.
    byAgent: agentes
      .filter((agente) => agente.runs > 0 || agente.unpricedRuns > 0)
      .map((agente) => ({
        agentId: agente.id,
        key: agente.key,
        name: agente.name,
        runs: agente.runs,
        runsError: agente.runsError,
        costUsd: agente.costUsd,
        costBrl: agente.costBrl,
        unpricedRuns: agente.unpricedRuns,
      }))
      .sort(porCustoDesc),
    byModel: modelos,
    byProvider: agruparPorProvedor(modelos),
    byMonth: montarMeses(meses, mesesSemPreco, monthsFrom, input.to, months),
    filters: { from: input.from, to: input.to, agentId, months },
  };
}

/**
 * Consumo por provedor e modelo.
 *
 * Sai de `spans`, e nao do rollup, porque `agent_metrics_daily` nao guarda modelo. O
 * recorte de tempo aparece nas duas pontas do JOIN de proposito: `runs` e `spans` sao
 * particionadas por mes em `started_at`, entao sem os dois lados o Postgres poda apenas
 * uma das tabelas (packages/db/PARTITIONING.md).
 */
async function loadModelBreakdown(
  tx: TransactionSql,
  context: TenantContext,
  period: PeriodInput,
  agentId: string | null,
): Promise<readonly CostModelRow[]> {
  const rows = await tx<RawModelRow[]>`
    SELECT
      s.provider,
      s.model,
      count(*)::text                          AS spans,
      count(DISTINCT s.run_id)::text          AS runs,
      COALESCE(sum(s.tokens_in), 0)::text     AS tokens_in,
      COALESCE(sum(s.tokens_out), 0)::text    AS tokens_out,
      COALESCE(sum(s.tokens_cached), 0)::text AS tokens_cached,
      sum(s.cost_usd)::text                   AS cost_usd,
      count(*) FILTER (WHERE s.cost_usd IS NULL)::text AS unpriced_spans
    FROM spans s
    JOIN runs r
      ON r.id = s.run_id
     AND r.tenant_id = s.tenant_id
     AND r.started_at >= ${period.from}
     AND r.started_at <  ${period.to}
    WHERE s.tenant_id = ${context.tenantId}
      AND s.started_at >= ${period.from}
      AND s.started_at <  ${period.to}
      AND s.type = 'llm'
      ${agentId === null ? tx`` : tx`AND r.agent_id = ${agentId}`}
    GROUP BY s.provider, s.model
  `;

  return rows
    .map((row) => ({
      provider: row.provider,
      model: row.model,
      spans: Number(row.spans),
      runs: Number(row.runs),
      tokensIn: Number(row.tokens_in),
      tokensOut: Number(row.tokens_out),
      tokensCached: Number(row.tokens_cached),
      costUsd: row.cost_usd,
      // Span nao guarda custo em reais: a conversao com cambio congelado vive no run
      // (CLAUDE.md secao 4, regra 8). Converter aqui produziria um valor sem taxa
      // registrada, que e exatamente o que a regra proibe.
      costBrl: null,
      unpricedRuns: Number(row.unpriced_spans),
    }))
    .sort(porCustoDesc);
}

/**
 * Provedor a partir das linhas de modelo.
 *
 * A agregacao acontece em memoria, e nao numa segunda consulta, porque os dois recortes
 * saem exatamente do mesmo conjunto de spans: uma consulta a mais devolveria os mesmos
 * numeros ao custo de mais uma varredura, e abriria a chance de os dois totais
 * divergirem se um dia so um dos filtros mudasse.
 */
function agruparPorProvedor(modelos: readonly CostModelRow[]): readonly CostProviderRow[] {
  const porProvedor = new Map<string, CostModelRow[]>();

  for (const linha of modelos) {
    const chave = linha.provider ?? '';
    const lista = porProvedor.get(chave) ?? [];
    lista.push(linha);
    porProvedor.set(chave, lista);
  }

  const linhas: CostProviderRow[] = [];

  for (const [chave, lista] of porProvedor) {
    linhas.push({
      provider: chave === '' ? null : chave,
      models: lista.length,
      spans: somar(lista, (linha) => linha.spans),
      tokensIn: somar(lista, (linha) => linha.tokensIn),
      tokensOut: somar(lista, (linha) => linha.tokensOut),
      tokensCached: somar(lista, (linha) => linha.tokensCached),
      costUsd: somarCusto(lista.map((linha) => linha.costUsd)),
      costBrl: null,
      unpricedRuns: somar(lista, (linha) => linha.unpricedRuns),
    });
  }

  return linhas.sort(porCustoDesc);
}

/**
 * Comparativo mes a mes, com os meses sem execucao presentes.
 *
 * O preenchimento e proposital: um mes ausente da lista viraria um buraco silencioso no
 * grafico e no CSV, e o leitor concluiria que o periodo comeca depois do que comeca. Mes
 * sem execucao entra com `runs` zero e custo **nulo**, que e "nao houve", e nao "custou
 * zero".
 */
function montarMeses(
  rows: readonly RawMonthRow[],
  semPreco: readonly { readonly month: string; readonly runs: string }[],
  from: Date,
  to: Date,
  months: number,
): readonly CostMonthRow[] {
  const porMes = new Map(rows.map((row) => [row.month, row]));
  const semPrecoPorMes = new Map(semPreco.map((row) => [row.month, Number(row.runs)]));
  const ultimoInstante = new Date(to.getTime() - 1);
  const mesCorrente = monthKey(ultimoInstante);
  const linhas: CostMonthRow[] = [];

  for (let indice = 0; indice < months; indice += 1) {
    const mes = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + indice, 1));
    const chave = monthKey(mes);
    const row = porMes.get(chave);

    linhas.push({
      month: chave,
      runs: Number(row?.runs ?? '0'),
      costUsd: row?.cost_usd ?? null,
      costBrl: row?.cost_brl ?? null,
      unpricedRuns: semPrecoPorMes.get(chave) ?? 0,
      // O ultimo mes so esta completo quando o recorte alcanca o fim dele. Como `to` e
      // exclusivo e costuma ser o inicio de amanha, o mes corrente quase sempre e parcial.
      partial: chave === mesCorrente && !terminaNoFimDoMes(ultimoInstante),
    });
  }

  return linhas;
}

function terminaNoFimDoMes(ultimoInstante: Date): boolean {
  const inicioDoProximoMes = Date.UTC(
    ultimoInstante.getUTCFullYear(),
    ultimoInstante.getUTCMonth() + 1,
    1,
  );

  return inicioDoProximoMes - ultimoInstante.getTime() <= 1;
}

function monthKey(at: Date): string {
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Primeiro dia do mes em que o comparativo comeca.
 *
 * A janela do comparativo nao segue o filtro de dias de proposito: comparar mes a mes
 * com recorte de sete dias nao compara nada. Ela e um numero fixo de meses terminando no
 * mes em que o periodo termina, e a tela diz isso em texto para o leitor nao supor que o
 * filtro se aplica aqui.
 */
export function comparisonStart(to: Date, months: number): Date {
  const ultimoInstante = new Date(to.getTime() - 1);

  return new Date(
    Date.UTC(ultimoInstante.getUTCFullYear(), ultimoInstante.getUTCMonth() - (months - 1), 1),
  );
}

function clampMonths(months: number): number {
  if (!Number.isInteger(months)) {
    return COST_COMPARISON_MONTHS;
  }

  return Math.min(Math.max(months, 1), MAX_COST_COMPARISON_MONTHS);
}

function somar<T>(rows: readonly T[], pick: (row: T) => number): number {
  return rows.reduce((total, row) => total + pick(row), 0);
}

/**
 * Soma preservando a diferenca entre nulo e zero.
 *
 * Lista inteira sem valor devolve null, que e "nada precificado". A aritmetica corre em
 * decimal exato (packages/core/src/money.ts): total de custo nao passa por ponto
 * flutuante em ponto nenhum do caminho (CLAUDE.md secao 7).
 */
function somarCusto(values: readonly (Money | null)[]): Money | null {
  const presentes = values.filter((value): value is Money => value !== null);

  return presentes.length === 0 ? null : sumMoney(presentes);
}

/**
 * Ordena por custo decrescente, com custo desconhecido no fim.
 *
 * Linha sem preco nao pode competir como se fosse zero: ela iria para o fim da tabela de
 * qualquer jeito, mas por afirmar que nao custou nada, e nao por nao se saber.
 */
function porCustoDesc(a: CostAggregate, b: CostAggregate): number {
  if (a.costUsd === null && b.costUsd === null) {
    return 0;
  }

  if (a.costUsd === null) {
    return 1;
  }

  if (b.costUsd === null) {
    return -1;
  }

  return compareMoney(b.costUsd, a.costUsd);
}
