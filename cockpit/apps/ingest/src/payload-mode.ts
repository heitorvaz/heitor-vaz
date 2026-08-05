import { type PayloadMode } from '@cockpit/core';

/**
 * Modo de payload por tenant, aplicado no ingest (ARCHITECTURE.md secao 8).
 *
 * A spec diz "mascaramento no ingest, antes da persistencia". Aqui isso e mais estrito
 * do que soa: o ingest nao persiste payload nenhum, ele publica o evento inteiro no job
 * do BullMQ e quem sobe para o object storage e o worker. Se o mascaramento morasse la,
 * o dado pessoal cru ficaria em transito no Redis. Por isso ele acontece antes do
 * publish, e o dado cru nunca sai deste processo.
 *
 * A decisao em si (`applyModeToEvent`) mora em `packages/core`: ela vale para toda porta
 * de entrada, e o connector de pull do n8n, que monta o evento dentro do worker, precisa
 * aplicar exatamente a mesma regra antes de publicar na mesma fila. O que fica aqui e o
 * cache do modo por tenant, que e especifico do orcamento de 100 ms do ingest.
 */
export { applyModeToEvent } from '@cockpit/core';

interface CacheEntry {
  readonly expiresAt: number;
  readonly mode: PayloadMode;
}

export interface PayloadModeCacheOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  /** Injetavel para teste. Default: `Date.now`. */
  readonly now?: () => number;
}

/**
 * Cache do modo por tenant.
 *
 * Motivo de existir: o ingest tem 100 ms por requisicao (CLAUDE.md secao 4, regra 5) e
 * ir ao banco por evento gastaria parte desse orcamento em um dado que quase nunca muda.
 *
 * O TTL e bem mais curto que o do `VerifiedKeyCache` (30 s contra 5 min) porque a
 * invalidacao aqui e so ele. A chave cacheada nao carrega nada que denuncie a mudanca,
 * diferente da chave de ingestao, onde o hash entra no par cacheado e rotacionar
 * invalida sozinho. Entao o TTL e exatamente a janela em que o modo antigo continua
 * valendo depois de o admin apertar a configuracao, e apertar privacidade precisa valer
 * rapido.
 */
export class PayloadModeCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: PayloadModeCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 30_000;
    this.maxEntries = options.maxEntries ?? 5_000;
    this.now = options.now ?? Date.now;
  }

  /** Devolve o modo cacheado ou chama `load` e guarda o resultado. */
  async resolve(tenantId: string, load: () => Promise<PayloadMode>): Promise<PayloadMode> {
    const cached = this.entries.get(tenantId);
    const now = this.now();

    if (cached !== undefined && cached.expiresAt > now) {
      return cached.mode;
    }

    const mode = await load();

    this.remember(tenantId, mode, now);

    return mode;
  }

  private remember(tenantId: string, mode: PayloadMode, now: number): void {
    if (this.entries.size >= this.maxEntries) {
      // Descarte simples da entrada mais antiga. O Map do JavaScript preserva a ordem
      // de insercao, entao a primeira chave e a mais velha.
      const oldest = this.entries.keys().next();

      if (!oldest.done) {
        this.entries.delete(oldest.value);
      }
    }

    this.entries.set(tenantId, { mode, expiresAt: now + this.ttlMs });
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

export function createPayloadModeCache(options: PayloadModeCacheOptions = {}): PayloadModeCache {
  return new PayloadModeCache(options);
}
