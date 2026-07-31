import { findIngestKeyByPrefix, touchIngestKey, withServiceRole } from '@cockpit/db';
import type { IngestDeps } from '../deps';
import { detectEnvironment, keyPrefixOf } from './key';
import { verifySignature, type SignatureFailure } from './signature';

/**
 * Autenticacao da ingestao (ARCHITECTURE.md secoes 3 e 8).
 *
 * Ordem deliberada: primeiro o barato, depois o caro. Formato da chave, depois busca
 * por indice, depois estado de revogacao, e so entao Argon2 e HMAC. Requisicao mal
 * formada nunca chega a custar CPU de hash.
 */

export interface AuthenticatedKey {
  readonly keyId: string;
  readonly tenantId: string;
  readonly connectionId: string;
  readonly scopes: readonly string[];
}

export type AuthFailure =
  | 'missing_authorization'
  | 'malformed_key'
  | 'unknown_key'
  | 'revoked_key'
  | 'invalid_key'
  | 'missing_scope'
  | SignatureFailure;

export type AuthResult =
  | { readonly ok: true; readonly key: AuthenticatedKey }
  | { readonly ok: false; readonly reason: AuthFailure };

export interface AuthenticateInput {
  readonly authorization: string | undefined;
  readonly signature: string | undefined;
  readonly timestamp: string | undefined;
  readonly rawBody: string;
  readonly requiredScope?: string;
}

export async function authenticate(
  deps: IngestDeps,
  input: AuthenticateInput,
): Promise<AuthResult> {
  const secret = readBearer(input.authorization);

  if (secret === null) {
    return { ok: false, reason: 'missing_authorization' };
  }

  if (detectEnvironment(secret) === null) {
    return { ok: false, reason: 'malformed_key' };
  }

  // Toda leitura do ingest assume `service_role` explicitamente. Sem isso a aplicacao
  // dependeria de conectar com um usuario privilegiado, que e fragil e some no dia em
  // que o deploy usar credencial de menor privilegio.
  const row = await withServiceRole(deps.sql, (tx) =>
    findIngestKeyByPrefix(tx, keyPrefixOf(secret)),
  );

  if (row === undefined) {
    return { ok: false, reason: 'unknown_key' };
  }

  // Revogacao e conferida a cada requisicao, direto do banco. E o que permite cachear
  // a verificacao Argon2 sem que revogar deixe de ter efeito imediato.
  if (row.revoked_at !== null) {
    return { ok: false, reason: 'revoked_key' };
  }

  if (!(await deps.keyCache.verify(row.key_hash, secret))) {
    return { ok: false, reason: 'invalid_key' };
  }

  const requiredScope = input.requiredScope ?? 'events:write';

  if (!row.scopes.includes(requiredScope)) {
    return { ok: false, reason: 'missing_scope' };
  }

  const signature = verifySignature({
    secret,
    rawBody: input.rawBody,
    signature: input.signature,
    timestamp: input.timestamp,
    ...(deps.now !== undefined ? { now: deps.now() } : {}),
  });

  if (!signature.ok) {
    return { ok: false, reason: signature.reason };
  }

  // Fora do caminho critico de proposito: a resposta nao espera este update.
  void withServiceRole(deps.sql, (tx) => touchIngestKey(tx, row.id)).catch(() => {
    // Falhar em marcar o ultimo uso nao pode derrubar a ingestao.
  });

  return {
    ok: true,
    key: {
      keyId: row.id,
      tenantId: row.tenant_id,
      connectionId: row.connection_id,
      scopes: row.scopes,
    },
  };
}

function readBearer(authorization: string | undefined): string | null {
  if (authorization === undefined) {
    return null;
  }

  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());

  return match?.[1] ?? null;
}

/**
 * Todas as falhas de autenticacao respondem 401 com o mesmo formato.
 *
 * O motivo detalhado vai no corpo porque o cliente precisa dele para se configurar, e
 * porque a chave nao e adivinhada a partir dessa distincao: saber que a chave e
 * desconhecida em vez de invalida nao ajuda quem nao tem a chave.
 */
export function authFailureStatus(_reason: AuthFailure): 401 {
  return 401;
}
