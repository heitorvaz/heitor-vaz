import type { CostReport } from '@/lib/cost-report';

/**
 * CSV do relatorio de custos, no dialeto que o Excel brasileiro abre com dois cliques.
 *
 * Tres escolhas, e nenhuma delas e estilo:
 *
 * 1. **Separador `;`.** Em maquina com locale pt-BR o Excel espera ponto e virgula, e nao
 *    virgula, porque a virgula ja e o separador decimal. Com virgula o arquivo abre com
 *    tudo espremido na coluna A, e a primeira reacao de quem recebe e achar que o export
 *    esta quebrado
 * 2. **BOM de UTF-8 na frente.** Sem ele o Excel do Windows assume a pagina de codigo
 *    local e nome de agente com acento chega corrompido. O BOM e a unica forma
 *    confiavel de dizer "isto e UTF-8" para o Excel
 * 3. **Quebra de linha CRLF.** E o que o RFC 4180 pede e o que o Excel antigo espera
 */

export const CSV_DELIMITER = ';';
export const CSV_NEWLINE = '\r\n';
/** Marca de ordem de bytes de UTF-8. */
export const CSV_BOM = '﻿';

/**
 * Escapa uma celula.
 *
 * Alem do caso obvio (delimitador, aspas e quebra de linha dentro do texto), ha um caso
 * de seguranca: celula comecando com `=`, `@`, `+` ou `-` e interpretada como formula pelo
 * Excel ao abrir. Nome de agente e nome de modelo vem do cliente, entao um valor assim
 * chegaria como formula na planilha de outra pessoa. O apostrofo na frente neutraliza.
 *
 * O sinal de menos exige cuidado, e por isso a regra nao e "todo `-` e perigoso". Ao
 * importar um CSV, o apostrofo **aparece** na celula, ao contrario do que acontece quando
 * alguem digita direto no Excel. Marcar toda celula iniciada por `-` sujaria a coluna de
 * variacao mensal, que e nossa e legitimamente negativa. Entao `-` e `+` so disparam a
 * protecao quando o resto da celula nao e um numero: `-12,5%` passa limpo, e
 * `-2+3+cmd|'/C calc'!A0` nao.
 */
export function escapeCsvCell(value: string): string {
  const perigoso =
    /^[=@\t\r]/.test(value) || (/^[+-]/.test(value) && !/^[+-][\d.,\s%]*$/.test(value));
  const texto = perigoso ? `'${value}` : value;

  if (
    texto.includes(CSV_DELIMITER) ||
    texto.includes('"') ||
    texto.includes('\n') ||
    texto.includes('\r')
  ) {
    return `"${texto.replaceAll('"', '""')}"`;
  }

  return texto;
}

function linha(cells: readonly string[]): string {
  return cells.map(escapeCsvCell).join(CSV_DELIMITER);
}

/**
 * Monta o arquivo inteiro.
 *
 * As seis tabelas vao no mesmo arquivo, separadas por uma linha em branco e pelo titulo
 * da secao. Um arquivo por dimensao obrigaria o cliente a baixar seis vezes e a juntar as
 * partes por conta propria, e o pedido e um relatorio, nao um dump.
 *
 * Secao vazia entra com o texto do vazio no lugar das linhas, e nao some: uma tabela
 * ausente do arquivo pareceria dado perdido no caminho.
 */
export function buildCostCsv(report: CostReport): string {
  const linhas: string[] = [linha([report.title])];

  for (const contexto of report.context) {
    linhas.push(linha([contexto]));
  }

  for (const secao of report.sections) {
    linhas.push('');
    linhas.push(linha([secao.title]));

    if (secao.rows.length === 0) {
      linhas.push(linha([secao.emptyText]));
      continue;
    }

    linhas.push(linha(secao.columns));

    for (const row of secao.rows) {
      linhas.push(linha(row));
    }
  }

  return CSV_BOM + linhas.join(CSV_NEWLINE) + CSV_NEWLINE;
}
