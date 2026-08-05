import { registerNormalizer } from '@cockpit/core';
import { N8N_PULL_CONNECTOR, normalizeN8nExecutions } from './n8n/index';

/**
 * Catalogo de conectores: manifestos declarativos e normalizers por plataforma.
 *
 * O que ja existe:
 * - PR 6: normalizer e leitura paginada do n8n, com fixtures em `src/n8n/fixtures/`
 *
 * O que vem depois:
 * - PR 12: manifesto YAML por conector, que a UI renderiza como wizard sem codigo
 *   especifico por plataforma
 *
 * Regra que vale desde ja (CLAUDE.md secao 6): fixture de plataforma existente segue o
 * contrato publico da plataforma, nunca um payload conveniente inventado para o teste.
 */

/**
 * Registra os normalizers deste pacote no dominio.
 *
 * O registro e por efeito de importacao do barril, como previsto em
 * `packages/core/src/normalize/index.ts`: quem importa `@cockpit/connectors` passa a
 * poder chamar `normalize(raw, 'n8n-pull')`. O connector de pull nao depende disso para
 * funcionar (ele chama o proprio normalizer direto), mas o registro mantem uma unica
 * porta de entrada para quem so tem o nome do conector em maos, como o reprocessamento
 * de evento bruto.
 */
registerNormalizer(N8N_PULL_CONNECTOR, normalizeN8nExecutions);

export * from './n8n/index';

/** Capacidades que um conector pode declarar (ARCHITECTURE.md secao 7.2). */
export const CONNECTOR_CAPABILITIES = ['telemetry', 'pause', 'resume', 'budget_enforce'] as const;

export type ConnectorCapability = (typeof CONNECTOR_CAPABILITIES)[number];
