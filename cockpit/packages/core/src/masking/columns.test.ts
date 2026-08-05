import { describe, expect, it } from 'vitest';
import { maskEventColumns, type PayloadMode } from './index';

/**
 * Mascaramento dos campos que viram coluna do Postgres (ARCHITECTURE.md secao 8).
 *
 * O que esta suite prova e a semantica aprovada dos tres modos: `none` e `masked`
 * mascaram estes campos, `full` os mantem crus. Onde a funcao e aplicada e assunto das
 * suites do ingest e do worker.
 */

const CPF = '111.444.777-35';
const EMAIL = 'joao.silva@empresa.com.br';
const TELEFONE = '+55 11 98888-7777';

const CPF_MASCARADO = '***.***.777-35';
const EMAIL_MASCARADO = 'j***@empresa.com.br';
const TELEFONE_MASCARADO = '+55 (11) *****-7777';

function eventoRunFailed(): Record<string, unknown> {
  return {
    event_id: 'evt-1',
    ts: '2026-07-27T14:03:11.220Z',
    type: 'run.failed',
    agent: { key: 'sdr-inbound', platform: 'n8n' },
    run: { id: 'exec-1', status: 'error', end_user_ref: 'hash_5f3c9a', channel: 'whatsapp' },
    error: { code: 'CRM_TIMEOUT', message: `Falhou para ${EMAIL}` },
    metadata: { contato: { telefone: TELEFONE }, tentativas: 3 },
    business: { lead: `lead de ${EMAIL}`, score_bant: 78, convertido: false, origem: null },
    tags: ['producao', `titular-${CPF}`],
    steps: [
      { type: 'tool', name: `consulta-crm ${CPF}`, metadata: { titular: EMAIL } },
      { type: 'llm', name: 'qualificacao', model: 'gpt-4.1-mini' },
    ],
    payload: { input: `CPF ${CPF}` },
  };
}

describe.each([['none' as const], ['masked' as const]])('modo %s', (modo: PayloadMode) => {
  it('mascara error.message, metadata, business, tags e o nome de cada passo', () => {
    const masked = maskEventColumns(eventoRunFailed(), modo);

    expect(masked['error']).toEqual({
      // O codigo do erro e identificador tecnico e continua servindo para agrupar falha.
      code: 'CRM_TIMEOUT',
      message: `Falhou para ${EMAIL_MASCARADO}`,
    });
    expect(masked['metadata']).toEqual({
      contato: { telefone: TELEFONE_MASCARADO },
      tentativas: 3,
    });
    expect(masked['business']).toEqual({
      lead: `lead de ${EMAIL_MASCARADO}`,
      score_bant: 78,
      convertido: false,
      origem: null,
    });
    expect(masked['tags']).toEqual(['producao', `titular-${CPF_MASCARADO}`]);
    expect(masked['steps']).toEqual([
      {
        type: 'tool',
        name: `consulta-crm ${CPF_MASCARADO}`,
        metadata: { titular: EMAIL_MASCARADO },
      },
      { type: 'llm', name: 'qualificacao', model: 'gpt-4.1-mini' },
    ]);
  });

  it('nao toca na telemetria estrutural nem no bloco payload', () => {
    const original = eventoRunFailed();
    const masked = maskEventColumns(original, modo);

    // `payload` tem tratamento proprio (`applyPayloadMode`), porque ele vai para object
    // storage e no modo `none` simplesmente nao e persistido.
    expect(masked['payload']).toEqual(original['payload']);

    for (const campo of ['event_id', 'ts', 'type', 'agent']) {
      expect(masked[campo]).toEqual(original[campo]);
    }

    // `end_user_ref` ja chega pseudonimizado da origem e e a chave do pedido de exclusao
    // por titular: mascarar quebraria o atendimento ao titular.
    expect(masked['run']).toEqual(original['run']);
  });

  it('mascara o passo unico de step.completed', () => {
    const masked = maskEventColumns(
      {
        event_id: 'evt-2',
        type: 'step.completed',
        step: { type: 'tool', name: `envio para ${EMAIL}` },
      },
      modo,
    );

    expect(masked['step']).toEqual({ type: 'tool', name: `envio para ${EMAIL_MASCARADO}` });
  });

  it('mascarar duas vezes da o mesmo resultado que mascarar uma', () => {
    // O ingest mascara antes de publicar na fila e o worker mascara de novo antes de
    // persistir. Sem esta garantia, o texto se degradaria a cada passada.
    const umaVez = maskEventColumns(eventoRunFailed(), modo);
    const duasVezes = maskEventColumns(umaVez, modo);

    expect(duasVezes).toEqual(umaVez);
  });

  it('evento sem os campos opcionais atravessa sem ganhar chave nenhuma', () => {
    const heartbeat = { event_id: 'evt-3', type: 'agent.heartbeat', agent: { key: 'sdr' } };

    expect(maskEventColumns(heartbeat, modo)).toEqual(heartbeat);
  });

  it.each([[null], [undefined], ['texto'], [42], [['lista']]])(
    'valor %s que nao e objeto volta como veio',
    (valor: unknown) => {
      expect(maskEventColumns(valor, modo)).toEqual(valor);
    },
  );
});

describe('modo full', () => {
  it('mantem cru tudo que vai para coluna, que e a escolha explicita do tenant', () => {
    const original = eventoRunFailed();

    expect(maskEventColumns(original, 'full')).toBe(original);
  });
});
