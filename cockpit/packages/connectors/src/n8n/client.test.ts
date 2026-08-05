import { describe, expect, it } from 'vitest';
import { SECRET_PLACEHOLDER, Secret } from '@cockpit/core';
import executionsPage1 from './fixtures/executions-page-1.json';
import { N8N_API_KEY_HEADER } from './api';
import { N8nRequestError, createN8nHttpClient } from './client';

const CHAVE = 'n8n_api_ZmFrZS1rZXktcGFyYS10ZXN0ZQ';

function cliente(handler: typeof globalThis.fetch) {
  return createN8nHttpClient({
    baseUrl: 'https://n8n.cliente.test/',
    apiKey: new Secret(CHAVE, 'n8n.api_key'),
    fetch: handler,
  });
}

describe('createN8nHttpClient', () => {
  it('chama a API publica com a chave no cabecalho e os parametros da spec', async () => {
    let capturada: URL | undefined;
    let cabecalhos: Record<string, string> = {};

    const n8n = cliente((input, init) => {
      capturada = input as URL;
      cabecalhos = (init?.headers ?? {}) as Record<string, string>;

      return Promise.resolve(new Response(JSON.stringify(executionsPage1), { status: 200 }));
    });

    const pagina = await n8n.listExecutions({ cursor: 'c1', limit: 50 });

    expect(capturada?.pathname).toBe('/api/v1/executions');
    expect(capturada?.searchParams.get('includeData')).toBe('true');
    expect(capturada?.searchParams.get('limit')).toBe('50');
    expect(capturada?.searchParams.get('cursor')).toBe('c1');
    expect(cabecalhos[N8N_API_KEY_HEADER]).toBe(CHAVE);
    expect(pagina.data).toHaveLength(2);
    expect(pagina.nextCursor).toBe('MTAwMjA=');
  });

  it('nao manda cursor na primeira pagina', async () => {
    let capturada: URL | undefined;

    const n8n = cliente((input) => {
      capturada = input as URL;

      return Promise.resolve(new Response('{"data":[],"nextCursor":null}', { status: 200 }));
    });

    await n8n.listExecutions({});

    expect(capturada?.searchParams.has('cursor')).toBe(false);
  });

  it('respeita o teto de itens por pagina da API', async () => {
    let capturada: URL | undefined;

    const n8n = cliente((input) => {
      capturada = input as URL;

      return Promise.resolve(new Response('{"data":[],"nextCursor":null}', { status: 200 }));
    });

    await n8n.listExecutions({ limit: 5_000 });

    expect(capturada?.searchParams.get('limit')).toBe('250');
  });

  it('explica o que fazer quando a chave e recusada', async () => {
    const n8n = cliente(() => Promise.resolve(new Response('', { status: 401 })));

    await expect(n8n.listExecutions({})).rejects.toMatchObject({
      name: 'N8nRequestError',
      status: 401,
    });
    await expect(n8n.listExecutions({})).rejects.toThrow(/Settings > n8n API/);
  });

  it('explica o que fazer quando a API publica nao responde no caminho esperado', async () => {
    const n8n = cliente(() => Promise.resolve(new Response('', { status: 404 })));

    await expect(n8n.listExecutions({})).rejects.toThrow(/API publica esta habilitada/);
  });

  it('recusa resposta que nao tem o envelope da API', async () => {
    const n8n = cliente(() => Promise.resolve(new Response('{"executions":[]}', { status: 200 })));

    await expect(n8n.listExecutions({})).rejects.toThrow(/envelope/);
  });

  it('nunca deixa a chave do cliente aparecer na mensagem de erro', async () => {
    const n8n = cliente(() =>
      Promise.reject(new Error(`connect ECONNREFUSED usando ${N8N_API_KEY_HEADER}: ${CHAVE}`)),
    );

    const erro = await n8n.listExecutions({}).catch((error: unknown) => error);

    expect(erro).toBeInstanceOf(N8nRequestError);
    expect((erro as Error).message).not.toContain(CHAVE);
    expect((erro as Error).message).toContain(SECRET_PLACEHOLDER);
  });
});
