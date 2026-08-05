import { normalizePerTokenRate, toIsoDate, type Money, type PerTokenRate } from '@cockpit/core';
import {
  findOpenModelPrice,
  syncModelPrice,
  withServiceRoleTransaction,
  type ModelPriceSyncOutcome,
} from '@cockpit/db';
import type { Sql } from 'postgres';

/**
 * Sincronismo diario do catalogo de precos (ARCHITECTURE.md secoes 1 e 3.2).
 *
 * A fonte e o JSON publico de precos de modelo do LiteLLM, citado na secao 1 da spec, e
 * o endereco e configuravel por ambiente porque a StartU pode querer apontar para um
 * espelho proprio, ou para um arquivo revisado, sem trocar codigo.
 *
 * Quatro regras governam este job, e todas saem da mesma frase: **custo de run ja
 * calculado nunca muda** (CLAUDE.md secao 4, regra 8).
 *
 * 1. **Ele nao escreve em `runs`.** Nao ha uma linha aqui que toque telemetria. A unica
 *    tabela escrita e `model_pricing`, por um caminho que so insere vigencia nova e
 *    fecha a anterior (`packages/db/src/repositories/pricing-catalog.ts`), exatamente o
 *    mesmo que o console do staff usa
 * 2. **Ele nao inventa tarifa.** Entrada sem preco de entrada e de saida na fonte, ou com
 *    preco que nao cabe na escala do catalogo, e descartada e volta no resultado com o
 *    motivo. O modelo continua sem preco e por isso continua visivel na fila de
 *    `/admin/filas`, que e onde alguem decide o que fazer. Cadastrar um zero para
 *    "limpar" a fila seria esconder custo real atras de numero inventado (regra 9)
 * 3. **Ele nao reescreve vigencia ja publicada.** Preco diferente comecando no mesmo dia
 *    de uma vigencia aberta vira conflito relatado, nunca UPDATE de tarifa
 * 4. **Ele nao aceita repique em massa.** Uma fonte corrompida que mudasse o catalogo
 *    inteiro de uma vez seria o pior estrago disponivel, entao ha teto para quantos
 *    precos **existentes** mudam numa passada. Modelo novo nao entra nesse teto: criar
 *    preco onde nao havia nenhum nao altera custo de ninguem
 *
 * A rede nunca aparece em teste: `fetch` e injetavel e a suite usa a fixture local em
 * `fixtures/litellm-sample.json`, no formato real da fonte.
 */

/** Fonte padrao: o catalogo publico do LiteLLM, citado na secao 1 da spec. */
export const DEFAULT_MODEL_PRICING_SOURCE_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

/**
 * Modos da fonte cuja tarifa e por token de entrada e de saida.
 *
 * Imagem, audio e rerank ficam de fora porque a tarifa deles nao e por token, e o motor
 * de precos so sabe multiplicar token por tarifa. Trazer essas entradas para ca produziria
 * numero errado com cara de exato, e elas continuam visiveis na fila de modelos sem preco.
 */
export const TOKEN_PRICED_MODES: readonly string[] = [
  'chat',
  'completion',
  'responses',
  'embedding',
];

/** Teto de precos existentes alterados numa passada. Acima disso a passada e abortada. */
export const MAX_REPRICINGS_PER_RUN = 200;

/** Tempo maximo esperando a fonte externa. */
export const SOURCE_TIMEOUT_MS = 30_000;

/** Motivo pelo qual uma entrada da fonte nao virou preco. */
export type SkipReason =
  /** A fonte nao classifica a entrada como cobrada por token. */
  | 'unsupported_mode'
  /** Falta provedor ou nome de modelo utilizavel. */
  | 'incomplete_identity'
  /** Falta tarifa de entrada ou de saida. */
  | 'missing_rate'
  /** Tarifa nao numerica, negativa ou nao finita. */
  | 'invalid_rate'
  /** Tarifa positiva que arredonda para zero na escala do catalogo. */
  | 'rate_below_scale';

export interface SkippedModel {
  readonly provider: string | null;
  readonly model: string;
  readonly reason: SkipReason;
}

/** Preco ja normalizado para a escala do catalogo, pronto para virar vigencia. */
export interface ParsedModelPrice {
  readonly provider: string;
  readonly model: string;
  readonly inputPer1m: Money;
  readonly outputPer1m: Money;
  readonly cachedInputPer1m: Money | null;
}

export interface ParsedPriceSource {
  readonly prices: readonly ParsedModelPrice[];
  readonly skipped: readonly SkippedModel[];
  /** Entradas lidas da fonte, incluindo as descartadas. */
  readonly entries: number;
}

/**
 * Entrada do catalogo do LiteLLM.
 *
 * A fonte traz muito mais campos; aqui estao declarados so os que o catalogo usa. Todos
 * opcionais e `unknown` porque a fonte e externa e nao promete tipo nenhum.
 */
interface LiteLlmEntry {
  readonly litellm_provider?: unknown;
  readonly mode?: unknown;
  readonly input_cost_per_token?: unknown;
  readonly output_cost_per_token?: unknown;
  readonly cache_read_input_token_cost?: unknown;
}

/**
 * Le o documento da fonte e devolve so o que vira preco.
 *
 * Pura, sem banco e sem rede de proposito: ela carrega as regras de descarte, e elas
 * precisam ser testaveis uma a uma sem infraestrutura nenhuma.
 */
export function parseLiteLlmCatalog(document: unknown): ParsedPriceSource {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    throw new TypeError('Catalogo de precos: a fonte nao devolveu um objeto JSON.');
  }

  const prices: ParsedModelPrice[] = [];
  const skipped: SkippedModel[] = [];
  let entries = 0;

  for (const [key, raw] of Object.entries(document as Record<string, unknown>)) {
    // A fonte carrega uma entrada de documentacao com o formato do arquivo, e ela nao e
    // um modelo.
    if (key === 'sample_spec') {
      continue;
    }

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      continue;
    }

    entries += 1;

    const entry = raw as LiteLlmEntry;
    const provider = textoOuNulo(entry.litellm_provider);
    const model = key.trim();

    if (provider === null || model === '') {
      skipped.push({ provider, model: key, reason: 'incomplete_identity' });
      continue;
    }

    const mode = textoOuNulo(entry.mode);

    if (mode === null || !TOKEN_PRICED_MODES.includes(mode)) {
      skipped.push({ provider, model, reason: 'unsupported_mode' });
      continue;
    }

    const input = normalizePerTokenRate(entry.input_cost_per_token);
    const output = normalizePerTokenRate(entry.output_cost_per_token);
    const cached = normalizePerTokenRate(entry.cache_read_input_token_cost);

    const motivo = primeiroMotivo([input, output, cached]);

    if (motivo !== null) {
      skipped.push({ provider, model, reason: motivo });
      continue;
    }

    // Tarifa de entrada ou de saida ausente e descarte: sem as duas nao ha como
    // precificar um passo de LLM, e assumir zero para a que falta seria inventar preco.
    if (input.status !== 'ok' || output.status !== 'ok') {
      skipped.push({ provider, model, reason: 'missing_rate' });
      continue;
    }

    prices.push({
      provider,
      model,
      inputPer1m: input.value,
      outputPer1m: output.value,
      // Ausente nao e zero: significa que o provedor nao publica tarifa de cache, e o
      // motor de precos cobra o token servido do cache como entrada cheia.
      cachedInputPer1m: cached.status === 'ok' ? cached.value : null,
    });
  }

  return { prices, skipped, entries };
}

/** Primeiro problema entre as tarifas de uma entrada, na ordem em que importa relatar. */
function primeiroMotivo(rates: readonly PerTokenRate[]): SkipReason | null {
  if (rates.some((rate) => rate.status === 'invalid')) {
    return 'invalid_rate';
  }

  if (rates.some((rate) => rate.status === 'below_scale')) {
    return 'rate_below_scale';
  }

  return null;
}

function textoOuNulo(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }

  const texto = raw.trim();

  return texto === '' ? null : texto;
}

export interface ModelPricingSyncDeps {
  readonly sql: Sql;
  /** Injetavel para o teste nao depender de rede (CLAUDE.md secao 6). */
  readonly fetch?: typeof globalThis.fetch;
}

export interface ModelPricingSyncOptions {
  readonly sourceUrl?: string;
  /** Data ISO `YYYY-MM-DD` em que a vigencia nova comeca. Padrao: hoje em UTC. */
  readonly effectiveFrom?: string;
  readonly now?: Date;
  readonly maxRepricings?: number;
  readonly timeoutMs?: number;
  readonly warn?: (message: string) => void;
}

export interface ChangedModelPrice {
  readonly provider: string;
  readonly model: string;
  readonly inputPer1m: Money;
  readonly outputPer1m: Money;
  /** Vigencia fechada por esta mudanca, quando havia uma aberta antes. */
  readonly closedPriceId: string | null;
}

export interface ConflictedModelPrice {
  readonly provider: string;
  readonly model: string;
  /** Data em que a vigencia aberta ja comeca, igual ou posterior a que o job pediu. */
  readonly openEffectiveFrom: string;
}

export interface ModelPricingSyncResult {
  readonly sourceUrl: string;
  readonly effectiveFrom: string;
  readonly entries: number;
  /** Entradas que viraram candidato a preco depois dos descartes. */
  readonly eligible: number;
  readonly created: readonly ChangedModelPrice[];
  readonly unchanged: number;
  readonly conflicts: readonly ConflictedModelPrice[];
  readonly skipped: readonly SkippedModel[];
  /** Verdadeiro quando o teto de repique abortou a passada. Nada foi escrito. */
  readonly abortedByLimit: boolean;
}

/**
 * Baixa o catalogo externo.
 *
 * O tempo limite existe porque uma fonte que nunca responde travaria o job diario
 * indefinidamente, e ele nao tem quem o interrompa.
 */
async function baixarCatalogo(
  fetchImpl: typeof globalThis.fetch,
  sourceUrl: string,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(sourceUrl, { signal: controller.signal });

    if (!response.ok) {
      throw new Error(
        `Catalogo de precos: a fonte ${sourceUrl} respondeu ${String(response.status)}.`,
      );
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * O job em si.
 *
 * A ordem e leitura, comparacao e so entao escrita, e ela importa: comparar tudo antes
 * permite recusar a passada inteira quando o volume de repique passa do teto, em vez de
 * descobrir isso com metade do catalogo ja reescrito.
 *
 * Cada mudanca vai em sua propria transacao. Uma transacao unica para centenas de
 * modelos seguraria trava no catalogo por todo o tempo do job, e o worker precifica
 * evento lendo essa mesma tabela.
 */
export async function syncModelPricingCatalog(
  deps: ModelPricingSyncDeps,
  options: ModelPricingSyncOptions = {},
): Promise<ModelPricingSyncResult> {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const sourceUrl = resolveSourceUrl(options.sourceUrl);
  const now = options.now ?? new Date();
  const effectiveFrom = options.effectiveFrom ?? toIsoDate(now);
  const maxRepricings = options.maxRepricings ?? MAX_REPRICINGS_PER_RUN;
  const warn = options.warn ?? ((message: string) => console.warn(message));

  const documento = await baixarCatalogo(
    fetchImpl,
    sourceUrl,
    options.timeoutMs ?? SOURCE_TIMEOUT_MS,
  );
  const { prices, skipped, entries } = parseLiteLlmCatalog(documento);

  const base: ModelPricingSyncResult = {
    sourceUrl,
    effectiveFrom,
    entries,
    eligible: prices.length,
    created: [],
    unchanged: 0,
    conflicts: [],
    skipped,
    abortedByLimit: false,
  };

  if (prices.length === 0) {
    warn(`catalogo de precos: a fonte ${sourceUrl} nao trouxe nenhuma tarifa utilizavel.`);
    return base;
  }

  // Passada de leitura: quantos precos **existentes** mudariam. Modelo novo fica de fora
  // da conta porque criar preco onde nao havia nenhum nao altera custo de ninguem.
  const repiques = await withServiceRoleTransaction(deps.sql, async (tx) => {
    let total = 0;

    for (const price of prices) {
      const aberto = await findOpenModelPrice(tx, price.provider, price.model);

      if (aberto !== null && !mesmaTarifa(aberto, price)) {
        total += 1;
      }
    }

    return total;
  });

  if (repiques > maxRepricings) {
    warn(
      `catalogo de precos: ${String(repiques)} tarifas existentes mudariam de uma vez, ` +
        `acima do teto de ${String(maxRepricings)}. Nada foi gravado. ` +
        `Confira a fonte ${sourceUrl} antes de liberar.`,
    );

    return { ...base, abortedByLimit: true };
  }

  const created: ChangedModelPrice[] = [];
  const conflicts: ConflictedModelPrice[] = [];
  let unchanged = 0;

  for (const price of prices) {
    const outcome: ModelPriceSyncOutcome = await withServiceRoleTransaction(deps.sql, (tx) =>
      syncModelPrice(
        tx,
        { kind: 'system' },
        {
          provider: price.provider,
          model: price.model,
          effectiveFrom,
          inputPer1m: price.inputPer1m,
          outputPer1m: price.outputPer1m,
          cachedInputPer1m: price.cachedInputPer1m,
          currency: 'USD',
          origin: 'sync',
        },
      ),
    );

    if (outcome.status === 'unchanged') {
      unchanged += 1;
      continue;
    }

    if (outcome.status === 'conflict') {
      conflicts.push({
        provider: price.provider,
        model: price.model,
        openEffectiveFrom: outcome.price.effectiveFrom,
      });
      warn(
        `catalogo de precos: ${price.provider} ${price.model} ja tem vigencia aberta em ` +
          `${outcome.price.effectiveFrom} com tarifa diferente. ` +
          `A mudanca ficou para decisao no console.`,
      );
      continue;
    }

    created.push({
      provider: price.provider,
      model: price.model,
      inputPer1m: outcome.price.inputPer1m,
      outputPer1m: outcome.price.outputPer1m,
      closedPriceId: outcome.closed[0] ?? null,
    });
  }

  return { ...base, created, unchanged, conflicts };
}

/** Endereco da fonte: argumento, ambiente e so entao o padrao publico. */
export function resolveSourceUrl(explicit?: string): string {
  const doArgumento = explicit?.trim() ?? '';

  if (doArgumento !== '') {
    return doArgumento;
  }

  const doAmbiente = process.env['MODEL_PRICING_SOURCE_URL']?.trim() ?? '';

  return doAmbiente === '' ? DEFAULT_MODEL_PRICING_SOURCE_URL : doAmbiente;
}

function mesmaTarifa(
  aberto: {
    readonly inputPer1m: Money;
    readonly outputPer1m: Money;
    readonly cachedInputPer1m: Money | null;
  },
  price: ParsedModelPrice,
): boolean {
  return (
    aberto.inputPer1m === price.inputPer1m &&
    aberto.outputPer1m === price.outputPer1m &&
    aberto.cachedInputPer1m === price.cachedInputPer1m
  );
}
