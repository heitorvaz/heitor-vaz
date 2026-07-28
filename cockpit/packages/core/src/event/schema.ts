import { z } from 'zod';

/**
 * Evento canonico.
 *
 * Tudo que entra por qualquer uma das cinco portas de ingestao vira isto
 * (ARCHITECTURE.md secao 3.1). O schema e a fronteira do dominio: depois daqui
 * ninguem mais lida com formato de plataforma.
 */

/** Plataformas reconhecidas (DDL de `agents`, ARCHITECTURE.md secao 2.3). */
export const agentPlatformSchema = z.enum([
  'n8n',
  'leavo',
  'http',
  'openai_assistant',
  'langchain',
  'crewai',
  'custom',
  'paperclip',
]);

/** Status de um run (DDL de `runs`). */
export const runStatusSchema = z.enum(['running', 'success', 'error', 'timeout', 'cancelled']);

/** Tipo de span (DDL de `spans`). */
export const spanTypeSchema = z.enum([
  'llm',
  'tool',
  'http',
  'retrieval',
  'agent',
  'decision',
  'human',
]);

export const eventTypeSchema = z.enum([
  'run.started',
  'run.finished',
  'run.failed',
  'step.completed',
  'metric.custom',
  'agent.heartbeat',
]);

/** Timestamp ISO 8601. O dominio trabalha sempre em UTC (CLAUDE.md secao 7). */
const isoTimestampSchema = z
  .string()
  .datetime({ offset: true })
  .describe('Timestamp ISO 8601, interpretado em UTC');

/** Chave estavel do agente dentro do tenant. Vira `agents.key`. */
const agentKeySchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'agent.key aceita apenas minusculas, digito, ponto, hifen e _');

/** Valor decimal em string. Dinheiro nunca trafega como float (CLAUDE.md secao 7). */
const decimalStringSchema = z
  .string()
  .regex(/^-?\d+(\.\d+)?$/, 'valor monetario deve ser decimal em string');

export const agentRefSchema = z.object({
  key: agentKeySchema,
  name: z.string().min(1).max(200).optional(),
  platform: agentPlatformSchema,
});

export const runRefSchema = z.object({
  id: z.string().min(1).max(200),
  parent_id: z.string().min(1).max(200).nullish(),
  status: runStatusSchema.optional(),
  started_at: isoTimestampSchema.optional(),
  ended_at: isoTimestampSchema.optional(),
  duration_ms: z.number().int().nonnegative().optional(),
  channel: z.string().min(1).max(60).optional(),
  /** Id do usuario final do cliente, ja pseudonimizado na origem. */
  end_user_ref: z.string().min(1).max(200).optional(),
});

/**
 * Consumo de um modelo dentro do run.
 *
 * `tokens_cached` e subconjunto de `tokens_in`, seguindo a semantica de OpenAI e
 * Anthropic, onde o total de prompt ja inclui os tokens servidos do cache. Ou seja,
 * a parte cobrada na tarifa cheia de entrada e `tokens_in - tokens_cached`.
 *
 * `cost_usd` e opcional e tem precedencia sobre o catalogo: se a origem ja sabe o
 * custo real, ele vence (ARCHITECTURE.md secao 3.2, item 1).
 */
export const usageEntrySchema = z
  .object({
    provider: z.string().min(1).max(60),
    model: z.string().min(1).max(200),
    tokens_in: z.number().int().nonnegative().default(0),
    tokens_out: z.number().int().nonnegative().default(0),
    tokens_cached: z.number().int().nonnegative().default(0),
    cost_usd: decimalStringSchema.optional(),
  })
  .refine((usage) => usage.tokens_cached <= usage.tokens_in, {
    message: 'tokens_cached e subconjunto de tokens_in, entao nao pode ser maior',
    path: ['tokens_cached'],
  });

export const stepSchema = z.object({
  type: spanTypeSchema,
  name: z.string().min(1).max(200),
  seq: z.number().int().nonnegative().optional(),
  started_at: isoTimestampSchema.optional(),
  duration_ms: z.number().int().nonnegative().optional(),
  status: z.string().min(1).max(40).optional(),
  provider: z.string().min(1).max(60).optional(),
  model: z.string().min(1).max(200).optional(),
  tokens_in: z.number().int().nonnegative().optional(),
  tokens_out: z.number().int().nonnegative().optional(),
  tokens_cached: z.number().int().nonnegative().optional(),
  cost_usd: decimalStringSchema.optional(),
  metadata: z.record(z.unknown()).optional(),
});

export const errorRefSchema = z.object({
  code: z.string().min(1).max(120).optional(),
  message: z.string().max(4000).optional(),
});

/**
 * Metricas de negocio do cliente. E o bloco que liga custo a resultado, e por isso
 * o schema e deliberadamente aberto: so o cliente sabe o que e um lead qualificado
 * no negocio dele (ARCHITECTURE.md secao 3.1).
 */
export const businessSchema = z.record(z.union([z.string(), z.number(), z.boolean(), z.null()]));

/**
 * Payload bruto. Nunca vai para coluna do Postgres (CLAUDE.md secao 4, regra 3):
 * o worker sobe para object storage e persiste apenas a referencia.
 */
export const payloadSchema = z.object({
  input: z.unknown().optional(),
  output: z.unknown().optional(),
});

const baseEventShape = {
  event_id: z.string().min(1).max(200),
  ts: isoTimestampSchema,
  agent: agentRefSchema,
  tags: z.array(z.string().min(1).max(60)).max(50).optional(),
  metadata: z.record(z.unknown()).optional(),
};

const runBearingShape = {
  ...baseEventShape,
  usage: z.array(usageEntrySchema).max(200).optional(),
  steps: z.array(stepSchema).max(500).optional(),
  business: businessSchema.optional(),
  payload: payloadSchema.optional(),
};

export const runStartedEventSchema = z.object({
  ...runBearingShape,
  type: z.literal('run.started'),
  run: runRefSchema.extend({ started_at: isoTimestampSchema }),
});

export const runFinishedEventSchema = z.object({
  ...runBearingShape,
  type: z.literal('run.finished'),
  run: runRefSchema,
});

export const runFailedEventSchema = z.object({
  ...runBearingShape,
  type: z.literal('run.failed'),
  run: runRefSchema,
  error: errorRefSchema.optional(),
});

export const stepCompletedEventSchema = z.object({
  ...baseEventShape,
  type: z.literal('step.completed'),
  run: runRefSchema,
  step: stepSchema,
  usage: z.array(usageEntrySchema).max(200).optional(),
  payload: payloadSchema.optional(),
});

export const metricCustomEventSchema = z.object({
  ...baseEventShape,
  type: z.literal('metric.custom'),
  run: runRefSchema.optional(),
  business: businessSchema,
});

export const agentHeartbeatEventSchema = z.object({
  ...baseEventShape,
  type: z.literal('agent.heartbeat'),
});

export const canonicalEventSchema = z.discriminatedUnion('type', [
  runStartedEventSchema,
  runFinishedEventSchema,
  runFailedEventSchema,
  stepCompletedEventSchema,
  metricCustomEventSchema,
  agentHeartbeatEventSchema,
]);

export type AgentPlatform = z.infer<typeof agentPlatformSchema>;
export type RunStatus = z.infer<typeof runStatusSchema>;
export type SpanType = z.infer<typeof spanTypeSchema>;
export type EventType = z.infer<typeof eventTypeSchema>;
export type AgentRef = z.infer<typeof agentRefSchema>;
export type RunRef = z.infer<typeof runRefSchema>;
export type UsageEntry = z.infer<typeof usageEntrySchema>;
export type Step = z.infer<typeof stepSchema>;
export type BusinessMetrics = z.infer<typeof businessSchema>;
export type CanonicalEvent = z.infer<typeof canonicalEventSchema>;

/** Eventos que carregam `usage` e portanto passam pelo motor de precos. */
export type UsageBearingEvent = Extract<CanonicalEvent, { usage?: UsageEntry[] }>;

/** Extrai o `usage` de qualquer evento, devolvendo lista vazia quando nao houver. */
export function usageOf(event: CanonicalEvent): readonly UsageEntry[] {
  return 'usage' in event && event.usage !== undefined ? event.usage : [];
}
