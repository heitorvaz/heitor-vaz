import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SpanRow } from '@cockpit/db';
import { SpanWaterfall } from './span-waterfall';

/**
 * A cascata e onde a tela pode mentir sem ninguem perceber.
 *
 * Tres afirmacoes especificas sao verificadas na marcacao produzida, e nao no codigo:
 *
 * 1. a proporcao entre um passo curto e um longo e preservada, porque a escala e linear
 * 2. um passo muito curto continua visivel, sem que isso distorca os demais
 * 3. um passo que termina depois do fim declarado do run nao escapa do grafico
 */

const INICIO = new Date('2026-08-03T14:03:02.100Z');

function span(overrides: Partial<SpanRow> & Pick<SpanRow, 'id' | 'seq'>): SpanRow {
  return {
    parentSpanId: null,
    type: 'tool',
    name: `passo ${overrides.seq}`,
    startedAt: INICIO,
    durationMs: 1_000,
    status: 'ok',
    provider: null,
    model: null,
    tokensIn: 0,
    tokensOut: 0,
    tokensCached: 0,
    costUsd: null,
    payloadRef: null,
    ...overrides,
  };
}

/** Extrai as larguras em porcentagem das barras, na ordem em que aparecem. */
function larguras(html: string): number[] {
  return [...html.matchAll(/width:\s*([\d.]+)%/g)].map((match) => Number(match[1]));
}

describe('cascata de passos', () => {
  it('preserva a proporcao real entre um passo curto e um longo', () => {
    const html = renderToStaticMarkup(
      <SpanWaterfall
        spans={[
          span({ id: 'a', seq: 0, durationMs: 40_000 }),
          span({
            id: 'b',
            seq: 1,
            startedAt: new Date(INICIO.getTime() + 40_000),
            durationMs: 10_000,
          }),
        ]}
        runStartedAt={INICIO}
        runDurationMs={50_000}
      />,
    );

    const [longo, curto] = larguras(html);

    // 40 s contra 10 s dentro de uma janela de 50 s: 80% e 20%. Escala logaritmica
    // devolveria algo proximo de 60/40 e faria o passo de 10 s parecer quase tao caro
    // quanto o de 40 s, que e exatamente a pergunta que a tela existe para responder.
    expect(longo).toBeCloseTo(80, 1);
    expect(curto).toBeCloseTo(20, 1);
  });

  it('passo de 12 ms ao lado de um de 40 s continua visivel', () => {
    const html = renderToStaticMarkup(
      <SpanWaterfall
        spans={[
          span({ id: 'a', seq: 0, durationMs: 12 }),
          span({ id: 'b', seq: 1, startedAt: new Date(INICIO.getTime() + 12), durationMs: 40_000 }),
        ]}
        runStartedAt={INICIO}
        runDurationMs={40_012}
      />,
    );

    const [minusculo, longo] = larguras(html);

    // A largura real seria 0,03%, que nao rende um pixel. O piso mantem o passo
    // clicavel sem inflar o vizinho: o de 40 s continua ocupando a janela inteira.
    expect(minusculo).toBeGreaterThanOrEqual(1.5);
    expect(minusculo).toBeLessThan(2);
    expect(longo).toBeCloseTo(100, 0);
  });

  it('passo que termina depois do fim declarado do run nao escapa do grafico', () => {
    // A origem pode reportar `duration_ms` do run menor que a soma dos passos. A janela
    // precisa acompanhar o passo, senao a barra sai pela direita.
    const html = renderToStaticMarkup(
      <SpanWaterfall
        spans={[span({ id: 'a', seq: 0, durationMs: 30_000 })]}
        runStartedAt={INICIO}
        runDurationMs={1_000}
      />,
    );

    expect(larguras(html).every((largura) => largura <= 100)).toBe(true);
  });

  it('passo com status de erro nao depende so de cor para ser identificado', () => {
    const html = renderToStaticMarkup(
      <SpanWaterfall
        spans={[span({ id: 'a', seq: 0, status: 'error', name: 'consulta_crm' })]}
        runStartedAt={INICIO}
        runDurationMs={1_000}
      />,
    );

    // O status vem escrito ao lado do nome. Cor sozinha nao e informacao acessivel.
    expect(html).toContain('error');
  });

  it('aninhamento vira recuo, sem esconder passo nenhum', () => {
    const html = renderToStaticMarkup(
      <SpanWaterfall
        spans={[
          span({ id: 'pai', seq: 0 }),
          span({ id: 'filho', seq: 1, parentSpanId: 'pai' }),
          span({ id: 'neto', seq: 2, parentSpanId: 'filho' }),
        ]}
        runStartedAt={INICIO}
        runDurationMs={1_000}
      />,
    );

    expect(html).toContain('padding-left:0px');
    expect(html).toContain('padding-left:16px');
    expect(html).toContain('padding-left:32px');
    expect(html.match(/<li/g)).toHaveLength(3);
  });

  it('ciclo em parent_span_id nao trava a renderizacao', () => {
    // Dado corrompido na origem nao pode derrubar a tela de quem foi investigar um erro.
    const html = renderToStaticMarkup(
      <SpanWaterfall
        spans={[
          span({ id: 'a', seq: 0, parentSpanId: 'b' }),
          span({ id: 'b', seq: 1, parentSpanId: 'a' }),
        ]}
        runStartedAt={INICIO}
        runDurationMs={1_000}
      />,
    );

    expect(html.match(/<li/g)).toHaveLength(2);
  });
});
