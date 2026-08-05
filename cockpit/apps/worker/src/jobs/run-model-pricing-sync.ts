import { createConnection } from '@cockpit/db';
import { syncModelPricingCatalog } from './model-pricing-sync';

/**
 * Ponto de entrada diario do sincronismo do catalogo de precos.
 *
 * O worker nao carrega agendador proprio (ver a nota em `jobs/index.ts`), entao quem
 * chama isto uma vez por dia e o agendador da hospedagem. Rodar duas vezes no mesmo dia
 * e inofensivo: a segunda passada acha as tarifas iguais as que acabou de gravar e nao
 * escreve nada.
 *
 * O resumo sai no log com os quatro numeros que importam para decidir se algo precisa de
 * atencao humana: quantas vigencias nasceram, quantas ficaram iguais, quantas
 * conflitaram e quantas entradas a fonte trouxe que nao viraram preco. O ultimo numero e
 * o que sustenta a fila de modelos sem preco do console: entrada descartada aqui continua
 * aparecendo la, e nao vira silencio.
 */

const sql = createConnection({ max: 2 });

try {
  const resultado = await syncModelPricingCatalog({ sql });

  if (resultado.abortedByLimit) {
    console.error(
      `catalogo de precos: passada abortada pelo teto de repique. Fonte: ${resultado.sourceUrl}.`,
    );
    process.exitCode = 1;
  } else {
    console.warn(
      `catalogo de precos sincronizado de ${resultado.sourceUrl}: ` +
        `${String(resultado.created.length)} vigencia(s) nova(s) a partir de ${resultado.effectiveFrom}, ` +
        `${String(resultado.unchanged)} sem mudanca, ` +
        `${String(resultado.conflicts.length)} conflito(s), ` +
        `${String(resultado.skipped.length)} entrada(s) descartada(s) de ${String(resultado.entries)}.`,
    );
  }
} catch (error) {
  console.error(
    `catalogo de precos: sincronismo falhou: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
