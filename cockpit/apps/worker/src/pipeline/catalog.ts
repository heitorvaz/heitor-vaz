import type { FxRate, ModelPricing, PricingCatalog } from '@cockpit/core';
import type { Sql } from 'postgres';

/**
 * Catalogo de precos do motor de precificacao.
 *
 * `packages/core` e dominio puro e nao conhece driver de banco, entao quem monta o
 * catalogo e o worker (ARCHITECTURE.md secao 3.2). Duas coisas moldam este arquivo.
 *
 * 1. **Cache com TTL curto.** Ir ao banco por evento mataria a vazao: o catalogo inteiro
 *    e algumas centenas de linhas que mudam quando alguem edita preco no console, nao a
 *    cada run. O TTL e o atraso maximo entre a edicao e o efeito, e um minuto e curto o
 *    bastante para ninguem notar e longo o bastante para o custo sumir
 * 2. **Uma leitura por vez.** Sem a promessa em voo compartilhada, uma rajada de eventos
 *    logo apos a expiracao dispararia uma consulta por evento, que e exatamente o que o
 *    cache existe para evitar
 *
 * `model_pricing` e `fx_rates` sao catalogos globais, sem `tenant_id` (ver o comentario
 * de `packages/db/src/schema/pricing.ts`). E a unica leitura do worker sem filtro por
 * tenant, e ela e assim porque preco de modelo e cotacao do dia sao fato de mercado,
 * iguais para todos os clientes.
 */

/** Atraso maximo entre editar um preco no console e o worker enxergar. */
export const PRICING_CATALOG_TTL_MS = 60_000;

export interface PricingCatalogSource {
  load(): Promise<PricingCatalog>;
}

export interface PricingCatalogCacheOptions {
  readonly ttlMs?: number;
  /** Injetavel para o teste controlar a expiracao sem esperar de verdade. */
  readonly now?: () => number;
}

interface RawPricingRow {
  readonly provider: string;
  readonly model: string;
  readonly effective_from: string;
  readonly effective_to: string | null;
  readonly input_per_1m: string;
  readonly output_per_1m: string;
  readonly cached_input_per_1m: string | null;
  readonly currency: string;
}

interface RawFxRow {
  readonly date: string;
  readonly base: string;
  readonly quote: string;
  readonly rate: string;
}

export function createPricingCatalogCache(
  sql: Sql,
  options: PricingCatalogCacheOptions = {},
): PricingCatalogSource & { invalidate(): void } {
  const ttlMs = options.ttlMs ?? PRICING_CATALOG_TTL_MS;
  const now = options.now ?? (() => Date.now());

  let cached: PricingCatalog | null = null;
  let expiresAt = 0;
  let inFlight: Promise<PricingCatalog> | null = null;

  return {
    invalidate(): void {
      cached = null;
      expiresAt = 0;
    },

    async load(): Promise<PricingCatalog> {
      if (cached !== null && now() < expiresAt) {
        return cached;
      }

      if (inFlight !== null) {
        return inFlight;
      }

      inFlight = loadPricingCatalog(sql)
        .then((catalog) => {
          cached = catalog;
          expiresAt = now() + ttlMs;
          return catalog;
        })
        .finally(() => {
          inFlight = null;
        });

      return inFlight;
    },
  };
}

/** Leitura crua do catalogo, sem cache. Exportada para o teste conferir o mapeamento. */
export async function loadPricingCatalog(sql: Sql): Promise<PricingCatalog> {
  const [pricingRows, fxRows] = await Promise.all([
    // `citext` e `date` voltam como tipos proprios do driver; o cast para texto mantem o
    // formato ISO que `resolveModelPricing` compara como string.
    sql<RawPricingRow[]>`
      SELECT provider::text          AS provider,
             model::text             AS model,
             effective_from::text    AS effective_from,
             effective_to::text      AS effective_to,
             input_per_1m,
             output_per_1m,
             cached_input_per_1m,
             currency::text          AS currency
      FROM model_pricing
    `,
    // A tabela tem uma linha por par e por dia, entao ela e pequena o bastante para vir
    // inteira. Recortar por data quebraria o backfill, que precifica run antigo com a
    // cotacao da epoca.
    sql<RawFxRow[]>`
      SELECT date::text  AS date,
             base::text  AS base,
             quote::text AS quote,
             rate
      FROM fx_rates
    `,
  ]);

  const modelPricing: ModelPricing[] = [];

  for (const row of pricingRows) {
    // O motor trabalha com USD como moeda base. Uma linha em outra moeda tratada como USD
    // produziria custo errado em silencio, entao ela fica de fora e o modelo cai em
    // `unpriced`, que e visivel na fila do console StartU.
    if (row.currency.toUpperCase() !== 'USD') {
      continue;
    }

    modelPricing.push({
      provider: row.provider,
      model: row.model,
      effectiveFrom: row.effective_from,
      effectiveTo: row.effective_to,
      inputPer1m: row.input_per_1m,
      outputPer1m: row.output_per_1m,
      cachedInputPer1m: row.cached_input_per_1m,
      currency: 'USD',
    });
  }

  const fxRates: FxRate[] = fxRows.map((row) => ({
    date: row.date,
    base: row.base,
    quote: row.quote,
    rate: row.rate,
  }));

  return { modelPricing, fxRates };
}
