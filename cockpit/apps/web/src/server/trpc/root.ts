import { resolveBrand } from '@cockpit/core/brand';
import { createCallerFactory, createTrpcRouter, publicProcedure } from './trpc';

export const appRouter = createTrpcRouter({
  health: createTrpcRouter({
    ping: publicProcedure.query(() => ({
      status: 'ok' as const,
      appName: resolveBrand().appName,
    })),
  }),
});

export type AppRouter = typeof appRouter;

export const createCaller = createCallerFactory(appRouter);
