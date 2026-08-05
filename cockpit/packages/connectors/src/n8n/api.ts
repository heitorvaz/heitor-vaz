import { z } from 'zod';

/**
 * Contrato da API publica do n8n, porta 2 da ingestao (ARCHITECTURE.md secao 3).
 *
 * Endpoint: `GET /api/v1/executions`, autenticado pelo cabecalho `X-N8N-API-KEY`.
 * Parametros que este connector usa: `includeData`, `limit` e `cursor`.
 *
 * Tres caracteristicas da API real moldam tudo o que vem depois, e por isso ficam
 * registradas aqui e nao no codigo que as consome:
 *
 * 1. **Nao existe filtro por data.** O endpoint aceita `workflowId`, `status`,
 *    `projectId` e paginacao, e nada mais. Nao ha `startedAfter`. Ou seja, o cursor por
 *    `startedAt` que a spec pede nao e um parametro da chamada: ele e uma marca d'agua
 *    nossa, e a leitura caminha da pagina mais recente para tras ate cruza-la
 *    (ver `cursor.ts` e `poll.ts`)
 * 2. **A ordem e por id decrescente, nao por `startedAt`.** Os dois quase coincidem,
 *    porque a linha da execucao nasce quando ela comeca, mas em modo fila o
 *    `startedAt` pode ficar para tras do id. Por isso a parada nao e no primeiro item
 *    velho: e na primeira pagina inteiramente velha, e a marca d'agua ainda recua uma
 *    janela de seguranca
 * 3. **`data` chega ora como objeto, ora como string JSON.** O n8n guarda a execucao
 *    serializada e nem toda versao a desserializa antes de responder. Aceitar as duas
 *    formas custa tres linhas e evita perder a waterfall inteira contra uma instancia
 *    de versao diferente
 *
 * O schema e deliberadamente permissivo (`passthrough`, quase tudo opcional). Um campo
 * novo em uma versao mais nova do n8n nao pode derrubar a leitura de um cliente, e um
 * campo que sumiu precisa aparecer como ausencia explicita, nunca como valor inventado
 * (CLAUDE.md secao 4, regra 9).
 */

/** Caminho do endpoint de execucoes na API publica. */
export const N8N_EXECUTIONS_PATH = '/api/v1/executions';

/** Cabecalho de autenticacao da API publica do n8n. */
export const N8N_API_KEY_HEADER = 'X-N8N-API-KEY';

/** Teto de itens por pagina aceito pela API publica. */
export const N8N_MAX_PAGE_SIZE = 250;

/**
 * `status` da execucao.
 *
 * Versoes antigas nao mandam o campo, e ai o desfecho e deduzido de `finished`, de
 * `stoppedAt` e da presenca de `resultData.error`.
 */
export const n8nExecutionStatusSchema = z.enum([
  'new',
  'running',
  'waiting',
  'success',
  'error',
  'crashed',
  'canceled',
  'unknown',
]);

/** Como a execucao foi disparada. Vocabulario fechado do n8n. */
export const n8nExecutionModeSchema = z.string().min(1).max(40);

/** Um item de dado que trafega entre nos. `json` e o conteudo do cliente. */
const n8nDataItemSchema = z
  .object({
    json: z.unknown().optional(),
    binary: z.record(z.unknown()).optional(),
  })
  .passthrough();

/**
 * Uma execucao de um no.
 *
 * `startTime` e epoch em milissegundos e `executionTime` e duracao em milissegundos.
 * Um mesmo no aparece varias vezes quando esta dentro de laco, e por isso `runData`
 * mapeia nome do no para uma **lista**.
 */
export const n8nTaskDataSchema = z
  .object({
    startTime: z.number().optional(),
    executionTime: z.number().optional(),
    executionStatus: z.string().min(1).max(40).optional(),
    executionIndex: z.number().optional(),
    source: z.array(z.unknown()).optional(),
    error: z.record(z.unknown()).optional(),
    data: z.record(z.array(z.array(n8nDataItemSchema).nullable())).optional(),
  })
  .passthrough();

/** Erro que encerrou a execucao. Traz o no culpado, que e o que o suporte precisa. */
export const n8nExecutionErrorSchema = z
  .object({
    name: z.string().optional(),
    message: z.string().optional(),
    description: z.string().nullish(),
    node: z
      .object({ name: z.string().optional(), type: z.string().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const n8nRunExecutionDataSchema = z
  .object({
    resultData: z
      .object({
        runData: z.record(z.array(n8nTaskDataSchema)).optional(),
        lastNodeExecuted: z.string().optional(),
        error: n8nExecutionErrorSchema.optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/**
 * Definicao do workflow que veio junto da execucao.
 *
 * Opcional de proposito: nem toda versao do n8n a devolve em `GET /executions`. Quando
 * ela vem, o tipo de cada no permite classificar o span (llm, http, decisao); quando nao
 * vem, o span cai no tipo generico em vez de ser adivinhado.
 */
export const n8nWorkflowDataSchema = z
  .object({
    id: z.union([z.string(), z.number()]).optional(),
    name: z.string().optional(),
    nodes: z
      .array(z.object({ name: z.string(), type: z.string().optional() }).passthrough())
      .optional(),
  })
  .passthrough();

export const n8nExecutionSchema = z
  .object({
    id: z.union([z.string(), z.number()]),
    workflowId: z.union([z.string(), z.number()]).nullish(),
    status: n8nExecutionStatusSchema.optional(),
    finished: z.boolean().optional(),
    mode: n8nExecutionModeSchema.optional(),
    retryOf: z.union([z.string(), z.number()]).nullish(),
    retrySuccessId: z.union([z.string(), z.number()]).nullish(),
    startedAt: z.string().optional(),
    stoppedAt: z.string().nullish(),
    waitTill: z.string().nullish(),
    /** Metadado de negocio que o proprio workflow grava. Vira o bloco `business`. */
    customData: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
    data: z.union([n8nRunExecutionDataSchema, z.string()]).optional(),
    workflowData: n8nWorkflowDataSchema.optional(),
  })
  .passthrough();

/** Envelope da resposta: `{ data: [...], nextCursor: "..." | null }`. */
export const n8nExecutionListSchema = z.object({
  data: z.array(n8nExecutionSchema),
  nextCursor: z.string().nullish(),
});

export type N8nExecutionStatus = z.infer<typeof n8nExecutionStatusSchema>;
export type N8nTaskData = z.infer<typeof n8nTaskDataSchema>;
export type N8nRunExecutionData = z.infer<typeof n8nRunExecutionDataSchema>;
export type N8nWorkflowData = z.infer<typeof n8nWorkflowDataSchema>;
export type N8nExecution = z.infer<typeof n8nExecutionSchema>;
export type N8nExecutionList = z.infer<typeof n8nExecutionListSchema>;

/**
 * Desembrulha `data`, que pode chegar como objeto ou como string JSON.
 *
 * Devolve `null` quando nao ha dado ou quando a string nao e JSON valido. Nao lanca: uma
 * execucao com dado corrompido continua virando run, so sem waterfall. Perder o run
 * inteiro por causa disso seria trocar informacao parcial por nenhuma.
 */
export function unwrapExecutionData(execution: N8nExecution): N8nRunExecutionData | null {
  const { data } = execution;

  if (data === undefined) {
    return null;
  }

  if (typeof data !== 'string') {
    return data;
  }

  try {
    const parsed: unknown = JSON.parse(data);
    const result = n8nRunExecutionDataSchema.safeParse(parsed);

    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
