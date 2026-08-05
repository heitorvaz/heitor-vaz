import { z } from 'zod';

/**
 * Cursor do pull do n8n, persistido em `connections.config` (ARCHITECTURE.md secao 2.3).
 *
 * A coluna e `jsonb` e ja existe, entao nenhuma migration nova e necessaria. O cursor
 * mora em `config.n8n_pull`, ao lado da configuracao da instancia, e sobrevive a
 * restart do worker porque esta no banco e nao em memoria.
 *
 * ## Por que o cursor tem tres campos e nao um
 *
 * A spec pede "cursor por `startedAt`". A API do n8n nao aceita filtro por data e
 * devolve as execucoes da mais nova para a mais velha, entao o cursor por `startedAt` e
 * uma marca d'agua nossa e a leitura caminha para tras ate cruza-la. Isso cria dois
 * problemas que um campo so nao resolve.
 *
 * **Ordem por id, nao por data.** A linha da execucao nasce quando ela comeca, entao id
 * e `startedAt` quase sempre andam juntos, mas em modo fila uma execucao pode ficar
 * enfileirada e comecar depois de outra de id maior. Uma execucao assim chegaria "fora
 * de ordem" e seria pulada por uma marca d'agua sem folga. Por isso a leitura nao para
 * no primeiro item velho, e sim na primeira **pagina inteiramente velha**, e a fronteira
 * ainda recua `OVERLAP_MS`. Reler execucao ja processada e barato e nao duplica nada,
 * porque `events_raw` recusa `event_id` repetido; perder execucao seria irreversivel.
 *
 * **Backlog maior que o teto de paginas.** A leitura anda do novo para o velho, entao
 * parar no meio significa ter processado o topo e nao o miolo. Avancar a marca d'agua
 * nesse estado abriria um buraco permanente. Por isso ela so avanca quando a caminhada
 * termina; enquanto nao termina, `pending_cursor` guarda onde parar de novo e
 * `high_water_mark` guarda o valor que a marca d'agua vai receber quando terminar.
 *
 * E tambem por isso que a retomada apos falha nao perde nem duplica: `started_after` so
 * anda quando tudo acima dele ja foi enfileirado, e o que foi enfileirado duas vezes cai
 * na idempotencia de `events_raw`.
 */

/** Chave do cursor dentro de `connections.config`. */
export const N8N_PULL_CONFIG_KEY = 'n8n_pull';

/**
 * Folga aplicada para tras da marca d'agua a cada leitura.
 *
 * Dez minutos cobrem com sobra a diferenca entre ordem por id e ordem por `startedAt` em
 * uma instancia em modo fila, e custam apenas reler algumas execucoes ja conhecidas.
 */
export const OVERLAP_MS = 600_000;

/** Quanto tempo para tras a primeira leitura de uma conexao nova enxerga. */
export const DEFAULT_INITIAL_LOOKBACK_HOURS = 24;

/** Teto de paginas por execucao do job, para um backlog gigante nao segurar o worker. */
export const DEFAULT_MAX_PAGES = 20;

/** Itens por pagina pedidos a API. */
export const DEFAULT_PAGE_SIZE = 100;

export const n8nPullCursorSchema = z.object({
  /**
   * Tudo que comecou ate este instante ja foi enfileirado. Nulo em conexao nova, e ai a
   * fronteira vem de `initial_lookback_hours`.
   */
  started_after: z.string().datetime({ offset: true }).nullable().default(null),
  /** Cursor opaco da proxima pagina de uma caminhada interrompida. */
  pending_cursor: z.string().nullable().default(null),
  /** Valor que `started_after` recebe quando a caminhada em curso terminar. */
  high_water_mark: z.string().datetime({ offset: true }).nullable().default(null),
});

export type N8nPullCursor = z.infer<typeof n8nPullCursorSchema>;

export const n8nPullConfigSchema = z.object({
  /** URL da instancia do cliente, sem barra no fim. */
  base_url: z.string().url(),
  initial_lookback_hours: z
    .number()
    .positive()
    .max(24 * 365)
    .default(DEFAULT_INITIAL_LOOKBACK_HOURS),
  page_size: z.number().int().positive().max(250).default(DEFAULT_PAGE_SIZE),
  max_pages: z.number().int().positive().max(500).default(DEFAULT_MAX_PAGES),
  cursor: n8nPullCursorSchema.default({
    started_after: null,
    pending_cursor: null,
    high_water_mark: null,
  }),
});

export type N8nPullConfig = z.infer<typeof n8nPullConfigSchema>;

/** Cursor zerado, usado por conexao que nunca foi lida. */
export const EMPTY_CURSOR: N8nPullCursor = {
  started_after: null,
  pending_cursor: null,
  high_water_mark: null,
};

export class N8nPullConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'N8nPullConfigError';
  }
}

/**
 * Le a configuracao do pull de dentro de `connections.config`.
 *
 * Configuracao invalida vira erro com mensagem util, e nao um default silencioso: sem
 * `base_url` nao ha instancia para consultar, e inventar uma so adiaria o diagnostico.
 */
export function readPullConfig(config: unknown): N8nPullConfig {
  const container = isRecord(config) ? config : {};
  const parsed = n8nPullConfigSchema.safeParse(container[N8N_PULL_CONFIG_KEY]);

  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ');

    throw new N8nPullConfigError(
      `Configuracao de ${N8N_PULL_CONFIG_KEY} invalida em connections.config (${detail}).`,
    );
  }

  return parsed.data;
}

/**
 * Devolve o `config` inteiro com o cursor novo dentro.
 *
 * A conexao pode guardar outras chaves em `config`, entao a escrita e um merge e nunca
 * uma substituicao: sobrescrever o objeto apagaria configuracao de outro connector.
 */
export function writeCursor(config: unknown, cursor: N8nPullCursor): Record<string, unknown> {
  const container = isRecord(config) ? { ...config } : {};
  const pull = isRecord(container[N8N_PULL_CONFIG_KEY]) ? container[N8N_PULL_CONFIG_KEY] : {};

  container[N8N_PULL_CONFIG_KEY] = { ...pull, cursor };

  return container;
}

/**
 * Instante a partir do qual uma execucao interessa nesta leitura.
 *
 * Recua `OVERLAP_MS` da marca d'agua justamente porque a ordem da API e por id. Conexao
 * nova nao tem marca d'agua e olha para tras o que `initial_lookback_hours` mandar, em
 * vez de puxar o historico inteiro da instancia na primeira execucao.
 */
export function pollBoundary(config: N8nPullConfig, now: Date): Date {
  const watermark = config.cursor.started_after;

  if (watermark === null) {
    return new Date(now.getTime() - config.initial_lookback_hours * 3_600_000);
  }

  return new Date(Date.parse(watermark) - OVERLAP_MS);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
