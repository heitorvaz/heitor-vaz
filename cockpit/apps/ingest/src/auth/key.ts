import { createHash, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';
import { INGEST_KEY_PREFIXES } from '@cockpit/core/brand';

/**
 * Chave de ingestao (ARCHITECTURE.md secao 8).
 *
 * Formato: `sk_live_<32 bytes em base64url>`. O prefixo nao carrega marca, por decisao
 * de CLAUDE.md secao 3.
 *
 * A chave completa so existe uma vez, na resposta que a cria. O banco guarda o hash
 * Argon2id e um trecho identificavel (CLAUDE.md secao 4, regra 7).
 */

export type KeyEnvironment = keyof typeof INGEST_KEY_PREFIXES;

/** Tamanho do trecho identificavel, contando o prefixo. */
const PREFIX_VISIBLE_CHARS = 8;

/**
 * Parametros do Argon2id.
 *
 * 19 MiB e 2 iteracoes e o perfil recomendado pela RFC 9106 para o caso de uso de
 * segundo fator de latencia baixa. Medido aqui em torno de 33 ms, que e caro demais
 * para pagar em toda requisicao: ver `VerifiedKeyCache` para como isso e resolvido
 * sem afrouxar o hash.
 */
const ARGON2_OPTIONS = {
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

export interface GeneratedKey {
  /** Valor completo. Mostrado ao cliente uma unica vez e nunca persistido. */
  readonly secret: string;
  readonly keyPrefix: string;
  readonly keyHash: string;
}

export async function generateIngestKey(
  environment: KeyEnvironment = 'live',
): Promise<GeneratedKey> {
  const prefix = INGEST_KEY_PREFIXES[environment];
  const secret = `${prefix}${randomBytes(32).toString('base64url')}`;

  return {
    secret,
    keyPrefix: keyPrefixOf(secret),
    keyHash: await argon2Hash(secret, ARGON2_OPTIONS),
  };
}

/**
 * Trecho identificavel da chave.
 *
 * Serve para achar o candidato no banco por indice unico, em vez de varrer a tabela
 * verificando Argon2 linha a linha, que seria inviavel dentro do orcamento de 100 ms.
 */
export function keyPrefixOf(secret: string): string {
  const environment = detectEnvironment(secret);

  if (environment === null) {
    return '';
  }

  const prefix = INGEST_KEY_PREFIXES[environment];

  return `${prefix}${secret.slice(prefix.length, prefix.length + PREFIX_VISIBLE_CHARS)}`;
}

export function detectEnvironment(secret: string): KeyEnvironment | null {
  for (const [environment, prefix] of Object.entries(INGEST_KEY_PREFIXES)) {
    if (secret.startsWith(prefix)) {
      return environment as KeyEnvironment;
    }
  }

  return null;
}

export function verifyKeyHash(keyHash: string, secret: string): Promise<boolean> {
  return argon2Verify(keyHash, secret);
}

/**
 * Segredo de HMAC derivado da propria chave por HKDF-SHA256.
 *
 * Decisao do PR 4, registrada como nota de divergencia: a DDL prevê `hmac_secret_ref`
 * apontando para o cofre, mas o cofre so existe no PR 10. Derivar em vez de guardar
 * um segundo segredo atende a regra 7 de CLAUDE.md de forma mais forte, porque nao ha
 * o que vazar: nada e persistido. O campo `hmac_secret_ref` continua no schema, e
 * `resolveHmacSecret` e o ponto unico a trocar quando o cofre entrar.
 *
 * A assinatura aqui protege integridade do corpo e replay, nao confidencialidade: o
 * portador da chave ja pode assinar, por definicao.
 */
export function deriveHmacSecret(secret: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.alloc(0), 'cockpit:ingest:hmac:v1', 32),
  );
}

/** Comparacao de digest em tempo constante, para nao vazar o segredo por timing. */
export function safeEqualHex(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, 'hex');
  const bufferB = Buffer.from(b, 'hex');

  if (bufferA.length === 0 || bufferA.length !== bufferB.length) {
    return false;
  }

  return timingSafeEqual(bufferA, bufferB);
}

/** Identificador estavel e barato da chave apresentada, usado apenas como chave de cache. */
export function fingerprint(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}
