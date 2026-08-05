import type { Sql } from 'postgres';
import { writeSystemAuditLog } from './audit';

/**
 * Acesso a `connections` pelo worker de pull (ARCHITECTURE.md secao 3, porta 2).
 *
 * Como o job de retencao, este e um caminho de sistema: ele entra por `withServiceRole`,
 * que ignora RLS, e por isso todo filtro por `tenant_id` aqui e explicito e obrigatorio
 * (CLAUDE.md secao 4, regra 1). A unica leitura sem recorte por tenant e a lista das
 * conexoes a serem lidas, que e cross-tenant por natureza: um worker so atende todos os
 * clientes. Ela devolve o `tenant_id` de cada linha, e daquele ponto em diante nenhuma
 * escrita acontece sem ele.
 *
 * **Nenhum segredo passa por aqui.** `credentials_ref` e um ponteiro opaco para o cofre,
 * nunca a chave do cliente (regra 7). Este arquivo nao le, nao escreve e nao consegue
 * decifrar credencial nenhuma.
 */

export interface ConnectionRow {
  readonly id: string;
  readonly tenantId: string;
  readonly connectorType: string;
  readonly name: string;
  readonly status: ConnectionStatus;
  /** `config` como veio do `jsonb`. Quem entende o formato e o connector. */
  readonly config: unknown;
  /** Ponteiro opaco para o cofre. Nulo em conexao ainda sem credencial. */
  readonly credentialsRef: string | null;
  readonly lastEventAt: Date | null;
}

export type ConnectionStatus = 'pending' | 'verifying' | 'active' | 'error' | 'paused';

interface ConnectionDbRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly connector_type: string;
  readonly name: string;
  readonly status: ConnectionStatus;
  readonly config: unknown;
  readonly credentials_ref: string | null;
  readonly last_event_at: Date | null;
}

/** Status em que uma conexao ainda deve ser lida pelo poll. */
export const POLLABLE_STATUSES: readonly ConnectionStatus[] = [
  'pending',
  'verifying',
  'active',
  'error',
];

/**
 * Conexoes de um connector, para o job agendado percorrer.
 *
 * `error` entra na lista de proposito: uma instancia que caiu ontem e voltou hoje precisa
 * se recuperar sozinha, senao toda queda de rede viraria chamado de suporte. Quem nao
 * entra e `paused`, que e decisao deliberada de alguem e nao pode ser desfeita por um
 * job.
 */
export async function listConnectionsByConnector(
  sql: Sql,
  input: {
    readonly connectorType: string;
    readonly statuses?: readonly ConnectionStatus[];
    /** Recorte opcional. Serve para reprocessar uma conexao especifica sob demanda. */
    readonly connectionIds?: readonly string[];
    readonly limit?: number;
  },
): Promise<readonly ConnectionRow[]> {
  const statuses = [...(input.statuses ?? POLLABLE_STATUSES)];
  const ids = input.connectionIds === undefined ? null : [...input.connectionIds];
  const rows = await sql<ConnectionDbRow[]>`
    SELECT id, tenant_id, connector_type, name, status, config, credentials_ref, last_event_at
    FROM connections
    WHERE connector_type = ${input.connectorType}
      AND status = ANY(${statuses}::connection_status[])
      AND (${ids}::uuid[] IS NULL OR id = ANY(${ids}::uuid[]))
    ORDER BY last_event_at ASC NULLS FIRST, id ASC
    LIMIT ${input.limit ?? 200}
  `;

  return rows.map(toConnectionRow);
}

/** Uma conexao especifica, ja recortada por tenant. */
export async function findConnection(
  sql: Sql,
  input: { readonly tenantId: string; readonly connectionId: string },
): Promise<ConnectionRow | undefined> {
  const rows = await sql<ConnectionDbRow[]>`
    SELECT id, tenant_id, connector_type, name, status, config, credentials_ref, last_event_at
    FROM connections
    WHERE tenant_id = ${input.tenantId} AND id = ${input.connectionId}
    LIMIT 1
  `;

  const row = rows[0];

  return row === undefined ? undefined : toConnectionRow(row);
}

export interface SaveConnectionConfigInput {
  readonly tenantId: string;
  readonly connectionId: string;
  /** `config` inteiro ja com o cursor dentro. O connector faz o merge. */
  readonly config: Record<string, unknown>;
  /** Instante do evento mais recente lido nesta passada. Nao recua. */
  readonly lastEventAt?: Date | null;
}

/**
 * Grava o avanco do cursor.
 *
 * Nao passa por `audit_log` de proposito. A regra 4 fala de acao mutante, e avancar o
 * cursor e contabilidade interna do job, nao mudanca de estado que alguem precise
 * auditar: ela acontece a cada pagina de cada conexao, e registra-la afogaria o log em
 * ruido justamente onde ele precisa ser legivel. Mudanca de **status** da conexao, essa
 * sim, e auditada logo abaixo.
 *
 * `last_event_at` nunca recua: a leitura de um backlog velho nao pode fazer a tela dizer
 * que a conexao ficou mais tempo sem dar sinal do que ela realmente ficou.
 */
export async function saveConnectionConfig(
  sql: Sql,
  input: SaveConnectionConfigInput,
): Promise<boolean> {
  const lastEventAt = input.lastEventAt ?? null;
  const rows = await sql<{ id: string }[]>`
    UPDATE connections
    SET config = ${JSON.stringify(input.config)}::text::jsonb,
        last_event_at = GREATEST(last_event_at, ${lastEventAt}::timestamptz)
    WHERE tenant_id = ${input.tenantId} AND id = ${input.connectionId}
    RETURNING id
  `;

  return rows.length > 0;
}

export interface ConnectionStatusInput {
  readonly tenantId: string;
  readonly connectionId: string;
  /** Mensagem util para quem vai resolver. Ja redigida, sem segredo dentro. */
  readonly message?: string | null;
  readonly at?: Date;
}

/**
 * Marca a conexao como `error`, com a mensagem que explica o que fazer.
 *
 * A mensagem vai para `config.last_error`, e nao para uma coluna nova: `connections.config`
 * ja e `jsonb` e o campo e diagnostico, nao dado consultavel. Isso evita uma migration
 * so para guardar texto de erro.
 *
 * **A mensagem entra como veio.** Quem a produz e responsavel por redigi-la sem segredo,
 * e o connector do n8n faz isso na fronteira (`redactSecrets`), porque so ele sabe qual e
 * o segredo. Repetir a limpeza aqui daria falsa sensacao de rede: este modulo nao tem
 * acesso ao valor da credencial nem para compara-lo.
 *
 * Escrever o mesmo erro de novo nao gera segunda entrada no `audit_log`: o job roda a
 * cada poucos minutos e uma instancia fora do ar por um fim de semana encheria o log
 * sozinha.
 *
 * Recebe a transacao ja aberta pelo chamador (`withServiceRole`), e nao a abre por conta
 * propria: o `FOR UPDATE` da leitura, o UPDATE e a linha de auditoria precisam subir ou
 * cair juntos, e uma transacao aninhada nao daria essa garantia.
 */
export async function markConnectionError(tx: Sql, input: ConnectionStatusInput): Promise<boolean> {
  const current = await lockConnection(tx, input);

  if (current === undefined) {
    return false;
  }

  const message = input.message ?? 'Falha nao descrita ao ler a instancia.';
  const config = withDiagnostics(current.config, {
    last_error: message,
    last_error_at: (input.at ?? new Date()).toISOString(),
  });

  await tx`
    UPDATE connections
    SET status = 'error', config = ${JSON.stringify(config)}::text::jsonb
    WHERE tenant_id = ${input.tenantId} AND id = ${input.connectionId}
  `;

  if (current.status !== 'error') {
    await writeSystemAuditLog(tx, {
      tenantId: input.tenantId,
      action: 'connection.marked_error',
      targetType: 'connection',
      targetId: input.connectionId,
      before: { status: current.status },
      after: { status: 'error', message },
    });
  }

  return true;
}

/**
 * Marca a conexao como `active` e limpa o diagnostico de erro.
 *
 * So audita quando o status realmente muda, pelo mesmo motivo do erro: leitura bem
 * sucedida e o caso comum e nao e novidade nenhuma.
 */
export async function markConnectionActive(
  tx: Sql,
  input: { readonly tenantId: string; readonly connectionId: string },
): Promise<boolean> {
  const current = await lockConnection(tx, input);

  if (current === undefined) {
    return false;
  }

  if (current.status === 'active') {
    return true;
  }

  const config = withDiagnostics(current.config, { last_error: null, last_error_at: null });

  await tx`
    UPDATE connections
    SET status = 'active', config = ${JSON.stringify(config)}::text::jsonb
    WHERE tenant_id = ${input.tenantId} AND id = ${input.connectionId}
  `;

  await writeSystemAuditLog(tx, {
    tenantId: input.tenantId,
    action: 'connection.recovered',
    targetType: 'connection',
    targetId: input.connectionId,
    before: { status: current.status },
    after: { status: 'active' },
  });

  return true;
}

/**
 * Le a conexao com `FOR UPDATE`.
 *
 * Duas replicas do worker podem pegar a mesma conexao na mesma janela. Sem o lock, a que
 * terminasse por ultimo escreveria por cima do `config` da outra, e o cursor voltaria
 * atras. O trabalho refeito seria absorvido pela idempotencia, mas o vaivem do cursor
 * poderia nunca convergir.
 */
async function lockConnection(
  tx: Sql,
  input: { readonly tenantId: string; readonly connectionId: string },
): Promise<{ readonly status: ConnectionStatus; readonly config: unknown } | undefined> {
  const rows = await tx<{ status: ConnectionStatus; config: unknown }[]>`
    SELECT status, config
    FROM connections
    WHERE tenant_id = ${input.tenantId} AND id = ${input.connectionId}
    FOR UPDATE
  `;

  return rows[0];
}

/** Aplica os campos de diagnostico sem apagar o resto de `config`. */
function withDiagnostics(
  config: unknown,
  diagnostics: Readonly<Record<string, string | null>>,
): Record<string, unknown> {
  const base =
    typeof config === 'object' && config !== null && !Array.isArray(config)
      ? { ...(config as Record<string, unknown>) }
      : {};

  for (const [key, value] of Object.entries(diagnostics)) {
    if (value === null) {
      delete base[key];
    } else {
      base[key] = value;
    }
  }

  return base;
}

function toConnectionRow(row: ConnectionDbRow): ConnectionRow {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    connectorType: row.connector_type,
    name: row.name,
    status: row.status,
    config: row.config,
    credentialsRef: row.credentials_ref,
    lastEventAt: row.last_event_at,
  };
}
