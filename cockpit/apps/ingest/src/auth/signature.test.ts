import { describe, expect, it } from 'vitest';
import {
  REPLAY_WINDOW_MS,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  signPayload,
  verifySignature,
} from './signature';

const SECRET = 'sk_test_abcdefghijklmnopqrstuvwxyz012345';
const BODY = '{"event_id":"evt_1"}';
const NOW = 1_785_000_000_000;

function assinado(overrides: Partial<Parameters<typeof verifySignature>[0]> = {}) {
  const timestamp = String(NOW);

  return verifySignature({
    secret: SECRET,
    rawBody: BODY,
    timestamp,
    signature: signPayload(SECRET, timestamp, BODY),
    now: NOW,
    ...overrides,
  });
}

describe('headers', () => {
  it('derivam do identificador tecnico interno, sem marca', () => {
    expect(SIGNATURE_HEADER).toBe('X-Cockpit-Signature');
    expect(TIMESTAMP_HEADER).toBe('X-Cockpit-Timestamp');
  });
});

describe('signPayload', () => {
  it('e deterministico', () => {
    expect(signPayload(SECRET, '1', BODY)).toBe(signPayload(SECRET, '1', BODY));
  });

  it('muda quando o corpo muda', () => {
    expect(signPayload(SECRET, '1', BODY)).not.toBe(signPayload(SECRET, '1', `${BODY} `));
  });

  it('muda quando o timestamp muda, que e o que impede replay', () => {
    expect(signPayload(SECRET, '1', BODY)).not.toBe(signPayload(SECRET, '2', BODY));
  });

  it('muda quando a chave muda', () => {
    expect(signPayload(SECRET, '1', BODY)).not.toBe(signPayload(`${SECRET}x`, '1', BODY));
  });
});

describe('verifySignature', () => {
  it('aceita assinatura correta', () => {
    expect(assinado()).toEqual({ ok: true });
  });

  const recusas: ReadonlyArray<{
    readonly nome: string;
    readonly overrides: Partial<Parameters<typeof verifySignature>[0]>;
    readonly motivo: string;
  }> = [
    { nome: 'sem assinatura', overrides: { signature: undefined }, motivo: 'missing_signature' },
    { nome: 'assinatura vazia', overrides: { signature: '' }, motivo: 'missing_signature' },
    { nome: 'sem timestamp', overrides: { timestamp: undefined }, motivo: 'missing_timestamp' },
    {
      nome: 'timestamp sem sentido',
      overrides: { timestamp: 'ontem' },
      motivo: 'malformed_timestamp',
    },
    {
      nome: 'assinatura de outro corpo',
      overrides: { rawBody: '{"outro":true}' },
      motivo: 'signature_mismatch',
    },
    {
      nome: 'assinatura com tamanho errado',
      overrides: { signature: 'abc' },
      motivo: 'signature_mismatch',
    },
  ];

  for (const { nome, overrides, motivo } of recusas) {
    it(`recusa: ${nome}`, () => {
      expect(assinado(overrides)).toEqual({ ok: false, reason: motivo });
    });
  }

  it('recusa fora da janela de replay, para tras', () => {
    const timestamp = String(NOW - REPLAY_WINDOW_MS - 1);

    expect(
      verifySignature({
        secret: SECRET,
        rawBody: BODY,
        timestamp,
        signature: signPayload(SECRET, timestamp, BODY),
        now: NOW,
      }),
    ).toEqual({ ok: false, reason: 'timestamp_outside_window' });
  });

  it('recusa fora da janela de replay, para frente', () => {
    const timestamp = String(NOW + REPLAY_WINDOW_MS + 1);

    expect(
      verifySignature({
        secret: SECRET,
        rawBody: BODY,
        timestamp,
        signature: signPayload(SECRET, timestamp, BODY),
        now: NOW,
      }),
    ).toEqual({ ok: false, reason: 'timestamp_outside_window' });
  });

  it('aceita na borda exata da janela', () => {
    const timestamp = String(NOW - REPLAY_WINDOW_MS);

    expect(
      verifySignature({
        secret: SECRET,
        rawBody: BODY,
        timestamp,
        signature: signPayload(SECRET, timestamp, BODY),
        now: NOW,
      }),
    ).toEqual({ ok: true });
  });

  it('aceita timestamp em epoch de segundos', () => {
    const timestamp = String(Math.floor(NOW / 1000));

    expect(
      verifySignature({
        secret: SECRET,
        rawBody: BODY,
        timestamp,
        signature: signPayload(SECRET, timestamp, BODY),
        now: NOW,
      }),
    ).toEqual({ ok: true });
  });

  it('aceita timestamp em ISO 8601', () => {
    const timestamp = new Date(NOW).toISOString();

    expect(
      verifySignature({
        secret: SECRET,
        rawBody: BODY,
        timestamp,
        signature: signPayload(SECRET, timestamp, BODY),
        now: NOW,
      }),
    ).toEqual({ ok: true });
  });
});
