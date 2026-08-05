import { describe, expect, it } from 'vitest';
import { buildCostPdf, paraWinAnsi } from './pdf';
import type { CostReport } from '@/lib/cost-report';

/**
 * Geracao do PDF.
 *
 * O risco real deste arquivo nao e o layout, e sim quebrar em producao por causa de um
 * caractere: as fontes padrao do PDF so escrevem WinAnsi, e nome de agente vem do
 * cliente, com qualquer coisa dentro. Uma excecao ali entrega erro no lugar do relatorio.
 */

describe('reducao ao repertorio da fonte padrao', () => {
  it('preserva acento do portugues, que a fonte padrao ja escreve', () => {
    expect(paraWinAnsi('Execucao de Sao Paulo')).toBe('Execucao de Sao Paulo');
    expect(paraWinAnsi('agente de cobranca ç ã é')).toBe('agente de cobranca ç ã é');
  });

  it('transcreve o que a fonte nao escreve, em vez de lancar', () => {
    // Cliente pode nomear um agente em qualquer alfabeto, e o relatorio nao pode morrer
    // por causa disso.
    expect(paraWinAnsi('agente 日本語')).toBe('agente ???');
    expect(paraWinAnsi('grego α')).toBe('grego ?');
    expect(paraWinAnsi('sinal — largo')).toBe('sinal ? largo');
    expect(paraWinAnsi('emoji \u{1F600}')).toBe('emoji ?');
  });

  it('nao perde o resto da string por causa de um caractere', () => {
    expect(paraWinAnsi('antes\u{1F600}depois')).toContain('antes');
    expect(paraWinAnsi('antes\u{1F600}depois')).toContain('depois');
  });
});

describe('documento gerado', () => {
  const relatorio: CostReport = {
    title: 'Custos',
    context: ['Periodo: ultimos 30 dias'],
    sections: [
      {
        title: 'Custo por agente',
        columns: ['Agente', 'Custo (USD)'],
        // Muitas linhas para exercitar a virada de pagina e a repeticao do cabecalho.
        rows: Array.from({ length: 120 }, (_, indice) => [
          `Agente ${String(indice)} 日本語`,
          '1,234500',
        ]),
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

  it('produz um PDF valido mesmo com nome fora do repertorio da fonte', async () => {
    const pdf = await buildCostPdf(relatorio);

    expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe('%PDF-');
    expect(pdf.byteLength).toBeGreaterThan(1_000);
  });

  it('sobrevive a relatorio inteiramente vazio', async () => {
    const pdf = await buildCostPdf({
      title: 'Custos',
      context: [],
      sections: [
        { title: 'Custo por agente', columns: ['Agente'], rows: [], emptyText: 'Nada aqui.' },
      ],
    });

    expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe('%PDF-');
  });
});
