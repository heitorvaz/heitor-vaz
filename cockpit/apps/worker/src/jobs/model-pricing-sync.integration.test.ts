import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import {
  createConnection,
  listUnpricedModels,
  withConsoleSession,
  withServiceRole,
  upsertAgentMetricsDaily,
  upsertRun,
  upsertSpans,
} from '@cockpit/db';
import { databaseAvailable } from '@cockpit/db/testing/database-available';
import {
  cleanupCreated,
  createAgent,
  createMembership,
  createTenant,
  createUser,
} from '@cockpit/db/testing/fixtures';
import { syncModelPricingCatalog } from './model-pricing-sync';

/**
 * O sincronismo do catalogo contra o Postgres de verdade.
 *
 * O criterio de aceite do PR e uma frase so, e ela e o primeiro teste daqui: **mudanca de
 * preco hoje nao altera custo de run de ontem**. Um teste unitario nao responderia isso,
 * porque a garantia nao esta em uma funcao, esta na combinacao de duas coisas que so
 * existem no banco: o custo congelado na linha de `runs` e a vigencia datada de
 * `model_pricing`.
 *
 * A rede nao participa: o `fetch` e injetado e devolve o documento que o teste escreve,
 * no formato real da fonte.
 */

const temBanco = await databaseAvailable();
const suite = temBanco ? describe : describe.skip;

const sql: Sql = createConnection({ max: 4 });

/** Modelos criados por esta suite, para a limpeza nao tocar no catalogo dos outros. */
const modelosCriados: string[] = [];

afterAll(async () => {
  if (temBanco) {
    if (modelosCriados.length > 0) {
      // Os ids sao lidos com o dono do schema porque `cockpit_maintenance` so tem
      // privilegio no `audit_log` (migration 0005): ele apaga auditoria, e nao catalogo.
      const alvos = await sql<{ id: string }[]>`
        SELECT id::text AS id FROM model_pricing WHERE model = ANY(${modelosCriados})
      `;

      const ids = alvos.map((linha) => linha.id);

      if (ids.length > 0) {
        await sql.begin(async (tx) => {
          await tx.unsafe('SET LOCAL ROLE cockpit_maintenance');
          await tx`DELETE FROM audit_log WHERE tenant_id IS NULL AND target_id = ANY(${ids})`;
        });
      }

      await sql`DELETE FROM model_pricing WHERE model = ANY(${modelosCriados})`;
    }

    await cleanupCreated(sql);
  }

  await sql.end({ timeout: 5 });
});

const DIA_MS = 24 * 60 * 60 * 1000;

function isoDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Nome unico por execucao: as suites de integracao dividem o mesmo banco. */
function nomeDeModelo(prefixo: string): string {
  const nome = `${prefixo}-${randomUUID().slice(0, 8)}`;
  modelosCriados.push(nome);

  return nome;
}

/** Documento no formato da fonte, com uma entrada por modelo pedido. */
function documentoLiteLlm(
  entradas: readonly {
    readonly model: string;
    readonly provider: string;
    readonly inputPerToken: number;
    readonly outputPerToken: number;
  }[],
): Record<string, unknown> {
  const documento: Record<string, unknown> = {
    sample_spec: { litellm_provider: 'documentacao', mode: 'chat' },
  };

  for (const entrada of entradas) {
    documento[entrada.model] = {
      litellm_provider: entrada.provider,
      mode: 'chat',
      input_cost_per_token: entrada.inputPerToken,
      output_cost_per_token: entrada.outputPerToken,
    };
  }

  return documento;
}

function fetchDe(documento: unknown): typeof globalThis.fetch {
  return (async () =>
    new Response(JSON.stringify(documento), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof globalThis.fetch;
}

async function precosDe(model: string): Promise<
  readonly {
    readonly id: string;
    readonly effective_from: string;
    readonly effective_to: string | null;
    readonly input_per_1m: string;
    readonly output_per_1m: string;
  }[]
> {
  return sql`
    SELECT id, effective_from::text AS effective_from, effective_to::text AS effective_to,
           input_per_1m::text AS input_per_1m, output_per_1m::text AS output_per_1m
    FROM model_pricing
    WHERE model = ${model}
    ORDER BY effective_from
  `;
}

suite('sincronismo do catalogo de precos', () => {
  it('mudanca de preco hoje nao altera o custo de um run de ontem', async () => {
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'ontem' });
    const modelo = nomeDeModelo('modelo-congelado');
    const ontem = new Date(Date.now() - DIA_MS);
    const hoje = isoDay(new Date());

    // Preco de ontem no catalogo, com a vigencia comecando antes do run.
    await sql`
      INSERT INTO model_pricing (provider, model, effective_from, input_per_1m, output_per_1m)
      VALUES ('provedor-de-teste', ${modelo}, ${isoDay(new Date(Date.now() - 30 * DIA_MS))}::date,
              '1.000000', '2.000000')
    `;

    // O run de ontem ja nasce com o custo congelado, que e o que o worker faz na hora de
    // precificar (CLAUDE.md secao 4, regra 8).
    const runId = await withServiceRole(sql, async (tx) => {
      const run = await upsertRun(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        externalRunId: `exec_${randomUUID()}`,
        eventAt: ontem,
        status: 'success',
        startedAt: ontem,
        endedAt: new Date(ontem.getTime() + 1_000),
        durationMs: 1_000,
        tokensIn: 1_000_000,
        tokensOut: 0,
        costUsd: '1.000000',
        costBrl: '5.400000',
        fxRate: '5.400000',
        fxRateDate: isoDay(ontem),
        pricingSource: 'catalog',
      });

      await upsertSpans(tx, {
        tenantId: tenant.id,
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
            durationMs: 900,
            status: 'ok',
            provider: 'provedor-de-teste',
            model: modelo,
            tokensIn: 1_000_000,
            tokensOut: 0,
            costUsd: '1.000000',
          },
        ],
      });

      await upsertAgentMetricsDaily(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        day: isoDay(run.startedAt),
      });

      return run.id;
    });

    const antes = await sql<{ cost_usd: string; cost_brl: string; fx_rate: string }[]>`
      SELECT cost_usd::text AS cost_usd, cost_brl::text AS cost_brl, fx_rate::text AS fx_rate
      FROM runs WHERE tenant_id = ${tenant.id} AND id = ${runId}
    `;

    // A fonte dobra o preco hoje.
    const resultado = await syncModelPricingCatalog(
      {
        sql,
        fetch: fetchDe(
          documentoLiteLlm([
            {
              model: modelo,
              provider: 'provedor-de-teste',
              inputPerToken: 0.000002,
              outputPerToken: 0.000004,
            },
          ]),
        ),
      },
      { sourceUrl: 'https://exemplo.invalido/precos.json', effectiveFrom: hoje },
    );

    expect(resultado.created).toHaveLength(1);

    const depois = await sql<{ cost_usd: string; cost_brl: string; fx_rate: string }[]>`
      SELECT cost_usd::text AS cost_usd, cost_brl::text AS cost_brl, fx_rate::text AS fx_rate
      FROM runs WHERE tenant_id = ${tenant.id} AND id = ${runId}
    `;

    // O ponto do PR inteiro: nem o custo em dolar, nem o custo em real, nem a taxa
    // congelada de ontem se moveram por causa do preco novo de hoje.
    expect(depois[0]?.cost_usd).toBe('1.000000');
    expect(depois[0]?.cost_brl).toBe('5.400000');
    expect(depois[0]?.fx_rate).toBe('5.400000');
    expect(depois[0]).toEqual(antes[0]);

    // O span do run tambem nao muda: ele carrega o custo daquele passo, e nao um ponteiro
    // para o preco vigente.
    const span = await sql<{ cost_usd: string }[]>`
      SELECT cost_usd::text AS cost_usd
      FROM spans WHERE tenant_id = ${tenant.id} AND run_id = ${runId}
    `;

    expect(span[0]?.cost_usd).toBe('1.000000');

    // E a vigencia antiga continua com a tarifa antiga, apenas fechada na data em que a
    // nova comeca. Quem reprecificasse o run de ontem acharia a tarifa de ontem.
    const vigencias = await precosDe(modelo);

    expect(vigencias).toHaveLength(2);
    expect(vigencias[0]?.input_per_1m).toBe('1.000000');
    expect(vigencias[0]?.effective_to).toBe(hoje);
    expect(vigencias[1]?.input_per_1m).toBe('2.000000');
    expect(vigencias[1]?.effective_from).toBe(hoje);
    expect(vigencias[1]?.effective_to).toBeNull();
  });

  it('grava audit_log da mudanca com ator de sistema e sem tenant alvo', async () => {
    const modelo = nomeDeModelo('modelo-auditado');
    const hoje = isoDay(new Date());

    await sql`
      INSERT INTO model_pricing (provider, model, effective_from, input_per_1m, output_per_1m)
      VALUES ('provedor-de-teste', ${modelo}, ${isoDay(new Date(Date.now() - 10 * DIA_MS))}::date,
              '1.000000', '2.000000')
    `;

    await syncModelPricingCatalog(
      {
        sql,
        fetch: fetchDe(
          documentoLiteLlm([
            {
              model: modelo,
              provider: 'provedor-de-teste',
              inputPerToken: 0.000009,
              outputPerToken: 0.000009,
            },
          ]),
        ),
      },
      { sourceUrl: 'https://exemplo.invalido/precos.json', effectiveFrom: hoje },
    );

    const registros = await sql<
      {
        action: string;
        actor_type: string;
        actor_id: string | null;
        tenant_id: string | null;
        after: Record<string, unknown>;
      }[]
    >`
      SELECT action, actor_type::text AS actor_type, actor_id, tenant_id, after
      FROM audit_log
      WHERE target_id IN (SELECT id::text FROM model_pricing WHERE model = ${modelo})
      ORDER BY at
    `;

    expect(registros.map((linha) => linha.action)).toEqual(
      expect.arrayContaining(['model_pricing.period_closed', 'model_pricing.created']),
    );

    for (const registro of registros) {
      // Catalogo e global: nao ha tenant alvo. E o job nao age em nome de ninguem, entao
      // o ator e o sistema, e nao uma pessoa emprestada.
      expect(registro.tenant_id).toBeNull();
      expect(registro.actor_type).toBe('system');
      expect(registro.actor_id).toBeNull();
    }

    const criado = registros.find((linha) => linha.action === 'model_pricing.created');

    expect(criado?.after['origin']).toBe('sync');
  });

  it('rodar duas vezes no mesmo dia nao cria vigencia duplicada', async () => {
    const modelo = nomeDeModelo('modelo-idempotente');
    const hoje = isoDay(new Date());
    const documento = documentoLiteLlm([
      {
        model: modelo,
        provider: 'provedor-de-teste',
        inputPerToken: 0.000003,
        outputPerToken: 0.000006,
      },
    ]);

    const primeira = await syncModelPricingCatalog(
      { sql, fetch: fetchDe(documento) },
      { sourceUrl: 'https://exemplo.invalido/precos.json', effectiveFrom: hoje },
    );
    const segunda = await syncModelPricingCatalog(
      { sql, fetch: fetchDe(documento) },
      { sourceUrl: 'https://exemplo.invalido/precos.json', effectiveFrom: hoje },
    );

    expect(primeira.created).toHaveLength(1);
    expect(segunda.created).toHaveLength(0);
    expect(segunda.unchanged).toBe(1);

    const vigencias = await precosDe(modelo);

    expect(vigencias).toHaveLength(1);
    expect(vigencias[0]?.input_per_1m).toBe('3.000000');
  });

  it('preco diferente no mesmo dia vira conflito, e nao reescrita da vigencia', async () => {
    const modelo = nomeDeModelo('modelo-conflitante');
    const hoje = isoDay(new Date());

    await syncModelPricingCatalog(
      {
        sql,
        fetch: fetchDe(
          documentoLiteLlm([
            {
              model: modelo,
              provider: 'provedor-de-teste',
              inputPerToken: 0.000001,
              outputPerToken: 0.000002,
            },
          ]),
        ),
      },
      { sourceUrl: 'https://exemplo.invalido/precos.json', effectiveFrom: hoje },
    );

    const resultado = await syncModelPricingCatalog(
      {
        sql,
        fetch: fetchDe(
          documentoLiteLlm([
            {
              model: modelo,
              provider: 'provedor-de-teste',
              inputPerToken: 0.000005,
              outputPerToken: 0.00001,
            },
          ]),
        ),
      },
      {
        sourceUrl: 'https://exemplo.invalido/precos.json',
        effectiveFrom: hoje,
        warn: () => undefined,
      },
    );

    expect(resultado.conflicts).toEqual([
      { provider: 'provedor-de-teste', model: modelo, openEffectiveFrom: hoje },
    ]);

    const vigencias = await precosDe(modelo);

    // A vigencia publicada de hoje continua com a tarifa que ela tinha. Reescrever
    // tarifa ja publicada e exatamente o que este caminho nao faz.
    expect(vigencias).toHaveLength(1);
    expect(vigencias[0]?.input_per_1m).toBe('1.000000');
  });

  it('modelo que a fonte nao cobre continua na fila de modelos sem preco do console', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const tenant = await createTenant(sql);
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });

    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sem-preco' });
    const desconhecido = nomeDeModelo('modelo-fora-da-fonte');
    const coberto = nomeDeModelo('modelo-coberto');
    const agora = new Date();

    await withServiceRole(sql, async (tx) => {
      const run = await upsertRun(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        externalRunId: `exec_${randomUUID()}`,
        eventAt: agora,
        status: 'success',
        startedAt: agora,
        endedAt: new Date(agora.getTime() + 1_000),
        durationMs: 1_000,
        tokensIn: 500,
        tokensOut: 100,
        costUsd: null,
        costBrl: null,
        pricingSource: 'unpriced',
      });

      await upsertSpans(tx, {
        tenantId: tenant.id,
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
            durationMs: 900,
            status: 'ok',
            provider: 'provedor-de-teste',
            model: desconhecido,
            tokensIn: 500,
            tokensOut: 100,
            costUsd: null,
          },
        ],
      });
    });

    // A fonte cobre outro modelo e nao este, e ainda traz uma entrada com tarifa
    // microscopica, que o job recusa em vez de gravar como zero.
    const resultado = await syncModelPricingCatalog(
      {
        sql,
        fetch: fetchDe({
          [coberto]: {
            litellm_provider: 'provedor-de-teste',
            mode: 'chat',
            input_cost_per_token: 0.000001,
            output_cost_per_token: 0.000002,
          },
          [desconhecido]: {
            litellm_provider: 'provedor-de-teste',
            mode: 'image_generation',
            input_cost_per_pixel: 0.0,
          },
        }),
      },
      { sourceUrl: 'https://exemplo.invalido/precos.json' },
    );

    // O job nao cadastrou preco para o modelo que ele nao sabe precificar, e disse por que.
    expect(resultado.created.map((linha) => linha.model)).toEqual([coberto]);
    expect(resultado.skipped).toContainEqual({
      provider: 'provedor-de-teste',
      model: desconhecido,
      reason: 'unsupported_mode',
    });

    const semPreco = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total FROM model_pricing WHERE model = ${desconhecido}
    `;

    expect(semPreco[0]?.total).toBe('0');

    // E o efeito visivel: a execucao continua marcada como sem preco e o modelo continua
    // aparecendo na fila que o staff acompanha em /admin/filas.
    const fila = await withConsoleSession(sql, { userId: staff.id }, (tx, ctx) =>
      listUnpricedModels(tx, ctx, {
        from: new Date(agora.getTime() - DIA_MS),
        to: new Date(agora.getTime() + DIA_MS),
        monthFrom: new Date(agora.getTime() - DIA_MS),
        silenceBefore: agora,
      }),
    );

    expect(fila.models.map((linha) => linha.model)).toContain(desconhecido);
  });

  it('teto de repique aborta a passada inteira sem gravar nada', async () => {
    const primeiro = nomeDeModelo('modelo-teto-um');
    const segundo = nomeDeModelo('modelo-teto-dois');
    const hoje = isoDay(new Date());

    for (const modelo of [primeiro, segundo]) {
      await sql`
        INSERT INTO model_pricing (provider, model, effective_from, input_per_1m, output_per_1m)
        VALUES ('provedor-de-teste', ${modelo}, ${isoDay(new Date(Date.now() - 10 * DIA_MS))}::date,
                '1.000000', '2.000000')
      `;
    }

    const resultado = await syncModelPricingCatalog(
      {
        sql,
        fetch: fetchDe(
          documentoLiteLlm([
            {
              model: primeiro,
              provider: 'provedor-de-teste',
              inputPerToken: 0.00009,
              outputPerToken: 0.00009,
            },
            {
              model: segundo,
              provider: 'provedor-de-teste',
              inputPerToken: 0.00009,
              outputPerToken: 0.00009,
            },
          ]),
        ),
      },
      {
        sourceUrl: 'https://exemplo.invalido/precos.json',
        effectiveFrom: hoje,
        maxRepricings: 1,
        warn: () => undefined,
      },
    );

    expect(resultado.abortedByLimit).toBe(true);
    expect(resultado.created).toHaveLength(0);

    for (const modelo of [primeiro, segundo]) {
      const vigencias = await precosDe(modelo);

      expect(vigencias).toHaveLength(1);
      expect(vigencias[0]?.input_per_1m).toBe('1.000000');
      expect(vigencias[0]?.effective_to).toBeNull();
    }
  });
});
