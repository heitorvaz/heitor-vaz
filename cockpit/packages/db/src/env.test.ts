import { describe, expect, it } from 'vitest';
import { requireDatabaseUrl } from './env';

describe('requireDatabaseUrl', () => {
  it('devolve a URL quando ela esta definida', () => {
    const url = 'postgresql://cockpit:cockpit@localhost:5432/cockpit';
    expect(requireDatabaseUrl({ DATABASE_URL: url })).toBe(url);
  });

  it('falha quando DATABASE_URL esta ausente', () => {
    expect(() => requireDatabaseUrl({})).toThrow(/DATABASE_URL nao esta definida/);
  });

  it('falha quando DATABASE_URL esta em branco', () => {
    expect(() => requireDatabaseUrl({ DATABASE_URL: '  ' })).toThrow(/DATABASE_URL/);
  });
});
