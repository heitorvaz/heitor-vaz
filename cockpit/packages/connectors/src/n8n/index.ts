/**
 * Connector n8n de pull (ARCHITECTURE.md secao 3, porta 2).
 *
 * Superficie publica do connector. Quem consome (o job agendado do worker) so conhece
 * este barril, no mesmo padrao de `apps/worker/src/pipeline/index.ts`.
 *
 * A divisao de responsabilidade e proposital: este pacote sabe falar n8n e nao sabe
 * nada de banco, de fila nem de cofre. Ele le paginas por uma porta (`N8nClient`),
 * devolve evento canonico e o cursor correspondente, e quem persiste e enfileira e o
 * worker. E o que permite testar paginacao, retomada e instancia fora do ar sem
 * Postgres e sem Redis.
 */

export {
  N8N_API_KEY_HEADER,
  N8N_EXECUTIONS_PATH,
  N8N_MAX_PAGE_SIZE,
  n8nExecutionListSchema,
  n8nExecutionSchema,
  unwrapExecutionData,
} from './api';
export type {
  N8nExecution,
  N8nExecutionList,
  N8nExecutionStatus,
  N8nRunExecutionData,
  N8nTaskData,
  N8nWorkflowData,
} from './api';
export { N8N_AGENT_KEY_PREFIX, n8nAgentKey } from './agent-key';
export { DEFAULT_TIMEOUT_MS, N8nRequestError, createN8nHttpClient } from './client';
export type { N8nClient, N8nHttpClientOptions, N8nListRequest } from './client';
export {
  DEFAULT_INITIAL_LOOKBACK_HOURS,
  DEFAULT_MAX_PAGES,
  DEFAULT_PAGE_SIZE,
  EMPTY_CURSOR,
  N8N_PULL_CONFIG_KEY,
  N8nPullConfigError,
  OVERLAP_MS,
  n8nPullConfigSchema,
  n8nPullCursorSchema,
  pollBoundary,
  readPullConfig,
  writeCursor,
} from './cursor';
export type { N8nPullConfig, N8nPullCursor } from './cursor';
export {
  MAX_STEPS_PER_EVENT,
  N8N_PULL_CONNECTOR,
  n8nEventId,
  normalizeN8nExecution,
  normalizeN8nExecutions,
  runStatusOf,
  spanTypeOf,
} from './normalize';
export { pollN8nExecutions } from './poll';
export type { N8nPollOptions, N8nPollPage, N8nRejectedExecution } from './poll';
