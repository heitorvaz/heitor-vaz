import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFilesystemPayloadStorage } from './filesystem';
import { createMemoryPayloadStorage } from './memory';
import { InvalidPayloadKeyError, type PayloadRefCodec, type PayloadStorage } from './port';

/**
 * Bateria unica rodada contra as duas implementacoes.
 *
 * O ponto do arquivo e esse: memoria e disco tem de honrar exatamente o mesmo contrato,
 * senao o teste passa em memoria e o pipeline quebra na maquina do desenvolvedor, e
 * depois no R2, que entra como terceira implementacao da mesma porta.
 */

/**
 * Codec de ponteiro do teste.
 *
 * O formato de verdade e do dominio (`packages/core/src/storage`) e chega por injecao. O
 * que a bateria precisa provar aqui e so que a implementacao trata o ref como opaco e
 * nunca aceita a chave crua no lugar dele, e para isso qualquer codec reversivel serve.
 */
const refCodec: PayloadRefCodec = {
  encode: (key) => `ref_${Buffer.from(key, 'utf8').toString('base64url')}`,
  decode: (ref) => {
    if (!ref.startsWith('ref_')) {
      return null;
    }

    const key = Buffer.from(ref.slice('ref_'.length), 'base64url').toString('utf8');

    return key.length === 0 ? null : key;
  },
};

interface Harness {
  readonly storage: PayloadStorage;
  cleanup(): Promise<void>;
}

const implementations = [
  {
    name: 'memoria',
    create: async (): Promise<Harness> => ({
      storage: createMemoryPayloadStorage({ refCodec }),
      cleanup: async () => {},
    }),
  },
  {
    name: 'sistema de arquivos',
    create: async (): Promise<Harness> => {
      const rootDir = await mkdtemp(join(tmpdir(), 'cockpit-payloads-'));

      return {
        storage: createFilesystemPayloadStorage({ rootDir, refCodec }),
        cleanup: () => rm(rootDir, { recursive: true, force: true }),
      };
    },
  },
] as const;

const TENANT = '5f3c9a2e-1b44-4c8d-9f10-2a7b6c5d4e33';
const KEY = `${TENANT}/2026/07/27/run_input/run_88213`;

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (body: Uint8Array): string => new TextDecoder().decode(body);

/** Indice do primeiro byte divergente, ou -1 quando os dois sao iguais. */
function firstMismatch(actual: Uint8Array, expected: Uint8Array): number {
  if (actual.byteLength !== expected.byteLength) {
    return Math.min(actual.byteLength, expected.byteLength);
  }

  for (let i = 0; i < expected.length; i += 1) {
    if (actual[i] !== expected[i]) {
      return i;
    }
  }

  return -1;
}

describe.each(implementations)('PayloadStorage em $name', ({ create }) => {
  let storage: PayloadStorage;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    const harness = await create();
    storage = harness.storage;
    cleanup = () => harness.cleanup();
  });

  afterEach(async () => {
    await cleanup();
  });

  it('devolve o payload gravado, com tipo e metadado', async () => {
    const expiresAt = new Date('2026-10-25T14:03:11.220Z');
    const ref = await storage.put(KEY, bytes('{"input":"ola"}'), {
      contentType: 'application/json',
      expiresAt,
      metadata: { tenant_id: TENANT },
    });

    const stored = await storage.get(ref);

    expect(stored).not.toBeNull();
    expect(text(stored?.body ?? new Uint8Array())).toBe('{"input":"ola"}');
    expect(stored?.key).toBe(KEY);
    expect(stored?.contentType).toBe('application/json');
    expect(stored?.size).toBe(15);
    expect(stored?.expiresAt?.toISOString()).toBe(expiresAt.toISOString());
    expect(stored?.metadata).toEqual({ tenant_id: TENANT });
  });

  it('assume octet-stream e sem expiracao quando nao vem opcao', async () => {
    const stored = await storage.get(await storage.put(KEY, bytes('cru')));

    expect(stored?.contentType).toBe('application/octet-stream');
    expect(stored?.expiresAt).toBeNull();
    expect(stored?.metadata).toEqual({});
  });

  it('trata o ref como opaco: a chave crua nao serve para ler', async () => {
    const ref = await storage.put(KEY, bytes('conteudo'));

    expect(ref).not.toBe(KEY);
    expect(ref).not.toContain('/');
    expect(await storage.get(KEY)).toBeNull();
  });

  it('devolve null para ref inexistente, em vez de lancar', async () => {
    const ausente = refCodec.encode(`${TENANT}/2026/07/27/run_output/nao_existe`);

    expect(await storage.get(ausente)).toBeNull();
  });

  it('devolve null para ref malformado', async () => {
    expect(await storage.get('')).toBeNull();
    expect(await storage.get('nao-e-um-ref')).toBeNull();
  });

  it('nao le fora da raiz quando o ref e forjado para escapar', async () => {
    expect(await storage.get(refCodec.encode('../../etc/passwd'))).toBeNull();
    expect(await storage.get(refCodec.encode('/etc/passwd'))).toBeNull();
  });

  it('regrava a mesma chave sem erro, porque reprocessar evento e idempotente', async () => {
    await storage.put(KEY, bytes('primeira'));
    const ref = await storage.put(KEY, bytes('segunda'));

    expect(text((await storage.get(ref))?.body ?? new Uint8Array())).toBe('segunda');
  });

  it('recusa chave que escaparia do bucket', async () => {
    await expect(storage.put('../fora', bytes('x'))).rejects.toBeInstanceOf(InvalidPayloadKeyError);
    await expect(storage.put('/absoluta', bytes('x'))).rejects.toBeInstanceOf(
      InvalidPayloadKeyError,
    );
    await expect(storage.put('', bytes('x'))).rejects.toBeInstanceOf(InvalidPayloadKeyError);
  });

  it('nao deixa o payload mudar quando quem chamou reaproveita o buffer', async () => {
    const body = bytes('original');
    const ref = await storage.put(KEY, body);
    body.fill(0);

    expect(text((await storage.get(ref))?.body ?? new Uint8Array())).toBe('original');
  });

  it('tambem copia quando o corpo entra como Buffer do Node', async () => {
    // O worker roda em Node e o corpo chega de `readFile`, de `Buffer.from` ou do driver
    // da fila, quase sempre como `Buffer`. Ele passa pelo tipo `Uint8Array` por ser
    // subclasse, mas o seu `slice` e apelido de `subarray` e devolve janela sobre a mesma
    // memoria, entao uma copia feita com `slice` nao copia nada neste caminho.
    const body = Buffer.from('original', 'utf8');
    const ref = await storage.put(KEY, body);
    body.fill(0);

    const stored = await storage.get(ref);

    expect(text(stored?.body ?? new Uint8Array())).toBe('original');
    // Nem o tipo do Node pode vazar por esse caminho.
    expect(Object.getPrototypeOf(stored?.body)).toBe(Uint8Array.prototype);
  });

  it('nao deixa quem leu corromper o objeto guardado mexendo no corpo devolvido', async () => {
    const ref = await storage.put(KEY, bytes('original'));

    const primeiro = await storage.get(ref);
    primeiro?.body.fill(0);

    expect(text((await storage.get(ref))?.body ?? new Uint8Array())).toBe('original');
  });

  it('devolve null para ref que aponta para um prefixo, nao para um objeto', async () => {
    // No S3 e no R2 a chave e string pura: `<tenant>/<data>/<kind>` e apenas uma chave sem
    // objeto. Em disco o mesmo caminho e um diretorio, e ler diretorio da `EISDIR`. As duas
    // implementacoes tem de responder ausencia, senao a UI recebe excecao onde deveria
    // mostrar estado vazio.
    await storage.put(KEY, bytes('conteudo'));

    expect(await storage.get(refCodec.encode(`${TENANT}/2026/07/27/run_input`))).toBeNull();
    expect(await storage.get(refCodec.encode(`${TENANT}/2026/07`))).toBeNull();
    // O caminho inverso: um trecho do caminho ja e arquivo, o que da `ENOTDIR` em disco.
    expect(await storage.get(refCodec.encode(`${KEY}/mais/fundo`))).toBeNull();
  });

  describe('expurgo por prefixo', () => {
    const outroTenant = '9a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d';

    beforeEach(async () => {
      await storage.put(`${TENANT}/2026/07/27/run_input/r1`, bytes('a'));
      await storage.put(`${TENANT}/2026/07/27/run_output/r1`, bytes('b'));
      await storage.put(`${TENANT}/2026/07/28/run_input/r2`, bytes('c'));
      await storage.put(`${outroTenant}/2026/07/27/run_input/r3`, bytes('d'));
    });

    it('apaga o dia inteiro do tenant, que e a unidade da retencao', async () => {
      expect(await storage.delete(`${TENANT}/2026/07/27/`)).toBe(2);

      expect(await storage.get(refCodec.encode(`${TENANT}/2026/07/27/run_input/r1`))).toBeNull();
      expect(
        await storage.get(refCodec.encode(`${TENANT}/2026/07/28/run_input/r2`)),
      ).not.toBeNull();
      expect(
        await storage.get(refCodec.encode(`${outroTenant}/2026/07/27/run_input/r3`)),
      ).not.toBeNull();
    });

    it('apaga tudo de um tenant sem tocar no outro, para pedido de titular', async () => {
      expect(await storage.delete(`${TENANT}/`)).toBe(3);

      expect(
        await storage.get(refCodec.encode(`${outroTenant}/2026/07/27/run_input/r3`)),
      ).not.toBeNull();
    });

    it('devolve zero quando nada casa com o prefixo', async () => {
      expect(await storage.delete('tenant-inexistente/2026/')).toBe(0);
    });

    it('recusa prefixo vazio, que apagaria o bucket inteiro', async () => {
      await expect(storage.delete('')).rejects.toBeInstanceOf(InvalidPayloadKeyError);
      await expect(storage.delete('../')).rejects.toBeInstanceOf(InvalidPayloadKeyError);
    });
  });

  it('sobrevive a conteudo binario grande, byte a byte', async () => {
    const size = 2 * 1024 * 1024;
    const body = new Uint8Array(size);

    for (let i = 0; i < size; i += 1) {
      // Padrao deterministico e nao trivial: repeticao de bloco passaria em implementacao
      // que truncasse, e byte zero puro passaria em implementacao que so alocasse.
      body[i] = (i * 31 + (i >> 8)) & 0xff;
    }

    const stored = await storage.get(await storage.put(KEY, body, { contentType: 'image/png' }));

    expect(stored?.size).toBe(size);
    expect(stored?.body.byteLength).toBe(size);
    // Comparacao byte a byte a mao: `toEqual` em dois megabytes leva segundos e estoura o
    // timeout do vitest, e o indice do primeiro byte divergente diz mais que o diff.
    expect(firstMismatch(stored?.body ?? new Uint8Array(), body)).toBe(-1);
    expect(stored?.contentType).toBe('image/png');
    // Nenhuma implementacao pode vazar o seu tipo proprio, como o `Buffer` do Node.
    expect(Object.getPrototypeOf(stored?.body)).toBe(Uint8Array.prototype);
  });
});
