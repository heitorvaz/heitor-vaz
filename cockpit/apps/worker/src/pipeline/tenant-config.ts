import { DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS, type PayloadMode } from '@cockpit/core';
import { findTenantPayloadMode } from '@cockpit/db';
import type { Sql } from 'postgres';

/**
 * Configuracao do tenant que o pipeline precisa por evento.
 *
 * Mesmo motivo do catalogo de precos: ler `tenants` a cada evento seria uma ida ao banco
 * por run so para descobrir dois campos que quase nunca mudam. O cache e por tenant, com
 * TTL curto, entao trocar o modo de payload no console vale para o proximo minuto.
 */

export const TENANT_CONFIG_TTL_MS = 60_000;

export interface TenantConfig {
  readonly payloadMode: PayloadMode;
  /** Alimenta a expiracao gravada junto do objeto, ver `retentionExpiresAt`. */
  readonly retentionDays: number;
}

export interface TenantConfigSource {
  load(tenantId: string): Promise<TenantConfig>;
}

export interface TenantConfigCacheOptions {
  readonly ttlMs?: number;
  readonly now?: () => number;
}

interface CacheEntry {
  readonly config: TenantConfig;
  readonly expiresAt: number;
}

export function createTenantConfigCache(
  sql: Sql,
  options: TenantConfigCacheOptions = {},
): TenantConfigSource & { invalidate(tenantId?: string): void } {
  const ttlMs = options.ttlMs ?? TENANT_CONFIG_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const entries = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<TenantConfig>>();

  return {
    invalidate(tenantId?: string): void {
      if (tenantId === undefined) {
        entries.clear();
        return;
      }

      entries.delete(tenantId);
    },

    async load(tenantId: string): Promise<TenantConfig> {
      const entry = entries.get(tenantId);

      if (entry !== undefined && now() < entry.expiresAt) {
        return entry.config;
      }

      const running = inFlight.get(tenantId);

      if (running !== undefined) {
        return running;
      }

      const promise = loadTenantConfig(sql, tenantId)
        .then((config) => {
          entries.set(tenantId, { config, expiresAt: now() + ttlMs });
          return config;
        })
        .finally(() => {
          inFlight.delete(tenantId);
        });

      inFlight.set(tenantId, promise);

      return promise;
    },
  };
}

/**
 * Leitura crua, sem cache.
 *
 * O modo de payload sai do repositorio de `packages/db`, que ja trata `settings` como
 * jsonb sem garantia de forma e devolve `masked` no lugar de lixo. A retencao e lida
 * aqui porque ainda nao tem repositorio proprio, e o filtro por tenant e explicito
 * (CLAUDE.md secao 4, regra 1).
 */
export async function loadTenantConfig(sql: Sql, tenantId: string): Promise<TenantConfig> {
  const [payloadMode, rows] = await Promise.all([
    findTenantPayloadMode(sql, tenantId),
    sql<{ retention_days: number | null }[]>`
      SELECT retention_days
      FROM tenants
      WHERE id = ${tenantId}
      LIMIT 1
    `,
  ]);

  return { payloadMode, retentionDays: sanitizeRetention(rows[0]?.retention_days) };
}

/**
 * Retencao fora de faixa cai no default.
 *
 * `retentionExpiresAt` lanca para valor negativo ou absurdo, e uma configuracao errada de
 * um tenant nao pode derrubar o processamento do evento dele.
 */
function sanitizeRetention(value: number | null | undefined): number {
  if (value === null || value === undefined) {
    return DEFAULT_RETENTION_DAYS;
  }

  if (!Number.isInteger(value) || value < 0 || value > MAX_RETENTION_DAYS) {
    return DEFAULT_RETENTION_DAYS;
  }

  return value;
}
