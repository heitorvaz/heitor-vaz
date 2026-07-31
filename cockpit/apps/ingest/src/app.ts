import { OpenAPIHono } from '@hono/zod-openapi';
import { logger } from 'hono/logger';
import { INTERNAL_ID, resolveBrand } from '@cockpit/core/brand';
import type { IngestDeps } from './deps';
import { SIGNATURE_HEADER, TIMESTAMP_HEADER } from './auth/signature';
import { handleIngest, ingestEventsRoute } from './routes/events';

/**
 * Servico publico de ingestao.
 *
 * Roda separado do portal de proposito: o perfil de escala e de disponibilidade e
 * outro, e a ingestao nao pode cair porque o portal caiu (ARCHITECTURE.md secao 5).
 */
export function createApp(deps: IngestDeps) {
  const app = new OpenAPIHono();

  // Log de requisicao atrapalha a leitura da saida de teste, entao fica so fora dele.
  if (process.env['NODE_ENV'] !== 'test') {
    app.use('*', logger());
  }

  app.get('/health', (c) => c.json({ status: 'ok', service: `${INTERNAL_ID}-ingest` }));

  // A rota entra no documento OpenAPI pelo registro, e o handler e um `post` comum.
  //
  // `app.openapi(route, handler)` amarraria o retorno a um unico status literal, e
  // esta rota responde 202, 207, 401, 413 ou 429 conforme o caso. Registrar e tratar
  // em separado mantem o contrato gerado a partir dos schemas Zod, que e o que a spec
  // pede, sem torcer o tipo do handler.
  app.openAPIRegistry.registerPath(ingestEventsRoute);

  app.post('/v1/ingest/events', async (c) => {
    // O corpo cru e lido antes de qualquer parse porque a assinatura cobre exatamente
    // os bytes recebidos. Reserializar o JSON mudaria o digest.
    const rawBody = await c.req.text();

    const result = await handleIngest(deps, {
      authorization: c.req.header('authorization'),
      signature: c.req.header(SIGNATURE_HEADER),
      timestamp: c.req.header(TIMESTAMP_HEADER),
      rawBody,
    });

    for (const [name, value] of Object.entries(result.headers ?? {})) {
      c.header(name, value);
    }

    return c.json(result.body, result.status);
  });

  app.doc('/openapi.json', {
    openapi: '3.1.0',
    info: {
      title: `${resolveBrand().appName} Ingest API`,
      version: '1.0.0',
      description:
        'Endpoint publico de ingestao de telemetria de agentes. Qualquer coisa que ' +
        'consiga fazer um POST HTTP e um agente conectavel.',
    },
  });

  app.notFound((c) => c.json({ error: 'not_found', message: 'Rota nao encontrada.' }, 404));

  return app;
}

export type App = ReturnType<typeof createApp>;
