import { resolveBrand } from '@cockpit/core/brand';
import { createCallerFactory, createTrpcRouter, publicProcedure } from './trpc';
import { portalRouter } from './routers/portal';

export const appRouter = createTrpcRouter({
  health: createTrpcRouter({
    ping: publicProcedure.query(() => ({
      status: 'ok' as const,
      appName: resolveBrand().appName,
    })),
  }),
  portal: portalRouter,
});

export type AppRouter = typeof appRouter;

export const createCaller = createCallerFactory(appRouter);
