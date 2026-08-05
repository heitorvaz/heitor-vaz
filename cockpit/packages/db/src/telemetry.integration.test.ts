import { afterAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { toIsoDate } from '@cockpit/core';
import { createConnection } from './client';
import { databaseAvailable } from './testing/database-available';
import { withTenantContext, withUserSession } from './context';
import { withServiceRole } from './repositories/ingest';
import {
  markEventProcessed,
  upsertAgentMetricsDaily,
  upsertRun,
  upsertSpans,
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

  it('upsertSpans reprocessado atualiza no lugar e nao duplica a waterfall', async () => {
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

    const entrada = {
      tenantId: tenant.id,
      runId: run.id,
      runStartedAt: run.startedAt,
      sourceEventId: 'evt-waterfall',
      spans: [
        {
          startedAt,
          sourceIndex: 0,
          seq: 0,
          type: 'llm' as const,
          name: 'gerar-resposta',
          tokensIn: 10,
        },
        { startedAt, sourceIndex: 1, seq: 1, type: 'tool' as const, name: 'buscar-crm' },
      ],
    };

    const primeira = await withServiceRole(sql, (tx) => upsertSpans(tx, entrada));
    const segunda = await withServiceRole(sql, (tx) => upsertSpans(tx, entrada));

    expect(primeira).toBe(2);
    expect(segunda).toBe(2);

    const linhas = await sql<{ name: string; tokens_in: number }[]>`
      SELECT name, tokens_in
      FROM spans
      WHERE tenant_id = ${tenant.id} AND run_id = ${run.id}
      ORDER BY seq
    `;

    expect(linhas).toEqual([
      { name: 'gerar-resposta', tokens_in: 10 },
      { name: 'buscar-crm', tokens_in: 0 },
    ]);
  });

  it('evento atrasado acrescenta o proprio span e nao apaga o dos outros eventos', async () => {
    // A regressao que motivou a identidade estavel: com semantica de snapshot, este
    // segundo lote apagava os dois spans do primeiro antes de gravar o seu.
    const tenant = await createTenant(sql);
    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sdr-atrasado' });

    const startedAt = agora();

    const run = await withServiceRole(sql, (tx) =>
      upsertRun(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        externalRunId: 'exec-atraso',
        eventAt: startedAt,
        status: 'success',
        startedAt,
      }),
    );

    const base = { tenantId: tenant.id, runId: run.id, runStartedAt: run.startedAt };

    await withServiceRole(sql, (tx) =>
      upsertSpans(tx, {
        ...base,
        sourceEventId: 'evt-fechamento',
        spans: [
          { startedAt, sourceIndex: 0, seq: 0, type: 'tool', name: 'buscar-crm' },
          { startedAt, sourceIndex: 1, seq: 1, type: 'llm', name: 'resposta' },
        ],
      }),
    );

    const atrasado = {
      ...base,
      sourceEventId: 'evt-passo-solto',
      spans: [
        {
          startedAt: new Date(startedAt.getTime() + 200),
          sourceIndex: 0,
          seq: 0,
          type: 'tool' as const,
          name: 'passo-atrasado',
        },
      ],
    };

    await withServiceRole(sql, (tx) => upsertSpans(tx, atrasado));
    // Reprocessar o atrasado tambem nao mexe nos outros dois.
    await withServiceRole(sql, (tx) => upsertSpans(tx, atrasado));

    const nomes = await sql<{ name: string }[]>`
      SELECT name FROM spans
      WHERE tenant_id = ${tenant.id} AND run_id = ${run.id}
      ORDER BY name
    `;

    expect(nomes.map((linha) => linha.name)).toEqual(['buscar-crm', 'passo-atrasado', 'resposta']);
  });

  it('span cujo started_at muda entre duas passadas e movido, nao duplicado', async () => {
    // O caso que impede `ON CONFLICT`: passo sem instante proprio herda o do run, e o
    // `started_at` do run pode recuar quando um `run.started` mais antigo chega no meio.
    // A identidade nao depende do `started_at`, entao a segunda passada acha a linha e a
    // move em vez de inserir uma segunda.
    const tenant = await createTenant(sql);
    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sdr-movido' });

    const depois = agora();
    const antes = new Date(depois.getTime() - 5_000);

    const run = await withServiceRole(sql, (tx) =>
      upsertRun(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        externalRunId: 'exec-movido',
        eventAt: depois,
        status: 'success',
        startedAt: depois,
      }),
    );

    const lote = (startedAt: Date): Parameters<typeof upsertSpans>[1] => ({
      tenantId: tenant.id,
      runId: run.id,
      runStartedAt: startedAt,
      sourceEventId: 'evt-heranca',
      spans: [{ startedAt, sourceIndex: 0, seq: 0, type: 'tool', name: 'passo-herdado' }],
    });

    await withServiceRole(sql, (tx) => upsertSpans(tx, lote(depois)));
    await withServiceRole(sql, (tx) => upsertSpans(tx, lote(antes)));

    const linhas = await sql<{ started_at: Date }[]>`
      SELECT started_at FROM spans
      WHERE tenant_id = ${tenant.id} AND run_id = ${run.id}
    `;

    expect(linhas).toHaveLength(1);
    expect(linhas[0]?.started_at.getTime()).toBe(antes.getTime());
  });

  it('span gravado antes da identidade continua legivel e fora do alcance do upsert', async () => {
    // Linha anterior a migration 0012: `source_event_id` nulo. Nenhum evento a alcanca,
    // entao ela nao e apagada nem sobrescrita, e continua na waterfall do run detail.
    const tenant = await createTenant(sql);
    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sdr-legado' });

    const startedAt = agora();

    const run = await withServiceRole(sql, (tx) =>
      upsertRun(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        externalRunId: 'exec-legado',
        eventAt: startedAt,
        status: 'success',
        startedAt,
      }),
    );

    await sql`
      INSERT INTO spans (tenant_id, run_id, seq, type, name, started_at)
      VALUES (${tenant.id}, ${run.id}, 0, 'tool', 'passo-antigo', ${startedAt})
    `;

    await withServiceRole(sql, (tx) =>
      upsertSpans(tx, {
        tenantId: tenant.id,
        runId: run.id,
        runStartedAt: run.startedAt,
        sourceEventId: 'evt-novo',
        spans: [{ startedAt, sourceIndex: 0, seq: 0, type: 'llm', name: 'passo-novo' }],
      }),
    );

    const linhas = await sql<{ name: string; source_event_id: string | null }[]>`
      SELECT name, source_event_id FROM spans
      WHERE tenant_id = ${tenant.id} AND run_id = ${run.id}
      ORDER BY name
    `;

    expect(linhas).toEqual([
      { name: 'passo-antigo', source_event_id: null },
      { name: 'passo-novo', source_event_id: 'evt-novo' },
    ]);
  });

  it('metadata de run e de span chega ao banco como objeto jsonb, nao como string', async () => {
    // O driver decide o tipo do parametro pelo cast que vem logo depois dele. Com
    // `${texto}::jsonb` ele manda o texto ja serializado como JSON, e o JSON de uma
    // string e uma string entre aspas: a coluna guardava `"{\"a\":1}"` e o run detail,
    // que faz `Object.entries(run.metadata)`, quebrava a tela em pares de caractere.
    const tenant = await createTenant(sql);
    const agente = await createAgent(sql, { tenantId: tenant.id, key: 'sdr-metadata' });

    const startedAt = agora();

    const run = await withServiceRole(sql, async (tx) => {
      const gravado = await upsertRun(tx, {
        tenantId: tenant.id,
        agentId: agente.id,
        externalRunId: 'exec-metadata',
        eventAt: startedAt,
        status: 'success',
        startedAt,
        metadata: { business: { lead_qualificado: true }, tentativas: 2 },
      });

      await upsertSpans(tx, {
        tenantId: tenant.id,
        runId: gravado.id,
        runStartedAt: gravado.startedAt,
        sourceEventId: 'evt-metadata',
        spans: [
          {
            startedAt,
            sourceIndex: 0,
            seq: 0,
            type: 'tool',
            name: 'passo',
            metadata: { tentativa: 1 },
          },
        ],
      });

      return gravado;
    });

    const [linha] = await sql<{ run_kind: string; span_kind: string; business: boolean | null }[]>`
      SELECT jsonb_typeof(r.metadata)                       AS run_kind,
             jsonb_typeof(s.metadata)                       AS span_kind,
             (r.metadata #> '{business,lead_qualificado}')::boolean AS business
      FROM runs r
      JOIN spans s ON s.tenant_id = r.tenant_id AND s.run_id = r.id
      WHERE r.tenant_id = ${tenant.id} AND r.id = ${run.id}
    `;

    expect(linha).toEqual({ run_kind: 'object', span_kind: 'object', business: true });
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

        await upsertSpans(tx, {
          tenantId: par.tenantId,
          runId: run.id,
          runStartedAt: run.startedAt,
          sourceEventId: 'evt-iso',
          spans: [{ startedAt, sourceIndex: 0, seq: 0, type: 'llm', name: 'passo' }],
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

  it('upsert de span de um tenant nao alcanca o span do outro, mesmo com a mesma identidade', async () => {
    // O recorte por tenant e explicito no repositorio porque o worker entra por
    // `withServiceRole`, que ignora RLS (CLAUDE.md secao 4, regra 1). Aqui os dois lados
    // usam o mesmo `source_event_id` e o mesmo `run_id` de proposito: se o filtro por
    // tenant sumir do upsert, o tenant beta sobrescreve o span do alfa.
    const [alfa, beta] = await Promise.all([createTenant(sql), createTenant(sql)]);
    const [ana, bruno] = await Promise.all([createUser(sql), createUser(sql)]);

    await createMembership(sql, { tenantId: alfa.id, userId: ana.id, role: 'admin' });
    await createMembership(sql, { tenantId: beta.id, userId: bruno.id, role: 'admin' });

    const agenteAlfa = await createAgent(sql, { tenantId: alfa.id, key: 'sdr-alfa-span' });
    const startedAt = agora();

    const run = await withServiceRole(sql, (tx) =>
      upsertRun(tx, {
        tenantId: alfa.id,
        agentId: agenteAlfa.id,
        externalRunId: 'exec-span-iso',
        eventAt: startedAt,
        status: 'success',
        startedAt,
      }),
    );

    await withServiceRole(sql, (tx) =>
      upsertSpans(tx, {
        tenantId: alfa.id,
        runId: run.id,
        runStartedAt: run.startedAt,
        sourceEventId: 'evt-compartilhado',
        spans: [{ startedAt, sourceIndex: 0, seq: 0, type: 'llm', name: 'passo-do-alfa' }],
      }),
    );

    await withServiceRole(sql, (tx) =>
      upsertSpans(tx, {
        tenantId: beta.id,
        runId: run.id,
        runStartedAt: run.startedAt,
        sourceEventId: 'evt-compartilhado',
        spans: [{ startedAt, sourceIndex: 0, seq: 0, type: 'llm', name: 'passo-do-beta' }],
      }),
    );

    const doAlfa = await sql<{ name: string }[]>`
      SELECT name FROM spans WHERE tenant_id = ${alfa.id} AND run_id = ${run.id}
    `;

    expect(doAlfa).toEqual([{ name: 'passo-do-alfa' }]);

    // E a leitura confirma pelo outro lado: Bruno nao alcanca nada do alfa.
    const vistosPorBruno = await withUserSession(
      sql,
      bruno.id,
      async (tx) =>
        tx<{ tenant_id: string }[]>`SELECT tenant_id FROM spans WHERE run_id = ${run.id}`,
    );

    expect(vistosPorBruno.every((linha) => linha.tenant_id === beta.id)).toBe(true);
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

        await upsertSpans(tx, {
          tenantId: tenant.id,
          runId: run.id,
          runStartedAt: run.startedAt,
          sourceEventId: `evt-${agentId}`,
          spans: [{ startedAt, sourceIndex: 0, seq: 0, type: 'llm', name: 'passo' }],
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
