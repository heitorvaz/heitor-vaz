import { encodePayloadRef, parsePayloadRef } from '@cockpit/core';
import type { PayloadRefCodec } from '../storage/port';

/**
 * Ponte entre a porta de storage e o formato de ponteiro do dominio.
 *
 * A porta trata o ref como opaco de proposito (ver `storage/port.ts`): o layout da chave
 * e do dominio, e injeta-lo aqui e o que impede uma troca de provedor de storage de
 * mudar o que ja esta gravado na coluna `*_ref`.
 */
export const payloadRefCodec: PayloadRefCodec = {
  encode: encodePayloadRef,
  decode: (ref: string) => parsePayloadRef(ref)?.key ?? null,
};
