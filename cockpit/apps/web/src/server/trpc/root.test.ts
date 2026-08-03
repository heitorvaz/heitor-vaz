import { describe, expect, it } from 'vitest';
import { createCaller } from './root';

const caller = createCaller({ headers: new Headers(), tenant: null });

describe('appRouter', () => {
  it('responde no health.ping com o nome resolvido pela marca', async () => {
    await expect(caller.health.ping()).resolves.toEqual({
      status: 'ok',
      appName: expect.any(String),
    });
  });
});
