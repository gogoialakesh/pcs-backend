import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Req,
  Res,
  Headers,
  Query,
  HttpCode,
  HttpStatus,
  UseGuards,
  ParseUUIDPipe,
  NotFoundException,
  BadRequestException,
  RawBodyRequest,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { VideosService } from './videos.service';
import { VideoUploadService } from './video-upload.service';
import { VideoProviderFactory } from './providers/video-provider.factory';
import { CoursesService } from '../courses/courses.service';
import { PrismaService } from '../../config/prisma.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';
import {
  IsString, IsInt, IsNumber, IsBoolean, IsOptional, IsArray, IsUUID, Min, Max, MaxLength, ArrayMinSize, ArrayMaxSize,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

class OfflineSyncRecordDto {
  @IsUUID() videoId: string;
  @IsString() @MaxLength(200) deviceId: string;
  @IsNumber() @Min(0) watchDurationSeconds: number;
}

class OfflineSyncDto {
  // Bounded: each record costs two database queries
  @IsArray() @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => OfflineSyncRecordDto)
  data: OfflineSyncRecordDto[];
}

class StartR2UploadDto {
  @IsString() @MaxLength(200) title: string;
  @IsString() @MaxLength(255) fileName: string;
  @IsString() @MaxLength(100) mimeType: string;
  @IsInt() @Min(1) fileSize: number;
  @IsOptional() @IsBoolean() replace?: boolean;
}

class PresignPartsDto {
  @IsString() @MaxLength(1024) uploadId: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100)
  @IsInt({ each: true }) @Min(1, { each: true }) @Max(10000, { each: true })
  partNumbers: number[];
}

class CompleteUploadDto {
  @IsOptional() @IsString() @MaxLength(1024) uploadId?: string;
  @IsOptional() @IsNumber() @Min(0) durationSeconds?: number;
}

/** Parses a tus Upload-Metadata header: "key base64value,flag,key2 base64value". */
function parseTusMetadata(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (header || '').split(',')) {
    const [key, value] = pair.trim().split(' ');
    if (key) out[key] = value ? Buffer.from(value, 'base64').toString('utf8') : '';
  }
  return out;
}

@Controller('videos')
@UseGuards(JwtAuthGuard)
export class VideosController {
  constructor(
    private readonly videosService: VideosService,
    private readonly uploadService: VideoUploadService,
    private readonly providerFactory: VideoProviderFactory,
    private readonly coursesService: CoursesService,
    private readonly prisma: PrismaService,
  ) {}

  // ── Public: thumbnails and Stream webhook ──────────────────
  // Declared first so these static segments win over :id routes.

  /** Poster image — redirects to a short-lived signed Stream thumbnail. */
  @Public()
  @SkipThrottle()
  @Get('thumbnail/:id')
  async thumbnail(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const video = await this.prisma.video.findUnique({
      where: { id },
      select: { providerName: true, providerVideoId: true, hlsUrl: true, status: true },
    });
    const stream = this.providerFactory.getStreamProvider();
    if (!video || video.providerName !== stream.providerName || !video.hlsUrl || !stream.canSign()) {
      throw new NotFoundException({ message: 'Thumbnail not found.', code: 'NOT_FOUND' });
    }
    res.setHeader('Cache-Control', 'private, max-age=600');
    // Loaded by <img> on the frontend origin; Helmet's default (same-origin) blocks that.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.redirect(302, stream.thumbnailUrl(video.providerVideoId, video.hlsUrl));
  }

  /** A course's public preview video — playable without signing in. */
  @Public()
  @Get('course-preview/:courseId')
  async coursePreview(@Param('courseId', ParseUUIDPipe) courseId: string) {
    return this.videosService.authorizeCoursePreview(courseId);
  }

  /** Cloudflare Stream calls this when encoding finishes. Verified by HMAC signature. */
  @Public()
  @SkipThrottle()
  @Post('webhooks/stream')
  @HttpCode(HttpStatus.OK)
  async streamWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('webhook-signature') signature?: string,
  ) {
    return this.uploadService.handleStreamWebhook(req.rawBody, signature);
  }

  /**
   * GET /api/v1/videos/:id/playback
   *
   * Core secure playback endpoint.
   * Returns short-lived authorization — never raw storage URLs.
   */
  @Get(':id/playback')
  async authorizePlayback(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: Role,
    @Req() req: Request,
    @Headers('x-device-id') deviceId?: string,
  ) {
    const ipAddress = (
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket?.remoteAddress ||
      'unknown'
    );
    return this.videosService.authorizePlayback(
      userId,
      id,
      deviceId,
      ipAddress,
      req.headers['user-agent'],
      role,
    );
  }

  @Post(':tokenId/heartbeat')
  @HttpCode(HttpStatus.NO_CONTENT)
  async heartbeat(
    @Param('tokenId') tokenId: string,
    @CurrentUser('id') userId: string,
  ) {
    await this.videosService.heartbeat(userId, tokenId);
  }

  @Post(':tokenId/end')
  @HttpCode(HttpStatus.NO_CONTENT)
  async endPlayback(
    @Param('tokenId') tokenId: string,
    @CurrentUser('id') userId: string,
  ) {
    await this.videosService.endPlayback(userId, tokenId);
  }

  // ── Offline Mobile DRM Endpoints ───────────────────────────

  @Post(':id/offline-download')
  async offlineDownload(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') userId: string,
    @Headers('x-device-id') deviceId?: string,
  ) {
    if (!deviceId) {
      throw new BadRequestException({ message: 'Device ID is required for offline downloads.', code: 'DEVICE_ID_REQUIRED' });
    }
    return this.videosService.generateOfflineLicense(userId, id, deviceId);
  }

  @Post('offline-sync')
  @HttpCode(HttpStatus.OK)
  async offlineSync(
    @CurrentUser('id') userId: string,
    @Body() body: OfflineSyncDto,
  ) {
    return this.videosService.syncOfflinePlayback(userId, body.data);
  }

  // ── Video upload (direct from the browser) ─────────────────

  /** Which upload flow the editor should use: 'r2' (multipart) or 'cloudflare_stream' (tus). */
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Get('upload-config')
  uploadConfig() {
    return { provider: this.providerFactory.uploadProviderName() };
  }

  // R2 (VIDEO_PROVIDER=r2):
  // 1. POST lessons/:lessonId/r2      → { videoId, uploadId, partSize }
  // 2. POST :id/r2/parts              → presigned PUT URL per part; browser PUTs the bytes to R2
  //    GET  :id/r2/parts?uploadId=    → parts already stored (resume)
  // 3. POST :id/upload/complete       → assembles the file; READY immediately

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Post('lessons/:lessonId/r2')
  async startR2Upload(
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Body() dto: StartR2UploadDto,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    await this.coursesService.assertCanEditCourse(user, await this.coursesService.getCourseIdForLesson(lessonId));
    return this.uploadService.startR2Upload(lessonId, {
      title: dto.title.trim(),
      fileName: dto.fileName,
      mimeType: dto.mimeType,
      fileSize: dto.fileSize,
      replace: !!dto.replace,
    });
  }

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Post(':id/r2/parts')
  @HttpCode(HttpStatus.OK)
  async presignR2Parts(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PresignPartsDto,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    await this.assertCanEditVideo(user, id);
    return this.uploadService.presignR2Parts(id, dto.uploadId, dto.partNumbers);
  }

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Get(':id/r2/parts')
  async listR2Parts(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('uploadId') uploadId: string,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    if (!uploadId) throw new BadRequestException({ message: 'uploadId is required.', code: 'UPLOAD_ID_REQUIRED' });
    await this.assertCanEditVideo(user, id);
    return this.uploadService.listR2Parts(id, uploadId);
  }

  // Cloudflare Stream (VIDEO_PROVIDER=cloudflare_stream):
  // 1. POST lessons/:lessonId/tus     tus creation request from tus-js-client;
  //                                   answers with Location = one-time Stream URL
  // 2. browser PATCHes the file straight to Stream (resumable chunks)
  // 3. POST :id/upload/complete       → PROCESSING while Stream encodes
  // 4. GET  :id/status                → status/progress (also updated by webhook)

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Post('lessons/:lessonId/tus')
  async createTusUpload(
    @Param('lessonId', ParseUUIDPipe) lessonId: string,
    @Headers('upload-length') uploadLength: string,
    @Headers('upload-metadata') uploadMetadata: string,
    @CurrentUser() user: { id: string; role: Role },
    @Res() res: Response,
  ) {
    await this.coursesService.assertCanEditCourse(user, await this.coursesService.getCourseIdForLesson(lessonId));
    const meta = parseTusMetadata(uploadMetadata);
    const { videoId, uploadUrl } = await this.uploadService.createUpload(lessonId, {
      title: (meta.title || meta.filename || '').slice(0, 200),
      uploadLength: Number(uploadLength),
      replace: meta.replace === '1',
    });
    res.setHeader('Tus-Resumable', '1.0.0');
    res.setHeader('Location', uploadUrl);
    res.setHeader('X-Video-Id', videoId);
    res.status(201).end();
  }

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Post(':id/upload/complete')
  async completeUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteUploadDto,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    await this.assertCanEditVideo(user, id);
    return this.uploadService.completeUpload(id, { uploadId: dto.uploadId, durationSeconds: dto.durationSeconds });
  }

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Get(':id/status')
  async status(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    await this.assertCanEditVideo(user, id);
    return this.uploadService.getStatus(id);
  }

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF, Role.TEACHER)
  @Delete(':id')
  async deleteVideo(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    await this.assertCanEditVideo(user, id);
    return this.uploadService.deleteVideo(id);
  }

  private async assertCanEditVideo(user: { id: string; role: Role }, videoId: string) {
    const video = await this.prisma.video.findUnique({ where: { id: videoId }, select: { lessonId: true } });
    if (!video) throw new NotFoundException({ message: 'Video not found.', code: 'VIDEO_NOT_FOUND' });
    await this.coursesService.assertCanEditCourse(user, await this.coursesService.getCourseIdForLesson(video.lessonId));
  }

  // ── Admin routes ───────────────────────────────────────────

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  @Get('admin/list')
  async listAll() {
    return this.videosService.getVideosForAdmin({});
  }

  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  @Post('admin/terminate/:userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async terminateUserPlayback(@Param('userId', ParseUUIDPipe) userId: string) {
    await this.videosService.terminateUserPlayback(userId);
  }
}
