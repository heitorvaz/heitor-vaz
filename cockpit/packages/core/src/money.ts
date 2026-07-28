import { Decimal } from 'decimal.js';

/**
 * Dinheiro no dominio.
 *
 * Convencao (CLAUDE.md secao 7): dinheiro e `numeric`, nunca `float`. Em TypeScript
 * isso significa que valor monetario nunca circula como `number`: entra e sai como
 * string decimal, que mapeia 1 para 1 na coluna `numeric` do Postgres sem passar por
 * ponto flutuante em momento nenhum.
 *
 * A aritmetica interna usa decimal.js. `number` so aparece onde o dado e contagem
 * inteira, como quantidade de tokens.
 */
export type Money = string;

/** Casas decimais de custo, alinhadas a `numeric(14,6)` do DDL. */
export const MONEY_SCALE = 6;

/** Casas decimais de taxa de cambio. PTAX publica com 4. */
export const FX_SCALE = 6;

/** Tokens sao cobrados por milhao. */
const TOKENS_PER_PRICING_UNIT = new Decimal(1_000_000);

/**
 * Custo de um volume de tokens a um preco por milhao.
 *
 * `pricePerMillion` chega como string justamente para nao perder precisao no
 * caminho entre o catalogo de precos e o calculo.
 */
export function costForTokens(tokens: number, pricePerMillion: Money): Money {
  return toMoney(
    new Decimal(tokens).dividedBy(TOKENS_PER_PRICING_UNIT).times(new Decimal(pricePerMillion)),
  );
}

/** Soma valores monetarios. Lista vazia soma zero. */
export function sumMoney(values: readonly Money[]): Money {
  return toMoney(values.reduce((total, value) => total.plus(new Decimal(value)), new Decimal(0)));
}

/** Multiplica um valor por uma taxa, usado na conversao de USD para BRL. */
export function multiplyMoney(value: Money, rate: string): Money {
  return toMoney(new Decimal(value).times(new Decimal(rate)));
}

/** Normaliza para a escala de dinheiro, arredondando meio para cima. */
export function toMoney(value: Decimal | string | number): Money {
  return new Decimal(value).toFixed(MONEY_SCALE, Decimal.ROUND_HALF_UP);
}

/** Normaliza uma taxa de cambio para a escala de cambio. */
export function toFxRate(value: Decimal | string | number): string {
  return new Decimal(value).toFixed(FX_SCALE, Decimal.ROUND_HALF_UP);
}

/** Verifica se a string e um decimal valido e finito, para validacao de entrada. */
export function isMoney(value: string): boolean {
  try {
    return new Decimal(value).isFinite();
  } catch {
    return false;
  }
}
