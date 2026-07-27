/**
 * Leitura do ambiente necessario para falar com o Postgres.
 *
 * Nao ha fallback para uma URL default de proposito: apontar para o banco errado
 * por acidente e pior do que falhar na largada.
 */

/** Le `DATABASE_URL` e falha alto quando ela nao existe. */
export function requireDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env['DATABASE_URL']?.trim();

  if (url === undefined || url.length === 0) {
    throw new Error(
      'DATABASE_URL nao esta definida. Copie .env.example para .env na raiz do repositorio.',
    );
  }

  return url;
}
