import { fingerprint, verifyKeyHash } from './key';

/**
 * Cache de verificacao Argon2.
 *
 * O problema: Argon2id custa cerca de 33 ms por verificacao, e o orcamento inteiro da
 * requisicao e de 100 ms (CLAUDE.md secao 4, regra 5). Baixar o custo do hash seria
 * enfraquecer a chave, que e justamente o que nao se pode fazer.
 *
 * A saida e cachear somente o resultado da verificacao criptografica, jamais a
 * autorizacao. Toda requisicao continua indo ao banco buscar a chave e conferir
 * `revoked_at`, entao revogar continua tendo efeito imediato. O que o cache evita e
 * recalcular Argon2 para um par (segredo, hash) que ja foi provado antes.
 *
 * O par cacheado inclui o hash, entao rotacionar a chave invalida a entrada sozinho.
 */

interface CacheEntry {
  readonly expiresAt: number;
  readonly valid: boolean;
}

export interface VerifiedKeyCacheOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  /** Injetavel para teste. Default: `Date.now`. */
  readonly now?: () => number;
}

export class VerifiedKeyCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: VerifiedKeyCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 300_000;
    this.maxEntries = options.maxEntries ?? 5_000;
    this.now = options.now ?? Date.now;
  }

  async verify(keyHash: string, secret: string): Promise<boolean> {
    const cacheKey = `${fingerprint(secret)}:${fingerprint(keyHash)}`;
    const cached = this.entries.get(cacheKey);
    const now = this.now();

    if (cached !== undefined && cached.expiresAt > now) {
      return cached.valid;
    }

    const valid = await verifyKeyHash(keyHash, secret);

    // Resultado negativo tambem entra no cache, com o mesmo TTL: sem isso, uma rajada
    // de chaves erradas paga Argon2 em cada tentativa e vira vetor de exaustao de CPU.
    this.remember(cacheKey, valid, now);

    return valid;
  }

  private remember(cacheKey: string, valid: boolean, now: number): void {
    if (this.entries.size >= this.maxEntries) {
      // Descarte simples da entrada mais antiga. O Map do JavaScript preserva a ordem
      // de insercao, entao a primeira chave e a mais velha.
      const oldest = this.entries.keys().next();

      if (!oldest.done) {
        this.entries.delete(oldest.value);
      }
    }

    this.entries.set(cacheKey, { valid, expiresAt: now + this.ttlMs });
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}
