import { createConnection } from '../client';

/**
 * Seed de desenvolvimento.
 *
 * PR 1 nao cria nenhuma tabela de dominio, entao nao ha o que semear ainda. O
 * script existe para que `pnpm db:reset` seja o mesmo comando do primeiro ao ultimo
 * PR, e valida que a conexao e as migrations estao de pe.
 *
 * O seed de tenant e de usuario chega no PR 3, junto das tabelas.
 */

const sql = createConnection({ max: 1 });

try {
  const [row] = await sql<{ applied: string }[]>`
    SELECT count(*)::text AS applied FROM drizzle.__drizzle_migrations
  `;

  console.log(`Banco acessivel. Migrations registradas: ${row?.applied ?? '0'}.`);
  console.log('Nenhum dado de dominio para semear ainda (as tabelas chegam no PR 3).');
} finally {
  await sql.end();
}
