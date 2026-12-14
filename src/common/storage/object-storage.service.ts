import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  ListPartsCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/** S3 presigned URLs cannot outlive 7 days. */
const MAX_PRESIGN_SECONDS = 7 * 24 * 3600;

/**
 * Private object storage over the S3 API — Cloudflare R2 (or AWS S3).
 *
 * Env vars:
 *   STORAGE_PROVIDER    r2 | s3
 *   STORAGE_ENDPOINT    https://<account-id>.r2.cloudflarestorage.com  (no bucket suffix)
 *   STORAGE_BUCKET, STORAGE_REGION (auto for R2), STORAGE_ACCESS_KEY, STORAGE_SECRET_KEY
 *
 * Objects are never public. Browsers upload and download with short-lived
 * presigned URLs, so file bytes never pass through the API (Cloudflare's proxy
 * caps request bodies at 100 MB, and large transfers would tie up the server).
 * Browser uploads need a bucket CORS rule allowing PUT from the frontend
 * origin — see README.
 */
@Injectable()
export class ObjectStorageService {
  private readonly logger = new Logger(ObjectStorageService.name);
  private readonly client: S3Client | null = null;
  readonly bucket: string;

  constructor(private configService: ConfigService) {
    const provider = this.configService.get<string>('STORAGE_PROVIDER', 'r2');
    const accessKeyId = this.configService.get<string>('STORAGE_ACCESS_KEY', '');
    const secretAccessKey = this.configService.get<string>('STORAGE_SECRET_KEY', '');
    this.bucket = this.configService.get<string>('STORAGE_BUCKET', '');

    if (provider !== 'r2' && provider !== 's3') {
      this.logger.error(`Unsupported STORAGE_PROVIDER "${provider}" — use r2 or s3.`);
      return;
    }
    if (!accessKeyId || accessKeyId.startsWith('REPLACE') || !secretAccessKey || !this.bucket) {
      this.logger.error(`STORAGE_PROVIDER=${provider} but storage credentials/bucket are not configured.`);
      return;
    }

    let endpoint = this.configService.get<string>('STORAGE_ENDPOINT') || undefined;
    // Tolerate an endpoint copied with the bucket path on the end.
    if (endpoint) endpoint = endpoint.replace(/\/+$/, '').replace(new RegExp(`/${this.bucket}$`), '');

    this.client = new S3Client({
      region: this.configService.get<string>('STORAGE_REGION') || 'auto',
      endpoint,
      credentials: { accessKeyId, secretAccessKey },
    });
  }

  isEnabled() {
    return this.client !== null;
  }

  /** URL the browser PUTs the file to directly. The Content-Type header must match. */
  async presignPut(key: string, contentType: string, expiresInSeconds = 900): Promise<string> {
    return getSignedUrl(
      this.s3(),
      new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType }),
      { expiresIn: this.clampTtl(expiresInSeconds) },
    );
  }

  async presignGet(
    key: string,
    expiresInSeconds: number,
    opts: { contentType?: string; contentDisposition?: string } = {},
  ): Promise<string> {
    return getSignedUrl(
      this.s3(),
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentType: opts.contentType,
        ResponseContentDisposition: opts.contentDisposition,
      }),
      { expiresIn: this.clampTtl(expiresInSeconds) },
    );
  }

  /** Size and type of a stored object, or null if it does not exist. */
  async headObject(key: string): Promise<{ size: number; contentType?: string } | null> {
    try {
      const res = await this.s3().send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: res.ContentLength ?? 0, contentType: res.ContentType };
    } catch (err: any) {
      if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NotFound') return null;
      throw err;
    }
  }

  async deleteObject(key: string) {
    await this.s3().send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  // ── Multipart upload (large files, resumable from the browser) ─────
  // The browser PUTs each part to a presigned URL; the API never sees the bytes.
  // R2 requires every part except the last to be the same size. Incomplete
  // uploads are cleaned up by R2 automatically after 7 days.

  async createMultipartUpload(key: string, contentType: string): Promise<string> {
    const res = await this.s3().send(
      new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, ContentType: contentType }),
    );
    if (!res.UploadId) throw new Error('Storage did not return an upload id.');
    return res.UploadId;
  }

  async presignUploadPart(key: string, uploadId: string, partNumber: number, expiresInSeconds = 3600): Promise<string> {
    return getSignedUrl(
      this.s3(),
      new UploadPartCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }),
      { expiresIn: this.clampTtl(expiresInSeconds) },
    );
  }

  /** Parts uploaded so far (all pages). */
  async listParts(key: string, uploadId: string): Promise<{ partNumber: number; etag: string; size: number }[]> {
    const parts: { partNumber: number; etag: string; size: number }[] = [];
    let marker: string | undefined;
    do {
      const res = await this.s3().send(
        new ListPartsCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker }),
      );
      for (const p of res.Parts || []) {
        if (p.PartNumber && p.ETag) parts.push({ partNumber: p.PartNumber, etag: p.ETag, size: p.Size ?? 0 });
      }
      marker = res.IsTruncated ? res.NextPartNumberMarker : undefined;
    } while (marker);
    return parts.sort((a, b) => a.partNumber - b.partNumber);
  }

  async completeMultipartUpload(key: string, uploadId: string, parts: { partNumber: number; etag: string }[]) {
    await this.s3().send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
      }),
    );
  }

  async abortMultipartUpload(key: string, uploadId: string) {
    await this.s3().send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }));
  }

  private clampTtl(seconds: number) {
    return Math.max(60, Math.min(MAX_PRESIGN_SECONDS, Math.floor(seconds)));
  }

  private s3(): S3Client {
    if (!this.client) throw new Error('Object storage is not configured (STORAGE_PROVIDER / credentials).');
    return this.client;
  }
}
