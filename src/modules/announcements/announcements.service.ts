import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import { NotificationEmailService } from '../../common/email/notification-email.service';

@Injectable()
export class AnnouncementsService {
  constructor(
    private prisma: PrismaService,
    private notifications: NotificationEmailService,
  ) {}

  async getForStudent(userId: string) {
    const enrollments = await this.prisma.courseEnrollment.findMany({
      where: { userId, isActive: true },
      select: { courseId: true },
    });
    const courseIds = enrollments.map((e) => e.courseId);

    // Platform-wide announcements (no course) plus those for the student's courses;
    // a null expiresAt means the announcement never expires.
    return this.prisma.announcement.findMany({
      where: {
        isPublished: true,
        AND: [
          { OR: [{ courseId: null }, { courseId: { in: courseIds } }] },
          { OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }] },
        ],
      },
      orderBy: [{ isPinned: 'desc' }, { publishedAt: 'desc' }],
      take: 20,
    });
  }

  async getAll(courseId?: string) {
    return this.prisma.announcement.findMany({
      where: courseId ? { courseId } : {},
      orderBy: [{ isPinned: 'desc' }, { publishedAt: 'desc' }],
      include: { course: { select: { title: true } } },
    });
  }

  async create(data: {
    courseId?: string;
    title: string;
    content: string;
    isPinned?: boolean;
    expiresAt?: Date;
    /** Email the announcement to its audience. On unless switched off. */
    sendEmail?: boolean;
  }) {
    const { sendEmail = true, ...fields } = data;
    this.assertFutureExpiry(fields.expiresAt);
    const announcement = await this.prisma.announcement.create({ data: fields });
    if (sendEmail) this.notifications.announcementPublished(announcement.id);
    return announcement;
  }

  async update(id: string, data: Partial<{
    title: string;
    content: string;
    isPinned: boolean;
    isPublished: boolean;
    expiresAt: Date | null;
  }>) {
    const existing = await this.prisma.announcement.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException({ message: 'Announcement not found.', code: 'NOT_FOUND' });
    this.assertFutureExpiry(data.expiresAt);
    return this.prisma.announcement.update({ where: { id }, data });
  }

  // An expiry in the past would hide the announcement from students immediately
  private assertFutureExpiry(expiresAt?: Date | null) {
    if (expiresAt && expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException({
        message: 'Expiry time must be in the future.',
        code: 'INVALID_EXPIRY',
      });
    }
  }

  async delete(id: string) {
    return this.prisma.announcement.delete({ where: { id } });
  }
}
