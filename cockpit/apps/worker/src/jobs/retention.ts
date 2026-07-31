import { MAX_RETENTION_DAYS, isRetentionExpired, payloadDayPrefix } from '@cockpit/core';
import type { Sql } from 'postgres';
import type { PayloadStorage } from '../storage/port';

/**
 * Expurgo de payload por retencao (ARCHITECTURE.md secao 8).
 *
 * Duas frases do documento definem tudo aqui:
 *
 * - payload bruto tem TTL por tenant (`tenants.retention_days`) e vive em object storage
 * - `agent_metrics_daily` nao e particionada e **fica para sempre**
 *
 * Ou seja, apagar payload nao pode apagar historico de custo. A garantia disso e
 * estrutural, nao um cuidado ao escrever a consulta: **este modulo nao emite nenhum
 * DELETE em tabela**. A unica leitura no Postgres e a lista de tenants com a retencao
 * deles; tudo que e apagado sai pela porta de storage, por prefixo de chave.
 *
 * O expurgo do detalhe da execucao e outro caminho e continua sendo `DROP` de particao
 * de `runs` (packages/db/PARTITIONING.md secao 9). A linha do run pode sobreviver ao
 * payload dela: `PayloadStorage.get` devolve `null` para objeto ja expurgado, e a UI
 * mostra estado vazio explicito em vez de inventar conteudo (CLAUDE.md secao 4, regra 9).
 *
 * **Por que varrer uma janela de dias.** R2 e S3 so sabem apagar por prefixo de string, e
 * a chave e `<tenant>/<AAAA>/<MM>/<DD>/<kind>/<id>`, entao a unidade de expurgo e o dia.
 * Rodando diariamente, so um dia novo vence a cada passada, mas fixar a varredura em um
 * dia so deixaria buraco permanente se o agendador ficasse parado. A janela cobre esse
 * atraso e continua limitada, pelo mesmo motivo da folga de dois meses das particoes: um
 * valor errado nao pode virar milhares de chamadas de listagem por tenant.
 */

/** Dias de folga varridos alem do dia que acabou de vencer. */
export const RETENTION_SWEEP_DAYS = 30;

const MS_PER_DAY = 86_400_000;

export interface RetentionTarget {
  readonly tenantId: string;
  readonly retentionDays: number;
}

export interface RetentionTargetSource {
  list(): Promise<readonly RetentionTarget[]>;
}

/**
 * Todos os tenants, com a retencao configurada de cada um.
 *
 * E o unico lugar do sistema que le `tenants` sem recortar por um tenant especifico, e a
 * regra 1 do CLAUDE.md continua valendo: `tenants.id` **e** o `tenant_id`, e o recorte
 * por tenant acontece logo depois, no prefixo da chave, que nunca e montado sem ele.
 * Tenant suspenso ou arquivado entra na lista de proposito: parar de expurgar quem saiu
 * seria manter dado pessoal do cliente que encerrou contrato.
 */
export function createTenantRetentionTargets(sql: Sql): RetentionTargetSource {
  return {
    async list(): Promise<readonly RetentionTarget[]> {
      const rows = await sql<{ id: string; retention_days: number }[]>`
        SELECT id, retention_days
        FROM tenants
        ORDER BY id
      `;

      return rows.map((row) => ({ tenantId: row.id, retentionDays: row.retention_days }));
    },
  };
}

export interface ExpiredDayPrefixesInput {
  readonly tenantId: string;
  readonly retentionDays: number;
  readonly now: Date;
  readonly sweepDays?: number;
}

/**
 * Prefixos de dia que ja podem ser apagados, do mais antigo para o mais novo.
 *
 * Um dia so entra quando o **ultimo instante** dele ja venceu. Usar o inicio do dia
 * apagaria payload que ainda tem retencao a cumprir, e errar para menos aqui significa
 * apagar cedo, que e irreversivel. Errar para mais custa um dia a mais de armazenamento.
 *
 * Quem decide o vencimento e `isRetentionExpired` do dominio, e nao uma comparacao local:
 * o mesmo calculo grava o `expiresAt` junto do objeto na hora de gravar, e as duas pontas
 * precisam concordar.
 *
 * A ordem do mais antigo para o mais novo importa: uma passada interrompida no meio deixa
 * para tras o que venceu por ultimo, nunca o que esta parado ha mais tempo.
 */
export function expiredDayPrefixes(input: ExpiredDayPrefixesInput): readonly string[] {
  const sweepDays = input.sweepDays ?? RETENTION_SWEEP_DAYS;

  if (!Number.isInteger(sweepDays) || sweepDays < 1 || sweepDays > MAX_RETENTION_DAYS) {
    throw new RangeError(
      `sweepDays deve ser inteiro entre 1 e ${MAX_RETENTION_DAYS}, recebido: ${sweepDays}.`,
    );
  }

  const today = utcMidnight(input.now);
  const prefixes: string[] = [];

  for (let offset = input.retentionDays + sweepDays; offset >= input.retentionDays; offset -= 1) {
    const day = new Date(today.getTime() - offset * MS_PER_DAY);
    const lastInstant = new Date(day.getTime() + MS_PER_DAY - 1);

    if (isRetentionExpired(lastInstant, input.retentionDays, input.now)) {
      prefixes.push(payloadDayPrefix(input.tenantId, day));
    }
  }

  return prefixes;
}

export interface PurgeFailure {
  readonly tenantId: string;
  readonly prefix: string;
  readonly message: string;
}

export interface TenantPurgeResult {
  readonly tenantId: string;
  readonly retentionDays: number;
  readonly prefixes: number;
  readonly deletedObjects: number;
}

export interface PayloadRetentionResult {
  readonly tenants: readonly TenantPurgeResult[];
  readonly deletedObjects: number;
  /** Tenant cuja retencao configurada nao e utilizavel. Nada dele foi apagado. */
  readonly skipped: readonly string[];
  readonly failures: readonly PurgeFailure[];
}

export interface PayloadRetentionDeps {
  readonly targets: RetentionTargetSource;
  readonly storage: PayloadStorage;
}

export interface PayloadRetentionOptions {
  /** Injetavel para o teste fixar o instante do vencimento. */
  readonly now?: Date;
  readonly sweepDays?: number;
  readonly warn?: (message: string) => void;
}

/**
 * O job em si: para cada tenant, apaga do storage o que passou da retencao dele.
 *
 * Falha de um dia nao aborta o tenant e falha de um tenant nao aborta os outros: o
 * expurgo e por prefixo independente, entao parar tudo por causa de uma listagem que caiu
 * so adiaria o resto sem ganhar nada. As falhas voltam no resultado, contadas, para quem
 * chama decidir entre alertar e reprocessar. O que nao existe e falhar em silencio.
 */
export async function purgeExpiredPayloads(
  deps: PayloadRetentionDeps,
  options: PayloadRetentionOptions = {},
): Promise<PayloadRetentionResult> {
  const now = options.now ?? new Date();
  const sweepDays = options.sweepDays ?? RETENTION_SWEEP_DAYS;
  const warn = options.warn ?? ((message: string) => console.warn(message));

  const tenants: TenantPurgeResult[] = [];
  const skipped: string[] = [];
  const failures: PurgeFailure[] = [];
  let deletedObjects = 0;

  for (const target of await deps.targets.list()) {
    // Retencao fora de faixa e configuracao quebrada, e a resposta e nao apagar nada.
    // Cair num default aqui seria escolher por conta propria por quanto tempo o dado do
    // cliente vive, que e decisao dele, nao do job.
    if (!isUsableRetention(target.retentionDays)) {
      skipped.push(target.tenantId);
      warn(
        `retencao de payload ignorada para o tenant ${target.tenantId}: ` +
          `retention_days invalido (${target.retentionDays}).`,
      );
      continue;
    }

    const prefixes = expiredDayPrefixes({
      tenantId: target.tenantId,
      retentionDays: target.retentionDays,
      now,
      sweepDays,
    });

    let deletedForTenant = 0;

    for (const prefix of prefixes) {
      try {
        deletedForTenant += await deps.storage.delete(prefix);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        failures.push({ tenantId: target.tenantId, prefix, message });
        warn(`expurgo de payload falhou no prefixo "${prefix}": ${message}`);
      }
    }

    deletedObjects += deletedForTenant;
    tenants.push({
      tenantId: target.tenantId,
      retentionDays: target.retentionDays,
      prefixes: prefixes.length,
      deletedObjects: deletedForTenant,
    });
  }

  return { tenants, deletedObjects, skipped, failures };
}

function isUsableRetention(retentionDays: number): boolean {
  return (
    Number.isInteger(retentionDays) && retentionDays >= 0 && retentionDays <= MAX_RETENTION_DAYS
  );
}

function utcMidnight(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}
