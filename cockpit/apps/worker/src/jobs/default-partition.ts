import type { Sql } from 'postgres';

/**
 * Monitor da particao default de `runs` e `spans`
 * (packages/db/PARTITIONING.md secao 8).
 *
 * A default e quarentena, nao destino. Ela existe para que um evento com `started_at`
 * fora de qualquer faixa nao seja perdido, e a expectativa e que fique sempre vazia. Ter
 * linha ali dentro cobra um preco especifico: **enquanto a default contiver linha de um
 * mes, a particao daquele mes nao pode ser criada**, porque o
 * `CREATE TABLE ... PARTITION OF` recusa a faixa que ja tem linha na default. Ou seja,
 * linha esquecida aqui derruba o job da secao 5 no mes seguinte.
 *
 * Por isso o relatorio nao devolve so o total: ele agrupa por mes, que e a unidade da
 * drenagem descrita na secao 8. Quem for drenar precisa saber qual mes desanexar, e
 * descobrir isso no meio do incidente e trabalho a mais.
 *
 * A consulta e nas particoes pelo nome, e nao pela mae, porque nao existe forma de pedir
 * "as linhas que nao couberam em nenhuma faixa" pela mae. E leitura de manutencao, feita
 * pela conexao do dono, no mesmo espirito do job de particao: nenhum papel da aplicacao
 * tem privilegio direto em particao (secao 7), e este job nao abre excecao a isso.
 */

export type PartitionedTable = 'runs' | 'spans';

export interface DefaultPartitionBucket {
  readonly table: PartitionedTable;
  /** Mes das linhas em UTC, `AAAA_MM`, que e o sufixo da particao que falta criar. */
  readonly month: string;
  readonly rows: number;
}

export interface DefaultPartitionReport {
  readonly runs: number;
  readonly spans: number;
  /** Estado esperado. Falso significa que existe mes bloqueado para criacao. */
  readonly empty: boolean;
  /** Um item por (tabela, mes), do mais antigo para o mais novo. */
  readonly buckets: readonly DefaultPartitionBucket[];
}

interface BucketRow {
  readonly month: string;
  readonly rows: string | number;
}

/**
 * Conta o que caiu na quarentena, agrupado pelo mes que a linha deveria ocupar.
 *
 * Barata pela propria expectativa: a default e vazia no caminho normal, entao a varredura
 * nao le nada.
 */
export async function inspectDefaultPartitions(sql: Sql): Promise<DefaultPartitionReport> {
  // Nome de particao nao entra por parametro, entao as duas consultas sao literais.
  const [runsRows, spansRows] = await Promise.all([
    sql<BucketRow[]>`
      SELECT to_char(date_trunc('month', started_at AT TIME ZONE 'UTC'), 'YYYY_MM') AS month,
             count(*) AS rows
      FROM runs_default
      GROUP BY 1
      ORDER BY 1
    `,
    sql<BucketRow[]>`
      SELECT to_char(date_trunc('month', started_at AT TIME ZONE 'UTC'), 'YYYY_MM') AS month,
             count(*) AS rows
      FROM spans_default
      GROUP BY 1
      ORDER BY 1
    `,
  ]);

  const buckets = [...toBuckets('runs', runsRows), ...toBuckets('spans', spansRows)];
  const runs = total(buckets, 'runs');
  const spans = total(buckets, 'spans');

  return { runs, spans, empty: runs === 0 && spans === 0, buckets };
}

/**
 * Texto do alerta, ou `null` quando esta tudo no estado esperado.
 *
 * Devolver `null` em vez de uma frase tranquilizadora e de proposito: quem chama so
 * precisa avisar quando ha o que avisar, e um alerta diario dizendo "vazia" treinaria
 * qualquer um a ignorar a linha de log seguinte.
 */
export function formatDefaultPartitionAlert(report: DefaultPartitionReport): string | null {
  if (report.empty) {
    return null;
  }

  const detalhe = report.buckets
    .map((bucket) => `${bucket.table}_${bucket.month} (${bucket.rows})`)
    .join(', ');

  return (
    `particao default nao esta vazia: ${report.runs} run(s) e ${report.spans} span(s). ` +
    `Mes bloqueado para criacao: ${detalhe}. ` +
    'Drenar conforme a secao 8 de packages/db/PARTITIONING.md.'
  );
}

export interface MonitorDefaultPartitionsOptions {
  /** Injetavel para o teste ler o aviso sem depender do console. */
  readonly warn?: (message: string) => void;
}

/**
 * O job em si: inspeciona e avisa.
 *
 * Nao lanca quando encontra linha. A default cheia e um alerta de operacao, nao uma
 * falha do job, e transformar isso em erro so encheria a DLQ com o mesmo item todo dia
 * ate alguem drenar a mao.
 */
export async function monitorDefaultPartitions(
  sql: Sql,
  options: MonitorDefaultPartitionsOptions = {},
): Promise<DefaultPartitionReport> {
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const report = await inspectDefaultPartitions(sql);
  const alerta = formatDefaultPartitionAlert(report);

  if (alerta !== null) {
    warn(alerta);
  }

  return report;
}

function toBuckets(table: PartitionedTable, rows: readonly BucketRow[]): DefaultPartitionBucket[] {
  // `count(*)` e int8 e volta como string no driver, entao a conversao e explicita.
  return rows.map((row) => ({ table, month: row.month, rows: Number(row.rows) }));
}

function total(buckets: readonly DefaultPartitionBucket[], table: PartitionedTable): number {
  return buckets
    .filter((bucket) => bucket.table === table)
    .reduce((soma, bucket) => soma + bucket.rows, 0);
}
