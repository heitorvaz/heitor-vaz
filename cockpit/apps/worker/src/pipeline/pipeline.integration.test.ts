import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import type { Sql } from 'postgres';
import { multiplyMoney, toIsoDate, type PayloadMode } from '@cockpit/core';
import { createConnection, withTenantContext, type TenantContext } from '@cockpit/db';
import { createMemoryPayloadStorage } from '../storage/memory';
import { createEventProcessor } from './process';
import { createPricingCatalogCache } from './catalog';
import { createTenantConfigCache } from './tenant-config';
import { payloadRefCodec } from './ref-codec';
import { recordEventFailure } from './failure';
import { ClockSkewError } from './errors';

/**
 * Integracao do pipeline contra o Postgres de verdade, entrando pela fila e nao pelo
 * ingest: o teste ponta a ponta com HTTP e de outra suite.
 *
 * O que so o banco de verdade prova aqui: particao por mes, idempotencia do
 * reprocessamento, custo em `numeric` sem passar por float, isolamento entre tenants com
 * RLS ligada e a ausencia de payload bruto em coluna do Postgres.
 */

/**
 * Mesmo padrao de `packages/db/src/testing/database-available.ts`.
 *
 * A copia existe porque `@cockpit/db` nao exporta o modulo de teste, e um import por
 * caminho interno amarraria este arquivo ao layout de pastas do outro pacote.
 */
async function databaseAvailable(): Promise<boolean> {
  const url = process.env['DATABASE_URL'];

  if (url === undefined || url.trim() === '') {
    warn('DATABASE_URL nao esta definida');
    return false;
  }

  const probe = postgres(url, { max: 1, connect_timeout: 3, onnotice: () => {} });

  try {
    const rows = await probe<{ ready: boolean }[]>`
      SELECT to_regclass('public.runs') IS NOT NULL AS ready
    `;

    if (rows[0]?.ready !== true) {
      warn('o banco existe mas nao esta migrado, rode pnpm db:reset');
      return false;
    }

    return true;
  } catch (error) {
    warn(error instanceof Error ? error.message : String(error));
    return false;
  } finally {
    await probe.end({ timeout: 1 });
  }
}

function warn(motivo: string): void {
  console.warn(
    `\n[integracao] Suite pulada: ${motivo}.\n` +
      '[integracao] Rode "pnpm infra:up && pnpm db:reset" para exercitar o pipeline de verdade.\n',
  );
}

const temBanco = await databaseAvailable();
const suite = temBanco ? describe : describe.skip;

/**
 * Sem banco a suite inteira e pulada, mas o modulo continua sendo carregado. A URL de
 * descarte existe so para `createConnection` nao lancar por falta de `DATABASE_URL` e
 * transformar "suite pulada com aviso" em "suite quebrada": nenhuma query sai por ela,
 * porque nenhum teste roda.
 */
const sql: Sql = createConnection({
  url: process.env['DATABASE_URL'] ?? 'postgres://sem-banco/ausente',
  max: 4,
});

/** Provider proprio da suite: `model_pricing` e catalogo global e compartilhado. */
const PROVIDER = `teste-${randomUUID().slice(0, 8)}`;
const MODEL = 'gpt-teste';

const tenantsCriados: string[] = [];
const usuariosCriados: string[] = [];
let fxProprio = false;

afterAll(async () => {
  if (temBanco) {
    if (tenantsCriados.length > 0) {
      await sql`DELETE FROM tenants WHERE id = ANY(${tenantsCriados})`;
    }

    if (usuariosCriados.length > 0) {
      await sql`DELETE FROM users WHERE id = ANY(${usuariosCriados})`;
    }

    await sql`DELETE FROM model_pricing WHERE provider = ${PROVIDER}`;

    if (fxProprio) {
      await sql`DELETE FROM fx_rates WHERE base = 'USD' AND quote = 'BRL' AND date = current_date`;
    }
  }

  await sql.end({ timeout: 5 });
});

if (temBanco) {
  await sql`
    INSERT INTO model_pricing (provider, model, effective_from, input_per_1m, output_per_1m, cached_input_per_1m)
    VALUES (${PROVIDER}, ${MODEL}, DATE '2020-01-01', 3, 15, 1.5)
  `;

  // A cotacao e global e outra suite pode ja ter gravado a de hoje. Quem inseriu apaga no
  // fim; quem encontrou pronta deixa como estava.
  const fx = await sql<{ date: string }[]>`
    INSERT INTO fx_rates (date, base, quote, rate)
    VALUES (current_date, 'USD', 'BRL', 5.5)
    ON CONFLICT DO NOTHING
    RETURNING date::text AS date
  `;

  fxProprio = fx.length > 0;
}

const storage = createMemoryPayloadStorage({ refCodec: payloadRefCodec });

const processor = createEventProcessor({
  sql,
  storage,
  // TTL zero para o teste enxergar o catalogo que ele acabou de inserir.
  catalog: createPricingCatalogCache(sql, { ttlMs: 0 }),
  tenantConfig: createTenantConfigCache(sql, { ttlMs: 0 }),
});

interface Origem {
  readonly tenantId: string;
  readonly connectionId: string;
}

async function criarOrigem(payloadMode: PayloadMode): Promise<Origem> {
  const slug = `w-${randomUUID().slice(0, 8)}`;

  const [tenant] = await sql<{ id: string }[]>`
    INSERT INTO tenants (slug, name, settings, retention_days)
    VALUES (${slug}, ${slug}, ${sql.json({ payload_mode: payloadMode })}, 30)
    RETURNING id
  `;

  const tenantId = tenant!.id;
  tenantsCriados.push(tenantId);

  const [connection] = await sql<{ id: string }[]>`
    INSERT INTO connections (tenant_id, connector_type, name)
    VALUES (${tenantId}, 'http', 'webhook de teste')
    RETURNING id
  `;

  return { tenantId, connectionId: connection!.id };
}

async function registrarEvento(
  origem: Origem,
  event: { readonly event_id: string; readonly type: string; readonly agent: { key: string } },
): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO events_raw (tenant_id, connection_id, external_event_id, event_type, agent_key, signature_ok)
    VALUES (
      ${origem.tenantId}, ${origem.connectionId}, ${event.event_id},
      ${event.type}, ${event.agent.key}, true
    )
    RETURNING id
  `;

  return row!.id;
}

/** Instante dentro do mes corrente, que e o mes cuja particao a migration ja criou. */
function agora(): Date {
  return new Date();
}

interface EventoOptions {
  readonly agentKey?: string;
  readonly externalRunId?: string;
  readonly model?: string;
  readonly startedAt?: Date;
}

function eventoRunFinished(options: EventoOptions = {}): Record<string, unknown> {
  const startedAt = options.startedAt ?? new Date(agora().getTime() - 5_000);

  return {
    event_id: `evt-${randomUUID()}`,
    ts: new Date(startedAt.getTime() + 1_500).toISOString(),
    type: 'run.finished',
    agent: { key: options.agentKey ?? 'sdr-inbound', platform: 'n8n' },
    run: {
      id: options.externalRunId ?? 'exec-1',
      status: 'success',
      started_at: startedAt.toISOString(),
      duration_ms: 1_500,
      channel: 'whatsapp',
    },
    usage: [
      {
        provider: PROVIDER,
        model: options.model ?? MODEL,
        tokens_in: 1_000,
        tokens_out: 500,
        tokens_cached: 200,
      },
    ],
    steps: [
      { type: 'tool', name: 'busca-crm', duration_ms: 300 },
      {
        type: 'llm',
        name: 'resposta',
        provider: PROVIDER,
        model: options.model ?? MODEL,
        tokens_in: 1_000,
        tokens_out: 500,
        tokens_cached: 200,
      },
    ],
    payload: {
      input: { mensagem: 'quero falar com o comercial' },
      output: { resposta: 'ja chamei o time' },
    },
  };
}

const CPF = '111.444.777-35';
const EMAIL = 'joao.silva@empresa.com.br';
const TELEFONE = '+55 11 98888-7777';

const CPF_MASCARADO = '***.***.777-35';
const EMAIL_MASCARADO = 'j***@empresa.com.br';
const TELEFONE_MASCARADO = '+55 (11) *****-7777';

/**
 * Evento com dado pessoal em todo campo que termina em coluna do Postgres.
 *
 * `error.message` vira `runs.error_message`, `metadata` e `business` viram
 * `runs.metadata`, `steps[].name` e `steps[].metadata` viram `spans.name` e
 * `spans.metadata`. Nenhum deles passa por object storage, entao o modo do tenant
 * precisa valer aqui tambem (ARCHITECTURE.md secao 8).
 */
function eventoComPiiEmColuna(externalRunId: string): Record<string, unknown> {
  const startedAt = new Date(agora().getTime() - 5_000);

  return {
    event_id: `evt-${randomUUID()}`,
    ts: new Date(startedAt.getTime() + 1_500).toISOString(),
    type: 'run.failed',
    agent: { key: 'sdr-inbound', platform: 'n8n' },
    run: {
      id: externalRunId,
      status: 'error',
      started_at: startedAt.toISOString(),
      duration_ms: 1_500,
    },
    error: { code: 'CRM_TIMEOUT', message: `Nao consegui responder ${EMAIL}, CPF ${CPF}` },
    metadata: { contato: { telefone: TELEFONE }, tentativas: 3 },
    business: { lead: `lead de ${EMAIL}`, score_bant: 78 },
    steps: [{ type: 'tool', name: `consulta-crm ${CPF}`, metadata: { titular: EMAIL } }],
    tags: [`campanha-julho`, `titular-${CPF}`],
  };
}

interface ColunasComTexto {
  readonly error_message: string | null;
  readonly metadata: string;
  readonly tags: readonly string[];
  readonly span_name: string;
  readonly span_metadata: string;
}

/** Le como texto o que foi parar em coluna, que e onde a asercao precisa olhar. */
async function lerColunasComTexto(
  tenantId: string,
  externalRunId: string,
): Promise<ColunasComTexto> {
  const [linha] = await sql<ColunasComTexto[]>`
    SELECT r.error_message,
           r.metadata::text AS metadata,
           r.tags,
           s.name           AS span_name,
           s.metadata::text AS span_metadata
    FROM runs r
    JOIN spans s ON s.tenant_id = r.tenant_id AND s.run_id = r.id
    WHERE r.tenant_id = ${tenantId} AND r.external_run_id = ${externalRunId}
  `;

  expect(linha).toBeDefined();

  return linha!;
}

interface RunRow {
  readonly id: string;
  readonly status: string;
  readonly started_at: Date;
  readonly duration_ms: number | null;
  readonly tokens_in: number;
  readonly tokens_out: number;
  readonly tokens_cached: number;
  readonly cost_usd: string | null;
  readonly cost_brl: string | null;
  readonly fx_rate: string | null;
  readonly fx_rate_date: string | null;
  readonly pricing_source: string;
  readonly input_ref: string | null;
  readonly output_ref: string | null;
  readonly channel: string | null;
}

async function lerRun(tenantId: string, externalRunId: string): Promise<readonly RunRow[]> {
  return sql<RunRow[]>`
    SELECT id, status, started_at, duration_ms, tokens_in, tokens_out, tokens_cached,
           cost_usd, cost_brl, fx_rate, fx_rate_date::text AS fx_rate_date, pricing_source::text AS pricing_source,
           input_ref, output_ref, channel
    FROM runs
    WHERE tenant_id = ${tenantId} AND external_run_id = ${externalRunId}
  `;
}

async function lerPayload(ref: string): Promise<unknown> {
  const stored = await storage.get(ref);

  expect(stored).not.toBeNull();

  return JSON.parse(new TextDecoder().decode(stored!.body));
}

suite('pipeline do worker', () => {
  it('processa um evento ponta a ponta: run, spans, payload, rollup e evento fechado', async () => {
    const origem = await criarOrigem('full');
    const event = eventoRunFinished({ externalRunId: 'exec-ponta-a-ponta' });
    const eventRawId = await registrarEvento(
      origem,
      event as unknown as { event_id: string; type: string; agent: { key: string } },
    );

    const resultado = await processor.process({ ...origem, eventRawId, event });

    expect(resultado.runId).not.toBeNull();
    expect(resultado.spans).toBe(2);
    expect(resultado.pricingSource).toBe('catalog');
    expect(resultado.unpricedModels).toEqual([]);

    const runs = await lerRun(origem.tenantId, 'exec-ponta-a-ponta');

    expect(runs).toHaveLength(1);

    const run = runs[0]!;

    expect(run.status).toBe('success');
    expect(run.duration_ms).toBe(1_500);
    expect(run.tokens_in).toBe(1_000);
    expect(run.tokens_out).toBe(500);
    expect(run.tokens_cached).toBe(200);
    expect(run.channel).toBe('whatsapp');

    // 800 tokens de entrada cheia a 3/1M, 200 de cache a 1.5/1M e 500 de saida a 15/1M.
    expect(run.cost_usd).toBe('0.010200');
    expect(run.pricing_source).toBe('catalog');

    // A taxa fica congelada na linha, e o valor em BRL e ela aplicada ao custo em USD. A
    // comparacao usa a taxa gravada, e nao uma constante, porque `fx_rates` e catalogo
    // global e outra suite pode ter cadastrado a cotacao de hoje antes desta.
    expect(run.fx_rate).not.toBeNull();
    expect(run.fx_rate_date).not.toBeNull();
    expect(run.cost_brl).toBe(multiplyMoney(run.cost_usd!, run.fx_rate!));

    // Regra 3 do CLAUDE.md: a coluna guarda ponteiro, nunca o conteudo.
    expect(run.input_ref).toMatch(/^pr1_/);
    expect(run.output_ref).toMatch(/^pr1_/);
    expect(await lerPayload(run.input_ref!)).toEqual({ mensagem: 'quero falar com o comercial' });
    expect(await lerPayload(run.output_ref!)).toEqual({ resposta: 'ja chamei o time' });

    const spans = await sql<{ name: string; seq: number; cost_usd: string | null }[]>`
      SELECT name, seq, cost_usd
      FROM spans
      WHERE tenant_id = ${origem.tenantId} AND run_id = ${run.id}
      ORDER BY seq
    `;

    expect(spans.map((span) => span.name)).toEqual(['busca-crm', 'resposta']);
    expect(spans[0]?.cost_usd).toBeNull();
    expect(spans[1]?.cost_usd).toBe('0.010200');

    const metricas = resultado.metrics!;

    expect(metricas.runs).toBe(1);
    expect(metricas.runsSuccess).toBe(1);
    expect(metricas.runsError).toBe(0);
    expect(metricas.tokensIn).toBe(1_000);
    expect(metricas.costUsd).toBe('0.010200');
    expect(metricas.p50Ms).toBe(1_500);

    // O dia do rollup sai do `started_at` do run em UTC. A conferencia e contra a linha
    // gravada porque a coluna e `date` e o driver a devolve como `Date`, nao como texto.
    const rollup = await sql<{ day: string; runs: number }[]>`
      SELECT day::text AS day, runs
      FROM agent_metrics_daily
      WHERE tenant_id = ${origem.tenantId} AND day = ${toIsoDate(run.started_at)}::date
    `;

    expect(rollup[0]?.runs).toBe(1);

    const [evento] = await sql<
      { processed_at: Date | null; error: string | null; payload_ref: string | null }[]
    >`
      SELECT processed_at, error, payload_ref
      FROM events_raw
      WHERE tenant_id = ${origem.tenantId} AND id = ${eventRawId}
    `;

    expect(evento?.processed_at).not.toBeNull();
    expect(evento?.error).toBeNull();
    expect(evento?.payload_ref).toMatch(/^pr1_/);
  });

  it('reprocessar o mesmo evento nao duplica run nem span e nao mexe na metrica', async () => {
    const origem = await criarOrigem('full');
    const event = eventoRunFinished({ externalRunId: 'exec-idem' });
    const eventRawId = await registrarEvento(
      origem,
      event as unknown as { event_id: string; type: string; agent: { key: string } },
    );
    const job = { ...origem, eventRawId, event };

    const primeira = await processor.process(job);
    const objetosDepoisDaPrimeira = storage.size;
    const segunda = await processor.process(job);

    expect(segunda.runId).toBe(primeira.runId);
    expect(segunda.metrics).toEqual(primeira.metrics);
    expect(segunda.metrics?.runs).toBe(1);

    // Chave de payload deriva do run, entao a segunda passada sobrescreve o mesmo objeto.
    expect(storage.size).toBe(objetosDepoisDaPrimeira);

    const runs = await lerRun(origem.tenantId, 'exec-idem');

    expect(runs).toHaveLength(1);

    const contagem = await sql<{ count: string }[]>`
      SELECT count(*)::text AS count
      FROM spans
      WHERE tenant_id = ${origem.tenantId} AND run_id = ${primeira.runId}
    `;

    expect(contagem[0]?.count).toBe('2');
  });

  it('step.completed atrasado nao rebaixa o run encerrado nem apaga o custo do dia', async () => {
    // O caminho realista da regressao de status: a origem manda a waterfall no
    // `run.finished` e um passo solto chega depois, seja por reordenacao na fila com
    // concorrencia, seja por retentativa. O run precisa continuar `success` e o rollup
    // precisa continuar contando o sucesso e o custo.
    const origem = await criarOrigem('full');
    const finished = eventoRunFinished({ externalRunId: 'exec-atrasado' });
    const fechamento = await processor.process({
      ...origem,
      eventRawId: await registrarEvento(
        origem,
        finished as unknown as { event_id: string; type: string; agent: { key: string } },
      ),
      event: finished,
    });

    const passo = {
      event_id: `evt-${randomUUID()}`,
      ts: new Date(agora().getTime() + 1_000).toISOString(),
      type: 'step.completed',
      agent: { key: 'sdr-inbound', platform: 'n8n' },
      run: { id: 'exec-atrasado' },
      step: { type: 'tool', name: 'passo-atrasado' },
    };

    const depois = await processor.process({
      ...origem,
      eventRawId: await registrarEvento(origem, passo),
      event: passo,
    });

    expect(depois.runId).toBe(fechamento.runId);

    const runs = await lerRun(origem.tenantId, 'exec-atrasado');

    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('success');
    // Custo e tokens do fechamento continuam gravados: o passo nao informa consumo, e
    // "nao sei" nunca pode virar zero.
    expect(runs[0]?.cost_usd).toBe('0.010200');
    expect(runs[0]?.tokens_in).toBe(1_000);

    expect(depois.metrics?.runs).toBe(1);
    expect(depois.metrics?.runsSuccess).toBe(1);
    expect(depois.metrics?.costUsd).toBe('0.010200');
  });

  it('step.completed atrasado acrescenta o passo e preserva a waterfall ja gravada', async () => {
    // A regressao que o snapshot de spans causava: o `run.finished` grava a waterfall
    // inteira e um `step.completed` atrasado, que carrega um passo so, apagava os outros.
    // Com identidade estavel por evento de origem, o passo atrasado so acrescenta o que e
    // dele, e reprocessar qualquer um dos dois eventos nao duplica nem apaga nada.
    const origem = await criarOrigem('full');
    const finished = eventoRunFinished({ externalRunId: 'exec-waterfall' });
    const eventoFechamento = await registrarEvento(
      origem,
      finished as unknown as { event_id: string; type: string; agent: { key: string } },
    );

    const fechamento = await processor.process({
      ...origem,
      eventRawId: eventoFechamento,
      event: finished,
    });

    expect(fechamento.spans).toBe(2);

    const passo = {
      event_id: `evt-${randomUUID()}`,
      ts: new Date(agora().getTime() + 1_000).toISOString(),
      type: 'step.completed',
      agent: { key: 'sdr-inbound', platform: 'n8n' },
      run: { id: 'exec-waterfall' },
      step: { type: 'tool', name: 'passo-atrasado', duration_ms: 120 },
    };

    const eventoPasso = await registrarEvento(origem, passo);

    await processor.process({ ...origem, eventRawId: eventoPasso, event: passo });

    const nomes = async (): Promise<readonly string[]> => {
      const linhas = await sql<{ name: string }[]>`
        SELECT name
        FROM spans
        WHERE tenant_id = ${origem.tenantId} AND run_id = ${fechamento.runId}
        ORDER BY name
      `;

      return linhas.map((linha) => linha.name);
    };

    expect(await nomes()).toEqual(['busca-crm', 'passo-atrasado', 'resposta']);

    // Reprocessar o passo atrasado e idempotente: nem duplica o span dele nem ressuscita
    // a semantica de snapshot em cima dos outros dois.
    await processor.process({ ...origem, eventRawId: eventoPasso, event: passo });

    expect(await nomes()).toEqual(['busca-crm', 'passo-atrasado', 'resposta']);

    // E reprocessar o fechamento tambem: os dois spans dele sao atualizados no lugar, o
    // passo atrasado continua onde estava.
    await processor.process({ ...origem, eventRawId: eventoFechamento, event: finished });

    expect(await nomes()).toEqual(['busca-crm', 'passo-atrasado', 'resposta']);

    // A metrica do dia nao se mexe com nada disso: ela deriva de `runs`, e o run e um so.
    const [metrica] = await sql<{ runs: number }[]>`
      SELECT runs FROM agent_metrics_daily
      WHERE tenant_id = ${origem.tenantId} AND day = ${toIsoDate(fechamento.runStartedAt!)}::date
    `;

    expect(metrica?.runs).toBe(1);
  });

  it('modelo fora do catalogo fica unpriced com custo nulo, nunca zero', async () => {
    const origem = await criarOrigem('full');
    const event = eventoRunFinished({
      externalRunId: 'exec-sem-preco',
      model: 'modelo-inexistente',
    });
    const eventRawId = await registrarEvento(
      origem,
      event as unknown as { event_id: string; type: string; agent: { key: string } },
    );

    const resultado = await processor.process({ ...origem, eventRawId, event });

    expect(resultado.pricingSource).toBe('unpriced');
    expect(resultado.unpricedModels).toEqual([{ provider: PROVIDER, model: 'modelo-inexistente' }]);

    const [run] = await lerRun(origem.tenantId, 'exec-sem-preco');

    expect(run?.pricing_source).toBe('unpriced');
    expect(run?.cost_usd).toBeNull();
    expect(run?.cost_brl).toBeNull();
    // O run continua visivel na fila de modelos sem preco do console StartU.
    expect(run?.tokens_in).toBe(1_000);

    const metricas = resultado.metrics!;

    expect(metricas.costUsd).toBeNull();
    expect(metricas.runs).toBe(1);
  });

  it('payload_mode none nao sobe nada e deixa o ref nulo', async () => {
    const origem = await criarOrigem('none');
    const event = eventoRunFinished({ externalRunId: 'exec-sem-payload' });
    const eventRawId = await registrarEvento(
      origem,
      event as unknown as { event_id: string; type: string; agent: { key: string } },
    );

    const antes = storage.size;
    const resultado = await processor.process({ ...origem, eventRawId, event });

    expect(resultado.payloadMode).toBe('none');
    expect(storage.size).toBe(antes);

    const [run] = await lerRun(origem.tenantId, 'exec-sem-payload');

    expect(run?.input_ref).toBeNull();
    expect(run?.output_ref).toBeNull();

    const [evento] = await sql<{ payload_ref: string | null }[]>`
      SELECT payload_ref FROM events_raw
      WHERE tenant_id = ${origem.tenantId} AND id = ${eventRawId}
    `;

    expect(evento?.payload_ref).toBeNull();
  });

  it('data a mais de 48 horas no futuro e recusada, e nada e persistido', async () => {
    const origem = await criarOrigem('full');
    const futuro = new Date(agora().getTime() + 72 * 60 * 60 * 1000);
    const event = eventoRunFinished({ externalRunId: 'exec-futuro', startedAt: futuro });
    const eventRawId = await registrarEvento(
      origem,
      event as unknown as { event_id: string; type: string; agent: { key: string } },
    );

    await expect(processor.process({ ...origem, eventRawId, event })).rejects.toThrow(
      ClockSkewError,
    );

    expect(await lerRun(origem.tenantId, 'exec-futuro')).toHaveLength(0);

    const [evento] = await sql<{ processed_at: Date | null }[]>`
      SELECT processed_at FROM events_raw
      WHERE tenant_id = ${origem.tenantId} AND id = ${eventRawId}
    `;

    expect(evento?.processed_at).toBeNull();
  });

  it('falha fatal termina com a mensagem gravada em events_raw.error', async () => {
    const origem = await criarOrigem('full');
    const event = eventoRunFinished({ externalRunId: 'exec-erro' });
    const eventRawId = await registrarEvento(
      origem,
      event as unknown as { event_id: string; type: string; agent: { key: string } },
    );

    const gravou = await recordEventFailure(sql, {
      tenantId: origem.tenantId,
      eventRawId,
      message: 'ClockSkewError: relogio adiantado na origem',
    });

    expect(gravou).toBe(true);

    const [evento] = await sql<{ error: string | null; processed_at: Date | null }[]>`
      SELECT error, processed_at FROM events_raw
      WHERE tenant_id = ${origem.tenantId} AND id = ${eventRawId}
    `;

    expect(evento?.error).toContain('ClockSkewError');
    // Continua pendente: falha nao e conclusao.
    expect(evento?.processed_at).toBeNull();

    // Reprocessar com sucesso limpa o erro anterior.
    await processor.process({ ...origem, eventRawId, event });

    const [depois] = await sql<{ error: string | null; processed_at: Date | null }[]>`
      SELECT error, processed_at FROM events_raw
      WHERE tenant_id = ${origem.tenantId} AND id = ${eventRawId}
    `;

    expect(depois?.error).toBeNull();
    expect(depois?.processed_at).not.toBeNull();
  });

  it('evento sem run fecha sem criar execucao', async () => {
    const origem = await criarOrigem('full');
    const event = {
      event_id: `evt-${randomUUID()}`,
      ts: agora().toISOString(),
      type: 'agent.heartbeat',
      agent: { key: 'sdr-inbound', platform: 'n8n' },
    };
    const eventRawId = await registrarEvento(
      origem,
      event as unknown as { event_id: string; type: string; agent: { key: string } },
    );

    const resultado = await processor.process({ ...origem, eventRawId, event });

    expect(resultado.runId).toBeNull();
    expect(resultado.metrics).toBeNull();

    const contagem = await sql<{ count: string }[]>`
      SELECT count(*)::text AS count FROM runs WHERE tenant_id = ${origem.tenantId}
    `;

    expect(contagem[0]?.count).toBe('0');
  });

  it.each([['none' as const], ['masked' as const]])(
    'payload_mode %s mascara error, metadata, business, tags e nome de span antes da coluna',
    async (modo) => {
      const origem = await criarOrigem(modo);
      const externalRunId = `exec-pii-${modo}`;
      const event = eventoComPiiEmColuna(externalRunId);
      const eventRawId = await registrarEvento(
        origem,
        event as unknown as { event_id: string; type: string; agent: { key: string } },
      );

      await processor.process({ ...origem, eventRawId, event });

      const colunas = await lerColunasComTexto(origem.tenantId, externalRunId);

      // Nenhuma forma do dado cru chega ao banco, nem pontuada nem so em digitos.
      const tudo = JSON.stringify(colunas);

      expect(tudo).not.toContain(CPF);
      expect(tudo).not.toContain('11144477735');
      expect(tudo).not.toContain(EMAIL);
      expect(tudo).not.toContain('98888-7777');

      // E o que sobrou continua util para o suporte: o formato sobrevive e a cauda
      // visivel identifica o caso sem reconstruir o documento.
      expect(colunas.error_message).toBe(
        `Nao consegui responder ${EMAIL_MASCARADO}, CPF ${CPF_MASCARADO}`,
      );
      expect(JSON.parse(colunas.metadata)).toEqual({
        contato: { telefone: TELEFONE_MASCARADO },
        tentativas: 3,
        business: { lead: `lead de ${EMAIL_MASCARADO}`, score_bant: 78 },
      });
      expect(colunas.tags).toEqual(['campanha-julho', `titular-${CPF_MASCARADO}`]);
      expect(colunas.span_name).toBe(`consulta-crm ${CPF_MASCARADO}`);
      expect(JSON.parse(colunas.span_metadata)).toEqual({ titular: EMAIL_MASCARADO });
    },
  );

  it('payload_mode full mantem cru o que vai para coluna, que e a escolha explicita do tenant', async () => {
    const origem = await criarOrigem('full');
    const externalRunId = 'exec-pii-full';
    const event = eventoComPiiEmColuna(externalRunId);
    const eventRawId = await registrarEvento(
      origem,
      event as unknown as { event_id: string; type: string; agent: { key: string } },
    );

    await processor.process({ ...origem, eventRawId, event });

    const colunas = await lerColunasComTexto(origem.tenantId, externalRunId);

    expect(colunas.error_message).toBe(`Nao consegui responder ${EMAIL}, CPF ${CPF}`);
    expect(JSON.parse(colunas.metadata)).toEqual({
      contato: { telefone: TELEFONE },
      tentativas: 3,
      business: { lead: `lead de ${EMAIL}`, score_bant: 78 },
    });
    expect(colunas.tags).toEqual(['campanha-julho', `titular-${CPF}`]);
    expect(colunas.span_name).toBe(`consulta-crm ${CPF}`);
    expect(JSON.parse(colunas.span_metadata)).toEqual({ titular: EMAIL });
  });

  it('mesmo external_run_id em tenants diferentes nao se mistura, nem pela RLS', async () => {
    const a = await criarOrigem('full');
    const b = await criarOrigem('full');

    for (const origem of [a, b]) {
      const event = eventoRunFinished({ externalRunId: 'exec-compartilhado' });
      const eventRawId = await registrarEvento(
        origem,
        event as unknown as { event_id: string; type: string; agent: { key: string } },
      );

      await processor.process({ ...origem, eventRawId, event });
    }

    const deA = await lerRun(a.tenantId, 'exec-compartilhado');
    const deB = await lerRun(b.tenantId, 'exec-compartilhado');

    expect(deA).toHaveLength(1);
    expect(deB).toHaveLength(1);
    expect(deA[0]!.id).not.toBe(deB[0]!.id);

    // A prova que importa e a da sessao real: admin do tenant A nao enxerga o run de B.
    const userId = randomUUID();
    await sql`
      INSERT INTO users (id, email, name) VALUES (${userId}, ${`${userId}@exemplo.test`}, 'Admin A')
    `;
    usuariosCriados.push(userId);

    await sql`
      INSERT INTO memberships (tenant_id, user_id, role, status, accepted_at)
      VALUES (${a.tenantId}, ${userId}, 'admin', 'active', now())
    `;

    const context: TenantContext = {
      tenantId: a.tenantId,
      userId,
      role: 'admin',
      isStartuStaff: false,
      impersonating: false,
      ip: '203.0.113.10',
    };

    const visiveis = await withTenantContext(sql, context, async (tx) => {
      return tx<{ tenant_id: string }[]>`
        SELECT tenant_id FROM runs WHERE external_run_id = 'exec-compartilhado'
      `;
    });

    expect(visiveis.map((linha) => linha.tenant_id)).toEqual([a.tenantId]);
  });
});
