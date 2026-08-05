import { describe, expect, it } from 'vitest';
import type { CanonicalEvent } from '@cockpit/core';
import type { N8nClient, N8nListRequest } from './client';
import type { N8nExecutionList } from './api';
import { OVERLAP_MS, n8nPullConfigSchema, type N8nPullCursor } from './cursor';
import { pollN8nExecutions, type N8nPollPage } from './poll';

/**
 * Teste da caminhada paginada, sem rede.
 *
 * A instancia e um duble que responde paginas montadas por id decrescente, que e a
 * ordem real da API. Nada aqui e dublado no meio do connector: o normalizer, o cursor e
 * a fronteira sao os de producao.
 */

const AGORA = new Date('2026-07-27T15:00:00.000Z');

/** Id da execucao de origem. Nem todo evento canonico tem `run`, entao a leitura e guardada. */
function idDoRun(evento: CanonicalEvent): string {
  return 'run' in evento && evento.run !== undefined ? evento.run.id : '';
}

function inicioDoRun(evento: CanonicalEvent): string {
  return 'run' in evento && evento.run !== undefined ? (evento.run.started_at ?? '') : '';
}

interface Pagina {
  readonly ids: readonly number[];
  readonly nextCursor: string | null;
}

function execucao(id: number, startedAt: string): unknown {
  return {
    id,
    workflowId: 'vXhLstVdSVQ4bDdI',
    status: 'success',
    finished: true,
    mode: 'trigger',
    startedAt,
    stoppedAt: new Date(Date.parse(startedAt) + 1_000).toISOString(),
    data: { resultData: { runData: {}, lastNodeExecuted: 'Fim' } },
  };
}

/** Instancia falsa: paginas fixas, indexadas pelo cursor que aponta para cada uma. */
function instancia(
  paginas: readonly Pagina[],
  inicios: ReadonlyMap<number, string>,
  falhas: ReadonlySet<number> = new Set(),
): N8nClient & { readonly pedidos: N8nListRequest[] } {
  const pedidos: N8nListRequest[] = [];
  const porCursor = new Map<string | null, number>([[null, 0]]);

  paginas.forEach((pagina, indice) => {
    if (pagina.nextCursor !== null) {
      porCursor.set(pagina.nextCursor, indice + 1);
    }
  });

  return {
    pedidos,
    listExecutions(request: N8nListRequest): Promise<N8nExecutionList> {
      pedidos.push(request);

      const indice = porCursor.get(request.cursor ?? null);

      if (indice === undefined) {
        return Promise.reject(new Error(`cursor desconhecido: ${String(request.cursor)}`));
      }

      if (falhas.has(indice)) {
        return Promise.reject(new Error('instancia caiu no meio da caminhada'));
      }

      const pagina = paginas[indice]!;

      return Promise.resolve({
        data: pagina.ids.map((id) => execucao(id, inicios.get(id)!)),
        nextCursor: pagina.nextCursor,
      } as N8nExecutionList);
    },
  };
}

function configurar(cursor: Partial<N8nPullCursor> = {}, extras: Record<string, unknown> = {}) {
  return n8nPullConfigSchema.parse({
    base_url: 'https://n8n.cliente.test',
    page_size: 2,
    max_pages: 10,
    ...extras,
    cursor: { started_after: null, pending_cursor: null, high_water_mark: null, ...cursor },
  });
}

async function caminhar(
  cliente: N8nClient,
  config: ReturnType<typeof configurar>,
): Promise<{ paginas: N8nPollPage[]; eventos: CanonicalEvent[] }> {
  const paginas: N8nPollPage[] = [];
  const eventos: CanonicalEvent[] = [];

  for await (const pagina of pollN8nExecutions({ client: cliente, config, now: AGORA })) {
    paginas.push(pagina);
    eventos.push(...pagina.events);
  }

  return { paginas, eventos };
}

const INICIOS = new Map<number, string>([
  [105, '2026-07-27T14:50:00.000Z'],
  [104, '2026-07-27T14:40:00.000Z'],
  [103, '2026-07-27T14:30:00.000Z'],
  [102, '2026-07-27T14:20:00.000Z'],
  [101, '2026-07-27T14:10:00.000Z'],
]);

const TRES_PAGINAS: readonly Pagina[] = [
  { ids: [105, 104], nextCursor: 'c1' },
  { ids: [103, 102], nextCursor: 'c2' },
  { ids: [101], nextCursor: null },
];

describe('pollN8nExecutions', () => {
  it('caminha ate o fim numa conexao nova e avanca a marca d agua uma unica vez', async () => {
    const cliente = instancia(TRES_PAGINAS, INICIOS);
    const { paginas, eventos } = await caminhar(cliente, configurar());

    expect(eventos.map(idDoRun)).toEqual(['105', '104', '103', '102', '101']);
    expect(paginas.at(-1)?.done).toBe(true);
    expect(paginas.at(-1)?.cursor).toEqual({
      started_after: '2026-07-27T14:50:00.000Z',
      pending_cursor: null,
      high_water_mark: null,
    });
  });

  it('nao avanca a marca d agua enquanto a caminhada nao termina', async () => {
    const cliente = instancia(TRES_PAGINAS, INICIOS);
    const { paginas } = await caminhar(cliente, configurar());

    expect(paginas.slice(0, -1).map((pagina) => pagina.cursor.started_after)).toEqual([null, null]);
    expect(paginas[0]?.cursor).toEqual({
      started_after: null,
      pending_cursor: 'c1',
      high_water_mark: '2026-07-27T14:50:00.000Z',
    });
  });

  it('para na primeira pagina inteiramente abaixo da fronteira', async () => {
    const cliente = instancia(TRES_PAGINAS, INICIOS);
    // Marca d agua em 14:35, menos a folga de 10 min, da fronteira em 14:25.
    const config = configurar({ started_after: '2026-07-27T14:35:00.000Z' });

    const { paginas, eventos } = await caminhar(cliente, config);

    expect(eventos.map(idDoRun)).toEqual(['105', '104', '103']);
    // A pagina 2 ainda trouxe a 103, entao a caminhada precisou da 3 para ver uma pagina
    // inteiramente velha. Parar na 2 significaria confiar na ordem por data, que a API
    // nao garante.
    expect(cliente.pedidos).toHaveLength(3);
    expect(paginas.at(-1)?.done).toBe(true);
  });

  it('reprocessa a janela de folga em vez de pular execucao fora de ordem', async () => {
    const cliente = instancia(TRES_PAGINAS, INICIOS);
    const config = configurar({ started_after: '2026-07-27T14:35:00.000Z' });
    const fronteira = Date.parse('2026-07-27T14:35:00.000Z') - OVERLAP_MS;

    const { eventos } = await caminhar(cliente, config);
    const relidos = eventos.filter(
      (evento) => Date.parse(inicioDoRun(evento)) <= Date.parse('2026-07-27T14:35:00.000Z'),
    );

    expect(fronteira).toBe(Date.parse('2026-07-27T14:25:00.000Z'));
    // A 103 comecou antes da marca d agua e ainda assim volta: e a folga fazendo o
    // trabalho. Sem ela, uma execucao que so aparecesse depois nessa faixa se perderia.
    expect(relidos.map(idDoRun)).toEqual(['103']);
  });

  it('nao deixa a marca d agua andar para tras quando nada mudou', async () => {
    const cliente = instancia([{ ids: [101], nextCursor: null }], INICIOS);
    const config = configurar({ started_after: '2026-07-27T14:55:00.000Z' });

    const { paginas } = await caminhar(cliente, config);

    expect(paginas.at(-1)?.cursor.started_after).toBe('2026-07-27T14:55:00.000Z');
  });

  it('para no teto de paginas mantendo o cursor pendente', async () => {
    const cliente = instancia(TRES_PAGINAS, INICIOS);
    const { paginas } = await caminhar(cliente, configurar({}, { max_pages: 2 }));

    expect(paginas).toHaveLength(2);
    expect(paginas.at(-1)?.done).toBe(false);
    expect(paginas.at(-1)?.cursor).toEqual({
      started_after: null,
      pending_cursor: 'c2',
      high_water_mark: '2026-07-27T14:50:00.000Z',
    });
  });
});

describe('retomada por cursor apos falha', () => {
  it('retoma exatamente onde parou, sem perder nem duplicar execucao', async () => {
    // Primeira passada: a pagina 2 (indice 1) cai.
    const primeiro = instancia(TRES_PAGINAS, INICIOS, new Set([1]));
    const vistos: string[] = [];
    let cursor: N8nPullCursor = {
      started_after: null,
      pending_cursor: null,
      high_water_mark: null,
    };

    await expect(
      (async () => {
        for await (const pagina of pollN8nExecutions({
          client: primeiro,
          config: configurar(cursor),
          now: AGORA,
        })) {
          vistos.push(...pagina.events.map(idDoRun));
          // O job grava o cursor so depois de enfileirar a pagina, que e o que torna a
          // retomada exata.
          cursor = pagina.cursor;
        }
      })(),
    ).rejects.toThrow('instancia caiu no meio da caminhada');

    expect(vistos).toEqual(['105', '104']);
    expect(cursor).toEqual({
      started_after: null,
      pending_cursor: 'c1',
      high_water_mark: '2026-07-27T14:50:00.000Z',
    });

    // Segunda passada: instancia de volta, retomando do cursor gravado.
    const segundo = instancia(TRES_PAGINAS, INICIOS);
    const { paginas, eventos } = await caminhar(segundo, configurar(cursor));

    expect(eventos.map(idDoRun)).toEqual(['103', '102', '101']);
    expect(segundo.pedidos[0]?.cursor).toBe('c1');
    expect(paginas.at(-1)?.cursor.started_after).toBe('2026-07-27T14:50:00.000Z');

    const todos = [...vistos, ...eventos.map(idDoRun)];

    expect(todos).toEqual(['105', '104', '103', '102', '101']);
    expect(new Set(todos).size).toBe(todos.length);
  });

  it('nao recalcula a marca d agua ao retomar, para nao rebaixa-la', async () => {
    const cliente = instancia(TRES_PAGINAS, INICIOS);
    const config = configurar({
      pending_cursor: 'c1',
      high_water_mark: '2026-07-27T14:50:00.000Z',
    });

    const { paginas } = await caminhar(cliente, config);

    expect(paginas.at(-1)?.cursor.started_after).toBe('2026-07-27T14:50:00.000Z');
  });
});
