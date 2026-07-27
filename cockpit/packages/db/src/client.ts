import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema/index';
import { requireDatabaseUrl } from './env';

export interface DbClientOptions {
  /** URL de conexao. Default: `DATABASE_URL` do ambiente. */
  readonly url?: string;
  /** Tamanho do pool. Scripts de migration usam 1 conexao. */
  readonly max?: number;
}

/**
 * Conexao Postgres crua. Preferir `createDb`, esta fica exposta para os scripts de
 * migration e para quem precisa fechar o socket explicitamente.
 */
export function createConnection(options: DbClientOptions = {}) {
  return postgres(options.url ?? requireDatabaseUrl(), {
    max: options.max ?? 10,
    onnotice: () => {},
  });
}

/**
 * Handle Drizzle.
 *
 * A partir do PR 3 nenhum consumidor usa este handle direto: todo acesso a dado
 * passa pelo repositorio, que recebe um `TenantContext` e garante o filtro por
 * `tenant_id` (CLAUDE.md secao 4, regra 1).
 */
export function createDb(options: DbClientOptions = {}) {
  return drizzle(createConnection(options), { schema });
}

export type Db = ReturnType<typeof createDb>;
