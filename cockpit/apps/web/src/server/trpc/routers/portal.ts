import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  COST_COMPARISON_MONTHS,
  MAX_COST_COMPARISON_MONTHS,
  getAgentDetail,
  getCostBreakdown,
  getOverview,
  getRunDetail,
  listPortalAgents,
  listRuns,
  writeAuditLog,
} from '@cockpit/db';
import type { CostBreakdownInput } from '@cockpit/db';
import { createTrpcRouter, requirePermission } from '../trpc';

/**
 * Rotas de leitura do portal (ARCHITECTURE.md secao 6).
 *
 * Todo resolver aqui delega para o repositorio de `packages/db`. Nenhum SQL nasce
 * neste arquivo, que e o criterio de aceite do PR 7 e a regra 1 do CLAUDE.md secao 4.
 */

const DIA_MS = 24 * 60 * 60 * 1000;

/** Periodos oferecidos pela interface. Texto livre viraria filtro nao auditavel. */
export const PERIOD_DAYS = [7, 30, 90] as const;
export type PeriodDays = (typeof PERIOD_DAYS)[number];

const periodInput = z.object({
  days: z
    .union([z.literal(7), z.literal(30), z.literal(90)])
    .default(30)
    .describe('Tamanho da janela em dias, contada para tras a partir de agora.'),
});

/**
 * Converte a janela em dias para um recorte fechado em UTC.
 *
 * O fim e o inicio do dia seguinte ao de hoje, e nao o instante atual, porque o rollup
 * e diario: cortar no meio do dia esconderia execucoes ja gravadas no dia corrente.
 */
export function resolvePeriod(days: number, now: Date = new Date()): { from: Date; to: Date } {
  const startOfTomorrow = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );

  return { from: new Date(startOfTomorrow.getTime() - days * DIA_MS), to: startOfTomorrow };
}

const runStatus = z.enum(['running', 'success', 'error', 'timeout', 'cancelled']);

/**
 * Filtros da tela de Custos.
 *
 * Declarados uma vez e usados pela tela e pelo export. Dois schemas parecidos em rotas
 * diferentes divergiriam no primeiro ajuste, e o arquivo baixado deixaria de bater com a
 * tela sem que nada quebrasse visivelmente.
 */
const costsInput = periodInput.extend({
  agentId: z.string().uuid().nullish(),
  months: z.number().int().min(1).max(MAX_COST_COMPARISON_MONTHS).default(COST_COMPARISON_MONTHS),
});

function costsPeriod(input: z.infer<typeof costsInput>): CostBreakdownInput {
  return {
    ...resolvePeriod(input.days),
    agentId: input.agentId ?? null,
    months: input.months,
  };
}

export const portalRouter = createTrpcRouter({
  overview: requirePermission('agents.read')
    .input(periodInput)
    .query(({ ctx, input }) => getOverview(ctx.tx, ctx.tenant, resolvePeriod(input.days))),

  agents: requirePermission('agents.read')
    .input(periodInput)
    .query(({ ctx, input }) => listPortalAgents(ctx.tx, ctx.tenant, resolvePeriod(input.days))),

  agent: requirePermission('agents.read')
    .input(periodInput.extend({ agentId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const detail = await getAgentDetail(
        ctx.tx,
        ctx.tenant,
        input.agentId,
        resolvePeriod(input.days),
      );

      if (detail === null) {
        // O agente pode existir e estar fora da visibilidade deste ator. Distinguir os
        // dois casos na resposta revelaria a existencia dele, entao os dois viram 404.
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Agente nao encontrado.' });
      }

      return detail;
    }),

  /**
   * Tela de Custos (ARCHITECTURE.md secao 6).
   *
   * A permissao e `costs.read`, e nao `agents.read`, porque o tenant pode esconder custo
   * de quem nao e admin (packages/core/src/rbac/permissions.ts).
   */
  costs: requirePermission('costs.read')
    .input(costsInput)
    .query(({ ctx, input }) => getCostBreakdown(ctx.tx, ctx.tenant, costsPeriod(input))),

  /**
   * A mesma leitura da tela, para o CSV e o PDF, mais o registro da extracao.
   *
   * Duas coisas justificam um procedure separado em vez de reaproveitar `costs`.
   *
   * 1. **Ele grava `audit_log`.** Baixar o custo consolidado do cliente inteiro e uma
   *    extracao de dado, e ela precisa deixar rastro com ator e IP, especialmente quando
   *    quem baixa e um staff da StartU dentro de uma impersonation. Como e escrita, e
   *    mutation, e nao query
   * 2. **O que ele nao faz e o que importa.** Ele nao monta consulta nenhuma: chama
   *    `getCostBreakdown` com o mesmo `costsInput` e o mesmo `costsPeriod` da tela. O
   *    criterio de aceite do PR e que o arquivo bata com a tela, e a unica forma de isso
   *    nao depender de disciplina e os dois caminhos partirem do mesmo par de funcoes
   */
  costsExport: requirePermission('costs.read')
    .input(costsInput.extend({ format: z.enum(['csv', 'pdf']) }))
    .mutation(async ({ ctx, input }) => {
      const period = costsPeriod(input);
      const breakdown = await getCostBreakdown(ctx.tx, ctx.tenant, period);

      await writeAuditLog(ctx.tx, ctx.tenant, {
        action: 'costs.exported',
        targetType: 'cost_report',
        targetId: null,
        after: {
          format: input.format,
          days: input.days,
          agentId: breakdown.filters.agentId,
          months: breakdown.filters.months,
          from: period.from.toISOString(),
          to: period.to.toISOString(),
          runs: breakdown.totals.runs,
          unpricedRuns: breakdown.totals.unpricedRuns,
        },
      });

      return breakdown;
    }),

  runs: requirePermission('agents.read')
    .input(
      periodInput.extend({
        agentId: z.string().uuid().nullish(),
        status: runStatus.nullish(),
        limit: z.number().int().min(1).max(200).default(50),
        before: z.date().nullish(),
        // O cursor e composto. Sem o desempate por id, a pagina seguinte descarta as
        // execucoes que empatam no instante com a ultima da pagina anterior.
        beforeId: z.string().uuid().nullish(),
      }),
    )
    .query(({ ctx, input }) =>
      listRuns(ctx.tx, ctx.tenant, {
        ...resolvePeriod(input.days),
        agentId: input.agentId ?? null,
        status: input.status ?? null,
        limit: input.limit,
        before: input.before ?? null,
        beforeId: input.beforeId ?? null,
      }),
    ),

  run: requirePermission('agents.read')
    .input(z.object({ runId: z.string().uuid(), startedAtHint: z.date().nullish() }))
    .query(async ({ ctx, input }) => {
      const detail = await getRunDetail(ctx.tx, ctx.tenant, input.runId, {
        startedAtHint: input.startedAtHint ?? null,
      });

      if (detail === null) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Execucao nao encontrada.' });
      }

      return detail;
    }),
});
