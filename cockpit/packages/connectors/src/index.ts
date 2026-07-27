/**
 * Catalogo de conectores: manifestos declarativos e normalizers por plataforma.
 *
 * PR 1 entrega apenas o pacote. O que vem depois:
 * - PR 6: normalizer e worker de pull do n8n, com fixtures reais em `n8n/fixtures/`
 * - PR 12: manifesto YAML por conector, que a UI renderiza como wizard sem codigo
 *   especifico por plataforma
 *
 * Regra que vale desde ja (CLAUDE.md secao 6): fixture de plataforma existente e
 * payload real capturado, nunca payload inventado.
 */

/** Capacidades que um conector pode declarar (ARCHITECTURE.md secao 7.2). */
export const CONNECTOR_CAPABILITIES = ['telemetry', 'pause', 'resume', 'budget_enforce'] as const;

export type ConnectorCapability = (typeof CONNECTOR_CAPABILITIES)[number];
