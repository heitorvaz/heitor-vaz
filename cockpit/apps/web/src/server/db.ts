import { createConnection } from '@cockpit/db';
import type { Sql } from 'postgres';

/**
 * Pool unico do processo do portal.
 *
 * Next reavalia modulo a cada recompilacao em desenvolvimento, e uma conexao nova por
 * recompilacao esgota o pool do Postgres em poucos minutos. Guardar no `globalThis`
 * atravessa o hot reload; em producao o modulo e avaliado uma vez e o `globalThis` nao
 * muda nada.
 */

const KEY = Symbol.for('cockpit.web.sql');

type GlobalWithSql = typeof globalThis & { [KEY]?: Sql };

export function getSql(): Sql {
  const store = globalThis as GlobalWithSql;

  store[KEY] ??= createConnection({ max: 5 });

  return store[KEY];
}
