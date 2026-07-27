import { serve } from '@hono/node-server';
import { createApp } from './app';

const port = Number(process.env['INGEST_PORT'] ?? 3001);

serve({ fetch: createApp().fetch, port }, (info) => {
  console.warn(`ingest ouvindo em http://localhost:${info.port}`);
});
