import { readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Guarda de pureza do pacote.
 *
 * CLAUDE.md secao 5 e o prompt do PR 2 sao explicitos: `packages/core` e dominio puro
 * e nao pode importar framework. Deixar isso como teste evita que a regra dependa de
 * alguem lembrar dela na revisao.
 */

const srcDir = fileURLToPath(new URL('.', import.meta.url));

const FORBIDDEN = [
  'next',
  'next/server',
  'react',
  'hono',
  'drizzle-orm',
  'postgres',
  'bullmq',
  'ioredis',
  // Builtin do Node tambem quebra a pureza: `storage/ref.ts` monta o ponteiro de payload
  // e `masking/` roda no ingest e no worker, mas o pacote precisa continuar carregavel
  // em qualquer runtime. Quem toca disco e a implementacao de apps/worker/src/storage.
  'node:fs',
  'node:path',
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);

    if (entry.isDirectory()) {
      return sourceFiles(full);
    }

    return extname(entry.name) === '.ts' && !entry.name.endsWith('.test.ts') ? [full] : [];
  });
}

describe('pureza do dominio', () => {
  const files = sourceFiles(srcDir);

  it('encontra os arquivos do pacote', () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it.each(FORBIDDEN)('nenhum arquivo importa "%s"', (dependency) => {
    const pattern = new RegExp(
      `(?:from|import)\\s+['"]${dependency.replace('/', '\\/')}(?:['"]|\\/)`,
    );

    const offenders = files.filter((file) => pattern.test(readFileSync(file, 'utf8')));

    expect(offenders).toEqual([]);
  });
});
