import type { Money } from '../money';

/**
 * Entrada do catalogo de precos, espelhando `model_pricing` (ARCHITECTURE.md 2.3).
 *
 * A vigencia e um intervalo fechado no inicio e aberto no fim: vale de
 * `effectiveFrom` inclusive ate `effectiveTo` exclusive. `effectiveTo` nulo significa
 * preco vigente. E isso que garante que mudar o preco hoje nao altera o custo de um
 * run de ontem (CLAUDE.md secao 4, regra 8).
 */
export interface ModelPricing {
  readonly provider: string;
  readonly model: string;
  /** Data ISO `YYYY-MM-DD`. */
  readonly effectiveFrom: string;
  /** Data ISO `YYYY-MM-DD`, ou null quando ainda vigente. */
  readonly effectiveTo?: string | null;
  readonly inputPer1m: Money;
  readonly outputPer1m: Money;
  /** Tarifa de token servido do cache. Ausente significa cobrar como entrada cheia. */
  readonly cachedInputPer1m?: Money | null;
  /** Sempre USD nesta fase. Fica explicito para nao virar suposicao. */
  readonly currency?: 'USD';
}

/** Cotacao de cambio, espelhando `fx_rates`. */
export interface FxRate {
  /** Data ISO `YYYY-MM-DD`. */
  readonly date: string;
  readonly base: string;
  readonly quote: string;
  readonly rate: string;
}

/** Origem do custo de uma linha ou do total. */
export type PricingSource = 'event' | 'catalog' | 'unpriced';

/** Como a taxa de cambio foi obtida, para o registro nao esconder aproximacao. */
export type FxSource = 'exact' | 'carried_forward' | 'missing';

/** Modelo que o catalogo nao soube precificar. Vira fila no console StartU. */
export interface UnpricedModel {
  readonly provider: string;
  readonly model: string;
}

/** Custo de uma unica linha de `usage`. */
export interface PricedUsageLine {
  readonly provider: string;
  readonly model: string;
  readonly source: PricingSource;
  /** Null quando a linha nao pode ser precificada. Nunca zero por omissao. */
  readonly costUsd: Money | null;
  /** Tokens de entrada cobrados na tarifa cheia, ja descontado o cache. */
  readonly billableTokensIn: number;
  readonly cachedTokens: number;
  readonly tokensOut: number;
}

/**
 * Resultado da precificacao.
 *
 * `costUsd` e `costBrl` ficam nulos quando qualquer linha nao pode ser precificada.
 * A alternativa, somar so o que da e mostrar o total, esconderia custo real atras de
 * um numero menor, e a spec e explicita: modelo desconhecido nao silencia
 * (ARCHITECTURE.md secao 3.2, item 3).
 */
export interface PricedUsage {
  readonly costUsd: Money | null;
  readonly costBrl: Money | null;
  /** Taxa congelada no registro, para o historico nao mudar depois. */
  readonly fxRate: string | null;
  /** Data da cotacao efetivamente usada, que pode ser anterior a do run. */
  readonly fxRateDate: string | null;
  readonly fxSource: FxSource;
  readonly pricingSource: PricingSource;
  readonly lines: readonly PricedUsageLine[];
  readonly unpricedModels: readonly UnpricedModel[];
}

export interface PricingCatalog {
  readonly modelPricing: readonly ModelPricing[];
  readonly fxRates: readonly FxRate[];
  /** Moeda de apresentacao. Fixa em BRL nesta fase. */
  readonly quoteCurrency?: string;
}
