import { createHmac } from 'node:crypto';
import { HTTP_HEADER_PREFIX } from '@cockpit/core/brand';
import { deriveHmacSecret, safeEqualHex } from './key';

/**
 * Assinatura HMAC SHA-256 com janela de replay (ARCHITECTURE.md secoes 3 e 8).
 *
 * O que e assinado e `${timestamp}.${corpo cru}`, nao so o corpo. A spec pede janela
 * de replay de 5 minutos, e sem o timestamp dentro do material assinado ele seria
 * apenas um header solto, que qualquer um reescreveria ao reenviar a requisicao
 * capturada. E o mesmo esquema que Stripe e Slack usam.
 *
 * Nomes de header derivam do identificador tecnico interno, sem marca (CLAUDE.md
 * secao 3).
 */

export const SIGNATURE_HEADER = `${HTTP_HEADER_PREFIX}Signature`;
export const TIMESTAMP_HEADER = `${HTTP_HEADER_PREFIX}Timestamp`;

/** Janela de replay exigida pela spec. */
export const REPLAY_WINDOW_MS = 5 * 60 * 1000;

export type SignatureFailure =
  | 'missing_signature'
  | 'missing_timestamp'
  | 'malformed_timestamp'
  | 'timestamp_outside_window'
  | 'signature_mismatch';

export type SignatureResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: SignatureFailure };

export function signPayload(secret: string, timestamp: string, rawBody: string): string {
  return createHmac('sha256', deriveHmacSecret(secret))
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
}

export interface VerifySignatureInput {
  readonly secret: string;
  readonly rawBody: string;
  readonly signature: string | undefined;
  readonly timestamp: string | undefined;
  /** Instante de referencia. Injetavel para teste. */
  readonly now?: number;
}

export function verifySignature(input: VerifySignatureInput): SignatureResult {
  if (input.signature === undefined || input.signature === '') {
    return { ok: false, reason: 'missing_signature' };
  }

  if (input.timestamp === undefined || input.timestamp === '') {
    return { ok: false, reason: 'missing_timestamp' };
  }

  const sentAt = parseTimestamp(input.timestamp);

  if (sentAt === null) {
    return { ok: false, reason: 'malformed_timestamp' };
  }

  const now = input.now ?? Date.now();

  // A janela vale nos dois sentidos: atrasado demais e replay, adiantado demais e
  // relogio errado ou tentativa de esticar a validade da assinatura.
  if (Math.abs(now - sentAt) > REPLAY_WINDOW_MS) {
    return { ok: false, reason: 'timestamp_outside_window' };
  }

  const expected = signPayload(input.secret, input.timestamp, input.rawBody);

  if (!safeEqualHex(expected, input.signature)) {
    return { ok: false, reason: 'signature_mismatch' };
  }

  return { ok: true };
}

/** Aceita epoch em milissegundos, epoch em segundos ou ISO 8601. */
function parseTimestamp(raw: string): number | null {
  if (/^\d+$/.test(raw)) {
    const value = Number(raw);
    return raw.length <= 10 ? value * 1000 : value;
  }

  const parsed = Date.parse(raw);

  return Number.isNaN(parsed) ? null : parsed;
}
