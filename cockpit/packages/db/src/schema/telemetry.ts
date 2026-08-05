import { sql } from 'drizzle-orm';
import {
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { agents } from './agents';
import { tenants } from './tenancy';

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** Escala de dinheiro, a mesma que `MONEY_SCALE` de packages/core/src/money.ts assume. */
const MONEY_PRECISION = { precision: 14, scale: 6, mode: 'string' } as const;

/** Status de um run (ARCHITECTURE.md secao 2.3), espelhando `runStatusSchema` do core. */
export const runStatus = pgEnum('run_status', [
  'running',
  'success',
  'error',
  'timeout',
  'cancelled',
]);

/** Tipo de span, espelhando `spanTypeSchema` de packages/core/src/event/schema.ts. */
export const spanType = pgEnum('span_type', [
  'llm',
  'tool',
  'http',
  'retrieval',
  'agent',
  'decision',
  'human',
]);

/**
 * Origem do custo gravado no run, espelhando `PricingSource` de
 * packages/core/src/pricing/types.ts.
 *
 * `unpriced` existe justamente para o custo desconhecido nao virar zero: ele fica
 * explicito na coluna e alimenta a fila do console StartU (ARCHITECTURE.md secao 3.2,
 * item 3).
 */
export const pricingSource = pgEnum('pricing_source', ['event', 'catalog', 'unpriced']);

/**
 * Execucoes observadas.
 *
 * A tabela e PARTICIONADA POR MES em `started_at` (ARCHITECTURE.md secao 2.3, notas de
 * implementacao). O Drizzle nao expressa particionamento declarativo, entao o DDL real,
 * a funcao que cria a particao do mes e o tratamento de evento fora de faixa vivem em
 * packages/db/PARTITIONING.md e entram por migration custom. As definicoes daqui
 * existem para tipagem e para o repositorio montar query com coluna conferida em tempo
 * de compilacao. Este arquivo fica fora do barrel `schema/index.ts` de proposito: e o
 * que `drizzle.config.ts` enxerga, e o kit geraria daqui uma tabela nao particionada
 * com o nome certo, que parece pronta e nao e.
 *
 * Duas consequencias do particionamento ficam visiveis nesta definicao:
 *
 * - `started_at` e obrigatorio e entra na chave primaria e na unica, porque o Postgres
 *   exige a chave de particao em toda restricao unica de tabela particionada
 * - a unicidade de negocio continua sendo (tenant_id, agent_id, external_run_id), que e
 *   o que da idempotencia ao worker (CLAUDE.md secao 4, regra 6). O `started_at` na
 *   chave e imposicao do particionamento, e por isso o worker precisa manter o mesmo
 *   `started_at` entre os eventos de um mesmo run. O procedimento esta no PARTITIONING.md
 *
 * Nenhum payload bruto mora aqui: input e output vao para object storage e ficam so
 * como referencia (CLAUDE.md secao 4, regra 3).
 */
export const runs = pgTable(
  'runs',
  {
    id: uuid('id')
      .notNull()
      .default(sql`gen_random_uuid()`),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    /** Id da execucao na plataforma de origem. E a chave da idempotencia. */
    externalRunId: text('external_run_id').notNull(),
    /**
     * Guarda o `external_run_id` do run pai, nao o uuid dele. Sao dois motivos: o pai
     * pode chegar depois do filho, e chave estrangeira para tabela particionada exigiria
     * carregar tambem o `started_at` do pai. Como texto, o vinculo continua resolvivel
     * por (tenant_id, external_run_id) a qualquer momento e nunca se perde.
     */
    parentRunId: text('parent_run_id'),
    status: runStatus('status').notNull(),
    /** Chave de particao. Sempre em UTC e imutavel depois do primeiro evento do run. */
    startedAt: timestamptz('started_at').notNull(),
    endedAt: timestamptz('ended_at'),
    durationMs: integer('duration_ms'),
    /** Id do usuario final do cliente, ja pseudonimizado na origem. */
    endUserRef: text('end_user_ref'),
    channel: text('channel'),
    inputRef: text('input_ref'),
    outputRef: text('output_ref'),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    /** Subconjunto de `tokens_in`, seguindo a semantica de OpenAI e Anthropic. */
    tokensCached: integer('tokens_cached').notNull().default(0),
    /**
     * Nulo quando o run nao pode ser precificado, nunca zero. Zero afirmaria custo
     * inexistente e esconderia consumo real atras de um numero menor.
     */
    costUsd: numeric('cost_usd', MONEY_PRECISION),
    costBrl: numeric('cost_brl', MONEY_PRECISION),
    /**
     * Cambio congelado no registro, com a data da cotacao efetivamente usada, que pode
     * ser anterior a do run quando cai em fim de semana ou feriado. Sem estas duas
     * colunas o historico mudaria sozinho na proxima variacao do dolar (CLAUDE.md secao
     * 4, regra 8).
     */
    fxRate: numeric('fx_rate', MONEY_PRECISION),
    fxRateDate: date('fx_rate_date', { mode: 'string' }),
    pricingSource: pricingSource('pricing_source').notNull().default('unpriced'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    tags: text('tags')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    metadata: jsonb('metadata')
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (table) => [
    primaryKey({ columns: [table.id, table.startedAt] }),
    uniqueIndex('runs_tenant_agent_external_key').on(
      table.tenantId,
      table.agentId,
      table.externalRunId,
      table.startedAt,
    ),
    index('runs_tenant_started_idx').on(table.tenantId, table.startedAt),
    index('runs_tenant_agent_started_idx').on(table.tenantId, table.agentId, table.startedAt),
    index('runs_tenant_status_started_idx').on(table.tenantId, table.status, table.startedAt),
    // Fila de modelos sem preco no console StartU. Parcial porque a expectativa e que
    // seja um punhado de linhas dentro de uma tabela muito grande.
    index('runs_unpriced_idx')
      .on(table.tenantId, table.startedAt)
      .where(sql`${table.pricingSource} = 'unpriced'`),
  ],
);

/**
 * Passos dentro de um run (llm, tool, http, decisao).
 *
 * Particionada por mes em `started_at` pelos mesmos motivos de `runs`, com o mesmo
 * detalhe de chave primaria composta. Ver packages/db/PARTITIONING.md.
 *
 * `run_id` nao tem chave estrangeira de proposito: `runs` e particionada e sua chave
 * primaria e (id, started_at), entao uma FK teria de carregar tambem o `started_at` do
 * run, que nao e o mesmo do span. O vinculo e garantido pelo worker, que escreve run e
 * spans na mesma transacao.
 */
export const spans = pgTable(
  'spans',
  {
    id: uuid('id')
      .notNull()
      .default(sql`gen_random_uuid()`),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    runId: uuid('run_id').notNull(),
    parentSpanId: uuid('parent_span_id'),
    /**
     * `event_id` canonico do evento que originou o span.
     *
     * Junto de `source_index` e a identidade estavel que permite upsert em vez de apagar
     * e regravar a waterfall inteira a cada evento (migration 0012). Nulo apenas em span
     * gravado antes dessa migration, que continua legivel e so nao participa do upsert.
     */
    sourceEventId: text('source_event_id'),
    /**
     * Posicao do passo dentro do evento de origem.
     *
     * Nao confundir com `seq`: `seq` vem da origem, ordena a waterfall e pode repetir ou
     * faltar; `source_index` e a ordem no payload do evento, deterministica para o mesmo
     * evento e unica dentro dele.
     */
    sourceIndex: integer('source_index'),
    /** Ordem do passo dentro do run, que e o que monta a waterfall do run detail. */
    seq: integer('seq').notNull().default(0),
    type: spanType('type').notNull(),
    name: text('name').notNull(),
    /**
     * Chave de particao, obrigatoria. O evento pode nao trazer `started_at` no passo,
     * e nesse caso o worker herda o do run em vez de usar `now()`: usar o relogio da
     * ingestao jogaria spans de um mesmo run em particoes diferentes.
     */
    startedAt: timestamptz('started_at').notNull(),
    durationMs: integer('duration_ms'),
    /** Status livre vindo da origem (`ok`, `error`, `retry`), nao o enum de run. */
    status: text('status'),
    provider: text('provider'),
    model: text('model'),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    tokensCached: integer('tokens_cached').notNull().default(0),
    costUsd: numeric('cost_usd', MONEY_PRECISION),
    payloadRef: text('payload_ref'),
    metadata: jsonb('metadata')
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (table) => [
    primaryKey({ columns: [table.id, table.startedAt] }),
    index('spans_tenant_run_seq_idx').on(table.tenantId, table.runId, table.seq),
    index('spans_tenant_started_idx').on(table.tenantId, table.startedAt),
    // Rede de seguranca da identidade, nao o mecanismo do upsert: o `started_at` de um
    // span pode mudar entre duas passadas do mesmo evento, entao `ON CONFLICT` contra
    // ela nao daria idempotencia. O raciocinio inteiro esta na migration 0012 e em
    // `upsertSpans`. Parcial porque span antigo nao tem identidade para defender.
    uniqueIndex('spans_source_identity_key')
      .on(table.tenantId, table.runId, table.sourceEventId, table.sourceIndex, table.startedAt)
      .where(sql`${table.sourceEventId} IS NOT NULL`),
  ],
);
