import { describe, expect, it } from 'vitest';
import { DEFAULT_RATE_LIMIT, createInMemoryRateLimiter } from './rate-limit';

describe('createInMemoryRateLimiter', () => {
  it('libera dentro da cota e recusa ao passar', async () => {
    const limiter = createInMemoryRateLimiter({ limit: 3, windowMs: 60_000 });

    expect((await limiter.consume('k1')).allowed).toBe(true);
    expect((await limiter.consume('k1')).allowed).toBe(true);
    expect((await limiter.consume('k1')).allowed).toBe(true);
    expect((await limiter.consume('k1')).allowed).toBe(false);
  });

  it('conta por identificador, entao uma chave nao afeta a outra', async () => {
    const limiter = createInMemoryRateLimiter({ limit: 1, windowMs: 60_000 });

    expect((await limiter.consume('k1')).allowed).toBe(true);
    expect((await limiter.consume('k2')).allowed).toBe(true);
    expect((await limiter.consume('k1')).allowed).toBe(false);
  });

  it('desconta o custo informado, para lote pesar mais que evento unico', async () => {
    const limiter = createInMemoryRateLimiter({ limit: 10, windowMs: 60_000 });

    const resultado = await limiter.consume('k1', 7);

    expect(resultado).toMatchObject({ allowed: true, remaining: 3, limit: 10 });
  });

  it('nao deixa o restante ficar negativo', async () => {
    const limiter = createInMemoryRateLimiter({ limit: 2, windowMs: 60_000 });

    expect((await limiter.consume('k1', 10)).remaining).toBe(0);
  });

  it('informa em quantos segundos a janela vira', async () => {
    const limiter = createInMemoryRateLimiter({ limit: 1, windowMs: 60_000 });
    const resultado = await limiter.consume('k1');

    expect(resultado.retryAfterSeconds).toBeGreaterThan(0);
    expect(resultado.retryAfterSeconds).toBeLessThanOrEqual(60);
  });
});

describe('DEFAULT_RATE_LIMIT', () => {
  it('tem cota por minuto definida', () => {
    expect(DEFAULT_RATE_LIMIT).toEqual({ limit: 600, windowMs: 60_000 });
  });
});
