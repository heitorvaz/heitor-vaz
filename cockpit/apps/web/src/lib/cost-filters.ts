import { COST_COMPARISON_MONTHS } from '@cockpit/db';
import { PERIOD_DAYS, type PeriodDays } from '@/server/trpc/routers/portal';

/**
 * Filtros da tela de Custos, lidos do endereco.
 *
 * Este modulo existe por um motivo unico e e o criterio de aceite do PR: **o export tem
 * de bater com a tela**. A tela e a rota de export leem o mesmo `searchParams` pelo mesmo
 * parser e chamam o mesmo resolver com o mesmo objeto. Se cada lado interpretasse a
 * querystring por conta propria, um `agente` invalido viraria "sem filtro" de um lado e
 * "filtro aplicado" do outro, e o cliente receberia um arquivo diferente do que viu.
 *
 * Valor invalido cai no padrao em vez de quebrar, porque endereco colado a mao e link
 * antigo sao normais, e a resposta certa e mostrar o recorte padrao, nunca um erro.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CostFilters {
  readonly days: PeriodDays;
  /** Agente escolhido, ou null para o tenant inteiro. */
  readonly agentId: string | null;
  readonly months: number;
}

export type SearchParams = Record<string, string | string[] | undefined>;

function primeiro(value: string | string[] | undefined): string {
  const bruto = Array.isArray(value) ? value[0] : value;

  return bruto?.trim() ?? '';
}

export function parseCostFilters(params: SearchParams): CostFilters {
  const dias = Number(primeiro(params['dias']));
  const agente = primeiro(params['agente']);

  return {
    days: (PERIOD_DAYS as readonly number[]).includes(dias) ? (dias as PeriodDays) : 30,
    // Um id que nao e uuid nunca chega ao repositorio: ele seria recusado pelo Zod da
    // rota, e a tela quebraria por causa de um link torto.
    agentId: UUID.test(agente) ? agente : null,
    months: COST_COMPARISON_MONTHS,
  };
}

/**
 * Reescreve a querystring preservando os filtros que nao mudaram.
 *
 * O seletor de periodo e o de agente vivem na mesma tela, entao trocar um nao pode
 * apagar o outro: sem isto, escolher 90 dias jogaria fora o agente filtrado sem aviso.
 */
export function costHref(filters: CostFilters, override: Partial<CostFilters> = {}): string {
  const merged = { ...filters, ...override };
  const query = new URLSearchParams();

  query.set('dias', String(merged.days));

  if (merged.agentId !== null) {
    query.set('agente', merged.agentId);
  }

  return `/custos?${query.toString()}`;
}

/** Formato do arquivo exportado. Texto livre viraria rota nao auditavel. */
export const EXPORT_FORMATS = ['csv', 'pdf'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export function parseExportFormat(value: string | string[] | undefined): ExportFormat | null {
  const bruto = primeiro(value).toLowerCase();

  return (EXPORT_FORMATS as readonly string[]).includes(bruto) ? (bruto as ExportFormat) : null;
}

/** Endereco do export, carregando exatamente os filtros da tela. */
export function exportHref(filters: CostFilters, format: ExportFormat): string {
  const query = new URLSearchParams();

  query.set('formato', format);
  query.set('dias', String(filters.days));

  if (filters.agentId !== null) {
    query.set('agente', filters.agentId);
  }

  return `/api/custos/export?${query.toString()}`;
}
