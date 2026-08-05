import { describe, expect, it } from 'vitest';
import { N8N_POLL_INTERVAL_MS, N8N_POLL_JOB_NAME } from './n8n-poll';
import { MAINTENANCE_CONCURRENCY, SCHEDULED_JOBS } from './schedule';

describe('agendamento das tarefas periodicas', () => {
  it('agenda o poll do n8n', () => {
    expect(SCHEDULED_JOBS).toEqual([
      {
        key: `${N8N_POLL_JOB_NAME}-scheduler`,
        jobName: N8N_POLL_JOB_NAME,
        everyMs: N8N_POLL_INTERVAL_MS,
      },
    ]);
  });

  it('usa chave estavel por job, senao cada deploy criaria um agendamento novo', () => {
    const chaves = SCHEDULED_JOBS.map((job) => job.key);

    expect(new Set(chaves).size).toBe(chaves.length);
    expect(chaves.every((chave) => chave.trim().length > 0)).toBe(true);
  });

  it('mantem o intervalo em minutos, nao em segundos', () => {
    // Um valor pequeno demais viraria uma varredura por segundo em todas as instancias
    // dos clientes, que e o tipo de erro que so aparece na conta de rede do cliente.
    expect(SCHEDULED_JOBS.every((job) => job.everyMs >= 60_000)).toBe(true);
  });

  it('roda manutencao em serie, para uma passada nao atropelar a seguinte', () => {
    expect(MAINTENANCE_CONCURRENCY).toBe(1);
  });
});
