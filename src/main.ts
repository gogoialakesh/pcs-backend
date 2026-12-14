import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';
import { AppLogger } from './common/logger/app.logger';
import { configureApp } from './app.setup';

/** Entry point locally and on the VPS, where systemd runs it (deploy/pcs-api.service). */
async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    logger: new AppLogger(),
    // Raw body for webhook signature verification (Razorpay, Cloudflare Stream)
    rawBody: true,
  });

  const { nodeEnv, corsOrigins } = configureApp(app);
  app.enableShutdownHooks();

  const config = app.get(ConfigService);
  const port = config.get<number>('PORT', 4000);
  // On the VPS HOST=127.0.0.1, so the only way in is through Caddy on the same machine.
  const host = config.get<string>('HOST', '0.0.0.0');
  await app.listen(port, host);

  const logger = new Logger('Bootstrap');
  logger.log(`🚀 Backend running at http://${host}:${port}/api/v1`);
  logger.log(`   Environment: ${nodeEnv}`);
  logger.log(`   CORS origins: ${corsOrigins.join(', ')}`);
}

bootstrap().catch((err) => {
  console.error('Fatal error during bootstrap:', err);
  process.exit(1);
});
