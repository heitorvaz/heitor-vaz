import { describe, expect, it, vi } from 'vitest';
import { applyModeToEvent, createPayloadModeCache } from './payload-mode';

describe('PayloadModeCache', () => {
  it('nao vai ao banco enquanto a entrada esta valida', async () => {
    const cache = createPayloadModeCache();
    const load = vi.fn().mockResolvedValue('none');

    expect(await cache.resolve('tenant-1', load)).toBe('none');
    expect(await cache.resolve('tenant-1', load)).toBe('none');

    expect(load).toHaveBeenCalledTimes(1);
  });

  it('rele depois do TTL, que e a unica invalidacao que existe aqui', async () => {
    let agora = 0;
    const cache = createPayloadModeCache({ ttlMs: 1_000, now: () => agora });
    const load = vi.fn().mockResolvedValueOnce('full').mockResolvedValueOnce('none');

    expect(await cache.resolve('tenant-1', load)).toBe('full');

    agora = 1_001;

    expect(await cache.resolve('tenant-1', load)).toBe('none');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('cada tenant tem a sua entrada', async () => {
    const cache = createPayloadModeCache();

    expect(await cache.resolve('tenant-1', () => Promise.resolve('full'))).toBe('full');
    expect(await cache.resolve('tenant-2', () => Promise.resolve('none'))).toBe('none');
    expect(cache.size).toBe(2);
  });

  it('descarta a entrada mais antiga ao encher', async () => {
    const cache = createPayloadModeCache({ maxEntries: 2 });

    await cache.resolve('a', () => Promise.resolve('full'));
    await cache.resolve('b', () => Promise.resolve('full'));
    await cache.resolve('c', () => Promise.resolve('full'));

    expect(cache.size).toBe(2);
  });
});

describe('applyModeToEvent', () => {
  const evento = {
    event_id: 'evt_1',
    type: 'run.finished',
    agent: { key: 'sdr', platform: 'n8n' },
    payload: { input: 'CPF 111.444.777-35' },
  };

  it('full devolve o mesmo evento', () => {
    expect(applyModeToEvent(evento, 'full')).toBe(evento);
  });

  it('masked reescreve so o payload', () => {
    expect(applyModeToEvent(evento, 'masked')).toEqual({
      ...evento,
      payload: { input: 'CPF ***.***.777-35' },
    });
  });

  it('none tira a chave payload', () => {
    const publicado = applyModeToEvent(evento, 'none') as Record<string, unknown>;

    expect('payload' in publicado).toBe(false);
    expect(publicado).toEqual({
      event_id: 'evt_1',
      type: 'run.finished',
      agent: { key: 'sdr', platform: 'n8n' },
    });
  });

  it('nao muta o evento recebido', () => {
    applyModeToEvent(evento, 'masked');

    expect(evento.payload.input).toBe('CPF 111.444.777-35');
  });

  it('evento sem payload nao ganha a chave', () => {
    const semPayload = { event_id: 'evt_2', type: 'run.started' };

    expect(applyModeToEvent(semPayload, 'masked')).toEqual(semPayload);
    expect(applyModeToEvent(semPayload, 'none')).toEqual(semPayload);
  });
});
