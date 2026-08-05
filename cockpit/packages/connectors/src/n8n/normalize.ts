import {
  canonicalEventSchema,
  type CanonicalEvent,
  type NormalizeItemResult,
  type RunStatus,
  type SpanType,
} from '@cockpit/core';
import {
  n8nExecutionListSchema,
  unwrapExecutionData,
  type N8nExecution,
  type N8nTaskData,
  type N8nWorkflowData,
} from './api';
import { n8nAgentKey } from './agent-key';

/**
 * Normalizacao do n8n para o evento canonico (ARCHITECTURE.md secoes 3 e 3.1).
 *
 * **Custo.** O n8n nao expoe consumo de token na API de execucoes. Nenhum bloco `usage`
 * sai daqui, e a consequencia e deliberada: sem `usage` o motor de precos nao roda, o
 * run entra com `cost_usd` nulo e `pricing_source` fica em `unpriced`, que e o
 * vocabulario que o schema ja tem para custo desconhecido. Zero afirmaria que a
 * execucao nao custou nada, e estimar afirmaria um numero que ninguem mediu. As duas
 * coisas sao proibidas (CLAUDE.md secao 4, regra 9). O custo real destas execucoes entra
 * pela porta 3, o gateway de LLM, ou por um evento da porta 1 com `usage` de verdade,
 * que atualiza o mesmo run porque a identidade e (tenant, agent, external_run_id).
 *
 * **Idempotencia.** `event_id` deriva da execucao e do desfecho dela, entao reler a
 * mesma pagina duas vezes produz o mesmo `event_id` e `events_raw` recusa o duplicado
 * (CLAUDE.md secao 4, regra 6). Uma execucao vista primeiro em andamento e depois
 * concluida produz dois `event_id` diferentes, de proposito: sao dois fatos distintos
 * sobre o mesmo run, que o worker consolida na mesma linha.
 *
 * **Waterfall.** Passo so sai de execucao terminal. Uma execucao ainda em andamento vira
 * `run.started` sem `steps`, porque o `runData` parcial de agora seria substituido pelo
 * completo depois, e span nao e apagado: os dois conjuntos conviveriam na mesma
 * waterfall.
 */

/** Identificador do connector, usado no registro de normalizers e em `connector_type`. */
export const N8N_PULL_CONNECTOR = 'n8n-pull';

/** Teto de passos por evento imposto pelo schema canonico. */
export const MAX_STEPS_PER_EVENT = 500;

/**
 * Normaliza a resposta de `GET /api/v1/executions`.
 *
 * Aceita o envelope `{ data, nextCursor }` e tambem uma lista ou uma execucao solta,
 * porque a fixture de uma execucao especifica (`GET /executions/{id}`) tem a forma solta.
 */
export function normalizeN8nExecutions(raw: unknown): readonly NormalizeItemResult[] {
  return unwrapExecutions(raw).map((item, index) => {
    const event = toCanonicalEvent(item);

    if (event === null) {
      return {
        ok: false as const,
        index,
        issues: [
          {
            index,
            path: 'id',
            message: 'Execucao do n8n sem id ou sem workflowId nao identifica run nem agente.',
          },
        ],
      };
    }

    const parsed = canonicalEventSchema.safeParse(event);

    if (parsed.success) {
      return { ok: true as const, index, event: parsed.data };
    }

    return {
      ok: false as const,
      index,
      issues: parsed.error.issues.map((issue) => ({
        index,
        path: issue.path.join('.'),
        message: issue.message,
      })),
    };
  });
}

function unwrapExecutions(raw: unknown): readonly unknown[] {
  const envelope = n8nExecutionListSchema.safeParse(raw);

  if (envelope.success) {
    return envelope.data.data;
  }

  return Array.isArray(raw) ? raw : [raw];
}

/**
 * Monta o evento canonico de uma execucao.
 *
 * Devolve `null` quando a execucao nao tem identidade, que e o unico caso em que nao ha
 * nada aproveitavel: sem `id` nao existe `external_run_id` e sem `workflowId` nao existe
 * agente a que atribuir o run.
 */
export function toCanonicalEvent(raw: unknown): Record<string, unknown> | null {
  const parsed = n8nExecutionListSchema.shape.data.element.safeParse(raw);

  if (!parsed.success) {
    return null;
  }

  const execution = parsed.data;
  const executionId = String(execution.id).trim();
  const workflowId = String(execution.workflowId ?? execution.workflowData?.id ?? '').trim();

  if (executionId.length === 0 || workflowId.length === 0) {
    return null;
  }

  const status = runStatusOf(execution);
  const terminal = status !== 'running';
  const startedAt = isoOrNull(execution.startedAt);
  const stoppedAt = isoOrNull(execution.stoppedAt);

  // Sem `startedAt` nao ha instante de referencia: o schema exige `ts`, e usar o relogio
  // de quem faz o poll jogaria o run na particao errada.
  if (startedAt === null) {
    return null;
  }

  const data = unwrapExecutionData(execution);
  const runData = data?.resultData?.runData ?? {};
  const tasks = flattenRunData(runData);
  const nodeTypes = nodeTypeIndex(execution.workflowData);
  const error = data?.resultData?.error;

  const event: Record<string, unknown> = {
    event_id: n8nEventId(executionId, status, stoppedAt),
    type: eventTypeOf(status),
    ts: stoppedAt ?? startedAt,
    agent: {
      key: n8nAgentKey(workflowId),
      ...(execution.workflowData?.name === undefined ? {} : { name: execution.workflowData.name }),
      platform: 'n8n',
    },
    run: {
      id: executionId,
      status,
      started_at: startedAt,
      ...(stoppedAt === null ? {} : { ended_at: stoppedAt }),
      ...(durationMs(startedAt, stoppedAt) === null
        ? {}
        : { duration_ms: durationMs(startedAt, stoppedAt) }),
      ...(execution.mode === undefined ? {} : { channel: execution.mode }),
      ...(execution.retryOf === undefined || execution.retryOf === null
        ? {}
        : { parent_id: String(execution.retryOf) }),
    },
    metadata: {
      n8n_workflow_id: workflowId,
      n8n_execution_id: executionId,
      ...(execution.status === undefined ? {} : { n8n_status: execution.status }),
      // Marca explicita de custo desconhecido, para quem investiga um run sem custo saber
      // que a ausencia e do connector e nao uma falha de precificacao.
      n8n_cost: 'unpriced_no_token_usage',
      ...(tasks.length > MAX_STEPS_PER_EVENT ? { n8n_steps_truncated: true } : {}),
    },
  };

  if (execution.customData !== undefined && Object.keys(execution.customData).length > 0) {
    event['business'] = execution.customData;
  }

  if (terminal && tasks.length > 0) {
    event['steps'] = tasks
      .slice(0, MAX_STEPS_PER_EVENT)
      .map((task, index) => toStep(task, index, nodeTypes));
  }

  if (status === 'error') {
    event['error'] = {
      code: errorCode(error?.name, error?.node?.name),
      ...(error?.message === undefined ? {} : { message: error.message.slice(0, 4000) }),
    };
  }

  const payload = buildPayload(tasks, data?.resultData?.lastNodeExecuted);

  if (payload !== null) {
    event['payload'] = payload;
  }

  return event;
}

/**
 * Identidade do evento dentro da conexao.
 *
 * Carrega o desfecho porque a mesma execucao pode ser lida em andamento e depois
 * concluida, e as duas leituras sao fatos diferentes. O `stoppedAt` entra para que uma
 * correcao do n8n (de `success` para `error`, por exemplo) nao seja confundida com o
 * evento ja processado.
 */
export function n8nEventId(
  executionId: string,
  status: RunStatus,
  stoppedAt: string | null,
): string {
  const suffix = stoppedAt === null ? 'open' : String(Date.parse(stoppedAt));

  return `n8n-exec-${executionId}-${status}-${suffix}`.slice(0, 200);
}

/**
 * Desfecho da execucao.
 *
 * `status` e a fonte preferida. Sem ele, a deducao usa o que sempre existiu na API:
 * `stoppedAt` diz se terminou, `resultData.error` diz se terminou mal, e `finished`
 * distingue conclusao de interrupcao.
 */
export function runStatusOf(execution: N8nExecution): RunStatus {
  switch (execution.status) {
    case 'success':
      return 'success';
    case 'error':
    case 'crashed':
      return 'error';
    case 'canceled':
      return 'cancelled';
    case 'new':
    case 'running':
    case 'waiting':
      return 'running';
    default:
      break;
  }

  if (execution.stoppedAt === undefined || execution.stoppedAt === null) {
    return 'running';
  }

  const data = unwrapExecutionData(execution);

  if (data?.resultData?.error !== undefined) {
    return 'error';
  }

  return execution.finished === false ? 'cancelled' : 'success';
}

function eventTypeOf(status: RunStatus): string {
  if (status === 'running') {
    return 'run.started';
  }

  return status === 'error' ? 'run.failed' : 'run.finished';
}

interface FlatTask {
  readonly node: string;
  readonly task: N8nTaskData;
  readonly startTime: number;
}

/**
 * Achata `runData` em uma lista ordenada de passos.
 *
 * `runData` mapeia nome do no para a lista de vezes que ele rodou, entao um no dentro de
 * laco aparece varias vezes. A ordenacao e por `startTime`, que e o unico dado de tempo
 * confiavel: a ordem das chaves do objeto e a de insercao e nao sobrevive a serializacao
 * de toda versao.
 */
export function flattenRunData(runData: Record<string, readonly N8nTaskData[]>): FlatTask[] {
  const flat: FlatTask[] = [];

  for (const [node, tasks] of Object.entries(runData)) {
    tasks.forEach((task) => {
      flat.push({ node, task, startTime: task.startTime ?? 0 });
    });
  }

  return flat.sort((a, b) => a.startTime - b.startTime);
}

function toStep(
  entry: FlatTask,
  index: number,
  nodeTypes: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const startedAt = entry.startTime > 0 ? new Date(entry.startTime).toISOString() : undefined;
  const status =
    entry.task.executionStatus ?? (entry.task.error === undefined ? 'success' : 'error');

  return {
    type: spanTypeOf(nodeTypes.get(entry.node)),
    name: entry.node.slice(0, 200),
    seq: index,
    ...(startedAt === undefined ? {} : { started_at: startedAt }),
    ...(entry.task.executionTime === undefined
      ? {}
      : { duration_ms: Math.max(0, Math.round(entry.task.executionTime)) }),
    status: status.slice(0, 40),
  };
}

/**
 * Tipo do span a partir do tipo do no do n8n.
 *
 * So classifica quando a resposta trouxe a definicao do workflow. Sem ela o passo vira
 * `tool`, que e o tipo generico de "chamou alguma coisa": adivinhar `llm` pelo nome do
 * no faria a tela de consumo por modelo mostrar passo que nunca falou com modelo nenhum.
 */
export function spanTypeOf(nodeType: string | undefined): SpanType {
  if (nodeType === undefined) {
    return 'tool';
  }

  const type = nodeType.toLowerCase();

  if (type.includes('agent')) {
    return 'agent';
  }

  if (type.includes('lmchat') || type.includes('embedding') || type.includes('openai')) {
    return 'llm';
  }

  if (type.includes('vectorstore') || type.includes('retriever') || type.includes('memory')) {
    return 'retrieval';
  }

  if (type.includes('httprequest') || type.includes('webhook')) {
    return 'http';
  }

  if (type.includes('.if') || type.includes('.switch') || type.includes('filter')) {
    return 'decision';
  }

  if (type.includes('wait') || type.includes('form')) {
    return 'human';
  }

  return 'tool';
}

function nodeTypeIndex(workflow: N8nWorkflowData | undefined): ReadonlyMap<string, string> {
  const index = new Map<string, string>();

  for (const node of workflow?.nodes ?? []) {
    if (node.type !== undefined) {
      index.set(node.name, node.type);
    }
  }

  return index;
}

/**
 * Entrada e saida da execucao, que vao para object storage e nunca para coluna.
 *
 * Entrada e a saida do primeiro no que rodou, que no n8n e o gatilho, portanto o que
 * chegou de fora. Saida e a do ultimo no executado, que a propria API aponta em
 * `lastNodeExecuted`, com o ultimo no por tempo como alternativa.
 */
function buildPayload(
  tasks: readonly FlatTask[],
  lastNodeExecuted: string | undefined,
): Record<string, unknown> | null {
  const first = tasks[0];
  const last =
    [...tasks].reverse().find((entry) => entry.node === lastNodeExecuted) ??
    tasks[tasks.length - 1];

  const input = first === undefined ? undefined : mainItems(first.task);
  const output = last === undefined ? undefined : mainItems(last.task);

  if (input === undefined && output === undefined) {
    return null;
  }

  return {
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
  };
}

function mainItems(task: N8nTaskData): unknown {
  const branches = task.data?.['main'];

  if (branches === undefined) {
    return undefined;
  }

  const items = branches.flatMap((branch) => branch ?? []).map((item) => item.json);

  return items.length === 0 ? undefined : items;
}

function errorCode(name: string | undefined, node: string | undefined): string {
  const code = [name, node].filter((part) => part !== undefined && part.length > 0).join(':');

  return code.length === 0 ? 'n8n_execution_error' : code.slice(0, 120);
}

function isoOrNull(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }

  const parsed = Date.parse(value);

  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function durationMs(startedAt: string, stoppedAt: string | null): number | null {
  if (stoppedAt === null) {
    return null;
  }

  const duration = Date.parse(stoppedAt) - Date.parse(startedAt);

  // Duracao negativa e relogio da origem andando para tras. Omitir e mais honesto do que
  // gravar um numero que a tela leria como execucao instantanea.
  return duration < 0 ? null : duration;
}

/** Reexportado para o teste e para quem quiser o evento ja validado. */
export function normalizeN8nExecution(raw: unknown): CanonicalEvent | null {
  const [result] = normalizeN8nExecutions([raw]);

  return result !== undefined && result.ok ? result.event : null;
}
