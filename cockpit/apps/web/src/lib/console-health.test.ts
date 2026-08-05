import { describe, expect, it } from 'vitest';
import { resolveTenantHealth, type TenantHealthSignals } from './console-health';

/**
 * A saude de um cliente no console e uma frase de acao, nao um selo.
 *
 * Os casos abaixo existem porque cada um deles pede uma acao diferente de quem esta
 * olhando a lista, e um score unico apagaria essa diferenca.
 */

function sinais(overrides: Partial<TenantHealthSignals> = {}): TenantHealthSignals {
  return {
    status: 'active',
    admins: 1,
    agents: 3,
    silentAgents: 0,
    runs: 500,
    runsError: 5,
    parsingErrors: 0,
    lastSeenAt: new Date('2026-08-05T10:00:00Z'),
    ...overrides,
  };
}

describe('saude do cliente no console', () => {
  it('cliente sem admin e o caso mais grave, acima ate de agente parado', () => {
    const saude = resolveTenantHealth(sinais({ admins: 0, silentAgents: 2 }));

    expect(saude.tone).toBe('critico');
    expect(saude.label).toBe('sem administrador');
  });

  it('cliente sem nenhum agente nao aparece como saudavel', () => {
    const saude = resolveTenantHealth(sinais({ agents: 0, lastSeenAt: null, runs: 0 }));

    expect(saude.tone).toBe('atencao');
    expect(saude.label).toBe('sem agente');
  });

  it('agente cadastrado que nunca executou e distinto de agente que parou', () => {
    const nunca = resolveTenantHealth(sinais({ lastSeenAt: null, runs: 0 }));
    const parou = resolveTenantHealth(sinais({ silentAgents: 1 }));

    expect(nunca.label).toBe('sem telemetria');
    expect(parou.label).toBe('1 agente em silencio');
    expect(parou.label).not.toBe(nunca.label);
  });

  it('taxa de erro so vira alerta com amostra suficiente', () => {
    // Duas execucoes, uma com erro, e 50% de falha. Numero verdadeiro, conclusao falsa.
    const amostraPequena = resolveTenantHealth(sinais({ runs: 2, runsError: 1 }));
    const amostraReal = resolveTenantHealth(sinais({ runs: 200, runsError: 40 }));

    expect(amostraPequena.tone).toBe('positivo');
    expect(amostraReal.label).toBe('erro acima do normal');
  });

  it('periodo sem execucao nao e erro, e tambem nao e operando', () => {
    const saude = resolveTenantHealth(sinais({ runs: 0, runsError: 0 }));

    expect(saude.tone).toBe('neutro');
    expect(saude.label).toBe('sem execucao no periodo');
  });

  it('cliente suspenso sai da avaliacao de operacao', () => {
    const saude = resolveTenantHealth(sinais({ status: 'suspended', admins: 0 }));

    expect(saude.label).toBe('suspenso');
    expect(saude.tone).toBe('neutro');
  });

  it('evento com erro de parsing aparece antes de o cliente ser dado como operando', () => {
    const saude = resolveTenantHealth(sinais({ parsingErrors: 3 }));

    expect(saude.label).toBe('evento com erro');
    expect(saude.detail).toContain('3 evento');
  });

  it('cliente reportando sem silencio e sem erro e o unico caso positivo', () => {
    expect(resolveTenantHealth(sinais()).tone).toBe('positivo');
  });
});
