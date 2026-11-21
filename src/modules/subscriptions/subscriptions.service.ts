import { Injectable, NotFoundException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import { SubscriptionStatus } from '@prisma/client';

@Injectable()
export class SubscriptionsService {
  constructor(private prisma: PrismaService) {}

  /** Marks active subscriptions past their end date as expired. Run before reads. */
  private async expireLapsed(where: { userId?: string } = {}) {
    await this.prisma.subscription.updateMany({
      where: { ...where, status: SubscriptionStatus.ACTIVE, endDate: { lt: new Date() } },
      data: { status: SubscriptionStatus.EXPIRED },
    });
  }

  async getMySubscriptions(userId: string) {
    await this.expireLapsed({ userId });
    return this.prisma.subscription.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: {
        course: {
          select: { id: true, title: true, thumbnailUrl: true, targetExam: true },
        },
      },
    });
  }

  async getSubscription(id: string, userId?: string) {
    const sub = await this.prisma.subscription.findUnique({
      where: { id },
      include: {
        course: true,
        payments: { orderBy: { createdAt: 'desc' }, take: 5 },
      },
    });
    if (!sub) throw new NotFoundException({ message: 'Subscription not found.', code: 'SUBSCRIPTION_NOT_FOUND' });
    if (userId && sub.userId !== userId) {
      throw new ForbiddenException({ message: 'Access denied.', code: 'ACCESS_DENIED' });
    }
    return sub;
  }

  async createSubscription(data: {
    userId: string;
    courseId: string;
    amount: number;
    currency?: string;
  }) {
    return this.prisma.subscription.create({
      data: {
        userId: data.userId,
        courseId: data.courseId,
        status: SubscriptionStatus.PENDING,
        amount: data.amount,
        currency: data.currency || 'INR',
      },
    });
  }

  async activateSubscription(subscriptionId: string, durationMonths?: number) {
    const sub = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      include: { course: true },
    });
    if (!sub) throw new NotFoundException({ message: 'Subscription not found.', code: 'SUBSCRIPTION_NOT_FOUND' });

    const months = durationMonths || sub.course.durationMonths || 12;
    const endDate = new Date();
    endDate.setMonth(endDate.getMonth() + months);

    await this.prisma.$transaction(async (tx) => {
      await tx.subscription.update({
        where: { id: subscriptionId },
        data: {
          status: SubscriptionStatus.ACTIVE,
          startDate: new Date(),
          endDate,
        },
      });
      // Grant course enrollment
      await tx.courseEnrollment.upsert({
        where: { userId_courseId: { userId: sub.userId, courseId: sub.courseId } },
        create: {
          userId: sub.userId,
          courseId: sub.courseId,
          isActive: true,
          expiresAt: endDate,
          source: 'payment',
          subscriptionId,
        },
        update: {
          isActive: true,
          expiresAt: endDate,
          subscriptionId,
        },
      });
    });

    return { message: 'Subscription activated successfully.' };
  }

  async getAllSubscriptions(query: { page?: number; limit?: number; status?: SubscriptionStatus }) {
    const take = Math.min(Number(query.limit) || 20, 100);
    const skip = ((Number(query.page) || 1) - 1) * take;
    const where: any = {};
    if (query.status) where.status = query.status;

    await this.expireLapsed();
    const [subscriptions, total] = await Promise.all([
      this.prisma.subscription.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              studentProfile: { select: { firstName: true, lastName: true } },
            },
          },
          course: { select: { title: true } },
        },
      }),
      this.prisma.subscription.count({ where }),
    ]);

    return { data: subscriptions, pagination: { total, page: query.page || 1, limit: take } };
  }

  /**
   * Admin status change. Cancelling or suspending also revokes the course
   * enrollment granted by this subscription; reactivating re-grants it.
   */
  async updateStatus(id: string, status: SubscriptionStatus) {
    const sub = await this.prisma.subscription.findUnique({ where: { id } });
    if (!sub) throw new NotFoundException({ message: 'Subscription not found.', code: 'SUBSCRIPTION_NOT_FOUND' });

    if (status === SubscriptionStatus.ACTIVE) {
      return this.activateSubscription(id);
    }
    if (status !== SubscriptionStatus.CANCELLED && status !== SubscriptionStatus.SUSPENDED) {
      throw new BadRequestException({
        message: 'Status can only be changed to ACTIVE, CANCELLED or SUSPENDED.',
        code: 'INVALID_STATUS_CHANGE',
      });
    }

    await this.prisma.$transaction([
      this.prisma.subscription.update({ where: { id }, data: { status } }),
      this.prisma.courseEnrollment.updateMany({
        where: { subscriptionId: id },
        data: { isActive: false },
      }),
    ]);
    return { message: `Subscription ${status.toLowerCase()}.` };
  }

  async getStats() {
    await this.expireLapsed();
    const [active, pending, expired, cancelled, suspended] = await Promise.all([
      this.prisma.subscription.count({ where: { status: SubscriptionStatus.ACTIVE } }),
      this.prisma.subscription.count({ where: { status: SubscriptionStatus.PENDING } }),
      this.prisma.subscription.count({ where: { status: SubscriptionStatus.EXPIRED } }),
      this.prisma.subscription.count({ where: { status: SubscriptionStatus.CANCELLED } }),
      this.prisma.subscription.count({ where: { status: SubscriptionStatus.SUSPENDED } }),
    ]);
    return { active, pending, expired, cancelled, suspended };
  }
}
