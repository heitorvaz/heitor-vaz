import { describe, expect, it } from 'vitest';
import { usageEntrySchema, type UsageEntry } from '../event/schema';
import { createPricingEngine } from './price';
import type { PricingCatalog } from './types';

function usage(entry: Partial<UsageEntry> & { provider: string; model: string }): UsageEntry {
  return usageEntrySchema.parse(entry);
}

/**
 * Catalogo de teste. `gpt-4.1-mini` tem duas vigencias, para provar que o preco
 * resolvido e o da data do run e nao o mais recente.
 */
const catalog: PricingCatalog = {
  modelPricing: [
    {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      effectiveFrom: '2026-01-01',
      effectiveTo: '2026-07-01',
      inputPer1m: '0.40',
      outputPer1m: '1.60',
      cachedInputPer1m: '0.10',
    },
    {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      effectiveFrom: '2026-07-01',
      effectiveTo: null,
      inputPer1m: '0.50',
      outputPer1m: '2.00',
      cachedInputPer1m: '0.125',
    },
    {
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      effectiveFrom: '2026-01-01',
      inputPer1m: '3.00',
      outputPer1m: '15.00',
      // Sem tarifa de cache cadastrada de proposito.
    },
  ],
  fxRates: [
    { date: '2026-06-30', base: 'USD', quote: 'BRL', rate: '5.40' },
    { date: '2026-07-24', base: 'USD', quote: 'BRL', rate: '5.50' },
    { date: '2026-07-27', base: 'USD', quote: 'BRL', rate: '5.4321' },
  ],
};

const engine = createPricingEngine(catalog);
const runAt = new Date('2026-07-27T14:03:11.220Z');

describe('priceUsage, caminho feliz', () => {
  it('precifica pelo catalogo descontando o cache da entrada cheia', () => {
    // tokens_in 2140 inclui 1024 de cache, entao 1116 saem na tarifa cheia.
    // 1116 * 0.50/1M = 0.000558
    // 1024 * 0.125/1M = 0.000128
    //  380 * 2.00/1M = 0.000760
    const result = engine.priceUsage(
      [
        usage({
          provider: 'openai',
          model: 'gpt-4.1-mini',
          tokens_in: 2140,
          tokens_out: 380,
          tokens_cached: 1024,
        }),
      ],
      runAt,
    );

    expect(result.pricingSource).toBe('catalog');
    expect(result.costUsd).toBe('0.001446');
    expect(result.lines[0]).toMatchObject({
      billableTokensIn: 1116,
      cachedTokens: 1024,
      tokensOut: 380,
      source: 'catalog',
    });
  });

  it('soma varias linhas de usage', () => {
    const result = engine.priceUsage(
      [
        usage({ provider: 'openai', model: 'gpt-4.1-mini', tokens_in: 1_000_000 }),
        usage({ provider: 'anthropic', model: 'claude-sonnet-4', tokens_out: 1_000_000 }),
      ],
      runAt,
    );

    expect(result.costUsd).toBe('15.500000');
  });

  it('usa a tarifa de entrada quando o modelo nao tem preco de cache cadastrado', () => {
    // Sem cachedInputPer1m, os 500 mil cached custam a tarifa cheia de 3.00.
    const result = engine.priceUsage(
      [
        usage({
          provider: 'anthropic',
          model: 'claude-sonnet-4',
          tokens_in: 1_000_000,
          tokens_cached: 500_000,
        }),
      ],
      runAt,
    );

    expect(result.costUsd).toBe('3.000000');
  });

  it('usage vazio custa zero de verdade, sem virar unpriced', () => {
    const result = engine.priceUsage([], runAt);

    expect(result).toMatchObject({ costUsd: '0.000000', pricingSource: 'catalog' });
    expect(result.unpricedModels).toEqual([]);
  });

  it('compara provider e modelo sem diferenciar caixa', () => {
    const result = engine.priceUsage(
      [usage({ provider: 'OpenAI', model: 'GPT-4.1-mini', tokens_in: 1_000_000 })],
      runAt,
    );

    expect(result.costUsd).toBe('0.500000');
  });
});

describe('priceUsage, cost_usd explicito no evento', () => {
  it('respeita o custo que a origem ja calculou', () => {
    const result = engine.priceUsage(
      [usage({ provider: 'openai', model: 'gpt-4.1-mini', tokens_in: 999, cost_usd: '0.123456' })],
      runAt,
    );

    expect(result).toMatchObject({ costUsd: '0.123456', pricingSource: 'event' });
  });

  it('marca a origem como catalogo quando mistura evento e catalogo', () => {
    const result = engine.priceUsage(
      [
        usage({ provider: 'openai', model: 'gpt-4.1-mini', cost_usd: '1.000000' }),
        usage({ provider: 'openai', model: 'gpt-4.1-mini', tokens_in: 1_000_000 }),
      ],
      runAt,
    );

    expect(result).toMatchObject({ costUsd: '1.500000', pricingSource: 'catalog' });
  });

  it('aceita custo explicito de modelo que nao esta no catalogo', () => {
    const result = engine.priceUsage(
      [usage({ provider: 'acme', model: 'modelo-secreto', cost_usd: '2.500000' })],
      runAt,
    );

    expect(result).toMatchObject({ costUsd: '2.500000', pricingSource: 'event' });
  });
});

describe('priceUsage, modelo desconhecido', () => {
  it('cai em unpriced sem inventar zero', () => {
    const result = engine.priceUsage(
      [usage({ provider: 'acme', model: 'modelo-que-nao-existe', tokens_in: 5000 })],
      runAt,
    );

    expect(result.pricingSource).toBe('unpriced');
    expect(result.costUsd).toBeNull();
    expect(result.costBrl).toBeNull();
    expect(result.unpricedModels).toEqual([{ provider: 'acme', model: 'modelo-que-nao-existe' }]);
  });

  it('uma linha sem preco invalida o total, para nao subestimar a fatura', () => {
    const result = engine.priceUsage(
      [
        usage({ provider: 'openai', model: 'gpt-4.1-mini', tokens_in: 1_000_000 }),
        usage({ provider: 'acme', model: 'desconhecido', tokens_in: 5000 }),
      ],
      runAt,
    );

    expect(result.costUsd).toBeNull();
    expect(result.lines[0]?.costUsd).toBe('0.500000');
    expect(result.lines[1]?.costUsd).toBeNull();
  });

  it('nao repete o mesmo modelo na fila de unpriced', () => {
    const result = engine.priceUsage(
      [
        usage({ provider: 'acme', model: 'desconhecido', tokens_in: 10 }),
        usage({ provider: 'ACME', model: 'Desconhecido', tokens_in: 20 }),
      ],
      runAt,
    );

    expect(result.unpricedModels).toHaveLength(1);
  });

  it('modelo fora da janela de vigencia tambem e unpriced', () => {
    const result = engine.priceUsage(
      [usage({ provider: 'openai', model: 'gpt-4.1-mini', tokens_in: 1000 })],
      new Date('2025-12-31T23:59:59.000Z'),
    );

    expect(result.pricingSource).toBe('unpriced');
  });
});

describe('priceUsage, cambio congelado no registro', () => {
  it('converte para BRL pela cotacao do dia do run', () => {
    const result = engine.priceUsage(
      [usage({ provider: 'openai', model: 'gpt-4.1-mini', tokens_in: 1_000_000 })],
      runAt,
    );

    expect(result).toMatchObject({
      costUsd: '0.500000',
      costBrl: '2.716050',
      fxRate: '5.432100',
      fxRateDate: '2026-07-27',
      fxSource: 'exact',
    });
  });

  it('arrasta a ultima cotacao anterior quando nao ha taxa do dia', () => {
    // 26 de julho de 2026 e domingo, entao a PTAX mais recente e a de 24.
    const result = engine.priceUsage(
      [usage({ provider: 'openai', model: 'gpt-4.1-mini', tokens_in: 1_000_000 })],
      new Date('2026-07-26T10:00:00.000Z'),
    );

    expect(result).toMatchObject({
      costBrl: '2.750000',
      fxRate: '5.500000',
      fxRateDate: '2026-07-24',
      fxSource: 'carried_forward',
    });
  });

  it('deixa BRL nulo e sinaliza quando nao ha cotacao alguma antes do run', () => {
    const result = engine.priceUsage(
      [usage({ provider: 'openai', model: 'gpt-4.1-mini', tokens_in: 1_000_000 })],
      new Date('2026-02-10T10:00:00.000Z'),
    );

    expect(result).toMatchObject({ costUsd: '0.400000', costBrl: null, fxSource: 'missing' });
    expect(result.fxRate).toBeNull();
  });

  it('mudanca de preco hoje nao altera o custo de um run anterior', () => {
    const consumo = [usage({ provider: 'openai', model: 'gpt-4.1-mini', tokens_in: 1_000_000 })];

    const antes = engine.priceUsage(consumo, new Date('2026-06-15T10:00:00.000Z'));
    const depois = engine.priceUsage(consumo, runAt);

    expect(antes.costUsd).toBe('0.400000');
    expect(depois.costUsd).toBe('0.500000');
  });

  it('congela tambem o cambio, entao o historico nao muda quando a cotacao muda', () => {
    const consumo = [usage({ provider: 'openai', model: 'gpt-4.1-mini', tokens_in: 1_000_000 })];

    const junho = engine.priceUsage(consumo, new Date('2026-06-30T10:00:00.000Z'));

    expect(junho).toMatchObject({ fxRate: '5.400000', costBrl: '2.160000' });
  });
});
