import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { SECRET_PLACEHOLDER, Secret, redactSecrets } from './secret';

describe('Secret', () => {
  it('devolve o valor apenas por reveal', () => {
    const chave = new Secret('n8n_api_key_123', 'n8n.api_key');

    expect(chave.reveal()).toBe('n8n_api_key_123');
    expect(chave.label).toBe('n8n.api_key');
    expect(chave.length).toBe('n8n_api_key_123'.length);
  });

  it('nao vaza em interpolacao de template', () => {
    const chave = new Secret('n8n_api_key_123');

    expect(`Bearer ${chave}`).toBe(`Bearer ${SECRET_PLACEHOLDER}`);
  });

  it('nao vaza em JSON.stringify de um objeto que o contenha', () => {
    const config = { baseUrl: 'https://n8n.cliente.test', apiKey: new Secret('n8n_api_key_123') };

    expect(JSON.stringify(config)).not.toContain('n8n_api_key_123');
    expect(JSON.stringify(config)).toContain(SECRET_PLACEHOLDER);
  });

  it('nao vaza na inspecao do Node, que e o que console.log usa', () => {
    const config = { apiKey: new Secret('n8n_api_key_123') };

    expect(inspect(config)).not.toContain('n8n_api_key_123');
    expect(inspect(config, { depth: 5 })).toContain(SECRET_PLACEHOLDER);
  });
});

describe('redactSecrets', () => {
  it('troca toda ocorrencia do valor pelo rotulo', () => {
    const chave = new Secret('n8n_api_key_123');
    const mensagem =
      'GET https://n8n.cliente.test/api/v1/executions falhou ' +
      '(X-N8N-API-KEY: n8n_api_key_123, retry com n8n_api_key_123)';

    const limpo = redactSecrets(mensagem, [chave]);

    expect(limpo).not.toContain('n8n_api_key_123');
    expect(limpo.match(/\[secreto\]/g)).toHaveLength(2);
  });

  it('ignora segredo vazio em vez de casar em toda posicao', () => {
    expect(redactSecrets('mensagem', [new Secret('')])).toBe('mensagem');
  });

  it('devolve o texto intacto quando nada casa', () => {
    expect(redactSecrets('instancia fora do ar', [new Secret('abc')])).toBe('instancia fora do ar');
  });
});
