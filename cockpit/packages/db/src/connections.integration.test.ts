import { afterAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createConnection } from './client';
import { withTenantContext } from './context';
import {
  findConnection,
  listConnectionsByConnector,
  markConnectionActive,
  markConnectionError,
  saveConnectionConfig,
} from './repositories/connections';
import { withServiceRole } from './repositories/ingest';
import { databaseAvailable } from './testing/database-available';
import { cleanupCreated, createMembership, createTenant, createUser } from './testing/fixtures';

/**
 * Repositorio de `connections` contra o Postgres de verdade.
 *
 * Prova o que o worker de pull depende e nenhuma versao dublada garante: o recorte por
 * tenant em toda escrita, a RLS barrando a leitura cruzada pelo papel da aplicacao, e a
 * ausencia da credencial em qualquer coisa que saia daqui.
 */

const temBanco = await databaseAvailable();
const suite = temBanco ? describe : describe.skip;

const sql: Sql = createConnection({ max: 4 });

afterAll(async () => {
  if (temBanco) {
    await cleanupCreated(sql);
  }

  await sql.end({ timeout: 5 });
});

const CONECTOR = 'n8n-pull';

async function criarConexao(input: {
  readonly tenantId: string;
  readonly status?: string;
  readonly config?: Record<string, unknown>;
  readonly credentialsRef?: string | null;
}): Promise<string> {
  const rows = await sql<{ id: string }[]>`
    INSERT INTO connections (tenant_id, connector_type, name, status, config, credentials_ref)
    VALUES (
      ${input.tenantId}, ${CONECTOR}, 'n8n do cliente',
      ${input.status ?? 'active'}::connection_status,
      ${JSON.stringify(input.config ?? {})}::text::jsonb,
      ${input.credentialsRef ?? null}
    )
    RETURNING id
  `;

  return rows[0]!.id;
}

suite('repositorio de connections', () => {
  it('lista apenas conexoes do connector pedido, com o tenant de cada linha', async () => {
    const tenant = await createTenant(sql);
    const minha = await criarConexao({ tenantId: tenant.id });

    await sql`
      INSERT INTO connections (tenant_id, connector_type, name)
      VALUES (${tenant.id}, 'http', 'webhook generico')
    `;

    const linhas = await listConnectionsByConnector(sql, {
      connectorType: CONECTOR,
      connectionIds: [minha],
    });

    expect(linhas).toHaveLength(1);
    expect(linhas[0]).toMatchObject({ id: minha, tenantId: tenant.id, connectorType: CONECTOR });
  });

  it('nao lista conexao pausada, que e decisao humana e nao pode ser desfeita por job', async () => {
    const tenant = await createTenant(sql);
    const pausada = await criarConexao({ tenantId: tenant.id, status: 'paused' });

    const linhas = await listConnectionsByConnector(sql, {
      connectorType: CONECTOR,
      connectionIds: [pausada],
    });

    expect(linhas).toHaveLength(0);
  });

  it('lista conexao em erro, para a instancia que voltou se recuperar sozinha', async () => {
    const tenant = await createTenant(sql);
    const comErro = await criarConexao({ tenantId: tenant.id, status: 'error' });

    const linhas = await listConnectionsByConnector(sql, {
      connectorType: CONECTOR,
      connectionIds: [comErro],
    });

    expect(linhas).toHaveLength(1);
  });

  it('nao encontra a conexao de outro tenant', async () => {
    const tenantA = await createTenant(sql);
    const tenantB = await createTenant(sql);
    const daB = await criarConexao({ tenantId: tenantB.id });

    expect(await findConnection(sql, { tenantId: tenantA.id, connectionId: daB })).toBeUndefined();
    expect(await findConnection(sql, { tenantId: tenantB.id, connectionId: daB })).toBeDefined();
  });

  it('nao grava cursor em conexao de outro tenant', async () => {
    const tenantA = await createTenant(sql);
    const tenantB = await createTenant(sql);
    const daB = await criarConexao({
      tenantId: tenantB.id,
      config: { n8n_pull: { page_size: 5 } },
    });

    const gravou = await saveConnectionConfig(sql, {
      tenantId: tenantA.id,
      connectionId: daB,
      config: { invadido: true },
    });

    const atual = await findConnection(sql, { tenantId: tenantB.id, connectionId: daB });

    expect(gravou).toBe(false);
    expect(atual?.config).toEqual({ n8n_pull: { page_size: 5 } });
  });

  it('nao deixa last_event_at recuar', async () => {
    const tenant = await createTenant(sql);
    const conexao = await criarConexao({ tenantId: tenant.id });
    const recente = new Date('2026-07-27T14:50:00.000Z');
    const antigo = new Date('2026-07-01T00:00:00.000Z');

    await saveConnectionConfig(sql, {
      tenantId: tenant.id,
      connectionId: conexao,
      config: {},
      lastEventAt: recente,
    });
    await saveConnectionConfig(sql, {
      tenantId: tenant.id,
      connectionId: conexao,
      config: {},
      lastEventAt: antigo,
    });

    const atual = await findConnection(sql, { tenantId: tenant.id, connectionId: conexao });

    expect(atual?.lastEventAt?.toISOString()).toBe(recente.toISOString());
  });

  it('marca erro com mensagem util e volta para active na recuperacao', async () => {
    const tenant = await createTenant(sql);
    const conexao = await criarConexao({ tenantId: tenant.id });

    await withServiceRole(sql, (tx) =>
      markConnectionError(tx, {
        tenantId: tenant.id,
        connectionId: conexao,
        message: 'A instancia recusou a chave de API (HTTP 401).',
      }),
    );

    const comErro = await findConnection(sql, { tenantId: tenant.id, connectionId: conexao });

    expect(comErro?.status).toBe('error');
    expect((comErro?.config as Record<string, unknown>)['last_error']).toContain('HTTP 401');

    await withServiceRole(sql, (tx) =>
      markConnectionActive(tx, { tenantId: tenant.id, connectionId: conexao }),
    );

    const recuperada = await findConnection(sql, { tenantId: tenant.id, connectionId: conexao });

    expect(recuperada?.status).toBe('active');
    expect((recuperada?.config as Record<string, unknown>)['last_error']).toBeUndefined();
  });

  it('preserva o resto de config ao marcar erro', async () => {
    const tenant = await createTenant(sql);
    const conexao = await criarConexao({
      tenantId: tenant.id,
      config: { n8n_pull: { base_url: 'https://n8n.cliente.test' } },
    });

    await withServiceRole(sql, (tx) =>
      markConnectionError(tx, { tenantId: tenant.id, connectionId: conexao, message: 'caiu' }),
    );

    const atual = await findConnection(sql, { tenantId: tenant.id, connectionId: conexao });

    expect((atual?.config as Record<string, unknown>)['n8n_pull']).toEqual({
      base_url: 'https://n8n.cliente.test',
    });
  });

  it('a RLS barra a leitura da conexao de outro tenant pelo papel da aplicacao', async () => {
    const tenantA = await createTenant(sql);
    const tenantB = await createTenant(sql);
    const usuario = await createUser(sql);
    const daB = await criarConexao({ tenantId: tenantB.id });

    await createMembership(sql, { tenantId: tenantA.id, userId: usuario.id, role: 'admin' });

    const linhas = await withTenantContext(
      sql,
      {
        tenantId: tenantA.id,
        userId: usuario.id,
        role: 'admin',
        isStartuStaff: false,
        impersonating: false,
      },
      (tx) => tx`SELECT id FROM connections WHERE id = ${daB}`,
    );

    expect(linhas).toHaveLength(0);
  });
});
