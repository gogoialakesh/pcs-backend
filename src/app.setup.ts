import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const cookieParser = require('cookie-parser');

/** Everything that configures the HTTP app (called from main.ts). */
export function configureApp(app: INestApplication) {
  const configService = app.get(ConfigService);
  const nodeEnv = configService.get<string>('NODE_ENV', 'development');
  const frontendUrl = configService.get<string>('FRONTEND_URL', 'http://localhost:3000');
  const corsOrigins = configService
    .get<string>('CORS_ORIGINS', frontendUrl)
    .split(',')
    .map((o) => o.trim());

  // ── Validate critical secrets at startup ───────────────────
  if (nodeEnv === 'production') {
    const required = [
      'JWT_SECRET',
      'JWT_REFRESH_SECRET',
      'DATABASE_URL',
    ];
    const missing = required.filter((key) => !configService.get(key));
    if (missing.length > 0) {
      throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
    }
    if (configService.get('VIDEO_PROVIDER') === 'stub') {
      throw new Error('VIDEO_PROVIDER=stub is not allowed in production.');
    }
    const jwtSecret = configService.get<string>('JWT_SECRET', '');
    if (jwtSecret.length < 32) {
      throw new Error('JWT_SECRET is too short (minimum 32 characters).');
    }
  }

  // ── Client IP behind the reverse proxy ─────────────────────
  // On the VPS, Caddy (same machine) sets X-Forwarded-For to the visitor's IP,
  // already resolved through Cloudflare, so 'loopback' is right. On a PaaS
  // (Render, Koyeb), set TRUST_PROXY=1 so the platform's proxy hop is trusted.
  // Rate limits and security events key on req.ip.
  const rawTrustProxy = configService.get<string>('TRUST_PROXY', 'loopback').trim();
  const trustProxy = /^\d+$/.test(rawTrustProxy)
    ? Number(rawTrustProxy)
    : rawTrustProxy === 'true'
      ? true
      : rawTrustProxy === 'false'
        ? false
        : rawTrustProxy;
  app.getHttpAdapter().getInstance().set('trust proxy', trustProxy);

  // ── Security headers (Helmet) ──────────────────────────────
  app.use(
    helmet({
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: { policy: 'same-origin' },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      hsts: nodeEnv === 'production'
        ? { maxAge: 31536000, includeSubDomains: true, preload: true }
        : false,
      contentSecurityPolicy: nodeEnv === 'production'
        ? {
            directives: {
              defaultSrc: ["'self'"],
              scriptSrc: ["'self'"],
              styleSrc: ["'self'", "'unsafe-inline'"],
              imgSrc: ["'self'", 'data:', 'https:'],
              connectSrc: ["'self'"],
              frameSrc: ["'none'"],
              objectSrc: ["'none'"],
              baseUri: ["'self'"],
            },
          }
        : false,
      frameguard: { action: 'deny' },
      noSniff: true,
      xssFilter: true,
    }),
  );

  // ── CORS ───────────────────────────────────────────────────
  app.enableCors({
    origin: (origin, callback) => {
      // Allow requests with no origin (server-to-server, Postman)
      if (!origin) return callback(null, true);
      // Unknown origins get no CORS headers, so the browser blocks the response.
      // (Passing an Error here turned every such request into an HTTP 500.)
      callback(null, corsOrigins.includes(origin));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Device-ID',
      'X-Request-ID',
      'X-Razorpay-Signature',
      // tus (resumable video upload) creation request
      'Tus-Resumable',
      'Upload-Length',
      'Upload-Metadata',
    ],
    exposedHeaders: ['X-Request-ID', 'Location', 'Tus-Resumable', 'X-Video-Id'],
  });

  // ── Cookie parser ──────────────────────────────────────────
  app.use(cookieParser());

  // ── Global prefix ──────────────────────────────────────────
  app.setGlobalPrefix('api/v1');

  // ── Global validation pipe ────────────────────────────────
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,                // Strip properties not in DTO
      forbidNonWhitelisted: true,     // Reject requests with extra properties
      transform: true,                // Auto-transform to DTO types
      transformOptions: {
        enableImplicitConversion: true,
      },
      stopAtFirstError: false,        // Return all validation errors
      errorHttpStatusCode: 400,
    }),
  );

  // ── Global exception filter ───────────────────────────────
  app.useGlobalFilters(new HttpExceptionFilter());

  // ── Global interceptors ───────────────────────────────────
  app.useGlobalInterceptors(
    new LoggingInterceptor(),
    new ResponseInterceptor(),
  );

  return { nodeEnv, corsOrigins };
}
