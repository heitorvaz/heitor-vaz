import { describe, expect, it } from 'vitest';
import { canonicalEventSchema, type CanonicalEvent, type PricedUsage } from '@cockpit/core';
import { ClockSkewError } from './errors';
import {
  MAX_FUTURE_SKEW_MS,
  assertPlausibleStartedAt,
  buildRunUpsert,
  buildSpans,
  deriveStartedAt,
  runRefOf,
  usageOfEvent,
} from './run';

/**
 * Testes das partes puras do pipeline.
 *
 * Sao elas que decidem em qual particao o run cai e o que fica congelado na linha, entao
 * elas precisam de prova sem banco, sem fila e sem storage.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';

function evento(patch: Record<string, unknown>): CanonicalEvent {
  return canonicalEventSchema.parse({
    event_id: 'evt-1',
    ts: '2026-07-20T12:00:00.000Z',
    agent: { key: 'sdr-inbound', platform: 'n8n' },
    ...patch,
  });
}

function runFinished(patch: Record<string, unknown> = {}): CanonicalEvent {
  return evento({
    type: 'run.finished',
    run: { id: 'run-1', ...patch },
  });
}

describe('deriveStartedAt', () => {
  it('usa run.started_at quando o evento traz', () => {
    const event = runFinished({
      started_at: '2026-07-20T11:00:00.000Z',
      ended_at: '2026-07-20T11:30:00.000Z',
      duration_ms: 60_000,
    });
    const run = runRefOf(event)!;

    expect(deriveStartedAt(run, event.ts).toISOString()).toBe('2026-07-20T11:00:00.000Z');
  });

  it('cai para ended_at menos duration_ms quando nao ha started_at', () => {
    const event = runFinished({ ended_at: '2026-07-20T11:30:00.000Z', duration_ms: 90_000 });
    const run = runRefOf(event)!;

    expect(deriveStartedAt(run, event.ts).toISOString()).toBe('2026-07-20T11:28:30.000Z');
  });

  it('cai para o ts do evento quando nao ha nem started_at nem o par fim/duracao', () => {
    const event = runFinished({ ended_at: '2026-07-20T11:30:00.000Z' });
    const run = runRefOf(event)!;

    expect(deriveStartedAt(run, event.ts).toISOString()).toBe('2026-07-20T12:00:00.000Z');
  });

  it('nunca usa o relogio de quem processa', () => {
    const event = runFinished({});
    const run = runRefOf(event)!;
    const antes = deriveStartedAt(run, event.ts);
    const depois = deriveStartedAt(run, event.ts);

    expect(antes.toISOString()).toBe(depois.toISOString());
    expect(antes.toISOString()).toBe(event.ts);
  });
});

describe('assertPlausibleStartedAt', () => {
  const agora = new Date('2026-07-20T12:00:00.000Z');

  it('aceita run no passado', () => {
    expect(() =>
      assertPlausibleStartedAt(new Date('2020-01-01T00:00:00.000Z'), agora, 'run-1'),
    ).not.toThrow();
  });

  it('aceita adiantamento dentro da tolerancia de 48 horas', () => {
    const limite = new Date(agora.getTime() + MAX_FUTURE_SKEW_MS);

    expect(() => assertPlausibleStartedAt(limite, agora, 'run-1')).not.toThrow();
  });

  it('recusa data absurda com erro explicito, sem ajustar para caber na particao', () => {
    const absurdo = new Date(agora.getTime() + MAX_FUTURE_SKEW_MS + 60_000);

    expect(() => assertPlausibleStartedAt(absurdo, agora, 'run-1')).toThrow(ClockSkewError);

    try {
      assertPlausibleStartedAt(absurdo, agora, 'run-1');
      expect.unreachable('deveria ter lancado');
    } catch (error) {
      expect(error).toBeInstanceOf(ClockSkewError);
      expect((error as ClockSkewError).startedAt.toISOString()).toBe(absurdo.toISOString());
      expect((error as ClockSkewError).message).toContain('nao e processado');
    }
  });
});

describe('buildRunUpsert', () => {
  const priced: PricedUsage = {
    costUsd: '0.012500',
    costBrl: '0.068750',
    fxRate: '5.500000',
    fxRateDate: '2026-07-20',
    fxSource: 'exact',
    pricingSource: 'catalog',
    lines: [],
    unpricedModels: [],
  };

  function montar(event: CanonicalEvent, pricedUsage: PricedUsage | null = priced) {
    const run = runRefOf(event)!;

    return buildRunUpsert({
      tenantId: TENANT,
      agentId: AGENT,
      event,
      run,
      startedAt: deriveStartedAt(run, event.ts),
      priced: pricedUsage,
    });
  }

  it('congela custo, cambio e origem do preco na linha do run', () => {
    const upsert = montar(runFinished({ started_at: '2026-07-20T11:00:00.000Z' }));

    expect(upsert.costUsd).toBe('0.012500');
    expect(upsert.costBrl).toBe('0.068750');
    expect(upsert.fxRate).toBe('5.500000');
    expect(upsert.fxRateDate).toBe('2026-07-20');
    expect(upsert.pricingSource).toBe('catalog');
  });

  it('deixa custo nulo, e nao zero, quando o evento nao reporta consumo', () => {
    const upsert = montar(runFinished({}), null);

    expect(upsert.costUsd).toBeNull();
    expect(upsert.costBrl).toBeNull();
    expect(upsert.pricingSource).toBeNull();
    expect(upsert.tokensIn).toBeNull();
    expect(upsert.tokensOut).toBeNull();
    expect(upsert.tokensCached).toBeNull();
  });

  it('soma os tokens de todas as linhas de usage', () => {
    const event = evento({
      type: 'run.finished',
      run: { id: 'run-1' },
      usage: [
        { provider: 'openai', model: 'gpt-4o', tokens_in: 100, tokens_out: 20, tokens_cached: 40 },
        { provider: 'openai', model: 'gpt-4o-mini', tokens_in: 10, tokens_out: 5 },
      ],
    });

    const upsert = montar(event);

    expect(upsert.tokensIn).toBe(110);
    expect(upsert.tokensOut).toBe(25);
    expect(upsert.tokensCached).toBe(40);
  });

  it('distingue usage ausente de usage vazio', () => {
    expect(usageOfEvent(runFinished({}))).toBeNull();
    expect(usageOfEvent(evento({ type: 'run.finished', run: { id: 'run-1' }, usage: [] }))).toEqual(
      [],
    );
  });

  it('resolve o status pelo tipo do evento quando a origem nao informa', () => {
    expect(montar(runFinished({})).status).toBe('success');
    expect(montar(evento({ type: 'run.failed', run: { id: 'run-1' } })).status).toBe('error');
    expect(
      montar(
        evento({
          type: 'run.started',
          run: { id: 'run-1', started_at: '2026-07-20T11:00:00.000Z' },
        }),
      ).status,
    ).toBe('running');
  });

  it('respeita o status que a origem informa', () => {
    expect(montar(runFinished({ status: 'timeout' })).status).toBe('timeout');
  });

  it('deriva a duracao a partir do par inicio e fim', () => {
    const upsert = montar(
      runFinished({ started_at: '2026-07-20T11:00:00.000Z', ended_at: '2026-07-20T11:00:30.000Z' }),
    );

    expect(upsert.durationMs).toBe(30_000);
  });

  it('deriva o fim a partir do inicio e da duracao', () => {
    const upsert = montar(
      runFinished({ started_at: '2026-07-20T11:00:00.000Z', duration_ms: 1_500 }),
    );

    expect(upsert.endedAt?.toISOString()).toBe('2026-07-20T11:00:01.500Z');
  });

  it('nao inventa duracao negativa quando o fim e anterior ao inicio', () => {
    const upsert = montar(
      runFinished({ started_at: '2026-07-20T11:00:00.000Z', ended_at: '2026-07-20T10:59:00.000Z' }),
    );

    expect(upsert.durationMs).toBeNull();
  });

  it('leva o erro do evento run.failed para as colunas de erro', () => {
    const upsert = montar(
      evento({
        type: 'run.failed',
        run: { id: 'run-1' },
        error: { code: 'timeout', message: 'a ferramenta nao respondeu' },
      }),
    );

    expect(upsert.errorCode).toBe('timeout');
    expect(upsert.errorMessage).toBe('a ferramenta nao respondeu');
  });

  it('guarda a metrica de negocio em metadata, que e o unico conteudo do metric.custom', () => {
    const upsert = montar(
      evento({
        type: 'metric.custom',
        run: { id: 'run-1' },
        metadata: { origem: 'crm' },
        business: { leads_qualificados: 3 },
      }),
      null,
    );

    expect(upsert.metadata).toEqual({ origem: 'crm', business: { leads_qualificados: 3 } });
  });

  it('mantem o eventAt como ancora da janela de busca do run', () => {
    const upsert = montar(runFinished({ started_at: '2026-07-19T08:00:00.000Z' }));

    expect(upsert.eventAt.toISOString()).toBe('2026-07-20T12:00:00.000Z');
    expect(upsert.startedAt?.toISOString()).toBe('2026-07-19T08:00:00.000Z');
  });
});

describe('buildSpans', () => {
  const runStartedAt = new Date('2026-07-20T11:00:00.000Z');

  it('herda o started_at do run no passo que nao informa o proprio', () => {
    const event = evento({
      type: 'run.finished',
      run: { id: 'run-1' },
      steps: [{ type: 'llm', name: 'resposta' }],
    });

    const [span] = buildSpans({ event, runStartedAt, priceStep: () => null });

    expect(span?.startedAt.toISOString()).toBe(runStartedAt.toISOString());
  });

  it('usa a ordem de chegada como seq quando a origem nao numera', () => {
    const event = evento({
      type: 'run.finished',
      run: { id: 'run-1' },
      steps: [
        { type: 'tool', name: 'busca' },
        { type: 'llm', name: 'resposta', seq: 7 },
      ],
    });

    const spans = buildSpans({ event, runStartedAt, priceStep: () => null });

    expect(spans.map((span) => span.seq)).toEqual([0, 7]);
  });

  it('prefere o custo que o passo declara e so entao pergunta ao catalogo', () => {
    const event = evento({
      type: 'run.finished',
      run: { id: 'run-1' },
      steps: [
        { type: 'llm', name: 'com custo', cost_usd: '0.004000' },
        { type: 'llm', name: 'sem custo', provider: 'openai', model: 'gpt-4o' },
      ],
    });

    const spans = buildSpans({ event, runStartedAt, priceStep: () => '0.001000' });

    expect(spans.map((span) => span.costUsd)).toEqual(['0.004000', '0.001000']);
  });

  it('inclui o passo unico de um step.completed', () => {
    const event = evento({
      type: 'step.completed',
      run: { id: 'run-1' },
      step: { type: 'http', name: 'webhook', seq: 2 },
    });

    const spans = buildSpans({ event, runStartedAt, priceStep: () => null });

    expect(spans).toHaveLength(1);
    expect(spans[0]?.name).toBe('webhook');
  });
});
