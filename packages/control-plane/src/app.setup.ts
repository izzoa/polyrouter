import { ValidationPipe, type INestApplication } from '@nestjs/common';
import type { BaseConfig } from '@polyrouter/shared';
import { otelRootMiddleware } from './observability/root-span.middleware';
import { tierPathMiddleware } from './proxy/tier-path.middleware';

/**
 * Applies the app-wide behavior main() and the e2e suites must share, so
 * tests exercise the exact wiring production runs:
 * - global ValidationPipe (`whitelist`, `forbidNonWhitelisted`) on all input
 * - the `/tier/<key>/v1` prefix rewrite, first of all (add-tier-path-prefix)
 * - the `/v1` OTel root-span middleware (#21) — inert no-op unless a tracer
 *   provider is registered (OTEL_ENABLED, or a test's in-memory provider)
 * - CORS only in development (the Vite dev server on :3000 is cross-origin;
 *   in production the SPA is same-origin, so no CORS headers are emitted)
 */
export function configureApp(
  app: INestApplication,
  config: Pick<BaseConfig, 'NODE_ENV'>,
  dashboardOrigin?: string,
): INestApplication {
  // ORDER IS LOAD-BEARING: first, so it runs before the root span reads the URL and, because
  // `main.ts` calls this before `mountAuth`, before body parsing. Mounted after the parsers,
  // a prefixed body would be read under the `/api` 100 kb limit.
  app.use(tierPathMiddleware);
  app.use('/v1', otelRootMiddleware);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  if (config.NODE_ENV === 'development') {
    // CORS pinned to the exact dashboard origin (not reflect-any-origin), so a
    // hostile page cannot ride the session cookie cross-origin (auth #3).
    app.enableCors({ origin: dashboardOrigin ?? 'http://localhost:3000', credentials: true });
  }
  return app;
}
