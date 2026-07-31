import { randomUUID } from 'node:crypto';
import postgres, { type Sql } from 'postgres';
import { createIngestKey, withServiceRole } from '@cockpit/db';
import { createApp } from '../app';
import { generateIngestKey } from '../auth/key';
import { signPayload, SIGNATURE_HEADER, TIMESTAMP_HEADER } from '../auth/signature';
import { createKeyCache, type IngestDeps } from '../deps';
import { createPayloadModeCache, type PayloadModeCacheOptions } from '../payload-mode';
import { createInMemoryQueuePublisher } from '../queue';
import { createInMemoryRateLimiter, type RateLimitOptions } from '../rate-limit';

/**
 * Apoio dos testes de contrato.
 *
 * Postgres e de verdade, porque idempotencia e uma garantia do banco e nao se prova
 * com dublê. Fila e rate limit ficam em memoria: ali o que interessa e o que o ingest
 * publicou, e a suite inspeciona isso diretamente.
 */

export async function databaseReady(): Promise<boolean> {
  const url = process.env['DATABASE_URL'];

  if (url === undefined || url.trim() === '') {
    warn('DATABASE_URL nao esta definida');
    return false;
  }

  const sql = postgres(url, { max: 1, connect_timeout: 3, onnotice: () => {} });

  try {
    const rows = await sql<{ ready: boolean }[]>`
      SELECT to_regclass('public.ingest_keys') IS NOT NULL AS ready
    `;

    if (rows[0]?.ready !== true) {
      warn('o banco existe mas nao esta migrado, rode pnpm db:reset');
      return false;
    }

    return true;
  } catch (error) {
    warn(error instanceof Error ? error.message : String(error));
    return false;
  } finally {
    await sql.end({ timeout: 1 });
  }
}

function warn(motivo: string): void {
  console.warn(
    `\n[contrato] Suite pulada: ${motivo}.\n` +
      '[contrato] Rode "pnpm infra:up && pnpm db:reset" para exercitar a ingestao de verdade.\n',
  );
}

export interface Harness {
  readonly app: ReturnType<typeof createApp>;
  readonly deps: IngestDeps;
  readonly sql: Sql;
  readonly queue: ReturnType<typeof createInMemoryQueuePublisher>;
  readonly tenantId: string;
  readonly connectionId: string;
  readonly secret: string;
  /** Monta a requisicao ja assinada. */
  post(body: unknown, options?: PostOptions): Promise<Response>;
  close(): Promise<void>;
}

export interface PostOptions {
  readonly secret?: string;
  readonly signature?: string;
  readonly timestamp?: string;
  readonly omitSignature?: boolean;
  readonly omitTimestamp?: boolean;
  readonly authorization?: string | null;
  /** Corpo cru, para simular adulteracao depois de assinar. */
  readonly rawBodyOverride?: string;
}

export interface HarnessOptions {
  readonly rateLimit?: RateLimitOptions;
  readonly now?: () => number;
  /** `tenants.settings` bruto, para exercitar tambem valor invalido de `payload_mode`. */
  readonly settings?: Record<string, string | number | boolean | null>;
  readonly payloadModeCache?: PayloadModeCacheOptions;
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const sql = postgres(process.env['DATABASE_URL']!, { max: 4, onnotice: () => {} });

  const tenantId = randomUUID();
  const connectionId = randomUUID();
  const slug = `t-${tenantId.slice(0, 8)}`;

  await sql`
    INSERT INTO tenants (id, slug, name, settings)
    VALUES (${tenantId}, ${slug}, ${slug}, ${sql.json(options.settings ?? {})})
  `;
  await sql`
    INSERT INTO connections (id, tenant_id, connector_type, name, status)
    VALUES (${connectionId}, ${tenantId}, 'http', 'HTTP generico', 'active')
  `;

  const key = await generateIngestKey('test');

  await withServiceRole(sql, (tx) =>
    createIngestKey(tx, {
      tenantId,
      connectionId,
      keyPrefix: key.keyPrefix,
      keyHash: key.keyHash,
    }),
  );

  const queue = createInMemoryQueuePublisher();
  const deps: IngestDeps = {
    sql,
    queue,
    rateLimiter: createInMemoryRateLimiter(options.rateLimit),
    keyCache: createKeyCache(),
    payloadModeCache: createPayloadModeCache(options.payloadModeCache),
    ...(options.now !== undefined ? { now: options.now } : {}),
  };

  const app = createApp(deps);

  return {
    app,
    deps,
    sql,
    queue,
    tenantId,
    connectionId,
    secret: key.secret,

    post(body: unknown, postOptions: PostOptions = {}): Promise<Response> {
      const secret = postOptions.secret ?? key.secret;
      const rawBody = postOptions.rawBodyOverride ?? JSON.stringify(body);
      const timestamp = postOptions.timestamp ?? String(options.now?.() ?? Date.now());

      const headers: Record<string, string> = { 'content-type': 'application/json' };

      if (postOptions.authorization !== null) {
        headers['authorization'] = postOptions.authorization ?? `Bearer ${secret}`;
      }

      if (postOptions.omitTimestamp !== true) {
        headers[TIMESTAMP_HEADER] = timestamp;
      }

      if (postOptions.omitSignature !== true) {
        headers[SIGNATURE_HEADER] =
          postOptions.signature ?? signPayload(secret, timestamp, JSON.stringify(body));
      }

      return Promise.resolve(
        app.request('/v1/ingest/events', { method: 'POST', headers, body: rawBody }),
      );
    },

    async close(): Promise<void> {
      await sql`DELETE FROM tenants WHERE id = ${tenantId}`;
      await sql.end({ timeout: 5 });
    },
  };
}

export function canonicalEvent(
  overrides: Partial<{
    event_id: string;
    type: string;
    agentKey: string;
    runId: string;
  }> = {},
): Record<string, unknown> {
  const eventId = overrides.event_id ?? `evt_${randomUUID()}`;

  return {
    event_id: eventId,
    type: overrides.type ?? 'run.finished',
    ts: new Date().toISOString(),
    agent: { key: overrides.agentKey ?? 'sdr-inbound', name: 'SDR Inbound', platform: 'n8n' },
    run: {
      id: overrides.runId ?? `exec_${eventId.slice(4, 12)}`,
      status: 'success',
      duration_ms: 9120,
    },
    usage: [
      {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        tokens_in: 2140,
        tokens_out: 380,
        tokens_cached: 1024,
      },
    ],
    payload: { input: 'oi', output: 'ola' },
  };
}
