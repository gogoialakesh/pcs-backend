import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationEmailService } from '../../common/email/notification-email.service';
import { PrismaService } from '../../config/prisma.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { SecurityService } from '../security/security.service';
import { CourseType, Payment, PaymentStatus, Prisma, SecurityEventType, SubscriptionStatus } from '@prisma/client';
import * as crypto from 'crypto';

/**
 * How the admin groups payments, by the kind of course paid for:
 *   subscription — live courses (a subscription to live classes)
 *   purchase     — recorded courses (a one-time purchase)
 */
export type PaymentCategory = 'subscription' | 'purchase';
/** Live courses are sold as subscriptions, recorded courses as one-time purchases. */
const CATEGORY_COURSE_TYPE: Record<PaymentCategory, CourseType> = {
  subscription: CourseType.LIVE,
  purchase: CourseType.RECORDED,
};

export function isPaymentCategory(value: unknown): value is PaymentCategory {
  return value === 'subscription' || value === 'purchase';
}

/**
 * Payment Service — Razorpay Integration Architecture
 *
 * SECURITY PRINCIPLES:
 * 1. Payment success is NEVER granted based on frontend callback alone.
 * 2. Razorpay signatures are verified cryptographically before granting access.
 * 3. RAZORPAY_KEY_SECRET is NEVER exposed to the frontend.
 * 4. Access is granted exactly once per payment, whichever of verify/webhook arrives first.
 *
 * Flow:
 *   Frontend → createOrder → gets orderId + public key_id only
 *   Razorpay Checkout → student pays → frontend posts the signed result to /payments/verify
 *   Razorpay → webhook to /payments/webhook/razorpay (backup if the browser closes early)
 *   Backend → verifies signature → activates subscription → enrollment
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private subscriptionsService: SubscriptionsService,
    private securityService: SecurityService,
    private notifications: NotificationEmailService,
  ) {}

  /** Which checkout methods the frontend may offer. */
  getCheckoutConfig() {
    return {
      razorpay: this.razorpayConfigured(),
      mock: this.mockAllowed(),
    };
  }

  /**
   * Create a Razorpay order. Returns orderId and public key_id.
   * NEVER returns key_secret. Free courses are enrolled immediately.
   */
  async createOrder(userId: string, courseId: string) {
    const { course, price, currency } = await this.getPurchasableCourse(userId, courseId);

    if (price === 0) {
      const subscription = await this.reusePendingSubscription(userId, courseId, 0, currency);
      await this.subscriptionsService.activateSubscription(subscription.id);
      return { free: true, subscriptionId: subscription.id };
    }

    if (!this.razorpayConfigured()) {
      this.logger.error('Razorpay credentials not configured.');
      throw new BadRequestException({
        message: 'Online payment is not configured yet. Please contact support.',
        code: 'PAYMENT_NOT_CONFIGURED',
      });
    }
    const keyId = this.configService.get<string>('RAZORPAY_KEY_ID', '');
    const keySecret = this.configService.get<string>('RAZORPAY_KEY_SECRET', '');
    const amountPaise = Math.round(price * 100); // Razorpay uses paise

    let providerOrderId: string;
    try {
      const response = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
        },
        body: JSON.stringify({
          amount: amountPaise,
          currency,
          receipt: `order_${userId.substring(0, 8)}_${Date.now()}`,
          notes: { userId, courseId },
        }),
      });

      if (!response.ok) {
        const error = await response.text();
        this.logger.error(`Razorpay order creation failed: ${error}`);
        throw new Error('Payment gateway error');
      }

      const orderData: any = await response.json();
      providerOrderId = orderData.id;
    } catch (error) {
      this.logger.error('Razorpay order creation error:', error);
      throw new BadRequestException({
        message: 'Failed to initiate payment. Please try again.',
        code: 'PAYMENT_INITIATION_FAILED',
      });
    }

    const subscription = await this.reusePendingSubscription(userId, courseId, price, currency);
    await this.prisma.payment.create({
      data: {
        userId,
        subscriptionId: subscription.id,
        courseId,
        provider: 'razorpay',
        providerOrderId,
        amount: price,
        currency,
        status: PaymentStatus.PENDING,
      },
    });

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, phone: true, studentProfile: { select: { firstName: true, lastName: true } } },
    });

    return {
      orderId: providerOrderId,
      subscriptionId: subscription.id,
      amount: amountPaise,
      currency,
      courseName: course.title,
      // Only return the public key — NEVER the secret
      razorpayKeyId: keyId,
      prefill: {
        name: user?.studentProfile ? `${user.studentProfile.firstName} ${user.studentProfile.lastName}` : undefined,
        email: user?.email,
        contact: user?.phone || undefined,
      },
    };
  }

  /**
   * MOCK PURCHASE FOR DEVELOPMENT
   * Simulates a successful payment and grants instant access.
   */
  async mockPurchase(userId: string, courseId: string) {
    // Test-mode purchase grants access without payment — never available in production.
    if (!this.mockAllowed()) {
      throw new ForbiddenException({ message: 'Test payments are disabled.', code: 'MOCK_PAYMENTS_DISABLED' });
    }

    const { course, price, currency } = await this.getPurchasableCourse(userId, courseId);
    const subscription = await this.reusePendingSubscription(userId, courseId, price, currency);

    const payment = await this.prisma.payment.create({
      data: {
        userId,
        subscriptionId: subscription.id,
        courseId,
        provider: 'mock',
        providerOrderId: `mock_order_${Date.now()}`,
        providerPaymentId: `mock_pay_${Date.now()}`,
        amount: price,
        currency,
        status: PaymentStatus.SUCCESS,
        webhookVerified: true,
      },
    });

    await this.subscriptionsService.activateSubscription(subscription.id);

    await this.securityService.logEvent({
      userId,
      type: SecurityEventType.PAYMENT_SUCCESS,
      description: `Mock payment successful for course ${course.title}`,
      severity: 'INFO',
    });
    this.notifications.purchaseConfirmed(payment.id);

    return {
      success: true,
      paymentId: payment.id,
      subscriptionId: subscription.id,
      message: 'Mock payment successful! Course access granted.',
    };
  }

  /**
   * Verify Razorpay webhook signature and update the payment.
   */
  async handleWebhook(rawBody: Buffer, signature: string) {
    const webhookSecret = this.configService.get<string>('RAZORPAY_WEBHOOK_SECRET', '');
    if (!this.isRealSecret(webhookSecret)) {
      this.logger.error('RAZORPAY_WEBHOOK_SECRET not configured!');
      throw new BadRequestException({ message: 'Webhook not configured.', code: 'WEBHOOK_NOT_CONFIGURED' });
    }

    const expectedSignature = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
    if (!this.signaturesMatch(expectedSignature, signature)) {
      this.logger.warn('Invalid Razorpay webhook signature — possible spoofing attempt');
      await this.securityService.logEvent({
        type: SecurityEventType.SUSPICIOUS_ACTIVITY,
        description: 'Invalid Razorpay webhook signature received',
        severity: 'CRITICAL',
      });
      throw new ForbiddenException({
        message: 'Invalid webhook signature.',
        code: 'INVALID_WEBHOOK_SIGNATURE',
      });
    }

    const payload = JSON.parse(rawBody.toString());
    const event = payload.event;

    this.logger.log(`Razorpay webhook event: ${event}`);

    if (event === 'payment.captured') {
      await this.handlePaymentCaptured(payload.payload.payment.entity, payload);
    } else if (event === 'payment.failed') {
      await this.handlePaymentFailed(payload.payload.payment.entity);
    } else if (event === 'refund.processed' || event === 'refund.created') {
      await this.handleRefund(payload.payload.refund.entity);
    }

    return { received: true };
  }

  /**
   * Called by the checkout page with Razorpay's signed result, so the student
   * gets access immediately. The webhook does the same if the browser closes first.
   */
  async verifyPayment(data: {
    razorpayOrderId: string;
    razorpayPaymentId: string;
    razorpaySignature: string;
    userId: string;
  }) {
    const keySecret = this.configService.get<string>('RAZORPAY_KEY_SECRET', '');
    // An empty secret would let anyone compute a "valid" signature.
    if (!this.isRealSecret(keySecret)) {
      throw new BadRequestException({ message: 'Payment service is not configured.', code: 'PAYMENT_NOT_CONFIGURED' });
    }

    const expectedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(`${data.razorpayOrderId}|${data.razorpayPaymentId}`)
      .digest('hex');

    if (!this.signaturesMatch(expectedSignature, data.razorpaySignature)) {
      await this.securityService.logEvent({
        userId: data.userId,
        type: SecurityEventType.PAYMENT_FAILED,
        description: 'Invalid payment signature in verify endpoint',
        severity: 'WARN',
      });
      throw new BadRequestException({
        message: 'Payment verification failed.',
        code: 'PAYMENT_VERIFICATION_FAILED',
      });
    }

    const payment = await this.prisma.payment.findFirst({
      where: { providerOrderId: data.razorpayOrderId, userId: data.userId },
    });
    if (!payment) {
      throw new NotFoundException({ message: 'Payment not found.', code: 'PAYMENT_NOT_FOUND' });
    }

    await this.markCaptured(payment, {
      providerPaymentId: data.razorpayPaymentId,
      providerSignature: data.razorpaySignature,
    });

    return { message: 'Payment verified successfully.', courseId: payment.courseId };
  }

  private async handlePaymentCaptured(paymentEntity: any, fullPayload: any) {
    const payment = await this.prisma.payment.findFirst({
      where: { providerOrderId: paymentEntity.order_id },
    });

    if (!payment) {
      this.logger.warn(`No payment record found for order: ${paymentEntity.order_id}`);
      return;
    }
    if (paymentEntity.amount !== Math.round(Number(payment.amount) * 100)) {
      this.logger.error(`Amount mismatch for order ${paymentEntity.order_id}: got ${paymentEntity.amount} paise`);
      await this.securityService.logEvent({
        userId: payment.userId,
        type: SecurityEventType.SUSPICIOUS_ACTIVITY,
        description: `Captured amount does not match order ${paymentEntity.order_id}`,
        severity: 'CRITICAL',
      });
      return;
    }

    await this.markCaptured(payment, { providerPaymentId: paymentEntity.id, webhookPayload: fullPayload });
  }

  /**
   * Marks a payment successful and activates its subscription. The conditional
   * update makes this run once even when verify and the webhook race.
   */
  private async markCaptured(
    payment: Payment,
    data: { providerPaymentId: string; providerSignature?: string; webhookPayload?: any },
  ) {
    const { count } = await this.prisma.payment.updateMany({
      where: { id: payment.id, status: { in: [PaymentStatus.PENDING, PaymentStatus.FAILED] } },
      data: { ...data, status: PaymentStatus.SUCCESS, webhookVerified: true, failureReason: null },
    });
    if (count === 0) return; // Already processed

    if (payment.subscriptionId) {
      await this.subscriptionsService.activateSubscription(payment.subscriptionId);
    }

    await this.securityService.logEvent({
      userId: payment.userId,
      type: SecurityEventType.PAYMENT_SUCCESS,
      description: `Payment captured: ${data.providerPaymentId}`,
      severity: 'INFO',
    });
    this.logger.log(`Payment captured and subscription activated: ${data.providerPaymentId}`);
    this.notifications.purchaseConfirmed(payment.id);
  }

  private async handlePaymentFailed(paymentEntity: any) {
    // A failed attempt can be followed by a successful retry on the same order — never downgrade a success.
    const where = { providerOrderId: paymentEntity.order_id, status: PaymentStatus.PENDING };
    const pending = await this.prisma.payment.findFirst({ where, select: { id: true } });
    const { count } = await this.prisma.payment.updateMany({
      where,
      data: {
        status: PaymentStatus.FAILED,
        failureReason: paymentEntity.error_description || 'Payment failed',
      },
    });
    this.logger.log(`Payment failed: ${paymentEntity.id}`);
    // Only when this call made the change, so a repeated webhook does not email twice
    if (pending && count > 0) this.notifications.paymentFailed(pending.id, paymentEntity.error_description);
  }

  /** A full refund also ends the subscription and revokes course access. */
  private async handleRefund(refundEntity: any) {
    const payment = await this.prisma.payment.findUnique({ where: { providerPaymentId: refundEntity.payment_id } });
    if (!payment) {
      this.logger.warn(`No payment record found for refunded payment: ${refundEntity.payment_id}`);
      return;
    }

    const refundAmount = refundEntity.amount / 100;
    const fullRefund = refundAmount >= Number(payment.amount);
    await this.prisma.payment.update({
      where: { id: payment.id },
      data: {
        refundId: refundEntity.id,
        refundAmount,
        ...(fullRefund ? { status: PaymentStatus.REFUNDED } : {}),
      },
    });
    if (fullRefund && payment.subscriptionId) {
      await this.subscriptionsService.updateStatus(payment.subscriptionId, SubscriptionStatus.CANCELLED);
    }
    this.logger.log(`Refund processed: ${refundEntity.id}${fullRefund ? ' (access revoked)' : ' (partial)'}`);
    this.notifications.refundProcessed(payment.id, refundAmount, fullRefund);
  }

  async getPaymentHistory(userId: string) {
    const payments = await this.prisma.payment.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        courseId: true,
        amount: true,
        currency: true,
        status: true,
        provider: true,
        providerOrderId: true,
        refundAmount: true,
        createdAt: true,
        // Never expose signature or full webhook payload to students
      },
    });
    return this.withCourseTitles(payments);
  }

  async getAdminPayments(query: { page?: number; limit?: number; status?: string; category?: PaymentCategory }) {
    const take = Math.min(Number(query.limit) || 20, 100);
    const skip = ((Number(query.page) || 1) - 1) * take;
    const status = this.parseStatus(query.status);
    const base: Prisma.PaymentWhereInput = status ? { status } : {};
    const statusSql = status ? Prisma.sql`AND p."status" = ${status}::"PaymentStatus"` : Prisma.empty;

    // Payment has no relation to Course (courses can be deleted while their payments
    // stay), so the category split joins the two tables in the database instead of
    // loading every course id.
    const [all, byType, pageIds] = await Promise.all([
      this.prisma.payment.count({ where: base }),
      this.prisma.$queryRaw<{ type: CourseType; count: bigint }[]>`
        SELECT c."type" AS type, count(*) AS count
        FROM "payments" p JOIN "courses" c ON c."id" = p."courseId"
        WHERE TRUE ${statusSql}
        GROUP BY c."type"`,
      query.category
        ? this.prisma.$queryRaw<{ id: string }[]>`
            SELECT p."id" FROM "payments" p JOIN "courses" c ON c."id" = p."courseId"
            WHERE c."type" = ${CATEGORY_COURSE_TYPE[query.category]}::"CourseType" ${statusSql}
            ORDER BY p."createdAt" DESC
            LIMIT ${take} OFFSET ${skip}`
        : null,
    ]);
    const countOf = (type: CourseType) => Number(byType.find((r) => r.type === type)?.count ?? 0);
    const counts = { all, subscription: countOf(CourseType.LIVE), purchase: countOf(CourseType.RECORDED) };

    const payments = await this.prisma.payment.findMany({
      where: pageIds ? { id: { in: pageIds.map((r) => r.id) } } : base,
      ...(pageIds ? {} : { skip, take }),
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        courseId: true,
        amount: true,
        currency: true,
        status: true,
        provider: true,
        providerOrderId: true,
        providerPaymentId: true,
        webhookVerified: true,
        failureReason: true,
        refundAmount: true,
        createdAt: true,
        user: {
          select: {
            id: true,
            email: true,
            studentProfile: { select: { firstName: true, lastName: true } },
          },
        },
      },
    });

    return {
      data: await this.withCourseTitles(payments),
      pagination: { total: query.category ? counts[query.category] : all, page: query.page || 1, limit: take },
      counts,
    };
  }

  async getRevenueStats(category?: PaymentCategory) {
    // Test-mode purchases are not real revenue.
    if (!category) {
      const result = await this.prisma.payment.aggregate({
        where: { status: PaymentStatus.SUCCESS, provider: { not: 'mock' } },
        _sum: { amount: true },
        _count: true,
      });
      return { totalRevenue: result._sum.amount || 0, totalPayments: result._count };
    }
    const [row] = await this.prisma.$queryRaw<{ total: Prisma.Decimal | null; count: bigint }[]>`
      SELECT sum(p."amount") AS total, count(*) AS count
      FROM "payments" p JOIN "courses" c ON c."id" = p."courseId"
      WHERE p."status" = 'SUCCESS' AND p."provider" <> 'mock'
        AND c."type" = ${CATEGORY_COURSE_TYPE[category]}::"CourseType"`;
    return { totalRevenue: row?.total || 0, totalPayments: Number(row?.count ?? 0) };
  }

  // ─── Helpers ───────────────────────────────────────────────

  /** Published course the student is not already enrolled in, with the price they pay. */
  private async getPurchasableCourse(userId: string, courseId: string) {
    const course = await this.prisma.course.findUnique({ where: { id: courseId } });
    if (!course || !course.isPublished) {
      throw new BadRequestException({ message: 'Course is not available for purchase.', code: 'COURSE_NOT_AVAILABLE' });
    }
    const enrollment = await this.prisma.courseEnrollment.findUnique({
      where: { userId_courseId: { userId, courseId } },
    });
    if (enrollment?.isActive && (!enrollment.expiresAt || enrollment.expiresAt > new Date())) {
      throw new BadRequestException({ message: 'You are already enrolled in this course.', code: 'ALREADY_ENROLLED' });
    }

    // discountPrice is the selling price after discount; 0 makes the course free.
    const fullPrice = Number(course.price);
    const discount = course.discountPrice != null ? Number(course.discountPrice) : null;
    const price = discount != null && discount < fullPrice ? discount : fullPrice;
    return { course, price, currency: course.currency || 'INR' };
  }

  /** Retrying checkout reuses the open pending subscription instead of piling up new ones. */
  private async reusePendingSubscription(userId: string, courseId: string, amount: number, currency: string) {
    const pending = await this.prisma.subscription.findFirst({
      where: { userId, courseId, status: SubscriptionStatus.PENDING },
      orderBy: { createdAt: 'desc' },
    });
    if (pending) {
      return this.prisma.subscription.update({ where: { id: pending.id }, data: { amount, currency } });
    }
    return this.subscriptionsService.createSubscription({ userId, courseId, amount, currency });
  }

  /** Adds each payment's course title and type (LIVE = subscription, RECORDED = one-time purchase). */
  private async withCourseTitles<T extends { courseId: string | null }>(payments: T[]) {
    const ids = [...new Set(payments.map((p) => p.courseId).filter((id): id is string => !!id))];
    const courses = await this.prisma.course.findMany({
      where: { id: { in: ids } },
      select: { id: true, title: true, type: true },
    });
    const byId = new Map(courses.map((c) => [c.id, c]));
    return payments.map((p) => {
      const course = p.courseId ? byId.get(p.courseId) : undefined;
      return { ...p, courseTitle: course?.title ?? null, courseType: course?.type ?? null };
    });
  }

  /** A status filter from the query string; unknown values are rejected rather than sent to the database. */
  private parseStatus(status?: string): PaymentStatus | undefined {
    if (!status) return undefined;
    if (!(Object.values(PaymentStatus) as string[]).includes(status)) {
      throw new BadRequestException({ message: `Unknown payment status: ${status}`, code: 'INVALID_STATUS' });
    }
    return status as PaymentStatus;
  }

  private razorpayConfigured() {
    return this.isRealSecret(this.configService.get<string>('RAZORPAY_KEY_ID', ''))
      && this.isRealSecret(this.configService.get<string>('RAZORPAY_KEY_SECRET', ''));
  }

  /**
   * "Test Purchase" grants access without paying, so it is off unless explicitly
   * enabled with ALLOW_MOCK_PAYMENTS=true. Real access comes only from a verified
   * Razorpay payment (or a free course / admin enrollment).
   */
  private mockAllowed() {
    return this.configService.get<string>('ALLOW_MOCK_PAYMENTS') === 'true'
      && this.configService.get<string>('NODE_ENV') !== 'production';
  }

  /** Placeholder values from .env.example count as not configured. */
  private isRealSecret(value: string) {
    return !!value && !value.startsWith('REPLACE');
  }

  private signaturesMatch(expected: string, given?: string) {
    const a = Buffer.from(expected);
    const b = Buffer.from(given || '');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
}
