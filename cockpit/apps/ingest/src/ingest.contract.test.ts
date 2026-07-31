import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REPLAY_WINDOW_MS, signPayload } from './auth/signature';
import { MAX_BATCH_SIZE } from './routes/events';
import { canonicalEvent, createHarness, databaseReady, type Harness } from './testing/harness';

/**
 * Testes de contrato do PR 4.
 *
 * Rodam contra o Postgres de verdade, porque idempotencia e garantia do banco, nao da
 * aplicacao. Sem banco de pe a suite e pulada com aviso explicito.
 */

const temBanco = await databaseReady();
const suite = temBanco ? describe : describe.skip;

let harness: Harness | undefined;

beforeAll(async () => {
  if (temBanco) {
    harness = await createHarness();
  }
});

afterAll(async () => {
  await harness?.close();
});

suite('autenticacao e assinatura', () => {
  it('aceita requisicao bem formada e assinada', async () => {
    const res = await harness!.post(canonicalEvent());

    expect(res.status).toBe(202);
    await expect(res.json()).resolves.toMatchObject({ accepted: 1, rejected: 0 });
  });

  it('assinatura invalida retorna 401', async () => {
    const res = await harness!.post(canonicalEvent(), { signature: 'a'.repeat(64) });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: 'signature_mismatch' });
  });

  it('corpo adulterado depois de assinado retorna 401', async () => {
    const event = canonicalEvent();
    const adulterado = JSON.stringify({ ...event, agent: { key: 'outro', platform: 'n8n' } });

    const res = await harness!.post(event, { rawBodyOverride: adulterado });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: 'signature_mismatch' });
  });

  it('sem Authorization retorna 401', async () => {
    const res = await harness!.post(canonicalEvent(), { authorization: null });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: 'missing_authorization' });
  });

  it('chave desconhecida retorna 401', async () => {
    const res = await harness!.post(canonicalEvent(), { secret: 'sk_test_naoexiste123456789' });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: 'unknown_key' });
  });

  it('chave sem prefixo reconhecido retorna 401', async () => {
    const res = await harness!.post(canonicalEvent(), { secret: 'token-qualquer' });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: 'malformed_key' });
  });

  it('sem assinatura retorna 401', async () => {
    const res = await harness!.post(canonicalEvent(), { omitSignature: true });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: 'missing_signature' });
  });

  it('sem timestamp retorna 401', async () => {
    const res = await harness!.post(canonicalEvent(), { omitTimestamp: true });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: 'missing_timestamp' });
  });
});

suite('janela de replay de 5 minutos', () => {
  it('recusa requisicao capturada e reenviada depois da janela', async () => {
    const event = canonicalEvent();
    const antigo = String(Date.now() - REPLAY_WINDOW_MS - 1_000);

    const res = await harness!.post(event, {
      timestamp: antigo,
      signature: signPayload(harness!.secret, antigo, JSON.stringify(event)),
    });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: 'timestamp_outside_window' });
  });

  it('aceita dentro da janela', async () => {
    const event = canonicalEvent();
    const recente = String(Date.now() - 60_000);

    const res = await harness!.post(event, {
      timestamp: recente,
      signature: signPayload(harness!.secret, recente, JSON.stringify(event)),
    });

    expect(res.status).toBe(202);
  });

  it('recusa timestamp adiantado demais', async () => {
    const event = canonicalEvent();
    const futuro = String(Date.now() + REPLAY_WINDOW_MS + 60_000);

    const res = await harness!.post(event, {
      timestamp: futuro,
      signature: signPayload(harness!.secret, futuro, JSON.stringify(event)),
    });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: 'timestamp_outside_window' });
  });
});

suite('idempotencia', () => {
  it('evento duplicado retorna 202 sem duplicar nem reenfileirar', async () => {
    const event = canonicalEvent();
    const antes = harness!.queue.published.length;

    const primeira = await harness!.post(event);
    const segunda = await harness!.post(event);

    expect(primeira.status).toBe(202);
    expect(segunda.status).toBe(202);

    await expect(primeira.json()).resolves.toMatchObject({ accepted: 1, duplicates: 0 });
    await expect(segunda.json()).resolves.toMatchObject({ accepted: 0, duplicates: 1 });

    // O segundo POST nao gera job novo.
    expect(harness!.queue.published.length).toBe(antes + 1);

    const linhas = await harness!.sql<{ total: string }[]>`
      SELECT count(*)::text AS total FROM events_raw
      WHERE connection_id = ${harness!.connectionId} AND external_event_id = ${event['event_id'] as string}
    `;

    expect(linhas[0]?.total).toBe('1');
  });

  it('lote com o mesmo evento repetido internamente grava apenas uma vez', async () => {
    const event = canonicalEvent();
    const res = await harness!.post([event, event]);

    expect(res.status).toBe(202);

    const linhas = await harness!.sql<{ total: string }[]>`
      SELECT count(*)::text AS total FROM events_raw
      WHERE connection_id = ${harness!.connectionId} AND external_event_id = ${event['event_id'] as string}
    `;

    expect(linhas[0]?.total).toBe('1');
  });
});

suite('lote', () => {
  it('lote parcialmente invalido retorna 207 com detalhe por item', async () => {
    const valido = canonicalEvent();
    const invalido = { ...canonicalEvent(), agent: { key: 'x', platform: 'zapier' } };

    const res = await harness!.post([valido, invalido]);

    expect(res.status).toBe(207);

    const body = (await res.json()) as {
      accepted: number;
      rejected: number;
      results: { index: number; status: string; issues?: { path: string }[] }[];
    };

    expect(body).toMatchObject({ accepted: 1, rejected: 1 });
    expect(body.results[0]).toMatchObject({ index: 0, status: 'accepted' });
    expect(body.results[1]).toMatchObject({ index: 1, status: 'rejected' });
    expect(body.results[1]?.issues?.[0]?.path).toBe('agent.platform');
  });

  it('o item valido do lote parcial e realmente enfileirado', async () => {
    const antes = harness!.queue.published.length;
    const valido = canonicalEvent();

    await harness!.post([valido, { event_id: 'so-isso' }]);

    expect(harness!.queue.published.length).toBe(antes + 1);
  });

  it('aceita o envelope com events', async () => {
    const res = await harness!.post({ events: [canonicalEvent(), canonicalEvent()] });

    expect(res.status).toBe(202);
    await expect(res.json()).resolves.toMatchObject({ accepted: 2 });
  });

  it(`recusa lote acima de ${MAX_BATCH_SIZE} eventos com 413`, async () => {
    const lote = Array.from({ length: MAX_BATCH_SIZE + 1 }, () => canonicalEvent());
    const res = await harness!.post(lote);

    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toMatchObject({ error: 'batch_too_large' });
  });

  it('aceita exatamente 500 eventos', async () => {
    const lote = Array.from({ length: MAX_BATCH_SIZE }, () => canonicalEvent());
    const res = await harness!.post(lote);

    expect(res.status).toBe(202);
    await expect(res.json()).resolves.toMatchObject({ accepted: MAX_BATCH_SIZE });
  });
});

suite('auto provisionamento de agente', () => {
  it('agent.key desconhecido cria o agente em discovered', async () => {
    const agentKey = `novo-${Date.now()}`;

    await harness!.post(canonicalEvent({ agentKey }));

    const linhas = await harness!.sql<{ status: string; connection_id: string }[]>`
      SELECT status, connection_id FROM agents
      WHERE tenant_id = ${harness!.tenantId} AND key = ${agentKey}
    `;

    expect(linhas[0]).toMatchObject({
      status: 'discovered',
      connection_id: harness!.connectionId,
    });
  });

  it('reenviar para o mesmo agente nao duplica e avanca o last_seen_at', async () => {
    const agentKey = `repetido-${Date.now()}`;

    await harness!.post(canonicalEvent({ agentKey }));
    const primeiro = await harness!.sql<{ last_seen_at: Date }[]>`
      SELECT last_seen_at FROM agents WHERE tenant_id = ${harness!.tenantId} AND key = ${agentKey}
    `;

    await new Promise((resolve) => setTimeout(resolve, 15));
    await harness!.post(canonicalEvent({ agentKey }));

    const depois = await harness!.sql<{ total: string; last_seen_at: Date }[]>`
      SELECT count(*)::text AS total, max(last_seen_at) AS last_seen_at FROM agents
      WHERE tenant_id = ${harness!.tenantId} AND key = ${agentKey}
    `;

    expect(depois[0]?.total).toBe('1');
    expect(depois[0]!.last_seen_at.getTime()).toBeGreaterThan(primeiro[0]!.last_seen_at.getTime());
  });
});

suite('nenhum payload bruto em coluna do Postgres', () => {
  it('events_raw guarda apenas referencia, e ela nasce nula', async () => {
    const event = canonicalEvent();
    await harness!.post(event);

    const linhas = await harness!.sql<
      { payload_ref: string | null; signature_ok: boolean; event_type: string }[]
    >`
      SELECT payload_ref, signature_ok, event_type FROM events_raw
      WHERE connection_id = ${harness!.connectionId} AND external_event_id = ${event['event_id'] as string}
    `;

    expect(linhas[0]).toMatchObject({
      payload_ref: null,
      signature_ok: true,
      event_type: 'run.finished',
    });
  });

  it('nenhuma coluna de texto de events_raw contem o conteudo do payload', async () => {
    const marcador = `segredo-${Date.now()}`;
    const event = { ...canonicalEvent(), payload: { input: marcador, output: marcador } };

    await harness!.post(event);

    const vazamentos = await harness!.sql<{ total: string }[]>`
      SELECT count(*)::text AS total FROM events_raw
      WHERE tenant_id = ${harness!.tenantId}
        AND (
          external_event_id LIKE ${'%' + marcador + '%'}
          OR event_type LIKE ${'%' + marcador + '%'}
          OR agent_key LIKE ${'%' + marcador + '%'}
          OR coalesce(payload_ref, '') LIKE ${'%' + marcador + '%'}
          OR coalesce(error, '') LIKE ${'%' + marcador + '%'}
        )
    `;

    expect(vazamentos[0]?.total).toBe('0');
  });

  it('o payload viaja no job da fila, que e quem leva ao object storage no PR 5', async () => {
    const antes = harness!.queue.published.length;
    const event = canonicalEvent();

    await harness!.post(event);

    const job = harness!.queue.published[antes];

    expect(job).toMatchObject({ tenantId: harness!.tenantId });
    expect((job?.event as { payload: unknown }).payload).toEqual({ input: 'oi', output: 'ola' });
  });
});

suite('rate limit', () => {
  it('excede a cota e responde 429 com Retry-After', async () => {
    const limitado = await createHarness({ rateLimit: { limit: 2, windowMs: 60_000 } });

    try {
      expect((await limitado.post(canonicalEvent())).status).toBe(202);
      expect((await limitado.post(canonicalEvent())).status).toBe(202);

      const terceira = await limitado.post(canonicalEvent());

      expect(terceira.status).toBe(429);
      expect(terceira.headers.get('retry-after')).toBeTruthy();
      await expect(terceira.json()).resolves.toMatchObject({ error: 'rate_limited' });
    } finally {
      await limitado.close();
    }
  });
});

suite('isolamento entre tenants', () => {
  it('a chave de um tenant nunca grava evento no outro', async () => {
    const outro = await createHarness();

    try {
      const event = canonicalEvent();
      await outro.post(event);

      // O evento foi gravado no tenant da chave usada, e nao no do primeiro harness.
      const noOutro = await harness!.sql<{ tenant_id: string }[]>`
        SELECT tenant_id FROM events_raw WHERE external_event_id = ${event['event_id'] as string}
      `;

      expect(noOutro).toHaveLength(1);
      expect(noOutro[0]?.tenant_id).toBe(outro.tenantId);
      expect(noOutro[0]?.tenant_id).not.toBe(harness!.tenantId);
    } finally {
      await outro.close();
    }
  });

  it('a mesma chave de idempotencia em conexoes diferentes nao colide', async () => {
    const outro = await createHarness();

    try {
      const event = canonicalEvent({ event_id: `evt_compartilhado_${Date.now()}` });

      expect((await harness!.post(event)).status).toBe(202);
      expect((await outro.post(event)).status).toBe(202);

      const linhas = await harness!.sql<{ total: string }[]>`
        SELECT count(*)::text AS total FROM events_raw
        WHERE external_event_id = ${event['event_id'] as string}
      `;

      // Duas linhas, uma por connection: a unicidade e por (connection_id, event_id).
      expect(linhas[0]?.total).toBe('2');
    } finally {
      await outro.close();
    }
  });
});

suite('documento OpenAPI', () => {
  it('e gerado a partir dos schemas Zod', async () => {
    const res = await harness!.app.request('/openapi.json');
    const doc = (await res.json()) as {
      paths: Record<string, unknown>;
      components: { schemas: Record<string, unknown> };
    };

    expect(res.status).toBe(200);
    expect(doc.paths['/v1/ingest/events']).toBeDefined();
    expect(Object.keys(doc.components.schemas)).toContain('IngestAccepted');
  });
});
