import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { getAgentDetail, getOverview, getRunDetail, listPortalAgents, listRuns } from '@cockpit/db';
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
