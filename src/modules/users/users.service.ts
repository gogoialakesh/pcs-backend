import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../config/prisma.service';
import { Role } from '@prisma/client';
import { getPaginationParams, buildPaginatedResult } from '../../common/utils/pagination.util';
import { hashPassword } from '../../common/utils/hash.util';
import { NotificationEmailService } from '../../common/email/notification-email.service';

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    private notifications: NotificationEmailService,
  ) {}

  async findById(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: {
        studentProfile: true,
        teacherProfile: true,
      },
    });
    if (!user) throw new NotFoundException({ message: 'User not found.', code: 'USER_NOT_FOUND' });
    const { passwordHash, ...sanitized } = user;
    return sanitized;
  }

  async findAll(query: {
    page?: number;
    limit?: number;
    role?: Role;
    search?: string;
    isActive?: boolean;
  }) {
    const { skip, take } = getPaginationParams(query);
    const where: any = {};
    if (query.role) where.role = query.role;
    if (query.isActive !== undefined) where.isActive = query.isActive;
    if (query.search) {
      where.OR = [
        { email: { contains: query.search, mode: 'insensitive' } },
        { phone: { contains: query.search } },
        { studentProfile: { firstName: { contains: query.search, mode: 'insensitive' } } },
        { studentProfile: { lastName: { contains: query.search, mode: 'insensitive' } } },
      ];
    }

    const [users, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          email: true,
          phone: true,
          role: true,
          isActive: true,
          isEmailVerified: true,
          isPhoneVerified: true,
          lastLoginAt: true,
          createdAt: true,
          studentProfile: {
            select: { firstName: true, lastName: true, displayName: true, avatarUrl: true },
          },
          teacherProfile: {
            select: { id: true, firstName: true, lastName: true, displayName: true },
          },
        },
      }),
      this.prisma.user.count({ where }),
    ]);

    return buildPaginatedResult(users, total, query.page || 1, take);
  }

  async updateStudentProfile(userId: string, data: {
    firstName?: string;
    lastName?: string;
    displayName?: string;
    city?: string;
    state?: string;
    bio?: string;
    targetExam?: string;
    targetYear?: number;
  }) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { studentProfile: true },
    });
    if (!user) throw new NotFoundException({ message: 'User not found.', code: 'USER_NOT_FOUND' });

    const profile = await this.prisma.studentProfile.update({
      where: { userId },
      data,
    });
    return profile;
  }

  /**
   * Admin — create a teacher account, email the login URL and temporary password,
   * and return the credentials once in case manual sharing is needed.
   */
  async createTeacher(data: {
    email: string;
    firstName: string;
    lastName: string;
    phone?: string;
    qualification?: string;
    specialization?: string[];
  }) {
    const email = data.email.toLowerCase();
    const existing = await this.prisma.user.findFirst({
      where: { OR: [{ email }, ...(data.phone ? [{ phone: data.phone }] : [])] },
      select: { email: true },
    });
    if (existing) {
      const field = existing.email === email ? 'email' : 'phone number';
      throw new ConflictException({ message: `An account with this ${field} already exists.`, code: 'USER_ALREADY_EXISTS' });
    }

    // Meets the registration rules: upper, lower and a digit.
    const temporaryPassword = `Pcs-${randomBytes(6).toString('hex')}-7`;
    const user = await this.prisma.user.create({
      data: {
        email,
        phone: data.phone || undefined,
        passwordHash: await hashPassword(temporaryPassword),
        role: Role.TEACHER,
        isEmailVerified: true,
        teacherProfile: {
          create: {
            firstName: data.firstName,
            lastName: data.lastName,
            displayName: `${data.firstName} ${data.lastName}`,
            qualification: data.qualification,
            specialization: data.specialization || [],
          },
        },
      },
      select: { id: true, email: true, role: true, isActive: true, createdAt: true, teacherProfile: true },
    });

    const emailSent = await this.notifications.teacherAccountCreated({
      email: user.email,
      firstName: data.firstName,
      temporaryPassword,
    });

    return { user, temporaryPassword, emailSent };
  }

  async adminUpdateUser(userId: string, data: {
    isActive?: boolean;
    role?: Role;
  }) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException({ message: 'User not found.', code: 'USER_NOT_FOUND' });

    return this.prisma.user.update({
      where: { id: userId },
      data,
      select: {
        id: true, email: true, role: true, isActive: true, updatedAt: true,
      },
    });
  }

  async getStudentDashboardStats(userId: string) {
    const [enrollments, completedClasses, upcomingLive] = await Promise.all([
      this.prisma.courseEnrollment.count({ where: { userId, isActive: true } }),
      this.prisma.attendance.count({ where: { userId } }),
      this.prisma.liveClass.findMany({
        where: {
          status: 'SCHEDULED',
          scheduledStart: { gte: new Date() },
          course: {
            enrollments: { some: { userId, isActive: true } },
          },
        },
        orderBy: { scheduledStart: 'asc' },
        take: 3,
        include: {
          teacher: { select: { firstName: true, lastName: true, displayName: true } },
          subject: { select: { title: true } },
          course: { select: { title: true } },
        },
      }),
    ]);

    return {
      activeEnrollments: enrollments,
      classesAttended: completedClasses,
      upcomingLiveClasses: upcomingLive,
    };
  }
}
