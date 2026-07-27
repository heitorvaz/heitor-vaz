import { describe, expect, it } from 'vitest';
import { QUEUE_NAMES, QUEUE_PREFIX, redisConnection } from './queues';

describe('nomes de fila', () => {
  it('usa o identificador tecnico interno como namespace, sem marca', () => {
    expect(QUEUE_PREFIX).toBe('cockpit');
  });

  it('nao coloca `:` no nome da fila, que o BullMQ recusa', () => {
    for (const name of Object.values(QUEUE_NAMES)) {
      expect(name).not.toContain(':');
    }
  });
});

describe('redisConnection', () => {
  it('desliga o limite de retry, exigencia do BullMQ', () => {
    expect(redisConnection({ REDIS_URL: 'redis://localhost:6379' })).toEqual({
      url: 'redis://localhost:6379',
      maxRetriesPerRequest: null,
    });
  });

  it('falha quando REDIS_URL esta ausente', () => {
    expect(() => redisConnection({})).toThrow(/REDIS_URL nao esta definida/);
  });
});
