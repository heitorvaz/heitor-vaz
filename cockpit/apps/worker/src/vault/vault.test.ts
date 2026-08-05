import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SECRET_PLACEHOLDER } from '@cockpit/core';
import { createFilesystemCredentialVault } from './filesystem';
import { createMemoryCredentialVault } from './memory';
import {
  N8N_API_KEY_FIELD,
  encodeCredentialRef,
  parseCredentialRef,
  type CredentialVault,
} from './port';

/**
 * As duas implementacoes da porta do cofre passam pelo mesmo contrato.
 *
 * E o mesmo desenho de `storage/storage.test.ts`: um caso de teste por promessa da porta,
 * rodado contra as duas implementacoes, para que o cofre local e o de memoria nao
 * divirjam em silencio e para que o cofre definitivo do PR 10 tenha um alvo escrito.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const CONEXAO = '33333333-3333-4333-8333-333333333333';
const CHAVE = 'n8n_api_ZmFrZS1rZXktcGFyYS10ZXN0ZQ';

let raiz: string;

beforeAll(async () => {
  raiz = await mkdtemp(join(tmpdir(), 'cockpit-vault-'));
});

afterAll(async () => {
  await rm(raiz, { recursive: true, force: true });
});

const implementacoes: readonly [string, () => CredentialVault][] = [
  ['memoria', () => createMemoryCredentialVault()],
  ['arquivo local', () => createFilesystemCredentialVault({ rootDir: raiz })],
];

describe.each(implementacoes)('contrato do cofre (%s)', (_nome, criar) => {
  it('devolve a credencial guardada pela referencia', async () => {
    const cofre = criar();
    const ref = await cofre.store({
      tenantId: TENANT_A,
      connectionId: CONEXAO,
      secret: { [N8N_API_KEY_FIELD]: CHAVE },
    });

    const segredo = await cofre.read(TENANT_A, ref);

    expect(segredo?.[N8N_API_KEY_FIELD]?.reveal()).toBe(CHAVE);
  });

  it('nao carrega o segredo dentro da referencia', async () => {
    const cofre = criar();
    const ref = await cofre.store({
      tenantId: TENANT_A,
      connectionId: CONEXAO,
      secret: { [N8N_API_KEY_FIELD]: CHAVE },
    });

    expect(ref).not.toContain(CHAVE);
    expect(Buffer.from(ref).toString('base64')).not.toContain(CHAVE);
    expect(parseCredentialRef(ref)?.tenantId).toBe(TENANT_A);
  });

  it('recusa referencia de outro tenant', async () => {
    const cofre = criar();
    const ref = await cofre.store({
      tenantId: TENANT_A,
      connectionId: CONEXAO,
      secret: { [N8N_API_KEY_FIELD]: CHAVE },
    });

    expect(await cofre.read(TENANT_B, ref)).toBeNull();
  });

  it('nao vaza o segredo quando o objeto lido cai num log', async () => {
    const cofre = criar();
    const ref = await cofre.store({
      tenantId: TENANT_A,
      connectionId: CONEXAO,
      secret: { [N8N_API_KEY_FIELD]: CHAVE },
    });

    const segredo = await cofre.read(TENANT_A, ref);

    expect(JSON.stringify(segredo)).not.toContain(CHAVE);
    expect(JSON.stringify(segredo)).toContain(SECRET_PLACEHOLDER);
  });

  it('rotaciona a credencial mantendo a mesma referencia', async () => {
    const cofre = criar();
    const primeira = await cofre.store({
      tenantId: TENANT_A,
      connectionId: CONEXAO,
      secret: { [N8N_API_KEY_FIELD]: CHAVE },
    });
    const segunda = await cofre.store({
      tenantId: TENANT_A,
      connectionId: CONEXAO,
      secret: { [N8N_API_KEY_FIELD]: 'n8n_api_chave_nova' },
    });

    expect(segunda).toBe(primeira);
    expect((await cofre.read(TENANT_A, segunda))?.[N8N_API_KEY_FIELD]?.reveal()).toBe(
      'n8n_api_chave_nova',
    );
  });

  it('devolve null para referencia inexistente ou malformada', async () => {
    const cofre = criar();

    expect(await cofre.read(TENANT_A, 'lixo')).toBeNull();
    expect(
      await cofre.read(
        TENANT_A,
        encodeCredentialRef({ backend: 'local', tenantId: TENANT_A, id: 'nao-existe' }),
      ),
    ).toBeNull();
  });

  it('apaga a credencial e nao devolve nada depois', async () => {
    const cofre = criar();
    const ref = await cofre.store({
      tenantId: TENANT_A,
      connectionId: CONEXAO,
      secret: { [N8N_API_KEY_FIELD]: CHAVE },
    });

    expect(await cofre.delete(TENANT_B, ref)).toBe(false);
    expect(await cofre.delete(TENANT_A, ref)).toBe(true);
    expect(await cofre.read(TENANT_A, ref)).toBeNull();
  });
});

describe('cofre em arquivo local', () => {
  it('guarda fora do banco, com permissao restrita ao dono', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cockpit-vault-perm-'));

    try {
      const cofre = createFilesystemCredentialVault({ rootDir: dir });

      await cofre.store({
        tenantId: TENANT_A,
        connectionId: CONEXAO,
        secret: { [N8N_API_KEY_FIELD]: CHAVE },
      });

      const arquivos = await readdir(join(dir, TENANT_A));
      const caminho = join(dir, TENANT_A, arquivos[0]!);

      expect(arquivos).toHaveLength(1);
      expect((await stat(caminho)).mode & 0o777).toBe(0o600);
      // O conteudo em claro no disco e a divida conhecida desta implementacao: o PR 10
      // troca o backend por criptografia envelope sem mudar nada do contrato.
      expect(await readFile(caminho, 'utf8')).toContain(CHAVE);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('recusa referencia que tentaria escapar da raiz do cofre', async () => {
    const cofre = createFilesystemCredentialVault({ rootDir: raiz });

    expect(await cofre.read('..', 'vault:local:..:etc')).toBeNull();
  });
});

describe('parseCredentialRef', () => {
  it('recusa formato fora do contrato em vez de lancar', () => {
    expect(parseCredentialRef('')).toBeNull();
    expect(parseCredentialRef('vault:local')).toBeNull();
    expect(parseCredentialRef('outro:local:t:1')).toBeNull();
    expect(parseCredentialRef('vault:local::1')).toBeNull();
  });
});
