import { describe, expect, it } from 'vitest';
import { buildPayloadKey, type PayloadKind } from '@cockpit/core';
import { payloadRefCodec } from '../pipeline/ref-codec';
import { createMemoryPayloadStorage } from '../storage/memory';
import type { PayloadStorage } from '../storage/port';
import {
  RETENTION_SWEEP_DAYS,
  expiredDayPrefixes,
  purgeExpiredPayloads,
  type RetentionTarget,
  type RetentionTargetSource,
} from './retention';

const TENANT_A = '5f3c9a2e-1b44-4c8d-9f10-2a7b6c5d4e33';
const TENANT_B = '9a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d';

/** Instante fixo para o vencimento nao depender do dia em que a suite roda. */
const AGORA = new Date('2026-07-31T12:00:00.000Z');

function targetsOf(...targets: RetentionTarget[]): RetentionTargetSource {
  return { list: async () => targets };
}

async function store(
  storage: PayloadStorage,
  tenantId: string,
  storedAt: Date,
  id: string,
  kind: PayloadKind = 'run_input',
): Promise<string> {
  const key = buildPayloadKey({ tenantId, kind, id, storedAt });

  await storage.put(key, new Uint8Array([1, 2, 3]));

  return key;
}

function memoryStorage(): PayloadStorage & { readonly size: number } {
  return createMemoryPayloadStorage({ refCodec: payloadRefCodec });
}

describe('expiredDayPrefixes', () => {
  it('para no dia cujo ultimo instante ainda nao venceu', () => {
    const prefixes = expiredDayPrefixes({ tenantId: TENANT_A, retentionDays: 7, now: AGORA });

    // 24/07 as 23:59:59.999 mais sete dias cai em 31/07 as 23:59:59.999, que ainda nao
    // chegou. O dia mais novo que pode sair inteiro e o 23/07.
    expect(prefixes.at(-1)).toBe(`${TENANT_A}/2026/07/23/`);
    expect(prefixes).not.toContain(`${TENANT_A}/2026/07/24/`);
  });

  it('varre a folga inteira, do mais antigo para o mais novo', () => {
    const prefixes = expiredDayPrefixes({ tenantId: TENANT_A, retentionDays: 7, now: AGORA });

    expect(prefixes).toHaveLength(RETENTION_SWEEP_DAYS);
    expect(prefixes[0]).toBe(`${TENANT_A}/2026/06/24/`);
    expect([...prefixes].sort()).toEqual([...prefixes]);
  });

  it('com retencao zero, o dia mais novo vencido e ontem', () => {
    const prefixes = expiredDayPrefixes({ tenantId: TENANT_A, retentionDays: 0, now: AGORA });

    expect(prefixes.at(-1)).toBe(`${TENANT_A}/2026/07/30/`);
  });

  it('nunca devolve prefixo do tenant inteiro nem de outro tenant', () => {
    const prefixes = expiredDayPrefixes({ tenantId: TENANT_A, retentionDays: 7, now: AGORA });

    for (const prefix of prefixes) {
      expect(prefix.startsWith(`${TENANT_A}/`)).toBe(true);
      expect(prefix).not.toBe(`${TENANT_A}/`);
      expect(prefix).not.toContain(TENANT_B);
    }
  });

  it('recusa janela de varredura fora de faixa', () => {
    expect(() =>
      expiredDayPrefixes({ tenantId: TENANT_A, retentionDays: 7, now: AGORA, sweepDays: 0 }),
    ).toThrow(/sweepDays/);
  });

  it('recusa tenant que escaparia do prefixo', () => {
    expect(() => expiredDayPrefixes({ tenantId: '..', retentionDays: 7, now: AGORA })).toThrow(
      /tenantId invalido/,
    );
  });
});

describe('purgeExpiredPayloads', () => {
  it('apaga o que venceu e preserva o que ainda esta na janela', async () => {
    const storage = memoryStorage();
    const vencido = await store(storage, TENANT_A, new Date('2026-07-20T09:00:00Z'), 'run_velho');
    const dentro = await store(storage, TENANT_A, new Date('2026-07-29T09:00:00Z'), 'run_novo');

    const result = await purgeExpiredPayloads(
      { targets: targetsOf({ tenantId: TENANT_A, retentionDays: 7 }), storage },
      { now: AGORA },
    );

    expect(result.deletedObjects).toBe(1);
    expect(await storage.get(payloadRefCodec.encode(vencido))).toBeNull();
    expect(await storage.get(payloadRefCodec.encode(dentro))).not.toBeNull();
  });

  it('apaga o dia inteiro, sem distinguir tipo de payload', async () => {
    const storage = memoryStorage();
    const dia = new Date('2026-07-20T09:00:00Z');

    await store(storage, TENANT_A, dia, 'run_1', 'run_input');
    await store(storage, TENANT_A, dia, 'run_1', 'run_output');
    await store(storage, TENANT_A, dia, 'span_1', 'span_payload');
    await store(storage, TENANT_A, dia, 'evt_1', 'event_raw');

    const result = await purgeExpiredPayloads(
      { targets: targetsOf({ tenantId: TENANT_A, retentionDays: 7 }), storage },
      { now: AGORA },
    );

    expect(result.deletedObjects).toBe(4);
    expect(storage.size).toBe(0);
  });

  it('respeita a retencao de cada tenant e nao alcanca o payload do vizinho', async () => {
    const storage = memoryStorage();
    const dia = new Date('2026-07-20T09:00:00Z');
    const doA = await store(storage, TENANT_A, dia, 'run_a');
    const doB = await store(storage, TENANT_B, dia, 'run_b');

    const result = await purgeExpiredPayloads(
      {
        targets: targetsOf(
          { tenantId: TENANT_A, retentionDays: 7 },
          { tenantId: TENANT_B, retentionDays: 90 },
        ),
        storage,
      },
      { now: AGORA },
    );

    expect(result.deletedObjects).toBe(1);
    expect(await storage.get(payloadRefCodec.encode(doA))).toBeNull();
    expect(await storage.get(payloadRefCodec.encode(doB))).not.toBeNull();
  });

  it('nao apaga nada de tenant com retencao invalida, e avisa', async () => {
    const storage = memoryStorage();
    const chave = await store(storage, TENANT_A, new Date('2026-01-02T09:00:00Z'), 'run_a');
    const avisos: string[] = [];

    const result = await purgeExpiredPayloads(
      { targets: targetsOf({ tenantId: TENANT_A, retentionDays: -1 }), storage },
      { now: AGORA, warn: (message) => avisos.push(message) },
    );

    expect(result.skipped).toEqual([TENANT_A]);
    expect(result.deletedObjects).toBe(0);
    expect(await storage.get(payloadRefCodec.encode(chave))).not.toBeNull();
    expect(avisos.join('\n')).toContain('retention_days invalido');
  });

  it('falha de um prefixo nao aborta o resto nem passa em silencio', async () => {
    const memoria = memoryStorage();
    const quebrado = new Date('2026-07-20T09:00:00Z');
    const prefixoQuebrado = `${TENANT_A}/2026/07/20/`;

    await store(memoria, TENANT_A, quebrado, 'run_a');
    const outro = await store(memoria, TENANT_A, new Date('2026-07-21T09:00:00Z'), 'run_b');

    const storage: PayloadStorage = {
      put: memoria.put.bind(memoria),
      get: memoria.get.bind(memoria),
      delete: async (prefix) => {
        if (prefix === prefixoQuebrado) {
          throw new Error('listagem indisponivel');
        }

        return memoria.delete(prefix);
      },
    };

    const avisos: string[] = [];
    const result = await purgeExpiredPayloads(
      { targets: targetsOf({ tenantId: TENANT_A, retentionDays: 7 }), storage },
      { now: AGORA, warn: (message) => avisos.push(message) },
    );

    expect(result.failures).toEqual([
      { tenantId: TENANT_A, prefix: prefixoQuebrado, message: 'listagem indisponivel' },
    ]);
    expect(result.deletedObjects).toBe(1);
    expect(await memoria.get(payloadRefCodec.encode(outro))).toBeNull();
    expect(avisos.join('\n')).toContain('listagem indisponivel');
  });

  it('nao apaga nada quando nenhum dia venceu', async () => {
    const storage = memoryStorage();

    await store(storage, TENANT_A, new Date('2026-07-30T09:00:00Z'), 'run_a');

    const result = await purgeExpiredPayloads(
      { targets: targetsOf({ tenantId: TENANT_A, retentionDays: 90 }), storage },
      { now: AGORA },
    );

    expect(result.deletedObjects).toBe(0);
    expect(storage.size).toBe(1);
  });
});
