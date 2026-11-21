import { Injectable, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import { CoursesService } from '../courses/courses.service';
import { LessonType, Role } from '@prisma/client';

// Lesson types whose completion we can derive from existing records:
// RECORDED_VIDEO → VideoPlaybackSession, LIVE_CLASS → Attendance.
const TRACKABLE_TYPES: LessonType[] = [LessonType.RECORDED_VIDEO, LessonType.LIVE_CLASS];

@Injectable()
export class StudentService {
  constructor(
    private prisma: PrismaService,
    private coursesService: CoursesService,
  ) {}

  /** Published course tree with per-lesson completion flags. */
  async getLearningView(userId: string, role: Role, courseId: string) {
    if (role === Role.STUDENT && !(await this.coursesService.verifyEntitlement(userId, courseId))) {
      throw new ForbiddenException({
        message: 'You are not enrolled in this course. Please check your subscription.',
        code: 'NOT_ENROLLED',
      });
    }

    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      select: {
        id: true,
        title: true,
        description: true,
        thumbnailUrl: true,
        subjects: {
          where: { isPublished: true },
          orderBy: { order: 'asc' },
          select: {
            id: true,
            title: true,
            modules: {
              where: { isPublished: true },
              orderBy: { order: 'asc' },
              select: {
                id: true,
                title: true,
                lessons: {
                  where: { isPublished: true },
                  orderBy: { order: 'asc' },
                  select: {
                    id: true,
                    title: true,
                    description: true,
                    type: true,
                    durationSeconds: true,
                    isFree: true,
                    video: { select: { id: true, status: true, durationSeconds: true } },
                    liveClass: { select: { id: true, status: true, scheduledStart: true } },
                    _count: { select: { materials: true } },
                    teacher: { select: { displayName: true } },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!course) throw new NotFoundException({ message: 'Course not found.', code: 'COURSE_NOT_FOUND' });

    const lessons = course.subjects.flatMap((s) => s.modules.flatMap((m) => m.lessons));
    const completed = await this.getCompletedLessonIds(userId, lessons);

    return {
      ...course,
      subjects: course.subjects.map((s) => ({
        ...s,
        modules: s.modules.map((m) => ({
          ...m,
          lessons: m.lessons.map((l) => ({ ...l, completed: completed.has(l.id) })),
        })),
      })),
    };
  }

  async getProgress(userId: string) {
    const enrollments = await this.prisma.courseEnrollment.findMany({
      where: { userId, isActive: true },
      orderBy: { enrolledAt: 'desc' },
      select: {
        enrolledAt: true,
        expiresAt: true,
        course: { select: { id: true, title: true, thumbnailUrl: true, targetExam: true } },
      },
    });

    const courseIds = enrollments.map((e) => e.course.id);
    const lessons = await this.prisma.lesson.findMany({
      where: {
        isPublished: true,
        type: { in: TRACKABLE_TYPES },
        module: { isPublished: true, subject: { isPublished: true, courseId: { in: courseIds } } },
      },
      select: {
        id: true,
        video: { select: { id: true } },
        liveClass: { select: { id: true } },
        module: { select: { subject: { select: { courseId: true } } } },
      },
    });

    const completed = await this.getCompletedLessonIds(userId, lessons);

    const [watchSessions, liveAttended, lastWatch, lastAttend] = await Promise.all([
      this.prisma.videoPlaybackSession.count({ where: { userId } }),
      this.prisma.attendance.count({ where: { userId, liveClassId: { not: null } } }),
      this.prisma.videoPlaybackSession.groupBy({
        by: ['videoId'],
        where: { userId },
        _max: { lastHeartbeatAt: true },
      }),
      this.prisma.attendance.findMany({
        where: { userId },
        select: { joinedAt: true, liveClass: { select: { courseId: true } } },
      }),
    ]);

    // Map last-activity timestamps back to courses
    const videoCourse = new Map<string, string>();
    for (const l of lessons) if (l.video) videoCourse.set(l.video.id, l.module.subject.courseId);
    const lastActivity = new Map<string, Date>();
    const bump = (courseId: string | undefined, at: Date | null | undefined) => {
      if (!courseId || !at) return;
      const prev = lastActivity.get(courseId);
      if (!prev || at > prev) lastActivity.set(courseId, at);
    };
    lastWatch.forEach((w) => bump(videoCourse.get(w.videoId), w._max.lastHeartbeatAt));
    lastAttend.forEach((a) => bump(a.liveClass?.courseId, a.joinedAt));

    const courses = enrollments.map((e) => {
      const courseLessons = lessons.filter((l) => l.module.subject.courseId === e.course.id);
      const done = courseLessons.filter((l) => completed.has(l.id)).length;
      return {
        course: e.course,
        enrolledAt: e.enrolledAt,
        expiresAt: e.expiresAt,
        completedLessons: done,
        totalLessons: courseLessons.length,
        percent: courseLessons.length ? Math.round((done / courseLessons.length) * 100) : 0,
        lastActivityAt: lastActivity.get(e.course.id) ?? null,
      };
    });

    return {
      courses,
      totals: {
        enrolledCourses: enrollments.length,
        completedLessons: completed.size,
        watchSessions,
        liveClassesAttended: liveAttended,
      },
    };
  }

  private async getCompletedLessonIds(
    userId: string,
    lessons: { id: string; video: { id: string } | null; liveClass: { id: string } | null }[],
  ): Promise<Set<string>> {
    const videoIds = lessons.flatMap((l) => (l.video ? [l.video.id] : []));
    const liveClassIds = lessons.flatMap((l) => (l.liveClass ? [l.liveClass.id] : []));
    const lessonIds = lessons.map((l) => l.id);

    const [watched, attended] = await Promise.all([
      this.prisma.videoPlaybackSession.findMany({
        where: { userId, videoId: { in: videoIds } },
        distinct: ['videoId'],
        select: { videoId: true },
      }),
      this.prisma.attendance.findMany({
        where: { userId, OR: [{ liveClassId: { in: liveClassIds } }, { lessonId: { in: lessonIds } }] },
        select: { liveClassId: true, lessonId: true },
      }),
    ]);

    const watchedVideos = new Set(watched.map((w) => w.videoId));
    const attendedClasses = new Set(attended.map((a) => a.liveClassId));
    const attendedLessons = new Set(attended.map((a) => a.lessonId));

    return new Set(
      lessons
        .filter((l) =>
          (l.video && watchedVideos.has(l.video.id)) ||
          (l.liveClass && attendedClasses.has(l.liveClass.id)) ||
          attendedLessons.has(l.id))
        .map((l) => l.id),
    );
  }
}
