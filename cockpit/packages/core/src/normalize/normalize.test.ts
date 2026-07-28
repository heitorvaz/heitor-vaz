import { describe, expect, it } from 'vitest';
import {
  NormalizationError,
  UnknownConnectorError,
  hasNormalizer,
  normalize,
  registerNormalizer,
  safeNormalize,
  unwrapBatch,
} from './index';

function event(id: string): Record<string, unknown> {
  return {
    event_id: id,
    type: 'run.finished',
    ts: '2026-07-27T14:03:11.220Z',
    agent: { key: 'sdr-inbound', platform: 'n8n' },
    run: { id: `exec_${id}`, status: 'success' },
  };
}

describe('unwrapBatch', () => {
  it.each([
    ['evento unico', event('a'), 1],
    ['array de eventos', [event('a'), event('b')], 2],
    ['envelope com events', { events: [event('a'), event('b'), event('c')] }, 3],
    ['array vazio', [], 0],
  ])('%s', (_nome, raw, esperado) => {
    expect(unwrapBatch(raw)).toHaveLength(esperado);
  });
});

describe('normalize com o conector http', () => {
  it('normaliza um evento unico', () => {
    const events = normalize(event('a'), 'http');

    expect(events).toHaveLength(1);
    expect(events[0]?.event_id).toBe('a');
  });

  it('normaliza um lote', () => {
    expect(normalize([event('a'), event('b')], 'http')).toHaveLength(2);
  });

  it('normaliza o envelope com events', () => {
    expect(normalize({ events: [event('a')] }, 'http')).toHaveLength(1);
  });

  it('lanca com detalhe por item quando algum evento e invalido', () => {
    const invalido = { ...event('b'), agent: { key: 'sdr-inbound', platform: 'zapier' } };

    try {
      normalize([event('a'), invalido], 'http');
      expect.unreachable('deveria ter lancado');
    } catch (error) {
      expect(error).toBeInstanceOf(NormalizationError);
      const normalizationError = error as NormalizationError;
      expect(normalizationError.message).toContain('1 de 2');
      expect(normalizationError.issues[0]?.index).toBe(1);
      expect(normalizationError.issues[0]?.path).toBe('agent.platform');
    }
  });

  it('nao descarta evento invalido em silencio', () => {
    expect(() => normalize([{ event_id: 'so-isso' }], 'http')).toThrow(NormalizationError);
  });

  it('lanca para conector sem normalizer registrado', () => {
    expect(() => normalize(event('a'), 'make')).toThrow(UnknownConnectorError);
  });
});

describe('safeNormalize', () => {
  it('devolve resultado item a item, para o ingest responder 207', () => {
    const invalido = { ...event('b'), run: { status: 'success' } };
    const results = safeNormalize([event('a'), invalido], 'http');

    expect(results[0]).toMatchObject({ ok: true, index: 0 });
    expect(results[1]).toMatchObject({ ok: false, index: 1 });
  });
});

describe('registro de normalizers', () => {
  it('http vem registrado de fabrica', () => {
    expect(hasNormalizer('http')).toBe(true);
    expect(hasNormalizer('n8n-pull')).toBe(false);
  });

  it('aceita registro de um conector novo sem tocar no normalize', () => {
    registerNormalizer('fake', () => [
      { ok: true, index: 0, event: normalize(event('z'), 'http')[0]! },
    ]);

    expect(normalize({ qualquer: 'coisa' }, 'fake')).toHaveLength(1);
  });
});
