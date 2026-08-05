import { describe, expect, it } from 'vitest';
import type { CostReport } from '@/lib/cost-report';
import { CSV_BOM, CSV_DELIMITER, CSV_NEWLINE, buildCostCsv, escapeCsvCell } from './csv';

/**
 * O dialeto do CSV.
 *
 * O criterio do PR e "abre no Excel brasileiro", e isso nao e uma preferencia estetica:
 * um arquivo com o separador errado abre com tudo na coluna A, e quem recebe conclui que
 * o export esta quebrado.
 */

const relatorio: CostReport = {
  title: 'Custos',
  context: ['Periodo: ultimos 30 dias'],
  sections: [
    {
      title: 'Custo por agente',
      columns: ['Agente', 'Custo (USD)'],
      rows: [
        ['SDR Inbound', '1,234500'],
        ['Agente; com ponto e virgula', 'sem preco'],
      ],
      emptyText: 'Nenhum agente executou.',
    },
    {
      title: 'Custo por modelo',
      columns: ['Modelo', 'Custo (USD)'],
      rows: [],
      emptyText: 'Nenhuma execucao trouxe passo de modelo.',
    },
  ],
};

describe('escape de celula', () => {
  it('protege delimitador, aspas e quebra de linha', () => {
    expect(escapeCsvCell('a;b')).toBe('"a;b"');
    expect(escapeCsvCell('diz "oi"')).toBe('"diz ""oi"""');
    expect(escapeCsvCell('linha\nquebrada')).toBe('"linha\nquebrada"');
    expect(escapeCsvCell('simples')).toBe('simples');
  });

  it('neutraliza celula que o Excel executaria como formula', () => {
    // Nome de agente e de modelo vem do cliente. Sem o prefixo, este valor chega como
    // formula na planilha de outra pessoa.
    expect(escapeCsvCell('=1+1')).toBe("'=1+1");
    expect(escapeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(escapeCsvCell("-2+3+cmd|'/C calc'!A0")).toBe("'-2+3+cmd|'/C calc'!A0");
    expect(escapeCsvCell('+SUM(A1:A9)')).toBe("'+SUM(A1:A9)");
  });

  it('nao suja numero negativo legitimo, porque o apostrofo aparece na importacao', () => {
    // A variacao mes a mes e nossa e e legitimamente negativa. Marcar toda celula
    // iniciada por `-` deixaria um apostrofo visivel na coluna inteira.
    expect(escapeCsvCell('-12,5%')).toBe('-12,5%');
    expect(escapeCsvCell('-1.234,56')).toBe('-1.234,56');
    expect(escapeCsvCell('+3,2%')).toBe('+3,2%');
    expect(escapeCsvCell('1,50')).toBe('1,50');
  });
});

describe('arquivo completo', () => {
  const csv = buildCostCsv(relatorio);

  it('comeca com BOM de UTF-8', () => {
    // Sem o BOM, o Excel do Windows assume a pagina de codigo local e nome com acento
    // chega corrompido.
    expect(csv.startsWith(CSV_BOM)).toBe(true);
  });

  it('usa ponto e virgula e CRLF', () => {
    expect(csv).toContain(`Agente${CSV_DELIMITER}Custo (USD)`);
    expect(csv).toContain(CSV_NEWLINE);
    expect(csv.endsWith(CSV_NEWLINE)).toBe(true);
  });

  it('mantem o decimal com virgula, para o Excel ler como numero', () => {
    expect(csv).toContain('SDR Inbound;1,234500');
  });

  it('custo desconhecido sai com rotulo, e nunca como celula vazia', () => {
    // Celula vazia numa planilha vira zero na primeira soma que alguem fizer.
    expect(csv).toContain('sem preco');
    expect(csv).not.toContain(';;');
  });

  it('secao vazia entra com a explicacao, e nao some do arquivo', () => {
    expect(csv).toContain('Custo por modelo');
    expect(csv).toContain('Nenhuma execucao trouxe passo de modelo.');
  });

  it('leva o contexto do recorte no cabecalho', () => {
    expect(csv).toContain('Periodo: ultimos 30 dias');
  });
});
