import type { Sql } from 'postgres';

/**
 * Criacao antecipada das particoes mensais de `runs` e `spans`
 * (packages/db/PARTITIONING.md secao 5).
 *
 * O DDL vive no banco: `app.ensure_telemetry_partitions` cria o mes corrente e os
 * proximos, e nao faz nada quando a particao ja existe. Este job so a chama. Repetir a
 * logica de nome de particao aqui seria manter duas fontes da verdade para a mesma
 * convencao, e a que vale e a do banco, porque e ela que roda tambem pelo `pg_cron`
 * quando ele existe.
 *
 * A folga de dois meses e o que faz a virada de mes nao depender de o agendador ter
 * rodado ontem: com ela o processo pode ficar parado por semanas sem nenhum evento cair
 * na particao default.
 *
 * **Qual conexao usa este job.** A migration `0009` poe a funcao em `SECURITY DEFINER`
 * com `EXECUTE` concedido a `service_role`, como manda a secao 5 do PARTITIONING.md,
 * entao o `CREATE TABLE` interno roda como dono do schema mesmo quando quem chama e o
 * worker. Antes dela a chamada por `withServiceRole` parava com
 * `permission denied for schema public` justamente na virada de mes, que e o unico dia
 * em que ela faz alguma coisa. Hoje qualquer uma das duas conexoes serve.
 */

/** Mes corrente mais dois. Mesma folga que a migration `0007` usa na primeira chamada. */
export const PARTITION_MONTHS_AHEAD = 2;

/**
 * Teto de meses adiantados.
 *
 * Cada mes vira duas tabelas, e o valor chega de configuracao. Um zero a mais na
 * variavel de ambiente criaria milhares de particoes vazias, que e caro de desfazer.
 */
export const MAX_PARTITION_MONTHS_AHEAD = 24;

export interface EnsureTelemetryPartitionsResult {
  readonly monthsAhead: number;
  /** Nome de cada particao garantida, criada agora ou ja existente antes. */
  readonly partitions: readonly string[];
}

/**
 * Garante as particoes de telemetria do mes corrente e dos `monthsAhead` seguintes.
 *
 * Idempotente: a funcao do banco devolve o nome da particao que ja existia em vez de
 * falhar, entao rodar de novo no mesmo dia nao custa nada e nao muda nada.
 */
export async function ensureTelemetryPartitions(
  sql: Sql,
  monthsAhead: number = PARTITION_MONTHS_AHEAD,
): Promise<EnsureTelemetryPartitionsResult> {
  assertMonthsAhead(monthsAhead);

  const rows = await sql<{ partition_name: string }[]>`
    SELECT partition_name
    FROM app.ensure_telemetry_partitions(${monthsAhead}::integer) AS partition_name
  `;

  return { monthsAhead, partitions: rows.map((row) => row.partition_name) };
}

function assertMonthsAhead(monthsAhead: number): void {
  const valid =
    Number.isInteger(monthsAhead) && monthsAhead >= 0 && monthsAhead <= MAX_PARTITION_MONTHS_AHEAD;

  if (!valid) {
    throw new RangeError(
      `monthsAhead deve ser inteiro entre 0 e ${MAX_PARTITION_MONTHS_AHEAD}, recebido: ${monthsAhead}.`,
    );
  }
}
