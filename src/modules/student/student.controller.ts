import { Controller, Get, Param, UseGuards, ParseUUIDPipe } from '@nestjs/common';
import { StudentService } from './student.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '@prisma/client';

@Controller('student')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.STUDENT, Role.ADMIN)
export class StudentController {
  constructor(private readonly studentService: StudentService) {}

  @Get('courses/:courseId/learn')
  async getLearningView(
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @CurrentUser() user: { id: string; role: Role },
  ) {
    return this.studentService.getLearningView(user.id, user.role, courseId);
  }

  @Get('progress')
  async getProgress(@CurrentUser('id') userId: string) {
    return this.studentService.getProgress(userId);
  }
}
