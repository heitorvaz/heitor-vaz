import { describe, expect, it } from 'vitest';
import { createApp } from './app';

describe('ingest app', () => {
  it('responde no health check', async () => {
    const res = await createApp().request('/health');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      status: 'ok',
      service: 'cockpit-ingest',
    });
  });

  it('devolve 404 em rota desconhecida', async () => {
    const res = await createApp().request('/rota-que-nao-existe');

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: 'not_found' });
  });
});
