import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createConnection } from './client';
import { databaseAvailable } from './testing/database-available';
import { withTenantContext } from './context';
import { withServiceRole } from './repositories/ingest';
import { getCostBreakdown, comparisonStart } from './repositories/costs';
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
 * Integracao da leitura da tela de Custos contra o Postgres de verdade.
 *
 * O que esta suite responde nao e "a consulta roda", e sim "a consulta devolve exatamente
 * o que aquele ator pode ver, e com custo desconhecido ainda distinguivel de zero". Isso
 * so tem resposta com RLS ligada, entao sem banco a suite e pulada com aviso em vez de
 * passar em silencio (CLAUDE.md secao 6).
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

  return { from: new Date(to.getTime() - dias * DIA_MS), to };
}

function isoDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

interface RunSeed {
  readonly tenantId: string;
  readonly agentId: string;
  readonly at: Date;
  readonly costUsd?: string | null;
  readonly costBrl?: string | null;
  readonly provider?: string;
  readonly model?: string;
  readonly status?: 'success' | 'error';
}

/** Grava um run pelo mesmo caminho do worker, para o teste nao inventar estado. */
async function semearRun(seed: RunSeed): Promise<{ runId: string }> {
  const custo = seed.costUsd === undefined ? '0.002000' : seed.costUsd;

  return withServiceRole(sql, async (tx) => {
    const run = await upsertRun(tx, {
      tenantId: seed.tenantId,
      agentId: seed.agentId,
      externalRunId: `exec_${randomUUID()}`,
      eventAt: seed.at,
      status: seed.status ?? 'success',
      startedAt: seed.at,
      endedAt: new Date(seed.at.getTime() + 1_000),
      durationMs: 1_000,
      tokensIn: 100,
      tokensOut: 20,
      costUsd: custo,
      costBrl: custo === null ? null : (seed.costBrl ?? '0.010800'),
      pricingSource: custo === null ? 'unpriced' : 'catalog',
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
          provider: seed.provider ?? 'openai',
          model: seed.model ?? 'gpt-4.1-mini',
          tokensIn: 100,
          tokensOut: 20,
          tokensCached: 10,
          costUsd: custo,
        },
      ],
    });

    await upsertAgentMetricsDaily(tx, {
      tenantId: seed.tenantId,
      agentId: seed.agentId,
      day: isoDay(run.startedAt),
    });

    return { runId: run.id };
  });
}

suite('breakdown de custos', () => {
  it('nenhum tenant enxerga custo, agente, modelo nem provedor do outro', async () => {
    const [tenantA, tenantB] = await Promise.all([createTenant(sql), createTenant(sql)]);
    const [adminA, adminB] = await Promise.all([createUser(sql), createUser(sql)]);

    await Promise.all([
      createMembership(sql, { tenantId: tenantA.id, userId: adminA.id, role: 'admin' }),
      createMembership(sql, { tenantId: tenantB.id, userId: adminB.id, role: 'admin' }),
    ]);

    const agenteA = await createAgent(sql, { tenantId: tenantA.id, key: 'custo-a' });
    const agenteB = await createAgent(sql, { tenantId: tenantB.id, key: 'custo-b' });
    const agora = new Date();

    await semearRun({
      tenantId: tenantA.id,
      agentId: agenteA.id,
      at: agora,
      costUsd: '1.000000',
      provider: 'openai',
      model: 'modelo-do-a',
    });
    await semearRun({
      tenantId: tenantB.id,
      agentId: agenteB.id,
      at: agora,
      costUsd: '7.000000',
      provider: 'anthropic',
      model: 'modelo-do-b',
    });

    const ctxA = contextFor({ tenantId: tenantA.id, userId: adminA.id, role: 'admin' });
    const ctxB = contextFor({ tenantId: tenantB.id, userId: adminB.id, role: 'admin' });
    const periodo = janela();

    const custoA = await withTenantContext(sql, ctxA, (tx) => getCostBreakdown(tx, ctxA, periodo));
    const custoB = await withTenantContext(sql, ctxB, (tx) => getCostBreakdown(tx, ctxB, periodo));

    expect(custoA.totals.costUsd).toBe('1.000000');
    expect(custoA.byAgent.map((linha) => linha.key)).toEqual(['custo-a']);
    expect(custoA.byModel.map((linha) => linha.model)).toEqual(['modelo-do-a']);
    expect(custoA.byProvider.map((linha) => linha.provider)).toEqual(['openai']);

    expect(custoB.totals.costUsd).toBe('7.000000');
    expect(custoB.byAgent.map((linha) => linha.key)).toEqual(['custo-b']);
    expect(custoB.byModel.map((linha) => linha.model)).toEqual(['modelo-do-b']);
    expect(custoB.byProvider.map((linha) => linha.provider)).toEqual(['anthropic']);

    // O mes a mes tambem e por tenant: um total consolidado que atravessasse cliente
    // apareceria aqui e em lugar nenhum da tela.
    const mesA = custoA.byMonth.at(-1);
    const mesB = custoB.byMonth.at(-1);

    expect(mesA?.costUsd).toBe('1.000000');
    expect(mesB?.costUsd).toBe('7.000000');
  });

  it('member so soma custo do agente liberado para ele', async () => {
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

    await semearRun({
      tenantId: tenant.id,
      agentId: liberado.id,
      at: agora,
      costUsd: '2.000000',
      model: 'modelo-liberado',
    });
    await semearRun({
      tenantId: tenant.id,
      agentId: restrito.id,
      at: agora,
      costUsd: '5.000000',
      model: 'modelo-restrito',
    });

    const ctxAdmin = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const ctxMember = contextFor({ tenantId: tenant.id, userId: member.id, role: 'member' });
    const periodo = janela();

    const doAdmin = await withTenantContext(sql, ctxAdmin, (tx) =>
      getCostBreakdown(tx, ctxAdmin, periodo),
    );
    const doMember = await withTenantContext(sql, ctxMember, (tx) =>
      getCostBreakdown(tx, ctxMember, periodo),
    );

    expect(doAdmin.totals.costUsd).toBe('7.000000');
    // O total do member conta so o agente que ele pode abrir, e o recorte por modelo
    // acompanha: o nome do modelo do agente restrito nao pode vazar por esta tabela.
    expect(doMember.totals.costUsd).toBe('2.000000');
    expect(doMember.byAgent.map((linha) => linha.key)).toEqual(['liberado']);
    expect(doMember.byModel.map((linha) => linha.model)).toEqual(['modelo-liberado']);
  });

  it('custo desconhecido nao vira zero em nenhum dos quatro recortes', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'misto' });
    const agora = new Date();

    await semearRun({
      tenantId: tenant.id,
      agentId: agente.id,
      at: agora,
      costUsd: '3.000000',
      model: 'com-preco',
    });
    await semearRun({
      tenantId: tenant.id,
      agentId: agente.id,
      at: agora,
      costUsd: null,
      model: 'sem-preco',
    });

    const ctx = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const custo = await withTenantContext(sql, ctx, (tx) => getCostBreakdown(tx, ctx, janela()));

    expect(custo.totals.costUsd).toBe('3.000000');
    expect(custo.totals.unpricedRuns).toBe(1);

    const semPreco = custo.byModel.find((linha) => linha.model === 'sem-preco');

    // A linha do modelo sem preco existe, com custo nulo e o contador do que ficou de
    // fora. Ela sumir da tabela seria esconder consumo real.
    expect(semPreco).toBeDefined();
    expect(semPreco?.costUsd).toBeNull();
    expect(semPreco?.unpricedRuns).toBe(1);

    const agenteMisto = custo.byAgent[0];

    expect(agenteMisto?.costUsd).toBe('3.000000');
    expect(agenteMisto?.unpricedRuns).toBe(1);

    const mes = custo.byMonth.at(-1);

    expect(mes?.costUsd).toBe('3.000000');
    expect(mes?.unpricedRuns).toBe(1);
  });

  it('provedor consolida os modelos dele com soma decimal exata', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'multi-modelo' });
    const agora = new Date();

    await semearRun({
      tenantId: tenant.id,
      agentId: agente.id,
      at: agora,
      costUsd: '0.000001',
      provider: 'openai',
      model: 'modelo-um',
    });
    await semearRun({
      tenantId: tenant.id,
      agentId: agente.id,
      at: agora,
      costUsd: '0.000002',
      provider: 'openai',
      model: 'modelo-dois',
    });

    const ctx = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const custo = await withTenantContext(sql, ctx, (tx) => getCostBreakdown(tx, ctx, janela()));

    const openai = custo.byProvider.find((linha) => linha.provider === 'openai');

    expect(openai?.models).toBe(2);
    // Soma em micro unidades, e nao em ponto flutuante: 0.000001 + 0.000002 tem de dar
    // exatamente 0.000003.
    expect(openai?.costUsd).toBe('0.000003');
  });

  it('recorte por agente filtra o relatorio inteiro, e nao so a tabela de agentes', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const alvo = await createAgent(sql, { tenantId: tenant.id, key: 'alvo' });
    const outro = await createAgent(sql, { tenantId: tenant.id, key: 'outro' });
    const agora = new Date();

    await semearRun({
      tenantId: tenant.id,
      agentId: alvo.id,
      at: agora,
      costUsd: '1.000000',
      model: 'modelo-do-alvo',
    });
    await semearRun({
      tenantId: tenant.id,
      agentId: outro.id,
      at: agora,
      costUsd: '9.000000',
      model: 'modelo-do-outro',
    });

    const ctx = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const custo = await withTenantContext(sql, ctx, (tx) =>
      getCostBreakdown(tx, ctx, { ...janela(), agentId: alvo.id }),
    );

    expect(custo.totals.costUsd).toBe('1.000000');
    expect(custo.byAgent.map((linha) => linha.key)).toEqual(['alvo']);
    expect(custo.byModel.map((linha) => linha.model)).toEqual(['modelo-do-alvo']);
    expect(custo.byMonth.at(-1)?.costUsd).toBe('1.000000');
    expect(custo.filters.agentId).toBe(alvo.id);
  });

  it('mes sem execucao aparece na comparacao com custo nulo, e nao com zero', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });
    await createAgent(sql, { tenantId: tenant.id, key: 'sem-nada' });

    const ctx = contextFor({ tenantId: tenant.id, userId: admin.id, role: 'admin' });
    const periodo = janela();
    const custo = await withTenantContext(sql, ctx, (tx) =>
      getCostBreakdown(tx, ctx, { ...periodo, months: 4 }),
    );

    expect(custo.byMonth).toHaveLength(4);
    expect(custo.byMonth.every((mes) => mes.costUsd === null)).toBe(true);
    expect(custo.byMonth.every((mes) => mes.runs === 0)).toBe(true);

    // O primeiro mes da lista e exatamente o que `comparisonStart` calcula, entao a
    // janela do comparativo nao depende de existir dado.
    const inicio = comparisonStart(periodo.to, 4);

    expect(custo.byMonth[0]?.month).toBe(
      `${inicio.getUTCFullYear()}-${String(inicio.getUTCMonth() + 1).padStart(2, '0')}`,
    );
  });
});
