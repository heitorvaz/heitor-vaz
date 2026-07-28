import type { UsageEntry } from '../event/schema';
import { costForTokens, multiplyMoney, sumMoney, toFxRate, type Money } from '../money';
import { resolveFxRate, resolveModelPricing, toIsoDate } from './catalog';
import type {
  FxSource,
  PricedUsage,
  PricedUsageLine,
  PricingCatalog,
  PricingSource,
  UnpricedModel,
} from './types';

/** Moeda base dos catalogos de preco de LLM. */
const BASE_CURRENCY = 'USD';
const DEFAULT_QUOTE_CURRENCY = 'BRL';

export interface PricingEngine {
  /**
   * Precifica o consumo de um run na data em que ele aconteceu.
   *
   * `at` e o instante do run, nao o de agora: e o que congela preco e cambio no
   * registro e impede que o historico mude sozinho depois.
   */
  priceUsage(usage: readonly UsageEntry[], at: Date): PricedUsage;
}

/**
 * Motor de precos (ARCHITECTURE.md secao 3.2).
 *
 * O catalogo entra por parametro em vez de o motor ir buscar no banco, porque
 * `packages/core` e dominio puro e nao conhece driver nenhum (CLAUDE.md secao 5).
 * Quem monta o catalogo e o worker.
 *
 * Ordem de resolucao de cada linha:
 * 1. `cost_usd` explicito no evento vence
 * 2. senao, resolve `model_pricing` por provider, modelo e data do run
 * 3. modelo desconhecido cai em `unpriced`, nunca em zero
 */
export function createPricingEngine(catalog: PricingCatalog): PricingEngine {
  const quoteCurrency = catalog.quoteCurrency ?? DEFAULT_QUOTE_CURRENCY;

  return {
    priceUsage(usage: readonly UsageEntry[], at: Date): PricedUsage {
      const onDate = toIsoDate(at);
      const lines = usage.map((entry) => priceLine(entry, onDate, catalog));
      const unpricedModels = collectUnpriced(lines);
      const fx = resolveFx(catalog, quoteCurrency, onDate);

      // Uma unica linha sem preco invalida o total. Somar so o que da produziria um
      // numero menor que o real, que e exatamente o custo silencioso que a spec proibe.
      if (unpricedModels.length > 0) {
        return {
          costUsd: null,
          costBrl: null,
          fxRate: fx.rate,
          fxRateDate: fx.date,
          fxSource: fx.source,
          pricingSource: 'unpriced',
          lines,
          unpricedModels,
        };
      }

      const costUsd = sumMoney(lines.map((line) => line.costUsd ?? '0'));
      const costBrl = fx.rate === null ? null : multiplyMoney(costUsd, fx.rate);

      return {
        costUsd,
        costBrl,
        fxRate: fx.rate,
        fxRateDate: fx.date,
        fxSource: fx.source,
        pricingSource: overallSource(lines),
        lines,
        unpricedModels,
      };
    },
  };
}

function priceLine(entry: UsageEntry, onDate: string, catalog: PricingCatalog): PricedUsageLine {
  // tokens_cached e subconjunto de tokens_in, entao a tarifa cheia so incide sobre a
  // diferenca. O schema ja garante que o cache nao excede a entrada.
  const billableTokensIn = entry.tokens_in - entry.tokens_cached;

  const base = {
    provider: entry.provider,
    model: entry.model,
    billableTokensIn,
    cachedTokens: entry.tokens_cached,
    tokensOut: entry.tokens_out,
  } as const;

  if (entry.cost_usd !== undefined) {
    return { ...base, source: 'event', costUsd: entry.cost_usd };
  }

  const pricing = resolveModelPricing(catalog.modelPricing, entry.provider, entry.model, onDate);

  if (pricing === undefined) {
    return { ...base, source: 'unpriced', costUsd: null };
  }

  // Sem tarifa de cache cadastrada, token servido do cache custa entrada cheia. E o
  // pior caso, e errar para cima aqui e melhor do que subestimar a fatura do cliente.
  const cachedRate = pricing.cachedInputPer1m ?? pricing.inputPer1m;

  const costUsd: Money = sumMoney([
    costForTokens(billableTokensIn, pricing.inputPer1m),
    costForTokens(entry.tokens_cached, cachedRate),
    costForTokens(entry.tokens_out, pricing.outputPer1m),
  ]);

  return { ...base, source: 'catalog', costUsd };
}

function collectUnpriced(lines: readonly PricedUsageLine[]): readonly UnpricedModel[] {
  const seen = new Set<string>();
  const unpriced: UnpricedModel[] = [];

  for (const line of lines) {
    if (line.source !== 'unpriced') {
      continue;
    }

    const key = `${line.provider.toLowerCase()}/${line.model.toLowerCase()}`;

    if (!seen.has(key)) {
      seen.add(key);
      unpriced.push({ provider: line.provider, model: line.model });
    }
  }

  return unpriced;
}

function overallSource(lines: readonly PricedUsageLine[]): PricingSource {
  // Sem consumo nenhum, o custo e zero de verdade e veio do catalogo vazio, nao de
  // uma falha de precificacao.
  if (lines.length === 0) {
    return 'catalog';
  }

  return lines.every((line) => line.source === 'event') ? 'event' : 'catalog';
}

function resolveFx(
  catalog: PricingCatalog,
  quoteCurrency: string,
  onDate: string,
): { readonly rate: string | null; readonly date: string | null; readonly source: FxSource } {
  const fx = resolveFxRate(catalog.fxRates, BASE_CURRENCY, quoteCurrency, onDate);

  if (fx === undefined) {
    return { rate: null, date: null, source: 'missing' };
  }

  return {
    rate: toFxRate(fx.rate),
    date: fx.date,
    source: fx.date === onDate ? 'exact' : 'carried_forward',
  };
}
