import { describe, expect, it } from 'vitest';
import { normalizePerTokenRate } from './rate';

/**
 * Normalizacao de tarifa vinda de fonte externa.
 *
 * Os casos aqui sao os que produziriam preco de tabela errado em silencio, que e o pior
 * defeito possivel neste caminho: todo custo do sistema sai do preco de tabela.
 */

describe('tarifa por token vinda de fonte externa', () => {
  it('converte para tarifa por milhao em decimal exato', () => {
    // Em ponto flutuante, 0.00000015 * 1e6 devolve 0.15000000000000002.
    expect(normalizePerTokenRate(0.00000015)).toEqual({ status: 'ok', value: '0.150000' });
    expect(normalizePerTokenRate(3e-7)).toEqual({ status: 'ok', value: '0.300000' });
    expect(normalizePerTokenRate(0.00003)).toEqual({ status: 'ok', value: '30.000000' });
    expect(normalizePerTokenRate(0.000002)).toEqual({ status: 'ok', value: '2.000000' });
  });

  it('aceita a tarifa tambem como string decimal', () => {
    expect(normalizePerTokenRate('0.0000004')).toEqual({ status: 'ok', value: '0.400000' });
  });

  it('zero declarado pela fonte e preco, e nao ausencia', () => {
    // Modelo gratuito existe. O zero aqui e afirmacao da fonte, e nao efeito de
    // arredondamento nosso.
    expect(normalizePerTokenRate(0)).toEqual({ status: 'ok', value: '0.000000' });
    expect(normalizePerTokenRate('0.0')).toEqual({ status: 'ok', value: '0.000000' });
  });

  it('tarifa positiva que some no arredondamento e recusada, nunca virada zero', () => {
    expect(normalizePerTokenRate(1e-16)).toEqual({ status: 'below_scale' });
    expect(normalizePerTokenRate(4e-14)).toEqual({ status: 'below_scale' });
  });

  it('ausencia continua sendo ausencia', () => {
    expect(normalizePerTokenRate(undefined)).toEqual({ status: 'absent' });
    expect(normalizePerTokenRate(null)).toEqual({ status: 'absent' });
  });

  it('valor que nao e tarifa e recusado em vez de virar numero', () => {
    expect(normalizePerTokenRate(-0.000001)).toEqual({ status: 'invalid' });
    expect(normalizePerTokenRate(Number.NaN)).toEqual({ status: 'invalid' });
    expect(normalizePerTokenRate(Number.POSITIVE_INFINITY)).toEqual({ status: 'invalid' });
    expect(normalizePerTokenRate('de graca')).toEqual({ status: 'invalid' });
    expect(normalizePerTokenRate({ valor: 1 })).toEqual({ status: 'invalid' });
    expect(normalizePerTokenRate(true)).toEqual({ status: 'invalid' });
  });
});
