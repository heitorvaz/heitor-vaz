import type { TenantRole } from '@cockpit/core';
import type { Sql, TransactionSql } from 'postgres';

/**
 * Contexto obrigatorio de todo acesso a dado (CLAUDE.md secao 4, regra 1).
 *
 * Nao existe query sem `tenantId`. O repositorio recebe este objeto, filtra por ele na
 * aplicacao e ainda propaga a identidade para a sessao do Postgres, para que a RLS
 * recuse de novo do outro lado.
 */
export interface TenantContext {
  readonly tenantId: string;
  readonly userId: string;
  /** Papel no tenant. Null quando o ator e staff da StartU sem membership. */
  readonly role: TenantRole | null;
  readonly isStartuStaff: boolean;
  /** Verdadeiro quando um staff esta agindo no lugar do tenant. */
  readonly impersonating: boolean;
  /** IP do ator, exigido no `audit_log`. */
  readonly ip?: string | null;
}

/**
 * Papel do Postgres usado pelas sessoes da aplicacao.
 *
 * Precisa ser um papel comum, nunca superusuario: superusuario ignora RLS e a defesa
 * em profundidade viraria enfeite. E o mesmo papel que o Supabase usa para requisicao
 * autenticada.
 */
export const APP_DB_ROLE = 'authenticated';

/**
 * Abre uma transacao com a identidade do ator publicada na sessao.
 *
 * `request.jwt.claims` e a mesma chave que o Supabase preenche e que `auth.uid()` le,
 * entao as politicas rodam identicas em producao e no Postgres local dos testes.
 * Tudo e `LOCAL`, entao a configuracao morre junto com a transacao e nao vaza para a
 * proxima query que pegar a mesma conexao do pool.
 */
export async function withTenantContext<T>(
  sql: Sql,
  context: TenantContext,
  run: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  return sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE ${APP_DB_ROLE}`);
    await tx`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: context.userId })}, true)`;
    await tx`SELECT set_config('app.current_tenant_id', ${context.tenantId}, true)`;

    return run(tx);
  }) as Promise<T>;
}

/**
 * Executa como um usuario especifico sem escolher tenant.
 *
 * Serve para o login, que precisa descobrir as memberships antes de existir tenant, e
 * para os testes de RLS.
 */
export async function withUserSession<T>(
  sql: Sql,
  userId: string,
  run: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  return sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE ${APP_DB_ROLE}`);
    await tx`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: userId })}, true)`;

    return run(tx);
  }) as Promise<T>;
}
