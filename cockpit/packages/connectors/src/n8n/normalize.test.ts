import { describe, expect, it } from 'vitest';
import { usageOf, type CanonicalEvent } from '@cockpit/core';
import executionRunning from './fixtures/execution-running.json';
import executionsPage1 from './fixtures/executions-page-1.json';
import executionsPage2 from './fixtures/executions-page-2.json';
import { n8nAgentKey } from './agent-key';
import {
  n8nEventId,
  normalizeN8nExecutions,
  runStatusOf,
  spanTypeOf,
  toCanonicalEvent,
} from './normalize';

function eventos(raw: unknown): CanonicalEvent[] {
  return normalizeN8nExecutions(raw).flatMap((result) => (result.ok ? [result.event] : []));
}

describe('normalizeN8nExecutions com a fixture da pagina 1', () => {
  const [concluida, comFalha] = eventos(executionsPage1);

  it('produz um evento por execucao do envelope', () => {
    expect(eventos(executionsPage1)).toHaveLength(2);
  });

  it('mapeia a execucao concluida para run.finished', () => {
    expect(concluida).toMatchObject({
      type: 'run.finished',
      ts: '2026-07-27T14:03:11.220Z',
      agent: { key: n8nAgentKey('vXhLstVdSVQ4bDdI'), name: 'SDR Inbound', platform: 'n8n' },
      run: {
        id: '10021',
        status: 'success',
        started_at: '2026-07-27T14:03:02.100Z',
        ended_at: '2026-07-27T14:03:11.220Z',
        duration_ms: 9120,
        channel: 'webhook',
      },
    });
  });

  it('nao produz usage, porque o n8n nao expoe consumo de token', () => {
    expect(usageOf(concluida!)).toEqual([]);
  });

  it('marca no metadata que a ausencia de custo e do connector', () => {
    expect(concluida?.metadata).toMatchObject({
      n8n_workflow_id: 'vXhLstVdSVQ4bDdI',
      n8n_execution_id: '10021',
      n8n_cost: 'unpriced_no_token_usage',
    });
  });

  it('traz customData como bloco business', () => {
    expect(concluida).toMatchObject({
      business: { lead_qualificado: 'true', score_bant: '78' },
    });
  });

  it('monta a waterfall na ordem de startTime, classificando pelo tipo do no', () => {
    const passos = 'steps' in concluida! ? (concluida.steps ?? []) : [];

    expect(passos.map((passo) => [passo.name, passo.type, passo.seq])).toEqual([
      ['Webhook', 'http', 0],
      ['Consulta CRM', 'http', 1],
      ['Qualificacao BANT', 'llm', 2],
      ['Responder', 'http', 3],
    ]);
    expect(passos[2]).toMatchObject({
      started_at: '2026-07-27T14:03:03.010Z',
      duration_ms: 2200,
      status: 'success',
    });
  });

  it('leva entrada do primeiro no e saida do lastNodeExecuted para o payload', () => {
    const payload = 'payload' in concluida! ? concluida.payload : undefined;

    expect(payload?.input).toEqual([
      {
        headers: { 'content-type': 'application/json' },
        body: { telefone: '+55 11 98888-7777', mensagem: 'Quero falar com um consultor' },
      },
    ]);
    expect(payload?.output).toEqual([{ resposta: 'Agendei uma conversa para amanha as 10h.' }]);
  });

  it('mapeia a execucao com erro para run.failed, apontando o no culpado', () => {
    expect(comFalha).toMatchObject({
      type: 'run.failed',
      run: { id: '10020', status: 'error' },
      error: {
        code: 'NodeApiError:Consulta CRM',
        message: 'Bad request - please check your parameters',
      },
    });
  });

  it('usa o mesmo agente das duas execucoes do mesmo workflow', () => {
    expect(comFalha?.agent.key).toBe(concluida?.agent.key);
  });
});

describe('normalizeN8nExecutions com a fixture da pagina 2', () => {
  const [evento] = eventos(executionsPage2);

  it('desembrulha data quando ela chega como string JSON', () => {
    const passos = evento !== undefined && 'steps' in evento ? (evento.steps ?? []) : [];

    expect(passos.map((passo) => passo.name)).toEqual([
      "When clicking 'Execute workflow'",
      'Resumo diario',
    ]);
  });

  it('cai no tipo generico quando a resposta nao traz a definicao do workflow', () => {
    const passos = evento !== undefined && 'steps' in evento ? (evento.steps ?? []) : [];

    expect(passos.every((passo) => passo.type === 'tool')).toBe(true);
  });

  it('deixa o agente sem nome em vez de inventar um', () => {
    expect(evento?.agent.name).toBeUndefined();
    expect(evento?.agent.key).toBe(n8nAgentKey('Kq7Zt3NmPr1XbC9d'));
  });
});

describe('normalizeN8nExecutions com execucao em andamento', () => {
  const [evento] = eventos(executionRunning);

  it('vira run.started, e nao run.finished', () => {
    expect(evento).toMatchObject({ type: 'run.started', run: { status: 'running' } });
  });

  it('nao produz passo a partir de runData parcial', () => {
    expect(evento !== undefined && 'steps' in evento ? evento.steps : undefined).toBeUndefined();
  });

  it('usa startedAt como ts, porque nao ha stoppedAt', () => {
    expect(evento?.ts).toBe('2026-07-27T14:04:40.000Z');
  });
});

describe('identidade do evento', () => {
  it('e estavel para a mesma execucao lida duas vezes', () => {
    const primeira = eventos(executionsPage1)[0];
    const segunda = eventos(executionsPage1)[0];

    expect(primeira?.event_id).toBe(segunda?.event_id);
  });

  it('muda quando a execucao sai de em andamento para concluida', () => {
    const emAndamento = n8nEventId('10022', 'running', null);
    const concluida = n8nEventId('10022', 'success', '2026-07-27T14:05:00.000Z');

    expect(emAndamento).not.toBe(concluida);
  });

  it('cabe no limite de 200 caracteres do schema canonico', () => {
    expect(n8nEventId('9'.repeat(400), 'success', '2026-07-27T14:05:00.000Z').length).toBe(200);
  });
});

describe('runStatusOf sem o campo status', () => {
  it('deduz sucesso de stoppedAt sem erro', () => {
    expect(runStatusOf({ id: 1, finished: true, stoppedAt: '2026-07-27T14:00:00.000Z' })).toBe(
      'success',
    );
  });

  it('deduz em andamento de stoppedAt nulo', () => {
    expect(runStatusOf({ id: 1, finished: false, stoppedAt: null })).toBe('running');
  });

  it('deduz erro da presenca de resultData.error', () => {
    expect(
      runStatusOf({
        id: 1,
        finished: false,
        stoppedAt: '2026-07-27T14:00:00.000Z',
        data: { resultData: { error: { message: 'estourou' } } },
      }),
    ).toBe('error');
  });

  it('deduz cancelamento de execucao parada sem erro e nao concluida', () => {
    expect(
      runStatusOf({
        id: 1,
        finished: false,
        stoppedAt: '2026-07-27T14:00:00.000Z',
        data: { resultData: { runData: {} } },
      }),
    ).toBe('cancelled');
  });

  it('mapeia crashed para error e canceled para cancelled', () => {
    expect(runStatusOf({ id: 1, status: 'crashed' })).toBe('error');
    expect(runStatusOf({ id: 1, status: 'canceled' })).toBe('cancelled');
  });
});

describe('recusa explicita', () => {
  it('recusa execucao sem workflowId em vez de atribuir a um agente qualquer', () => {
    const [resultado] = normalizeN8nExecutions([
      { id: 1, startedAt: '2026-07-27T14:00:00.000Z', stoppedAt: '2026-07-27T14:00:01.000Z' },
    ]);

    expect(resultado?.ok).toBe(false);
  });

  it('recusa execucao sem startedAt, porque nao ha instante de particao', () => {
    expect(toCanonicalEvent({ id: 1, workflowId: 'abc' })).toBeNull();
  });
});

describe('spanTypeOf', () => {
  it.each([
    ['n8n-nodes-base.httpRequest', 'http'],
    ['n8n-nodes-base.webhook', 'http'],
    ['@n8n/n8n-nodes-langchain.lmChatOpenAi', 'llm'],
    ['@n8n/n8n-nodes-langchain.agent', 'agent'],
    ['@n8n/n8n-nodes-langchain.vectorStoreSupabase', 'retrieval'],
    ['n8n-nodes-base.if', 'decision'],
    ['n8n-nodes-base.wait', 'human'],
    ['n8n-nodes-base.set', 'tool'],
  ])('classifica %s como %s', (tipo, esperado) => {
    expect(spanTypeOf(tipo)).toBe(esperado);
  });

  it('usa o tipo generico quando o no e desconhecido', () => {
    expect(spanTypeOf(undefined)).toBe('tool');
  });
});
