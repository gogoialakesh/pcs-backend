import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../config/prisma.service';
import { ObjectStorageService } from '../../common/storage/object-storage.service';
import { getPaginationParams, buildPaginatedResult } from '../../common/utils/pagination.util';
import { CourseType, LessonType, Role } from '@prisma/client';
import * as crypto from 'crypto';

export const THUMBNAIL_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024;

@Injectable()
export class CoursesService {
  constructor(
    private prisma: PrismaService,
    private storage: ObjectStorageService,
    private configService: ConfigService,
  ) {}

  // ─── Public course listing ─────────────────────────────────
  async findPublished(query: {
    page?: number;
    limit?: number;
    search?: string;
    targetExam?: string;
    level?: string;
    language?: string;
    price?: 'free' | 'paid';
    type?: CourseType;
    sort?: 'featured' | 'newest' | 'price_asc' | 'price_desc';
  }) {
    const { skip, take } = getPaginationParams(query);
    const where: any = { isPublished: true, AND: [] };
    if (query.type) where.type = query.type;
    if (query.targetExam) where.targetExam = query.targetExam;
    if (query.level) where.level = query.level;
    if (query.language) where.language = query.language;
    if (query.price === 'free') where.AND.push({ OR: [{ price: 0 }, { discountPrice: 0 }] });
    if (query.price === 'paid') where.AND.push({ price: { gt: 0 } }, { OR: [{ discountPrice: null }, { discountPrice: { gt: 0 } }] });
    if (query.search) {
      where.AND.push({
        OR: [
          { title: { contains: query.search, mode: 'insensitive' } },
          { shortDesc: { contains: query.search, mode: 'insensitive' } },
          { description: { contains: query.search, mode: 'insensitive' } },
          { targetExam: { contains: query.search, mode: 'insensitive' } },
        ],
      });
    }
    const orderBy: any[] = {
      newest: [{ createdAt: 'desc' }],
      price_asc: [{ price: 'asc' }, { createdAt: 'desc' }],
      price_desc: [{ price: 'desc' }, { createdAt: 'desc' }],
      featured: [{ isFeatured: 'desc' }, { createdAt: 'desc' }],
    }[query.sort || 'featured'] || [{ isFeatured: 'desc' }, { createdAt: 'desc' }];

    const [courses, total] = await Promise.all([
      this.prisma.course.findMany({
        where,
        skip,
        take,
        orderBy,
        select: {
          id: true,
          title: true,
          slug: true,
          type: true,
          shortDesc: true,
          thumbnailUrl: true,
          targetExam: true,
          targetYear: true,
          language: true,
          level: true,
          durationMonths: true,
          totalLessons: true,
          price: true,
          discountPrice: true,
          currency: true,
          isFeatured: true,
          _count: { select: { enrollments: true } },
          subjects: { where: { isPublished: true }, orderBy: { order: 'asc' }, select: { title: true } },
        },
      }),
      this.prisma.course.count({ where }),
    ]);

    // Course.totalLessons is not maintained, so count what students can actually see.
    const lessons = await this.prisma.lesson.findMany({
      where: {
        isPublished: true,
        module: { isPublished: true, subject: { isPublished: true, courseId: { in: courses.map((c) => c.id) } } },
      },
      select: { module: { select: { subject: { select: { courseId: true } } } } },
    });
    const lessonCounts = new Map<string, number>();
    for (const l of lessons) {
      const id = l.module.subject.courseId;
      lessonCounts.set(id, (lessonCounts.get(id) || 0) + 1);
    }
    const withCounts = courses.map((c) => ({ ...c, totalLessons: lessonCounts.get(c.id) || 0 }));

    return buildPaginatedResult(withCounts, total, query.page || 1, take);
  }

  /** Distinct filter values across published courses, for catalog dropdowns. */
  async getCatalogFilters() {
    const courses = await this.prisma.course.findMany({
      where: { isPublished: true },
      select: { targetExam: true, level: true, language: true },
    });
    const distinct = (values: (string | null)[]) =>
      [...new Set(values.filter((v): v is string => !!v))].sort();
    return {
      exams: distinct(courses.map((c) => c.targetExam)),
      levels: distinct(courses.map((c) => c.level)),
      languages: distinct(courses.map((c) => c.language)),
    };
  }

  /** Public course page by id — published content only (drafts never leave the admin API). */
  async findPublicById(id: string) {
    const course = await this.prisma.course.findUnique({ where: { id }, select: { slug: true, isPublished: true } });
    if (!course || !course.isPublished) {
      throw new NotFoundException({ message: 'Course not found.', code: 'COURSE_NOT_FOUND' });
    }
    const { isEnrolled: _i, enrollmentExpiry: _e, ...publicCourse } = await this.findBySlug(course.slug);
    return publicCourse;
  }

  /** The public preview's video, if the course is published and the video is ready to stream. */
  async getPreviewVideo(courseId: string) {
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      select: { isPublished: true, previewLesson: { select: { video: true } } },
    });
    const video = course?.previewLesson?.video;
    if (!course?.isPublished || !video || video.status !== 'READY') {
      throw new NotFoundException({ message: 'This course has no preview video.', code: 'PREVIEW_NOT_FOUND' });
    }
    return video;
  }

  // ─── Admin course listing ──────────────────────────────────
  async findAllAdmin(query: {
    page?: number;
    limit?: number;
    search?: string;
  }) {
    const { skip, take } = getPaginationParams(query);
    const where: any = {};
    if (query.search) {
      where.OR = [
        { title: { contains: query.search, mode: 'insensitive' } },
        { description: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    const [courses, total] = await Promise.all([
      this.prisma.course.findMany({
        where,
        skip,
        take,
        orderBy: [{ createdAt: 'desc' }],
        include: {
          _count: { select: { enrollments: true, subjects: true } },
        },
      }),
      this.prisma.course.count({ where }),
    ]);
    return buildPaginatedResult(courses, total, query.page || 1, take);
  }

  async findBySlug(slug: string, userId?: string) {
    const course = await this.prisma.course.findUnique({
      where: { slug },
      include: {
        subjects: {
          where: { isPublished: true },
          orderBy: { order: 'asc' },
          include: {
            modules: {
              where: { isPublished: true },
              orderBy: { order: 'asc' },
              include: {
                lessons: {
                  where: { isPublished: true },
                  orderBy: { order: 'asc' },
                  select: {
                    id: true,
                    title: true,
                    type: true,
                    order: true,
                    isFree: true,
                    durationSeconds: true,
                    // Don't include video details here — require entitlement check
                  },
                },
              },
            },
            teachers: {
              include: {
                teacher: {
                  select: { firstName: true, lastName: true, displayName: true, avatarUrl: true, specialization: true },
                },
              },
            },
          },
        },
        previewLesson: { select: { video: { select: { status: true } } } },
      },
    });
    if (!course || !course.isPublished) {
      throw new NotFoundException({ message: 'Course not found.', code: 'COURSE_NOT_FOUND' });
    }
    const { thumbnailKey: _key, previewLessonId: _p, previewLesson, ...publicFields } = course;
    const hasPreviewVideo = previewLesson?.video?.status === 'READY';

    // Check enrollment if userId provided
    let isEnrolled = false;
    let enrollmentExpiry: Date | null = null;
    if (userId) {
      const enrollment = await this.prisma.courseEnrollment.findUnique({
        where: { userId_courseId: { userId, courseId: course.id } },
      });
      isEnrolled = enrollment?.isActive ?? false;
      enrollmentExpiry = enrollment?.expiresAt ?? null;
    }

    return { ...publicFields, hasPreviewVideo, isEnrolled, enrollmentExpiry };
  }

  async findById(id: string) {
    const course = await this.prisma.course.findUnique({
      where: { id },
      include: {
        subjects: {
          orderBy: { order: 'asc' },
          include: {
            teachers: {
              include: { teacher: { select: { id: true, firstName: true, lastName: true, displayName: true } } },
            },
            modules: {
              orderBy: { order: 'asc' },
              include: {
                lessons: {
                  orderBy: { order: 'asc' },
                  include: {
                    video: { select: { id: true, status: true, title: true, durationSeconds: true, thumbnailUrl: true, providerName: true } },
                    _count: { select: { materials: true } },
                  },
                },
              },
            },
          },
        },
        _count: { select: { enrollments: true, liveClasses: true } },
      },
    });
    if (!course) throw new NotFoundException({ message: 'Course not found.', code: 'COURSE_NOT_FOUND' });
    return course;
  }

  async create(data: {
    title: string;
    type?: CourseType;
    description?: string;
    shortDesc?: string;
    targetExam?: string;
    targetYear?: number;
    language?: string;
    level?: string;
    durationMonths?: number;
    price: number;
    discountPrice?: number;
  }) {
    this.assertValidDiscount(data.price, data.discountPrice);
    const slug = this.generateSlug(data.title);
    const exists = await this.prisma.course.findUnique({ where: { slug } });
    if (exists) {
      throw new ConflictException({ message: 'A course with this title already exists.', code: 'SLUG_CONFLICT' });
    }
    return this.prisma.course.create({
      data: { ...data, slug, price: data.price, discountPrice: data.discountPrice },
    });
  }

  async update(id: string, data: Partial<{
    title: string;
    description: string;
    shortDesc: string;
    thumbnailUrl: string;
    bannerUrl: string;
    isPublished: boolean;
    isFeatured: boolean;
    price: number;
    discountPrice: number | null;
    maxDevices: number;
    maxConcurrent: number;
    previewLessonId: string | null;
  }>) {
    const course = await this.prisma.course.findUnique({ where: { id } });
    if (!course) throw new NotFoundException({ message: 'Course not found.', code: 'COURSE_NOT_FOUND' });
    if (data.price !== undefined || data.discountPrice !== undefined) {
      const price = data.price ?? Number(course.price);
      const discountPrice = data.discountPrice !== undefined
        ? data.discountPrice
        : course.discountPrice != null ? Number(course.discountPrice) : null;
      this.assertValidDiscount(price, discountPrice);
    }
    if (data.previewLessonId) await this.assertPreviewLesson(id, data.previewLessonId);
    // A manually entered URL replaces any uploaded thumbnail.
    const thumbnail = data.thumbnailUrl !== undefined ? { thumbnailKey: null } : {};
    if (data.isPublished && !course.isPublished) {
      await this.assertReadyToPublish({ ...course, ...data });
    }
    const updated = await this.prisma.course.update({ where: { id }, data: { ...data, ...thumbnail } });
    if (data.thumbnailUrl !== undefined && course.thumbnailKey) {
      await this.storage.deleteObject(course.thumbnailKey).catch(() => undefined);
    }
    return updated;
  }

  /** The preview must be a lesson of this course with a video that has finished processing. */
  private async assertPreviewLesson(courseId: string, lessonId: string) {
    const lesson = await this.prisma.lesson.findUnique({
      where: { id: lessonId },
      select: { module: { select: { subject: { select: { courseId: true } } } }, video: { select: { status: true } } },
    });
    if (!lesson || lesson.module.subject.courseId !== courseId) {
      throw new BadRequestException({ message: 'The preview must be a lesson of this course.', code: 'INVALID_PREVIEW_LESSON' });
    }
    if (lesson.video?.status !== 'READY') {
      throw new BadRequestException({ message: 'The preview lesson\'s video is not ready yet.', code: 'PREVIEW_VIDEO_NOT_READY' });
    }
  }

  /** Students judge a course by its thumbnail and preview, so both are required to publish. */
  private async assertReadyToPublish(course: { id: string; type: CourseType; thumbnailUrl: string | null; previewLessonId: string | null }) {
    if (!course.thumbnailUrl) {
      throw new BadRequestException({ message: 'Add a course thumbnail before publishing.', code: 'THUMBNAIL_REQUIRED' });
    }
    // A live course has no videos until its first class has been recorded, so its preview is optional.
    if (course.type === CourseType.LIVE && !course.previewLessonId) return;
    if (!course.previewLessonId) {
      throw new BadRequestException({ message: 'Choose a preview video before publishing.', code: 'PREVIEW_VIDEO_REQUIRED' });
    }
    await this.assertPreviewLesson(course.id, course.previewLessonId);
  }

  // ─── Thumbnail upload ──────────────────────────────────────
  // 1) presigned URL  2) browser PUTs the image to storage  3) complete

  async createThumbnailUploadUrl(courseId: string, file: { mimeType: string; fileSize: number }) {
    if (!THUMBNAIL_MIME_TYPES.includes(file.mimeType)) {
      throw new BadRequestException({ message: 'Thumbnail must be a JPG, PNG or WebP image.', code: 'INVALID_FILE_TYPE' });
    }
    if (file.fileSize > MAX_THUMBNAIL_BYTES) {
      throw new BadRequestException({
        message: `Thumbnail exceeds the ${MAX_THUMBNAIL_BYTES / 1024 / 1024} MB limit.`,
        code: 'FILE_TOO_LARGE',
      });
    }
    const course = await this.prisma.course.findUnique({ where: { id: courseId }, select: { id: true } });
    if (!course) throw new NotFoundException({ message: 'Course not found.', code: 'COURSE_NOT_FOUND' });

    const storageKey = `course-thumbnails/${crypto.randomBytes(16).toString('hex')}`;
    return {
      uploadUrl: await this.storage.presignPut(storageKey, file.mimeType),
      uploadToken: this.signThumbnailToken(courseId, storageKey, file.mimeType),
      storageKey,
      contentType: file.mimeType,
    };
  }

  async completeThumbnailUpload(courseId: string, data: { storageKey: string; uploadToken: string; mimeType: string }) {
    const expected = Buffer.from(this.signThumbnailToken(courseId, data.storageKey, data.mimeType));
    const given = Buffer.from(data.uploadToken || '');
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
      throw new BadRequestException({ message: 'Invalid upload token.', code: 'INVALID_UPLOAD_TOKEN' });
    }
    const object = await this.storage.headObject(data.storageKey);
    if (!object) {
      throw new BadRequestException({ message: 'The image has not been uploaded yet.', code: 'UPLOAD_NOT_FOUND' });
    }
    if (object.size > MAX_THUMBNAIL_BYTES) {
      await this.storage.deleteObject(data.storageKey).catch(() => undefined);
      throw new BadRequestException({ message: 'Image is too large.', code: 'FILE_TOO_LARGE' });
    }

    const course = await this.prisma.course.findUnique({ where: { id: courseId }, select: { thumbnailKey: true } });
    if (!course) throw new NotFoundException({ message: 'Course not found.', code: 'COURSE_NOT_FOUND' });
    const updated = await this.prisma.course.update({
      where: { id: courseId },
      data: {
        thumbnailKey: data.storageKey,
        // Served by GET /courses/:id/thumbnail; the version busts browser caches on replace.
        thumbnailUrl: `/api/v1/courses/${courseId}/thumbnail?v=${Date.now()}`,
      },
      select: { id: true, thumbnailUrl: true },
    });
    if (course.thumbnailKey) await this.storage.deleteObject(course.thumbnailKey).catch(() => undefined);
    return updated;
  }

  /** Short-lived signed URL for an uploaded thumbnail, or null if the course has none. */
  async getThumbnailUrl(courseId: string): Promise<string | null> {
    const course = await this.prisma.course.findUnique({ where: { id: courseId }, select: { thumbnailKey: true } });
    if (!course?.thumbnailKey) return null;
    return this.storage.presignGet(course.thumbnailKey, 3600);
  }

  private signThumbnailToken(courseId: string, storageKey: string, mimeType: string) {
    return crypto
      .createHmac('sha256', this.configService.get<string>('JWT_SECRET') || 'dev-secret')
      .update(`course-thumbnail:${courseId}:${storageKey}:${mimeType}`)
      .digest('hex');
  }

  // discountPrice is the selling price after discount, so it must be below the full price
  private assertValidDiscount(price: number, discountPrice?: number | null) {
    if (discountPrice != null && discountPrice >= price) {
      throw new BadRequestException({
        message: 'Discounted price must be lower than the original price.',
        code: 'INVALID_DISCOUNT',
      });
    }
  }

  // ─── Subject CRUD ──────────────────────────────────────────
  async createSubject(courseId: string, data: {
    title: string;
    description?: string;
    order?: number;
  }) {
    const course = await this.prisma.course.findUnique({ where: { id: courseId } });
    if (!course) throw new NotFoundException({ message: 'Course not found.', code: 'COURSE_NOT_FOUND' });
    const slug = this.generateSlug(data.title);
    return this.prisma.subject.create({
      data: { ...data, slug, courseId },
    });
  }

  async createModule(subjectId: string, data: {
    title: string;
    description?: string;
    order?: number;
  }) {
    const subject = await this.prisma.subject.findUnique({ where: { id: subjectId } });
    if (!subject) throw new NotFoundException({ message: 'Subject not found.', code: 'SUBJECT_NOT_FOUND' });
    return this.prisma.module.create({ data: { ...data, subjectId } });
  }

  async createLesson(moduleId: string, data: {
    title: string;
    description?: string;
    type: any;
    order?: number;
    isFree?: boolean;
    teacherId?: string;
  }) {
    const module = await this.prisma.module.findUnique({
      where: { id: moduleId },
      include: { subject: { select: { course: { select: { type: true } } } } },
    });
    if (!module) throw new NotFoundException({ message: 'Module not found.', code: 'MODULE_NOT_FOUND' });
    this.assertLessonTypeAllowed(module.subject.course.type, data.type);
    return this.prisma.lesson.create({ data: { ...data, moduleId } });
  }

  /** Recorded courses hold uploaded videos; live courses hold live classes and their automatic recordings. */
  private assertLessonTypeAllowed(courseType: CourseType, lessonType: LessonType) {
    if (courseType === CourseType.LIVE && lessonType === LessonType.RECORDED_VIDEO) {
      throw new BadRequestException({
        message: 'This is a live course — videos cannot be uploaded to it. Recordings of its live classes are added automatically.',
        code: 'LIVE_COURSE_NO_UPLOADS',
      });
    }
    if (courseType === CourseType.RECORDED && lessonType === LessonType.LIVE_CLASS) {
      throw new BadRequestException({
        message: 'This is a recorded course — live classes can only be added to a live course.',
        code: 'RECORDED_COURSE_NO_LIVE',
      });
    }
  }

  /** Live classes may only be scheduled for a course of type LIVE. */
  async assertLiveCourse(courseId: string) {
    const course = await this.prisma.course.findUnique({ where: { id: courseId }, select: { type: true } });
    if (!course) throw new NotFoundException({ message: 'Course not found.', code: 'COURSE_NOT_FOUND' });
    if (course.type !== CourseType.LIVE) {
      throw new BadRequestException({
        message: 'Live classes can only be scheduled for a live course. This course is a recorded course.',
        code: 'RECORDED_COURSE_NO_LIVE',
      });
    }
  }

  async updateLesson(lessonId: string, data: Partial<{
    title: string;
    description: string;
    isPublished: boolean;
    isFree: boolean;
    order: number;
  }>) {
    return this.prisma.lesson.update({ where: { id: lessonId }, data });
  }

  // ─── Teacher assignment ────────────────────────────────────
  /** Assign a teacher (by User id or TeacherProfile id) to a subject. */
  async assignTeacher(subjectId: string, teacherUserOrProfileId: string) {
    const courseId = await this.getCourseIdForSubject(subjectId);
    const profile = await this.prisma.teacherProfile.findFirst({
      where: { OR: [{ userId: teacherUserOrProfileId }, { id: teacherUserOrProfileId }] },
      select: { id: true },
    });
    if (!profile) {
      throw new NotFoundException({ message: 'Teacher profile not found.', code: 'TEACHER_PROFILE_NOT_FOUND' });
    }
    return this.prisma.teacherSubject.upsert({
      where: { teacherId_subjectId: { teacherId: profile.id, subjectId } },
      update: {},
      create: { teacherId: profile.id, subjectId, courseId },
    });
  }

  async unassignTeacher(subjectId: string, teacherProfileId: string) {
    await this.prisma.teacherSubject.deleteMany({ where: { subjectId, teacherId: teacherProfileId } });
    return { message: 'Teacher unassigned.' };
  }

  // ─── Teacher ownership ─────────────────────────────────────
  // Lesson/TeacherSubject/LiveClass.teacherId reference TeacherProfile.id, not User.id.
  async getTeacherProfileId(userId: string): Promise<string> {
    const profile = await this.prisma.teacherProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!profile) {
      throw new NotFoundException({ message: 'Teacher profile not found.', code: 'TEACHER_PROFILE_NOT_FOUND' });
    }
    return profile.id;
  }

  /** Courses a teacher is linked to, via assigned subjects or authored lessons. */
  async getTeacherCourseIds(teacherProfileId: string): Promise<string[]> {
    const [assigned, lessons] = await Promise.all([
      this.prisma.teacherSubject.findMany({
        where: { teacherId: teacherProfileId },
        select: { courseId: true },
      }),
      this.prisma.lesson.findMany({
        where: { teacherId: teacherProfileId },
        select: { module: { select: { subject: { select: { courseId: true } } } } },
      }),
    ]);
    return Array.from(new Set([
      ...assigned.map((a) => a.courseId),
      ...lessons.map((l) => l.module.subject.courseId),
    ]));
  }

  async assertTeacherOwnsCourse(teacherProfileId: string, courseId: string) {
    const courseIds = await this.getTeacherCourseIds(teacherProfileId);
    if (!courseIds.includes(courseId)) {
      throw new ForbiddenException({
        message: 'You are not assigned to this course.',
        code: 'COURSE_NOT_ASSIGNED',
      });
    }
  }

  /** Admin/staff may edit any course; teachers only courses they are linked to. */
  async assertCanEditCourse(user: { id: string; role: Role }, courseId: string) {
    if (user.role !== Role.TEACHER) return;
    const teacherProfileId = await this.getTeacherProfileId(user.id);
    await this.assertTeacherOwnsCourse(teacherProfileId, courseId);
  }

  async getCourseIdForSubject(subjectId: string): Promise<string> {
    const subject = await this.prisma.subject.findUnique({ where: { id: subjectId }, select: { courseId: true } });
    if (!subject) throw new NotFoundException({ message: 'Subject not found.', code: 'SUBJECT_NOT_FOUND' });
    return subject.courseId;
  }

  async getCourseIdForModule(moduleId: string): Promise<string> {
    const module = await this.prisma.module.findUnique({
      where: { id: moduleId },
      select: { subject: { select: { courseId: true } } },
    });
    if (!module) throw new NotFoundException({ message: 'Module not found.', code: 'MODULE_NOT_FOUND' });
    return module.subject.courseId;
  }

  async getCourseIdForLesson(lessonId: string): Promise<string> {
    const lesson = await this.prisma.lesson.findUnique({
      where: { id: lessonId },
      select: { module: { select: { subject: { select: { courseId: true } } } } },
    });
    if (!lesson) throw new NotFoundException({ message: 'Lesson not found.', code: 'LESSON_NOT_FOUND' });
    return lesson.module.subject.courseId;
  }

  // ─── Enrollment / Entitlement ──────────────────────────────
  async enrollStudent(userId: string, courseId: string, expiresAt?: Date, source = 'payment') {
    const course = await this.prisma.course.findUnique({ where: { id: courseId } });
    if (!course) throw new NotFoundException({ message: 'Course not found.', code: 'COURSE_NOT_FOUND' });

    return this.prisma.courseEnrollment.upsert({
      where: { userId_courseId: { userId, courseId } },
      create: { userId, courseId, isActive: true, expiresAt, source },
      update: { isActive: true, expiresAt, source },
    });
  }

  /**
   * Verify that a student has active entitlement to a course.
   * Always call this server-side before granting access to content.
   */
  async verifyEntitlement(userId: string, courseId: string): Promise<boolean> {
    const enrollment = await this.prisma.courseEnrollment.findUnique({
      where: { userId_courseId: { userId, courseId } },
    });
    if (!enrollment || !enrollment.isActive) return false;
    if (enrollment.expiresAt && enrollment.expiresAt < new Date()) {
      // Expire the enrollment
      await this.prisma.courseEnrollment.update({
        where: { id: enrollment.id },
        data: { isActive: false },
      });
      return false;
    }
    return true;
  }

  async getStudentCourses(userId: string) {
    return this.prisma.courseEnrollment.findMany({
      where: { userId, isActive: true },
      include: {
        course: {
          select: {
            id: true,
            title: true,
            slug: true,
            thumbnailUrl: true,
            targetExam: true,
            totalLessons: true,
          },
        },
      },
      orderBy: { enrolledAt: 'desc' },
    });
  }

  async getAdminStats() {
    const [totalCourses, publishedCourses, totalEnrollments, activeEnrollments] = await Promise.all([
      this.prisma.course.count(),
      this.prisma.course.count({ where: { isPublished: true } }),
      this.prisma.courseEnrollment.count(),
      this.prisma.courseEnrollment.count({ where: { isActive: true } }),
    ]);
    return { totalCourses, publishedCourses, totalEnrollments, activeEnrollments };
  }

  private generateSlug(title: string): string {
    return title
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .trim()
      .substring(0, 100);
  }
}
