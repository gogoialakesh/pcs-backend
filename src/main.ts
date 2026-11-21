import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';
import { AppLogger } from './common/logger/app.logger';
import { configureApp } from './app.setup';

/** Local development / any long-running Node host. On Vercel, see serverless.ts. */
async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    logger: new AppLogger(),
    // Raw body for webhook signature verification (Razorpay, Cloudflare Stream)
    rawBody: true,
  });

  const { nodeEnv, corsOrigins } = configureApp(app);
  app.enableShutdownHooks();

  const port = app.get(ConfigService).get<number>('PORT', 4000);
  await app.listen(port, '0.0.0.0');

  const logger = new Logger('Bootstrap');
  logger.log(`🚀 Backend running at http://localhost:${port}/api/v1`);
  logger.log(`   Environment: ${nodeEnv}`);
  logger.log(`   CORS origins: ${corsOrigins.join(', ')}`);
}

bootstrap().catch((err) => {
  console.error('Fatal error during bootstrap:', err);
  process.exit(1);
});
