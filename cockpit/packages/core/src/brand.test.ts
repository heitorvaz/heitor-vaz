import { describe, expect, it } from 'vitest';
import { HTTP_HEADER_PREFIX, INGEST_KEY_PREFIXES, INTERNAL_ID, resolveBrand } from './brand';

describe('resolveBrand', () => {
  it('usa os defaults quando o ambiente esta vazio', () => {
    expect(resolveBrand({})).toEqual({
      appName: 'Cockpit',
      appDomain: 'localhost',
      appUrl: 'http://localhost:3000',
    });
  });

  it('prefere os valores do ambiente', () => {
    const brand = resolveBrand({
      NEXT_PUBLIC_APP_NAME: 'Painel do Cliente',
      APP_DOMAIN: 'exemplo.com.br',
      NEXT_PUBLIC_APP_URL: 'https://app.exemplo.com.br',
    });

    expect(brand).toEqual({
      appName: 'Painel do Cliente',
      appDomain: 'exemplo.com.br',
      appUrl: 'https://app.exemplo.com.br',
    });
  });

  it('trata string em branco como ausente', () => {
    expect(resolveBrand({ NEXT_PUBLIC_APP_NAME: '   ' }).appName).toBe('Cockpit');
  });
});

describe('constantes tecnicas', () => {
  it('mantem o identificador interno estavel', () => {
    expect(INTERNAL_ID).toBe('cockpit');
    expect(HTTP_HEADER_PREFIX).toBe('X-Cockpit-');
  });

  it('nao carrega marca no prefixo da chave de ingestao', () => {
    expect(INGEST_KEY_PREFIXES.live).toBe('sk_live_');
    expect(INGEST_KEY_PREFIXES.test).toBe('sk_test_');
  });
});
