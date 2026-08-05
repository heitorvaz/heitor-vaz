/**
 * Formatacao para a interface.
 *
 * Duas regras do projeto se encontram aqui.
 *
 * 1. Data e gravada em UTC e convertida para America/Sao_Paulo so na apresentacao
 *    (CLAUDE.md secao 7)
 * 2. Custo desconhecido nunca vira zero (CLAUDE.md secao 4, regra 9). Este arquivo nao
 *    tem uma funcao que receba `Money | null` e devolva "0,00": o nulo sai daqui como
 *    um rotulo proprio, e quem chama e obrigado a lidar com ele
 */

const TIMEZONE = 'America/Sao_Paulo';
const LOCALE = 'pt-BR';

/** Rotulo unico de custo desconhecido. Distinto de zero e de custo baixo. */
export const CUSTO_DESCONHECIDO = 'sem preco';

const dateTimeFormatter = new Intl.DateTimeFormat(LOCALE, {
  timeZone: TIMEZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const dateFormatter = new Intl.DateTimeFormat(LOCALE, {
  timeZone: TIMEZONE,
  day: '2-digit',
  month: '2-digit',
});

const integerFormatter = new Intl.NumberFormat(LOCALE);

export function formatDateTime(value: Date): string {
  return dateTimeFormatter.format(value);
}

/** Dia `YYYY-MM-DD` em UTC, exibido como `dd/mm`. Usado nos eixos de grafico. */
export function formatDayLabel(day: string): string {
  const [year, month, date] = day.split('-').map(Number);

  if (year === undefined || month === undefined || date === undefined) {
    return day;
  }

  return dateFormatter.format(new Date(Date.UTC(year, month - 1, date, 12)));
}

/**
 * Mes `YYYY-MM` em UTC, exibido como `mm/aaaa`.
 *
 * O rotulo nao usa nome de mes por extenso porque a coluna do comparativo e estreita e o
 * numero e o que se compara. O dia 15 do meio do mes evita que a conversao de fuso
 * empurre o rotulo para o mes vizinho.
 */
export function formatMonthLabel(month: string): string {
  const [year, monthNumber] = month.split('-').map(Number);

  if (year === undefined || monthNumber === undefined || Number.isNaN(monthNumber)) {
    return month;
  }

  return `${String(monthNumber).padStart(2, '0')}/${String(year)}`;
}

export function formatInteger(value: number): string {
  return integerFormatter.format(value);
}

/**
 * Custo em dolar.
 *
 * `null` devolve o rotulo de desconhecido, e nao um zero formatado. A escala de exibicao
 * e maior que a de dinheiro comum porque custo de execucao unitaria mora na quarta casa:
 * arredondar para centavos mostraria "US$ 0,00" para praticamente todo run.
 */
export function formatUsd(value: string | null): string {
  if (value === null) {
    return CUSTO_DESCONHECIDO;
  }

  const numeric = Number(value);
  const digits = numeric !== 0 && Math.abs(numeric) < 0.01 ? 6 : 2;

  return new Intl.NumberFormat(LOCALE, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(numeric);
}

export function formatBrl(value: string | null): string {
  if (value === null) {
    return CUSTO_DESCONHECIDO;
  }

  const numeric = Number(value);
  const digits = numeric !== 0 && Math.abs(numeric) < 0.01 ? 6 : 2;

  return new Intl.NumberFormat(LOCALE, {
    style: 'currency',
    currency: 'BRL',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(numeric);
}

/** Duracao legivel. Milissegundo abaixo de um segundo, senao segundos ou minutos. */
export function formatDuration(ms: number | null): string {
  if (ms === null) {
    return 'sem duracao';
  }

  if (ms < 1_000) {
    return `${formatInteger(ms)} ms`;
  }

  if (ms < 60_000) {
    return `${(ms / 1_000).toLocaleString(LOCALE, { maximumFractionDigits: 1 })} s`;
  }

  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1_000);

  return `${minutes} min ${seconds} s`;
}

/**
 * Taxa de sucesso com a ressalva de amostra pequena.
 *
 * 100% em tres execucoes e ruido, e mostrar o percentual sozinho o transforma em fato
 * (DESIGN_BRIEF.md secao 6). Abaixo do piso a funcao devolve a contagem crua, que e o
 * que realmente se sabe.
 */
export const PISO_AMOSTRA_CONFIAVEL = 20;

export function formatSuccessRate(
  success: number,
  total: number,
): { readonly text: string; readonly confiavel: boolean } {
  if (total === 0) {
    return { text: 'sem execucao', confiavel: false };
  }

  const pct = (success / total) * 100;
  const text = `${pct.toLocaleString(LOCALE, { maximumFractionDigits: 1 })}%`;

  return { text, confiavel: total >= PISO_AMOSTRA_CONFIAVEL };
}

/**
 * Tempo desde o instante informado, em palavras.
 *
 * Serve ao caso que o briefing chama de incidente mais caro e menos percebido: agente
 * parado ha dias sem ninguem notar (DESIGN_BRIEF.md secao 10).
 */
export function formatSince(value: Date | null, now: Date = new Date()): string {
  if (value === null) {
    return 'nunca executou';
  }

  const diffMs = now.getTime() - value.getTime();
  const minutes = Math.floor(diffMs / 60_000);

  if (minutes < 1) {
    return 'agora ha pouco';
  }

  if (minutes < 60) {
    return `ha ${minutes} min`;
  }

  const hours = Math.floor(minutes / 60);

  if (hours < 24) {
    return `ha ${hours} h`;
  }

  const days = Math.floor(hours / 24);

  return days === 1 ? 'ha 1 dia' : `ha ${days} dias`;
}

/** Piso a partir do qual silencio de agente deixa de ser normal e vira alerta. */
export const HORAS_ATE_SILENCIO = 48;

export function estaSilencioso(lastSeenAt: Date | null, now: Date = new Date()): boolean {
  if (lastSeenAt === null) {
    return false;
  }

  return now.getTime() - lastSeenAt.getTime() > HORAS_ATE_SILENCIO * 60 * 60 * 1000;
}

export function formatTokens(value: number): string {
  if (value < 1_000) {
    return formatInteger(value);
  }

  if (value < 1_000_000) {
    return `${(value / 1_000).toLocaleString(LOCALE, { maximumFractionDigits: 1 })} mil`;
  }

  return `${(value / 1_000_000).toLocaleString(LOCALE, { maximumFractionDigits: 2 })} mi`;
}
