import { afterAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { toIsoDate } from '@cockpit/core';
import { createConnection } from './client';
import { databaseAvailable } from './testing/database-available';
import { withTenantContext, withUserSession } from './context';
import { withServiceRole } from './repositories/ingest';
import {
  markEventProcessed,
  replaceSpans,
  upsertAgentMetricsDaily,
  upsertRun,
} from './repositories/telemetry';
import type { UpsertRunInput } from './repositories/telemetry';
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
 * Integracao da telemetria contra o Postgres de verdade.
 *
 * Sem banco nao ha como provar nem particionamento nem RLS, entao a suite e pulada com
 * aviso explicito em vez de passar em silencio (CLAUDE.md secao 6).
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

/** Instante dentro do mes corrente, que e o mes cuja particao a migration ja criou. */
function agora(): Date {
  return new Date();
}

suite('telemetria particionada', () => {
  it('runs e spans sao tabelas particionadas por range, com a particao do mes corrente', async () => {
    const particionadas = await sql<{ relname: string; partstrat: string }[]>`
      SELECT c.relname, pt.partstrat::text AS partstrat
      FROM pg_partitioned_table pt
      JOIN pg_class c ON c.oid = pt.partrelid
      WHERE c.relname IN ('runs', 'spans')
      ORDER BY c.relname
    `;

    expect(particionadas).toEqual([
      { relname: 'runs', partstrat: 'r' },
      { relname: 'spans', partstrat: 'r' },
    ]);

    const mes = toIsoDate(agora()).slice(0, 7).replace('-', '_');

    const existentes = await sql<{ name: string }[]>`
      SELECT inhrelid::regclass::text AS name
      FROM pg_inherits
      WHERE inhparent IN ('runs'::regclass, 'spans'::regclass)
    `;

    const nomes = existentes.map((linha) => linha.name);

    expect(nomes).toContain(`runs_${mes}`);
    expect(nomes).toContain(`spans_${mes}`);
  });

  it('nenhuma particao da privilegio direto a papel da aplicacao', async () => {
    // O risco da secao 7 do PARTITIONING.md: quem tem SELECT na particao le por fora da
    // policy da mae.
    const comAcl = await sql<{ name: string }[]>`
      SELECT c.relname AS name
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent IN ('runs'::regclass, 'spans'::regclass)
        AND (
          has_table_privilege('authenticated', c.oid, 'SELECT')
          OR has_table_privilege('anon', c.oid, 'SELECT')
        )
    `;

    expect(comAcl).toEqual([]);
  });

  it('a funcao de particao e definer e nao esta aberta para PUBLIC', async () => {
    // Sem SECURITY DEFINER o job de particao para com "permission denied for schema
    // public" na virada de mes, porque service_role tem USAGE e nunca CREATE. E funcao
    // definer que cria tabela nao pode ser executavel por qualquer papel.
    const [funcao] = await sql<{ definer: boolean; publico: boolean }[]>`
      SELECT p.prosecdef AS definer,
             has_function_privilege('public', p.oid, 'EXECUTE') AS publico
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'app' AND p.proname = 'ensure_month_partition'
    `;

    expect(funcao).toEqual({ definer: true, publico: false });
  });

  it('particao nova nasce limpa mesmo com o default privilege do Supabase ligado', async () => {
    // Este e o cenario que o banco local nao reproduz sozinho e que por isso passava com
    // a funcao errada: no Supabase existe um ALTER DEFAULT PRIVILEGES concedendo tudo em
    // tabela nova para anon, authenticated e service_role. Com ele, `REVOKE FROM PUBLIC`
    // nao limpa nada, e cada particao mensal nasce legivel por fora da policy da mae
    // (secao 7 do PARTITIONING.md). O teste liga o default privilege de proposito.
    const particao = 'runs_2031_01';

    await sql.unsafe(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated',
    );

    try {
      await sql`SELECT app.ensure_month_partition('runs', DATE '2031-01-01')`;

      const [privilegios] = await sql<{ autenticado: boolean; anonimo: boolean }[]>`
        SELECT has_table_privilege('authenticated', ${particao}, 'SELECT') AS autenticado,
               has_table_privilege('anon', ${particao}, 'SELECT') AS anonimo
      `;

      expect(privilegios).toEqual({ autenticado: false, anonimo: false });
    } finally {
      await sql.unsafe(
        'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated',
      );
      await sql.unsafe(`DROP TABLE IF EXISTS ${particao}`);
    }
  });
});

suite('idempotencia de reprocessamento', () => {
  it('reprocessar o mesmo evento nao duplica o run nem mexe na metrica', async () => {
    const tenant = await createTenant(sql);
    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sdr-idem' });

    const startedAt = agora();
    const evento: UpsertRunInput = {
      tenantId: tenant.id,
      agentId: agente.id,
      externalRunId: 'exec-1',
      eventAt: startedAt,
      status: 'success',
      startedAt,
      endedAt: new Date(startedAt.getTime() + 1_500),
      durationMs: 1_500,
      tokensIn: 1_000,
      tokensOut: 250,
      costUsd: '0.001234',
      costBrl: '0.006789',
      fxRate: '5.500000',
      fxRateDate: toIsoDate(startedAt),
      pricingSource: 'catalog',
    };

    const dia = toIsoDate(startedAt);

    const primeira = await withServiceRole(sql, async (tx) => {
      const run = await upsertRun(tx, evento);
      return upsertAgentMetricsDaily(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        day: dia,
      }).then((metrica) => ({ run, metrica }));
    });

    const segunda = await withServiceRole(sql, async (tx) => {
      const run = await upsertRun(tx, evento);
      return upsertAgentMetricsDaily(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        day: dia,
      }).then((metrica) => ({ run, metrica }));
    });

    expect(segunda.run.id).toBe(primeira.run.id);
    expect(segunda.metrica).toEqual(primeira.metrica);
    expect(segunda.metrica.runs).toBe(1);
    expect(segunda.metrica.runsSuccess).toBe(1);
    expect(segunda.metrica.tokensIn).toBe(1_000);

    // Dinheiro entra e sai como decimal exato, sem passar por ponto flutuante.
    expect(segunda.metrica.costUsd).toBe('0.001234');
    expect(segunda.metrica.costBrl).toBe('0.006789');
    expect(segunda.metrica.p50Ms).toBe(1_500);

    const linhas = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total FROM runs WHERE tenant_id = ${tenant.id}
    `;

    expect(linhas[0]?.total).toBe('1');
  });

  it('evento sem started_at reencontra o run pela janela e nao cria um segundo', async () => {
    const tenant = await createTenant(sql);
    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sdr-janela' });

    const startedAt = agora();

    const inicio = await withServiceRole(sql, (tx) =>
      upsertRun(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        externalRunId: 'exec-2',
        eventAt: startedAt,
        status: 'running',
        startedAt,
      }),
    );

    // Evento de fim sem started_at e sem duration: so sobra o instante do evento, e ele
    // e uma hora depois. Sem a busca com janela, o insert cairia em outra chave.
    const fim = await withServiceRole(sql, (tx) =>
      upsertRun(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        externalRunId: 'exec-2',
        eventAt: new Date(startedAt.getTime() + 3_600_000),
        status: 'success',
        tokensIn: 42,
      }),
    );

    expect(fim.id).toBe(inicio.id);
    expect(fim.startedAt.getTime()).toBe(inicio.startedAt.getTime());

    const linhas = await sql<{ status: string; tokens_in: number }[]>`
      SELECT status, tokens_in FROM runs WHERE tenant_id = ${tenant.id}
    `;

    expect(linhas).toEqual([{ status: 'success', tokens_in: 42 }]);
  });

  it('evento sem desfecho chegando atrasado nao rebaixa o run nem a metrica', async () => {
    const tenant = await createTenant(sql);
    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sdr-ordem' });

    const startedAt = agora();
    const dia = toIsoDate(startedAt);
    const chave = {
      tenantId: tenant.id,
      agentId: agente.id,
      externalRunId: 'exec-fora-de-ordem',
    };

    const antes = await withServiceRole(sql, async (tx) => {
      await upsertRun(tx, {
        ...chave,
        eventAt: startedAt,
        status: 'success',
        startedAt,
        durationMs: 1_500,
      });

      return upsertAgentMetricsDaily(tx, { ...chave, day: dia });
    });

    expect(antes.runsSuccess).toBe(1);

    // Um `step.completed` que atravessa a fila depois do `run.finished` chega aqui como
    // status `running`, porque passo nenhum afirma desfecho. Ele nao pode desfazer o
    // desfecho ja conhecido.
    const depois = await withServiceRole(sql, async (tx) => {
      await upsertRun(tx, {
        ...chave,
        eventAt: new Date(startedAt.getTime() + 2_000),
        status: 'running',
      });

      return upsertAgentMetricsDaily(tx, { ...chave, day: dia });
    });

    const linhas = await sql<{ status: string }[]>`
      SELECT status FROM runs WHERE tenant_id = ${tenant.id}
    `;

    expect(linhas).toEqual([{ status: 'success' }]);
    expect(depois.runsSuccess).toBe(1);
    expect(depois).toEqual(antes);

    // Desfecho novo continua valendo: correcao de success para error e informacao, nao
    // atraso de fila.
    const corrigido = await withServiceRole(sql, (tx) =>
      upsertRun(tx, { ...chave, eventAt: new Date(startedAt.getTime() + 3_000), status: 'error' }),
    );

    expect(corrigido.startedAt.getTime()).toBe(startedAt.getTime());

    const finais = await sql<{ status: string }[]>`
      SELECT status FROM runs WHERE tenant_id = ${tenant.id}
    `;

    expect(finais).toEqual([{ status: 'error' }]);
  });

  it('o dia do rollup volta como texto ISO em UTC, nao como Date do driver', async () => {
    const tenant = await createTenant(sql);
    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sdr-dia' });

    // Fim do dia em UTC: em America/Sao_Paulo esse instante ja e o dia seguinte, entao
    // uma reconversao pelo fuso da maquina apareceria aqui.
    const startedAt = new Date(`${toIsoDate(agora())}T23:30:00.000Z`);
    const dia = toIsoDate(startedAt);

    const metrica = await withServiceRole(sql, async (tx) => {
      await upsertRun(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        externalRunId: 'exec-dia',
        eventAt: startedAt,
        status: 'success',
        startedAt,
      });

      return upsertAgentMetricsDaily(tx, { tenantId: tenant.id, agentId: agente.id, day: dia });
    });

    expect(metrica.day).toBe(dia);
    expect(typeof metrica.day).toBe('string');
  });

  it('evento sem desfecho que chega atrasado nao rebaixa o run nem zera runs_success', async () => {
    // `step.completed` e `metric.custom` nao afirmam desfecho, entao o worker os manda
    // como `running`. Um deles chegando depois do `run.finished` rebaixaria o run de
    // success para running, e como o rollup deriva de `runs.status` a metrica do dia
    // perderia o sucesso: e custo contabilizado num run que a tela mostra em andamento.
    const tenant = await createTenant(sql);
    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sdr-status' });

    const startedAt = agora();
    const dia = toIsoDate(startedAt);
    const base = {
      tenantId: tenant.id,
      agentId: agente.id,
      externalRunId: 'exec-status',
      startedAt,
    } as const;

    const metrica = await withServiceRole(sql, async (tx) => {
      await upsertRun(tx, {
        ...base,
        eventAt: startedAt,
        status: 'success',
        durationMs: 1_200,
      });

      await upsertRun(tx, {
        ...base,
        eventAt: new Date(startedAt.getTime() + 2_000),
        status: 'running',
      });

      return upsertAgentMetricsDaily(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        day: dia,
      });
    });

    expect(metrica.runs).toBe(1);
    expect(metrica.runsSuccess).toBe(1);

    // Desfecho novo continua vencendo desfecho antigo: a origem pode corrigir de
    // success para error, e a escada nao pode congelar o primeiro estado terminal.
    const corrigido = await withServiceRole(sql, async (tx) => {
      await upsertRun(tx, { ...base, eventAt: startedAt, status: 'error' });

      return upsertAgentMetricsDaily(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        day: dia,
      });
    });

    expect(corrigido.runsSuccess).toBe(0);
    expect(corrigido.runsError).toBe(1);
  });

  it('run.finished processado antes do run.started nao vira duas linhas', async () => {
    // Com concorrencia no worker a inversao de ordem dentro de um lote e comum. O
    // `run.finished` que chega primeiro grava `ended_at - duration_ms`, e `duration_ms`
    // arredondado poe esse valor depois do inicio real. O `run.started` seguinte traz um
    // `ts` anterior a isso: com janela de busca so para tras ele nao acha a linha e
    // insere um segundo run, que o rollup conta em dobro.
    const tenant = await createTenant(sql);
    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sdr-ordem' });

    const inicioReal = agora();
    const fim = new Date(inicioReal.getTime() + 5_000);

    await withServiceRole(sql, (tx) =>
      upsertRun(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        externalRunId: 'exec-ordem',
        eventAt: fim,
        status: 'success',
        endedAt: fim,
        // Arredondado para baixo: o started_at derivado cai 50 ms depois do real.
        durationMs: 4_950,
      }),
    );

    const atrasado = await withServiceRole(sql, (tx) =>
      upsertRun(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        externalRunId: 'exec-ordem',
        eventAt: inicioReal,
        status: 'running',
        startedAt: inicioReal,
      }),
    );

    const linhas = await sql<{ status: string }[]>`
      SELECT status FROM runs
      WHERE tenant_id = ${tenant.id} AND external_run_id = 'exec-ordem'
    `;

    expect(linhas).toEqual([{ status: 'success' }]);
    expect(atrasado.startedAt.getTime()).toBe(inicioReal.getTime() + 50);

    const metrica = await withServiceRole(sql, (tx) =>
      upsertAgentMetricsDaily(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        day: toIsoDate(atrasado.startedAt),
      }),
    );

    expect(metrica.runs).toBe(1);
    expect(metrica.runsSuccess).toBe(1);
    // A coluna `date` volta como texto ISO, e nao como Date convertido no fuso local.
    expect(metrica.day).toBe(toIsoDate(atrasado.startedAt));
  });

  it('replaceSpans regrava sem duplicar a waterfall', async () => {
    const tenant = await createTenant(sql);
    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sdr-spans' });

    const startedAt = agora();

    const run = await withServiceRole(sql, (tx) =>
      upsertRun(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        externalRunId: 'exec-3',
        eventAt: startedAt,
        status: 'success',
        startedAt,
      }),
    );

    const spans = [
      { startedAt, seq: 0, type: 'llm' as const, name: 'gerar-resposta', tokensIn: 10 },
      { startedAt, seq: 1, type: 'tool' as const, name: 'buscar-crm' },
    ];

    const entrada = {
      tenantId: tenant.id,
      runId: run.id,
      runStartedAt: run.startedAt,
      spans,
    };

    await withServiceRole(sql, (tx) => replaceSpans(tx, entrada));
    await withServiceRole(sql, (tx) => replaceSpans(tx, entrada));

    const linhas = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total
      FROM spans
      WHERE tenant_id = ${tenant.id} AND run_id = ${run.id}
    `;

    expect(linhas[0]?.total).toBe('2');
  });

  it('markEventProcessed fecha o evento e recusa id de outro tenant', async () => {
    const [alfa, beta] = await Promise.all([createTenant(sql), createTenant(sql)]);

    const conexao = await sql<{ id: string }[]>`
      INSERT INTO connections (tenant_id, connector_type, name)
      VALUES (${alfa.id}, 'http', 'webhook')
      RETURNING id
    `;

    const evento = await sql<{ id: string }[]>`
      INSERT INTO events_raw (tenant_id, connection_id, external_event_id, event_type, error)
      VALUES (${alfa.id}, ${conexao[0]!.id}, 'evt-1', 'run.finished', 'falha anterior')
      RETURNING id
    `;

    const eventoId = evento[0]!.id;

    const fechou = await withServiceRole(sql, (tx) =>
      markEventProcessed(tx, {
        tenantId: alfa.id,
        eventId: eventoId,
        payloadRef: 'pr1_YWJj',
      }),
    );

    expect(fechou).toBe(true);

    const doOutroTenant = await withServiceRole(sql, (tx) =>
      markEventProcessed(tx, { tenantId: beta.id, eventId: eventoId }),
    );

    expect(doOutroTenant).toBe(false);

    const linhas = await sql<
      { processed_at: Date | null; payload_ref: string | null; error: string | null }[]
    >`
      SELECT processed_at, payload_ref, error FROM events_raw WHERE id = ${eventoId}
    `;

    expect(linhas[0]?.processed_at).not.toBeNull();
    expect(linhas[0]?.payload_ref).toBe('pr1_YWJj');
    expect(linhas[0]?.error).toBeNull();
  });
});

suite('isolamento da telemetria entre tenants', () => {
  it('nem a aplicacao nem a RLS deixam um tenant ver run e metrica do outro', async () => {
    const [alfa, beta] = await Promise.all([createTenant(sql), createTenant(sql)]);
    const [ana, bruno] = await Promise.all([createUser(sql), createUser(sql)]);

    await createMembership(sql, { tenantId: alfa.id, userId: ana.id, role: 'admin' });
    await createMembership(sql, { tenantId: beta.id, userId: bruno.id, role: 'admin' });

    const agenteAlfa = await createAgent(sql, { tenantId: alfa.id, key: 'sdr-alfa-run' });
    const agenteBeta = await createAgent(sql, { tenantId: beta.id, key: 'sdr-beta-run' });

    const startedAt = agora();
    const dia = toIsoDate(startedAt);

    await withServiceRole(sql, async (tx) => {
      for (const par of [
        { tenantId: alfa.id, agentId: agenteAlfa.id },
        { tenantId: beta.id, agentId: agenteBeta.id },
      ]) {
        const run = await upsertRun(tx, {
          ...par,
          externalRunId: 'exec-iso',
          eventAt: startedAt,
          status: 'success',
          startedAt,
        });

        await replaceSpans(tx, {
          tenantId: par.tenantId,
          runId: run.id,
          runStartedAt: run.startedAt,
          spans: [{ startedAt, seq: 0, type: 'llm', name: 'passo' }],
        });

        await upsertAgentMetricsDaily(tx, { ...par, day: dia });
      }
    });

    // Ana consulta as tabelas sem filtro nenhum de tenant e o banco poda por ela.
    const alcance = await withUserSession(sql, ana.id, async (tx) => ({
      runs: await tx<{ tenant_id: string }[]>`SELECT tenant_id FROM runs`,
      spans: await tx<{ tenant_id: string }[]>`SELECT tenant_id FROM spans`,
      metricas: await tx<{ tenant_id: string }[]>`SELECT tenant_id FROM agent_metrics_daily`,
    }));

    expect(alcance.runs.every((linha) => linha.tenant_id === alfa.id)).toBe(true);
    expect(alcance.spans.every((linha) => linha.tenant_id === alfa.id)).toBe(true);
    expect(alcance.metricas.every((linha) => linha.tenant_id === alfa.id)).toBe(true);

    // E pedindo o tenant do outro de proposito, volta vazio.
    const tentandoOOutro = await withUserSession(
      sql,
      ana.id,
      async (tx) => tx<{ id: string }[]>`SELECT id FROM runs WHERE tenant_id = ${beta.id}`,
    );

    expect(tentandoOOutro).toEqual([]);

    // A reciproca vale: o admin do outro tenant enxerga apenas o proprio run.
    const alcanceDeBruno = await withUserSession(
      sql,
      bruno.id,
      async (tx) => tx<{ tenant_id: string }[]>`SELECT tenant_id FROM runs`,
    );

    expect(alcanceDeBruno.every((linha) => linha.tenant_id === beta.id)).toBe(true);
    expect(alcanceDeBruno.length).toBeGreaterThan(0);
  });

  it('member so enxerga run e metrica de agente ao qual tem acesso', async () => {
    const tenant = await createTenant(sql);
    const member = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: member.id, role: 'member' });

    const liberado = await createAgent(sql, { tenantId: tenant.id, key: 'liberado-run' });
    const restrito = await createAgent(sql, { tenantId: tenant.id, key: 'restrito-run' });

    await grantAgentAccess(sql, { tenantId: tenant.id, agentId: liberado.id, userId: member.id });

    const startedAt = agora();
    const dia = toIsoDate(startedAt);

    await withServiceRole(sql, async (tx) => {
      for (const agentId of [liberado.id, restrito.id]) {
        const run = await upsertRun(tx, {
          tenantId: tenant.id,
          agentId,
          externalRunId: `exec-${agentId}`,
          eventAt: startedAt,
          status: 'success',
          startedAt,
        });

        await replaceSpans(tx, {
          tenantId: tenant.id,
          runId: run.id,
          runStartedAt: run.startedAt,
          spans: [{ startedAt, seq: 0, type: 'llm', name: 'passo' }],
        });

        await upsertAgentMetricsDaily(tx, { tenantId: tenant.id, agentId, day: dia });
      }
    });

    const contexto = contextFor({ tenantId: tenant.id, userId: member.id, role: 'member' });

    const vistos = await withTenantContext(sql, contexto, async (tx) => ({
      runs: await tx<{ agent_id: string }[]>`
        SELECT agent_id FROM runs WHERE tenant_id = ${contexto.tenantId}
      `,
      metricas: await tx<{ agent_id: string }[]>`
        SELECT agent_id FROM agent_metrics_daily WHERE tenant_id = ${contexto.tenantId}
      `,
      spans: await tx<{ id: string }[]>`
        SELECT id FROM spans WHERE tenant_id = ${contexto.tenantId}
      `,
    }));

    expect(vistos.runs.map((linha) => linha.agent_id)).toEqual([liberado.id]);
    expect(vistos.metricas.map((linha) => linha.agent_id)).toEqual([liberado.id]);
    expect(vistos.spans).toHaveLength(1);
  });
});

suite('catalogo global de precos', () => {
  it('qualquer autenticado le, mas so o staff da StartU escreve', async () => {
    const tenant = await createTenant(sql);
    const [cliente, staff] = await Promise.all([
      createUser(sql),
      createUser(sql, { isStartuStaff: true }),
    ]);

    await createMembership(sql, { tenantId: tenant.id, userId: cliente.id, role: 'admin' });

    const modelo = `modelo-teste-${cliente.id.slice(0, 8)}`;

    await withUserSession(sql, staff.id, async (tx) => {
      await tx`
        INSERT INTO model_pricing (provider, model, effective_from, input_per_1m, output_per_1m)
        VALUES ('openai', ${modelo}, DATE '2026-01-01', '2.500000', '10.000000')
      `;
    });

    const lidoPeloCliente = await withUserSession(
      sql,
      cliente.id,
      async (tx) =>
        tx<{ input_per_1m: string }[]>`
          SELECT input_per_1m FROM model_pricing WHERE model = ${modelo}
        `,
    );

    // Numeric volta como string decimal exata, nunca como float.
    expect(lidoPeloCliente[0]?.input_per_1m).toBe('2.500000');

    await expect(
      withUserSession(sql, cliente.id, async (tx) => {
        await tx`
          INSERT INTO fx_rates (date, base, quote, rate)
          VALUES (DATE '2026-01-02', 'USD', 'BRL', '0.000001')
        `;
      }),
    ).rejects.toThrow(/row-level security/i);

    // UPDATE que nao casa com a policy nao levanta erro, ele so nao alcanca linha
    // nenhuma. Por isso a asercao aqui e sobre o preco continuar intacto: se um dia a
    // policy for afrouxada, este numero muda e o teste quebra.
    await withUserSession(sql, cliente.id, async (tx) => {
      await tx`UPDATE model_pricing SET input_per_1m = '0.000001' WHERE model = ${modelo}`;
    });

    const depois = await withUserSession(
      sql,
      cliente.id,
      async (tx) =>
        tx<{ input_per_1m: string }[]>`
          SELECT input_per_1m FROM model_pricing WHERE model = ${modelo}
        `,
    );

    expect(depois[0]?.input_per_1m).toBe('2.500000');

    await withUserSession(sql, staff.id, async (tx) => {
      await tx`DELETE FROM model_pricing WHERE model = ${modelo}`;
    });
  });
});
