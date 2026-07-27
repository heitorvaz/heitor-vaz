import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createConnection } from '../client';

const migrationsFolder = resolve(import.meta.dirname, '../../migrations');

const sql = createConnection({ max: 1 });

try {
  await migrate(drizzle(sql), { migrationsFolder });
  console.log('Migrations aplicadas.');
} finally {
  await sql.end();
}
