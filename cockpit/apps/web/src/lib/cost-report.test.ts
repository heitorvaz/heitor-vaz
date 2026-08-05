import { describe, expect, it } from 'vitest';
import type { CostMonthRow } from '@cockpit/db';
import { moneyCell, monthStatusLabel, monthVariation, variationLabel } from './cost-report';

/**
 * As decisoes de leitura do relatorio.
 *
 * Todas elas existem para impedir a mesma classe de erro: um numero que parece exato e
 * nao e. Comparacao contra mes pela metade, percentual sobre base zero e custo
 * desconhecido tratado como zero produzem, os tres, uma conclusao errada com aparencia
 * de fato.
 */

function mes(overrides: Partial<CostMonthRow> = {}): CostMonthRow {
  return {
    month: '2026-07',
    runs: 10,
    costUsd: '100.000000',
    costBrl: '540.000000',
    unpricedRuns: 0,
    partial: false,
    ...overrides,
  };
}

describe('celula de dinheiro', () => {
  it('usa virgula decimal para o Excel brasileiro ler como numero', () => {
    expect(moneyCell('1234.567800')).toBe('1234,567800');
    expect(moneyCell('0.000000')).toBe('0,000000');
  });

  it('custo desconhecido sai com rotulo, nunca como zero nem como vazio', () => {
    expect(moneyCell(null)).toBe('sem preco');
  });
});

describe('variacao mes a mes', () => {
  it('calcula a diferenca percentual contra o mes anterior', () => {
    expect(monthVariation(mes({ costUsd: '150.000000' }), mes({ costUsd: '100.000000' }))).toBe(50);
    expect(monthVariation(mes({ costUsd: '50.000000' }), mes({ costUsd: '100.000000' }))).toBe(-50);
    expect(variationLabel(mes({ costUsd: '125.000000' }), mes({ costUsd: '100.000000' }))).toBe(
      '+25%',
    );
    expect(variationLabel(mes({ costUsd: '100.000000' }), mes({ costUsd: '100.000000' }))).toBe(
      'estavel',
    );
  });

  it('nao inventa percentual quando a comparacao nao existe', () => {
    // Sem mes anterior nao ha o que comparar.
    expect(monthVariation(mes(), undefined)).toBeNull();
    expect(variationLabel(mes(), undefined)).toBe('sem mes anterior');

    // Base desconhecida: dividir por um custo que ninguem sabe produziria um numero
    // inventado.
    expect(monthVariation(mes(), mes({ costUsd: null }))).toBeNull();
    expect(monthVariation(mes({ costUsd: null }), mes())).toBeNull();

    // Base zero: qualquer percentual seria infinito.
    expect(monthVariation(mes(), mes({ costUsd: '0.000000' }))).toBeNull();
    expect(variationLabel(mes(), mes({ costUsd: '0.000000' }))).toBe('sem base de comparacao');
  });
});

describe('situacao do mes', () => {
  it('marca o mes em andamento, para nao ser lido como queda de custo', () => {
    expect(monthStatusLabel(mes({ partial: true }))).toBe('mes em andamento');
    expect(monthStatusLabel(mes({ partial: false }))).toBe('mes fechado');
  });

  it('mes sem execucao nenhuma diz isso, e nao "fechado"', () => {
    expect(monthStatusLabel(mes({ runs: 0, unpricedRuns: 0, costUsd: null }))).toBe('sem execucao');
    // Mes so com execucao sem preco teve movimento, entao nao e "sem execucao".
    expect(monthStatusLabel(mes({ runs: 0, unpricedRuns: 3, costUsd: null }))).toBe('mes fechado');
  });
});
