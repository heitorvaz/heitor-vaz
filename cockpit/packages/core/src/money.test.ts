import { describe, expect, it } from 'vitest';
import {
  compareMoney,
  costForTokens,
  isMoney,
  multiplyMoney,
  pricePerMillionFromPerToken,
  sumMoney,
  toFxRate,
  toMoney,
} from './money';

describe('costForTokens', () => {
  const cases: ReadonlyArray<{
    readonly nome: string;
    readonly tokens: number;
    readonly preco: string;
    readonly esperado: string;
  }> = [
    { nome: 'um milhao exato', tokens: 1_000_000, preco: '0.40', esperado: '0.400000' },
    { nome: 'fracao do milhao', tokens: 2140, preco: '0.40', esperado: '0.000856' },
    { nome: 'zero token', tokens: 0, preco: '15.00', esperado: '0.000000' },
    { nome: 'preco zero e valido', tokens: 5000, preco: '0', esperado: '0.000000' },
    { nome: 'volume alto', tokens: 12_500_000, preco: '2.50', esperado: '31.250000' },
  ];

  for (const { nome, tokens, preco, esperado } of cases) {
    it(nome, () => {
      expect(costForTokens(tokens, preco)).toBe(esperado);
    });
  }

  it('nao acumula erro de ponto flutuante', () => {
    // 0.1 + 0.2 em float daria 0.30000000000000004.
    expect(sumMoney([costForTokens(1_000_000, '0.1'), costForTokens(1_000_000, '0.2')])).toBe(
      '0.300000',
    );
  });
});

describe('sumMoney', () => {
  it('soma lista vazia como zero', () => {
    expect(sumMoney([])).toBe('0.000000');
  });

  it('soma varias linhas', () => {
    expect(sumMoney(['0.000856', '0.005700', '1.000000'])).toBe('1.006556');
  });
});

describe('multiplyMoney', () => {
  it('converte USD para BRL pela taxa', () => {
    expect(multiplyMoney('1.500000', '5.432100')).toBe('8.148150');
  });
});

describe('toMoney e toFxRate', () => {
  it('arredonda meio para cima na escala de dinheiro', () => {
    expect(toMoney('0.0000005')).toBe('0.000001');
  });

  it('mantem a escala fixa mesmo em valor inteiro', () => {
    expect(toMoney(3)).toBe('3.000000');
    expect(toFxRate('5.4321')).toBe('5.432100');
  });
});

describe('isMoney', () => {
  it.each([
    ['12.34', true],
    ['-0.5', true],
    ['0', true],
    ['abc', false],
    ['', false],
    ['Infinity', false],
  ])('%s -> %s', (value, esperado) => {
    expect(isMoney(value)).toBe(esperado);
  });
});

describe('compareMoney', () => {
  it('ordena em decimal exato, inclusive na ultima casa da escala', () => {
    // Em ponto flutuante estes dois podem empatar, e a linha de maior custo do relatorio
    // apareceria fora de ordem sem ninguem perceber.
    expect(compareMoney('0.000002', '0.000001')).toBeGreaterThan(0);
    expect(compareMoney('0.000001', '0.000002')).toBeLessThan(0);
    expect(compareMoney('1.000000', '1.0')).toBe(0);
    expect(compareMoney('-1.000000', '0.000000')).toBeLessThan(0);
  });
});

describe('pricePerMillionFromPerToken', () => {
  it('multiplica por um milhao sem passar por ponto flutuante', () => {
    expect(pricePerMillionFromPerToken(0.00000015)).toBe('0.150000');
    expect(pricePerMillionFromPerToken('0.00003')).toBe('30.000000');
    expect(pricePerMillionFromPerToken(0)).toBe('0.000000');
  });
});
