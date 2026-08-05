import type { CostBreakdown, CostMonthRow } from '@cockpit/db';
import type { Money } from '@cockpit/core';
import { CUSTO_DESCONHECIDO, formatDayLabel, formatInteger, formatMonthLabel } from '@/lib/format';

/**
 * O relatorio de custos como tabela, antes de virar CSV ou PDF.
 *
 * A tela e os dois arquivos saem da mesma leitura (`portal.costs`), mas a tela desenha
 * componentes e o arquivo precisa de linhas e colunas. Este modulo e a traducao entre as
 * duas coisas, e ele e unico de proposito: CSV e PDF escrevem exatamente estas linhas,
 * entao os dois formatos nunca podem discordar entre si.
 *
 * Duas decisoes de honestidade sobrevivem ate aqui, e sao as mesmas de `CostValue`:
 *
 * - **custo desconhecido nunca vira zero nem celula vazia.** Ele sai com o mesmo rotulo
 *   da tela. Celula vazia numa planilha vira zero na primeira soma que alguem fizer
 * - **incompletude e coluna, e nao nota de rodape.** Toda coluna de custo vem acompanhada
 *   da contagem do que ficou de fora dela, na mesma linha, porque quem soma a coluna
 *   precisa saber disso antes de somar (DESIGN_BRIEF.md secao 9.1)
 */

export interface CostReportSection {
  readonly title: string;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
  /** Texto exibido no lugar da tabela quando nao ha linha nenhuma. */
  readonly emptyText: string;
}

export interface CostReport {
  readonly title: string;
  /** Linhas de contexto: recorte, filtro e instante de geracao. */
  readonly context: readonly string[];
  readonly sections: readonly CostReportSection[];
}

export interface CostReportInput {
  readonly breakdown: CostBreakdown;
  readonly days: number;
  /** Nome do agente filtrado, ja resolvido. Null quando o recorte e o tenant inteiro. */
  readonly agentLabel: string | null;
  readonly generatedAt: Date;
}

/**
 * Celula de dinheiro.
 *
 * O valor sai como decimal com virgula, sem simbolo de moeda: a moeda esta no cabecalho
 * da coluna, e assim o Excel brasileiro le a celula como numero em vez de texto. A escala
 * nao e reduzida de proposito, porque custo de execucao unitaria mora na quarta casa e
 * arredondar para centavos mostraria zero para quase todo run.
 */
export function moneyCell(value: Money | null): string {
  return value === null ? CUSTO_DESCONHECIDO : value.replace('.', ',');
}

/**
 * Variacao percentual de um mes para o anterior.
 *
 * Devolve null quando a comparacao nao existe de verdade: sem mes anterior, com mes
 * anterior sem custo conhecido, ou com o mes anterior em zero, caso em que qualquer
 * percentual seria infinito. A tela e o arquivo mostram o motivo em vez de um numero.
 */
export function monthVariation(
  atual: CostMonthRow,
  anterior: CostMonthRow | undefined,
): number | null {
  if (anterior === undefined || anterior.costUsd === null || atual.costUsd === null) {
    return null;
  }

  const base = Number(anterior.costUsd);

  if (base === 0) {
    return null;
  }

  return ((Number(atual.costUsd) - base) / base) * 100;
}

/** Texto da variacao, com o sinal explicito. Sem comparacao possivel diz por que. */
export function variationLabel(atual: CostMonthRow, anterior: CostMonthRow | undefined): string {
  const variacao = monthVariation(atual, anterior);

  if (variacao === null) {
    return anterior === undefined ? 'sem mes anterior' : 'sem base de comparacao';
  }

  const formatado = Math.abs(variacao).toLocaleString('pt-BR', { maximumFractionDigits: 1 });

  if (variacao === 0) {
    return 'estavel';
  }

  return `${variacao > 0 ? '+' : '-'}${formatado}%`;
}

/** Situacao do mes: parcial quando o recorte nao alcanca o fim dele. */
export function monthStatusLabel(mes: CostMonthRow): string {
  if (mes.runs === 0 && mes.unpricedRuns === 0) {
    return 'sem execucao';
  }

  return mes.partial ? 'mes em andamento' : 'mes fechado';
}

export function buildCostReport(input: CostReportInput): CostReport {
  const { breakdown } = input;
  const { totals } = breakdown;

  const context = [
    `Periodo: ultimos ${formatInteger(input.days)} dias, ate ${formatDayLabel(isoDay(new Date(breakdown.filters.to.getTime() - 1)))}`,
    `Recorte: ${input.agentLabel ?? 'todos os agentes visiveis para voce'}`,
    `Comparativo mes a mes: ultimos ${formatInteger(breakdown.filters.months)} meses, independente do filtro de dias`,
    `Gerado em ${input.generatedAt.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}, horario de Brasilia`,
    'Valores em dolar saem do catalogo de precos vigente na data de cada execucao. Valores em real usam a taxa congelada em cada execucao.',
  ];

  return {
    title: 'Custos por agente, modelo, provedor e periodo',
    context,
    sections: [
      {
        title: 'Resumo do periodo',
        columns: ['Indicador', 'Valor'],
        rows: [
          ['Execucoes', formatInteger(totals.runs)],
          ['Execucoes com sucesso', formatInteger(totals.runsSuccess)],
          ['Execucoes com erro', formatInteger(totals.runsError)],
          ['Tokens de entrada', formatInteger(totals.tokensIn)],
          ['Tokens de saida', formatInteger(totals.tokensOut)],
          ['Custo (USD)', moneyCell(totals.costUsd)],
          ['Custo (BRL)', moneyCell(totals.costBrl)],
          ['Execucoes sem preco no catalogo', formatInteger(totals.unpricedRuns)],
          ['Agentes com execucao no periodo', formatInteger(totals.activeAgents)],
          ['Agentes visiveis para voce', formatInteger(totals.visibleAgents)],
        ],
        emptyText: 'Sem execucao no periodo escolhido.',
      },
      {
        title: 'Comparativo mes a mes',
        columns: [
          'Mes',
          'Execucoes',
          'Custo (USD)',
          'Custo (BRL)',
          'Execucoes sem preco',
          'Variacao do custo',
          'Situacao',
        ],
        rows: breakdown.byMonth.map((mes, indice) => [
          formatMonthLabel(mes.month),
          formatInteger(mes.runs),
          moneyCell(mes.costUsd),
          moneyCell(mes.costBrl),
          formatInteger(mes.unpricedRuns),
          variationLabel(mes, breakdown.byMonth[indice - 1]),
          monthStatusLabel(mes),
        ]),
        emptyText: 'Sem historico mensal.',
      },
      {
        title: 'Custo por agente',
        columns: [
          'Agente',
          'Chave tecnica',
          'Execucoes',
          'Execucoes com erro',
          'Custo (USD)',
          'Custo (BRL)',
          'Execucoes sem preco',
        ],
        rows: breakdown.byAgent.map((agente) => [
          agente.name ?? agente.key,
          agente.key,
          formatInteger(agente.runs),
          formatInteger(agente.runsError),
          moneyCell(agente.costUsd),
          moneyCell(agente.costBrl),
          formatInteger(agente.unpricedRuns),
        ]),
        emptyText: 'Nenhum agente executou no periodo escolhido.',
      },
      {
        title: 'Custo por modelo',
        columns: [
          'Provedor',
          'Modelo',
          'Passos de modelo',
          'Execucoes',
          'Tokens de entrada',
          'Tokens de saida',
          'Tokens de cache',
          'Custo (USD)',
          'Passos sem preco',
        ],
        rows: breakdown.byModel.map((linha) => [
          linha.provider ?? 'provedor nao informado',
          linha.model ?? 'modelo nao informado',
          formatInteger(linha.spans),
          formatInteger(linha.runs),
          formatInteger(linha.tokensIn),
          formatInteger(linha.tokensOut),
          formatInteger(linha.tokensCached),
          moneyCell(linha.costUsd),
          formatInteger(linha.unpricedRuns),
        ]),
        emptyText: 'Nenhuma execucao do periodo trouxe passo de modelo.',
      },
      {
        title: 'Custo por provedor',
        columns: [
          'Provedor',
          'Modelos distintos',
          'Passos de modelo',
          'Tokens de entrada',
          'Tokens de saida',
          'Tokens de cache',
          'Custo (USD)',
          'Passos sem preco',
        ],
        rows: breakdown.byProvider.map((linha) => [
          linha.provider ?? 'provedor nao informado',
          formatInteger(linha.models),
          formatInteger(linha.spans),
          formatInteger(linha.tokensIn),
          formatInteger(linha.tokensOut),
          formatInteger(linha.tokensCached),
          moneyCell(linha.costUsd),
          formatInteger(linha.unpricedRuns),
        ]),
        emptyText: 'Nenhuma execucao do periodo trouxe passo de modelo.',
      },
      {
        title: 'Custo por dia',
        columns: [
          'Dia (UTC)',
          'Execucoes',
          'Execucoes com erro',
          'Custo (USD)',
          'Custo (BRL)',
          'Execucoes sem preco',
        ],
        rows: breakdown.byDay.map((dia) => [
          dia.day,
          formatInteger(dia.runs),
          formatInteger(dia.runsError),
          moneyCell(dia.costUsd),
          moneyCell(dia.costBrl),
          formatInteger(dia.unpricedRuns),
        ]),
        emptyText: 'Sem execucao no periodo escolhido.',
      },
    ],
  };
}

/**
 * Dia do recorte no formato `YYYY-MM-DD`, em UTC.
 *
 * O banco grava em UTC e a conversao para America/Sao_Paulo acontece so na apresentacao
 * (CLAUDE.md secao 7). A coluna diaria do relatorio declara UTC no proprio cabecalho, em
 * vez de converter e produzir dia que nao bate com o rollup.
 */
function isoDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}
