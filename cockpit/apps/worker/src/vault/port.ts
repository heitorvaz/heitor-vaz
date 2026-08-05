import { Secret } from '@cockpit/core';

/**
 * Porta do cofre de credenciais do cliente.
 *
 * CLAUDE.md secao 4, regra 7: segredo nunca em texto claro no banco de aplicacao, e
 * credencial de cliente (a chave de API do n8n dele) fica em cofre separado, com o banco
 * guardando apenas uma referencia opaca em `connections.credentials_ref`.
 *
 * Esta e a **porta**, no mesmo desenho da porta de storage em `src/storage`: a interface
 * define o contrato e a implementacao e trocada sem que ninguem que consome perceba.
 * A implementacao definitiva, com criptografia envelope e chave por tenant, e o PR 10.
 * O que existe aqui e uma implementacao local (`filesystem.ts`), suficiente para o
 * connector funcionar em desenvolvimento sem inventar criptografia pela metade.
 *
 * Tres decisoes de contrato que a implementacao definitiva precisa manter:
 *
 * 1. **A referencia e opaca e nao carrega o segredo.** `credentials_ref` vai para coluna
 *    de banco, entao ela nao pode ser nem o valor nem uma codificacao reversivel dele.
 *    Quem tiver um dump do Postgres nao pode reconstruir credencial nenhuma
 * 2. **A leitura e sempre recortada por tenant.** `read` recebe o `tenantId` junto da
 *    referencia e recusa a leitura quando a referencia nao pertence aquele tenant. Sem
 *    isso, uma referencia vazada por um bug de outro lugar viraria leitura cross-tenant
 * 3. **O valor sai embrulhado em `Secret`.** E o que impede que ele acabe em log, em
 *    mensagem de erro ou em `JSON.stringify` de um objeto de configuracao
 */

/**
 * Credencial guardada: um mapa de campo para valor.
 *
 * Mapa, e nao string unica, porque uma plataforma pode exigir mais de um dado secreto
 * (chave e segredo de assinatura, por exemplo). O n8n usa apenas `api_key`.
 */
export type VaultSecret = Readonly<Record<string, Secret>>;

/** Campo da credencial do n8n dentro do cofre. */
export const N8N_API_KEY_FIELD = 'api_key';

export interface StoreCredentialInput {
  readonly tenantId: string;
  readonly connectionId: string;
  /** Valores em claro. Este e o unico ponto do sistema que os recebe assim. */
  readonly secret: Readonly<Record<string, string>>;
}

export interface CredentialVault {
  /**
   * Guarda a credencial e devolve a referencia opaca para `connections.credentials_ref`.
   *
   * Regravar a mesma conexao substitui a credencial e mantem a referencia, para que
   * rotacionar a chave do cliente nao exija escrever no banco de aplicacao.
   */
  store(input: StoreCredentialInput): Promise<string>;

  /**
   * Le pela referencia, dentro do tenant.
   *
   * Devolve `null` quando a referencia nao existe, nao decodifica ou nao pertence ao
   * tenant. Ausencia e estado normal: uma conexao pode ter sido criada antes de alguem
   * cadastrar a credencial, e quem chama trata isso como conexao a configurar, nunca
   * como credencial vazia (CLAUDE.md secao 4, regra 9).
   */
  read(tenantId: string, ref: string): Promise<VaultSecret | null>;

  /** Apaga a credencial. Devolve falso quando nao havia nada para apagar. */
  delete(tenantId: string, ref: string): Promise<boolean>;
}

/** Referencia recusada por nao ter o formato do cofre. */
export class InvalidCredentialRefError extends Error {
  constructor(ref: string) {
    // A propria referencia entra na mensagem: ela e opaca e nao revela o segredo.
    super(`Referencia de credencial invalida: "${ref}".`);
    this.name = 'InvalidCredentialRefError';
  }
}

/**
 * Formato da referencia: `vault:<backend>:<tenantId>:<id>`.
 *
 * O `tenantId` aparece na referencia de proposito: ele e o que permite a leitura recusar
 * de cara uma referencia de outro tenant, antes de tocar o armazenamento. Ele nao e
 * segredo (ja esta na mesma linha da tabela) e nao ajuda a decifrar nada.
 */
export const VAULT_REF_PREFIX = 'vault';

export interface ParsedCredentialRef {
  readonly backend: string;
  readonly tenantId: string;
  readonly id: string;
}

export function encodeCredentialRef(input: ParsedCredentialRef): string {
  return `${VAULT_REF_PREFIX}:${input.backend}:${input.tenantId}:${input.id}`;
}

/** Devolve `null` para referencia malformada, nunca lanca. */
export function parseCredentialRef(ref: string): ParsedCredentialRef | null {
  const parts = ref.split(':');

  if (parts.length !== 4 || parts[0] !== VAULT_REF_PREFIX) {
    return null;
  }

  const [, backend, tenantId, id] = parts;

  if (
    backend === undefined ||
    tenantId === undefined ||
    id === undefined ||
    backend.length === 0 ||
    tenantId.length === 0 ||
    id.length === 0
  ) {
    return null;
  }

  return { backend, tenantId, id };
}

/** Embrulha valores em claro, rotulando cada campo para o log dizer qual era sem dizer qual e. */
export function toVaultSecret(
  values: Readonly<Record<string, string>>,
  label: string,
): VaultSecret {
  return Object.fromEntries(
    Object.entries(values).map(([field, value]) => [field, new Secret(value, `${label}.${field}`)]),
  );
}
