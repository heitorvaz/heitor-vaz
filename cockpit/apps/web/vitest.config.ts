import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // O tsconfig do Next usa `jsx: preserve`, porque quem transforma e o proprio Next.
  // Fora dele ninguem transforma, entao o runtime automatico precisa ser pedido aqui,
  // senao todo teste que renderiza componente quebra em "React is not defined".
  esbuild: { jsx: 'automatic' },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
  },
});
