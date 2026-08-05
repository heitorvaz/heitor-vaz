import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Sql } from 'postgres';
import {
  createConnection,
  upsertAgentMetricsDaily,
  upsertRun,
  upsertSpans,
  withServiceRole,
  type TenantContext,
} from '@cockpit/db';
import { databaseAvailable } from '@cockpit/db/testing/database-available';
import {
  cleanupCreated,
  createAgent,
  createMembership,
  createTenant,
  createUser,
  grantAgentAccess,
} from '@cockpit/db/testing/fixtures';
import { createCaller } from '@/server/trpc/root';
import { buildCostReport } from '@/lib/cost-report';
import { buildCostCsv } from '@/server/costs/csv';
import { buildCostPdf } from '@/server/costs/pdf';
import {
  AgentCostTable,
  ModelCostTable,
  MonthlyComparison,
  ProviderCostTable,
} from './cost-breakdown';

/**
 * A tela de Custos e os dois exports, do banco ate o arquivo entregue.
 *
 * O criterio de aceite do PR e "o export bate com o que esta na tela, com o mesmo filtro
 * aplicado". Um teste que so conferisse o retorno da consulta nao provaria isso: a tela
 * pode receber o dado certo e imprimir outra coisa, e o export pode reler o banco por
 * conta propria. Por isso a asercao aqui e sobre as duas saidas finais, o HTML entregue e
 * o CSV entregue, geradas a partir do mesmo ator, do mesmo caller e do mesmo filtro.
 *
 * O caminho e o mesmo de `agents-list.integration.test.tsx`: ator real, RLS ligada, e o
 * mesmo router que a rota chama.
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

function isoDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

function callerDe(tenant: TenantContext): ReturnType<typeof createCaller> {
  return createCaller({ headers: new Headers(), tenant });
}

function contexto(tenantId: string, userId: string, role: 'admin' | 'member'): TenantContext {
  return {
    tenantId,
    userId,
    role,
    isStartuStaff: false,
    impersonating: false,
    ip: '203.0.113.10',
  };
}

async function semearRun(seed: {
  readonly tenantId: string;
  readonly agentId: string;
  readonly at: Date;
  readonly costUsd: string | null;
  readonly model: string;
  readonly provider?: string;
}): Promise<void> {
  await withServiceRole(sql, async (tx) => {
    const run = await upsertRun(tx, {
      tenantId: seed.tenantId,
      agentId: seed.agentId,
      externalRunId: `exec_${randomUUID()}`,
      eventAt: seed.at,
      status: 'success',
      startedAt: seed.at,
      endedAt: new Date(seed.at.getTime() + 1_000),
      durationMs: 1_000,
      tokensIn: 1_000,
      tokensOut: 200,
      costUsd: seed.costUsd,
      costBrl: seed.costUsd === null ? null : '0.054000',
      pricingSource: seed.costUsd === null ? 'unpriced' : 'catalog',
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
          name: 'passo',
          durationMs: 800,
          status: 'ok',
          provider: seed.provider ?? 'openai',
          model: seed.model,
          tokensIn: 1_000,
          tokensOut: 200,
          costUsd: seed.costUsd,
        },
      ],
    });

    await upsertAgentMetricsDaily(tx, {
      tenantId: seed.tenantId,
      agentId: seed.agentId,
      day: isoDay(run.startedAt),
    });
  });
}

suite('tela de custos e export', () => {
  it('o CSV e o PDF saem do mesmo recorte que a tela, com o mesmo filtro', async () => {
    const tenant = await createTenant(sql, { name: 'Cliente do Custo' });
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const caro = await createAgent(sql, { tenantId: tenant.id, key: 'agente-caro' });
    const barato = await createAgent(sql, { tenantId: tenant.id, key: 'agente-barato' });
    const agora = new Date();

    await semearRun({
      tenantId: tenant.id,
      agentId: caro.id,
      at: agora,
      costUsd: '12.500000',
      model: 'modelo-caro',
      provider: 'openai',
    });
    await semearRun({
      tenantId: tenant.id,
      agentId: barato.id,
      at: agora,
      costUsd: '0.250000',
      model: 'modelo-barato',
      provider: 'anthropic',
    });

    const ctx = contexto(tenant.id, admin.id, 'admin');
    const caller = callerDe(ctx);
    const filtro = { days: 30, agentId: null, months: 6 } as const;

    const daTela = await caller.portal.costs(filtro);
    const doExport = await caller.portal.costsExport({ ...filtro, format: 'csv' });

    // Mesma leitura, mesmo recorte: o objeto que a tela desenha e o que o arquivo escreve.
    expect(doExport.totals).toEqual(daTela.totals);
    expect(doExport.byAgent).toEqual(daTela.byAgent);
    expect(doExport.byModel).toEqual(daTela.byModel);
    expect(doExport.byProvider).toEqual(daTela.byProvider);
    expect(doExport.byMonth).toEqual(daTela.byMonth);
    expect(doExport.byDay).toEqual(daTela.byDay);

    const html = [
      renderToStaticMarkup(<AgentCostTable linhas={daTela.byAgent} />),
      renderToStaticMarkup(<ModelCostTable linhas={daTela.byModel} />),
      renderToStaticMarkup(<ProviderCostTable linhas={daTela.byProvider} />),
      renderToStaticMarkup(<MonthlyComparison meses={daTela.byMonth} />),
    ].join('');

    const csv = buildCostCsv(
      buildCostReport({
        breakdown: doExport,
        days: filtro.days,
        agentLabel: null,
        generatedAt: agora,
      }),
    );

    // O total da tela e o total do arquivo sao o mesmo numero, escrito nos dois formatos
    // que cada superficie usa: moeda formatada na tela, decimal com virgula na planilha.
    expect(daTela.totals.costUsd).toBe('12.750000');
    expect(csv).toContain('12,750000');

    for (const chave of ['agente-caro', 'agente-barato']) {
      expect(html).toContain(chave);
      expect(csv).toContain(chave);
    }

    for (const modelo of ['modelo-caro', 'modelo-barato']) {
      expect(html).toContain(modelo);
      expect(csv).toContain(modelo);
    }

    // O agente mais caro vem primeiro nos dois, porque a ordenacao mora no repositorio, e
    // nao em cada superficie.
    expect(html.indexOf('agente-caro')).toBeLessThan(html.indexOf('agente-barato'));
    expect(csv.indexOf('agente-caro')).toBeLessThan(csv.indexOf('agente-barato'));

    const pdf = await buildCostPdf(
      buildCostReport({
        breakdown: doExport,
        days: filtro.days,
        agentLabel: null,
        generatedAt: agora,
      }),
    );

    // O PDF e um documento de verdade, gerado sem navegador sem cabeca.
    expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe('%PDF-');
    expect(pdf.byteLength).toBeGreaterThan(1_000);
  });

  it('o filtro por agente vale para a tela e para o arquivo do mesmo jeito', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const alvo = await createAgent(sql, { tenantId: tenant.id, key: 'alvo-do-filtro' });
    const fora = await createAgent(sql, { tenantId: tenant.id, key: 'fora-do-filtro' });
    const agora = new Date();

    await semearRun({
      tenantId: tenant.id,
      agentId: alvo.id,
      at: agora,
      costUsd: '4.000000',
      model: 'modelo-do-alvo',
    });
    await semearRun({
      tenantId: tenant.id,
      agentId: fora.id,
      at: agora,
      costUsd: '6.000000',
      model: 'modelo-de-fora',
    });

    const caller = callerDe(contexto(tenant.id, admin.id, 'admin'));
    const filtro = { days: 30, agentId: alvo.id, months: 6 } as const;

    const daTela = await caller.portal.costs(filtro);
    const doExport = await caller.portal.costsExport({ ...filtro, format: 'csv' });

    const html = renderToStaticMarkup(<AgentCostTable linhas={daTela.byAgent} />);
    const csv = buildCostCsv(
      buildCostReport({
        breakdown: doExport,
        days: filtro.days,
        agentLabel: 'alvo-do-filtro',
        generatedAt: agora,
      }),
    );

    expect(daTela.totals.costUsd).toBe('4.000000');
    expect(csv).toContain('4,000000');
    expect(html).toContain('alvo-do-filtro');
    expect(html).not.toContain('fora-do-filtro');
    // O arquivo carrega o recorte pedido, e nao o relatorio inteiro: baixar com filtro e
    // receber o total do tenant seria a falha silenciosa que este PR precisa impedir.
    expect(csv).not.toContain('fora-do-filtro');
    expect(csv).not.toContain('modelo-de-fora');
    expect(csv).toContain('Recorte: alvo-do-filtro');
  });

  it('custo desconhecido nao vira zero nem na tela nem no arquivo', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sem-catalogo' });
    const agora = new Date();

    await semearRun({
      tenantId: tenant.id,
      agentId: agente.id,
      at: agora,
      costUsd: null,
      model: 'modelo-desconhecido',
    });

    const caller = callerDe(contexto(tenant.id, admin.id, 'admin'));
    const filtro = { days: 30, agentId: null, months: 6 } as const;

    const daTela = await caller.portal.costs(filtro);
    const html = renderToStaticMarkup(<AgentCostTable linhas={daTela.byAgent} />);
    const csv = buildCostCsv(
      buildCostReport({ breakdown: daTela, days: 30, agentLabel: null, generatedAt: agora }),
    );

    expect(daTela.totals.costUsd).toBeNull();
    expect(html).toContain('sem preco');
    expect(html).not.toContain('US$ 0,00');
    expect(csv).toContain('sem preco');
    // Zero numa planilha e uma afirmacao de que nao custou nada, e ninguem afirmou isso.
    expect(csv).not.toContain('0,000000');
  });

  it('o export de um tenant nunca carrega dado do outro', async () => {
    const [tenantA, tenantB] = await Promise.all([createTenant(sql), createTenant(sql)]);
    const [adminA, adminB] = await Promise.all([createUser(sql), createUser(sql)]);

    await Promise.all([
      createMembership(sql, { tenantId: tenantA.id, userId: adminA.id, role: 'admin' }),
      createMembership(sql, { tenantId: tenantB.id, userId: adminB.id, role: 'admin' }),
    ]);

    const agenteA = await createAgent(sql, { tenantId: tenantA.id, key: 'segredo-do-a' });
    const agenteB = await createAgent(sql, { tenantId: tenantB.id, key: 'segredo-do-b' });
    const agora = new Date();

    await semearRun({
      tenantId: tenantA.id,
      agentId: agenteA.id,
      at: agora,
      costUsd: '1.000000',
      model: 'modelo-secreto-do-a',
    });
    await semearRun({
      tenantId: tenantB.id,
      agentId: agenteB.id,
      at: agora,
      costUsd: '2.000000',
      model: 'modelo-secreto-do-b',
    });

    const filtro = { days: 30, agentId: null, months: 6, format: 'csv' } as const;

    const doA = await callerDe(contexto(tenantA.id, adminA.id, 'admin')).portal.costsExport(filtro);
    const doB = await callerDe(contexto(tenantB.id, adminB.id, 'admin')).portal.costsExport(filtro);

    const csvA = buildCostCsv(
      buildCostReport({ breakdown: doA, days: 30, agentLabel: null, generatedAt: agora }),
    );
    const csvB = buildCostCsv(
      buildCostReport({ breakdown: doB, days: 30, agentLabel: null, generatedAt: agora }),
    );

    expect(csvA).toContain('segredo-do-a');
    expect(csvA).not.toContain('segredo-do-b');
    expect(csvA).not.toContain('modelo-secreto-do-b');

    expect(csvB).toContain('segredo-do-b');
    expect(csvB).not.toContain('segredo-do-a');
    expect(csvB).not.toContain('modelo-secreto-do-a');
  });

  it('member exporta apenas o custo dos agentes liberados para ele', async () => {
    const tenant = await createTenant(sql);
    const [admin, member] = await Promise.all([createUser(sql), createUser(sql)]);

    await Promise.all([
      createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' }),
      createMembership(sql, { tenantId: tenant.id, userId: member.id, role: 'member' }),
    ]);

    const liberado = await createAgent(sql, { tenantId: tenant.id, key: 'agente-liberado' });
    const restrito = await createAgent(sql, { tenantId: tenant.id, key: 'agente-restrito' });

    await grantAgentAccess(sql, { tenantId: tenant.id, agentId: liberado.id, userId: member.id });

    const agora = new Date();

    await semearRun({
      tenantId: tenant.id,
      agentId: liberado.id,
      at: agora,
      costUsd: '1.000000',
      model: 'modelo-liberado',
    });
    await semearRun({
      tenantId: tenant.id,
      agentId: restrito.id,
      at: agora,
      costUsd: '8.000000',
      model: 'modelo-restrito',
    });

    const doMember = await callerDe(contexto(tenant.id, member.id, 'member')).portal.costsExport({
      days: 30,
      agentId: null,
      months: 6,
      format: 'csv',
    });

    const csv = buildCostCsv(
      buildCostReport({ breakdown: doMember, days: 30, agentLabel: null, generatedAt: agora }),
    );

    // O recorte de visibilidade vale para o arquivo tanto quanto para a tela: baixar o
    // CSV nao pode ser um contorno da RLS.
    expect(doMember.totals.costUsd).toBe('1.000000');
    expect(csv).toContain('agente-liberado');
    expect(csv).not.toContain('agente-restrito');
    expect(csv).not.toContain('modelo-restrito');
  });

  it('baixar o relatorio grava audit_log com ator, IP e o recorte pedido', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    await callerDe(contexto(tenant.id, admin.id, 'admin')).portal.costsExport({
      days: 90,
      agentId: null,
      months: 6,
      format: 'pdf',
    });

    const registros = await sql<
      { action: string; actor_id: string; ip: string | null; after: Record<string, unknown> }[]
    >`
      SELECT action, actor_id, host(ip) AS ip, after
      FROM audit_log
      WHERE tenant_id = ${tenant.id} AND action = 'costs.exported'
    `;

    // Extrair o custo consolidado do cliente e uma saida de dado, e ela deixa rastro.
    expect(registros).toHaveLength(1);
    expect(registros[0]?.actor_id).toBe(admin.id);
    expect(registros[0]?.ip).toBe('203.0.113.10');
    expect(registros[0]?.after['format']).toBe('pdf');
    expect(registros[0]?.after['days']).toBe(90);
  });
});
