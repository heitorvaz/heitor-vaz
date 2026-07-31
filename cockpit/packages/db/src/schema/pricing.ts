import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  customType,
  date,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { agents } from './agents';
import { tenants } from './tenancy';

/**
 * Precificacao e agregacao (ARCHITECTURE.md secao 2.3).
 *
 * `model_pricing` e `fx_rates` sao catalogos GLOBAIS e por isso nao tem `tenant_id`,
 * ao contrario de todo o resto do schema. Preco de modelo e cotacao do dia sao fato de
 * mercado, iguais para todos os tenants, e mantidos pela StartU no console cross-tenant
 * (ARCHITECTURE.md secao 6). A consequencia para a migration de RLS e que estas duas
 * tabelas sao a excecao da regra 2 do CLAUDE.md: nao ha `tenant_id` para filtrar, entao
 * a leitura e liberada para qualquer sessao autenticada e a escrita fica restrita a
 * `startu_staff`.
 *
 * `agent_metrics_daily` e por tenant e segue a regra normal, com RLS por `tenant_id`.
 *
 * Todo valor monetario e `numeric` no modo string: entra e sai do banco como decimal
 * exato, sem passar por ponto flutuante em nenhum ponto do caminho ate `Money` de
 * packages/core/src/money.ts (CLAUDE.md secao 7).
 */

/**
 * `citext` porque packages/core/src/pricing/catalog.ts compara provider, modelo e moeda
 * ignorando caixa: `OpenAI` e `openai` chegam das duas formas conforme a origem. Com
 * `text` o indice de busca so serviria com `lower()` dos dois lados da comparacao.
 */
const citext = customType<{ data: string }>({ dataType: () => 'citext' });

/** Escala de dinheiro, a mesma que `MONEY_SCALE` de packages/core/src/money.ts assume. */
const MONEY_PRECISION = { precision: 14, scale: 6, mode: 'string' } as const;

export const modelPricing = pgTable(
  'model_pricing',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    provider: citext('provider').notNull(),
    model: citext('model').notNull(),
    /**
     * Vigencia fechada no inicio e aberta no fim: vale de `effective_from` inclusive ate
     * `effective_to` exclusive, e nulo em `effective_to` significa preco vigente. Mesma
     * semantica de `ModelPricing` em packages/core/src/pricing/types.ts, e e ela que faz
     * corrigir um preco hoje nao mexer no custo de ontem (CLAUDE.md secao 4, regra 8).
     */
    effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
    effectiveTo: date('effective_to', { mode: 'string' }),
    inputPer1m: numeric('input_per_1m', MONEY_PRECISION).notNull(),
    outputPer1m: numeric('output_per_1m', MONEY_PRECISION).notNull(),
    /**
     * Nulo nao e zero: significa que o provedor nao publica tarifa de cache, e o motor
     * de precos cobra o token servido do cache como entrada cheia.
     */
    cachedInputPer1m: numeric('cached_input_per_1m', MONEY_PRECISION),
    currency: citext('currency').notNull().default('USD'),
  },
  (table) => [
    /**
     * Serve a busca de catalog.ts, que e sempre por (provider, model, data do run): o
     * prefixo (provider, model) filtra e `effective_from` ordenado resolve a vigencia.
     * Ser unico tambem impede duas vigencias comecando no mesmo dia para o mesmo modelo,
     * que e a sobreposicao que o resolvedor teria de desempatar por conta propria.
     */
    uniqueIndex('model_pricing_provider_model_from_key').on(
      table.provider,
      table.model,
      table.effectiveFrom,
    ),
    check(
      'model_pricing_period_valid',
      sql`${table.effectiveTo} is null or ${table.effectiveTo} > ${table.effectiveFrom}`,
    ),
    check(
      'model_pricing_rates_non_negative',
      sql`${table.inputPer1m} >= 0
        and ${table.outputPer1m} >= 0
        and (${table.cachedInputPer1m} is null or ${table.cachedInputPer1m} >= 0)`,
    ),
  ],
);

export const fxRates = pgTable(
  'fx_rates',
  {
    /** Data da cotacao, em UTC como o resto do banco (CLAUDE.md secao 7). */
    date: date('date', { mode: 'string' }).notNull(),
    base: citext('base').notNull(),
    quote: citext('quote').notNull(),
    rate: numeric('rate', MONEY_PRECISION).notNull(),
  },
  (table) => [
    /**
     * A ordem da chave e (base, quote, date), nao (date, base, quote), porque a consulta
     * real de `resolveFxRate` fixa o par e procura a cotacao mais recente ate a data do
     * run: nao existe PTAX em fim de semana nem em feriado. Com a data na frente, a
     * mesma busca varreria a tabela inteira.
     */
    primaryKey({ columns: [table.base, table.quote, table.date] }),
    check('fx_rates_rate_positive', sql`${table.rate} > 0`),
  ],
);

/**
 * Rollup diario por agente (ARCHITECTURE.md secao 2.3).
 *
 * E a tabela que sustenta as telas de overview e de custos sem varrer `runs`. O rollup
 * noturno do PR 5 escreve aqui, e a reconciliacao da secao 7.3 confere o contador de
 * budget contra estes numeros.
 */
export const agentMetricsDaily = pgTable(
  'agent_metrics_daily',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    /** Dia em UTC. A conversao para America/Sao_Paulo e so na apresentacao. */
    day: date('day', { mode: 'string' }).notNull(),
    runs: integer('runs').notNull().default(0),
    runsSuccess: integer('runs_success').notNull().default(0),
    runsError: integer('runs_error').notNull().default(0),
    /** `bigint` porque token acumulado de um agente movimentado estoura `integer`. */
    tokensIn: bigint('tokens_in', { mode: 'number' }).notNull().default(0),
    tokensOut: bigint('tokens_out', { mode: 'number' }).notNull().default(0),
    /**
     * Nulo enquanto o dia nao tem custo precificado, nunca zero por omissao. Zero e uma
     * afirmacao de que nao houve custo, e dia com modelo desconhecido nao afirma isso
     * (CLAUDE.md secao 4, regra 9, e ARCHITECTURE.md secao 3.2, item 3).
     */
    costUsd: numeric('cost_usd', MONEY_PRECISION),
    costBrl: numeric('cost_brl', MONEY_PRECISION),
    p50Ms: integer('p50_ms'),
    p95Ms: integer('p95_ms'),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.agentId, table.day] }),
    // Overview e custo do tenant consolidam o dia inteiro sem escolher agente.
    index('agent_metrics_daily_tenant_day_idx').on(table.tenantId, table.day),
  ],
);
