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

export interface MemoryPayloadStorageOptions {
  readonly refCodec: PayloadRefCodec;
  /** Injetavel para o teste congelar o instante gravado no objeto. */
  readonly now?: () => Date;
}

/**
 * Armazenamento em memoria.
 *
 * Existe para teste: e a unica implementacao que o pipeline pode usar sem tocar em disco
 * nem em rede. Nao e cache da implementacao real, e nao deve ser usada em processo que
 * sirva usuario, porque o payload morre junto com o processo.
 */
export function createMemoryPayloadStorage(
  options: MemoryPayloadStorageOptions,
): PayloadStorage & { readonly size: number } {
  const { refCodec } = options;
  const now = options.now ?? (() => new Date());
  const objects = new Map<string, StoredPayload>();

  return {
    get size(): number {
      return objects.size;
    },

    async put(key: string, body: Uint8Array, putOptions?: PutPayloadOptions): Promise<string> {
      assertSafePayloadKey(key);

      objects.set(key, {
        key,
        // Copia porque quem chamou pode reaproveitar o buffer. Gravar a referencia faria
        // o objeto mudar sozinho depois, que e um bug impossivel de reproduzir.
        body: copyBody(body),
        contentType: putOptions?.contentType ?? DEFAULT_CONTENT_TYPE,
        size: body.byteLength,
        storedAt: now(),
        expiresAt: putOptions?.expiresAt ?? null,
        metadata: { ...putOptions?.metadata },
      });

      return refCodec.encode(key);
    },

    async get(ref: string): Promise<StoredPayload | null> {
      const key = refCodec.decode(ref);

      // Chave insegura vinda de um ref forjado nao pode nem ser consultada: nada com essa
      // forma foi gravado, e responder `null` mantem o comportamento igual ao do disco.
      if (key === null || !isSafePayloadKey(key)) {
        return null;
      }

      const stored = objects.get(key);

      return stored === undefined ? null : { ...stored, body: copyBody(stored.body) };
    },

    async delete(prefix: string): Promise<number> {
      assertSafePayloadPrefix(prefix);

      const doomed = [...objects.keys()].filter((key) => key.startsWith(prefix));

      for (const key of doomed) {
        objects.delete(key);
      }

      return doomed.length;
    },
  };
}

/**
 * Copia o corpo sem herdar o tipo de quem chamou.
 *
 * `body.slice()` nao serve: `Buffer` e subclasse de `Uint8Array` e sobrescreve `slice`
 * como apelido de `subarray`, que devolve uma janela sobre a mesma memoria. Quem chamasse
 * `put` com um `Buffer` e reaproveitasse o buffer depois veria o objeto ja gravado mudar
 * sozinho, e a leitura ainda devolveria um `Buffer`, vazando tipo do Node por uma porta
 * que promete `Uint8Array`. O disco nao tem esse problema porque grava byte em arquivo,
 * entao sem esta copia as duas implementacoes divergiriam.
 */
function copyBody(body: Uint8Array): Uint8Array {
  const copy = new Uint8Array(body.byteLength);
  copy.set(body);

  return copy;
}
