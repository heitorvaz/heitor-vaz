/**
 * Porta de armazenamento de payload bruto.
 *
 * CLAUDE.md secao 4 regra 3: input, output e prompt nunca entram em coluna do Postgres.
 * Quem escreve e le esse conteudo e o worker, e sempre atraves desta porta.
 *
 * A implementacao de producao e o Cloudflare R2 (ARCHITECTURE.md secao 5). O R2 fala o
 * protocolo do S3, entao a interface foi desenhada em cima do subconjunto que os dois
 * tem em comum, sem nada exclusivo de um provedor:
 *
 *   `put`    -> PutObject
 *   `get`    -> GetObject
 *   `delete` -> ListObjectsV2 paginado + DeleteObjects, que e como se apaga por prefixo
 *
 * O que falta para plugar o R2, quando a credencial existir:
 *
 * - um cliente S3 (`@aws-sdk/client-s3` ou assinatura SigV4 propria, que evita arrastar
 *   o SDK inteiro para dentro do worker) e as variaveis `R2_ACCOUNT_ID`, `R2_BUCKET`,
 *   `R2_ACCESS_KEY_ID` e `R2_SECRET_ACCESS_KEY`, com endpoint
 *   `https://<account>.r2.cloudflarestorage.com`
 * - `put` vira PutObject com `ContentType` e `Metadata`, que o R2 devolve como cabecalho
 *   `x-amz-meta-*`
 * - `delete` vira ListObjectsV2 percorrido por `ContinuationToken` mais DeleteObjects em
 *   lotes de ate mil chaves, que e o teto do protocolo
 * - `expiresAt` continua sendo metadata, nao regra de lifecycle do bucket: o TTL e por
 *   tenant (`tenants.retention_days`) e o bucket e um so, entao a expiracao segue sendo
 *   trabalho do job de retencao, que apaga pelo prefixo do dia
 *
 * Nenhuma assinatura daqui muda nesse dia: o worker so recebe um `PayloadStorage`.
 */

/**
 * Tradutor entre a chave do objeto e o ponteiro que vai para a coluna `*_ref`.
 *
 * O formato do ponteiro e do dominio, nao da infraestrutura: ele vive em
 * `packages/core/src/storage`. Chega aqui por injecao para que trocar de provedor de
 * storage nao consiga, nem por acidente, mudar o que ja esta gravado no banco.
 */
export interface PayloadRefCodec {
  encode(key: string): string;
  /** Devolve `null` quando o ponteiro e lixo, nunca lanca. */
  decode(ref: string): string | null;
}

export interface PutPayloadOptions {
  /** Default `application/octet-stream`. Payload cru nem sempre e JSON. */
  readonly contentType?: string;
  /** Quando o payload deixa de ser retido. Calculado por `retentionExpiresAt` no dominio. */
  readonly expiresAt?: Date;
  /** Pares livres, guardados junto do objeto. Vira `x-amz-meta-*` no R2. */
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface StoredPayload {
  readonly key: string;
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly size: number;
  readonly storedAt: Date;
  readonly expiresAt: Date | null;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface PayloadStorage {
  /**
   * Grava o objeto e devolve o ponteiro para persistir em `*_ref`.
   *
   * Regrava a mesma chave sem erro: o reprocessamento de um evento e idempotente
   * (CLAUDE.md secao 4 regra 6) e nao pode falhar porque o objeto ja existe.
   */
  put(key: string, body: Uint8Array, options?: PutPayloadOptions): Promise<string>;

  /**
   * Le pelo ponteiro.
   *
   * Devolve `null` quando o objeto nao existe ou o ponteiro nao decodifica. Ausencia e
   * estado normal aqui: o job de retencao apaga payload enquanto a linha do run continua
   * viva no Postgres para sempre. Quem chama mostra estado vazio explicito, nunca inventa
   * conteudo (CLAUDE.md secao 4 regra 9).
   */
  get(ref: string): Promise<StoredPayload | null>;

  /**
   * Apaga tudo cuja chave comeca por `prefix` e devolve quantos objetos sairam.
   *
   * Prefixo e comparacao de string, igual ao S3, e nao caminho de diretorio. E o que o
   * job de retencao usa com `payloadDayPrefix` e o pedido de titular da LGPD com
   * `payloadTenantPrefix`.
   */
  delete(prefix: string): Promise<number>;
}

/** Chave recusada por nao poder virar caminho seguro dentro do bucket. */
export class InvalidPayloadKeyError extends Error {
  readonly key: string;

  constructor(key: string) {
    super(`Chave de payload invalida para armazenamento: "${key}".`);
    this.name = 'InvalidPayloadKeyError';
    this.key = key;
  }
}

export const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

/**
 * Chave aceita pelo armazenamento.
 *
 * Mais permissiva que o formato do dominio de proposito: a porta nao deve saber o layout
 * da chave. O que ela precisa garantir e que a chave nunca escape do bucket quando virar
 * caminho em disco, entao `..`, barra no inicio, no fim ou dobrada estao fora.
 */
export function isSafePayloadKey(key: string): boolean {
  if (key.length === 0 || key.length > 1024) {
    return false;
  }

  if (key.startsWith('/') || key.endsWith('/') || key.includes('//')) {
    return false;
  }

  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(key)) {
    return false;
  }

  return !key.split('/').some((segment) => segment === '.' || segment === '..');
}

export function assertSafePayloadKey(key: string): string {
  if (!isSafePayloadKey(key)) {
    throw new InvalidPayloadKeyError(key);
  }

  return key;
}

/** Prefixo vazio apagaria o bucket inteiro por um id que veio undefined. Recusado. */
export function assertSafePayloadPrefix(prefix: string): string {
  if (prefix.length === 0 || prefix.startsWith('/') || prefix.includes('//')) {
    throw new InvalidPayloadKeyError(prefix);
  }

  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(prefix)) {
    throw new InvalidPayloadKeyError(prefix);
  }

  if (prefix.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new InvalidPayloadKeyError(prefix);
  }

  return prefix;
}
