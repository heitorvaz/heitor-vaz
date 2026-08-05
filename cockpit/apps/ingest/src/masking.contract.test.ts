import { afterAll, describe, expect, it } from 'vitest';
import type { QueueJob } from './deps';
import { canonicalEvent, createHarness, databaseReady, type Harness } from './testing/harness';

/**
 * Contrato do mascaramento por tenant (ARCHITECTURE.md secao 8).
 *
 * O que esta suite prova nao e a funcao de mascarar, que ja tem teste proprio em
 * `packages/core`, e sim onde ela e aplicada: o job publicado na fila. Se o modo do
 * tenant nao valesse antes do publish, o dado pessoal cru ficaria em transito no Redis
 * ate o worker pegar.
 */

const temBanco = await databaseReady();
const suite = temBanco ? describe : describe.skip;

const CPF = '111.444.777-35';
const EMAIL = 'joao.silva@empresa.com.br';
const TELEFONE = '+55 11 98888-7777';

const CPF_MASCARADO = '***.***.777-35';
const EMAIL_MASCARADO = 'j***@empresa.com.br';
const TELEFONE_MASCARADO = '+55 (11) *****-7777';

const abertos: Harness[] = [];

afterAll(async () => {
  await Promise.all(abertos.map((harness) => harness.close()));
});

async function comModo(modo: string | number): Promise<Harness> {
  const harness = await createHarness({ settings: { payload_mode: modo } });

  abertos.push(harness);

  return harness;
}

/**
 * O bloco `payload` do evento canonico so tem `input` e `output`, ambos livres. O dado
 * pessoal vai nos dois, e aninhado dentro do `output`, para o teste cobrir tambem a
 * descida em objeto.
 */
function eventoComPii(): Record<string, unknown> {
  return {
    ...canonicalEvent(),
    payload: {
      input: `Meu CPF e ${CPF} e meu e-mail e ${EMAIL}`,
      output: { contato: { telefone: TELEFONE, nome: 'Joao' }, tentativas: 3, trace_id: 'abc-123' },
    },
  };
}

/**
 * Dado pessoal fora do `payload`, nos campos que o worker grava em coluna do Postgres.
 *
 * Eles nao passam por object storage, entao e aqui, antes do publish, que o modo do
 * tenant precisa alcanca-los (ARCHITECTURE.md secao 8).
 */
function eventoComPiiForaDoPayload(): Record<string, unknown> {
  return {
    ...canonicalEvent({ type: 'run.failed' }),
    error: { code: 'CRM_TIMEOUT', message: `Nao consegui responder ${EMAIL}` },
    metadata: { contato: { telefone: TELEFONE } },
    business: { lead: `lead de ${EMAIL}`, score_bant: 78 },
    tags: ['producao', `titular-${CPF}`],
    steps: [{ type: 'tool', name: `consulta-crm ${CPF}` }],
  };
}

/** Ultimo job publicado. Cada teste posta um evento so. */
function ultimoJob(harness: Harness): QueueJob {
  return harness.queue.published[harness.queue.published.length - 1]!;
}

function eventoDoJob(harness: Harness): Record<string, unknown> {
  return ultimoJob(harness).event as Record<string, unknown>;
}

/** O evento sem o bloco `payload`, para comparar o resto. */
function semPayload(evento: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(evento).filter(([chave]) => chave !== 'payload'));
}

/**
 * Telemetria estrutural: os campos que nenhum modo pode alterar, porque o worker precisa
 * deles exatos para precificar, particionar e persistir.
 */
function estrutura(evento: Record<string, unknown>): Record<string, unknown> {
  const campos = ['event_id', 'type', 'ts', 'agent', 'run', 'usage'];

  return Object.fromEntries(Object.entries(evento).filter(([chave]) => campos.includes(chave)));
}

suite('modo full', () => {
  it('publica o evento inteiro, sem tocar no payload', async () => {
    const harness = await comModo('full');
    const evento = eventoComPii();

    expect((await harness.post(evento)).status).toBe(202);

    expect(eventoDoJob(harness)).toEqual(evento);
  });

  it('mantem cru tambem o que vai para coluna', async () => {
    const harness = await comModo('full');
    const evento = eventoComPiiForaDoPayload();

    expect((await harness.post(evento)).status).toBe(202);

    expect(eventoDoJob(harness)).toEqual(evento);
  });
});

suite('modo masked', () => {
  it('mascara CPF, e-mail e telefone dentro do payload', async () => {
    const harness = await comModo('masked');
    const evento = eventoComPii();

    expect((await harness.post(evento)).status).toBe(202);

    expect(eventoDoJob(harness)['payload']).toEqual({
      input: `Meu CPF e ${CPF_MASCARADO} e meu e-mail e ${EMAIL_MASCARADO}`,
      output: {
        contato: { telefone: TELEFONE_MASCARADO, nome: 'Joao' },
        // Estrutura e dado tecnico atravessam intactos: mascarar nao pode inutilizar o
        // payload para quem depois vai ler o run detail.
        tentativas: 3,
        trace_id: 'abc-123',
      },
    });
  });

  it('nao altera a telemetria estrutural do evento', async () => {
    const harness = await comModo('masked');
    const evento = eventoComPii();

    await harness.post(evento);

    expect(semPayload(eventoDoJob(harness))).toEqual(semPayload(evento));
  });

  it('mascara tambem error, metadata, business, tags e nome de passo', async () => {
    const harness = await comModo('masked');
    const evento = eventoComPiiForaDoPayload();

    expect((await harness.post(evento)).status).toBe(202);

    const publicado = eventoDoJob(harness);

    expect(publicado['error']).toEqual({
      code: 'CRM_TIMEOUT',
      message: `Nao consegui responder ${EMAIL_MASCARADO}`,
    });
    expect(publicado['metadata']).toEqual({ contato: { telefone: TELEFONE_MASCARADO } });
    expect(publicado['business']).toEqual({
      lead: `lead de ${EMAIL_MASCARADO}`,
      score_bant: 78,
    });
    expect(publicado['tags']).toEqual(['producao', `titular-${CPF_MASCARADO}`]);
    expect(publicado['steps']).toEqual([{ type: 'tool', name: `consulta-crm ${CPF_MASCARADO}` }]);
    expect(estrutura(publicado)).toEqual(estrutura(evento));
  });

  it('o dado cru nao chega a fila em nenhuma forma', async () => {
    const harness = await comModo('masked');

    await harness.post(eventoComPii());
    await harness.post(eventoComPiiForaDoPayload());

    const serializado = JSON.stringify(harness.queue.published);

    expect(serializado).not.toContain(CPF);
    expect(serializado).not.toContain('11144477735');
    expect(serializado).not.toContain(EMAIL);
    expect(serializado).not.toContain('98888-7777');
  });
});

suite('modo none', () => {
  it('remove o bloco payload do job por completo', async () => {
    const harness = await comModo('none');
    const evento = eventoComPii();

    expect((await harness.post(evento)).status).toBe(202);

    const publicado = eventoDoJob(harness);

    // Ausencia da chave, nao objeto vazio: o worker precisa distinguir "nao ha o que
    // subir" de "payload perdido no caminho".
    expect('payload' in publicado).toBe(false);
    expect(publicado).toEqual(semPayload(evento));
  });

  it('mascara o que vai para coluna, porque descartar esvaziaria a telemetria', async () => {
    // A diferenca entre `none` e `masked` e o payload, que aqui nao e persistido em lugar
    // nenhum. `error.message`, `metadata`, `business`, `tags` e nome de passo nao tem
    // outro destino a nao ser a coluna, entao o modo `none` os mascara em vez de
    // descarta-los.
    const harness = await comModo('none');
    const evento = eventoComPiiForaDoPayload();

    expect((await harness.post(evento)).status).toBe(202);

    const publicado = eventoDoJob(harness);

    expect(publicado['error']).toEqual({
      code: 'CRM_TIMEOUT',
      message: `Nao consegui responder ${EMAIL_MASCARADO}`,
    });
    expect(publicado['metadata']).toEqual({ contato: { telefone: TELEFONE_MASCARADO } });
    expect(publicado['business']).toEqual({ lead: `lead de ${EMAIL_MASCARADO}`, score_bant: 78 });
    expect(publicado['tags']).toEqual(['producao', `titular-${CPF_MASCARADO}`]);
    expect(publicado['steps']).toEqual([{ type: 'tool', name: `consulta-crm ${CPF_MASCARADO}` }]);
  });

  it('o evento continua sendo aceito e registrado para idempotencia', async () => {
    const harness = await comModo('none');
    const evento = eventoComPii();

    expect((await harness.post(evento)).status).toBe(202);

    const linhas = await harness.sql<{ total: string }[]>`
      SELECT count(*)::text AS total FROM events_raw
      WHERE connection_id = ${harness.connectionId}
        AND external_event_id = ${evento['event_id'] as string}
    `;

    expect(linhas[0]?.total).toBe('1');
  });
});

suite('modo ausente ou invalido', () => {
  it('tenant sem payload_mode configurado cai em masked', async () => {
    const harness = await createHarness();

    abertos.push(harness);

    await harness.post(eventoComPii());

    expect(eventoDoJob(harness)['payload']).toMatchObject({
      input: `Meu CPF e ${CPF_MASCARADO} e meu e-mail e ${EMAIL_MASCARADO}`,
    });
  });

  it.each([['sim'], ['MASKED'], [42]])(
    'valor %s em settings.payload_mode cai em masked',
    async (valor) => {
      const harness = await comModo(valor);

      await harness.post(eventoComPii());

      expect(eventoDoJob(harness)['payload']).toMatchObject({
        input: `Meu CPF e ${CPF_MASCARADO} e meu e-mail e ${EMAIL_MASCARADO}`,
      });
    },
  );
});

suite('cache do modo', () => {
  it('mudar o modo no banco passa a valer quando a entrada sai do cache', async () => {
    const harness = await comModo('full');

    await harness.post(eventoComPii());
    expect((eventoDoJob(harness)['payload'] as { input: string }).input).toContain(CPF);

    await harness.sql`
      UPDATE tenants SET settings = jsonb_set(settings, '{payload_mode}', '"none"')
      WHERE id = ${harness.tenantId}
    `;

    // Enquanto a entrada e valida, o modo antigo continua valendo. E o preco conhecido
    // do cache, e o TTL curto e o que limita a janela.
    await harness.post(eventoComPii());
    expect('payload' in eventoDoJob(harness)).toBe(true);

    // `clear` encurta o TTL para zero, que e o mesmo efeito da expiracao.
    harness.deps.payloadModeCache.clear();

    await harness.post(eventoComPii());
    expect('payload' in eventoDoJob(harness)).toBe(false);
  });
});
