import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  Req,
  Headers,
  UseGuards,
  RawBodyRequest,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Request } from 'express';
import { PaymentsService, isPaymentCategory } from './payments.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Role } from '@prisma/client';
import { IsUUID, IsString } from 'class-validator';

class CreateOrderDto {
  @IsUUID() courseId: string;
}

class VerifyPaymentDto {
  @IsString() razorpayOrderId: string;
  @IsString() razorpayPaymentId: string;
  @IsString() razorpaySignature: string;
}

@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  /** Checkout methods available right now (Razorpay configured, test mode allowed). */
  @Public()
  @Get('config')
  getConfig() {
    return this.paymentsService.getCheckoutConfig();
  }

  @UseGuards(JwtAuthGuard)
  @Post('create-order')
  async createOrder(
    @Body() dto: CreateOrderDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.paymentsService.createOrder(userId, dto.courseId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('mock-purchase')
  @HttpCode(HttpStatus.OK)
  async mockPurchase(
    @Body() dto: CreateOrderDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.paymentsService.mockPurchase(userId, dto.courseId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('verify')
  @HttpCode(HttpStatus.OK)
  async verifyPayment(
    @Body() dto: VerifyPaymentDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.paymentsService.verifyPayment({ ...dto, userId });
  }

  /**
   * Razorpay webhook endpoint.
   * Must be PUBLIC — Razorpay calls this directly.
   * Signature verification happens inside the service.
   */
  @Public()
  @Post('webhook/razorpay')
  @HttpCode(HttpStatus.OK)
  async razorpayWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-razorpay-signature') signature: string,
  ) {
    if (!req.rawBody) {
      return { received: false, error: 'No raw body' };
    }
    return this.paymentsService.handleWebhook(req.rawBody, signature);
  }

  @UseGuards(JwtAuthGuard)
  @Get('history')
  async getHistory(@CurrentUser('id') userId: string) {
    return this.paymentsService.getPaymentHistory(userId);
  }

  // ── Admin routes ───────────────────────────────────────────
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN, Role.STAFF)
  @Get('admin/all')
  async adminGetAll(
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('status') status?: string,
    @Query('category') category?: string,
  ) {
    // category: 'subscription' (live courses) or 'purchase' (recorded courses); anything else lists all
    return this.paymentsService.getAdminPayments({
      page,
      limit,
      status,
      category: isPaymentCategory(category) ? category : undefined,
    });
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  @Get('admin/revenue')
  async getRevenue(@Query('category') category?: string) {
    return this.paymentsService.getRevenueStats(isPaymentCategory(category) ? category : undefined);
  }
}
