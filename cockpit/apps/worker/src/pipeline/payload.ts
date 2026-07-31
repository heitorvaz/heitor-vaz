import {
  applyPayloadMode,
  buildPayloadKey,
  retentionExpiresAt,
  type CanonicalEvent,
  type PayloadKind,
  type PayloadMode,
} from '@cockpit/core';
import type { PayloadStorage } from '../storage/port';

/**
 * Subida de payload para o object storage.
 *
 * CLAUDE.md secao 4, regra 3: input, output e prompt nunca entram em coluna do Postgres.
 * O banco recebe apenas o ponteiro devolvido por `put`, e o conteudo fica no bucket com a
 * expiracao do tenant gravada junto (ARCHITECTURE.md secao 8).
 *
 * O modo do tenant decide o que sobe:
 *
 * - `none`: nada sobe e todo ref fica nulo. Ausencia de ref e estado explicito, nao
 *   objeto vazio que parece dado perdido
 * - `masked`: sobe o conteudo mascarado
 * - `full`: sobe como veio
 *
 * A chave do run usa o id do run, e nao o do evento. E isso que faz reprocessar o mesmo
 * evento sobrescrever o mesmo objeto em vez de acumular copias: o run e idempotente por
 * (tenant, agent, external_run_id), entao o id volta igual na segunda passada.
 */

export interface WritePayloadsInput {
  readonly tenantId: string;
  readonly eventRawId: string;
  /** Null quando o evento nao tem run, e ai so o evento cru sobe. */
  readonly runId: string | null;
  readonly event: CanonicalEvent;
  readonly mode: PayloadMode;
  readonly retentionDays: number;
  /** Instante do armazenamento. Define o dia da chave, que e a unidade de expurgo. */
  readonly storedAt: Date;
}

export interface PayloadRefs {
  readonly mode: PayloadMode;
  /** Vai para `events_raw.payload_ref`. */
  readonly eventRef: string | null;
  readonly inputRef: string | null;
  readonly outputRef: string | null;
}

export async function writePayloads(
  storage: PayloadStorage,
  input: WritePayloadsInput,
): Promise<PayloadRefs> {
  if (input.mode === 'none') {
    return { mode: input.mode, eventRef: null, inputRef: null, outputRef: null };
  }

  const payload = 'payload' in input.event ? input.event.payload : undefined;

  // O evento inteiro sobe para que uma falha de processamento possa ser reprocessada a
  // partir do bruto (PARTITIONING.md secao 8, item 3). No modo `none` o tenant abre mao
  // dessa rede de seguranca de proposito.
  const eventRef = await put(storage, input, 'event_raw', input.eventRawId, input.event);

  if (input.runId === null) {
    return { mode: input.mode, eventRef, inputRef: null, outputRef: null };
  }

  const inputRef =
    payload?.input === undefined
      ? null
      : await put(storage, input, 'run_input', input.runId, payload.input);

  const outputRef =
    payload?.output === undefined
      ? null
      : await put(storage, input, 'run_output', input.runId, payload.output);

  return { mode: input.mode, eventRef, inputRef, outputRef };
}

async function put(
  storage: PayloadStorage,
  input: WritePayloadsInput,
  kind: PayloadKind,
  id: string,
  value: unknown,
): Promise<string | null> {
  const decision = applyPayloadMode(value, input.mode);

  if (!decision.persist) {
    return null;
  }

  const body = JSON.stringify(decision.payload);

  // `undefined` nao tem representacao em JSON. Nao ha o que guardar, e gravar a string
  // "undefined" faria a leitura devolver lixo em vez de ausencia.
  if (body === undefined) {
    return null;
  }

  const key = buildPayloadKey({ tenantId: input.tenantId, kind, id, storedAt: input.storedAt });

  return storage.put(key, new TextEncoder().encode(body), {
    contentType: 'application/json',
    // A expiracao e metadado, nao regra de lifecycle do bucket: quem apaga e o job de
    // retencao, que varre por prefixo de dia (ver `port.ts`).
    expiresAt: retentionExpiresAt(input.storedAt, input.retentionDays),
  });
}
