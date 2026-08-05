import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { isMoney } from '@cockpit/core';
import {
  MaxAdminsReachedError,
  createModelPrice,
  inviteFirstAdmin,
  listConsoleTenants,
  listModelPricing,
  listParsingErrors,
  listUnpricedModels,
  provisionTenant,
} from '@cockpit/db';
import { consoleProcedure, createTrpcRouter } from '../trpc';

/**
 * Rotas do Console StartU (ARCHITECTURE.md secao 6, bloco Console StartU).
 *
 * Todo resolver delega para `packages/db/src/repositories/console.ts`. Nenhum SQL nasce
 * aqui nem em componente (CLAUDE.md secao 4, regra 1), e nenhuma rota deste arquivo
 * responde 403: quem nao e staff recebe 404 em `consoleProcedure`, antes de chegar a
 * qualquer resolver.
 */

const DIA_MS = 24 * 60 * 60 * 1000;

/** Piso a partir do qual agente ativo sem execucao vira sinal de saude na lista. */
export const HORAS_ATE_SILENCIO = 48;

const periodInput = z.object({
  days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
});

/**
 * Recorte do console: janela escolhida, mes corrente e o piso de silencio.
 *
 * O fim e o inicio do dia seguinte ao de hoje, e nao o instante atual, porque o custo
 * sai do rollup diario: cortar no meio do dia esconderia execucao ja gravada hoje.
 */
export function resolveConsolePeriod(
  days: number,
  now: Date = new Date(),
): { from: Date; to: Date; monthFrom: Date; silenceBefore: Date } {
  const inicioDeAmanha = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );

  return {
    from: new Date(inicioDeAmanha.getTime() - days * DIA_MS),
    to: inicioDeAmanha,
    monthFrom: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    silenceBefore: new Date(now.getTime() - HORAS_ATE_SILENCIO * 60 * 60 * 1000),
  };
}

/**
 * Valor monetario chega como string decimal, nunca como number.
 *
 * `numeric(14,6)` no banco e `Money` no dominio sao string exata. Aceitar `number` aqui
 * poria ponto flutuante no caminho do preco de tabela, que e a origem de todo custo
 * calculado (CLAUDE.md secao 7).
 */
const money = z
  .string()
  .trim()
  .min(1)
  .refine((value) => isMoney(value), 'Informe um valor decimal valido.')
  .refine((value) => Number(value) >= 0, 'Preco nao pode ser negativo.');

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use o formato AAAA-MM-DD.')
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), 'Data inexistente.');

const slug = z
  .string()
  .trim()
  .min(2)
  .max(60)
  .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, 'Use apenas minusculas, numeros e hifen.');

export const consoleRouter = createTrpcRouter({
  tenants: consoleProcedure
    .input(periodInput)
    .query(({ ctx, input }) =>
      listConsoleTenants(ctx.tx, ctx.console, resolveConsolePeriod(input.days)),
    ),

  modelPricing: consoleProcedure
    .input(z.object({ provider: z.string().trim().nullish(), model: z.string().trim().nullish() }))
    .query(({ ctx, input }) =>
      listModelPricing(ctx.tx, ctx.console, {
        provider: input.provider ?? null,
        model: input.model ?? null,
      }),
    ),

  unpricedModels: consoleProcedure
    .input(periodInput)
    .query(({ ctx, input }) =>
      listUnpricedModels(ctx.tx, ctx.console, resolveConsolePeriod(input.days)),
    ),

  parsingErrors: consoleProcedure
    .input(periodInput)
    .query(({ ctx, input }) =>
      listParsingErrors(ctx.tx, ctx.console, resolveConsolePeriod(input.days)),
    ),

  provisionTenant: consoleProcedure
    .input(
      z.object({
        slug,
        name: z.string().trim().min(2).max(120),
        cnpj: z.string().trim().max(20).nullish(),
        plan: z.string().trim().max(40).default('consulting'),
        maxAdmins: z.number().int().min(1).max(10).default(1),
        retentionDays: z.number().int().min(7).max(3650).default(90),
        adminEmail: z.string().trim().email('Informe um e-mail valido.').nullish(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await provisionTenant(ctx.tx, ctx.console, {
          slug: input.slug,
          name: input.name,
          cnpj: input.cnpj ?? null,
          plan: input.plan,
          maxAdmins: input.maxAdmins,
          retentionDays: input.retentionDays,
          adminEmail: input.adminEmail ?? null,
        });
      } catch (error) {
        throw traduzirConflito(error, `Ja existe um cliente com o identificador ${input.slug}.`);
      }
    }),

  inviteFirstAdmin: consoleProcedure
    .input(
      z.object({
        tenantId: z.string().uuid(),
        email: z.string().trim().email('Informe um e-mail valido.'),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await inviteFirstAdmin(ctx.tx, ctx.console, input);
      } catch (error) {
        if (error instanceof MaxAdminsReachedError) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Este cliente ja atingiu o limite de administradores configurado.',
          });
        }

        throw error;
      }
    }),

  createModelPrice: consoleProcedure
    .input(
      z.object({
        provider: z.string().trim().min(1).max(60),
        model: z.string().trim().min(1).max(120),
        effectiveFrom: isoDate,
        inputPer1m: money,
        outputPer1m: money,
        cachedInputPer1m: money.nullish(),
        currency: z.literal('USD').default('USD'),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await createModelPrice(ctx.tx, ctx.console, {
          provider: input.provider,
          model: input.model,
          effectiveFrom: input.effectiveFrom,
          inputPer1m: input.inputPer1m,
          outputPer1m: input.outputPer1m,
          cachedInputPer1m: input.cachedInputPer1m ?? null,
          currency: input.currency,
        });
      } catch (error) {
        throw traduzirConflito(
          error,
          `Ja existe um preco de ${input.provider} ${input.model} comecando em ${input.effectiveFrom}.`,
        );
      }
    }),
});

interface PostgresUniqueViolation {
  readonly code?: string;
}

/**
 * Traduz violacao de unicidade em conflito legivel.
 *
 * O indice unico e a defesa real (duas vigencias no mesmo dia, dois clientes com o mesmo
 * identificador). Checar antes com um SELECT deixaria janela de corrida, entao a regra
 * continua no banco e a interface so explica o que aconteceu.
 */
function traduzirConflito(error: unknown, message: string): unknown {
  const codigo = (error as PostgresUniqueViolation | null)?.code;

  return codigo === '23505' ? new TRPCError({ code: 'CONFLICT', message }) : error;
}
