import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { INTERNAL_ID } from '@cockpit/core/brand';

/**
 * Servico publico de ingestao.
 *
 * Roda separado do portal de proposito: o perfil de escala e de disponibilidade e
 * outro, e a ingestao nao pode cair porque o portal caiu (ARCHITECTURE.md secao 5).
 *
 * PR 1 entrega so o esqueleto e o health check. `POST /v1/ingest/events`, com auth
 * por chave Bearer, HMAC, idempotencia e enfileiramento, e o PR 4.
 */
export function createApp() {
  const app = new Hono();

  // Log de requisicao atrapalha a leitura da saida de teste, entao fica so fora dele.
  if (process.env['NODE_ENV'] !== 'test') {
    app.use('*', logger());
  }

  app.get('/health', (c) =>
    c.json({
      status: 'ok',
      service: `${INTERNAL_ID}-ingest`,
    }),
  );

  app.notFound((c) => c.json({ error: 'not_found' }, 404));

  return app;
}

export type App = ReturnType<typeof createApp>;
