import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  buildPayloadKey,
  buildPayloadRef,
  encodePayloadRef,
  isPayloadKind,
  isRetentionExpired,
  parsePayloadKey,
  parsePayloadRef,
  payloadDayPrefix,
  payloadTenantPrefix,
  retentionExpiresAt,
  type PayloadKeyInput,
} from './index';

const TENANT = '5f3c9a2e-1b44-4c8d-9f10-2a7b6c5d4e33';

function input(overrides: Partial<PayloadKeyInput> = {}): PayloadKeyInput {
  return {
    tenantId: TENANT,
    kind: 'run_input',
    id: 'run_88213',
    storedAt: new Date('2026-07-27T14:03:11.220Z'),
    ...overrides,
  };
}

describe('buildPayloadKey', () => {
  it('monta tenant, data e tipo nessa ordem, que e o que o expurgo por prefixo exige', () => {
    expect(buildPayloadKey(input())).toBe(`${TENANT}/2026/07/27/run_input/run_88213`);
  });

  it('e deterministica: mesma entrada, mesma chave', () => {
    expect(buildPayloadKey(input())).toBe(buildPayloadKey(input()));
  });

  it('usa a data em UTC, nao a local', () => {
    const lateNight = buildPayloadKey(input({ storedAt: new Date('2026-07-27T23:59:59.999Z') }));
    const nextDay = buildPayloadKey(input({ storedAt: new Date('2026-07-28T00:00:00.000Z') }));

    expect(lateNight).toContain('/2026/07/27/');
    expect(nextDay).toContain('/2026/07/28/');
  });

  it('preenche mes e dia com zero a esquerda para o prefixo ordenar', () => {
    expect(buildPayloadKey(input({ storedAt: new Date('2026-01-05T00:00:00Z') }))).toContain(
      '/2026/01/05/',
    );
  });

  it.each(['', 'tenant/outro', '../escapa', '.oculto', 'com espaco'])(
    'recusa tenantId "%s", que escaparia do prefixo do tenant',
    (tenantId) => {
      expect(() => buildPayloadKey(input({ tenantId }))).toThrow(/tenantId invalido/);
    },
  );

  it('recusa id com barra', () => {
    expect(() => buildPayloadKey(input({ id: 'run/88213' }))).toThrow(/id invalido/);
  });

  it('recusa tipo de payload desconhecido', () => {
    // O cast existe porque o teste ataca justamente o caso que o tipo proibe: valor vindo
    // de fora do TypeScript, como uma linha antiga do banco.
    const unknownKind = 'prompt' as PayloadKeyInput['kind'];

    expect(() => buildPayloadKey(input({ kind: unknownKind }))).toThrow(/Tipo de payload/);
  });

  it('recusa data invalida', () => {
    expect(() => buildPayloadKey(input({ storedAt: new Date('nao e data') }))).toThrow(
      /storedAt deve ser uma data valida/,
    );
  });
});

describe('ponteiro opaco', () => {
  it('faz ida e volta', () => {
    const ref = buildPayloadRef(input());

    expect(parsePayloadRef(ref)).toEqual({
      key: `${TENANT}/2026/07/27/run_input/run_88213`,
      tenantId: TENANT,
      kind: 'run_input',
      id: 'run_88213',
      storedOn: '2026-07-27',
    });
  });

  it('nao expoe tenant, data nem caminho em texto claro', () => {
    const ref = buildPayloadRef(input());

    expect(ref).not.toContain(TENANT);
    expect(ref).not.toContain('2026');
    expect(ref).not.toContain('/');
  });

  it('e estavel entre chamadas, para a coluna nao mudar sozinha', () => {
    expect(buildPayloadRef(input())).toBe(buildPayloadRef(input()));
  });

  it('faz ida e volta para todos os tipos de payload', () => {
    for (const kind of ['event_raw', 'run_input', 'run_output', 'span_payload'] as const) {
      expect(parsePayloadRef(buildPayloadRef(input({ kind })))?.kind).toBe(kind);
    }
  });

  it('so aceita a forma canonica, para o ref ser identidade da chave', () => {
    // A chave tem 67 bytes, que nao e multiplo de tres, entao o ultimo simbolo do base64
    // carrega quatro bits de sobra. Ignora-los faria dezesseis refs distintos resolverem
    // para a mesma chave, e comparacao ou deduplicacao por `*_ref` daria falso negativo.
    const ref = buildPayloadRef(input());
    const key = buildPayloadKey(input());
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    // Sao 64 variantes do ultimo simbolo. Algumas decodificam para outra chave valida, e
    // essas continuam legitimas. O que nao pode existir e mais de uma resolvendo para
    // exatamente esta chave.
    const apontamParaAMesmaChave = [...alphabet]
      .map((symbol) => `${ref.slice(0, -1)}${symbol}`)
      .filter((variante) => parsePayloadRef(variante)?.key === key);

    expect(apontamParaAMesmaChave).toEqual([ref]);
  });

  it('recusa chave fora do formato ao codificar', () => {
    expect(() => encodePayloadRef('qualquer/coisa')).toThrow(/Chave de payload invalida/);
  });

  it.each([
    ['vazio', ''],
    ['sem prefixo de versao', 'YWJj'],
    ['versao desconhecida', 'pr9_YWJj'],
    ['corpo vazio', 'pr1_'],
    ['fora do alfabeto base64url', 'pr1_@@@@'],
    ['tamanho impossivel em base64', 'pr1_YWJjZ'],
    ['decodifica para chave sem os seis niveis', `pr1_${encodeForTest('so/dois')}`],
    ['decodifica para tipo desconhecido', `pr1_${encodeForTest(`${TENANT}/2026/07/27/prompt/x`)}`],
    ['decodifica para data impossivel', `pr1_${encodeForTest(`${TENANT}/2026/02/30/run_input/x`)}`],
    [
      'decodifica para mes nao numerico',
      `pr1_${encodeForTest(`${TENANT}/2026/jul/27/run_input/x`)}`,
    ],
  ])('devolve null para ref %s, sem lancar', (_caso, ref) => {
    expect(parsePayloadRef(ref)).toBeNull();
  });
});

describe('parsePayloadKey', () => {
  it('aceita a chave crua, sem passar pelo ponteiro', () => {
    expect(parsePayloadKey(`${TENANT}/2026/07/27/span_payload/span_1`)?.id).toBe('span_1');
  });

  it('aceita 29 de fevereiro em ano bissexto', () => {
    expect(parsePayloadKey(`${TENANT}/2028/02/29/run_output/r1`)?.storedOn).toBe('2028-02-29');
  });

  it.each([
    `${TENANT}/2026/07/27/run_input`,
    `${TENANT}/2026/07/27/run_input/r1/extra`,
    `${TENANT}/2026/7/27/run_input/r1`,
    `${TENANT}/2027/02/29/run_input/r1`,
    `${TENANT}/2026/13/01/run_input/r1`,
    `../2026/07/27/run_input/r1`,
    `${TENANT}/2026/07/27/run_input/..`,
  ])('recusa chave malformada "%s"', (key) => {
    expect(parsePayloadKey(key)).toBeNull();
  });
});

describe('prefixos de expurgo', () => {
  it('a chave comeca pelo prefixo do dia, que comeca pelo prefixo do tenant', () => {
    const key = buildPayloadKey(input());
    const day = payloadDayPrefix(TENANT, input().storedAt);

    expect(key.startsWith(day)).toBe(true);
    expect(day.startsWith(payloadTenantPrefix(TENANT))).toBe(true);
  });

  it('o prefixo do dia nao pega o dia seguinte', () => {
    const key = buildPayloadKey(input({ storedAt: new Date('2026-07-28T10:00:00Z') }));

    expect(key.startsWith(payloadDayPrefix(TENANT, new Date('2026-07-27T00:00:00Z')))).toBe(false);
  });

  it('o prefixo de um tenant nao pega o de outro', () => {
    const key = buildPayloadKey(input());

    expect(key.startsWith(payloadTenantPrefix('outro-tenant'))).toBe(false);
  });

  it('recusa tenant invalido em vez de montar prefixo perigoso', () => {
    expect(() => payloadTenantPrefix('')).toThrow(/tenantId invalido/);
    expect(() => payloadDayPrefix('..', new Date())).toThrow(/tenantId invalido/);
  });
});

describe('retencao', () => {
  const storedAt = new Date('2026-07-27T14:03:11.220Z');

  it('usa 90 dias como default, igual a coluna `tenants.retention_days`', () => {
    expect(DEFAULT_RETENTION_DAYS).toBe(90);
    expect(retentionExpiresAt(storedAt, DEFAULT_RETENTION_DAYS).toISOString()).toBe(
      '2026-10-25T14:03:11.220Z',
    );
  });

  it('soma dias de 24 horas, sem deslocar por horario de verao', () => {
    // 27 de julho e 25 de outubro caem em fusos diferentes no Brasil e na Europa; em UTC
    // a diferenca continua sendo exatamente 90 dias.
    const diff = retentionExpiresAt(storedAt, 90).getTime() - storedAt.getTime();

    expect(diff).toBe(90 * 86_400_000);
  });

  it('retencao zero expira no proprio instante do armazenamento', () => {
    expect(retentionExpiresAt(storedAt, 0).getTime()).toBe(storedAt.getTime());
    expect(isRetentionExpired(storedAt, 0, storedAt)).toBe(true);
  });

  it('aceita o teto de retencao', () => {
    expect(retentionExpiresAt(storedAt, MAX_RETENTION_DAYS).getTime()).toBeGreaterThan(
      storedAt.getTime(),
    );
  });

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_RETENTION_DAYS + 1])(
    'recusa retentionDays %s',
    (days) => {
      expect(() => retentionExpiresAt(storedAt, days)).toThrow(/retentionDays deve ser inteiro/);
    },
  );

  it('nao expira um milissegundo antes do limite e expira no limite', () => {
    const expiresAt = retentionExpiresAt(storedAt, 30);

    expect(isRetentionExpired(storedAt, 30, new Date(expiresAt.getTime() - 1))).toBe(false);
    expect(isRetentionExpired(storedAt, 30, expiresAt)).toBe(true);
    expect(isRetentionExpired(storedAt, 30, new Date(expiresAt.getTime() + 1))).toBe(true);
  });

  it('recusa `now` invalido em vez de tratar como nao expirado', () => {
    expect(() => isRetentionExpired(storedAt, 30, new Date('x'))).toThrow(/now deve ser uma data/);
  });
});

describe('isPayloadKind', () => {
  it('reconhece os tipos do DDL e recusa o resto', () => {
    expect(isPayloadKind('event_raw')).toBe(true);
    expect(isPayloadKind('prompt')).toBe(false);
    expect(isPayloadKind(undefined)).toBe(false);
    expect(isPayloadKind(7)).toBe(false);
  });
});

/** Codifica em base64url sem depender do modulo sob teste, para forjar ref invalido. */
function encodeForTest(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}
