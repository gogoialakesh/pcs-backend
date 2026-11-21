import { Module } from '@nestjs/common';
import { VideosService } from './videos.service';
import { VideosController } from './videos.controller';
import { VideoProviderFactory } from './providers/video-provider.factory';
import { StubVideoProvider } from './providers/stub.provider';
import { CloudflareStreamProvider } from './providers/cloudflare-stream.provider';
import { R2VideoProvider } from './providers/r2.provider';
import { VideoUploadService } from './video-upload.service';
import { CoursesModule } from '../courses/courses.module';
import { SecurityModule } from '../security/security.module';

@Module({
  imports: [CoursesModule, SecurityModule],
  providers: [
    VideosService,
    VideoProviderFactory,
    StubVideoProvider,
    CloudflareStreamProvider,
    R2VideoProvider,
    VideoUploadService,
  ],
  controllers: [VideosController],
  exports: [VideosService, VideoProviderFactory],
})
export class VideosModule {}
