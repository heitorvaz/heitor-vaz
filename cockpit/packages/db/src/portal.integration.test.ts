import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createConnection } from './client';
import { databaseAvailable } from './testing/database-available';
import { withTenantContext } from './context';
import { withServiceRole } from './repositories/ingest';
import {
  getAgentDetail,
  getOverview,
  getRunDetail,
  listPortalAgents,
  listRuns,
} from './repositories/portal';
import { upsertAgentMetricsDaily, upsertRun, upsertSpans } from './repositories/telemetry';
import {
  cleanupCreated,
  contextFor,
  createAgent,
  createMembership,
  createTenant,
  createUser,
  grantAgentAccess,
} from './testing/fixtures';

/**
 * Integracao da leitura do portal contra o Postgres de verdade.
 *
 * A pergunta que esta suite responde nao e "a query roda", e sim "a query devolve
 * exatamente o que aquele ator pode ver". Isso so tem resposta com RLS ligada, entao
 * sem banco a suite e pulada com aviso em vez de passar em silencio (CLAUDE.md secao 6).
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

const DIA_MS = 24 * 60 * 60 * 1000;

function janela(dias = 30): { from: Date; to: Date } {
  const to = new Date(Date.now() + DIA_MS);
  const from = new Date(to.getTime() - dias * DIA_MS);

  return { from, to };
}

function isoDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

interface RunSeed {
  readonly tenantId: string;
  readonly agentId: string;
  readonly status: 'success' | 'error';
  readonly at: Date;
  readonly costUsd?: string | null;
  readonly durationMs?: number;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
}

/** Grava um run pelo mesmo caminho do worker, para o teste nao inventar estado. */
async function semearRun(seed: RunSeed): Promise<{ runId: string; startedAt: Date }> {
  return withServiceRole(sql, async (tx) => {
    const run = await upsertRun(tx, {
      tenantId: seed.tenantId,
      agentId: seed.agentId,
      externalRunId: `exec_${randomUUID()}`,
      eventAt: seed.at,
      status: seed.status,
      startedAt: seed.at,
      endedAt: new Date(seed.at.getTime() + (seed.durationMs ?? 1_000)),
      durationMs: seed.durationMs ?? 1_000,
      tokensIn: 100,
      tokensOut: 20,
      costUsd: seed.costUsd === undefined ? '0.001000' : seed.costUsd,
      costBrl: seed.costUsd === null ? null : '0.005400',
      pricingSource: seed.costUsd === null ? 'unpriced' : 'catalog',
      errorCode: seed.errorCode ?? null,
      errorMessage: seed.errorMessage ?? null,
    });

    await upsertSpans(tx, {
      tenantId: seed.tenantId,
      runId: run.id,
      runStartedAt: run.startedAt,
      sourceEventId: `evt_${randomUUID()}`,
      spans: [
        {
          startedAt: run.startedAt,
          sourceIndex: 0,
          seq: 0,
          type: 'llm',
          name: 'qualificacao',
          durationMs: 800,
          status: 'ok',
          provider: 'openai',
          model: 'gpt-4.1-mini',
          tokensIn: 100,
          tokensOut: 20,
          costUsd: seed.costUsd === undefined ? '0.001000' : seed.costUsd,
        },
        {
          startedAt: new Date(run.startedAt.getTime() + 900),
          sourceIndex: 1,
          seq: 1,
          type: 'tool',
          name: 'consulta_crm',
          durationMs: 120,
          status: 'ok',
        },
      ],
    });

    await upsertAgentMetricsDaily(tx, {
      tenantId: seed.tenantId,
      agentId: seed.agentId,
      day: isoDay(run.startedAt),
    });

    return { runId: run.id, startedAt: run.startedAt };
  });
}

suite('leitura do portal', () => {
  it('nenhum tenant enxerga overview, agente nem execucao do outro', async () => {
    const [tenantA, tenantB] = await Promise.all([createTenant(sql), createTenant(sql)]);
    const [adminA, adminB] = await Promise.all([createUser(sql), createUser(sql)]);

    await Promise.all([
      createMembership(sql, { tenantId: tenantA.id, userId: adminA.id, role: 'admin' }),
      createMembership(sql, { tenantId: tenantB.id, userId: adminB.id, role: 'admin' }),
    ]);

    const agenteA = await createAgent(sql, { tenantId: tenantA.id, key: 'sdr-a' });
    const agenteB = await createAgent(sql, { tenantId: tenantB.id, key: 'sdr-b' });

    const agora = new Date();
    const runA = await semearRun({
      tenantId: tenantA.id,
      agentId: agenteA.id,
      status: 'success',
      at: agora,
    });
    await semearRun({ tenantId: tenantB.id, agentId: agenteB.id, status: 'success', at: agora });

    const ctxA = contextFor({ tenantId: tenantA.id, userId: adminA.id, role: 'admin' });
    const ctxB = contextFor({ tenantId: tenantB.id, userId: adminB.id, role: 'admin' });
    const periodo = janela();

    const [overviewA, agentesA] = await withTenantContext(sql, ctxA, async (tx) => [
      await getOverview(tx, ctxA, periodo),
      await listPortalAgents(tx, ctxA, periodo),
    ]);

    expect(overviewA.totals.runs).toBe(1);
    expect(agentesA.map((a) => a.key)).toEqual(['sdr-a']);

    // O ator do tenant B, pedindo o run do tenant A pelo id exato, recebe null.
    const vazamento = await withTenantContext(sql, ctxB, (tx) =>
      getRunDetail(tx, ctxB, runA.runId, { startedAtHint: runA.startedAt }),
    );

    expect(vazamento).toBeNull();

    const agentesB = await withTenantContext(sql, ctxB, (tx) =>
      listPortalAgents(tx, ctxB, periodo),
    );

    expect(agentesB.map((a) => a.key)).toEqual(['sdr-b']);
  });

  it('member so enxerga agente liberado, e o overview dele reflete esse recorte', async () => {
    const tenant = await createTenant(sql);
    const [admin, member] = await Promise.all([createUser(sql), createUser(sql)]);

    await Promise.all([
      createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' }),
      createMembership(sql, { tenantId: tenant.id, userId: member.id, role: 'member' }),
    ]);

    const liberado = await createAgent(sql, { tenantId: tenant.id, key: 'liberado' });
    const restrito = await createAgent(sql, { tenantId: tenant.id, key: 'restrito' });

    await grantAgentAccess(sql, { tenantId: tenant.id, agentId: liberado.id, userId: member.id });

    const agora = new Date();
    await semearRun({ tenantId: tenant.id, agentId: liberado.id, status: 'success', at: agora });
    await semearRun({ tenantId: tenant.id, agentId: restrito.id, status: 'success', at: agora });

    const ctxAdmin = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const ctxMember = contextFor({ tenantId: tenant.id, userId: member.id, role: 'member' });
    const periodo = janela();

    const [agentesAdmin, overviewAdmin] = await withTenantContext(sql, ctxAdmin, async (tx) => [
      await listPortalAgents(tx, ctxAdmin, periodo),
      await getOverview(tx, ctxAdmin, periodo),
    ]);

    const [agentesMember, overviewMember, runsMember] = await withTenantContext(
      sql,
      ctxMember,
      async (tx) => [
        await listPortalAgents(tx, ctxMember, periodo),
        await getOverview(tx, ctxMember, periodo),
        await listRuns(tx, ctxMember, periodo),
      ],
    );

    expect(agentesAdmin.map((a) => a.key).sort()).toEqual(['liberado', 'restrito']);
    expect(agentesMember.map((a) => a.key)).toEqual(['liberado']);

    expect(overviewAdmin.totals.runs).toBe(2);
    // O total do member conta apenas o agente que ele pode abrir. Numero maior que isso
    // seria um total que ele nao consegue auditar.
    expect(overviewMember.totals.runs).toBe(1);

    expect(runsMember.items).toHaveLength(1);
    expect(runsMember.items[0]?.agentKey).toBe('liberado');
  });

  it('custo desconhecido nao vira zero e o total avisa que esta incompleto', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'misto' });
    const agora = new Date();

    await semearRun({
      tenantId: tenant.id,
      agentId: agente.id,
      status: 'success',
      at: agora,
      costUsd: '0.002000',
    });
    await semearRun({
      tenantId: tenant.id,
      agentId: agente.id,
      status: 'success',
      at: agora,
      costUsd: null,
    });

    const ctx = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const overview = await withTenantContext(sql, ctx, (tx) => getOverview(tx, ctx, janela()));

    expect(overview.totals.runs).toBe(2);
    // A soma traz apenas o run precificado. O que impede isso de virar mentira e o
    // contador ao lado, que diz quantos ficaram de fora (DESIGN_BRIEF.md secao 9.1).
    expect(overview.totals.costUsd).toBe('0.002000');
    expect(overview.totals.unpricedRuns).toBe(1);
  });

  it('periodo sem nenhum run precificado devolve custo nulo, nunca zero', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sem-preco' });

    await semearRun({
      tenantId: tenant.id,
      agentId: agente.id,
      status: 'success',
      at: new Date(),
      costUsd: null,
    });

    const ctx = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const overview = await withTenantContext(sql, ctx, (tx) => getOverview(tx, ctx, janela()));

    expect(overview.totals.costUsd).toBeNull();
    expect(overview.totals.unpricedRuns).toBe(1);
  });

  it('erros repetidos viram uma linha com contador, e nao uma linha por execucao', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'falhando' });
    const agora = new Date();

    // Mesma causa, identificadores diferentes em cada execucao. A assinatura precisa
    // colapsar os tres numa linha so (DESIGN_BRIEF.md secao 6).
    for (const id of ['4821', '9930', '1177']) {
      await semearRun({
        tenantId: tenant.id,
        agentId: agente.id,
        status: 'error',
        at: agora,
        errorCode: 'CRM_TIMEOUT',
        errorMessage: `timeout ao consultar o lead ${id}`,
      });
    }

    const ctx = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const detalhe = await withTenantContext(sql, ctx, (tx) =>
      getAgentDetail(tx, ctx, agente.id, janela()),
    );

    expect(detalhe).not.toBeNull();
    expect(detalhe?.errorSignatures).toHaveLength(1);
    expect(detalhe?.errorSignatures[0]?.runs).toBe(3);
    expect(detalhe?.errorSignatures[0]?.code).toBe('CRM_TIMEOUT');
    expect(detalhe?.errorSignatures[0]?.signature).toBe('timeout ao consultar o lead #');
  });

  it('agente descoberto sem nenhuma execucao continua aparecendo na lista', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });
    await createAgent(sql, { tenantId: tenant.id, key: 'recem-descoberto' });

    const ctx = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const agentes = await withTenantContext(sql, ctx, (tx) => listPortalAgents(tx, ctx, janela()));

    expect(agentes).toHaveLength(1);
    expect(agentes[0]?.key).toBe('recem-descoberto');
    expect(agentes[0]?.runs).toBe(0);
    // Zero execucao e zero custo sao coisas diferentes: nao ha custo a mostrar.
    expect(agentes[0]?.costUsd).toBeNull();
  });

  it('detalhe da execucao traz os spans na ordem da waterfall', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'com-spans' });
    const run = await semearRun({
      tenantId: tenant.id,
      agentId: agente.id,
      status: 'success',
      at: new Date(),
    });

    const ctx = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const detalhe = await withTenantContext(sql, ctx, (tx) =>
      getRunDetail(tx, ctx, run.runId, { startedAtHint: run.startedAt }),
    );

    expect(detalhe?.spans.map((s) => s.name)).toEqual(['qualificacao', 'consulta_crm']);
    expect(detalhe?.spans[0]?.type).toBe('llm');
    expect(detalhe?.spans[0]?.model).toBe('gpt-4.1-mini');
    // O passo de tool nao tem custo porque nao consome token. Isso e ausencia
    // legitima, e nao custo desconhecido, entao nao entra em `unpricedSpans`.
    expect(detalhe?.spans[1]?.costUsd).toBeNull();
    expect(detalhe?.unpricedSpans).toBe(0);
  });

  it('paginacao nao pula execucoes que comecaram no mesmo instante', async () => {
    // Regressao. Um cursor apenas por `started_at` usa `started_at < before` e descarta
    // toda linha que empata com o ultimo item da pagina anterior. Tres execucoes no
    // mesmo milissegundo, paginadas de duas em duas, sumiriam com a terceira sem
    // nenhum erro em lugar nenhum: a lista simplesmente terminaria cedo.
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'empatados' });
    const mesmoInstante = new Date();

    for (let i = 0; i < 3; i += 1) {
      await semearRun({
        tenantId: tenant.id,
        agentId: agente.id,
        status: 'success',
        at: mesmoInstante,
      });
    }

    const ctx = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const periodo = janela();

    const primeira = await withTenantContext(sql, ctx, (tx) =>
      listRuns(tx, ctx, { ...periodo, limit: 2 }),
    );

    expect(primeira.items).toHaveLength(2);
    expect(primeira.nextBeforeId).not.toBeNull();

    const segunda = await withTenantContext(sql, ctx, (tx) =>
      listRuns(tx, ctx, {
        ...periodo,
        limit: 2,
        before: primeira.nextBefore,
        beforeId: primeira.nextBeforeId,
      }),
    );

    const ids = [...primeira.items, ...segunda.items].map((r) => r.id);

    expect(new Set(ids).size).toBe(3);
  });

  it('dica de particao errada nao transforma execucao existente em 404', async () => {
    // A dica vem da URL. Um link colado a mao, truncado ou com o instante de outra
    // execucao nao pode fazer o portal afirmar que a execucao nao existe.
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'dica-errada' });
    const run = await semearRun({
      tenantId: tenant.id,
      agentId: agente.id,
      status: 'success',
      at: new Date(),
    });

    const ctx = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const comDicaErrada = await withTenantContext(sql, ctx, (tx) =>
      getRunDetail(tx, ctx, run.runId, {
        startedAtHint: new Date(run.startedAt.getTime() - 5 * 24 * 60 * 60 * 1000),
      }),
    );

    expect(comDicaErrada?.id).toBe(run.runId);

    const semDica = await withTenantContext(sql, ctx, (tx) => getRunDetail(tx, ctx, run.runId, {}));

    expect(semDica?.id).toBe(run.runId);
  });

  it('o fallback de janela larga nao passa por cima do isolamento entre tenants', async () => {
    // O caminho novo faz uma segunda consulta. Ela precisa carregar o mesmo filtro por
    // tenant da primeira, senao o fallback vira justamente o buraco que a dica evitava.
    const [tenantA, tenantB] = await Promise.all([createTenant(sql), createTenant(sql)]);
    const [adminA, adminB] = await Promise.all([createUser(sql), createUser(sql)]);

    await Promise.all([
      createMembership(sql, { tenantId: tenantA.id, userId: adminA.id, role: 'admin' }),
      createMembership(sql, { tenantId: tenantB.id, userId: adminB.id, role: 'admin' }),
    ]);

    const agenteA = await createAgent(sql, { tenantId: tenantA.id, key: 'alvo' });
    const run = await semearRun({
      tenantId: tenantA.id,
      agentId: agenteA.id,
      status: 'success',
      at: new Date(),
    });

    const ctxB = contextFor({ tenantId: tenantB.id, userId: adminB.id, role: 'admin' });

    const semDica = await withTenantContext(sql, ctxB, (tx) =>
      getRunDetail(tx, ctxB, run.runId, {}),
    );

    expect(semDica).toBeNull();
  });

  it('paginacao por cursor nao repete nem pula execucao', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'paginado' });
    const base = Date.now();

    for (let i = 0; i < 5; i += 1) {
      await semearRun({
        tenantId: tenant.id,
        agentId: agente.id,
        status: 'success',
        at: new Date(base - i * 60_000),
      });
    }

    const ctx = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const periodo = janela();

    const primeira = await withTenantContext(sql, ctx, (tx) =>
      listRuns(tx, ctx, { ...periodo, limit: 2 }),
    );

    expect(primeira.items).toHaveLength(2);
    expect(primeira.nextBefore).not.toBeNull();

    const segunda = await withTenantContext(sql, ctx, (tx) =>
      listRuns(tx, ctx, {
        ...periodo,
        limit: 2,
        before: primeira.nextBefore,
        beforeId: primeira.nextBeforeId,
      }),
    );

    const ids = [...primeira.items, ...segunda.items].map((r) => r.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(4);
  });
});
