import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // `types.ts` e so declaracao de tipo, sem nada em tempo de execucao, e o barrel
      // nao tem logica propria.
      exclude: ['src/**/*.test.ts', 'src/index.ts', 'src/pricing/types.ts'],
      // Aceite do PR 2 no backlog: cobertura do pacote acima de 85%.
      thresholds: {
        statements: 85,
        branches: 85,
        functions: 85,
        lines: 85,
      },
    },
  },
});
