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
