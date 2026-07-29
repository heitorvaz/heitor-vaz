import postgres from 'postgres';

/**
 * Verifica se ha um Postgres migrado do outro lado.
 *
 * Os testes de integracao provam RLS, e RLS so existe no banco de verdade: nao ha
 * versao dublada que prove alguma coisa aqui. Quando o banco nao esta de pe, a suite e
 * pulada com aviso explicito em vez de passar em silencio, que e o que CLAUDE.md secao
 * 6 espera.
 */
export async function databaseAvailable(): Promise<boolean> {
  const url = process.env['DATABASE_URL'];

  if (url === undefined || url.trim() === '') {
    warn('DATABASE_URL nao esta definida');
    return false;
  }

  const sql = postgres(url, { max: 1, connect_timeout: 3, onnotice: () => {} });

  try {
    const rows = await sql<{ ready: boolean }[]>`
      SELECT to_regclass('public.memberships') IS NOT NULL AS ready
    `;

    if (rows[0]?.ready !== true) {
      warn('o banco existe mas nao esta migrado, rode pnpm db:reset');
      return false;
    }

    return true;
  } catch (error) {
    warn(error instanceof Error ? error.message : String(error));
    return false;
  } finally {
    await sql.end({ timeout: 1 });
  }
}

function warn(motivo: string): void {
  console.warn(
    `\n[integracao] Suite pulada: ${motivo}.\n` +
      '[integracao] Rode "pnpm infra:up && pnpm db:reset" para exercitar RLS de verdade.\n',
  );
}
