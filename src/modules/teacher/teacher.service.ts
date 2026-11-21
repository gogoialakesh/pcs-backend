import { Injectable, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import { CoursesService } from '../courses/courses.service';
import { LiveService } from '../live/live.service';

@Injectable()
export class TeacherService {
  constructor(
    private prisma: PrismaService,
    private coursesService: CoursesService,
    private liveService: LiveService,
  ) {}

  // All teacher-owned records (Lesson, LiveClass, TeacherSubject) key on TeacherProfile.id,
  // so every method resolves the profile id from the authenticated User id first.
  private resolveTeacherProfileId(userId: string) {
    return this.coursesService.getTeacherProfileId(userId);
  }

  async getDashboardOverview(userId: string) {
    const teacherId = await this.resolveTeacherProfileId(userId);
    const todayStart = new Date(new Date().setHours(0, 0, 0, 0));
    const courseIds = await this.coursesService.getTeacherCourseIds(teacherId);

    const [totalVideos, upcomingLiveClasses, totalStudents] = await Promise.all([
      this.prisma.lesson.count({
        where: { teacherId, type: 'RECORDED_VIDEO', video: { isNot: null } },
      }),
      this.prisma.liveClass.findMany({
        where: {
          teacherId,
          scheduledStart: { gte: todayStart },
          status: { in: ['SCHEDULED', 'LIVE'] },
        },
        orderBy: { scheduledStart: 'asc' },
        take: 5,
        include: { subject: true, course: { select: { title: true } } },
      }),
      this.prisma.courseEnrollment
        .findMany({
          where: { courseId: { in: courseIds }, isActive: true },
          distinct: ['userId'],
          select: { userId: true },
        })
        .then((rows) => rows.length),
    ]);

    return {
      stats: {
        activeCourses: courseIds.length,
        totalStudents,
        totalVideos,
        upcomingLiveClassesCount: upcomingLiveClasses.length,
      },
      upcomingLiveClasses,
    };
  }

  async getMyCourses(userId: string) {
    const teacherId = await this.resolveTeacherProfileId(userId);
    const courseIds = await this.coursesService.getTeacherCourseIds(teacherId);
    const courses = await this.prisma.course.findMany({
      where: { id: { in: courseIds } },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { enrollments: true, subjects: true } } },
    });
    // The storage key is internal; clients load the thumbnail through thumbnailUrl
    return courses.map(({ thumbnailKey: _key, ...course }) => course);
  }

  async getCourseContent(userId: string, courseId: string) {
    const teacherId = await this.resolveTeacherProfileId(userId);
    await this.coursesService.assertTeacherOwnsCourse(teacherId, courseId);

    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      include: {
        subjects: {
          orderBy: { order: 'asc' },
          include: {
            modules: {
              orderBy: { order: 'asc' },
              include: {
                lessons: {
                  orderBy: { order: 'asc' },
                  include: {
                    video: { select: { id: true, title: true, status: true, durationSeconds: true } },
                    teacher: { select: { id: true, displayName: true } },
                    _count: { select: { materials: true } },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!course) return null;
    const { thumbnailKey: _key, ...publicFields } = course;
    return publicFields;
  }

  async getMyStudents(userId: string) {
    const teacherId = await this.resolveTeacherProfileId(userId);
    const courseIds = await this.coursesService.getTeacherCourseIds(teacherId);

    return this.prisma.courseEnrollment.findMany({
      where: { courseId: { in: courseIds }, isActive: true },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            phone: true,
            lastLoginAt: true,
            studentProfile: {
              select: { firstName: true, lastName: true, avatarUrl: true },
            },
          },
        },
        course: { select: { id: true, title: true } },
      },
      orderBy: { enrolledAt: 'desc' },
      distinct: ['userId'],
      take: 2000, // newest enrolments first
    });
  }

  async getMyVideos(userId: string) {
    const teacherId = await this.resolveTeacherProfileId(userId);
    return this.prisma.video.findMany({
      where: { lesson: { teacherId } },
      include: {
        lesson: {
          include: {
            module: {
              include: {
                subject: {
                  include: { course: { select: { title: true } } },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async scheduleLiveClass(userId: string, data: {
    courseId: string;
    subjectId?: string;
    title: string;
    description?: string;
    scheduledStart: Date;
    scheduledEnd: Date;
    maxParticipants?: number;
    isRecorded?: boolean;
  }) {
    const teacherId = await this.resolveTeacherProfileId(userId);
    await this.coursesService.assertTeacherOwnsCourse(teacherId, data.courseId);
    if (data.subjectId && (await this.coursesService.getCourseIdForSubject(data.subjectId)) !== data.courseId) {
      throw new ForbiddenException({ message: 'Subject does not belong to this course.', code: 'SUBJECT_MISMATCH' });
    }
    return this.liveService.createLiveClass(teacherId, data);
  }

  async getClassAttendance(userId: string, classId: string) {
    const teacherId = await this.resolveTeacherProfileId(userId);
    const liveClass = await this.prisma.liveClass.findUnique({
      where: { id: classId },
      select: { teacherId: true },
    });
    if (!liveClass) {
      throw new NotFoundException({ message: 'Live class not found.', code: 'LIVE_CLASS_NOT_FOUND' });
    }
    if (liveClass.teacherId !== teacherId) {
      throw new ForbiddenException({ message: 'Not authorized.', code: 'NOT_AUTHORIZED' });
    }
    return this.liveService.getAttendance(classId);
  }

  async getAnalytics(userId: string) {
    const teacherId = await this.resolveTeacherProfileId(userId);
    const [classes, videos] = await Promise.all([
      this.prisma.liveClass.findMany({
        where: { teacherId },
        orderBy: { scheduledStart: 'desc' },
        take: 20,
        select: {
          id: true,
          title: true,
          status: true,
          scheduledStart: true,
          _count: { select: { attendances: true } },
        },
      }),
      this.prisma.video.findMany({
        where: { lesson: { teacherId } },
        orderBy: { viewCount: 'desc' },
        take: 20,
        select: { id: true, title: true, viewCount: true, status: true },
      }),
    ]);

    return {
      classes: classes.map((c) => ({ ...c, attendanceCount: c._count.attendances })),
      videos,
    };
  }

  async getProfile(userId: string) {
    const profile = await this.prisma.teacherProfile.findUnique({
      where: { userId },
      include: { user: { select: { email: true, phone: true } } },
    });
    if (!profile) {
      throw new NotFoundException({ message: 'Teacher profile not found.', code: 'TEACHER_PROFILE_NOT_FOUND' });
    }
    return profile;
  }

  async updateProfile(userId: string, data: {
    firstName: string;
    lastName: string;
    displayName?: string;
    bio?: string;
    qualification?: string;
    specialization?: string[] | string;
    experience?: number;
  }) {
    const specialization = Array.isArray(data.specialization)
      ? data.specialization
      : (data.specialization || '').split(',').map((s) => s.trim()).filter(Boolean);

    const fields = {
      firstName: data.firstName,
      lastName: data.lastName,
      displayName: data.displayName || `${data.firstName} ${data.lastName}`,
      bio: data.bio,
      qualification: data.qualification,
      experience: data.experience,
      specialization,
    };

    return this.prisma.teacherProfile.upsert({
      where: { userId },
      update: fields,
      create: { userId, ...fields },
    });
  }
}
