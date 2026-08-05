import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import postgres, { type Sql } from 'postgres';
import { N8N_PULL_CONNECTOR, N8nRequestError, type N8nClient } from '@cockpit/connectors';
import { SECRET_PLACEHOLDER } from '@cockpit/core';
import { withServiceRole } from '@cockpit/db';
import { createInMemoryQueuePublisher } from '../publisher';
import { createMemoryCredentialVault } from '../vault/memory';
import { N8N_API_KEY_FIELD } from '../vault/port';
import { pollN8nConnections, type N8nPollResult } from './n8n-poll';

/**
 * Integracao do job de pull contra o Postgres de verdade.
 *
 * O que so o banco prova, e por isso nao ha versao dublada aqui: a idempotencia de
 * `events_raw` (que e o que impede a duplicata na retomada), o isolamento entre tenants
 * das escritas do job, o `audit_log` da mudanca de status e o cursor sobrevivendo em
 * `connections.config`.
 *
 * A instancia n8n e um duble, porque nao existe instancia para chamar. A fila tambem,
 * porque o que este job promete e **publicar** o job certo; o que acontece depois ja tem
 * teste ponta a ponta em `src/e2e.integration.test.ts`.
 */

const CHAVE_A = 'n8n_api_chave_do_tenant_a';
const CHAVE_B = 'n8n_api_chave_do_tenant_b';

async function bancoDisponivel(): Promise<boolean> {
  const url = process.env['DATABASE_URL'];

  if (url === undefined || url.trim() === '') {
    avisar('DATABASE_URL nao esta definida');
    return false;
  }

  const probe = postgres(url, { max: 1, connect_timeout: 3, onnotice: () => {} });

  try {
    const linhas = await probe<{ pronto: boolean }[]>`
      SELECT to_regclass('public.connections') IS NOT NULL AS pronto
    `;

    if (linhas[0]?.pronto !== true) {
      avisar('o banco existe mas nao esta migrado, rode pnpm db:reset');
      return false;
    }

    return true;
  } catch (erro) {
    avisar(erro instanceof Error ? erro.message : String(erro));
    return false;
  } finally {
    await probe.end({ timeout: 1 });
  }
}

function avisar(motivo: string): void {
  console.warn(
    `\n[integracao] Suite pulada: ${motivo}.\n` +
      '[integracao] Rode "pnpm infra:up && pnpm db:reset" para exercitar o job de pull.\n',
  );
}

const temBanco = await bancoDisponivel();
const suite = temBanco ? describe : describe.skip;

// A conexao do postgres.js e preguicosa: sem banco nenhum teste roda, entao nenhuma query
// sai e a URL vazia nunca chega a ser discada.
const sql: Sql = postgres(process.env['DATABASE_URL'] ?? '', { max: 4, onnotice: () => {} });

afterAll(async () => {
  await sql.end({ timeout: 5 });
});

interface Cenario {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly credentialsRef: string;
  readonly vault: ReturnType<typeof createMemoryCredentialVault>;
}

async function criarCenario(
  chave: string,
  config: Record<string, unknown>,
  vault = createMemoryCredentialVault(),
): Promise<Cenario> {
  const tenantId = randomUUID();
  const connectionId = randomUUID();
  const slug = `t-${tenantId.slice(0, 8)}`;

  await sql`INSERT INTO tenants (id, slug, name) VALUES (${tenantId}, ${slug}, ${slug})`;

  const credentialsRef = await vault.store({
    tenantId,
    connectionId,
    secret: { [N8N_API_KEY_FIELD]: chave },
  });

  await sql`
    INSERT INTO connections (id, tenant_id, connector_type, name, status, config, credentials_ref)
    VALUES (
      ${connectionId}, ${tenantId}, ${N8N_PULL_CONNECTOR}, 'n8n do cliente', 'active',
      ${JSON.stringify(config)}::text::jsonb, ${credentialsRef}
    )
  `;

  return { tenantId, connectionId, credentialsRef, vault };
}

/**
 * Limpeza do cenario.
 *
 * O `audit_log` sai antes do tenant, e assumindo `cockpit_maintenance`: a FK do log e
 * `ON DELETE SET NULL`, entao apagar o tenant tentaria um UPDATE na tabela imutavel e
 * esbarraria no gatilho da migration 0002. E o mesmo caminho sancionado que
 * `packages/db/src/testing/fixtures.ts` usa (migration 0005).
 */
async function limpar(cenario: Cenario): Promise<void> {
  await sql.begin(async (tx) => {
    await tx.unsafe('SET LOCAL ROLE cockpit_maintenance');
    await tx`DELETE FROM audit_log WHERE tenant_id = ${cenario.tenantId}`;
  });

  await sql`DELETE FROM tenants WHERE id = ${cenario.tenantId}`;
}

function execucao(id: number, startedAt: string, workflowId = 'vXhLstVdSVQ4bDdI'): unknown {
  return {
    id,
    workflowId,
    status: 'success',
    finished: true,
    mode: 'trigger',
    startedAt,
    stoppedAt: new Date(Date.parse(startedAt) + 1_000).toISOString(),
    data: { resultData: { runData: {}, lastNodeExecuted: 'Fim' } },
  };
}

/** Instancia falsa de duas paginas, com falha opcional na segunda. */
function instancia(options: { readonly quebraSegundaPagina?: boolean } = {}): N8nClient {
  return {
    listExecutions(request) {
      if (request.cursor === undefined || request.cursor === null) {
        return Promise.resolve({
          data: [
            execucao(105, '2026-07-27T14:50:00.000Z'),
            execucao(104, '2026-07-27T14:40:00.000Z'),
          ],
          nextCursor: 'c1',
          // O contrato do cliente devolve o tipo ja validado; aqui o duble monta o mesmo
          // formato que a API real responde.
        } as never);
      }

      if (options.quebraSegundaPagina === true) {
        return Promise.reject(
          new N8nRequestError('A instancia n8n em https://x respondeu HTTP 502.'),
        );
      }

      return Promise.resolve({
        data: [execucao(103, '2026-07-27T14:30:00.000Z')],
        nextCursor: null,
      } as never);
    },
  };
}

const CONFIG_BASE = {
  n8n_pull: {
    base_url: 'https://n8n.cliente.test',
    page_size: 2,
    max_pages: 10,
    initial_lookback_hours: 24,
  },
};

const AGORA = new Date('2026-07-27T15:00:00.000Z');

async function eventosGravados(cenario: Cenario): Promise<string[]> {
  const linhas = await sql<{ external_event_id: string }[]>`
    SELECT external_event_id
    FROM events_raw
    WHERE tenant_id = ${cenario.tenantId}
    ORDER BY external_event_id
  `;

  return linhas.map((linha) => linha.external_event_id);
}

async function statusDaConexao(cenario: Cenario): Promise<{
  status: string;
  config: Record<string, unknown>;
}> {
  const linhas = await sql<{ status: string; config: Record<string, unknown> }[]>`
    SELECT status, config FROM connections WHERE id = ${cenario.connectionId}
  `;

  return linhas[0]!;
}

suite('job de pull do n8n', () => {
  it('publica na mesma fila do ingest e grava o cursor', async () => {
    const cenario = await criarCenario(CHAVE_A, CONFIG_BASE);
    const queue = createInMemoryQueuePublisher();

    try {
      const resultado = await pollN8nConnections(
        {
          sql,
          queue,
          vault: cenario.vault,
          createClient: () => instancia(),
        },
        { now: AGORA, connectionIds: [cenario.connectionId] },
      );

      const meuTenant = resultado.connections.filter((c) => c.tenantId === cenario.tenantId);

      expect(meuTenant).toHaveLength(1);
      expect(meuTenant[0]?.enqueued).toBe(3);
      expect(meuTenant[0]?.completed).toBe(true);

      const publicados = queue.published.filter((job) => job.tenantId === cenario.tenantId);

      expect(publicados).toHaveLength(3);
      expect(publicados[0]?.connectionId).toBe(cenario.connectionId);
      expect(publicados[0]?.eventRawId).toMatch(/^[0-9a-f-]{36}$/);

      const { status, config } = await statusDaConexao(cenario);
      const cursor = (config['n8n_pull'] as Record<string, unknown>)['cursor'];

      expect(status).toBe('active');
      expect(cursor).toEqual({
        started_after: '2026-07-27T14:50:00.000Z',
        pending_cursor: null,
        high_water_mark: null,
      });
    } finally {
      await limpar(cenario);
    }
  });

  it('auto provisiona o agente da execucao em discovered', async () => {
    const cenario = await criarCenario(CHAVE_A, CONFIG_BASE);

    try {
      await pollN8nConnections(
        {
          sql,
          queue: createInMemoryQueuePublisher(),
          vault: cenario.vault,
          createClient: () => instancia(),
        },
        { now: AGORA, connectionIds: [cenario.connectionId] },
      );

      const agentes = await sql<{ key: string; status: string; platform: string }[]>`
        SELECT key, status, platform FROM agents WHERE tenant_id = ${cenario.tenantId}
      `;

      expect(agentes).toHaveLength(1);
      expect(agentes[0]).toMatchObject({ status: 'discovered', platform: 'n8n' });
      expect(agentes[0]?.key).toMatch(/^n8n\./);
    } finally {
      await limpar(cenario);
    }
  });

  it('retoma apos falha sem perder nem duplicar execucao', async () => {
    const cenario = await criarCenario(CHAVE_A, CONFIG_BASE);
    const primeiraFila = createInMemoryQueuePublisher();

    try {
      const primeira = await pollN8nConnections(
        {
          sql,
          queue: primeiraFila,
          vault: cenario.vault,
          createClient: () => instancia({ quebraSegundaPagina: true }),
        },
        { now: AGORA, warn: () => {}, connectionIds: [cenario.connectionId] },
      );

      expect(primeira.failures.some((f) => f.connectionId === cenario.connectionId)).toBe(true);

      const depoisDaFalha = await statusDaConexao(cenario);
      const cursorParcial = (depoisDaFalha.config['n8n_pull'] as Record<string, unknown>)[
        'cursor'
      ] as Record<string, unknown>;

      expect(depoisDaFalha.status).toBe('error');
      // A marca d agua nao andou, e o cursor pendente aponta para a pagina que faltou.
      expect(cursorParcial['started_after']).toBeNull();
      expect(cursorParcial['pending_cursor']).toBe('c1');

      const gravadosApos1 = await eventosGravados(cenario);

      expect(gravadosApos1).toHaveLength(2);

      // Segunda passada, instancia de volta.
      const segundaFila = createInMemoryQueuePublisher();
      const segunda = await pollN8nConnections(
        {
          sql,
          queue: segundaFila,
          vault: cenario.vault,
          createClient: () => instancia(),
        },
        { now: AGORA, connectionIds: [cenario.connectionId] },
      );

      const meuTenant = segunda.connections.filter((c) => c.tenantId === cenario.tenantId);
      const gravadosApos2 = await eventosGravados(cenario);

      expect(meuTenant[0]?.enqueued).toBe(1);
      expect(meuTenant[0]?.duplicates).toBe(0);
      // Tres execucoes, tres eventos, nenhum repetido: nada se perdeu e nada duplicou.
      expect(gravadosApos2).toHaveLength(3);
      expect(new Set(gravadosApos2).size).toBe(3);

      const depoisDaRetomada = await statusDaConexao(cenario);

      expect(depoisDaRetomada.status).toBe('active');
    } finally {
      await limpar(cenario);
    }
  });

  it('nao deixa evento gravado fora da fila quando o publish falha', async () => {
    const cenario = await criarCenario(CHAVE_A, CONFIG_BASE);

    try {
      // O Redis cai bem no meio: os eventos ja passaram pelo INSERT, mas nao chegaram a
      // fila. Se o INSERT sobrevivesse, a proxima passada os leria como duplicados e a
      // telemetria daquela janela sumiria calada.
      const resultado = await pollN8nConnections(
        {
          sql,
          queue: { publish: () => Promise.reject(new Error('Redis indisponivel')) },
          vault: cenario.vault,
          createClient: () => instancia(),
        },
        { now: AGORA, warn: () => {}, connectionIds: [cenario.connectionId] },
      );

      expect(resultado.failures).toHaveLength(1);
      expect(await eventosGravados(cenario)).toHaveLength(0);
      expect((await statusDaConexao(cenario)).status).toBe('error');

      // Com a fila de volta, nada se perdeu: as tres execucoes entram normalmente.
      const fila = createInMemoryQueuePublisher();

      await pollN8nConnections(
        {
          sql,
          queue: fila,
          vault: cenario.vault,
          createClient: () => instancia(),
        },
        { now: AGORA, connectionIds: [cenario.connectionId] },
      );

      expect(await eventosGravados(cenario)).toHaveLength(3);
      expect(fila.published).toHaveLength(3);
    } finally {
      await limpar(cenario);
    }
  });

  it('reler a mesma janela nao duplica evento nem republica na fila', async () => {
    const cenario = await criarCenario(CHAVE_A, CONFIG_BASE);

    try {
      const deps = {
        sql,
        queue: createInMemoryQueuePublisher(),
        vault: cenario.vault,
        createClient: () => instancia(),
      };

      await pollN8nConnections(deps, { now: AGORA, connectionIds: [cenario.connectionId] });

      // Zera o cursor para forcar a releitura exata da mesma janela.
      await sql`
        UPDATE connections SET config = ${JSON.stringify(CONFIG_BASE)}::text::jsonb
        WHERE id = ${cenario.connectionId}
      `;

      const segundaFila = createInMemoryQueuePublisher();
      const segunda = await pollN8nConnections(
        { ...deps, queue: segundaFila },
        { now: AGORA, connectionIds: [cenario.connectionId] },
      );

      const meuTenant = segunda.connections.filter((c) => c.tenantId === cenario.tenantId);

      expect(meuTenant[0]?.enqueued).toBe(0);
      expect(meuTenant[0]?.duplicates).toBe(3);
      expect(segundaFila.published.filter((j) => j.tenantId === cenario.tenantId)).toHaveLength(0);
      expect(await eventosGravados(cenario)).toHaveLength(3);
    } finally {
      await limpar(cenario);
    }
  });
});

suite('instancia inacessivel', () => {
  it('marca a conexao com erro util e nao derruba as outras conexoes', async () => {
    const quebrada = await criarCenario(CHAVE_A, CONFIG_BASE);
    const sadia = await criarCenario(CHAVE_B, CONFIG_BASE);
    const queue = createInMemoryQueuePublisher();
    const avisos: string[] = [];

    try {
      const resultado: N8nPollResult = await pollN8nConnections(
        {
          sql,
          queue,
          vault: {
            read: (tenantId, ref) =>
              tenantId === quebrada.tenantId
                ? quebrada.vault.read(tenantId, ref)
                : sadia.vault.read(tenantId, ref),
            store: () => Promise.reject(new Error('nao usado')),
            delete: () => Promise.resolve(false),
          },
          createClient: (input) =>
            input.connection.tenantId === quebrada.tenantId
              ? {
                  listExecutions: () =>
                    Promise.reject(
                      new N8nRequestError(
                        'A instancia n8n em https://n8n.cliente.test recusou a chave de API ' +
                          '(HTTP 401). Gere uma chave nova em Settings > n8n API e atualize a ' +
                          'credencial da conexao.',
                      ),
                    ),
                }
              : instancia(),
        },
        {
          now: AGORA,
          warn: (mensagem) => avisos.push(mensagem),
          connectionIds: [quebrada.connectionId, sadia.connectionId],
        },
      );

      const falha = resultado.failures.find((f) => f.connectionId === quebrada.connectionId);

      expect(falha?.message).toContain('Settings > n8n API');
      expect((await statusDaConexao(quebrada)).status).toBe('error');
      expect((await statusDaConexao(quebrada)).config['last_error']).toContain('HTTP 401');
      expect(avisos.some((aviso) => aviso.includes(quebrada.connectionId))).toBe(true);

      // A outra conexao seguiu normalmente: a queda de uma instancia nao derruba o job.
      expect((await statusDaConexao(sadia)).status).toBe('active');
      expect(queue.published.filter((job) => job.tenantId === sadia.tenantId)).toHaveLength(3);
    } finally {
      await limpar(quebrada);
      await limpar(sadia);
    }
  });

  it('registra a mudanca de status no audit_log, uma vez por transicao', async () => {
    const cenario = await criarCenario(CHAVE_A, CONFIG_BASE);

    try {
      const deps = {
        sql,
        queue: createInMemoryQueuePublisher(),
        vault: cenario.vault,
        createClient: () => ({
          listExecutions: () => Promise.reject(new N8nRequestError('instancia fora do ar')),
        }),
      };

      await pollN8nConnections(deps, {
        now: AGORA,
        warn: () => {},
        connectionIds: [cenario.connectionId],
      });
      await pollN8nConnections(deps, {
        now: AGORA,
        warn: () => {},
        connectionIds: [cenario.connectionId],
      });

      const registros = await sql<
        { action: string; actor_type: string; actor_id: string | null }[]
      >`
        SELECT action, actor_type, actor_id
        FROM audit_log
        WHERE tenant_id = ${cenario.tenantId}
        ORDER BY at ASC
      `;

      expect(registros).toHaveLength(1);
      expect(registros[0]).toMatchObject({
        action: 'connection.marked_error',
        actor_type: 'system',
        actor_id: null,
      });
    } finally {
      await limpar(cenario);
    }
  });

  it('recusa conexao sem credencial no cofre em vez de chamar sem chave', async () => {
    const cenario = await criarCenario(CHAVE_A, CONFIG_BASE);

    await sql`UPDATE connections SET credentials_ref = NULL WHERE id = ${cenario.connectionId}`;

    try {
      const resultado = await pollN8nConnections(
        {
          sql,
          queue: createInMemoryQueuePublisher(),
          vault: cenario.vault,
          createClient: () => {
            throw new Error('o cliente nao deveria ser criado sem credencial');
          },
        },
        { now: AGORA, warn: () => {}, connectionIds: [cenario.connectionId] },
      );

      const falha = resultado.failures.find((f) => f.connectionId === cenario.connectionId);

      expect(falha?.message).toContain('credencial');
      expect((await statusDaConexao(cenario)).status).toBe('error');
    } finally {
      await limpar(cenario);
    }
  });

  it('nunca deixa a chave do cliente chegar a coluna de banco', async () => {
    const cenario = await criarCenario(CHAVE_A, CONFIG_BASE);

    try {
      await pollN8nConnections(
        {
          sql,
          queue: createInMemoryQueuePublisher(),
          vault: cenario.vault,
          createClient: () => ({
            listExecutions: () =>
              Promise.reject(
                new N8nRequestError(
                  `Nao foi possivel falar com a instancia n8n: X-N8N-API-KEY ${SECRET_PLACEHOLDER}.`,
                ),
              ),
          }),
        },
        { now: AGORA, warn: () => {}, connectionIds: [cenario.connectionId] },
      );

      const linhas = await sql<{ dump: string }[]>`
        SELECT connections::text AS dump FROM connections WHERE id = ${cenario.connectionId}
      `;

      expect(linhas[0]?.dump).not.toContain(CHAVE_A);
      expect(linhas[0]?.dump).toContain(SECRET_PLACEHOLDER);
    } finally {
      await limpar(cenario);
    }
  });
});

suite('isolamento entre tenants', () => {
  it('nao mistura evento, agente nem cursor de dois tenants', async () => {
    const tenantA = await criarCenario(CHAVE_A, CONFIG_BASE);
    const tenantB = await criarCenario(CHAVE_B, CONFIG_BASE);
    const queue = createInMemoryQueuePublisher();

    try {
      await pollN8nConnections(
        {
          sql,
          queue,
          vault: {
            read: (tenantId, ref) =>
              tenantId === tenantA.tenantId
                ? tenantA.vault.read(tenantId, ref)
                : tenantB.vault.read(tenantId, ref),
            store: () => Promise.reject(new Error('nao usado')),
            delete: () => Promise.resolve(false),
          },
          createClient: () => instancia(),
        },
        { now: AGORA, connectionIds: [tenantA.connectionId, tenantB.connectionId] },
      );

      const eventosA = await sql<{ tenant_id: string; connection_id: string }[]>`
        SELECT tenant_id, connection_id FROM events_raw WHERE tenant_id = ${tenantA.tenantId}
      `;
      const eventosB = await sql<{ tenant_id: string; connection_id: string }[]>`
        SELECT tenant_id, connection_id FROM events_raw WHERE tenant_id = ${tenantB.tenantId}
      `;

      expect(eventosA).toHaveLength(3);
      expect(eventosB).toHaveLength(3);
      expect(eventosA.every((linha) => linha.connection_id === tenantA.connectionId)).toBe(true);
      expect(eventosB.every((linha) => linha.connection_id === tenantB.connectionId)).toBe(true);

      // Os dois tenants viram o mesmo workflow, e mesmo assim sao dois agentes distintos.
      const agentes = await sql<{ tenant_id: string; id: string }[]>`
        SELECT tenant_id, id FROM agents
        WHERE tenant_id IN (${tenantA.tenantId}, ${tenantB.tenantId})
      `;

      expect(agentes).toHaveLength(2);
      expect(new Set(agentes.map((linha) => linha.tenant_id)).size).toBe(2);

      // A leitura por tenant nunca enxerga a conexao do outro.
      const cruzada = await withServiceRole(
        sql,
        (tx) =>
          tx`SELECT id FROM connections WHERE tenant_id = ${tenantA.tenantId} AND id = ${tenantB.connectionId}`,
      );

      expect(cruzada).toHaveLength(0);
    } finally {
      await limpar(tenantA);
      await limpar(tenantB);
    }
  });
});
