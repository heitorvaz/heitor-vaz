import { randomUUID } from 'node:crypto';
import {
  encodeCredentialRef,
  parseCredentialRef,
  toVaultSecret,
  type CredentialVault,
  type StoreCredentialInput,
  type VaultSecret,
} from './port';

export const MEMORY_VAULT_BACKEND = 'memory';

/**
 * Cofre em memoria.
 *
 * Existe para teste, no mesmo papel de `storage/memory.ts`: e a unica implementacao que
 * o job pode usar sem tocar disco. Nao serve para processo que atenda usuario, porque a
 * credencial morre junto com o processo.
 */
export function createMemoryCredentialVault(
  options: { readonly newId?: () => string } = {},
): CredentialVault & { readonly size: number } {
  const newId = options.newId ?? (() => randomUUID());
  const entries = new Map<string, { connectionId: string; secret: Record<string, string> }>();
  const key = (tenantId: string, id: string): string => `${tenantId}/${id}`;

  return {
    get size(): number {
      return entries.size;
    },

    store(input: StoreCredentialInput): Promise<string> {
      const existing = [...entries.entries()].find(
        ([storedKey, value]) =>
          value.connectionId === input.connectionId && storedKey.startsWith(`${input.tenantId}/`),
      );

      const id = existing === undefined ? newId() : existing[0].slice(input.tenantId.length + 1);

      entries.set(key(input.tenantId, id), {
        connectionId: input.connectionId,
        secret: { ...input.secret },
      });

      return Promise.resolve(
        encodeCredentialRef({ backend: MEMORY_VAULT_BACKEND, tenantId: input.tenantId, id }),
      );
    },

    read(tenantId: string, ref: string): Promise<VaultSecret | null> {
      const parsed = parseCredentialRef(ref);

      if (parsed === null || parsed.tenantId !== tenantId) {
        return Promise.resolve(null);
      }

      const stored = entries.get(key(tenantId, parsed.id));

      return Promise.resolve(
        stored === undefined ? null : toVaultSecret(stored.secret, `${tenantId}.credential`),
      );
    },

    delete(tenantId: string, ref: string): Promise<boolean> {
      const parsed = parseCredentialRef(ref);

      if (parsed === null || parsed.tenantId !== tenantId) {
        return Promise.resolve(false);
      }

      return Promise.resolve(entries.delete(key(tenantId, parsed.id)));
    },
  };
}
