import { createConnection } from '../client';

/**
 * Derruba o schema `public` inteiro, incluindo a tabela de controle de migrations
 * do Drizzle. Destrutivo por definicao, entao recusa rodar contra qualquer host que
 * nao seja local para nao apagar banco de cliente por engano.
 */

const url = process.env['DATABASE_URL'] ?? '';
const host = safeHost(url);
const localHosts = new Set(['localhost', '127.0.0.1', '::1', 'postgres', 'db']);

if (!localHosts.has(host) && process.env['ALLOW_REMOTE_DB_DROP'] !== 'true') {
  console.error(
    `Recusando derrubar o banco em "${host}". Este script e apenas para o Postgres local.\n` +
      'Se voce realmente quer isso, exporte ALLOW_REMOTE_DB_DROP=true.',
  );
  process.exit(1);
}

const sql = createConnection({ max: 1 });

try {
  await sql.unsafe('DROP SCHEMA IF EXISTS drizzle CASCADE');
  // `app` guarda as funcoes de apoio da RLS, criadas na migration 0002.
  await sql.unsafe('DROP SCHEMA IF EXISTS app CASCADE');
  await sql.unsafe('DROP SCHEMA public CASCADE');
  await sql.unsafe('CREATE SCHEMA public');
  console.log(`Schemas public e app recriados em "${host}".`);
} finally {
  await sql.end();
}

function safeHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return '';
  }
}
