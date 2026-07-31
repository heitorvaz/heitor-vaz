import { serve } from '@hono/node-server';
import postgres from 'postgres';
import { createApp } from './app';
import { createKeyCache } from './deps';
import { createPayloadModeCache } from './payload-mode';
import { createQueuePublisher } from './queue';
import { createRedisRateLimiter } from './rate-limit';
import IORedis from 'ioredis';

const port = Number(process.env['INGEST_PORT'] ?? 3001);
const databaseUrl = requireEnv('DATABASE_URL');
const redisUrl = requireEnv('REDIS_URL');

const sql = postgres(databaseUrl, { max: 10, onnotice: () => {} });
const redis = new IORedis(redisUrl, { maxRetriesPerRequest: null });
const queue = createQueuePublisher(redisUrl);

const app = createApp({
  sql,
  queue,
  rateLimiter: createRedisRateLimiter(redis),
  keyCache: createKeyCache(),
  payloadModeCache: createPayloadModeCache(),
});

serve({ fetch: app.fetch, port }, (info) => {
  console.warn(`ingest ouvindo em http://localhost:${info.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void Promise.all([queue.close(), redis.quit(), sql.end({ timeout: 5 })]).then(() =>
      process.exit(0),
    );
  });
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();

  if (value === undefined || value === '') {
    throw new Error(`${name} nao esta definida. Copie .env.example para .env na raiz.`);
  }

  return value;
}
