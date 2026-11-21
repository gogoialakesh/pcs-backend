import { Controller, Get, Patch, Body, Param, Query, UseGuards, ParseUUIDPipe } from '@nestjs/common';
import { SubscriptionsService } from './subscriptions.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role, SubscriptionStatus } from '@prisma/client';
import { IsEnum } from 'class-validator';

class UpdateSubscriptionStatusDto {
  @IsEnum(SubscriptionStatus) status: SubscriptionStatus;
}

@Controller('subscriptions')
@UseGuards(JwtAuthGuard, RolesGuard)
export class SubscriptionsController {
  constructor(private readonly subscriptionsService: SubscriptionsService) {}

  @Get('my')
  async getMy(@CurrentUser('id') userId: string) {
    return this.subscriptionsService.getMySubscriptions(userId);
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Get('admin/all')
  async getAll(
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('status') status?: SubscriptionStatus,
  ) {
    return this.subscriptionsService.getAllSubscriptions({ page, limit, status });
  }

  @Roles(Role.ADMIN, Role.STAFF)
  @Get('admin/stats')
  async getStats() {
    return this.subscriptionsService.getStats();
  }

  @Roles(Role.ADMIN)
  @Patch('admin/:id/status')
  async updateStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSubscriptionStatusDto,
  ) {
    return this.subscriptionsService.updateStatus(id, dto.status);
  }
}
