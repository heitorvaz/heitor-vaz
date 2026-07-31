import { describe, expect, it } from 'vitest';
import { InvalidJobError, PipelineFatalError } from './errors';
import { jobIdentity, parseIngestJob } from './job';
import { describeFailure, isFatalFailure, shouldRecordFailure } from './failure';
import { usageOfEvent } from './run';

const JOB = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  connectionId: '22222222-2222-4222-8222-222222222222',
  eventRawId: '33333333-3333-4333-8333-333333333333',
  event: {
    event_id: 'evt-1',
    ts: '2026-07-20T12:00:00.000Z',
    type: 'run.finished',
    agent: { key: 'sdr-inbound', platform: 'n8n' },
    run: { id: 'run-1' },
  },
};

describe('parseIngestJob', () => {
  it('aceita o job que o ingest publica e aplica os defaults do schema canonico', () => {
    const job = parseIngestJob({
      ...JOB,
      event: {
        ...JOB.event,
        usage: [{ provider: 'openai', model: 'gpt-4o', tokens_in: 10 }],
      },
    });

    expect(job.tenantId).toBe(JOB.tenantId);
    expect(job.event.type).toBe('run.finished');
    expect(usageOfEvent(job.event)).toEqual([
      { provider: 'openai', model: 'gpt-4o', tokens_in: 10, tokens_out: 0, tokens_cached: 0 },
    ]);
  });

  it('recusa job sem identidade de tenant', () => {
    expect(() => parseIngestJob({ ...JOB, tenantId: undefined })).toThrow(InvalidJobError);
  });

  it('recusa job que nao e objeto', () => {
    expect(() => parseIngestJob('nada disso')).toThrow(/nao e um objeto/);
    expect(() => parseIngestJob(null)).toThrow(/nao e um objeto/);
  });

  it('recusa evento que nao e canonico, dizendo qual campo quebrou', () => {
    expect(() => parseIngestJob({ ...JOB, event: { ...JOB.event, type: 'run.exploded' } })).toThrow(
      /nao e canonico/,
    );
  });

  it('falha de formato e fatal: nenhuma retentativa muda o resultado', () => {
    try {
      parseIngestJob({});
      expect.unreachable('deveria ter lancado');
    } catch (error) {
      expect(error).toBeInstanceOf(PipelineFatalError);
    }
  });
});

describe('jobIdentity', () => {
  it('extrai tenant e evento mesmo de job com evento invalido', () => {
    expect(jobIdentity({ ...JOB, event: { lixo: true } })).toEqual({
      tenantId: JOB.tenantId,
      eventRawId: JOB.eventRawId,
    });
  });

  it('devolve null quando nao ha onde gravar o erro', () => {
    expect(jobIdentity({ tenantId: JOB.tenantId })).toBeNull();
    expect(jobIdentity(42)).toBeNull();
  });
});

describe('shouldRecordFailure', () => {
  it('nao grava enquanto ainda houver tentativa pela frente', () => {
    expect(
      shouldRecordFailure({ attemptsMade: 2, maxAttempts: 5, error: new Error('rede caiu') }),
    ).toBe(false);
  });

  it('grava quando as tentativas acabaram', () => {
    expect(
      shouldRecordFailure({ attemptsMade: 5, maxAttempts: 5, error: new Error('rede caiu') }),
    ).toBe(true);
  });

  it('grava na primeira falha fatal, sem esperar o backoff', () => {
    expect(
      shouldRecordFailure({
        attemptsMade: 1,
        maxAttempts: 5,
        error: new InvalidJobError('job torto'),
      }),
    ).toBe(true);
  });

  it('reconhece o erro fatal pelo nome, porque ele atravessa a fronteira do BullMQ', () => {
    const reconstruido = new Error('job torto');
    reconstruido.name = 'UnrecoverableError';

    expect(isFatalFailure(reconstruido)).toBe(true);
  });
});

describe('describeFailure', () => {
  it('mantem nome e mensagem, sem stack', () => {
    expect(describeFailure(new InvalidJobError('job torto'))).toBe('InvalidJobError: job torto');
  });

  it('trata o que nao e Error sem quebrar', () => {
    expect(describeFailure('pane')).toBe('Falha desconhecida: pane');
  });

  it('trunca mensagem gigante para nao entupir a coluna', () => {
    const mensagem = describeFailure(new Error('x'.repeat(5_000)));

    expect(mensagem.length).toBe(2_000);
    expect(mensagem.endsWith('...')).toBe(true);
  });
});
