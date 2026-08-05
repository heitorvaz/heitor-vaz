import {
  N8N_PULL_CONNECTOR,
  N8nPullConfigError,
  N8nRequestError,
  createN8nHttpClient,
  pollN8nExecutions,
  readPullConfig,
  writeCursor,
  type N8nClient,
  type N8nPullConfig,
} from '@cockpit/connectors';
import {
  applyModeToEvent,
  type CanonicalEvent,
  type PayloadMode,
  type Secret,
} from '@cockpit/core';
import {
  findTenantPayloadMode,
  listConnectionsByConnector,
  markConnectionActive,
  markConnectionError,
  recordEvents,
  saveConnectionConfig,
  upsertAgents,
  withServiceRole,
  type ConnectionRow,
} from '@cockpit/db';
import type { Sql } from 'postgres';
import type { QueuePublisher } from '../queues';
import { N8N_API_KEY_FIELD, type CredentialVault } from '../vault/port';

/**
 * Job agendado do connector n8n de pull (ARCHITECTURE.md secao 3, porta 2).
 *
 * Ele existe para plugar um cliente legado sem tocar em nenhum workflow: em vez de o n8n
 * mandar evento, o worker vai buscar as execucoes na instancia dele e as injeta na
 * **mesma fila** que o ingest usa. Do `publish` em diante nao ha caminho separado: o
 * mesmo pipeline normaliza, precifica, persiste e faz o rollup, e a mesma tela mostra o
 * resultado.
 *
 * A ordem por conexao e sempre esta, e a ordem e o que faz a retomada funcionar:
 *
 * 1. le a configuracao e resolve a credencial no cofre
 * 2. para cada pagina: grava em `events_raw` (idempotencia), garante o agente, aplica o
 *    modo de payload do tenant e publica na fila
 * 3. **so entao** grava o cursor daquela pagina
 *
 * Inverter 2 e 3 perderia execucao numa queda entre os dois passos. Repetir 2 sem 3
 * apenas refaz trabalho, e `unique(connection_id, external_event_id)` garante que o
 * refazer nao duplique nada (CLAUDE.md secao 4, regra 6).
 *
 * **Falha de uma conexao nao derruba o job.** A instancia do cliente esta fora do nosso
 * controle: ela cai, muda de URL, revoga chave. Cada conexao e isolada em try/catch, a
 * que falhou vira `status = error` com uma mensagem que diz o que fazer, e as outras
 * seguem. O resultado devolve tudo contado, para o agendador registrar e alertar.
 */

/** Intervalo sugerido entre execucoes do job. */
export const N8N_POLL_INTERVAL_MS = 300_000;

/** Nome do job na fila de manutencao. */
export const N8N_POLL_JOB_NAME = 'n8n-poll';

export interface N8nPollDeps {
  readonly sql: Sql;
  readonly queue: QueuePublisher;
  readonly vault: CredentialVault;
  /** Injetavel para o teste substituir a instancia n8n sem tocar em rede. */
  readonly createClient?: (input: N8nClientInput) => N8nClient;
}

export interface N8nClientInput {
  readonly connection: ConnectionRow;
  readonly config: N8nPullConfig;
  readonly apiKey: Secret;
}

export interface N8nPollOptions {
  readonly now?: Date;
  /** Teto de conexoes por passada. */
  readonly limit?: number;
  /**
   * Recorte opcional de conexoes. Sem ele, o job varre todas as conexoes de pull de todos
   * os tenants, que e o comportamento agendado. Com ele, roda so as que foram pedidas, que
   * e o que permite reprocessar uma conexao sob demanda e o que o teste usa para nao
   * atropelar as conexoes de outra suite rodando no mesmo banco.
   */
  readonly connectionIds?: readonly string[];
  readonly warn?: (message: string) => void;
}

export interface N8nConnectionPollResult {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly pages: number;
  /** Eventos aceitos por `events_raw` e publicados na fila. */
  readonly enqueued: number;
  /** Eventos que `events_raw` ja conhecia. Prova de que reler nao duplica. */
  readonly duplicates: number;
  /** Execucoes que a normalizacao recusou, com motivo. */
  readonly rejected: number;
  readonly completed: boolean;
}

export interface N8nPollFailure {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly message: string;
}

export interface N8nPollResult {
  readonly connections: readonly N8nConnectionPollResult[];
  readonly enqueued: number;
  /** Conexoes sem credencial ou sem configuracao utilizavel. */
  readonly failures: readonly N8nPollFailure[];
}

export async function pollN8nConnections(
  deps: N8nPollDeps,
  options: N8nPollOptions = {},
): Promise<N8nPollResult> {
  const now = options.now ?? new Date();
  const warn = options.warn ?? ((message: string) => console.warn(message));

  const connections = await withServiceRole(deps.sql, (tx) =>
    listConnectionsByConnector(tx, {
      connectorType: N8N_PULL_CONNECTOR,
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.connectionIds === undefined ? {} : { connectionIds: options.connectionIds }),
    }),
  );

  const results: N8nConnectionPollResult[] = [];
  const failures: N8nPollFailure[] = [];
  let enqueued = 0;

  for (const connection of connections) {
    try {
      const result = await pollConnection(deps, connection, now, warn);

      results.push(result);
      enqueued += result.enqueued;

      await withServiceRole(deps.sql, (tx) =>
        markConnectionActive(tx, {
          tenantId: connection.tenantId,
          connectionId: connection.id,
        }),
      );
    } catch (error) {
      const message = describeConnectionFailure(error);

      failures.push({
        tenantId: connection.tenantId,
        connectionId: connection.id,
        message,
      });

      // A mensagem vai para a conexao, nao o erro cru: `describeConnectionFailure` ja
      // trocou o segredo pelo rotulo quando ele existia.
      await withServiceRole(deps.sql, (tx) =>
        markConnectionError(tx, {
          tenantId: connection.tenantId,
          connectionId: connection.id,
          message,
          at: now,
        }),
      );

      warn(`connector n8n: conexao ${connection.id} marcada com erro: ${message}`);
    }
  }

  return { connections: results, enqueued, failures };
}

async function pollConnection(
  deps: N8nPollDeps,
  connection: ConnectionRow,
  now: Date,
  warn: (message: string) => void,
): Promise<N8nConnectionPollResult> {
  const config = readPullConfig(connection.config);
  // O merge do cursor parte do `config` em memoria, entao ele precisa acompanhar o que
  // acabou de ser gravado: sem isto a segunda pagina escreveria o cursor da primeira por
  // cima.
  let storedConfig: unknown = connection.config;
  const apiKey = await resolveApiKey(deps.vault, connection);
  const client = (deps.createClient ?? defaultClient)({ connection, config, apiKey });

  const payloadMode = await withServiceRole(deps.sql, (tx) =>
    findTenantPayloadMode(tx, connection.tenantId),
  );

  let pages = 0;
  let enqueued = 0;
  let duplicates = 0;
  let rejected = 0;
  let completed = false;

  // Uma falha no meio da caminhada sobe daqui sem tratamento local de proposito: o que ja
  // foi enfileirado esta enfileirado, o cursor ja aponta para a proxima pagina, e quem
  // chama transforma o erro em `status = error`. A proxima passada retoma exatamente daqui.
  for await (const page of pollN8nExecutions({ client, config, now })) {
    pages += 1;
    rejected += page.rejected.length;

    // Execucao recusada nao some em silencio: ela nao vira run, e o motivo fica no log
    // para o suporte saber que a instancia mandou algo fora do contrato.
    for (const item of page.rejected) {
      warn(
        `connector n8n: execucao ${item.executionId ?? 'sem id'} da conexao ${connection.id} ` +
          `recusada na normalizacao (${item.reason}).`,
      );
    }

    const outcome = await ingestPage(deps, connection, page.events, payloadMode);

    enqueued += outcome.enqueued;
    duplicates += outcome.duplicates;
    completed = page.done;

    const nextConfig = writeCursor(storedConfig, page.cursor);

    storedConfig = nextConfig;

    // O cursor so anda depois de a pagina inteira estar em `events_raw` e na fila.
    await withServiceRole(deps.sql, (tx) =>
      saveConnectionConfig(tx, {
        tenantId: connection.tenantId,
        connectionId: connection.id,
        config: nextConfig,
        lastEventAt: newestEventAt(page.events),
      }),
    );
  }

  return {
    tenantId: connection.tenantId,
    connectionId: connection.id,
    pages,
    enqueued,
    duplicates,
    rejected,
    completed,
  };
}

/**
 * Grava e publica uma pagina, no mesmo caminho do ingest.
 *
 * A transacao repete o que `apps/ingest/src/routes/events.ts` faz: um INSERT em lote
 * resolve a idempotencia de todos os eventos de uma vez, e o upsert de agentes cuida do
 * auto provisionamento. Evento ja conhecido nao volta do RETURNING, e portanto nao e
 * republicado.
 *
 * **O publish acontece dentro da transacao, e isso e deliberado.** Se ele ficasse fora,
 * uma falha do Redis depois do commit deixaria os eventos gravados em `events_raw` e
 * fora da fila: a proxima passada os leria como duplicados, nao os republicaria, e a
 * telemetria daquela janela sumiria em silencio, que e exatamente o que a regra 9 do
 * CLAUDE.md proibe. Com o publish dentro, uma falha na fila desfaz o INSERT e a proxima
 * passada refaz tudo.
 *
 * O preco e o caso inverso, bem mais raro e bem menos grave: o publish passa e o commit
 * cai. Ai existe um job na fila apontando para um `events_raw` que nao existe. Ele falha
 * no worker com `UnknownEventError`, que ja e tratado como falha fatal e registrada, e a
 * passada seguinte grava o evento de novo com id novo e o processa. Ou seja, o modo de
 * falha escolhido e barulhento e recuperavel, e nao silencioso e definitivo.
 */
async function ingestPage(
  deps: N8nPollDeps,
  connection: ConnectionRow,
  events: readonly CanonicalEvent[],
  payloadMode: PayloadMode,
): Promise<{ readonly enqueued: number; readonly duplicates: number }> {
  if (events.length === 0) {
    return { enqueued: 0, duplicates: 0 };
  }

  const agentKeys = new Map<string, string>();

  for (const event of events) {
    agentKeys.set(event.agent.key, event.agent.platform);
  }

  return withServiceRole(deps.sql, async (tx) => {
    const recorded = await recordEvents(
      tx,
      events.map((event) => ({
        tenantId: connection.tenantId,
        connectionId: connection.id,
        externalEventId: event.event_id,
        eventType: event.type,
        agentKey: event.agent.key,
        // O pull nao tem assinatura para conferir: o dado veio de uma chamada que nos
        // fizemos a uma instancia autenticada, e nao de um POST de origem desconhecida.
        signatureOk: true,
      })),
    );

    await upsertAgents(tx, {
      tenantId: connection.tenantId,
      connectionId: connection.id,
      agents: [...agentKeys].map(([key, platform]) => ({ key, platform })),
    });

    const jobs = recorded.flatMap((row, index) => {
      const event = events[index];

      if (!row.inserted || event === undefined) {
        return [];
      }

      return [
        {
          tenantId: connection.tenantId,
          connectionId: connection.id,
          eventRawId: row.id,
          // Ultimo ponto em que o payload cru existe. Do publish em diante, so o que o
          // tenant autorizou: sem isto o dado da execucao ficaria cru em transito no Redis.
          event: applyModeToEvent(event, payloadMode),
        },
      ];
    });

    if (jobs.length > 0) {
      await deps.queue.publish(jobs);
    }

    return { enqueued: jobs.length, duplicates: recorded.length - jobs.length };
  });
}

/**
 * Resolve a credencial da conexao no cofre.
 *
 * Conexao sem `credentials_ref` ou com referencia que nao resolve vira erro com mensagem
 * util, e nunca uma chamada anonima a instancia do cliente: uma requisicao sem chave
 * responderia 401 e o diagnostico apontaria para o lugar errado.
 */
async function resolveApiKey(vault: CredentialVault, connection: ConnectionRow): Promise<Secret> {
  if (connection.credentialsRef === null || connection.credentialsRef.length === 0) {
    throw new N8nPollConfigurationError(
      'Esta conexao ainda nao tem credencial no cofre. Cadastre a chave de API do n8n ' +
        'para que a leitura das execucoes possa comecar.',
    );
  }

  const secret = await vault.read(connection.tenantId, connection.credentialsRef);
  const apiKey = secret?.[N8N_API_KEY_FIELD];

  if (apiKey === undefined) {
    throw new N8nPollConfigurationError(
      'A credencial referenciada por esta conexao nao foi encontrada no cofre. ' +
        'Cadastre a chave de API do n8n novamente.',
    );
  }

  return apiKey;
}

/** Configuracao ou credencial ausente. Nao e falha da instancia do cliente. */
export class N8nPollConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'N8nPollConfigurationError';
  }
}

function defaultClient(input: N8nClientInput): N8nClient {
  return createN8nHttpClient({ baseUrl: input.config.base_url, apiKey: input.apiKey });
}

/**
 * Mensagem que vai para a conexao e para o log.
 *
 * Erros que ja nascem com texto para humano (`N8nRequestError`, configuracao, cursor)
 * passam como estao. O resto vira uma frase que diz o que aconteceu sem despejar pilha
 * de chamada em coluna de banco.
 */
export function describeConnectionFailure(error: unknown): string {
  if (
    error instanceof N8nRequestError ||
    error instanceof N8nPullConfigError ||
    error instanceof N8nPollConfigurationError
  ) {
    return error.message;
  }

  if (error instanceof Error) {
    return `Falha inesperada ao ler as execucoes: ${error.message}`;
  }

  return `Falha inesperada ao ler as execucoes: ${String(error)}`;
}

function newestEventAt(events: readonly CanonicalEvent[]): Date | null {
  let newest: number | null = null;

  for (const event of events) {
    const at = Date.parse(event.ts);

    if (!Number.isNaN(at) && (newest === null || at > newest)) {
      newest = at;
    }
  }

  return newest === null ? null : new Date(newest);
}
