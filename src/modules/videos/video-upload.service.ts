import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  UnauthorizedException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Lesson, Video, VideoStatus } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../../config/prisma.service';
import { ObjectStorageService } from '../../common/storage/object-storage.service';
import { VideoProviderFactory } from './providers/video-provider.factory';
import { StreamVideoDetails } from './providers/cloudflare-stream.provider';

/** Max original file size accepted for upload (Stream itself allows up to 30 GB). */
const DEFAULT_MAX_UPLOAD_MB = 20480;

/** R2 videos play as uploaded, so only formats every browser plays natively. */
const R2_VIDEO_TYPES: Record<string, string> = { 'video/mp4': '.mp4', 'video/x-m4v': '.m4v', 'video/webm': '.webm' };
const MIB = 1024 * 1024;
/**
 * R2's minimum part size. Small parts matter: a single connection to R2 is far
 * slower than several, and the browser uploads parts in parallel, so a file
 * that fits in one part would upload over one slow connection.
 */
const R2_MIN_PART_BYTES = 5 * MIB;
const R2_MAX_PARTS = 10000;

/**
 * Video uploads, straight from the browser so large files never pass through
 * the API (Cloudflare's proxy caps request bodies at 100 MB).
 *
 * VIDEO_PROVIDER=r2: the file goes to the private R2 bucket as a multipart
 * upload (one presigned URL per part, resumable) and is played as-is.
 *
 * VIDEO_PROVIDER=cloudflare_stream: the file goes to Stream with tus using a
 * one-time URL this service creates. Stream encodes the adaptive renditions;
 * we learn the result from its webhook or by polling GET /videos/:id/status.
 */
@Injectable()
export class VideoUploadService {
  private readonly logger = new Logger(VideoUploadService.name);

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private providerFactory: VideoProviderFactory,
    private storage: ObjectStorageService,
  ) {}

  private get stream() {
    return this.providerFactory.getStreamProvider();
  }

  /** Creates the Stream upload URL and the Video row (status UPLOADING). */
  async createUpload(lessonId: string, opts: { title: string; uploadLength: number; replace: boolean }) {
    const lesson = await this.findLesson(lessonId);
    this.assertUploadSize(opts.uploadLength);
    await this.clearExistingVideo(lesson, opts.replace);

    const { uploadUrl, providerVideoId } = await this.stream.createTusUpload({
      title: opts.title || lesson.title,
      uploadLength: opts.uploadLength,
    });

    const video = await this.prisma.video.create({
      data: {
        lessonId,
        title: opts.title || lesson.title,
        providerName: this.stream.providerName,
        providerVideoId,
        status: 'UPLOADING',
        isDrmEnabled: false,
        isWatermarkEnabled: true,
      },
    });
    return { videoId: video.id, uploadUrl };
  }

  // ── R2 multipart upload ────────────────────────────────────
  // 1. startR2Upload       → Video row (UPLOADING) + multipart upload id + part size
  // 2. presignR2Parts      → one presigned PUT URL per part; the browser sends the bytes
  // 3. listR2Parts         → parts already stored (to resume an interrupted upload)
  // 4. completeUpload      → assembles the parts; the video is READY immediately

  async startR2Upload(
    lessonId: string,
    opts: { title: string; fileName: string; mimeType: string; fileSize: number; replace: boolean },
  ) {
    if (!this.storage.isEnabled()) {
      throw new ServiceUnavailableException({ message: 'File storage (R2) is not configured.', code: 'STORAGE_NOT_CONFIGURED' });
    }
    const ext = R2_VIDEO_TYPES[opts.mimeType];
    if (!ext) {
      throw new BadRequestException({
        message: 'Upload an MP4 (H.264) or WebM video. Other formats do not play in every browser — export as MP4 first.',
        code: 'UNSUPPORTED_VIDEO_FORMAT',
      });
    }
    const lesson = await this.findLesson(lessonId);
    this.assertUploadSize(opts.fileSize);
    await this.clearExistingVideo(lesson, opts.replace);

    const key = `videos/${lessonId}/${crypto.randomUUID()}${ext}`;
    const uploadId = await this.storage.createMultipartUpload(key, opts.mimeType);
    // Equal-sized parts (R2 requirement), few enough to stay under the 10,000-part limit.
    const partSize = Math.max(R2_MIN_PART_BYTES, Math.ceil(opts.fileSize / R2_MAX_PARTS / MIB) * MIB);

    const video = await this.prisma.video.create({
      data: {
        lessonId,
        title: opts.title || lesson.title,
        providerName: 'r2',
        providerVideoId: key,
        status: 'UPLOADING',
        isDrmEnabled: false,
        isWatermarkEnabled: true,
      },
    });
    return { videoId: video.id, uploadId, partSize };
  }

  async presignR2Parts(videoId: string, uploadId: string, partNumbers: number[]) {
    const video = await this.findOpenR2Upload(videoId);
    const urls: Record<number, string> = {};
    for (const n of new Set(partNumbers)) {
      urls[n] = await this.storage.presignUploadPart(video.providerVideoId, uploadId, n);
    }
    return { urls };
  }

  async listR2Parts(videoId: string, uploadId: string) {
    const video = await this.findOpenR2Upload(videoId);
    const parts = await this.withUpload(() => this.storage.listParts(video.providerVideoId, uploadId));
    return { parts: parts.map((p) => ({ partNumber: p.partNumber, size: p.size })) };
  }

  /** Browser finished sending the file: R2 assembles it (ready now); Stream starts encoding. */
  async completeUpload(videoId: string, opts: { uploadId?: string; durationSeconds?: number } = {}) {
    const video = await this.findVideo(videoId);
    if (video.providerName === 'r2') return this.completeR2Upload(video, opts);
    if (video.status === 'UPLOADING') {
      await this.prisma.video.update({ where: { id: videoId }, data: { status: 'PROCESSING' } });
    }
    return this.getStatus(videoId);
  }

  /** Current status, refreshed from Stream while the video is not final. */
  async getStatus(videoId: string) {
    let video = await this.findVideo(videoId);
    let progress: number | null = null;
    let error: string | null = null;

    if (video.providerName === this.stream.providerName && (video.status === 'UPLOADING' || video.status === 'PROCESSING')) {
      try {
        const details = await this.stream.getVideoDetails(video.providerVideoId);
        progress = details.pctComplete;
        error = details.errorReason;
        video = await this.applyStreamState(video, details);
      } catch (err: any) {
        this.logger.warn(`Stream status check failed for ${videoId}: ${err.message}`);
      }
    }

    return {
      id: video.id,
      status: video.status,
      providerName: video.providerName,
      durationSeconds: video.durationSeconds,
      thumbnailUrl: video.thumbnailUrl,
      progress,
      error,
    };
  }

  /**
   * Cloudflare Stream webhook (fires when encoding finishes or fails).
   * Signature: Webhook-Signature: time=<unix>,sig1=<hex HMAC-SHA256(secret, `${time}.${rawBody}`)>
   */
  async handleStreamWebhook(rawBody: Buffer | undefined, signatureHeader: string | undefined) {
    const secret = this.configService.get<string>('STREAM_WEBHOOK_SECRET', '');
    if (!secret || !rawBody || !signatureHeader) {
      throw new UnauthorizedException({ message: 'Invalid webhook.', code: 'INVALID_WEBHOOK' });
    }
    const parts = Object.fromEntries(signatureHeader.split(',').map((p) => p.split('=') as [string, string]));
    const time = Number(parts.time);
    if (!parts.sig1 || !Number.isFinite(time) || Math.abs(Date.now() / 1000 - time) > 300) {
      throw new UnauthorizedException({ message: 'Invalid webhook.', code: 'INVALID_WEBHOOK' });
    }
    const expected = crypto.createHmac('sha256', secret).update(`${parts.time}.${rawBody.toString('utf8')}`).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(parts.sig1);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new UnauthorizedException({ message: 'Invalid webhook.', code: 'INVALID_WEBHOOK' });
    }

    const payload = JSON.parse(rawBody.toString('utf8'));
    const video = await this.prisma.video.findFirst({
      where: { providerVideoId: payload.uid, providerName: this.stream.providerName },
    });
    if (!video) return { received: true, matched: false };

    await this.applyStreamState(video, {
      uid: payload.uid,
      state: payload.status?.state,
      pctComplete: payload.status?.pctComplete != null ? Number(payload.status.pctComplete) : null,
      readyToStream: !!payload.readyToStream,
      durationSeconds: payload.duration > 0 ? Math.round(payload.duration) : null,
      hlsUrl: payload.playback?.hls || null,
      errorReason: payload.status?.errorReasonText || null,
    });
    return { received: true, matched: true };
  }

  async deleteVideo(videoId: string) {
    const video = await this.findVideo(videoId);
    await this.prisma.video.delete({ where: { id: videoId } });
    try {
      await this.providerFactory.getProvider(video.providerName).deleteVideo(video.providerVideoId);
    } catch (err: any) {
      this.logger.warn(`Provider cleanup failed for video ${videoId}: ${err.message}`);
    }
    return { deleted: true };
  }

  /** Maps Stream's encoding state onto our VideoStatus and stores playback data once ready. */
  private async applyStreamState(
    video: Video,
    details: StreamVideoDetails,
  ): Promise<Video> {
    let status: VideoStatus = video.status;
    if (details.state === 'ready' && details.hlsUrl) status = 'READY';
    else if (details.state === 'error') status = 'FAILED';
    else if (details.state && details.state !== 'pendingupload') status = 'PROCESSING';

    if (status === video.status && !(status === 'READY' && !video.hlsUrl)) return video;
    return this.prisma.video.update({
      where: { id: video.id },
      data: {
        status,
        ...(status === 'READY'
          ? {
              hlsUrl: details.hlsUrl,
              durationSeconds: details.durationSeconds ?? video.durationSeconds,
              thumbnailUrl: `/api/v1/videos/thumbnail/${video.id}`,
            }
          : {}),
      },
    });
  }

  private async completeR2Upload(video: Video, opts: { uploadId?: string; durationSeconds?: number }) {
    if (video.status !== 'UPLOADING') return this.getStatus(video.id); // already completed
    if (!opts.uploadId) {
      throw new BadRequestException({ message: 'uploadId is required.', code: 'UPLOAD_ID_REQUIRED' });
    }
    const parts = await this.withUpload(() => this.storage.listParts(video.providerVideoId, opts.uploadId!));
    // Parts must be 1..N with no gaps, or the assembled file would be missing a piece.
    if (!parts.length || parts.some((p, i) => p.partNumber !== i + 1)) {
      throw new BadRequestException({ message: 'Some parts of the video are missing. Resume the upload.', code: 'UPLOAD_INCOMPLETE' });
    }
    await this.withUpload(() => this.storage.completeMultipartUpload(video.providerVideoId, opts.uploadId!, parts));
    if (!(await this.storage.headObject(video.providerVideoId))) {
      await this.prisma.video.update({ where: { id: video.id }, data: { status: 'FAILED' } });
      throw new ServiceUnavailableException({ message: 'The uploaded video could not be stored. Please upload it again.', code: 'UPLOAD_FAILED' });
    }

    const duration = Number(opts.durationSeconds);
    await this.prisma.video.update({
      where: { id: video.id },
      data: { status: 'READY', durationSeconds: duration > 0 ? Math.round(duration) : null },
    });
    return this.getStatus(video.id);
  }

  /** An R2 video that is still receiving parts. */
  private async findOpenR2Upload(videoId: string) {
    const video = await this.findVideo(videoId);
    if (video.providerName !== 'r2') {
      throw new BadRequestException({ message: 'This video is not stored in R2.', code: 'NOT_R2_VIDEO' });
    }
    if (video.status !== 'UPLOADING') {
      throw new ConflictException({ message: 'This upload is already finished.', code: 'UPLOAD_FINISHED' });
    }
    return video;
  }

  /** Maps an unknown/expired multipart upload id to a clear error, so the browser starts over. */
  private async withUpload<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err: any) {
      if (err?.name === 'NoSuchUpload' || err?.Code === 'NoSuchUpload' || err?.$metadata?.httpStatusCode === 404) {
        throw new NotFoundException({ message: 'This upload has expired. Start the upload again.', code: 'UPLOAD_EXPIRED' });
      }
      throw err;
    }
  }

  private async findLesson(lessonId: string) {
    const lesson = await this.prisma.lesson.findUnique({
      where: { id: lessonId },
      include: { video: true, module: { select: { subject: { select: { course: { select: { type: true } } } } } } },
    });
    if (!lesson) throw new NotFoundException({ message: 'Lesson not found.', code: 'LESSON_NOT_FOUND' });
    // Uploads belong to recorded courses; a live course only holds recordings of its own classes.
    if (lesson.module.subject.course.type === 'LIVE') {
      throw new BadRequestException({
        message: 'This is a live course — videos cannot be uploaded to it. Recordings of its live classes are added automatically.',
        code: 'LIVE_COURSE_NO_UPLOADS',
      });
    }
    return lesson;
  }

  private assertUploadSize(bytes: number) {
    const maxBytes = Number(this.configService.get('VIDEO_MAX_UPLOAD_MB', DEFAULT_MAX_UPLOAD_MB)) * MIB;
    if (!Number.isFinite(bytes) || bytes <= 0) {
      throw new BadRequestException({ message: 'Upload-Length is required.', code: 'UPLOAD_LENGTH_REQUIRED' });
    }
    if (bytes > maxBytes) {
      throw new BadRequestException({
        message: `Video exceeds the ${Math.round(maxBytes / 1024 ** 3)} GB upload limit.`,
        code: 'VIDEO_TOO_LARGE',
      });
    }
  }

  /** A lesson has one video: replacing deletes the current one first. */
  private async clearExistingVideo(lesson: Lesson & { video: Video | null }, replace: boolean) {
    if (!lesson.video) return;
    if (!replace) {
      throw new ConflictException({ message: 'This lesson already has a video.', code: 'VIDEO_EXISTS' });
    }
    await this.deleteVideo(lesson.video.id);
  }

  private async findVideo(videoId: string) {
    const video = await this.prisma.video.findUnique({ where: { id: videoId } });
    if (!video) throw new NotFoundException({ message: 'Video not found.', code: 'VIDEO_NOT_FOUND' });
    return video;
  }
}
