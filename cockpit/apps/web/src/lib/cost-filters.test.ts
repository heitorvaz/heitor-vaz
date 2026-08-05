import { describe, expect, it } from 'vitest';
import { costHref, exportHref, parseCostFilters, parseExportFormat } from './cost-filters';

/**
 * Leitura dos filtros do endereco.
 *
 * Este parser e a garantia de que a tela e o export enxergam o mesmo recorte. Um valor
 * interpretado de formas diferentes nos dois lados produziria um arquivo que nao bate com
 * a tela, sem nada quebrar visivelmente, que e o defeito que este PR precisa impedir.
 */

const UUID = '11111111-2222-3333-4444-555555555555';

describe('filtros da tela de custos', () => {
  it('le periodo e agente do endereco', () => {
    expect(parseCostFilters({ dias: '90', agente: UUID })).toMatchObject({
      days: 90,
      agentId: UUID,
    });
  });

  it('cai no padrao em vez de quebrar com valor invalido', () => {
    // Link antigo e endereco colado a mao sao normais. A resposta certa e o recorte
    // padrao, nunca um erro na cara de quem abriu.
    expect(parseCostFilters({ dias: '5' }).days).toBe(30);
    expect(parseCostFilters({ dias: 'trinta' }).days).toBe(30);
    expect(parseCostFilters({}).days).toBe(30);
  });

  it('descarta agente que nao e uuid, em vez de repassar ao repositorio', () => {
    expect(parseCostFilters({ agente: 'sdr-inbound' }).agentId).toBeNull();
    expect(parseCostFilters({ agente: '' }).agentId).toBeNull();
    expect(parseCostFilters({ agente: `${UUID}' OR 1=1` }).agentId).toBeNull();
  });

  it('aceita o primeiro valor quando o parametro vem repetido', () => {
    expect(parseCostFilters({ dias: ['7', '90'] }).days).toBe(7);
  });

  it('trocar o periodo preserva o agente filtrado', () => {
    const filtros = parseCostFilters({ dias: '7', agente: UUID });

    expect(costHref(filtros, { days: 90 })).toBe(`/custos?dias=90&agente=${UUID}`);
    expect(costHref(filtros, { agentId: null })).toBe('/custos?dias=7');
  });

  it('o endereco do export carrega exatamente os filtros da tela', () => {
    const filtros = parseCostFilters({ dias: '90', agente: UUID });

    expect(exportHref(filtros, 'csv')).toBe(
      `/api/custos/export?formato=csv&dias=90&agente=${UUID}`,
    );
    expect(exportHref(filtros, 'pdf')).toBe(
      `/api/custos/export?formato=pdf&dias=90&agente=${UUID}`,
    );
  });

  it('formato de export fora da lista e recusado', () => {
    expect(parseExportFormat('csv')).toBe('csv');
    expect(parseExportFormat('PDF')).toBe('pdf');
    expect(parseExportFormat('xlsx')).toBeNull();
    expect(parseExportFormat(undefined)).toBeNull();
  });
});
