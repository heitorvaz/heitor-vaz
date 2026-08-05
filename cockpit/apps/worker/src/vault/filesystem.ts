import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  encodeCredentialRef,
  parseCredentialRef,
  toVaultSecret,
  type CredentialVault,
  type StoreCredentialInput,
  type VaultSecret,
} from './port';

/**
 * Cofre em arquivo local.
 *
 * Existe para o connector de pull rodar em desenvolvimento sem que a chave do cliente
 * encoste no Postgres. Ele cumpre a parte estrutural da regra 7 do CLAUDE.md (o segredo
 * fica **fora** do banco de aplicacao, e a coluna guarda so uma referencia opaca) e
 * **nao** cumpre a parte criptografica: o conteudo esta em claro no disco, protegido
 * apenas pela permissao do arquivo.
 *
 * A criptografia envelope com chave por tenant e o PR 10. Quando ela existir, o que muda
 * e apenas a implementacao desta porta: nada em `connections.credentials_ref` precisa ser
 * reescrito, porque a referencia ja e opaca e ja carrega o backend no proprio formato,
 * o que permite as duas implementacoes conviverem durante a migracao.
 *
 * O diretorio raiz e criado com permissao `0700` e cada arquivo com `0600`. Isso nao
 * substitui criptografia, mas e a diferenca entre um segredo legivel so pelo processo e
 * um segredo legivel por qualquer usuario da maquina.
 */

export const FILESYSTEM_VAULT_BACKEND = 'local';

export interface FilesystemVaultOptions {
  /** Diretorio raiz, fora do repositorio. Algo como `.data/vault`. */
  readonly rootDir: string;
  /** Injetavel para o teste tornar a referencia deterministica. */
  readonly newId?: () => string;
}

interface StoredCredential {
  readonly connectionId: string;
  readonly storedAt: string;
  readonly secret: Record<string, string>;
}

export function createFilesystemCredentialVault(options: FilesystemVaultOptions): CredentialVault {
  const newId = options.newId ?? (() => randomUUID());
  const tenantDir = (tenantId: string): string => join(options.rootDir, safeSegment(tenantId));
  const filePath = (tenantId: string, id: string): string =>
    join(tenantDir(tenantId), `${safeSegment(id)}.json`);

  return {
    async store(input: StoreCredentialInput): Promise<string> {
      // Uma conexao tem uma credencial. Reaproveitar o id existente e o que faz rotacionar
      // a chave nao exigir escrita em `connections`, e nao deixa segredo antigo para tras.
      const existing = await findByConnection(tenantDir(input.tenantId), input.connectionId);
      const id = existing ?? newId();
      const file = filePath(input.tenantId, id);

      const content: StoredCredential = {
        connectionId: input.connectionId,
        storedAt: new Date().toISOString(),
        secret: { ...input.secret },
      };

      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, JSON.stringify(content), { encoding: 'utf8', mode: 0o600 });

      return encodeCredentialRef({
        backend: FILESYSTEM_VAULT_BACKEND,
        tenantId: input.tenantId,
        id,
      });
    },

    async read(tenantId: string, ref: string): Promise<VaultSecret | null> {
      const parsed = parseCredentialRef(ref);

      // O recorte por tenant e a primeira verificacao, antes de tocar o disco: uma
      // referencia de outro tenant nao pode nem virar caminho de arquivo.
      if (parsed === null || parsed.tenantId !== tenantId || !isSafeSegment(tenantId)) {
        return null;
      }

      if (parsed.backend !== FILESYSTEM_VAULT_BACKEND || !isSafeSegment(parsed.id)) {
        return null;
      }

      const raw = await readFileOrNull(filePath(tenantId, parsed.id));

      if (raw === null) {
        return null;
      }

      const stored = parseStored(raw);

      return stored === null ? null : toVaultSecret(stored.secret, `${tenantId}.credential`);
    },

    async delete(tenantId: string, ref: string): Promise<boolean> {
      const parsed = parseCredentialRef(ref);

      if (
        parsed === null ||
        parsed.tenantId !== tenantId ||
        !isSafeSegment(tenantId) ||
        !isSafeSegment(parsed.id)
      ) {
        return false;
      }

      const file = filePath(tenantId, parsed.id);

      if ((await readFileOrNull(file)) === null) {
        return false;
      }

      await rm(file, { force: true });

      return true;
    },
  };
}

async function findByConnection(dir: string, connectionId: string): Promise<string | null> {
  const entries = await readdir(dir).catch((error: unknown) => {
    if (isNotFound(error)) {
      return [] as string[];
    }

    throw error;
  });

  for (const entry of entries) {
    if (!entry.endsWith('.json')) {
      continue;
    }

    const raw = await readFileOrNull(join(dir, entry));
    const stored = raw === null ? null : parseStored(raw);

    if (stored?.connectionId === connectionId) {
      return entry.slice(0, -'.json'.length);
    }
  }

  return null;
}

/**
 * Recusa qualquer coisa que nao seja um identificador simples.
 *
 * `tenantId` e o id do cofre vem de uma referencia que ja passou por `parseCredentialRef`,
 * mas essa funcao so garante o formato de quatro partes. Sem esta guarda, um `tenantId`
 * com `..` viraria leitura fora da raiz do cofre.
 */
function safeSegment(value: string): string {
  if (!isSafeSegment(value)) {
    throw new Error('Identificador invalido para caminho dentro do cofre.');
  }

  return value;
}

function isSafeSegment(value: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(value) && value !== '.' && value !== '..';
}

async function readFileOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }

    throw error;
  }
}

function parseStored(raw: string): StoredCredential | null {
  try {
    const parsed: unknown = JSON.parse(raw);

    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }

    const candidate = parsed as Partial<StoredCredential>;

    if (typeof candidate.secret !== 'object' || candidate.secret === null) {
      return null;
    }

    const secret: Record<string, string> = {};

    for (const [field, value] of Object.entries(candidate.secret)) {
      if (typeof value === 'string') {
        secret[field] = value;
      }
    }

    return {
      connectionId: typeof candidate.connectionId === 'string' ? candidate.connectionId : '',
      storedAt: typeof candidate.storedAt === 'string' ? candidate.storedAt : '',
      secret,
    };
  } catch {
    return null;
  }
}

const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'ENAMETOOLONG']);

function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }

  const { code } = error as { readonly code?: unknown };

  return typeof code === 'string' && ABSENT_CODES.has(code);
}
