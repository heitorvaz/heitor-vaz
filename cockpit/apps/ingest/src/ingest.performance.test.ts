import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalEvent, createHarness, databaseReady, type Harness } from './testing/harness';

/**
 * Prova do orcamento de latencia (CLAUDE.md secao 4, regra 5).
 *
 * O worker nao roda: e exatamente esse o ponto. O ingest so precisa autenticar,
 * registrar para idempotencia e enfileirar. Precificacao, persistencia e rollup sao
 * assincronos, e nenhum deles pode estar no caminho da resposta.
 *
 * Mede o handler completo, incluindo Argon2, HMAC, o INSERT em lote e o upsert de
 * agente. O unico ponto fora da medicao e a rede, que nao existe em `app.request`.
 */

const temBanco = await databaseReady();
const suite = temBanco ? describe : describe.skip;

/** Requisicoes medidas. Suficiente para um p95 estavel sem alongar a suite. */
const AMOSTRAS = 60;
const ORCAMENTO_MS = 100;

let harness: Harness | undefined;

beforeAll(async () => {
  if (temBanco) {
    harness = await createHarness({ rateLimit: { limit: 10_000, windowMs: 60_000 } });
  }
});

afterAll(async () => {
  await harness?.close();
});

function percentil(valores: readonly number[], p: number): number {
  const ordenados = [...valores].sort((a, b) => a - b);
  const indice = Math.min(ordenados.length - 1, Math.ceil((p / 100) * ordenados.length) - 1);

  return ordenados[indice]!;
}

suite('latencia da ingestao', () => {
  it(`responde 202 com p95 abaixo de ${ORCAMENTO_MS} ms, sem o worker rodando`, async () => {
    // A primeira requisicao paga o Argon2 e aquece o pool de conexoes. Ela entra na
    // medicao de proposito, para o numero nao ser otimista demais, mas a amostra e
    // grande o bastante para o p95 refletir o regime normal.
    const duracoes: number[] = [];

    for (let i = 0; i < AMOSTRAS; i += 1) {
      const inicio = performance.now();
      const res = await harness!.post(canonicalEvent());
      duracoes.push(performance.now() - inicio);

      expect(res.status).toBe(202);
    }

    const p50 = percentil(duracoes, 50);
    const p95 = percentil(duracoes, 95);

    console.warn(
      `[latencia] amostras=${AMOSTRAS} p50=${p50.toFixed(1)}ms ` +
        `p95=${p95.toFixed(1)}ms max=${Math.max(...duracoes).toFixed(1)}ms`,
    );

    expect(p95).toBeLessThan(ORCAMENTO_MS);
  });

  it('o cache de verificacao e o que faz o Argon2 caber no orcamento', async () => {
    // Sem cache, cada requisicao pagaria cerca de 33 ms so de Argon2id. A primeira
    // paga, as seguintes nao: e a diferenca entre caber e nao caber nos 100 ms.
    const semCache = await createHarness({ rateLimit: { limit: 1_000, windowMs: 60_000 } });

    try {
      const inicioFrio = performance.now();
      await semCache.post(canonicalEvent());
      const frio = performance.now() - inicioFrio;

      const inicioQuente = performance.now();
      await semCache.post(canonicalEvent());
      const quente = performance.now() - inicioQuente;

      console.warn(`[cache] primeira=${frio.toFixed(1)}ms seguinte=${quente.toFixed(1)}ms`);

      expect(quente).toBeLessThan(frio);
      expect(quente).toBeLessThan(ORCAMENTO_MS);
    } finally {
      await semCache.close();
    }
  });

  it('um lote de 100 eventos tambem cabe no orcamento', async () => {
    const lote = Array.from({ length: 100 }, () => canonicalEvent());

    const inicio = performance.now();
    const res = await harness!.post(lote);
    const duracao = performance.now() - inicio;

    console.warn(`[latencia] lote de 100 eventos: ${duracao.toFixed(1)}ms`);

    expect(res.status).toBe(202);
    expect(duracao).toBeLessThan(ORCAMENTO_MS);
  });
});
