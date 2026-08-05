import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createConnection } from './client';
import { databaseAvailable } from './testing/database-available';
import { withUserSession } from './context';
import { withServiceRole } from './repositories/ingest';
import { upsertRun, upsertSpans } from './repositories/telemetry';
import { NotStartuStaffError } from './repositories/impersonation';
import {
  createModelPrice,
  findStartuStaffFlag,
  inviteFirstAdmin,
  listConsoleTenants,
  listModelPricing,
  listParsingErrors,
  listUnpricedModels,
  provisionTenant,
  withConsoleSession,
} from './repositories/console';
import {
  cleanupCreated,
  createAgent,
  createMembership,
  createTenant,
  createUser,
} from './testing/fixtures';

/**
 * Console StartU, area cross tenant (ARCHITECTURE.md secao 6).
 *
 * A leitura do console e a unica do sistema que atravessa tenants, entao ela e tambem a
 * mais perigosa. Os testes abaixo cobrem os dois lados da mesma moeda:
 *
 * 1. staff enxerga os dois tenants pela sessao de console, sem filtro de tenant na query
 * 2. quem nao e staff nao enxerga **nada** por esse caminho, e a tentativa de abrir a
 *    sessao de console e recusada antes de qualquer leitura
 *
 * O segundo caso e o teste de isolamento exigido pelo CLAUDE.md secao 6 para todo
 * caminho de dado novo: dois tenants, um admin tenta chegar ao dado do outro, e o que
 * volta e recusa, nunca a linha do vizinho.
 */

const temBanco = await databaseAvailable();
const suite = temBanco ? describe : describe.skip;

const sql: Sql = createConnection({ max: 4 });

const PERIODO = {
  from: new Date(Date.UTC(2026, 0, 1)),
  to: new Date(Date.UTC(2030, 0, 1)),
  monthFrom: new Date(Date.UTC(2026, 0, 1)),
  silenceBefore: new Date(Date.UTC(2026, 0, 1)),
};

/**
 * Tenants criados pelo proprio provisionamento, e portanto fora do fixture.
 *
 * Sem esta lista eles sobrariam no banco compartilhado pelas outras suites.
 */
const tenantsProvisionados: string[] = [];

/**
 * Atores desta suite, para limpar a auditoria de acao global.
 *
 * `model_pricing` e catalogo sem tenant, entao o `audit_log` dela nasce com `tenant_id`
 * nulo e a limpeza por tenant nao alcanca. Sem esta lista as linhas ficariam no banco
 * compartilhado pelas outras suites.
 */
const atores: string[] = [];

afterAll(async () => {
  if (temBanco) {
    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE cockpit_maintenance');

      if (tenantsProvisionados.length > 0) {
        await tx`DELETE FROM audit_log WHERE tenant_id = ANY(${tenantsProvisionados})`;
      }

      if (atores.length > 0) {
        await tx`DELETE FROM audit_log WHERE tenant_id IS NULL AND actor_id = ANY(${atores})`;
      }
    });

    if (tenantsProvisionados.length > 0) {
      await sql`DELETE FROM tenants WHERE id = ANY(${tenantsProvisionados})`;
    }

    await cleanupCreated(sql);
  }

  await sql.end({ timeout: 5 });
});

suite('sessao de console', () => {
  it('staff abre a sessao e enxerga os tenants dos outros; admin comum e recusado', async () => {
    const [alfa, beta] = await Promise.all([createTenant(sql), createTenant(sql)]);
    const [staff, adminAlfa] = await Promise.all([
      createUser(sql, { isStartuStaff: true }),
      createUser(sql),
    ]);

    await createMembership(sql, { tenantId: alfa.id, userId: adminAlfa.id, role: 'admin' });

    const visto = await withConsoleSession(sql, { userId: staff.id }, (tx, context) =>
      listConsoleTenants(tx, context, PERIODO),
    );

    const ids = visto.tenants.map((linha) => linha.id);

    expect(ids).toContain(alfa.id);
    expect(ids).toContain(beta.id);

    // O admin de alfa nao entra no console. A recusa acontece antes da leitura, entao
    // ele nem chega a ver a lista vazia: ele ve um erro de acesso.
    await expect(
      withConsoleSession(sql, { userId: adminAlfa.id }, (tx, context) =>
        listConsoleTenants(tx, context, PERIODO),
      ),
    ).rejects.toBeInstanceOf(NotStartuStaffError);
  });

  it('a RLS barra o admin comum mesmo se ele driblar a guarda da aplicacao', async () => {
    const [alfa, beta] = await Promise.all([createTenant(sql), createTenant(sql)]);
    const adminAlfa = await createUser(sql);

    await createMembership(sql, { tenantId: alfa.id, userId: adminAlfa.id, role: 'admin' });
    await createAgent(sql, { tenantId: beta.id, key: 'agente-do-beta' });

    // Sessao crua, sem passar pela guarda: e o cenario de alguem chamando o repositorio
    // direto. A segunda camada precisa segurar sozinha.
    const alcance = await withUserSession(sql, adminAlfa.id, async (tx) => {
      const tenants = await tx<{ id: string }[]>`SELECT id FROM tenants`;
      const agentes = await tx<{ key: string }[]>`SELECT key FROM agents`;
      const precos = await tx<{ id: string }[]>`SELECT id FROM model_pricing`;

      return { tenants: tenants.map((t) => t.id), agentes: agentes.map((a) => a.key), precos };
    });

    expect(alcance.tenants).toContain(alfa.id);
    expect(alcance.tenants).not.toContain(beta.id);
    expect(alcance.agentes).not.toContain('agente-do-beta');
    // Catalogo de precos e global e legivel por qualquer sessao autenticada, mas a
    // escrita e so do staff (migration 0008).
    expect(Array.isArray(alcance.precos)).toBe(true);
  });

  it('findStartuStaffFlag responde pelo banco, e nao pelo que o chamador afirma', async () => {
    const [staff, comum] = await Promise.all([
      createUser(sql, { isStartuStaff: true }),
      createUser(sql),
    ]);

    await expect(findStartuStaffFlag(sql, staff.id)).resolves.toBe(true);
    await expect(findStartuStaffFlag(sql, comum.id)).resolves.toBe(false);
  });
});

suite('provisionamento pelo console', () => {
  it('cria o tenant, convida o primeiro admin e grava audit_log com o tenant alvo', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const futuroAdmin = await createUser(sql);
    const slug = `prov-${staff.id.slice(0, 8)}`;

    const criado = await withConsoleSession(
      sql,
      { userId: staff.id, ip: '203.0.113.7' },
      (tx, ctx) =>
        provisionTenant(tx, ctx, {
          slug,
          name: 'Cliente Provisionado',
          adminEmail: futuroAdmin.email,
        }),
    );

    registrarTenant(criado.id);

    expect(criado.slug).toBe(slug);
    expect(criado.firstAdmin).toEqual({
      status: 'invited',
      userId: futuroAdmin.id,
      membershipId: expect.any(String),
    });

    const registros = await auditoriaDo(criado.id);

    expect(registros.map((linha) => linha.action)).toEqual(
      expect.arrayContaining(['tenant.provisioned', 'membership.invited']),
    );

    const provisionamento = registros.find((linha) => linha.action === 'tenant.provisioned');

    expect(provisionamento?.tenant_id).toBe(criado.id);
    expect(provisionamento?.target_id).toBe(criado.id);
    expect(provisionamento?.actor_type).toBe('startu');
    expect(provisionamento?.actor_id).toBe(staff.id);
    expect(provisionamento?.ip).toBe('203.0.113.7');

    // O diff precisa ser consultavel no banco, e nao um texto JSON dentro de uma coluna
    // jsonb. `after->>'slug'` so responde se o valor tiver entrado como objeto, e a
    // regra 4 do CLAUDE.md pede o diff, nao uma string opaca com cara de diff.
    const diff = await sql<{ tipo: string; slug: string | null }[]>`
      SELECT jsonb_typeof(after) AS tipo, after->>'slug' AS slug
      FROM audit_log
      WHERE tenant_id = ${criado.id} AND action = 'tenant.provisioned'
    `;

    expect(diff[0]?.tipo).toBe('object');
    expect(diff[0]?.slug).toBe(slug);
  });

  it('conta inexistente nao vira usuario fantasma: o tenant nasce sem admin e diz isso', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const slug = `sem-admin-${staff.id.slice(0, 8)}`;

    const criado = await withConsoleSession(sql, { userId: staff.id }, (tx, ctx) =>
      provisionTenant(tx, ctx, {
        slug,
        name: 'Cliente Sem Conta',
        adminEmail: 'ninguem@exemplo.test',
      }),
    );

    registrarTenant(criado.id);

    expect(criado.firstAdmin).toEqual({ status: 'account_missing', email: 'ninguem@exemplo.test' });

    const usuarios = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total FROM users WHERE email = 'ninguem@exemplo.test'
    `;

    expect(usuarios[0]?.total).toBe('0');
  });

  it('convite do primeiro admin pode ser refeito depois, e tambem grava auditoria', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const tenant = await createTenant(sql);
    const pessoa = await createUser(sql);

    const resultado = await withConsoleSession(sql, { userId: staff.id }, (tx, ctx) =>
      inviteFirstAdmin(tx, ctx, { tenantId: tenant.id, email: pessoa.email }),
    );

    expect(resultado.status).toBe('invited');

    const registros = await auditoriaDo(tenant.id);

    expect(registros.map((linha) => linha.action)).toContain('membership.invited');

    // Repetir o convite nao duplica membership nem inventa um segundo admin.
    const repetido = await withConsoleSession(sql, { userId: staff.id }, (tx, ctx) =>
      inviteFirstAdmin(tx, ctx, { tenantId: tenant.id, email: pessoa.email }),
    );

    expect(repetido.status).toBe('already_member');
  });

  it('admin comum nao provisiona tenant nenhum', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    await expect(
      withConsoleSession(sql, { userId: admin.id }, (tx, ctx) =>
        provisionTenant(tx, ctx, { slug: 'nao-deve-existir', name: 'Nao Deve Existir' }),
      ),
    ).rejects.toBeInstanceOf(NotStartuStaffError);

    const existe = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total FROM tenants WHERE slug = 'nao-deve-existir'
    `;

    expect(existe[0]?.total).toBe('0');
  });
});

suite('catalogo de precos pelo console', () => {
  it('cadastra vigencia nova, fecha a anterior e nao toca em custo ja calculado', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const modelo = `modelo-teste-${staff.id.slice(0, 8)}`;

    atores.push(staff.id);

    const antigo = await withConsoleSession(sql, { userId: staff.id }, (tx, ctx) =>
      createModelPrice(tx, ctx, {
        provider: 'openai',
        model: modelo,
        effectiveFrom: '2026-01-01',
        inputPer1m: '1.000000',
        outputPer1m: '2.000000',
      }),
    );

    const novo = await withConsoleSession(sql, { userId: staff.id }, (tx, ctx) =>
      createModelPrice(tx, ctx, {
        provider: 'openai',
        model: modelo,
        effectiveFrom: '2026-06-01',
        inputPer1m: '1.500000',
        outputPer1m: '3.000000',
      }),
    );

    const catalogo = await withConsoleSession(sql, { userId: staff.id }, (tx, ctx) =>
      listModelPricing(tx, ctx, { model: modelo }),
    );

    const anterior = catalogo.find((linha) => linha.id === antigo.id);
    const vigente = catalogo.find((linha) => linha.id === novo.id);

    // A vigencia anterior e fechada na data em que a nova comeca, e as tarifas dela
    // continuam exatamente as mesmas: o custo de um run de marco nao muda.
    expect(anterior?.effectiveTo).toBe('2026-06-01');
    expect(anterior?.inputPer1m).toBe('1.000000');
    expect(vigente?.effectiveTo).toBeNull();

    const registros = await auditoriaGlobal(staff.id);

    expect(registros.map((linha) => linha.action)).toEqual(
      expect.arrayContaining(['model_pricing.created', 'model_pricing.period_closed']),
    );

    await sql`DELETE FROM model_pricing WHERE model = ${modelo}`;
  });

  it('admin comum nao escreve no catalogo, nem pela aplicacao nem pela RLS', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    await expect(
      withConsoleSession(sql, { userId: admin.id }, (tx, ctx) =>
        createModelPrice(tx, ctx, {
          provider: 'openai',
          model: 'nao-deve-entrar',
          effectiveFrom: '2026-01-01',
          inputPer1m: '1.000000',
          outputPer1m: '2.000000',
        }),
      ),
    ).rejects.toBeInstanceOf(NotStartuStaffError);

    // Segunda camada: mesmo escrevendo direto na tabela, a policy
    // `model_pricing_staff_write` exige `app.is_startu_staff()` no WITH CHECK.
    await expect(
      withUserSession(
        sql,
        admin.id,
        (tx) => tx`
          INSERT INTO model_pricing (provider, model, effective_from, input_per_1m, output_per_1m)
          VALUES ('openai', 'nao-deve-entrar-rls', '2026-01-01', 1, 2)
        `,
      ),
    ).rejects.toThrow(/row-level security/i);

    const total = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total FROM model_pricing WHERE model LIKE 'nao-deve-entrar%'
    `;

    expect(total[0]?.total).toBe('0');
  });
});

suite('filas do console', () => {
  it('a fila de modelos sem preco agrupa por provider e modelo, atravessando tenants', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const [alfa, beta] = await Promise.all([createTenant(sql), createTenant(sql)]);

    const [agenteAlfa, agenteBeta] = await Promise.all([
      createAgent(sql, { tenantId: alfa.id, key: 'sdr-alfa' }),
      createAgent(sql, { tenantId: beta.id, key: 'sdr-beta' }),
    ]);

    const modelo = `modelo-novo-${staff.id.slice(0, 8)}`;

    await semearRunSemPreco({ tenantId: alfa.id, agentId: agenteAlfa.id, model: modelo });
    await semearRunSemPreco({ tenantId: beta.id, agentId: agenteBeta.id, model: modelo });
    // Execucao sem preco e sem nenhum passo de modelo: nao cabe no agrupamento e por
    // isso precisa aparecer separada, e nao sumir.
    await semearRunSemPreco({ tenantId: alfa.id, agentId: agenteAlfa.id, model: null });

    const fila = await withConsoleSession(sql, { userId: staff.id }, (tx, ctx) =>
      listUnpricedModels(tx, ctx, PERIODO),
    );

    const linha = fila.models.find((item) => item.model === modelo);

    expect(linha).toBeDefined();
    expect(linha?.provider).toBe('openai');
    expect(linha?.tenants).toBe(2);
    expect(linha?.runs).toBe(2);
    expect(fila.runsWithoutModel).toBeGreaterThanOrEqual(1);
  });

  it('a fila de parsing traz o motivo e a referencia, nunca o payload', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const tenant = await createTenant(sql);
    const conexao = await criarConexao(tenant.id, 'conexao com evento torto');

    await sql`
      INSERT INTO events_raw (
        tenant_id, connection_id, external_event_id, event_type, error, payload_ref
      )
      VALUES (
        ${tenant.id}, ${conexao}, 'evt-torto-1', 'run.finished',
        'ZodError: run.status invalido', 'events/2026/07/evt-torto-1.json'
      )
    `;

    const fila = await withConsoleSession(sql, { userId: staff.id }, (tx, ctx) =>
      listParsingErrors(tx, ctx, PERIODO),
    );

    const linha = fila.find((item) => item.externalEventId === 'evt-torto-1');

    expect(linha?.error).toContain('ZodError');
    expect(linha?.payloadRef).toBe('events/2026/07/evt-torto-1.json');
    expect(linha?.tenantName).toBe(tenant.slug);
    expect(linha?.connectionName).toBe('conexao com evento torto');

    // Nenhuma linha carrega payload bruto: so referencia e metadado (CLAUDE.md secao 4,
    // regra 3). A asercao e sobre a forma devolvida, e nao sobre a intencao da query.
    for (const item of fila) {
      expect(Object.keys(item)).not.toContain('payload');
    }
  });

  it('admin comum nao alcanca a fila de erro de parsing de outro tenant', async () => {
    const [alfa, beta] = await Promise.all([createTenant(sql), createTenant(sql)]);
    const adminAlfa = await createUser(sql);

    await createMembership(sql, { tenantId: alfa.id, userId: adminAlfa.id, role: 'admin' });

    const conexao = await criarConexao(beta.id, 'conexao do beta');

    await sql`
      INSERT INTO events_raw (tenant_id, connection_id, external_event_id, event_type, error)
      VALUES (${beta.id}, ${conexao}, 'evt-beta-1', 'run.finished', 'ZodError: evento invalido')
    `;

    const alcance = await withUserSession(sql, adminAlfa.id, async (tx) => {
      return tx<{ id: string }[]>`SELECT id FROM events_raw WHERE tenant_id = ${beta.id}`;
    });

    expect(alcance).toEqual([]);
  });
});

async function criarConexao(tenantId: string, nome: string): Promise<string> {
  const rows = await sql<{ id: string }[]>`
    INSERT INTO connections (tenant_id, connector_type, name)
    VALUES (${tenantId}, 'http', ${nome})
    RETURNING id
  `;

  return rows[0]!.id;
}

/**
 * Grava uma execucao sem preco pelo mesmo caminho do worker.
 *
 * `model: null` produz o caso do run sem nenhum passo de modelo, que e o que a fila
 * precisa contar separadamente em vez de esconder.
 */
async function semearRunSemPreco(input: {
  readonly tenantId: string;
  readonly agentId: string;
  readonly model: string | null;
}): Promise<void> {
  const at = new Date(Date.UTC(2026, 6, 15, 12));

  await withServiceRole(sql, async (tx) => {
    const run = await upsertRun(tx, {
      tenantId: input.tenantId,
      agentId: input.agentId,
      externalRunId: `exec_${randomUUID()}`,
      eventAt: at,
      status: 'success',
      startedAt: at,
      endedAt: new Date(at.getTime() + 1_000),
      durationMs: 1_000,
      tokensIn: 400,
      tokensOut: 90,
      costUsd: null,
      costBrl: null,
      pricingSource: 'unpriced',
    });

    await upsertSpans(tx, {
      tenantId: input.tenantId,
      runId: run.id,
      runStartedAt: run.startedAt,
      sourceEventId: `evt_${randomUUID()}`,
      spans:
        input.model === null
          ? [
              {
                startedAt: run.startedAt,
                sourceIndex: 0,
                seq: 0,
                type: 'tool',
                name: 'consulta_crm',
                durationMs: 120,
                status: 'ok',
              },
            ]
          : [
              {
                startedAt: run.startedAt,
                sourceIndex: 0,
                seq: 0,
                type: 'llm',
                name: 'qualificacao',
                durationMs: 800,
                status: 'ok',
                provider: 'openai',
                model: input.model,
                tokensIn: 400,
                tokensOut: 90,
                costUsd: null,
              },
            ],
    });
  });
}

function registrarTenant(id: string): void {
  tenantsProvisionados.push(id);
}

async function auditoriaDo(tenantId: string): Promise<
  readonly {
    action: string;
    tenant_id: string | null;
    target_id: string | null;
    actor_type: string;
    actor_id: string | null;
    ip: string | null;
  }[]
> {
  return sql`
    SELECT action, tenant_id, target_id, actor_type::text AS actor_type, actor_id, host(ip) AS ip
    FROM audit_log
    WHERE tenant_id = ${tenantId}
    ORDER BY at
  `;
}

async function auditoriaGlobal(
  actorId: string,
): Promise<readonly { action: string; tenant_id: string | null }[]> {
  return sql`
    SELECT action, tenant_id
    FROM audit_log
    WHERE actor_id = ${actorId} AND tenant_id IS NULL
    ORDER BY at
  `;
}
