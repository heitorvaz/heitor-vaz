import { redactSecrets, type Secret } from '@cockpit/core';
import {
  N8N_API_KEY_HEADER,
  N8N_EXECUTIONS_PATH,
  N8N_MAX_PAGE_SIZE,
  n8nExecutionListSchema,
  type N8nExecutionList,
} from './api';

/**
 * Porta de leitura da instancia n8n do cliente.
 *
 * E uma interface, e nao uma classe concreta, pelo mesmo motivo da porta de storage do
 * worker: o teste precisa exercitar paginacao, retomada e instancia fora do ar sem rede,
 * e trocar `fetch` por um duble no meio do caminho testaria a biblioteca, nao o
 * connector.
 */
export interface N8nClient {
  listExecutions(request: N8nListRequest): Promise<N8nExecutionList>;
}

export interface N8nListRequest {
  /** Cursor opaco da API. Ausente pede a primeira pagina, a mais recente. */
  readonly cursor?: string | null;
  readonly limit?: number;
  readonly includeData?: boolean;
}

/**
 * Falha ao falar com a instancia do cliente.
 *
 * Carrega a mensagem que vai para `connections.config.last_error` e, dai, para a tela.
 * A mensagem passa por `redactSecrets` na construcao: biblioteca HTTP costuma ecoar URL
 * e cabecalho no erro, e a chave do cliente nao pode chegar a coluna de banco, a log nem
 * a resposta de API (CLAUDE.md secao 4, regra 7).
 */
export class N8nRequestError extends Error {
  /** Status HTTP, quando a instancia respondeu. Nulo em falha de rede. */
  readonly status: number | null;

  constructor(message: string, options: { readonly status?: number | null } = {}) {
    super(message);
    this.name = 'N8nRequestError';
    this.status = options.status ?? null;
  }
}

export interface N8nHttpClientOptions {
  /** URL base da instancia, por exemplo `https://n8n.cliente.com.br`. */
  readonly baseUrl: string;
  /** Chave da API do cliente, vinda do cofre. Nunca de coluna de banco. */
  readonly apiKey: Secret;
  /** Injetavel para teste. Default: o `fetch` global do runtime. */
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
}

/** Tempo maximo de espera por pagina. Instancia lenta nao pode segurar o job. */
export const DEFAULT_TIMEOUT_MS = 20_000;

export function createN8nHttpClient(options: N8nHttpClientOptions): N8nClient {
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const base = options.baseUrl.replace(/\/+$/, '');
  const secrets = [options.apiKey];

  return {
    async listExecutions(request: N8nListRequest): Promise<N8nExecutionList> {
      const url = new URL(`${base}${N8N_EXECUTIONS_PATH}`);

      url.searchParams.set('includeData', String(request.includeData ?? true));
      url.searchParams.set('limit', String(Math.min(request.limit ?? 100, N8N_MAX_PAGE_SIZE)));

      if (request.cursor !== undefined && request.cursor !== null && request.cursor !== '') {
        url.searchParams.set('cursor', request.cursor);
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      let response: Response;

      try {
        response = await doFetch(url, {
          method: 'GET',
          headers: {
            [N8N_API_KEY_HEADER]: options.apiKey.reveal(),
            accept: 'application/json',
          },
          signal: controller.signal,
        });
      } catch (error) {
        throw new N8nRequestError(
          `Nao foi possivel falar com a instancia n8n em ${base}: ${clean(error, secrets)}.`,
        );
      } finally {
        clearTimeout(timer);
      }

      if (!response.ok) {
        throw new N8nRequestError(describeStatus(base, response.status), {
          status: response.status,
        });
      }

      let body: unknown;

      try {
        body = await response.json();
      } catch (error) {
        throw new N8nRequestError(
          `A instancia n8n em ${base} respondeu algo que nao e JSON: ${clean(error, secrets)}.`,
          { status: response.status },
        );
      }

      const parsed = n8nExecutionListSchema.safeParse(body);

      if (!parsed.success) {
        throw new N8nRequestError(
          `A resposta de ${base}${N8N_EXECUTIONS_PATH} nao tem o formato esperado ` +
            '(envelope { data, nextCursor }). Confira se a URL aponta para a API publica ' +
            'e se ela esta habilitada nesta instancia.',
          { status: response.status },
        );
      }

      return parsed.data;
    },
  };
}

/**
 * Mensagem por status, escrita para quem vai resolver o problema.
 *
 * "401" sozinho nao diz a ninguem o que fazer. Cada faixa aqui aponta a acao concreta,
 * porque este texto e o que aparece na conexao marcada como `error`.
 */
function describeStatus(base: string, status: number): string {
  if (status === 401 || status === 403) {
    return (
      `A instancia n8n em ${base} recusou a chave de API (HTTP ${status}). ` +
      'Gere uma chave nova em Settings > n8n API e atualize a credencial da conexao.'
    );
  }

  if (status === 404) {
    return (
      `A API publica nao respondeu em ${base}${N8N_EXECUTIONS_PATH} (HTTP 404). ` +
      'Confira a URL da instancia e se a API publica esta habilitada nesta versao.'
    );
  }

  if (status === 429) {
    return `A instancia n8n em ${base} limitou a taxa de requisicoes (HTTP 429).`;
  }

  return `A instancia n8n em ${base} respondeu HTTP ${status}.`;
}

function clean(error: unknown, secrets: readonly Secret[]): string {
  const message = error instanceof Error ? error.message : String(error);

  return redactSecrets(message, secrets);
}
