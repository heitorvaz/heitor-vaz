import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import postgres, { type Sql } from 'postgres';
import { buildPayloadKey } from '@cockpit/core';
import { payloadRefCodec } from '../pipeline/ref-codec';
import { createMemoryPayloadStorage } from '../storage/memory';
import { ensureTelemetryPartitions } from './ensure-partitions';
import {
  formatDefaultPartitionAlert,
  inspectDefaultPartitions,
  monitorDefaultPartitions,
} from './default-partition';
import { createTenantRetentionTargets, purgeExpiredPayloads } from './retention';

/**
 * Integracao dos jobs de manutencao contra o Postgres de verdade.
 *
 * Particao e privilegio nao existem fora do banco: nao ha versao dublada que prove
 * alguma coisa aqui. Sem banco, a suite e pulada com aviso explicito em vez de passar em
 * silencio (CLAUDE.md secao 6), no mesmo padrao de
 * packages/db/src/testing/database-available.ts.
 *
 * A conexao e a do dono do schema, que e a que o job de particao exige: ver o cabecalho
 * de `ensure-partitions.ts`.
 */

const MS_PER_DAY = 86_400_000;

async function databaseAvailable(): Promise<boolean> {
  const url = process.env['DATABASE_URL'];

  if (url === undefined || url.trim() === '') {
    avisar('DATABASE_URL nao esta definida');
    return false;
  }

  const probe = postgres(url, { max: 1, connect_timeout: 3, onnotice: () => {} });

  try {
    const rows = await probe<{ ready: boolean }[]>`
      SELECT to_regclass('public.runs_default') IS NOT NULL AS ready
    `;

    if (rows[0]?.ready !== true) {
      avisar('o banco existe mas nao tem a telemetria particionada, rode pnpm db:reset');
      return false;
    }

    return true;
  } catch (error) {
    avisar(error instanceof Error ? error.message : String(error));
    return false;
  } finally {
    await probe.end({ timeout: 1 });
  }
}

function avisar(motivo: string): void {
  console.warn(
    `\n[integracao] Suite pulada: ${motivo}.\n` +
      '[integracao] Rode "pnpm infra:up && pnpm db:reset" para exercitar os jobs de verdade.\n',
  );
}

const temBanco = await databaseAvailable();
const suite = temBanco ? describe : describe.skip;

// A conexao do postgres.js e preguicosa: sem banco nenhum teste roda, entao nenhuma
// query sai e a URL vazia nunca chega a ser discada.
const sql: Sql = postgres(process.env['DATABASE_URL'] ?? '', { max: 4, onnotice: () => {} });

const tenantsCriados: string[] = [];
const particoesCriadas: string[] = [];

afterAll(async () => {
  if (!temBanco) {
    return;
  }

  for (const tenantId of tenantsCriados) {
    await sql`DELETE FROM tenants WHERE id = ${tenantId}`;
  }

  for (const particao of particoesCriadas) {
    await sql.unsafe(`DROP TABLE IF EXISTS ${particao}`);
  }

  await sql.end({ timeout: 5 });
});

async function criarTenant(retentionDays: number): Promise<string> {
  const id = randomUUID();

  await sql`
    INSERT INTO tenants (id, slug, name, retention_days)
    VALUES (${id}, ${`job-${id.slice(0, 8)}`}, ${'tenant de teste'}, ${retentionDays})
  `;

  tenantsCriados.push(id);

  return id;
}

async function criarAgente(tenantId: string): Promise<string> {
  const rows = await sql<{ id: string }[]>`
    INSERT INTO agents (tenant_id, key, name, platform, status)
    VALUES (${tenantId}, ${`agente-${randomUUID().slice(0, 8)}`}, 'agente de teste', 'custom', 'active')
    RETURNING id
  `;

  return rows[0]!.id;
}

async function nomesDeParticao(): Promise<string[]> {
  const rows = await sql<{ name: string }[]>`
    SELECT inhrelid::regclass::text AS name
    FROM pg_inherits
    WHERE inhparent IN ('runs'::regclass, 'spans'::regclass)
    ORDER BY 1
  `;

  return rows.map((linha) => linha.name);
}

/** Sufixo `AAAA_MM` do mes deslocado, em UTC, que e a convencao de nome da secao 3. */
function sufixoDoMes(offset: number): string {
  const agora = new Date();
  const mes = new Date(Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth() + offset, 1));

  return `${mes.getUTCFullYear()}_${String(mes.getUTCMonth() + 1).padStart(2, '0')}`;
}

suite('job de particao', () => {
  it('garante o mes corrente e a folga combinada', async () => {
    const result = await ensureTelemetryPartitions(sql);

    expect(result.monthsAhead).toBe(2);

    for (let offset = 0; offset <= 2; offset += 1) {
      expect(result.partitions).toContain(`runs_${sufixoDoMes(offset)}`);
      expect(result.partitions).toContain(`spans_${sufixoDoMes(offset)}`);
    }
  });

  it('rodar duas vezes cria a particao que falta e nao mexe no que ja existe', async () => {
    // O mes corrente mais tres ainda nao existe: a migration parou no mais dois. Ele
    // serve para provar que o job de fato cria, e nao so confirma nome.
    const runsNova = `runs_${sufixoDoMes(3)}`;
    const spansNova = `spans_${sufixoDoMes(3)}`;
    const antes = await nomesDeParticao();

    expect(antes).not.toContain(runsNova);
    particoesCriadas.push(runsNova, spansNova);

    const primeira = await ensureTelemetryPartitions(sql, 3);

    // A asercao e sobre as particoes que **este** teste espera, e nao sobre a lista
    // global do banco.
    //
    // Particao nao pertence a um tenant, pertence ao banco inteiro, e as suites de
    // integracao dos varios pacotes rodam em paralelo contra o mesmo Postgres. A suite
    // de packages/db, por exemplo, cria `runs_2031_01` para provar a faixa e depois a
    // remove. Comparar a lista inteira, por igualdade ou por continencia, fazia este
    // teste falhar quando aquela particao nascia ou morria entre duas leituras daqui,
    // por um motivo que nada tem a ver com o job de particao.
    //
    // O que interessa continua provado: `antes` nao tinha a particao do mes mais tres,
    // e depois da passada ela existe.
    expect(await nomesDeParticao()).toEqual(expect.arrayContaining([runsNova, spansNova]));

    const segunda = await ensureTelemetryPartitions(sql, 3);

    // Idempotencia do job: a segunda passada relata exatamente as mesmas particoes que
    // a primeira. Esta comparacao pode ser por igualdade porque o valor sai do proprio
    // job, e nao do estado global do banco.
    expect(segunda.partitions).toEqual(primeira.partitions);
    expect(await nomesDeParticao()).toEqual(expect.arrayContaining([runsNova, spansNova]));
  });

  it('recusa folga fora de faixa em vez de criar tabela demais', async () => {
    await expect(ensureTelemetryPartitions(sql, 999)).rejects.toThrow(/monthsAhead/);
  });
});

suite('monitor da particao default', () => {
  it('acusa quando a quarentena deixa de estar vazia e volta ao normal depois da drenagem', async () => {
    const inicial = await inspectDefaultPartitions(sql);

    expect(inicial.empty).toBe(true);
    expect(formatDefaultPartitionAlert(inicial)).toBeNull();

    const tenantId = await criarTenant(90);
    const agentId = await criarAgente(tenantId);
    // Data fora de qualquer faixa: cai na default, que e o cenario da secao 8.
    const foraDeFaixa = new Date('2099-03-05T10:00:00.000Z');

    const runs = await sql<{ id: string }[]>`
      INSERT INTO runs (tenant_id, agent_id, external_run_id, status, started_at)
      VALUES (${tenantId}, ${agentId}, 'run-fora-de-faixa', 'success', ${foraDeFaixa})
      RETURNING id
    `;

    await sql`
      INSERT INTO spans (tenant_id, run_id, seq, type, name, started_at)
      VALUES (${tenantId}, ${runs[0]!.id}, 0, 'llm', 'passo fora de faixa', ${foraDeFaixa})
    `;

    const avisos: string[] = [];
    const cheia = await monitorDefaultPartitions(sql, {
      warn: (mensagem) => avisos.push(mensagem),
    });

    expect(cheia.empty).toBe(false);
    expect(cheia.runs).toBe(1);
    expect(cheia.spans).toBe(1);
    expect(cheia.buckets).toEqual([
      { table: 'runs', month: '2099_03', rows: 1 },
      { table: 'spans', month: '2099_03', rows: 1 },
    ]);

    // O mes precisa aparecer no aviso: e ele que diz qual particao esta bloqueada.
    expect(avisos).toHaveLength(1);
    expect(avisos[0]).toContain('runs_2099_03');
    expect(avisos[0]).toContain('spans_2099_03');

    await sql`DELETE FROM spans WHERE tenant_id = ${tenantId} AND started_at = ${foraDeFaixa}`;
    await sql`DELETE FROM runs WHERE tenant_id = ${tenantId} AND started_at = ${foraDeFaixa}`;

    const drenada = await monitorDefaultPartitions(sql, {
      warn: (mensagem) => avisos.push(mensagem),
    });

    expect(drenada.empty).toBe(true);
    expect(avisos).toHaveLength(1);
  });
});

suite('job de retencao de payload', () => {
  it('apaga o payload vencido, preserva o recente e nao encosta na metrica agregada', async () => {
    const tenantId = await criarTenant(7);
    const agentId = await criarAgente(tenantId);
    const agora = new Date();
    const vencido = new Date(agora.getTime() - 20 * MS_PER_DAY);
    const dia = vencido.toISOString().slice(0, 10);

    // Metrica agregada do mesmo dia do payload que vai ser apagado. E o ponto do teste:
    // `agent_metrics_daily` fica para sempre (ARCHITECTURE.md secao 8), entao expurgar
    // payload nao pode apagar historico de custo.
    await sql`
      INSERT INTO agent_metrics_daily (
        tenant_id, agent_id, day, runs, runs_success, runs_error,
        tokens_in, tokens_out, cost_usd, cost_brl, p50_ms, p95_ms
      )
      VALUES (${tenantId}, ${agentId}, ${dia}, 42, 40, 2, 1000, 500, '1.250000', '6.875000', 900, 4200)
    `;

    await sql`
      INSERT INTO runs (tenant_id, agent_id, external_run_id, status, started_at, duration_ms)
      VALUES (${tenantId}, ${agentId}, 'run-vivo', 'success', ${agora}, 900)
    `;

    const storage = createMemoryPayloadStorage({ refCodec: payloadRefCodec });
    const chaveVencida = buildPayloadKey({
      tenantId,
      kind: 'run_input',
      id: 'run_velho',
      storedAt: vencido,
    });
    const chaveRecente = buildPayloadKey({
      tenantId,
      kind: 'run_input',
      id: 'run_novo',
      storedAt: agora,
    });

    await storage.put(chaveVencida, new Uint8Array([1]));
    await storage.put(chaveRecente, new Uint8Array([2]));

    const result = await purgeExpiredPayloads({
      targets: createTenantRetentionTargets(sql),
      storage,
    });

    expect(result.failures).toEqual([]);
    expect(result.tenants).toContainEqual(
      expect.objectContaining({ tenantId, retentionDays: 7, deletedObjects: 1 }),
    );
    expect(await storage.get(payloadRefCodec.encode(chaveVencida))).toBeNull();
    expect(await storage.get(payloadRefCodec.encode(chaveRecente))).not.toBeNull();

    const metricas = await sql<{ runs: number; cost_brl: string }[]>`
      SELECT runs, cost_brl
      FROM agent_metrics_daily
      WHERE tenant_id = ${tenantId} AND agent_id = ${agentId} AND day = ${dia}
    `;

    expect(metricas).toEqual([{ runs: 42, cost_brl: '6.875000' }]);

    const execucoes = await sql<{ total: string }[]>`
      SELECT count(*) AS total FROM runs WHERE tenant_id = ${tenantId}
    `;

    expect(Number(execucoes[0]!.total)).toBe(1);
  });
});
