import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { IncomingMessage, ServerResponse } from 'http';
import { AppModule } from './app.module';
import { AppLogger } from './common/logger/app.logger';
import { configureApp } from './app.setup';

/**
 * Vercel serverless entry (api/index.js forwards every request here).
 * The Nest app is built once per function instance and reused across
 * invocations while the instance stays warm.
 */
let handler: Promise<(req: IncomingMessage, res: ServerResponse) => void> | null = null;

async function createHandler() {
  const app = await NestFactory.create(AppModule, { logger: new AppLogger(), rawBody: true });
  configureApp(app);
  await app.init();
  return app.getHttpAdapter().getInstance();
}

export default async function vercelHandler(req: IncomingMessage, res: ServerResponse) {
  handler ??= createHandler().catch((err) => {
    handler = null; // let the next request retry a failed boot
    throw err;
  });
  (await handler)(req, res);
}
