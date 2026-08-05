import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INITIAL_LOOKBACK_HOURS,
  N8N_PULL_CONFIG_KEY,
  N8nPullConfigError,
  OVERLAP_MS,
  pollBoundary,
  readPullConfig,
  writeCursor,
} from './cursor';

const AGORA = new Date('2026-07-27T15:00:00.000Z');

describe('readPullConfig', () => {
  it('aceita a configuracao minima e completa o resto com default', () => {
    const config = readPullConfig({
      [N8N_PULL_CONFIG_KEY]: { base_url: 'https://n8n.cliente.test' },
    });

    expect(config.initial_lookback_hours).toBe(DEFAULT_INITIAL_LOOKBACK_HOURS);
    expect(config.cursor).toEqual({
      started_after: null,
      pending_cursor: null,
      high_water_mark: null,
    });
  });

  it('recusa configuracao sem base_url, com mensagem que aponta o campo', () => {
    expect(() => readPullConfig({ [N8N_PULL_CONFIG_KEY]: {} })).toThrow(N8nPullConfigError);
    expect(() => readPullConfig({ [N8N_PULL_CONFIG_KEY]: {} })).toThrow(/base_url/);
    // Conexao sem o bloco inteiro tambem falha, e nao cai num default inventado.
    expect(() => readPullConfig({})).toThrow(N8nPullConfigError);
  });

  it('recusa base_url que nao e URL em vez de tentar chamar assim mesmo', () => {
    expect(() => readPullConfig({ [N8N_PULL_CONFIG_KEY]: { base_url: 'n8n-do-cliente' } })).toThrow(
      N8nPullConfigError,
    );
  });
});

describe('writeCursor', () => {
  it('preserva as demais chaves de config', () => {
    const config = {
      outro_connector: { ativo: true },
      [N8N_PULL_CONFIG_KEY]: { base_url: 'https://n8n.cliente.test', page_size: 50 },
    };

    const atualizado = writeCursor(config, {
      started_after: '2026-07-27T14:50:00.000Z',
      pending_cursor: null,
      high_water_mark: null,
    });

    expect(atualizado['outro_connector']).toEqual({ ativo: true });
    expect(atualizado[N8N_PULL_CONFIG_KEY]).toMatchObject({
      base_url: 'https://n8n.cliente.test',
      page_size: 50,
      cursor: { started_after: '2026-07-27T14:50:00.000Z' },
    });
  });

  it('nao explode quando config ainda e nulo no banco', () => {
    const atualizado = writeCursor(null, {
      started_after: null,
      pending_cursor: 'c1',
      high_water_mark: null,
    });

    expect(atualizado[N8N_PULL_CONFIG_KEY]).toEqual({
      cursor: { started_after: null, pending_cursor: 'c1', high_water_mark: null },
    });
  });
});

describe('pollBoundary', () => {
  it('recua a folga de seguranca a partir da marca d agua', () => {
    const config = readPullConfig({
      [N8N_PULL_CONFIG_KEY]: {
        base_url: 'https://n8n.cliente.test',
        cursor: {
          started_after: '2026-07-27T14:50:00.000Z',
          pending_cursor: null,
          high_water_mark: null,
        },
      },
    });

    expect(pollBoundary(config, AGORA).toISOString()).toBe('2026-07-27T14:40:00.000Z');
    expect(OVERLAP_MS).toBe(600_000);
  });

  it('limita a primeira leitura em vez de puxar o historico inteiro da instancia', () => {
    const config = readPullConfig({
      [N8N_PULL_CONFIG_KEY]: { base_url: 'https://n8n.cliente.test', initial_lookback_hours: 6 },
    });

    expect(pollBoundary(config, AGORA).toISOString()).toBe('2026-07-27T09:00:00.000Z');
  });
});
