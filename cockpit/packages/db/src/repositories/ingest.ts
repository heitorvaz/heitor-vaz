import type { Sql, TransactionSql } from 'postgres';

/**
 * Acesso a dado do servico de ingestao.
 *
 * O ingest nao age em nome de um usuario, e sim de uma chave que ja resolve tenant e
 * connection. Por isso ele conecta como `service_role`, que ignora RLS, e todo filtro
 * por `tenant_id` aqui e explicito e obrigatorio (CLAUDE.md secao 4, regra 1).
 */

export const INGEST_DB_ROLE = 'service_role';

/** Abre transacao no papel de servico. */
export async function withServiceRole<T>(sql: Sql, run: (tx: Sql) => Promise<T>): Promise<T> {
  const result = await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE ${INGEST_DB_ROLE}`);
    return run(tx as unknown as Sql) as Promise<never>;
  });

  return result as T;
}

/**
 * A mesma transacao de servico, sem perder o tipo de transacao no caminho.
 *
 * `withServiceRole` entrega o handle como `Sql` porque os repositorios de telemetria
 * declaram assim, e ali isso nao custa nada. Repositorio que precisa de atomicidade
 * declarada, como o do catalogo de precos, recebe `TransactionSql` justamente para que o
 * tipo recuse ser chamado fora de uma transacao: fechar a vigencia anterior e abrir a
 * nova em duas transacoes deixaria o modelo sem preco vigente no intervalo.
 */
export async function withServiceRoleTransaction<T>(
  sql: Sql,
  run: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  const result = await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE ${INGEST_DB_ROLE}`);
    return run(tx) as Promise<never>;
  });

  return result as T;
}

export interface IngestKeyRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly connection_id: string;
  readonly key_hash: string;
  readonly scopes: readonly string[];
  readonly revoked_at: Date | null;
}

/**
 * Busca a chave pelo trecho identificavel.
 *
 * A busca e por indice unico em `key_prefix`, nunca varredura: verificar Argon2 linha
 * a linha nao caberia no orcamento de 100 ms.
 */
export async function findIngestKeyByPrefix(
  sql: Sql,
  keyPrefix: string,
): Promise<IngestKeyRow | undefined> {
  const rows = await sql<IngestKeyRow[]>`
    SELECT id, tenant_id, connection_id, key_hash, scopes, revoked_at
    FROM ingest_keys
    WHERE key_prefix = ${keyPrefix}
    LIMIT 1
  `;

  return rows[0];
}

export async function touchIngestKey(sql: Sql, keyId: string): Promise<void> {
  await sql`UPDATE ingest_keys SET last_used_at = now() WHERE id = ${keyId}`;
}

export interface RecordEventInput {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly externalEventId: string;
  readonly eventType: string;
  readonly agentKey: string | null;
  readonly signatureOk: boolean;
}

export interface RecordedEvent {
  readonly id: string;
  readonly externalEventId: string;
  /** Falso quando a chave de idempotencia ja existia. */
  readonly inserted: boolean;
}

/**
 * Registra os eventos recebidos, garantindo idempotencia.
 *
 * `ON CONFLICT DO NOTHING` sobre `unique(connection_id, external_event_id)` faz o
 * trabalho (CLAUDE.md secao 4, regra 6). Evento repetido nao volta no RETURNING, e o
 * chamador sabe que nao deve enfileirar de novo.
 *
 * Nenhum payload bruto e gravado aqui: `payload_ref` nasce nulo e quem sobe o
 * conteudo para object storage e o worker (regra 3).
 */
export async function recordEvents(
  sql: Sql,
  events: readonly RecordEventInput[],
): Promise<readonly RecordedEvent[]> {
  if (events.length === 0) {
    return [];
  }

  const rows = events.map((event) => ({
    tenant_id: event.tenantId,
    connection_id: event.connectionId,
    external_event_id: event.externalEventId,
    event_type: event.eventType,
    agent_key: event.agentKey,
    signature_ok: event.signatureOk,
  }));

  const inserted = await sql<{ id: string; external_event_id: string }[]>`
    INSERT INTO events_raw ${sql(rows)}
    ON CONFLICT (connection_id, external_event_id) DO NOTHING
    RETURNING id, external_event_id
  `;

  const byExternalId = new Map<string, string>(
    inserted.map((row) => [row.external_event_id, row.id]),
  );

  return events.map((event) => {
    const id = byExternalId.get(event.externalEventId);

    return {
      id: id ?? '',
      externalEventId: event.externalEventId,
      inserted: id !== undefined,
    };
  });
}

export interface DiscoveredAgent {
  readonly id: string;
  readonly key: string;
}

/**
 * Auto provisionamento de agente (ARCHITECTURE.md secao 3, porta 1).
 *
 * Chave desconhecida cria o agente em `discovered`, para o admin nomear depois. E o
 * que elimina cadastro previo e faz o onboarding parecer magico.
 *
 * `ON CONFLICT DO UPDATE` em vez de `DO NOTHING` porque o `last_seen_at` precisa
 * avancar mesmo quando o agente ja existe, e porque so assim o RETURNING traz todas
 * as linhas, novas e antigas.
 */
export async function upsertAgents(
  sql: Sql,
  input: {
    readonly tenantId: string;
    readonly connectionId: string;
    readonly agents: readonly { readonly key: string; readonly platform: string }[];
  },
): Promise<readonly DiscoveredAgent[]> {
  if (input.agents.length === 0) {
    return [];
  }

  const seenAt = new Date();
  const rows = input.agents.map((agent) => ({
    tenant_id: input.tenantId,
    connection_id: input.connectionId,
    key: agent.key,
    platform: agent.platform,
    status: 'discovered',
    first_seen_at: seenAt,
    last_seen_at: seenAt,
  }));

  return sql<DiscoveredAgent[]>`
    INSERT INTO agents ${sql(rows)}
    ON CONFLICT (tenant_id, key) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at
    RETURNING id, key
  `;
}

/** Cria uma chave de ingestao. O segredo em si e responsabilidade do chamador. */
export async function createIngestKey(
  sql: Sql,
  input: {
    readonly tenantId: string;
    readonly connectionId: string;
    readonly keyPrefix: string;
    readonly keyHash: string;
    readonly createdBy?: string | null;
  },
): Promise<{ readonly id: string }> {
  const rows = await sql<{ id: string }[]>`
    INSERT INTO ingest_keys (tenant_id, connection_id, key_prefix, key_hash, created_by)
    VALUES (
      ${input.tenantId}, ${input.connectionId},
      ${input.keyPrefix}, ${input.keyHash}, ${input.createdBy ?? null}
    )
    RETURNING id
  `;

  return rows[0]!;
}
