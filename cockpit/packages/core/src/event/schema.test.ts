import { describe, expect, it } from 'vitest';
import { canonicalEventSchema, usageEntrySchema, usageOf } from './schema';

/** Evento do exemplo da spec (ARCHITECTURE.md secao 3.1), usado como base valida. */
function validEvent(): Record<string, unknown> {
  return {
    event_id: 'evt_9f2a',
    type: 'run.finished',
    ts: '2026-07-27T14:03:11.220Z',
    agent: { key: 'sdr-inbound', name: 'SDR Inbound', platform: 'n8n' },
    run: {
      id: 'exec_88213',
      parent_id: null,
      status: 'success',
      started_at: '2026-07-27T14:03:02.100Z',
      duration_ms: 9120,
      channel: 'whatsapp',
      end_user_ref: 'hash_5f3c9a',
    },
    usage: [
      {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        tokens_in: 2140,
        tokens_out: 380,
        tokens_cached: 1024,
      },
    ],
    steps: [
      { type: 'tool', name: 'consulta_crm', duration_ms: 410, status: 'ok' },
      { type: 'llm', name: 'qualificacao_bant', model: 'gpt-4.1-mini', duration_ms: 2200 },
    ],
    business: { lead_qualificado: true, score_bant: 78, reuniao_agendada: false },
    payload: { input: 'oi', output: 'ola' },
    tags: ['producao', 'campanha-julho'],
  };
}

describe('canonicalEventSchema, evento valido', () => {
  it('aceita o exemplo completo da spec', () => {
    const parsed = canonicalEventSchema.safeParse(validEvent());

    expect(parsed.success).toBe(true);
  });

  it.each([
    ['run.started', { run: { id: 'r1', started_at: '2026-07-27T14:03:02.100Z' } }],
    ['run.finished', { run: { id: 'r1', status: 'success' } }],
    ['run.failed', { run: { id: 'r1', status: 'error' }, error: { code: 'E_TIMEOUT' } }],
    ['step.completed', { run: { id: 'r1' }, step: { type: 'tool', name: 'consulta_crm' } }],
    ['metric.custom', { business: { leads: 3 } }],
    ['agent.heartbeat', {}],
  ])('aceita o tipo %s', (type, extra) => {
    const parsed = canonicalEventSchema.safeParse({
      event_id: 'evt_1',
      type,
      ts: '2026-07-27T14:03:11.220Z',
      agent: { key: 'sdr-inbound', platform: 'n8n' },
      ...extra,
    });

    expect(parsed.success).toBe(true);
  });
});

describe('canonicalEventSchema, evento com campo faltando ou invalido', () => {
  const cases: ReadonlyArray<{
    readonly nome: string;
    readonly mutar: (event: Record<string, unknown>) => void;
    readonly caminho: string;
  }> = [
    { nome: 'sem event_id', mutar: (e) => delete e['event_id'], caminho: 'event_id' },
    { nome: 'sem ts', mutar: (e) => delete e['ts'], caminho: 'ts' },
    { nome: 'sem agent', mutar: (e) => delete e['agent'], caminho: 'agent' },
    { nome: 'sem run em run.finished', mutar: (e) => delete e['run'], caminho: 'run' },
    {
      nome: 'agent.key com maiuscula',
      mutar: (e) => {
        e['agent'] = { key: 'SDR-Inbound', platform: 'n8n' };
      },
      caminho: 'agent.key',
    },
    {
      nome: 'plataforma desconhecida',
      mutar: (e) => {
        e['agent'] = { key: 'sdr-inbound', platform: 'zapier' };
      },
      caminho: 'agent.platform',
    },
    {
      nome: 'status de run invalido',
      mutar: (e) => {
        e['run'] = { id: 'exec_1', status: 'finalizado' };
      },
      caminho: 'run.status',
    },
    {
      nome: 'ts sem fuso',
      mutar: (e) => {
        e['ts'] = '2026-07-27 14:03:11';
      },
      caminho: 'ts',
    },
    {
      nome: 'custo como numero em vez de string decimal',
      mutar: (e) => {
        e['usage'] = [{ provider: 'openai', model: 'gpt-4.1-mini', cost_usd: 0.42 }];
      },
      caminho: 'usage.0.cost_usd',
    },
  ];

  for (const { nome, mutar, caminho } of cases) {
    it(`rejeita: ${nome}`, () => {
      const event = validEvent();
      mutar(event);

      const parsed = canonicalEventSchema.safeParse(event);

      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues.some((issue) => issue.path.join('.') === caminho)).toBe(true);
      }
    });
  }

  it('rejeita tipo de evento desconhecido', () => {
    const event = { ...validEvent(), type: 'run.paused' };

    expect(canonicalEventSchema.safeParse(event).success).toBe(false);
  });
});

describe('usageEntrySchema', () => {
  it('preenche contadores ausentes com zero', () => {
    const parsed = usageEntrySchema.parse({ provider: 'openai', model: 'gpt-4.1-mini' });

    expect(parsed).toMatchObject({ tokens_in: 0, tokens_out: 0, tokens_cached: 0 });
  });

  it('rejeita cache maior que a entrada, ja que cache e subconjunto', () => {
    const parsed = usageEntrySchema.safeParse({
      provider: 'openai',
      model: 'gpt-4.1-mini',
      tokens_in: 100,
      tokens_cached: 101,
    });

    expect(parsed.success).toBe(false);
  });

  it('aceita cache igual a entrada', () => {
    const parsed = usageEntrySchema.safeParse({
      provider: 'openai',
      model: 'gpt-4.1-mini',
      tokens_in: 100,
      tokens_cached: 100,
    });

    expect(parsed.success).toBe(true);
  });
});

describe('usageOf', () => {
  it('devolve o usage do evento quando ele existe', () => {
    const event = canonicalEventSchema.parse(validEvent());

    expect(usageOf(event)).toHaveLength(1);
  });

  it('devolve lista vazia em evento sem usage', () => {
    const event = canonicalEventSchema.parse({
      event_id: 'evt_1',
      type: 'agent.heartbeat',
      ts: '2026-07-27T14:03:11.220Z',
      agent: { key: 'sdr-inbound', platform: 'n8n' },
    });

    expect(usageOf(event)).toEqual([]);
  });
});
