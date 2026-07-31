import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  DEFAULT_CONTENT_TYPE,
  assertSafePayloadKey,
  assertSafePayloadPrefix,
  isSafePayloadKey,
  type PayloadRefCodec,
  type PayloadStorage,
  type PutPayloadOptions,
  type StoredPayload,
} from './port';

export interface FilesystemPayloadStorageOptions {
  /** Diretorio raiz. Fica fora do repositorio, algo como `.data/payloads`. */
  readonly rootDir: string;
  readonly refCodec: PayloadRefCodec;
  /** Injetavel para o teste congelar o instante gravado no objeto. */
  readonly now?: () => Date;
}

/**
 * Armazenamento em disco local.
 *
 * E o que permite rodar o pipeline inteiro na maquina do desenvolvedor, sem credencial de
 * R2 e sem rede. Nao substitui o R2 em producao: nao tem replicacao, nem lifecycle, nem
 * escrita atomica de verdade.
 *
 * O objeto e o seu metadado ficam em arvores irmas, `objects/` e `meta/`, em vez de um
 * arquivo `.meta` ao lado do dado. Assim nenhum sufixo de arquivo pode colidir com uma
 * chave legitima e a varredura por prefixo enxerga so objeto.
 */
export function createFilesystemPayloadStorage(
  options: FilesystemPayloadStorageOptions,
): PayloadStorage {
  const { refCodec } = options;
  const now = options.now ?? (() => new Date());
  const objectsRoot = join(options.rootDir, 'objects');
  const metaRoot = join(options.rootDir, 'meta');

  const objectPath = (key: string): string => join(objectsRoot, ...key.split('/'));
  const metaPath = (key: string): string => `${join(metaRoot, ...key.split('/'))}.json`;

  return {
    async put(key: string, body: Uint8Array, putOptions?: PutPayloadOptions): Promise<string> {
      assertSafePayloadKey(key);

      const meta: PayloadMetaFile = {
        contentType: putOptions?.contentType ?? DEFAULT_CONTENT_TYPE,
        size: body.byteLength,
        storedAt: now().toISOString(),
        expiresAt: putOptions?.expiresAt?.toISOString() ?? null,
        metadata: { ...putOptions?.metadata },
      };

      const object = objectPath(key);
      const metaFile = metaPath(key);

      await mkdir(dirname(object), { recursive: true });
      await mkdir(dirname(metaFile), { recursive: true });

      // Metadado antes do dado de proposito: se o processo morrer no meio, sobra um
      // metadado orfao, que a leitura ignora, em vez de um objeto sem metadado, que a
      // leitura teria de tratar como corrupcao.
      await writeFile(metaFile, JSON.stringify(meta), 'utf8');
      await writeFile(object, body);

      return refCodec.encode(key);
    },

    async get(ref: string): Promise<StoredPayload | null> {
      const key = refCodec.decode(ref);

      // Ref forjado pode decodificar para `../../etc/passwd`. Recusar antes de tocar o
      // disco e o que impede a leitura de escapar da raiz.
      if (key === null || !isSafePayloadKey(key)) {
        return null;
      }

      const body = await readFileOrNull(objectPath(key));

      if (body === null) {
        return null;
      }

      const rawMeta = await readFileOrNull(metaPath(key));

      if (rawMeta === null) {
        throw new Error(`Payload "${key}" existe em disco mas perdeu o metadado.`);
      }

      const meta = parseMeta(key, rawMeta.toString('utf8'));

      return {
        key,
        body: toUint8Array(body),
        contentType: meta.contentType,
        size: body.byteLength,
        storedAt: new Date(meta.storedAt),
        expiresAt: meta.expiresAt === null ? null : new Date(meta.expiresAt),
        metadata: meta.metadata,
      };
    },

    async delete(prefix: string): Promise<number> {
      assertSafePayloadPrefix(prefix);

      // Prefixo do S3 e comparacao de string, nao fronteira de diretorio, entao a arvore
      // e varrida inteira e filtrada depois. Custo aceitavel: esta implementacao so roda
      // na maquina do desenvolvedor.
      const keys = (await listKeys(objectsRoot, '')).filter((key) => key.startsWith(prefix));

      for (const key of keys) {
        await rm(objectPath(key), { force: true });
        await rm(metaPath(key), { force: true });
      }

      return keys.length;
    },
  };
}

interface PayloadMetaFile {
  readonly contentType: string;
  readonly size: number;
  readonly storedAt: string;
  readonly expiresAt: string | null;
  readonly metadata: Record<string, string>;
}

async function listKeys(root: string, prefix: string): Promise<string[]> {
  const entries = await readdir(join(root, ...(prefix === '' ? [] : prefix.split('/'))), {
    withFileTypes: true,
  }).catch((error: unknown) => {
    if (isNotFound(error)) {
      return [];
    }

    throw error;
  });

  const keys: string[] = [];

  for (const entry of entries) {
    const key = prefix === '' ? entry.name : `${prefix}/${entry.name}`;

    if (entry.isDirectory()) {
      keys.push(...(await listKeys(root, key)));
    } else {
      keys.push(key);
    }
  }

  return keys;
}

/**
 * O `Buffer` do Node nao sai desta camada.
 *
 * Ele e um `Uint8Array`, entao passaria pelo tipo em silencio, mas vazaria detalhe de
 * implementacao para quem consome a porta: comparacao, serializacao e o proprio R2
 * (que devolve stream, nao Buffer) se comportam diferente. A copia normaliza o contrato.
 */
function toUint8Array(buffer: Buffer): Uint8Array {
  const body = new Uint8Array(buffer.byteLength);
  body.set(buffer);

  return body;
}

async function readFileOrNull(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }

    throw error;
  }
}

/**
 * Codigos que significam "nao existe objeto nesse caminho".
 *
 * Nao basta `ENOENT`. No S3 e no R2 a chave e string pura, entao nada impede um ref de
 * apontar para `<tenant>/2026/07/27/run_input`, que la e so uma chave sem objeto e aqui e
 * um diretorio (`EISDIR`), nem para `.../r1/extra`, onde um trecho do caminho ja e arquivo
 * (`ENOTDIR`). Nos dois casos o objeto nao existe, e a porta promete `null` para ausencia.
 * Deixar o erro subir faria a implementacao de disco lancar onde a de memoria devolve
 * `null`, e quebraria o estado vazio explicito da regra 9 do CLAUDE.md.
 */
const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'ENAMETOOLONG']);

function parseMeta(key: string, raw: string): PayloadMetaFile {
  const parsed: unknown = JSON.parse(raw);

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`Metadado do payload "${key}" esta corrompido.`);
  }

  const candidate = parsed as Partial<PayloadMetaFile>;

  if (typeof candidate.contentType !== 'string' || typeof candidate.storedAt !== 'string') {
    throw new Error(`Metadado do payload "${key}" esta corrompido.`);
  }

  return {
    contentType: candidate.contentType,
    size: typeof candidate.size === 'number' ? candidate.size : 0,
    storedAt: candidate.storedAt,
    expiresAt: typeof candidate.expiresAt === 'string' ? candidate.expiresAt : null,
    metadata:
      typeof candidate.metadata === 'object' && candidate.metadata !== null
        ? candidate.metadata
        : {},
  };
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }

  const { code } = error as { readonly code?: unknown };

  return typeof code === 'string' && ABSENT_CODES.has(code);
}
