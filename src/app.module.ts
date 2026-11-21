import { Module, NestModule, MiddlewareConsumer, RequestMethod } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard } from '@nestjs/throttler';
import { PrismaModule } from './config/prisma.module';
import { StorageModule } from './common/storage/storage.module';
import { EmailModule } from './common/email/email.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { CoursesModule } from './modules/courses/courses.module';
import { VideosModule } from './modules/videos/videos.module';
import { LiveModule } from './modules/live/live.module';
import { SubscriptionsModule } from './modules/subscriptions/subscriptions.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { DevicesModule } from './modules/devices/devices.module';
import { SecurityModule } from './modules/security/security.module';
import { MaterialsModule } from './modules/materials/materials.module';
import { AnnouncementsModule } from './modules/announcements/announcements.module';
import { AdminModule } from './modules/admin/admin.module';
import { TeacherModule } from './modules/teacher/teacher.module';
import { StudentModule } from './modules/student/student.module';
import { OfflineModule } from './modules/offline/offline.module';
import { MaintenanceModule } from './modules/maintenance/maintenance.module';
import { RequestIdMiddleware } from './common/middleware/request-id.middleware';
import { SanitizeMiddleware } from './common/middleware/sanitize.middleware';
import appConfig from './config/app.config';

@Module({
  imports: [
    // ── Configuration ─────────────────────────────────────────
    ConfigModule.forRoot({
      isGlobal: true,
      load: [appConfig],
      envFilePath: ['.env', '.env.local'],
    }),

    // ── Rate Limiting ─────────────────────────────────────────
    // Global: 100 req/min. Specific routes override with @Throttle().
    ThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => [
        {
          name: 'default',
          ttl: config.get<number>('RATE_LIMIT_WINDOW_MS', 60000),
          limit: config.get<number>('RATE_LIMIT_MAX_REQUESTS', 100),
        },
      ],
    }),

    // ── Database ──────────────────────────────────────────────
    PrismaModule,
    StorageModule,
    EmailModule,

    // ── Feature Modules ───────────────────────────────────────
    AuthModule,
    UsersModule,
    CoursesModule,
    VideosModule,
    LiveModule,
    SubscriptionsModule,
    PaymentsModule,
    DevicesModule,
    SecurityModule,
    MaterialsModule,
    AnnouncementsModule,
    AdminModule,
    TeacherModule,
    StudentModule,
    OfflineModule,
    MaintenanceModule,
  ],
  providers: [
    // ── Rate limiting applied globally via ThrottlerGuard ─────
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      // Request ID on all routes
      .apply(RequestIdMiddleware)
      .forRoutes({ path: '*', method: RequestMethod.ALL })
      // Input sanitization on all mutation routes
      .apply(SanitizeMiddleware)
      .forRoutes(
        { path: '*', method: RequestMethod.POST },
        { path: '*', method: RequestMethod.PUT },
        { path: '*', method: RequestMethod.PATCH },
      );
  }
}
