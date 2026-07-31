import { describe, expect, it } from 'vitest';
import {
  deriveHmacSecret,
  detectEnvironment,
  generateIngestKey,
  keyPrefixOf,
  safeEqualHex,
  verifyKeyHash,
} from './key';
import { VerifiedKeyCache } from './verified-key-cache';

describe('generateIngestKey', () => {
  it('gera chave com prefixo sem marca', async () => {
    const live = await generateIngestKey('live');
    const test = await generateIngestKey('test');

    expect(live.secret.startsWith('sk_live_')).toBe(true);
    expect(test.secret.startsWith('sk_test_')).toBe(true);
  });

  it('nao devolve a chave dentro do hash', async () => {
    const key = await generateIngestKey();

    expect(key.keyHash).not.toContain(key.secret);
    expect(key.keyHash.startsWith('$argon2id$')).toBe(true);
  });

  it('gera chaves distintas a cada chamada', async () => {
    const [a, b] = await Promise.all([generateIngestKey(), generateIngestKey()]);

    expect(a.secret).not.toBe(b.secret);
  });

  it('o hash confere com a chave e recusa qualquer outra', async () => {
    const key = await generateIngestKey();

    await expect(verifyKeyHash(key.keyHash, key.secret)).resolves.toBe(true);
    await expect(verifyKeyHash(key.keyHash, `${key.secret}x`)).resolves.toBe(false);
  });
});

describe('keyPrefixOf', () => {
  it('mantem o prefixo mais oito caracteres', () => {
    expect(keyPrefixOf('sk_live_abcdefghijklmnop')).toBe('sk_live_abcdefgh');
  });

  it('devolve vazio para chave sem prefixo reconhecido', () => {
    expect(keyPrefixOf('token-qualquer')).toBe('');
  });

  it('e estavel para a mesma chave', async () => {
    const key = await generateIngestKey();

    expect(keyPrefixOf(key.secret)).toBe(key.keyPrefix);
  });
});

describe('detectEnvironment', () => {
  it.each([
    ['sk_live_abc', 'live'],
    ['sk_test_abc', 'test'],
    ['outro_abc', null],
    ['', null],
  ])('%s -> %s', (secret, esperado) => {
    expect(detectEnvironment(secret)).toBe(esperado);
  });
});

describe('deriveHmacSecret', () => {
  it('e deterministico para a mesma chave', () => {
    const a = deriveHmacSecret('sk_test_1');
    const b = deriveHmacSecret('sk_test_1');

    expect(a.equals(b)).toBe(true);
  });

  it('difere entre chaves', () => {
    expect(deriveHmacSecret('sk_test_1').equals(deriveHmacSecret('sk_test_2'))).toBe(false);
  });

  it('nao e a propria chave', () => {
    expect(deriveHmacSecret('sk_test_1').toString('utf8')).not.toBe('sk_test_1');
  });
});

describe('safeEqualHex', () => {
  it.each([
    ['ab12', 'ab12', true],
    ['ab12', 'ab13', false],
    ['ab12', 'ab1234', false],
    ['', '', false],
  ])('%s vs %s -> %s', (a, b, esperado) => {
    expect(safeEqualHex(a, b)).toBe(esperado);
  });
});

describe('VerifiedKeyCache', () => {
  it('so paga Argon2 uma vez para o mesmo par de chave e hash', async () => {
    const key = await generateIngestKey();
    const cache = new VerifiedKeyCache();

    const inicioFrio = performance.now();
    await cache.verify(key.keyHash, key.secret);
    const frio = performance.now() - inicioFrio;

    const inicioQuente = performance.now();
    const resultado = await cache.verify(key.keyHash, key.secret);
    const quente = performance.now() - inicioQuente;

    expect(resultado).toBe(true);
    expect(quente).toBeLessThan(frio);
  });

  it('cacheia tambem a recusa, para nao virar vetor de exaustao de CPU', async () => {
    const key = await generateIngestKey();
    const cache = new VerifiedKeyCache();

    expect(await cache.verify(key.keyHash, 'sk_test_errada')).toBe(false);
    expect(await cache.verify(key.keyHash, 'sk_test_errada')).toBe(false);
    expect(cache.size).toBe(1);
  });

  it('rotacionar o hash invalida a entrada sozinho', async () => {
    const antiga = await generateIngestKey();
    const nova = await generateIngestKey();
    const cache = new VerifiedKeyCache();

    expect(await cache.verify(antiga.keyHash, antiga.secret)).toBe(true);
    // A chave antiga nao vale contra o hash novo, mesmo com o cache quente.
    expect(await cache.verify(nova.keyHash, antiga.secret)).toBe(false);
  });

  it('expira pelo TTL', async () => {
    const key = await generateIngestKey();
    let agora = 0;
    const cache = new VerifiedKeyCache({ ttlMs: 1_000, now: () => agora });

    await cache.verify(key.keyHash, key.secret);
    agora = 2_000;

    // Depois do TTL a entrada e recalculada, entao o tamanho nao cresce sem limite.
    expect(await cache.verify(key.keyHash, key.secret)).toBe(true);
    expect(cache.size).toBe(1);
  });

  it('respeita o teto de entradas', async () => {
    const cache = new VerifiedKeyCache({ maxEntries: 2 });
    const chaves = await Promise.all([
      generateIngestKey(),
      generateIngestKey(),
      generateIngestKey(),
    ]);

    for (const key of chaves) {
      await cache.verify(key.keyHash, key.secret);
    }

    expect(cache.size).toBeLessThanOrEqual(2);
  });
});
