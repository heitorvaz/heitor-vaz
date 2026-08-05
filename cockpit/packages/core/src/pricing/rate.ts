import { Decimal } from 'decimal.js';
import { pricePerMillionFromPerToken, type Money } from '../money';

/**
 * Normalizacao de tarifa vinda de fonte externa (ARCHITECTURE.md secao 3.2).
 *
 * Catalogo publico de precos publica tarifa **por token**, e o catalogo interno guarda
 * **por milhao** em `numeric(14,6)`. A conversao entre os dois parece trivial e nao e,
 * por dois motivos que esta funcao existe para resolver.
 *
 * 1. **Ponto flutuante.** A tarifa chega como numero JSON. `0.00000015 * 1e6` em ponto
 *    flutuante devolve 0.15000000000000002, e esse numero viraria preco de tabela, do
 *    qual sai todo custo calculado do sistema (CLAUDE.md secao 7)
 * 2. **Escala.** Tarifa positiva pequena demais some no arredondamento para seis casas.
 *    Gravar o zero resultante transformaria "custo desconhecido" em "custo nulo", que e
 *    uma afirmacao que ninguem fez, e ainda tiraria o modelo da fila de pendencias do
 *    console sem que nada tivesse sido resolvido (CLAUDE.md secao 4, regra 9)
 *
 * Zero declarado pela fonte e aceito, porque modelo gratuito existe: ali o zero e uma
 * afirmacao dela, e nao um efeito de arredondamento nosso.
 */

export type PerTokenRate =
  /** Tarifa valida, ja por milhao e na escala do catalogo. */
  | { readonly status: 'ok'; readonly value: Money }
  /** A fonte nao declarou a tarifa. */
  | { readonly status: 'absent' }
  /** Valor nao numerico, negativo ou nao finito. */
  | { readonly status: 'invalid' }
  /** Valor positivo que arredonda para zero na escala do catalogo. */
  | { readonly status: 'below_scale' };

/**
 * Converte uma tarifa por token, do jeito que ela chega de uma fonte externa.
 *
 * A entrada e `unknown` de proposito: a fonte e um JSON de terceiro e nao promete tipo
 * nenhum. Toda a decisao sobre o que fazer com um valor estranho mora aqui, em vez de
 * espalhada por quem le o arquivo.
 */
export function normalizePerTokenRate(raw: unknown): PerTokenRate {
  if (raw === undefined || raw === null) {
    return { status: 'absent' };
  }

  if (typeof raw !== 'number' && typeof raw !== 'string') {
    return { status: 'invalid' };
  }

  if (typeof raw === 'number' && !Number.isFinite(raw)) {
    return { status: 'invalid' };
  }

  let bruto: Decimal;

  try {
    bruto = new Decimal(raw);
  } catch {
    return { status: 'invalid' };
  }

  if (!bruto.isFinite() || bruto.isNegative()) {
    return { status: 'invalid' };
  }

  // A conversao recebe a representacao decimal exata, e nao o numero, para que o valor
  // que entra na multiplicacao seja o mesmo que a fonte escreveu.
  const value = pricePerMillionFromPerToken(bruto.toString());

  if (!bruto.isZero() && new Decimal(value).isZero()) {
    return { status: 'below_scale' };
  }

  return { status: 'ok', value };
}
