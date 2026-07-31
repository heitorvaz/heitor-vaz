/**
 * Schema Drizzle.
 *
 * Toda tabela com `tenant_id` tem RLS ativada, sem excecao (CLAUDE.md secao 4, regra
 * 2). As politicas e as funcoes de apoio vivem na migration
 * `0002_tenancy_rls`, porque RLS, trigger e funcao nao sao expressaveis no schema do
 * Drizzle.
 */

export * from './enums';
export * from './tenancy';
export * from './agents';
export * from './audit';
export * from './ingest';
export * from './pricing';

/**
 * `./telemetry` fica fora deste barril de proposito.
 *
 * `runs` e `spans` sao particionadas por RANGE em `started_at`. O drizzle-kit nao
 * expressa particionamento, entao basta ele enxergar essas tabelas para gerar um
 * `CREATE TABLE` comum: uma tabela nao particionada com o nome certo, que e o pior
 * resultado possivel porque parece pronta e nao e. O DDL real entra por migration
 * custom (`0007_telemetry_partitions`), como manda packages/db/PARTITIONING.md.
 *
 * Quem precisar dos tipos das duas tabelas importa de './telemetry' direto.
 */
