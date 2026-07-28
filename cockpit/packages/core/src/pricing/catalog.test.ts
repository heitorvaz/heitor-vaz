import { describe, expect, it } from 'vitest';
import { resolveFxRate, resolveModelPricing, toIsoDate } from './catalog';
import type { FxRate, ModelPricing } from './types';

const pricing: readonly ModelPricing[] = [
  {
    provider: 'openai',
    model: 'gpt-4.1-mini',
    effectiveFrom: '2026-01-01',
    effectiveTo: '2026-07-01',
    inputPer1m: '0.40',
    outputPer1m: '1.60',
  },
  {
    provider: 'openai',
    model: 'gpt-4.1-mini',
    effectiveFrom: '2026-07-01',
    inputPer1m: '0.50',
    outputPer1m: '2.00',
  },
];

describe('toIsoDate', () => {
  it('extrai a data em UTC, nao no fuso local', () => {
    expect(toIsoDate(new Date('2026-07-27T23:59:59.999Z'))).toBe('2026-07-27');
  });
});

describe('resolveModelPricing', () => {
  it.each([
    ['no primeiro dia da vigencia', '2026-01-01', '0.40'],
    ['no meio da vigencia', '2026-06-15', '0.40'],
    ['no dia da virada, ja na vigencia nova', '2026-07-01', '0.50'],
    ['depois da virada', '2026-07-27', '0.50'],
  ])('%s', (_nome, data, esperado) => {
    expect(resolveModelPricing(pricing, 'openai', 'gpt-4.1-mini', data)?.inputPer1m).toBe(esperado);
  });

  it('devolve indefinido antes da primeira vigencia', () => {
    expect(resolveModelPricing(pricing, 'openai', 'gpt-4.1-mini', '2025-12-31')).toBeUndefined();
  });

  it('devolve indefinido para modelo fora do catalogo', () => {
    expect(resolveModelPricing(pricing, 'acme', 'nada', '2026-07-27')).toBeUndefined();
  });

  it('em vigencias sobrepostas, a mais recente vence', () => {
    // Cenario de preco cadastrado errado e corrigido por cima, sem fechar o anterior.
    const sobreposto: readonly ModelPricing[] = [
      {
        provider: 'openai',
        model: 'o3',
        effectiveFrom: '2026-01-01',
        inputPer1m: '9.99',
        outputPer1m: '9.99',
      },
      {
        provider: 'openai',
        model: 'o3',
        effectiveFrom: '2026-05-01',
        inputPer1m: '2.00',
        outputPer1m: '8.00',
      },
    ];

    expect(resolveModelPricing(sobreposto, 'openai', 'o3', '2026-07-27')?.inputPer1m).toBe('2.00');
  });
});

describe('resolveFxRate', () => {
  const rates: readonly FxRate[] = [
    { date: '2026-07-24', base: 'USD', quote: 'BRL', rate: '5.50' },
    { date: '2026-07-27', base: 'USD', quote: 'BRL', rate: '5.4321' },
    { date: '2026-07-27', base: 'USD', quote: 'EUR', rate: '0.92' },
  ];

  it('pega a cotacao exata do dia', () => {
    expect(resolveFxRate(rates, 'USD', 'BRL', '2026-07-27')?.rate).toBe('5.4321');
  });

  it('arrasta a ultima anterior quando nao ha cotacao do dia', () => {
    expect(resolveFxRate(rates, 'USD', 'BRL', '2026-07-26')?.date).toBe('2026-07-24');
  });

  it('separa por par de moedas', () => {
    expect(resolveFxRate(rates, 'USD', 'EUR', '2026-07-27')?.rate).toBe('0.92');
  });

  it('devolve indefinido quando nao ha cotacao anterior nenhuma', () => {
    expect(resolveFxRate(rates, 'USD', 'BRL', '2026-01-01')).toBeUndefined();
  });

  it('devolve indefinido para par de moedas desconhecido', () => {
    expect(resolveFxRate(rates, 'USD', 'JPY', '2026-07-27')).toBeUndefined();
  });
});
