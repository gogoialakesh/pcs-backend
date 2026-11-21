import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../config/prisma.service';
import { CoursesService } from '../courses/courses.service';
import { ObjectStorageService } from '../../common/storage/object-storage.service';
import { MaterialType, Role } from '@prisma/client';
import * as crypto from 'crypto';

export const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/jpeg',
  'image/png',
];

// Fields safe to return to clients — never storageKey
const MATERIAL_PUBLIC_FIELDS = {
  id: true,
  title: true,
  description: true,
  type: true,
  mimeType: true,
  fileSizeBytes: true,
  createdAt: true,
} as const;

/** Files go straight to R2, so the limit is ours, not the hosting platform's. */
export const MAX_MATERIAL_BYTES = 200 * 1024 * 1024;

@Injectable()
export class MaterialsService {
  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private coursesService: CoursesService,
    private storage: ObjectStorageService,
  ) {}

  /**
   * Get a signed URL for accessing a study material.
   * Verifies entitlement before generating URL.
   * Never exposes storage keys.
   */
  async getSignedUrl(materialId: string, userId: string, role: Role): Promise<{ url: string; expiresIn: number }> {
    const material = await this.prisma.studyMaterial.findUnique({
      where: { id: materialId },
      include: {
        lesson: {
          include: {
            module: { include: { subject: { include: { course: true } } } },
          },
        },
      },
    });

    if (!material) {
      throw new NotFoundException({ message: 'Material not found.', code: 'MATERIAL_NOT_FOUND' });
    }

    // Verify entitlement (unless material is free, or caller is staff/teacher)
    if (!material.isPublic && role === Role.STUDENT) {
      const courseId = material.lesson?.module?.subject?.courseId;
      // No course to check against means no access, rather than open access
      {
        const hasEntitlement = !!courseId && (await this.coursesService.verifyEntitlement(userId, courseId));
        if (!hasEntitlement) {
          throw new ForbiddenException({
            message: 'You do not have access to this study material. Please check your subscription.',
            code: 'MATERIAL_ACCESS_DENIED',
          });
        }
      }
    }

    const ttl = this.configService.get<number>('STORAGE_SIGNED_URL_TTL_SECONDS', 3600);

    // Sign for wherever this file was stored (materials keep their provider)
    const url = await this.generateSignedUrl(material, ttl);

    // Increment download count
    await this.prisma.studyMaterial.update({
      where: { id: materialId },
      data: { downloadCount: { increment: 1 } },
    });

    return { url, expiresIn: ttl };
  }

  async getMaterialsForLesson(lessonId: string, userId: string, role: Role) {
    // Verify user has access to this lesson's course
    const lesson = await this.prisma.lesson.findUnique({
      where: { id: lessonId },
      include: {
        module: { include: { subject: true } },
        materials: {
          select: {
            id: true,
            title: true,
            description: true,
            type: true,
            mimeType: true,
            fileSizeBytes: true,
            // Never include storageKey
          },
        },
      },
    });
    if (!lesson) throw new NotFoundException({ message: 'Lesson not found.', code: 'LESSON_NOT_FOUND' });
    if (role === Role.STUDENT && !lesson.isFree) {
      const hasEntitlement = await this.coursesService.verifyEntitlement(userId, lesson.module.subject.courseId);
      if (!hasEntitlement) {
        throw new ForbiddenException({
          message: 'You do not have access to this lesson. Please check your subscription.',
          code: 'MATERIAL_ACCESS_DENIED',
        });
      }
    }
    return lesson.materials;
  }

  /**
   * Step 1 of an upload: a presigned URL the browser PUTs the file to, plus a
   * signed token tying that storage key to this lesson and file type.
   */
  async createUploadUrl(lessonId: string, file: { fileName: string; mimeType: string; fileSize: number }) {
    if (!ALLOWED_MIME_TYPES.includes(file.mimeType)) {
      throw new BadRequestException({ message: 'File type not allowed.', code: 'INVALID_FILE_TYPE' });
    }
    if (file.fileSize > MAX_MATERIAL_BYTES) {
      throw new BadRequestException({
        message: `File exceeds the ${MAX_MATERIAL_BYTES / 1024 / 1024} MB limit.`,
        code: 'FILE_TOO_LARGE',
      });
    }
    const lesson = await this.prisma.lesson.findUnique({ where: { id: lessonId }, select: { id: true } });
    if (!lesson) throw new NotFoundException({ message: 'Lesson not found.', code: 'LESSON_NOT_FOUND' });

    // Non-predictable key; never returned to students
    const storageKey = `materials/${crypto.randomBytes(16).toString('hex')}`;
    return {
      uploadUrl: await this.storage.presignPut(storageKey, file.mimeType),
      uploadToken: this.signUploadToken(lessonId, storageKey, file.mimeType),
      storageKey,
      contentType: file.mimeType,
    };
  }

  /** Step 2: confirm the file landed in storage, then create its record. */
  async completeUpload(lessonId: string, data: {
    storageKey: string;
    uploadToken: string;
    mimeType: string;
    title: string;
    description?: string;
    type?: MaterialType;
  }) {
    const expected = Buffer.from(this.signUploadToken(lessonId, data.storageKey, data.mimeType));
    const given = Buffer.from(data.uploadToken || '');
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
      throw new BadRequestException({ message: 'Invalid upload token.', code: 'INVALID_UPLOAD_TOKEN' });
    }

    const object = await this.storage.headObject(data.storageKey);
    if (!object) {
      throw new BadRequestException({ message: 'The file has not been uploaded yet.', code: 'UPLOAD_NOT_FOUND' });
    }
    if (object.size > MAX_MATERIAL_BYTES) {
      await this.storage.deleteObject(data.storageKey).catch(() => undefined);
      throw new BadRequestException({ message: 'File is too large.', code: 'FILE_TOO_LARGE' });
    }

    const material = await this.prisma.studyMaterial.create({
      data: {
        lessonId,
        title: data.title,
        description: data.description,
        type: data.type || (data.mimeType === 'application/pdf' ? MaterialType.PDF : MaterialType.NOTES),
        storageProvider: this.configService.get<string>('STORAGE_PROVIDER', 'r2'),
        storageKey: data.storageKey,
        mimeType: data.mimeType,
        fileSizeBytes: object.size,
        isPublic: false,
      },
    });
    const { storageKey: _omit, ...safe } = material;
    return safe;
  }

  /** All materials across a student's active enrollments. */
  async getMyMaterials(userId: string) {
    const enrollments = await this.prisma.courseEnrollment.findMany({
      where: { userId, isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      select: { courseId: true },
    });
    return this.prisma.studyMaterial.findMany({
      where: { lesson: { module: { subject: { courseId: { in: enrollments.map((e) => e.courseId) } } } } },
      orderBy: { createdAt: 'desc' },
      select: {
        ...MATERIAL_PUBLIC_FIELDS,
        lesson: {
          select: {
            id: true,
            title: true,
            module: { select: { subject: { select: { title: true, course: { select: { id: true, title: true } } } } } },
          },
        },
      },
    });
  }

  async listAll(search?: string) {
    return this.prisma.studyMaterial.findMany({
      where: search ? { title: { contains: search, mode: 'insensitive' } } : {},
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        ...MATERIAL_PUBLIC_FIELDS,
        downloadCount: true,
        lesson: {
          select: {
            title: true,
            module: { select: { subject: { select: { course: { select: { title: true } } } } } },
          },
        },
      },
    });
  }

  async getCourseIdForMaterial(materialId: string): Promise<string | null> {
    const material = await this.prisma.studyMaterial.findUnique({
      where: { id: materialId },
      select: { lesson: { select: { module: { select: { subject: { select: { courseId: true } } } } } } },
    });
    if (!material) throw new NotFoundException({ message: 'Material not found.', code: 'MATERIAL_NOT_FOUND' });
    return material.lesson?.module.subject.courseId ?? null;
  }

  async deleteMaterial(materialId: string) {
    const material = await this.prisma.studyMaterial.findUnique({ where: { id: materialId } });
    if (!material) throw new NotFoundException({ message: 'Material not found.', code: 'MATERIAL_NOT_FOUND' });
    await this.prisma.studyMaterial.delete({ where: { id: materialId } });
    if (material.storageProvider !== 'local') {
      await this.storage.deleteObject(material.storageKey).catch(() => undefined);
    }
    return { message: 'Material deleted.' };
  }

  private signUploadToken(lessonId: string, storageKey: string, mimeType: string) {
    return crypto
      .createHmac('sha256', this.configService.get<string>('JWT_SECRET') || 'dev-secret')
      .update(`material-upload:${lessonId}:${storageKey}:${mimeType}`)
      .digest('hex');
  }

  private async generateSignedUrl(
    material: { id: string; storageProvider: string; storageKey: string; mimeType: string | null; title: string },
    ttlSeconds: number,
  ): Promise<string> {
    switch (material.storageProvider) {
      case 'local':
        // Files from the old disk-based storage are not available on serverless hosting.
        throw new NotFoundException({ message: 'This file is no longer available. Please ask for it to be re-uploaded.', code: 'MATERIAL_UNAVAILABLE' });

      case 's3':
      case 'r2':
        // Presigned bucket URL; opens inline with the original title as file name
        return this.storage.presignGet(material.storageKey, ttlSeconds, {
          contentType: material.mimeType || 'application/octet-stream',
          contentDisposition: `inline; filename*=UTF-8''${encodeURIComponent(material.title)}`,
        });

      default:
        throw new Error(`Unknown storage provider: ${material.storageProvider}`);
    }
  }
}
