import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role } from '@prisma/client';
import { PrismaService } from '../../config/prisma.service';
import { EmailService, EmailRecipient } from './email.service';

/**
 * Emails that tell students something happened: a purchase, an enrolment, an
 * announcement, a live class. Every method is fire-and-forget — it never
 * throws and never delays the request that triggered it.
 */
@Injectable()
export class NotificationEmailService {
  private readonly logger = new Logger(NotificationEmailService.name);

  constructor(
    private prisma: PrismaService,
    private email: EmailService,
    private config: ConfigService,
  ) {}

  /** Receipt after a successful course payment. */
  purchaseConfirmed(paymentId: string): void {
    this.run('purchase confirmation', async () => {
      const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
      if (!payment || !payment.courseId) return;
      const [recipient, course] = await Promise.all([
        this.recipient(payment.userId),
        this.prisma.course.findUnique({ where: { id: payment.courseId }, select: { id: true, title: true } }),
      ]);
      if (!recipient || !course) return;

      await this.email.sendMessage(recipient, {
        subject: `Your purchase of ${course.title} is confirmed`,
        lines: [
          `Thank you for your purchase. You now have access to ${course.title}.`,
          [
            `Amount paid: ${this.money(Number(payment.amount), payment.currency)}`,
            `Payment reference: ${payment.providerPaymentId || payment.id}`,
            `Date: ${this.date(new Date())}`,
          ].join('\n'),
        ],
        buttonLabel: 'Start learning',
        buttonUrl: this.link(`/dashboard/student/courses/view?id=${course.id}`),
        footer: `Keep this email as your receipt. If you did not make this purchase, contact ${this.email.brand} support.`,
      });
    });
  }

  /** A refund was issued; a full refund also ends course access. */
  refundProcessed(paymentId: string, refundAmount: number, fullRefund: boolean): void {
    this.run('refund notice', async () => {
      const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
      if (!payment) return;
      const [recipient, course] = await Promise.all([
        this.recipient(payment.userId),
        payment.courseId
          ? this.prisma.course.findUnique({ where: { id: payment.courseId }, select: { title: true } })
          : null,
      ]);
      if (!recipient) return;
      const what = course ? ` for ${course.title}` : '';

      await this.email.sendMessage(recipient, {
        subject: `Your refund${what} has been processed`,
        lines: [
          `We have refunded ${this.money(refundAmount, payment.currency)}${what}. It can take a few working days to reach your account.`,
          ...(fullRefund && course ? [`Your access to ${course.title} has ended with this refund.`] : []),
        ],
      });
    });
  }

  /** An admin gave the student access to a course (no payment involved). */
  enrolledByAdmin(userId: string, courseId: string): void {
    this.run('enrolment notice', async () => {
      const [recipient, course] = await Promise.all([
        this.recipient(userId),
        this.prisma.course.findUnique({ where: { id: courseId }, select: { id: true, title: true } }),
      ]);
      if (!recipient || !course) return;

      await this.email.sendMessage(recipient, {
        subject: `You have been enrolled in ${course.title}`,
        lines: [`You now have access to ${course.title} on ${this.email.brand}.`],
        buttonLabel: 'Open the course',
        buttonUrl: this.link(`/dashboard/student/courses/view?id=${course.id}`),
      });
    });
  }

  /** A new announcement: to the course's students, or to every student when it is platform-wide. */
  announcementPublished(announcementId: string): void {
    this.run('announcement', async () => {
      const announcement = await this.prisma.announcement.findUnique({
        where: { id: announcementId },
        include: { course: { select: { title: true } } },
      });
      if (!announcement || !announcement.isPublished) return;

      const recipients = await this.students(announcement.courseId);
      const sent = await this.email.sendMessageToMany(recipients, {
        subject: announcement.course
          ? `${announcement.course.title}: ${announcement.title}`
          : `${this.email.brand}: ${announcement.title}`,
        lines: [announcement.content],
        buttonLabel: 'Open your dashboard',
        buttonUrl: this.link('/dashboard/student'),
        footer: announcement.course
          ? `You are receiving this because you are enrolled in ${announcement.course.title}.`
          : `You are receiving this because you have a ${this.email.brand} account.`,
      });
      this.logger.log(`Announcement ${announcement.id} emailed to ${sent} of ${recipients.length} student(s)`);
    });
  }

  /** A live class was scheduled for a course. */
  liveClassScheduled(liveClassId: string): void {
    this.run('live class notice', async () => {
      const liveClass = await this.prisma.liveClass.findUnique({
        where: { id: liveClassId },
        include: { course: { select: { title: true } }, teacher: { select: { displayName: true } } },
      });
      if (!liveClass) return;

      const recipients = await this.students(liveClass.courseId);
      const sent = await this.email.sendMessageToMany(recipients, {
        subject: `Live class scheduled: ${liveClass.title}`,
        lines: [
          `A live class has been scheduled for ${liveClass.course.title}.`,
          [
            `Class: ${liveClass.title}`,
            `Teacher: ${liveClass.teacher.displayName}`,
            `Starts: ${this.dateTime(liveClass.scheduledStart)}`,
            `Ends: ${this.dateTime(liveClass.scheduledEnd)}`,
          ].join('\n'),
          ...(liveClass.description ? [liveClass.description] : []),
        ],
        buttonLabel: 'View live classes',
        buttonUrl: this.link('/dashboard/student/live'),
        footer: `You are receiving this because you are enrolled in ${liveClass.course.title}.`,
      });
      this.logger.log(`Live class ${liveClass.id} emailed to ${sent} of ${recipients.length} student(s)`);
    });
  }

  /** Reminder shortly before a live class begins. */
  liveClassStartingSoon(liveClassId: string): void {
    this.run('live class reminder', async () => {
      const liveClass = await this.prisma.liveClass.findUnique({
        where: { id: liveClassId },
        include: { course: { select: { title: true } }, teacher: { select: { displayName: true } } },
      });
      if (!liveClass) return;

      const minutes = Math.max(1, Math.round((liveClass.scheduledStart.getTime() - Date.now()) / 60000));
      const recipients = await this.students(liveClass.courseId);
      const sent = await this.email.sendMessageToMany(recipients, {
        subject: `Starting soon: ${liveClass.title}`,
        lines: [
          `Your live class for ${liveClass.course.title} starts in about ${minutes} minute${minutes === 1 ? '' : 's'}.`,
          [
            `Class: ${liveClass.title}`,
            `Teacher: ${liveClass.teacher.displayName}`,
            `Starts: ${this.dateTime(liveClass.scheduledStart)}`,
          ].join('\n'),
        ],
        buttonLabel: 'Join the class',
        buttonUrl: this.link('/dashboard/student/live'),
        footer: `You are receiving this because you are enrolled in ${liveClass.course.title}.`,
      });
      this.logger.log(`Live class reminder ${liveClass.id} emailed to ${sent} of ${recipients.length} student(s)`);
    });
  }

  /** A payment attempt did not go through; no money was taken for it. */
  paymentFailed(paymentId: string, reason?: string): void {
    this.run('failed payment notice', async () => {
      const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
      if (!payment) return;
      const [recipient, course] = await Promise.all([
        this.recipient(payment.userId),
        payment.courseId
          ? this.prisma.course.findUnique({ where: { id: payment.courseId }, select: { id: true, title: true } })
          : null,
      ]);
      if (!recipient) return;
      const what = course ? ` for ${course.title}` : '';

      await this.email.sendMessage(recipient, {
        subject: `Your payment${what} did not go through`,
        lines: [
          `We could not complete your payment of ${this.money(Number(payment.amount), payment.currency)}${what}.`,
          ...(reason ? [`Reason given by the payment provider: ${reason}`] : []),
          'You have not been enrolled. If any amount was deducted, your bank will normally return it within a few working days. You can try again at any time.',
        ],
        ...(course ? { buttonLabel: 'Try again', buttonUrl: this.link(`/courses/view?id=${course.id}`) } : {}),
      });
    });
  }

  /** Someone signed in to the account from a device it has not used before. */
  newDeviceSignIn(userId: string, details: { userAgent?: string; ipAddress?: string }): void {
    this.run('new device notice', async () => {
      const recipient = await this.recipient(userId);
      if (!recipient) return;

      await this.email.sendMessage(recipient, {
        subject: `New sign-in to your ${this.email.brand} account`,
        lines: [
          'Your account was just signed in to from a new device.',
          [
            `Device: ${describeUserAgent(details.userAgent)}`,
            ...(details.ipAddress && details.ipAddress !== 'unknown' ? [`IP address: ${details.ipAddress}`] : []),
            `Time: ${this.dateTime(new Date())}`,
          ].join('\n'),
          'If this was you, no action is needed. If it was not, change your password now and sign that device out from Security & Devices.',
        ],
        buttonLabel: 'Review your devices',
        buttonUrl: this.link('/dashboard/student/security'),
      });
    });
  }

  /** Admin created a teacher account; sends login URL and temporary password. Never throws. */
  async teacherAccountCreated(params: {
    email: string;
    firstName?: string;
    temporaryPassword: string;
  }): Promise<boolean> {
    try {
      const loginUrl = this.link('/auth/login');
      return await this.email.sendMessage(
        { email: params.email, firstName: params.firstName },
        {
          subject: `Your ${this.email.brand} teacher account is ready`,
          lines: [
            `An administrator has created a teacher account for you on ${this.email.brand}.`,
            [
              `Login URL: ${loginUrl}`,
              `Email: ${params.email}`,
              `Temporary password: ${params.temporaryPassword}`,
            ].join('\n'),
            'Please keep your credentials private. You can update your password anytime using "Forgot password" on the login page.',
          ],
          buttonLabel: 'Sign in to teacher portal',
          buttonUrl: loginUrl,
          footer: `If you were not expecting this account, please contact ${this.email.brand} support.`,
        },
      );
    } catch (err) {
      this.logger.error(`Could not send teacher welcome email: ${(err as Error).message}`);
      return false;
    }
  }

  // ─── Helpers ───────────────────────────────────────────────

  private run(what: string, job: () => Promise<void>): void {
    job().catch((err) => this.logger.error(`Could not send ${what} email: ${(err as Error).message}`));
  }

  private async recipient(userId: string): Promise<EmailRecipient | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        isActive: true,
        studentProfile: { select: { firstName: true } },
        teacherProfile: { select: { firstName: true } },
      },
    });
    if (!user || !user.isActive) return null;
    return { email: user.email, firstName: user.studentProfile?.firstName || user.teacherProfile?.firstName };
  }

  /** Active, verified students: those enrolled in the course, or all of them when there is no course. */
  private async students(courseId: string | null): Promise<EmailRecipient[]> {
    const users = await this.prisma.user.findMany({
      where: {
        role: Role.STUDENT,
        isActive: true,
        isEmailVerified: true,
        ...(courseId
          ? {
              enrollments: {
                some: { courseId, isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }] },
              },
            }
          : {}),
      },
      select: { email: true, studentProfile: { select: { firstName: true } } },
    });
    return users.map((u) => ({ email: u.email, firstName: u.studentProfile?.firstName }));
  }

  private link(path: string): string {
    const base = this.config.get<string>('FRONTEND_URL', 'http://localhost:3000').replace(/\/+$/, '');
    return `${base}${path}`;
  }

  private money(amount: number, currency: string): string {
    try {
      return new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format(amount);
    } catch {
      return `${currency} ${amount.toFixed(2)}`;
    }
  }

  private date(value: Date): string {
    return value.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
  }

  private dateTime(value: Date): string {
    return `${value.toLocaleString('en-IN', {
      weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata',
    })} IST`;
  }
}

/** "Chrome on macOS" from a browser user-agent string. */
function describeUserAgent(userAgent?: string): string {
  if (!userAgent) return 'Unknown device';
  const browser =
    /Edg\//.test(userAgent) ? 'Edge'
    : /OPR\//.test(userAgent) ? 'Opera'
    : /Firefox\//.test(userAgent) ? 'Firefox'
    : /Chrome\//.test(userAgent) ? 'Chrome'
    : /Safari\//.test(userAgent) ? 'Safari'
    : 'An app or browser';
  const os =
    /iPhone|iPad|iPod/.test(userAgent) ? 'iOS'
    : /Android/.test(userAgent) ? 'Android'
    : /Windows/.test(userAgent) ? 'Windows'
    : /Mac OS X|Macintosh/.test(userAgent) ? 'macOS'
    : /Linux/.test(userAgent) ? 'Linux'
    : '';
  return os ? `${browser} on ${os}` : browser;
}
