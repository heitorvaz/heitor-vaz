import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Queue, UnrecoverableError, Worker } from 'bullmq';
import IORedis from 'ioredis';
import postgres, { type Sql } from 'postgres';
import {
  multiplyMoney,
  payloadTenantPrefix,
  toFxRate,
  toIsoDate,
  type PayloadMode,
} from '@cockpit/core';
import { createConnection, createIngestKey, withServiceRole, withUserSession } from '@cockpit/db';
import { createApp } from '@cockpit/ingest/app';
import { generateIngestKey } from '@cockpit/ingest/auth/key';
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, signPayload } from '@cockpit/ingest/auth/signature';
import { createKeyCache } from '@cockpit/ingest/deps';
import { createPayloadModeCache } from '@cockpit/ingest/payload-mode';
import { createQueuePublisher } from '@cockpit/ingest/queue';
import { createInMemoryRateLimiter } from '@cockpit/ingest/rate-limit';
import { QUEUE_NAMES, QUEUE_PREFIX } from './queues';
import {
  createEventProcessor,
  createPricingCatalogCache,
  createTenantConfigCache,
  describeFailure,
  isFatalFailure,
  payloadRefCodec,
  shouldRecordFailure,
} from './pipeline/index';
import { createFilesystemPayloadStorage } from './storage/filesystem';
import type { PayloadStorage } from './storage/port';

/**
 * Aceite do PR 5, ponta a ponta de verdade.
 *
 * O caminho exercitado aqui e o mesmo de producao, sem substituto em ponto nenhum dele:
 * `POST /v1/ingest/events` assinado -> app do ingest -> `events_raw` no Postgres ->
 * BullMQ no Redis -> `Worker` consumindo a fila -> pipeline do worker -> `runs`, `spans`,
 * `agent_metrics_daily` e payload no object storage.
 *
 * O que fica de fora e so o processo: ingest e worker rodam dentro do mesmo processo do
 * teste, em vez de dois containers. A fila entre eles e o Redis de verdade, entao a
 * fronteira que importa (o job atravessando serializado, com o payload ja submetido ao
 * modo do tenant) continua sendo exercitada.
 *
 * O armazenamento de payload e o de disco, que e o que `src/index.ts` monta hoje, em um
 * diretorio temporario apagado no fim.
 */

const TIMEOUT_JOB_MS = 30_000;

async function bancoDisponivel(): Promise<boolean> {
  const url = process.env['DATABASE_URL'];

  if (url === undefined || url.trim() === '') {
    avisar('DATABASE_URL nao esta definida');
    return false;
  }

  const probe = postgres(url, { max: 1, connect_timeout: 3, onnotice: () => {} });

  try {
    const linhas = await probe<{ pronto: boolean }[]>`
      SELECT to_regclass('public.runs') IS NOT NULL AS pronto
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

async function redisDisponivel(): Promise<boolean> {
  const url = process.env['REDIS_URL'];

  if (url === undefined || url.trim() === '') {
    avisar('REDIS_URL nao esta definida');
    return false;
  }

  // `retryStrategy` nulo desliga a reconexao infinita do ioredis: sem Redis a suite
  // precisa desistir rapido e ser pulada, nao ficar tentando por minutos.
  const probe = new IORedis(url, {
    lazyConnect: true,
    connectTimeout: 3_000,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  });

  try {
    await probe.connect();
    await probe.ping();
    return true;
  } catch (erro) {
    avisar(erro instanceof Error ? erro.message : String(erro));
    return false;
  } finally {
    probe.disconnect();
  }
}

function avisar(motivo: string): void {
  console.warn(
    `\n[ponta a ponta] Suite pulada: ${motivo}.\n` +
      '[ponta a ponta] Rode "pnpm infra:up && pnpm db:reset" para exercitar ingest, fila e worker.\n',
  );
}

const temInfra = (await bancoDisponivel()) && (await redisDisponivel());
const suite = temInfra ? describe : describe.skip;

/** Provider proprio da suite: `model_pricing` e catalogo global e compartilhado. */
const PROVIDER = `e2e-${randomUUID().slice(0, 8)}`;
const MODEL = 'gpt-e2e';
const MODELO_DESCONHECIDO = 'modelo-fora-do-catalogo';

/**
 * Dia usado por todo run desta suite, e tambem o dia da cotacao que ela cadastra.
 *
 * Duas restricoes se cruzam aqui. A primeira e a particao: `runs` so tem particao do mes
 * corrente e dos dois seguintes, entao a data precisa cair no mes corrente. A segunda e
 * que `fx_rates` e catalogo global e outra suite de integracao cria e apaga a cotacao de
 * `current_date`; se esta suite dependesse daquela linha, a limpeza de la poderia sumir
 * com a cotacao no meio de um evento daqui. Por isso o dia escolhido nunca e hoje.
 *
 * No dia 1 do mes a escolha cai no dia 2, que fica no futuro por menos de 36 horas,
 * dentro da tolerancia de 48 horas de relogio adiantado da secao 8 do PARTITIONING.md.
 */
function diaDaSuite(agora: Date): Date {
  const primeiro = Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth(), 1, 12);
  const segundo = Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth(), 2, 12);

  return new Date(agora.getUTCDate() === 1 ? segundo : primeiro);
}

const INSTANTE_DO_RUN = diaDaSuite(new Date());
const DIA = toIsoDate(INSTANTE_DO_RUN);

/** Cotacao desta suite. Distinta de 5.5 para nao passar por acidente com a de outra. */
const COTACAO = '5.250000';

interface Origem {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly secret: string;
}

let sql: Sql;
let storage: PayloadStorage;
let raizDoStorage: string;
let app: ReturnType<typeof createApp>;
let publisher: Awaited<ReturnType<typeof createQueuePublisher>>;
let fila: Queue<unknown>;
let filaRedis: IORedis;
let workerRedis: IORedis;
let worker: Worker<unknown>;
let cotacaoPropria = false;

const tenantsCriados: string[] = [];
const usuariosCriados: string[] = [];

/**
 * Desfecho de um job, por id.
 *
 * O teste precisa saber quando o worker terminou, e sondar o banco nao serve para o
 * reprocessamento: a segunda passada sobre o mesmo evento nao muda coluna nenhuma que
 * pudesse ser observada de fora. Entao a espera e pelos eventos do proprio `Worker`.
 */
interface Desfecho {
  readonly ok: boolean;
  readonly erro?: string;
}

const desfechos = new Map<string, Desfecho>();
const esperando = new Map<string, (desfecho: Desfecho) => void>();

function registrarDesfecho(jobId: string | undefined, desfecho: Desfecho): void {
  if (jobId === undefined) {
    return;
  }

  const aguardando = esperando.get(jobId);

  if (aguardando !== undefined) {
    esperando.delete(jobId);
    aguardando(desfecho);
    return;
  }

  // O job pode terminar antes de alguem pedir para esperar por ele.
  desfechos.set(jobId, desfecho);
}

function aguardarJob(jobId: string): Promise<Desfecho> {
  const pronto = desfechos.get(jobId);

  if (pronto !== undefined) {
    desfechos.delete(jobId);
    return Promise.resolve(pronto);
  }

  return new Promise<Desfecho>((resolve, reject) => {
    const relogio = setTimeout(() => {
      esperando.delete(jobId);
      reject(new Error(`o job ${jobId} nao terminou em ${TIMEOUT_JOB_MS} ms`));
    }, TIMEOUT_JOB_MS);

    esperando.set(jobId, (desfecho) => {
      clearTimeout(relogio);
      resolve(desfecho);
    });
  });
}

beforeAll(async () => {
  // Sem infra nada e montado: conexao, fila e worker so existem se a suite for rodar.
  if (!temInfra) {
    return;
  }

  sql = createConnection({ max: 8 });
  raizDoStorage = await mkdtemp(join(tmpdir(), 'cockpit-e2e-'));
  storage = createFilesystemPayloadStorage({ rootDir: raizDoStorage, refCodec: payloadRefCodec });

  await sql`
    INSERT INTO model_pricing (provider, model, effective_from, input_per_1m, output_per_1m, cached_input_per_1m)
    VALUES (${PROVIDER}, ${MODEL}, DATE '2020-01-01', 3, 15, 1.5)
  `;

  const cotacao = await sql<{ date: string }[]>`
    INSERT INTO fx_rates (date, base, quote, rate)
    VALUES (${DIA}::date, 'USD', 'BRL', ${COTACAO})
    ON CONFLICT DO NOTHING
    RETURNING date::text AS date
  `;

  cotacaoPropria = cotacao.length > 0;

  const redisUrl = process.env['REDIS_URL']!;

  publisher = createQueuePublisher(redisUrl);
  app = createApp({
    sql,
    queue: publisher,
    rateLimiter: createInMemoryRateLimiter(),
    keyCache: createKeyCache(),
    payloadModeCache: createPayloadModeCache(),
  });

  filaRedis = new IORedis(redisUrl, { maxRetriesPerRequest: null });
  fila = new Queue<unknown>(QUEUE_NAMES.ingestEvents, {
    connection: filaRedis,
    prefix: QUEUE_PREFIX,
  });

  const processor = createEventProcessor({
    sql,
    storage,
    // TTL zero para o catalogo recem inserido valer ja no primeiro evento.
    catalog: createPricingCatalogCache(sql, { ttlMs: 0 }),
    tenantConfig: createTenantConfigCache(sql, { ttlMs: 0 }),
  });

  workerRedis = new IORedis(redisUrl, { maxRetriesPerRequest: null });
  // Mesma politica de falha de `src/index.ts`: o que nao melhora com retentativa
  // interrompe o backoff em vez de ocupar a fila por cinco tentativas.
  worker = new Worker<unknown>(
    QUEUE_NAMES.ingestEvents,
    async (job) => {
      try {
        return await processor.process(job.data);
      } catch (erro) {
        if (isFatalFailure(erro)) {
          throw new UnrecoverableError(describeFailure(erro));
        }

        throw erro;
      }
    },
    { connection: workerRedis, prefix: QUEUE_PREFIX, concurrency: 4 },
  );

  worker.on('completed', (job) => {
    registrarDesfecho(job.id, { ok: true });
  });

  worker.on('failed', (job, erro) => {
    // Falha com tentativa pela frente nao e desfecho: a proxima ainda pode resolver. A
    // regra e a mesma que `src/index.ts` usa para decidir se grava `events_raw.error`.
    const ultimaParada = shouldRecordFailure({
      attemptsMade: job?.attemptsMade ?? 1,
      maxAttempts: job?.opts.attempts ?? 1,
      error: erro,
    });

    if (ultimaParada) {
      registrarDesfecho(job?.id, { ok: false, erro: describeFailure(erro) });
    }
  });

  await worker.waitUntilReady();
}, 60_000);

afterAll(async () => {
  if (!temInfra) {
    return;
  }

  await worker.close();
  await fila.close();
  await filaRedis.quit();
  await workerRedis.quit();
  await publisher.close();

  if (tenantsCriados.length > 0) {
    await sql`DELETE FROM tenants WHERE id = ANY(${tenantsCriados})`;
  }

  if (usuariosCriados.length > 0) {
    await sql`DELETE FROM users WHERE id = ANY(${usuariosCriados})`;
  }

  await sql`DELETE FROM model_pricing WHERE provider = ${PROVIDER}`;

  if (cotacaoPropria) {
    await sql`DELETE FROM fx_rates WHERE base = 'USD' AND quote = 'BRL' AND date = ${DIA}::date`;
  }

  await sql.end({ timeout: 5 });
  await rm(raizDoStorage, { recursive: true, force: true });
}, 60_000);

/** Tenant novo, com conexao e chave de ingestao proprias. */
async function criarOrigem(payloadMode: PayloadMode): Promise<Origem> {
  const slug = `e2e-${randomUUID().slice(0, 8)}`;

  const [tenant] = await sql<{ id: string }[]>`
    INSERT INTO tenants (slug, name, settings, retention_days)
    VALUES (${slug}, ${slug}, ${sql.json({ payload_mode: payloadMode })}, 30)
    RETURNING id
  `;

  const tenantId = tenant!.id;
  tenantsCriados.push(tenantId);

  const [conexao] = await sql<{ id: string }[]>`
    INSERT INTO connections (tenant_id, connector_type, name, status)
    VALUES (${tenantId}, 'http', 'webhook de teste', 'active')
    RETURNING id
  `;

  const connectionId = conexao!.id;
  const chave = await generateIngestKey('test');

  await withServiceRole(sql, (tx) =>
    createIngestKey(tx, {
      tenantId,
      connectionId,
      keyPrefix: chave.keyPrefix,
      keyHash: chave.keyHash,
    }),
  );

  return { tenantId, connectionId, secret: chave.secret };
}

/** Requisicao assinada, como qualquer cliente faria. */
async function postar(origem: Origem, evento: unknown): Promise<Response> {
  const corpo = JSON.stringify(evento);
  const timestamp = String(Date.now());

  return app.request('/v1/ingest/events', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${origem.secret}`,
      [TIMESTAMP_HEADER]: timestamp,
      [SIGNATURE_HEADER]: signPayload(origem.secret, timestamp, corpo),
    },
    body: corpo,
  });
}

interface RespostaIngest {
  readonly accepted: number;
  readonly duplicates: number;
  readonly rejected: number;
}

async function eventoRawIdDe(origem: Origem, eventId: string): Promise<string> {
  const [linha] = await sql<{ id: string }[]>`
    SELECT id FROM events_raw
    WHERE tenant_id = ${origem.tenantId} AND external_event_id = ${eventId}
  `;

  expect(linha, `events_raw de ${eventId} nao foi gravado pelo ingest`).toBeDefined();

  return linha!.id;
}

/**
 * Manda o evento e espera o worker terminar com ele.
 *
 * Devolve o `events_raw.id`, que e tambem o id do job na fila: o ingest usa esse valor
 * como `jobId` justamente para o mesmo evento nunca virar dois jobs.
 */
async function enviarEProcessar(
  origem: Origem,
  evento: { readonly event_id: string },
): Promise<string> {
  const resposta = await postar(origem, evento);

  expect(resposta.status).toBe(202);

  const corpo = (await resposta.json()) as RespostaIngest;

  expect(corpo.accepted).toBe(1);

  const eventRawId = await eventoRawIdDe(origem, evento.event_id);
  const desfecho = await aguardarJob(eventRawId);

  expect(desfecho.erro ?? 'sem erro').toBe('sem erro');
  expect(desfecho.ok).toBe(true);

  return eventRawId;
}

interface OpcoesEvento {
  readonly agentKey?: string;
  readonly externalRunId?: string;
  readonly model?: string;
  readonly payload?: Record<string, unknown>;
}

/** Evento canonico da secao 3.1 da spec, com consumo, waterfall e payload. */
function eventoRunFinished(opcoes: OpcoesEvento = {}): Record<string, unknown> {
  const modelo = opcoes.model ?? MODEL;

  return {
    event_id: `evt-${randomUUID()}`,
    type: 'run.finished',
    ts: new Date(INSTANTE_DO_RUN.getTime() + 2_400).toISOString(),
    agent: { key: opcoes.agentKey ?? 'sdr-inbound', name: 'SDR Inbound', platform: 'n8n' },
    run: {
      id: opcoes.externalRunId ?? `exec-${randomUUID().slice(0, 8)}`,
      status: 'success',
      started_at: INSTANTE_DO_RUN.toISOString(),
      duration_ms: 2_400,
      channel: 'whatsapp',
      end_user_ref: 'hash_5f3c9a',
    },
    usage: [
      {
        provider: PROVIDER,
        model: modelo,
        tokens_in: 2_000,
        tokens_out: 1_000,
        tokens_cached: 500,
      },
    ],
    steps: [
      { type: 'tool', name: 'busca-crm', duration_ms: 300, status: 'ok' },
      {
        type: 'llm',
        name: 'resposta',
        duration_ms: 1_800,
        provider: PROVIDER,
        model: modelo,
        tokens_in: 2_000,
        tokens_out: 1_000,
        tokens_cached: 500,
      },
    ],
    business: { lead_qualificado: true, score_bant: 78 },
    tags: ['producao'],
    ...(opcoes.payload === undefined ? {} : { payload: opcoes.payload }),
  };
}

/**
 * 1500 tokens de entrada cheia a 3/1M, 500 de cache a 1.5/1M e 1000 de saida a 15/1M.
 * Conta fechada a mao de proposito: se o motor mudar, e este numero que denuncia.
 */
const CUSTO_USD = '0.020250';

interface LinhaRun {
  readonly id: string;
  readonly agent_id: string;
  readonly status: string;
  readonly started_at: Date;
  readonly ended_at: Date | null;
  readonly duration_ms: number | null;
  readonly channel: string | null;
  readonly end_user_ref: string | null;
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
}

async function lerRuns(tenantId: string, externalRunId: string): Promise<readonly LinhaRun[]> {
  return sql<LinhaRun[]>`
    SELECT id, agent_id, status, started_at, ended_at, duration_ms, channel, end_user_ref,
           tokens_in, tokens_out, tokens_cached, cost_usd, cost_brl, fx_rate,
           fx_rate_date::text AS fx_rate_date, pricing_source::text AS pricing_source,
           input_ref, output_ref
    FROM runs
    WHERE tenant_id = ${tenantId} AND external_run_id = ${externalRunId}
  `;
}

interface LinhaSpan {
  readonly seq: number;
  readonly type: string;
  readonly name: string;
  readonly duration_ms: number | null;
  readonly status: string | null;
  readonly model: string | null;
  readonly tokens_in: number;
  readonly cost_usd: string | null;
}

async function lerSpans(tenantId: string, runId: string): Promise<readonly LinhaSpan[]> {
  return sql<LinhaSpan[]>`
    SELECT seq, type::text AS type, name, duration_ms, status, model, tokens_in, cost_usd
    FROM spans
    WHERE tenant_id = ${tenantId} AND run_id = ${runId}
    ORDER BY seq
  `;
}

interface LinhaMetrica {
  readonly day: string;
  readonly runs: number;
  readonly runs_success: number;
  readonly runs_error: number;
  readonly tokens_in: number;
  readonly tokens_out: number;
  readonly cost_usd: string | null;
  readonly cost_brl: string | null;
  readonly p50_ms: number | null;
  readonly p95_ms: number | null;
}

async function lerMetricas(tenantId: string): Promise<readonly LinhaMetrica[]> {
  return sql<LinhaMetrica[]>`
    SELECT day::text AS day, runs, runs_success, runs_error,
           tokens_in::int AS tokens_in, tokens_out::int AS tokens_out,
           cost_usd, cost_brl, p50_ms, p95_ms
    FROM agent_metrics_daily
    WHERE tenant_id = ${tenantId}
    ORDER BY day
  `;
}

async function lerPayload(ref: string): Promise<unknown> {
  const guardado = await storage.get(ref);

  expect(guardado, `nada em object storage para o ref ${ref}`).not.toBeNull();

  return JSON.parse(new TextDecoder().decode(guardado!.body));
}

suite('ponta a ponta: POST no ingest, fila e worker', () => {
  it('persiste o run com custo em USD e em BRL, a waterfall e o rollup do dia', async () => {
    const origem = await criarOrigem('full');
    const evento = eventoRunFinished({
      externalRunId: 'exec-aceite',
      payload: {
        input: { mensagem: 'quero falar com o comercial' },
        output: { resposta: 'ja chamei o time' },
      },
    });

    const eventRawId = await enviarEProcessar(origem, evento as { event_id: string });

    const runs = await lerRuns(origem.tenantId, 'exec-aceite');

    expect(runs).toHaveLength(1);

    const run = runs[0]!;

    expect(run.status).toBe('success');
    expect(run.started_at.toISOString()).toBe(INSTANTE_DO_RUN.toISOString());
    expect(run.duration_ms).toBe(2_400);
    expect(run.channel).toBe('whatsapp');
    expect(run.end_user_ref).toBe('hash_5f3c9a');
    expect(run.tokens_in).toBe(2_000);
    expect(run.tokens_out).toBe(1_000);
    expect(run.tokens_cached).toBe(500);

    // Custo em USD sai do catalogo, e o BRL e ele convertido pela cotacao do dia do run,
    // congelada na linha junto com a data (CLAUDE.md secao 4, regra 8).
    expect(run.cost_usd).toBe(CUSTO_USD);
    expect(run.pricing_source).toBe('catalog');
    expect(run.fx_rate).toBe(toFxRate(COTACAO));
    expect(run.fx_rate_date).toBe(DIA);
    expect(run.cost_brl).toBe(multiplyMoney(CUSTO_USD, COTACAO));
    expect(run.cost_brl).toBe('0.106313');

    const spans = await lerSpans(origem.tenantId, run.id);

    expect(spans.map((span) => span.name)).toEqual(['busca-crm', 'resposta']);
    expect(spans[0]?.type).toBe('tool');
    expect(spans[0]?.cost_usd).toBeNull();
    expect(spans[1]?.model).toBe(MODEL);
    expect(spans[1]?.cost_usd).toBe(CUSTO_USD);

    const metricas = await lerMetricas(origem.tenantId);

    expect(metricas).toEqual([
      {
        day: DIA,
        runs: 1,
        runs_success: 1,
        runs_error: 0,
        tokens_in: 2_000,
        tokens_out: 1_000,
        cost_usd: CUSTO_USD,
        cost_brl: multiplyMoney(CUSTO_USD, COTACAO),
        p50_ms: 2_400,
        p95_ms: 2_400,
      },
    ]);

    // O evento bruto fecha com o ponteiro do payload e sem erro.
    const [linha] = await sql<
      { processed_at: Date | null; error: string | null; payload_ref: string | null }[]
    >`
      SELECT processed_at, error, payload_ref
      FROM events_raw
      WHERE tenant_id = ${origem.tenantId} AND id = ${eventRawId}
    `;

    expect(linha?.processed_at).not.toBeNull();
    expect(linha?.error).toBeNull();
    expect(linha?.payload_ref).toMatch(/^pr1_/);

    // Coluna guarda ponteiro, nunca conteudo (CLAUDE.md secao 4, regra 3).
    expect(run.input_ref).toMatch(/^pr1_/);
    expect(await lerPayload(run.input_ref!)).toEqual({ mensagem: 'quero falar com o comercial' });
    expect(await lerPayload(run.output_ref!)).toEqual({ resposta: 'ja chamei o time' });
  });

  it('reprocessar o mesmo evento nao duplica run nem span e nao altera a metrica', async () => {
    const origem = await criarOrigem('full');
    const evento = eventoRunFinished({
      externalRunId: 'exec-idempotente',
      payload: { input: { pergunta: 'qual o prazo' }, output: { resposta: 'dois dias' } },
    });

    const eventRawId = await enviarEProcessar(origem, evento as { event_id: string });

    const runsAntes = await lerRuns(origem.tenantId, 'exec-idempotente');
    const spansAntes = await lerSpans(origem.tenantId, runsAntes[0]!.id);
    const metricasAntes = await lerMetricas(origem.tenantId);

    expect(runsAntes).toHaveLength(1);
    expect(spansAntes).toHaveLength(2);

    // Primeira camada de idempotencia: o mesmo `event_id` na mesma conexao nao vira um
    // segundo evento nem um segundo job (CLAUDE.md secao 4, regra 6).
    const repetido = await postar(origem, evento);

    expect(repetido.status).toBe(202);

    const corpoRepetido = (await repetido.json()) as RespostaIngest;

    expect(corpoRepetido).toMatchObject({ accepted: 0, duplicates: 1, rejected: 0 });

    const eventosGravados = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total FROM events_raw WHERE tenant_id = ${origem.tenantId}
    `;

    expect(eventosGravados[0]?.total).toBe('1');

    // Segunda camada, que e a que o aceite cobra: o worker processa o mesmo evento de
    // novo. E o que acontece numa retentativa da fila ou num reprocessamento manual da
    // DLQ. O job levado adiante e exatamente o que o ingest publicou, lido do Redis; so
    // o id muda, porque o BullMQ deduplica por ele e nunca entregaria o mesmo id duas
    // vezes.
    const publicado = await fila.getJob(eventRawId);

    expect(publicado, 'o job publicado pelo ingest sumiu da fila').toBeDefined();

    // O BullMQ recusa `:` em id de job, entao o sufixo vai de hifen.
    const idDoReprocessamento = `${eventRawId}-reprocessamento`;

    await fila.add('event', publicado!.data, {
      jobId: idDoReprocessamento,
      attempts: 5,
      backoff: { type: 'exponential', delay: 1_000 },
      removeOnComplete: 1_000,
      removeOnFail: 5_000,
    });

    const desfecho = await aguardarJob(idDoReprocessamento);

    expect(desfecho.erro ?? 'sem erro').toBe('sem erro');

    const runsDepois = await lerRuns(origem.tenantId, 'exec-idempotente');

    expect(runsDepois).toHaveLength(1);
    expect(runsDepois[0]!.id).toBe(runsAntes[0]!.id);
    expect(runsDepois[0]!.started_at.toISOString()).toBe(runsAntes[0]!.started_at.toISOString());
    // A chave do payload deriva do id do run, entao a segunda passada sobrescreve o mesmo
    // objeto em vez de acumular copia.
    expect(runsDepois[0]!.input_ref).toBe(runsAntes[0]!.input_ref);

    const spansDepois = await lerSpans(origem.tenantId, runsDepois[0]!.id);

    expect(spansDepois).toHaveLength(2);
    expect(spansDepois).toEqual(spansAntes);

    const metricasDepois = await lerMetricas(origem.tenantId);

    expect(metricasDepois).toEqual(metricasAntes);
    expect(metricasDepois[0]?.runs).toBe(1);
    expect(metricasDepois[0]?.runs_success).toBe(1);
    expect(metricasDepois[0]?.cost_usd).toBe(CUSTO_USD);
  });

  it('evento sem desfecho chegando depois do fim nao rebaixa o run nem a metrica', async () => {
    const origem = await criarOrigem('full');
    const fim = eventoRunFinished({ externalRunId: 'exec-fora-de-ordem' });

    await enviarEProcessar(origem, fim as { event_id: string });

    const metricasAntes = await lerMetricas(origem.tenantId);

    expect(metricasAntes[0]?.runs_success).toBe(1);

    // `step.completed` nao afirma desfecho nenhum, entao o worker o traduz para
    // `running`. Chegando depois do `run.finished`, ele nao pode desfazer o sucesso ja
    // conhecido, sob pena de derrubar `runs_success` no rollup.
    const passo = {
      event_id: `evt-${randomUUID()}`,
      type: 'step.completed',
      ts: new Date(INSTANTE_DO_RUN.getTime() + 5_000).toISOString(),
      agent: { key: 'sdr-inbound', platform: 'n8n' },
      run: { id: 'exec-fora-de-ordem' },
      step: { type: 'tool', name: 'passo-atrasado', duration_ms: 120, status: 'ok' },
    };

    await enviarEProcessar(origem, passo);

    const runs = await lerRuns(origem.tenantId, 'exec-fora-de-ordem');

    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('success');
    expect(runs[0]?.cost_usd).toBe(CUSTO_USD);
    expect(await lerMetricas(origem.tenantId)).toEqual(metricasAntes);
  });

  it('modelo fora do catalogo grava pricing_source unpriced com custo nulo, nunca zero', async () => {
    const origem = await criarOrigem('full');
    const evento = eventoRunFinished({
      externalRunId: 'exec-sem-preco',
      model: MODELO_DESCONHECIDO,
    });

    await enviarEProcessar(origem, evento as { event_id: string });

    const [run] = await lerRuns(origem.tenantId, 'exec-sem-preco');

    expect(run?.pricing_source).toBe('unpriced');
    expect(run?.cost_usd).toBeNull();
    expect(run?.cost_brl).toBeNull();
    // Consumo continua gravado: o run some da conta de custo, nao do historico.
    expect(run?.tokens_in).toBe(2_000);

    const [metrica] = await lerMetricas(origem.tenantId);

    expect(metrica?.runs).toBe(1);
    expect(metrica?.cost_usd).toBeNull();
    expect(metrica?.cost_brl).toBeNull();
  });
});

/**
 * Payload plantado com dado pessoal de teste.
 *
 * O CPF, o cartao e o telefone passam pelas validacoes de `packages/core/src/masking`
 * (digito verificador, Luhn e DDD), senao nem seriam reconhecidos. O marcador nao e dado
 * pessoal de proposito: ele precisa sobreviver ao mascaramento para provar que o
 * conteudo chegou ao object storage, e precisa nunca aparecer em coluna do Postgres.
 */
const CPF = '529.982.247-25';
const EMAIL = 'maria.silva@exemplo.com.br';
const TELEFONE = '+55 (11) 98765-4321';
const CARTAO = '4111 1111 1111 1111';

function payloadComPii(marcador: string): Record<string, unknown> {
  return {
    input: {
      marcador,
      mensagem: `aqui e a maria, ${EMAIL}, CPF ${CPF}`,
      telefone: TELEFONE,
      cartao: CARTAO,
    },
    output: { marcador, resposta: `retorno para ${EMAIL}` },
  };
}

suite('mascaramento por tenant, nos tres modos', () => {
  it('none nao guarda payload nenhum, nem no banco nem no object storage', async () => {
    const origem = await criarOrigem('none');
    const marcador = `marcador-${randomUUID()}`;
    const evento = eventoRunFinished({
      externalRunId: 'exec-none',
      payload: payloadComPii(marcador),
    });

    const eventRawId = await enviarEProcessar(origem, evento as { event_id: string });

    const [run] = await lerRuns(origem.tenantId, 'exec-none');

    expect(run?.input_ref).toBeNull();
    expect(run?.output_ref).toBeNull();

    const [linha] = await sql<{ payload_ref: string | null }[]>`
      SELECT payload_ref FROM events_raw
      WHERE tenant_id = ${origem.tenantId} AND id = ${eventRawId}
    `;

    expect(linha?.payload_ref).toBeNull();

    // A porta de storage nao lista, ela apaga por prefixo e devolve quantos objetos
    // saiam. Zero aqui significa que nada do tenant chegou ao bucket.
    expect(await storage.delete(payloadTenantPrefix(origem.tenantId))).toBe(0);
  });

  it('masked guarda o payload com o dado pessoal reescrito, sem perder a estrutura', async () => {
    const origem = await criarOrigem('masked');
    const marcador = `marcador-${randomUUID()}`;
    const evento = eventoRunFinished({
      externalRunId: 'exec-masked',
      payload: payloadComPii(marcador),
    });

    await enviarEProcessar(origem, evento as { event_id: string });

    const [run] = await lerRuns(origem.tenantId, 'exec-masked');
    const guardado = await lerPayload(run!.input_ref!);

    expect(guardado).toEqual({
      marcador,
      mensagem: 'aqui e a maria, m***@exemplo.com.br, CPF ***.***.247-25',
      telefone: '+55 (11) *****-4321',
      cartao: '**** **** **** 1111',
    });

    const bruto = JSON.stringify(guardado);

    expect(bruto).not.toContain(CPF);
    expect(bruto).not.toContain(EMAIL);
    expect(bruto).not.toContain('98765-4321');
    expect(bruto).not.toContain('4111 1111 1111 1111');

    expect(await lerPayload(run!.output_ref!)).toEqual({
      marcador,
      resposta: 'retorno para m***@exemplo.com.br',
    });
  });

  it('full guarda o payload como veio', async () => {
    const origem = await criarOrigem('full');
    const marcador = `marcador-${randomUUID()}`;
    const payload = payloadComPii(marcador);
    const evento = eventoRunFinished({ externalRunId: 'exec-full', payload });

    await enviarEProcessar(origem, evento as { event_id: string });

    const [run] = await lerRuns(origem.tenantId, 'exec-full');

    expect(await lerPayload(run!.input_ref!)).toEqual(payload['input']);
    expect(await lerPayload(run!.output_ref!)).toEqual(payload['output']);
  });
});

suite('garantias que o backlog cobra do PR 5', () => {
  it('nenhum payload bruto chega a coluna de runs ou de spans', async () => {
    // O tenant esta em `full`, que e o pior caso: nada do payload e reescrito no caminho,
    // entao qualquer vazamento para coluna apareceria inteiro.
    const origem = await criarOrigem('full');
    const marcador = `marcador-${randomUUID()}`;
    const evento = eventoRunFinished({
      externalRunId: 'exec-varredura',
      payload: payloadComPii(marcador),
    });

    await enviarEProcessar(origem, evento as { event_id: string });

    const [run] = await lerRuns(origem.tenantId, 'exec-varredura');

    // O marcador esta mesmo no payload que subiu, senao a varredura abaixo passaria por
    // procurar algo que nunca existiu.
    expect(JSON.stringify(await lerPayload(run!.input_ref!))).toContain(marcador);

    // A linha inteira vira texto, entao a varredura alcanca toda coluna de uma vez,
    // inclusive `metadata` (jsonb) e `tags` (text[]), sem depender de lista mantida a mao.
    const agulha = `%${marcador}%`;

    const [runsComPayload] = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total
      FROM runs r
      WHERE r.tenant_id = ${origem.tenantId} AND r::text LIKE ${agulha}
    `;

    const [spansComPayload] = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total
      FROM spans s
      WHERE s.tenant_id = ${origem.tenantId} AND s::text LIKE ${agulha}
    `;

    expect(runsComPayload?.total).toBe('0');
    expect(spansComPayload?.total).toBe('0');

    for (const pessoal of [CPF, EMAIL, CARTAO, '98765-4321']) {
      const [vazou] = await sql<{ total: string }[]>`
        SELECT count(*)::text AS total
        FROM runs r
        WHERE r.tenant_id = ${origem.tenantId} AND r::text LIKE ${`%${pessoal}%`}
      `;

      expect(vazou?.total, `dado pessoal "${pessoal}" apareceu em coluna de runs`).toBe('0');
    }

    // Contraprova da varredura: procurando algo que esta mesmo na linha, ela acha.
    const [achou] = await sql<{ total: string }[]>`
      SELECT count(*)::text AS total
      FROM runs r
      WHERE r.tenant_id = ${origem.tenantId} AND r::text LIKE '%exec-varredura%'
    `;

    expect(achou?.total).toBe('1');
  });

  it('um tenant nao enxerga run, span nem metrica do outro, nem com a mesma chave de run', async () => {
    const alfa = await criarOrigem('full');
    const beta = await criarOrigem('full');

    for (const origem of [alfa, beta]) {
      const evento = eventoRunFinished({
        agentKey: 'sdr-compartilhado',
        externalRunId: 'exec-compartilhado',
        payload: { input: { de: origem.tenantId } },
      });

      await enviarEProcessar(origem, evento as { event_id: string });
    }

    const runsDeAlfa = await lerRuns(alfa.tenantId, 'exec-compartilhado');
    const runsDeBeta = await lerRuns(beta.tenantId, 'exec-compartilhado');

    expect(runsDeAlfa).toHaveLength(1);
    expect(runsDeBeta).toHaveLength(1);
    expect(runsDeAlfa[0]!.id).not.toBe(runsDeBeta[0]!.id);
    expect(runsDeAlfa[0]!.agent_id).not.toBe(runsDeBeta[0]!.agent_id);

    // A prova que vale e a da sessao real: um admin de alfa consulta sem filtro nenhum e
    // e a RLS que poda (CLAUDE.md secao 4, regra 2).
    const userId = randomUUID();

    await sql`
      INSERT INTO users (id, email, name)
      VALUES (${userId}, ${`${userId}@exemplo.test`}, 'Admin do alfa')
    `;

    usuariosCriados.push(userId);

    await sql`
      INSERT INTO memberships (tenant_id, user_id, role, status, accepted_at)
      VALUES (${alfa.tenantId}, ${userId}, 'admin', 'active', now())
    `;

    const alcance = await withUserSession(sql, userId, async (tx) => ({
      runs: await tx<{ tenant_id: string }[]>`SELECT tenant_id FROM runs`,
      spans: await tx<{ tenant_id: string }[]>`SELECT tenant_id FROM spans`,
      metricas: await tx<{ tenant_id: string }[]>`SELECT tenant_id FROM agent_metrics_daily`,
      doOutro: await tx<{ id: string }[]>`
        SELECT id FROM runs WHERE tenant_id = ${beta.tenantId}
      `,
    }));

    expect(alcance.runs).toHaveLength(1);
    expect(alcance.runs.every((linha) => linha.tenant_id === alfa.tenantId)).toBe(true);
    expect(alcance.spans.length).toBeGreaterThan(0);
    expect(alcance.spans.every((linha) => linha.tenant_id === alfa.tenantId)).toBe(true);
    expect(alcance.metricas).toHaveLength(1);
    expect(alcance.metricas.every((linha) => linha.tenant_id === alfa.tenantId)).toBe(true);
    expect(alcance.doOutro).toEqual([]);
  });
});
