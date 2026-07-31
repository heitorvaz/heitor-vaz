import { createRoute, z } from '@hono/zod-openapi';
import { canonicalEventSchema, safeNormalize, type PayloadMode } from '@cockpit/core';
import {
  findTenantPayloadMode,
  recordEvents,
  upsertAgents,
  withServiceRole,
  type RecordEventInput,
} from '@cockpit/db';
import type { IngestDeps } from '../deps';
import { authenticate } from '../auth/middleware';
import { SIGNATURE_HEADER, TIMESTAMP_HEADER } from '../auth/signature';
import { applyModeToEvent } from '../payload-mode';

/**
 * `POST /v1/ingest/events`, a porta 1 da ingestao (ARCHITECTURE.md secao 3).
 *
 * A regra que manda no desenho: 202 em menos de 100 ms, processamento sempre
 * assincrono (CLAUDE.md secao 4, regra 5). Por isso o handler faz apenas o
 * indispensavel de forma sincrona:
 *
 * 1. autenticacao e assinatura
 * 2. rate limit
 * 3. normalizacao, que e funcao pura e custa quase nada
 * 4. um INSERT em lote para garantir idempotencia
 * 5. um upsert em lote de agentes, para o auto provisionamento
 * 6. mascaramento conforme o modo do tenant
 * 7. enfileiramento
 *
 * O passo 6 esta aqui, e nao no worker, porque o job do BullMQ leva o evento inteiro:
 * mascarar depois deixaria dado pessoal cru em transito no Redis (ARCHITECTURE.md
 * secao 8).
 *
 * Precificacao, persistencia de run e span, upload de payload e rollup ficam todos no
 * worker.
 */

/** Limite de lote definido pela spec. */
export const MAX_BATCH_SIZE = 500;

const errorSchema = z
  .object({
    error: z.string(),
    message: z.string(),
  })
  .openapi('IngestError');

const itemResultSchema = z
  .object({
    index: z.number().int(),
    status: z.enum(['accepted', 'duplicate', 'rejected']),
    event_id: z.string().optional(),
    issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  })
  .openapi('IngestItemResult');

const acceptedSchema = z
  .object({
    accepted: z.number().int(),
    duplicates: z.number().int(),
    rejected: z.number().int(),
    results: z.array(itemResultSchema),
  })
  .openapi('IngestAccepted');

export const ingestEventsRoute = createRoute({
  method: 'post',
  path: '/v1/ingest/events',
  summary: 'Recebe eventos de telemetria de agentes',
  description:
    'Aceita um evento unico, um array de ate 500 eventos ou um envelope { events: [...] }. ' +
    'Responde 202 e processa de forma assincrona. Lote parcialmente invalido responde 207 ' +
    'com o detalhe por item.',
  request: {
    headers: z.object({
      authorization: z.string().openapi({ example: 'Bearer sk_live_...' }),
      [SIGNATURE_HEADER.toLowerCase()]: z.string().openapi({
        description: 'HMAC SHA-256 hexadecimal de `${timestamp}.${corpo}`.',
      }),
      [TIMESTAMP_HEADER.toLowerCase()]: z.string().openapi({
        description: 'Epoch em milissegundos ou ISO 8601. Janela de replay de 5 minutos.',
      }),
    }),
    body: {
      content: {
        'application/json': {
          schema: z.union([
            canonicalEventSchema,
            z.array(canonicalEventSchema).max(MAX_BATCH_SIZE),
            z.object({ events: z.array(canonicalEventSchema).max(MAX_BATCH_SIZE) }),
          ]),
        },
      },
    },
  },
  responses: {
    202: {
      description: 'Todos os eventos foram aceitos ou ja eram conhecidos.',
      content: { 'application/json': { schema: acceptedSchema } },
    },
    207: {
      description: 'Lote parcialmente invalido, com o motivo de cada item rejeitado.',
      content: { 'application/json': { schema: acceptedSchema } },
    },
    401: {
      description: 'Chave ausente, invalida, revogada ou assinatura incorreta.',
      content: { 'application/json': { schema: errorSchema } },
    },
    413: {
      description: 'Lote acima de 500 eventos.',
      content: { 'application/json': { schema: errorSchema } },
    },
    429: {
      description: 'Cota da chave excedida.',
      content: { 'application/json': { schema: errorSchema } },
    },
  },
});

type ItemResult = z.infer<typeof itemResultSchema>;

export interface HandleIngestInput {
  readonly authorization: string | undefined;
  readonly signature: string | undefined;
  readonly timestamp: string | undefined;
  readonly rawBody: string;
}

export interface HandleIngestOutput {
  readonly status: 202 | 207 | 400 | 401 | 413 | 429;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export async function handleIngest(
  deps: IngestDeps,
  input: HandleIngestInput,
): Promise<HandleIngestOutput> {
  const auth = await authenticate(deps, {
    authorization: input.authorization,
    signature: input.signature,
    timestamp: input.timestamp,
    rawBody: input.rawBody,
  });

  if (!auth.ok) {
    return {
      status: 401,
      body: { error: auth.reason, message: describeAuthFailure(auth.reason) },
    };
  }

  const limit = await deps.rateLimiter.consume(auth.key.keyId);

  if (!limit.allowed) {
    return {
      status: 429,
      body: {
        error: 'rate_limited',
        message: `Cota de ${limit.limit} eventos por minuto excedida para esta chave.`,
      },
      headers: { 'Retry-After': String(limit.retryAfterSeconds) },
    };
  }

  let parsedBody: unknown;

  try {
    parsedBody = JSON.parse(input.rawBody);
  } catch {
    return {
      status: 400,
      body: { error: 'invalid_json', message: 'O corpo da requisicao nao e JSON valido.' },
    };
  }

  const normalized = safeNormalize(parsedBody, 'http');

  if (normalized.length > MAX_BATCH_SIZE) {
    return {
      status: 413,
      body: {
        error: 'batch_too_large',
        message: `Lote de ${normalized.length} eventos acima do limite de ${MAX_BATCH_SIZE}.`,
      },
    };
  }

  const results: ItemResult[] = [];
  const toRecord: RecordEventInput[] = [];
  const validEvents: { readonly index: number; readonly event: unknown }[] = [];

  for (const item of normalized) {
    if (!item.ok) {
      results.push({
        index: item.index,
        status: 'rejected',
        issues: item.issues.map((issue) => ({ path: issue.path, message: issue.message })),
      });
      continue;
    }

    const event = item.event;

    toRecord.push({
      tenantId: auth.key.tenantId,
      connectionId: auth.key.connectionId,
      externalEventId: event.event_id,
      eventType: event.type,
      agentKey: event.agent.key,
      signatureOk: true,
    });
    validEvents.push({ index: item.index, event });
  }

  // Auto provisionamento: chave de agente desconhecida vira agente em `discovered`.
  // Agrupado antes da ida ao banco para virar um upsert em lote so.
  const agentKeys = new Map<string, string>();

  for (const { event } of validEvents) {
    const canonical = event as { agent: { key: string; platform: string } };
    agentKeys.set(canonical.agent.key, canonical.agent.platform);
  }

  // Uma unica transacao no papel de servico cobre as duas escritas. Um INSERT em lote
  // resolve a idempotencia de todos os eventos de uma vez: evento ja conhecido nao
  // volta do RETURNING, e portanto nao e reenfileirado.
  const { recorded, payloadMode } = await withServiceRole(deps.sql, async (tx) => {
    const rows = await recordEvents(tx, toRecord);

    if (agentKeys.size > 0) {
      await upsertAgents(tx, {
        tenantId: auth.key.tenantId,
        connectionId: auth.key.connectionId,
        agents: [...agentKeys].map(([key, platform]) => ({ key, platform })),
      });
    }

    // O modo e lido aqui dentro para que a falta no cache reaproveite a transacao ja
    // aberta, em vez de custar uma segunda ida ao banco no orcamento de 100 ms.
    const mode: PayloadMode = await deps.payloadModeCache.resolve(auth.key.tenantId, () =>
      findTenantPayloadMode(tx, auth.key.tenantId),
    );

    return { recorded: rows, payloadMode: mode };
  });

  const jobs: {
    readonly tenantId: string;
    readonly connectionId: string;
    readonly eventRawId: string;
    readonly event: unknown;
  }[] = [];

  recorded.forEach((row, position) => {
    const valid = validEvents[position];

    if (valid === undefined) {
      return;
    }

    if (!row.inserted) {
      results.push({ index: valid.index, status: 'duplicate', event_id: row.externalEventId });
      return;
    }

    results.push({ index: valid.index, status: 'accepted', event_id: row.externalEventId });
    jobs.push({
      tenantId: auth.key.tenantId,
      connectionId: auth.key.connectionId,
      eventRawId: row.id,
      // Ultimo ponto em que o payload cru existe. Do publish em diante, so o que o
      // tenant autorizou.
      event: applyModeToEvent(valid.event, payloadMode),
    });
  });

  if (jobs.length > 0) {
    await deps.queue.publish(jobs);
  }

  results.sort((a, b) => a.index - b.index);

  const accepted = results.filter((r) => r.status === 'accepted').length;
  const duplicates = results.filter((r) => r.status === 'duplicate').length;
  const rejected = results.filter((r) => r.status === 'rejected').length;

  return {
    // 207 apenas quando o lote e parcial: parte aceita e parte recusada. Lote
    // inteiramente invalido tambem devolve 207, com o detalhe de cada item, porque a
    // resposta continua sendo por item.
    status: rejected > 0 ? 207 : 202,
    body: { accepted, duplicates, rejected, results },
  };
}

function describeAuthFailure(reason: string): string {
  const messages: Readonly<Record<string, string>> = {
    missing_authorization: 'Header Authorization ausente. Use Bearer com a sua chave de ingestao.',
    malformed_key: 'A chave nao tem um prefixo reconhecido.',
    unknown_key: 'Chave nao encontrada.',
    revoked_key: 'Esta chave foi revogada.',
    invalid_key: 'Chave invalida.',
    missing_scope: 'Esta chave nao tem escopo para enviar eventos.',
    missing_signature: `Header ${SIGNATURE_HEADER} ausente.`,
    missing_timestamp: `Header ${TIMESTAMP_HEADER} ausente.`,
    malformed_timestamp: `O valor de ${TIMESTAMP_HEADER} nao e um instante valido.`,
    timestamp_outside_window: 'A requisicao esta fora da janela de replay de 5 minutos.',
    signature_mismatch: 'A assinatura nao confere com o corpo enviado.',
  };

  return messages[reason] ?? 'Nao foi possivel autenticar a requisicao.';
}
