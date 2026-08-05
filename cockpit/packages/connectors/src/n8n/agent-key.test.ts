import { describe, expect, it } from 'vitest';
import { N8N_AGENT_KEY_PREFIX, n8nAgentKey } from './agent-key';

describe('n8nAgentKey', () => {
  it('e estavel para o mesmo id de workflow', () => {
    expect(n8nAgentKey('vXhLstVdSVQ4bDdI')).toBe(n8nAgentKey('vXhLstVdSVQ4bDdI'));
  });

  it('cabe no formato aceito por agent.key', () => {
    const chave = n8nAgentKey('vXhLstVdSVQ4bDdI');

    expect(chave).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
    expect(chave.length).toBeLessThanOrEqual(120);
  });

  it('isola o espaco de nomes do connector', () => {
    expect(n8nAgentKey('vXhLstVdSVQ4bDdI').startsWith(N8N_AGENT_KEY_PREFIX)).toBe(true);
  });

  it('nao colide quando o id precisa de substituicao de caractere', () => {
    expect(n8nAgentKey('fluxo com espaco')).not.toBe(n8nAgentKey('fluxo/com/espaco'));
  });

  it('mantem a chave legivel quando basta minuscular', () => {
    expect(n8nAgentKey('ABCdef123')).toBe('n8n.abcdef123');
  });

  it('respeita o limite de tamanho mesmo com id gigante', () => {
    expect(n8nAgentKey('A'.repeat(400)).length).toBeLessThanOrEqual(120);
  });

  it('recusa id vazio em vez de juntar workflows numa chave generica', () => {
    expect(() => n8nAgentKey('   ')).toThrow(RangeError);
  });
});
