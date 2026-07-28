import type { FxRate, ModelPricing } from './types';

/** Converte um instante para a data ISO `YYYY-MM-DD` em UTC. */
export function toIsoDate(at: Date): string {
  const iso = at.toISOString();
  return iso.slice(0, 10);
}

/**
 * Resolve o preco vigente de um modelo na data do run.
 *
 * A busca e por data do run, nunca por "preco atual". E isso que faz mudanca de preco
 * hoje nao mexer no custo de ontem (CLAUDE.md secao 4, regra 8).
 *
 * Comparacao de provider e model e case insensitive porque as origens divergem na
 * caixa (`OpenAI` e `openai` chegam dos dois jeitos).
 */
export function resolveModelPricing(
  pricing: readonly ModelPricing[],
  provider: string,
  model: string,
  onDate: string,
): ModelPricing | undefined {
  const candidates = pricing.filter(
    (entry) =>
      equalsIgnoreCase(entry.provider, provider) &&
      equalsIgnoreCase(entry.model, model) &&
      entry.effectiveFrom <= onDate &&
      (entry.effectiveTo === undefined || entry.effectiveTo === null || onDate < entry.effectiveTo),
  );

  if (candidates.length === 0) {
    return undefined;
  }

  // Vigencias sobrepostas nao deveriam existir. Se existirem, a mais recente vence,
  // que e o comportamento menos surpreendente ao corrigir um preco cadastrado errado.
  return candidates.reduce((latest, entry) =>
    entry.effectiveFrom > latest.effectiveFrom ? entry : latest,
  );
}

/**
 * Resolve a cotacao para a data do run.
 *
 * Nao existe PTAX em fim de semana nem em feriado, entao a busca e pela cotacao mais
 * recente com data igual ou anterior a do run. A data efetivamente usada volta no
 * resultado para o registro nao esconder que houve arrasto.
 */
export function resolveFxRate(
  rates: readonly FxRate[],
  base: string,
  quote: string,
  onDate: string,
): FxRate | undefined {
  const candidates = rates.filter(
    (rate) =>
      equalsIgnoreCase(rate.base, base) &&
      equalsIgnoreCase(rate.quote, quote) &&
      rate.date <= onDate,
  );

  if (candidates.length === 0) {
    return undefined;
  }

  return candidates.reduce((latest, rate) => (rate.date > latest.date ? rate : latest));
}

function equalsIgnoreCase(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
