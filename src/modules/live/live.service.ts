import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationEmailService } from '../../common/email/notification-email.service';
import { PrismaService } from '../../config/prisma.service';
import { CoursesService } from '../courses/courses.service';
import { SecurityService } from '../security/security.service';
import { LiveRecordingService } from './live-recording.service';
import { SecurityEventType, LiveClassStatus, Role } from '@prisma/client';
import * as crypto from 'crypto';

/**
 * LiveKit token generation interface.
 *
 * We implement JWT-based token generation directly (compliant with LiveKit's
 * token spec) to avoid dependency on the large livekit-server-sdk package
 * during development. In production, replace with official SDK:
 *   import { AccessToken } from 'livekit-server-sdk';
 *
 * See: https://docs.livekit.io/home/get-started/authentication/
 */
interface LiveKitGrant {
  room?: string;
  roomJoin?: boolean;
  roomCreate?: boolean;
  roomAdmin?: boolean;
  canPublish?: boolean;
  canSubscribe?: boolean;
  canPublishData?: boolean;
}

function generateLiveKitToken(
  apiKey: string,
  apiSecret: string,
  identity: string,
  name: string,
  grants: LiveKitGrant,
  ttlSeconds = 7200,
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = {
    iss: apiKey,
    sub: identity,
    name,
    nbf: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    video: grants,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${header}.${payloadB64}`;
  const signature = crypto
    .createHmac('sha256', apiSecret)
    .update(signingInput)
    .digest('base64url');
  return `${signingInput}.${signature}`;
}

@Injectable()
export class LiveService {
  private readonly logger = new Logger(LiveService.name);

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private coursesService: CoursesService,
    private securityService: SecurityService,
    private notifications: NotificationEmailService,
    private recording: LiveRecordingService,
  ) {}

  // ─── Teacher identity ──────────────────────────────────────
  // LiveClass.teacherId references TeacherProfile.id, while JWTs carry User.id.
  // Accepts either a User id or a TeacherProfile id and returns the profile id.
  async getTeacherProfileId(userOrProfileId: string): Promise<string> {
    const profile = await this.prisma.teacherProfile.findFirst({
      where: { OR: [{ userId: userOrProfileId }, { id: userOrProfileId }] },
      select: { id: true },
    });
    if (!profile) {
      throw new NotFoundException({ message: 'Teacher profile not found.', code: 'TEACHER_PROFILE_NOT_FOUND' });
    }
    return profile.id;
  }

  // ─── Teacher: Create live class ────────────────────────────
  async createLiveClass(teacherId: string, data: {
    courseId: string;
    subjectId?: string;
    title: string;
    description?: string;
    scheduledStart: Date;
    scheduledEnd: Date;
    maxParticipants?: number;
    isRecorded?: boolean;
  }) {
    // The course must exist and be a live course (recorded courses hold uploaded videos only)
    await this.coursesService.assertLiveCourse(data.courseId);

    const roomName = `live_${data.courseId}_${crypto.randomBytes(6).toString('hex')}`;

    const liveClass = await this.prisma.liveClass.create({
      data: {
        ...data,
        teacherId,
        livekitRoomName: roomName,
        status: LiveClassStatus.SCHEDULED,
      },
    });
    this.notifications.liveClassScheduled(liveClass.id);
    return liveClass;
  }

  // ─── Teacher: Start live class ─────────────────────────────
  async startClass(classId: string, teacherId: string, userRole: string) {
    const liveClass = await this.prisma.liveClass.findUnique({
      where: { id: classId },
      include: { teacher: { include: { user: true } } },
    });

    if (!liveClass) {
      throw new NotFoundException({ message: 'Live class not found.', code: 'LIVE_CLASS_NOT_FOUND' });
    }

    // Only the assigned teacher or admin can start
    if (userRole !== Role.ADMIN && liveClass.teacherId !== teacherId) {
      throw new ForbiddenException({
        message: 'Only the assigned teacher can start this class.',
        code: 'NOT_CLASS_TEACHER',
      });
    }

    if (liveClass.status === LiveClassStatus.ENDED) {
      throw new BadRequestException({
        message: 'This class has already ended.',
        code: 'CLASS_ALREADY_ENDED',
      });
    }

    await this.prisma.liveClass.update({
      where: { id: classId },
      // Keep the original start time when the teacher re-opens a class that is already live
      data: { status: LiveClassStatus.LIVE, actualStart: liveClass.actualStart ?? new Date() },
    });
    await this.recording.start(liveClass);

    // Generate teacher LiveKit token
    const token = this.generateToken(
      liveClass.teacher.user.id,
      liveClass.teacher.displayName || 'Teacher',
      liveClass.livekitRoomName,
      {
        roomJoin: true,
        roomCreate: true,
        roomAdmin: true,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      },
    );

    return {
      classId,
      roomName: liveClass.livekitRoomName,
      livekitUrl: this.configService.get<string>('LIVEKIT_URL'),
      token,
      // Never expose LIVEKIT_API_KEY or LIVEKIT_API_SECRET
    };
  }

  // ─── Student: Join live class ──────────────────────────────
  async joinClass(classId: string, userId: string, deviceId?: string) {
    const liveClass = await this.prisma.liveClass.findUnique({
      where: { id: classId },
      include: {
        course: true,
        teacher: { select: { displayName: true, firstName: true, lastName: true } },
        subject: { select: { title: true } },
      },
    });

    if (!liveClass) {
      throw new NotFoundException({ message: 'Live class not found.', code: 'LIVE_CLASS_NOT_FOUND' });
    }

    if (liveClass.status !== LiveClassStatus.LIVE) {
      throw new ForbiddenException({
        message:
          liveClass.status === LiveClassStatus.SCHEDULED
            ? 'This class has not started yet.'
            : 'This class has ended.',
        code: 'CLASS_NOT_LIVE',
      });
    }

    // Verify course enrollment
    const hasEntitlement = await this.coursesService.verifyEntitlement(userId, liveClass.courseId);
    if (!hasEntitlement) {
      throw new ForbiddenException({
        message: 'You do not have access to this course.',
        code: 'COURSE_ACCESS_DENIED',
      });
    }

    // Load user info for token
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { studentProfile: true },
    });

    const displayName = user?.studentProfile?.displayName || user?.email || userId;

    const token = this.generateToken(userId, displayName, liveClass.livekitRoomName, {
      roomJoin: true,
      canPublish: false,     // Students cannot publish by default
      canSubscribe: true,
      canPublishData: true,  // Allow chat/Q&A data messages
    });

    // Record attendance
    // One row per student per class (unique key), so a double join cannot duplicate it
    await this.prisma.attendance.upsert({
      where: { liveClassId_userId: { liveClassId: classId, userId } },
      create: {
        userId,
        liveClassId: classId,
        joinedAt: new Date(),
      },
      update: {
        joinedAt: new Date(),
      },
    });

    return {
      classId,
      roomName: liveClass.livekitRoomName,
      livekitUrl: this.configService.get<string>('LIVEKIT_URL'),
      token,
      classInfo: {
        title: liveClass.title,
        teacher: liveClass.teacher,
        subject: liveClass.subject,
        course: { title: liveClass.course.title },
        scheduledStart: liveClass.scheduledStart,
        scheduledEnd: liveClass.scheduledEnd,
      },
    };
  }

  // ─── Teacher/Admin: End live class ─────────────────────────
  async endClass(classId: string, teacherId: string, userRole: string) {
    const liveClass = await this.prisma.liveClass.findUnique({ where: { id: classId } });
    if (!liveClass) {
      throw new NotFoundException({ message: 'Live class not found.', code: 'LIVE_CLASS_NOT_FOUND' });
    }
    if (userRole !== Role.ADMIN && liveClass.teacherId !== teacherId) {
      throw new ForbiddenException({ message: 'Not authorized.', code: 'NOT_AUTHORIZED' });
    }

    await this.prisma.liveClass.update({
      where: { id: classId },
      data: { status: LiveClassStatus.ENDED, actualEnd: new Date() },
    });

    // Mark all attendances as ended
    await this.prisma.attendance.updateMany({
      where: { liveClassId: classId, leftAt: null },
      data: { leftAt: new Date() },
    });

    // Stops the recording, disconnects everyone, then publishes the recording as a lesson
    await this.recording.stop(liveClass);

    return { message: 'Class ended successfully.' };
  }

  // ─── Get scheduled classes ─────────────────────────────────
  async getUpcomingClasses(query: { courseId?: string; limit?: number }) {
    return this.prisma.liveClass.findMany({
      where: {
        // Live now, or scheduled and not yet past its end time (a class that starts late stays listed)
        OR: [
          { status: LiveClassStatus.LIVE },
          { status: LiveClassStatus.SCHEDULED, scheduledEnd: { gte: new Date() } },
        ],
        courseId: query.courseId,
      },
      orderBy: { scheduledStart: 'asc' },
      take: query.limit || 20,
      include: {
        teacher: { select: { firstName: true, lastName: true, displayName: true, avatarUrl: true } },
        course: { select: { title: true, slug: true } },
        subject: { select: { title: true } },
        _count: { select: { attendances: true } },
      },
    });
  }

  async getClassesForStudent(userId: string) {
    const enrollments = await this.prisma.courseEnrollment.findMany({
      where: { userId, isActive: true },
      select: { courseId: true },
    });
    const courseIds = enrollments.map((e) => e.courseId);

    return this.prisma.liveClass.findMany({
      where: {
        courseId: { in: courseIds },
        // Live now, or scheduled and not yet past its end time (a class that starts late stays listed)
        OR: [
          { status: LiveClassStatus.LIVE },
          { status: LiveClassStatus.SCHEDULED, scheduledEnd: { gte: new Date() } },
        ],
      },
      orderBy: { scheduledStart: 'asc' },
      take: 10,
      include: {
        teacher: { select: { firstName: true, lastName: true, displayName: true } },
        course: { select: { title: true } },
        subject: { select: { title: true } },
      },
    });
  }

  async getTeacherClasses(teacherId?: string) {
    // Picks up recordings that finished uploading after the class ended
    void this.recording.finalizePending().catch(() => {});
    return this.prisma.liveClass.findMany({
      where: teacherId ? { teacherId } : {},
      orderBy: { scheduledStart: 'desc' },
      take: 300, // most recent first; older classes stay in the database
      include: {
        course: { select: { title: true } },
        subject: { select: { title: true } },
        _count: { select: { attendances: true } },
      },
    });
  }

  /** Throws unless the class exists and is taught by this teacher profile. */
  async assertClassTeacher(classId: string, teacherProfileId: string) {
    const liveClass = await this.prisma.liveClass.findUnique({ where: { id: classId }, select: { teacherId: true } });
    if (!liveClass) {
      throw new NotFoundException({ message: 'Live class not found.', code: 'LIVE_CLASS_NOT_FOUND' });
    }
    if (liveClass.teacherId !== teacherProfileId) {
      throw new ForbiddenException({ message: 'Not authorized.', code: 'NOT_AUTHORIZED' });
    }
  }

  async getAttendance(classId: string) {
    return this.prisma.attendance.findMany({
      where: { liveClassId: classId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            studentProfile: { select: { firstName: true, lastName: true, displayName: true } },
          },
        },
      },
    });
  }

  async getAdminStats() {
    const [totalClasses, liveNow, scheduledToday, completedClasses] = await Promise.all([
      this.prisma.liveClass.count(),
      this.prisma.liveClass.count({ where: { status: LiveClassStatus.LIVE } }),
      this.prisma.liveClass.count({
        where: {
          status: LiveClassStatus.SCHEDULED,
          scheduledStart: {
            gte: new Date(new Date().setHours(0, 0, 0, 0)),
            lt: new Date(new Date().setHours(23, 59, 59, 999)),
          },
        },
      }),
      this.prisma.liveClass.count({ where: { status: LiveClassStatus.ENDED } }),
    ]);
    return { totalClasses, liveNow, scheduledToday, completedClasses };
  }

  // ─── Private ──────────────────────────────────────────────
  private generateToken(
    userId: string,
    displayName: string,
    roomName: string,
    grants: LiveKitGrant,
  ): string {
    const apiKey = this.configService.get<string>('LIVEKIT_API_KEY', '');
    const apiSecret = this.configService.get<string>('LIVEKIT_API_SECRET', '');

    if (!apiKey || !apiSecret) {
      this.logger.error('LiveKit API credentials not configured. Set LIVEKIT_API_KEY and LIVEKIT_API_SECRET.');
      throw new Error('Live class service is not configured. Please contact support.');
    }

    return generateLiveKitToken(apiKey, apiSecret, userId, displayName, {
      ...grants,
      room: roomName,
    });
  }
}
