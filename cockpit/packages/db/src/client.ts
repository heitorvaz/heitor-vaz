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
 * Detecta conexao atras de um pooler em modo transacao.
 *
 * O caso concreto e o Supabase publicado na Vercel: a porta 6543 e o pooler em modo
 * transacao, e e a que a documentacao manda usar em ambiente serverless, porque cada
 * invocacao abriria uma conexao propria contra o Postgres e estouraria o limite.
 *
 * Nesse modo, a conexao com o servidor e devolvida ao pool ao fim de **cada
 * transacao**, e nao ao fim da sessao. Statement preparado, que o postgres.js usa por
 * padrao, vive na sessao do servidor: a proxima transacao pode cair em outra conexao,
 * onde aquele nome de statement nao existe, e a consulta falha com
 * "prepared statement does not exist". O erro e intermitente e depende de carga, entao
 * ele passa despercebido em teste e aparece em producao.
 *
 * O `withTenantContext` continua correto nesse modo: ele publica a identidade com
 * `SET LOCAL` dentro de uma transacao, e `SET LOCAL` morre junto com ela. Fosse `SET`
 * comum, a identidade vazaria para a proxima requisicao que pegasse a mesma conexao,
 * que seria uma falha de isolamento entre tenants.
 */
function usaPoolerDeTransacao(url: string): boolean {
  try {
    const parsed = new URL(url);

    return parsed.port === '6543' || parsed.searchParams.get('pgbouncer') === 'true';
  } catch {
    return false;
  }
}

/**
 * Conexao Postgres crua. Preferir `createDb`, esta fica exposta para os scripts de
 * migration e para quem precisa fechar o socket explicitamente.
 */
export function createConnection(options: DbClientOptions = {}) {
  const url = options.url ?? requireDatabaseUrl();

  return postgres(url, {
    max: options.max ?? 10,
    onnotice: () => {},
    // Fora do pooler, statement preparado continua ligado: ele e mais rapido e nao
    // custa nada quando a conexao e propria.
    prepare: !usaPoolerDeTransacao(url),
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

/** Exportada para teste: a regra de quando desligar statement preparado. */
export const __testing = { usaPoolerDeTransacao };
