import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../config/prisma.service';
import { SecurityService } from '../security/security.service';
import { EmailService } from '../../common/email/email.service';
import { NotificationEmailService } from '../../common/email/notification-email.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { hashPassword, comparePassword, generateToken, hashToken, getDummyPasswordHash } from '../../common/utils/hash.util';
import { DeviceType, Role, SecurityEventType } from '@prisma/client';
import * as jwt from 'jsonwebtoken';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private securityService: SecurityService,
    private emailService: EmailService,
    private notifications: NotificationEmailService,
  ) {}

  // ─── Current user ──────────────────────────────────────────
  async getMe(user: { id: string; sessionId?: string; deviceId?: string }) {
    const record = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: {
        id: true,
        email: true,
        phone: true,
        role: true,
        isEmailVerified: true,
        lastLoginAt: true,
        createdAt: true,
        studentProfile: true,
        teacherProfile: true,
      },
    });
    return { ...record, sessionId: user.sessionId, deviceId: user.deviceId };
  }

  // ─── Register ──────────────────────────────────────────────
  async register(dto: RegisterDto, ipAddress?: string, userAgent?: string) {
    // Check for duplicate email/phone
    const existingUser = await this.prisma.user.findFirst({
      where: {
        OR: [{ email: dto.email.toLowerCase() }, { phone: dto.phone }],
      },
    });

    if (existingUser) {
      const field = existingUser.email === dto.email.toLowerCase() ? 'email' : 'phone number';
      throw new ConflictException({
        message: `An account with this ${field} already exists.`,
        code: 'USER_ALREADY_EXISTS',
      });
    }

    const passwordHash = await hashPassword(dto.password);

    // Create user + profile in a transaction
    const user = await this.prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({
        data: {
          email: dto.email.toLowerCase(),
          phone: dto.phone,
          passwordHash,
          role: Role.STUDENT,
          studentProfile: {
            create: {
              firstName: dto.firstName,
              lastName: dto.lastName,
              displayName: `${dto.firstName} ${dto.lastName}`,
              targetExam: dto.targetExam,
            },
          },
        },
        include: { studentProfile: true },
      });
      return newUser;
    });

    // No tokens yet: the account can sign in once the email address is verified.
    // The device is registered at that first sign-in.
    await this.sendVerificationEmail(user.id, user.email, user.studentProfile?.firstName);
    this.logger.log(`New account registered: ${user.id} (email verification pending)`);

    return {
      requiresEmailVerification: true,
      email: user.email,
      message: 'Account created. Check your inbox for a link to verify your email address.',
    };
  }

  // ─── Email verification ────────────────────────────────────
  private async sendVerificationEmail(userId: string, email: string, firstName?: string) {
    // Only the newest link works
    await this.prisma.emailVerification.updateMany({
      where: { userId, type: 'EMAIL_VERIFY', isUsed: false },
      data: { isUsed: true },
    });

    const token = generateToken(32);
    await this.prisma.emailVerification.create({
      data: {
        userId,
        tokenHash: hashToken(token),
        type: 'EMAIL_VERIFY',
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });

    const frontendUrl = this.configService.get<string>('FRONTEND_URL', 'http://localhost:3000');
    const link = `${frontendUrl}/auth/verify-email?token=${token}`;
    const sent = await this.emailService.sendVerificationEmail(email, firstName, link);
    if (!sent && this.configService.get<string>('NODE_ENV') !== 'production') {
      // Dev only: surface the link so the flow can be exercised without email
      this.logger.log(`[dev] Email verification link: ${link}`);
    }
    return sent;
  }

  async verifyEmail(token: string) {
    const record = await this.prisma.emailVerification.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: { select: { id: true, email: true, isEmailVerified: true } } },
    });

    if (!record || record.type !== 'EMAIL_VERIFY' || record.isUsed || record.expiresAt < new Date()) {
      throw new BadRequestException({
        message: 'This verification link is invalid or has expired. Request a new one.',
        code: 'INVALID_VERIFICATION_TOKEN',
      });
    }

    await this.prisma.$transaction([
      this.prisma.emailVerification.update({
        where: { id: record.id },
        data: { isUsed: true, usedAt: new Date() },
      }),
      this.prisma.user.update({ where: { id: record.userId }, data: { isEmailVerified: true } }),
    ]);

    return { email: record.user.email, message: 'Email verified. You can sign in now.' };
  }

  async resendVerification(email: string) {
    const generic = { message: 'If that account exists and is not verified yet, a new link has been sent.' };
    const user = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase() },
      include: { studentProfile: { select: { firstName: true } } },
    });
    // Same answer either way, so this cannot be used to find registered emails
    if (!user || user.isEmailVerified || !user.isActive) return generic;

    await this.sendVerificationEmail(user.id, user.email, user.studentProfile?.firstName);
    return generic;
  }

  // ─── Login ─────────────────────────────────────────────────
  async login(dto: LoginDto, ipAddress?: string, userAgent?: string) {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
      include: { studentProfile: true, teacherProfile: true },
    });

    // Always run a full-cost bcrypt compare, so an unknown email takes as long as a wrong password
    const passwordValid = user
      ? await comparePassword(dto.password, user.passwordHash)
      : await comparePassword(dto.password, await getDummyPasswordHash()).then(() => false);

    // A locked account gets the same answer whether or not the password is right;
    // otherwise guessing could continue during the lock and only the sign-in would wait.
    if (user?.isLocked && user.lockedUntil && user.lockedUntil > new Date()) {
      throw new UnauthorizedException({
        message: 'Your account is temporarily locked due to multiple failed login attempts. Try again later.',
        code: 'ACCOUNT_LOCKED',
      });
    }

    if (!user || !passwordValid) {
      if (user) {
        await this.handleFailedLogin(user.id, ipAddress, userAgent);
      } else {
        await this.securityService.logEvent({
          type: SecurityEventType.LOGIN_FAILED,
          description: `Failed login attempt for email: ${dto.email}`,
          ipAddress,
          userAgent,
          severity: 'WARN',
        });
      }
      throw new UnauthorizedException({
        message: 'Invalid email or password.',
        code: 'INVALID_CREDENTIALS',
      });
    }

    if (!user.isActive) {
      throw new UnauthorizedException({
        message: 'Your account has been deactivated. Please contact support.',
        code: 'ACCOUNT_DEACTIVATED',
      });
    }

    // Reset failed login counter on success
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        failedLoginCount: 0,
        isLocked: false,
        lockedUntil: null,
        lastLoginAt: new Date(),
        lastLoginIp: ipAddress,
      },
    });

    if (!user.isEmailVerified) {
      throw new ForbiddenException({
        message: 'Please verify your email address before signing in. Check your inbox for the link.',
        code: 'EMAIL_NOT_VERIFIED',
      });
    }

    // Students are limited to registered devices, so a login that names no
    // device would sidestep the limit. Checked after the password, like the
    // other account errors.
    if (user.role === Role.STUDENT && !dto.deviceId) {
      throw new BadRequestException({
        message: 'A device ID is required to sign in.',
        code: 'DEVICE_ID_REQUIRED',
      });
    }

    // Handle device registration/verification
    let deviceRecord: any = null;
    if (dto.deviceId) {
      deviceRecord = await this.handleDeviceLogin(user.id, {
        deviceId: dto.deviceId,
        deviceName: dto.deviceName,
        deviceType: (dto.deviceType as DeviceType) || DeviceType.WEB,
        ipAddress,
        userAgent,
      }, dto.replaceDeviceId);
    }

    const tokens = await this.generateTokens(
      user.id,
      user.email,
      user.role,
      deviceRecord?.id,
      ipAddress,
      userAgent,
    );

    await this.securityService.logEvent({
      userId: user.id,
      type: SecurityEventType.LOGIN_SUCCESS,
      description: 'Successful login',
      ipAddress,
      userAgent,
      deviceId: deviceRecord?.id,
      severity: 'INFO',
    });

    return {
      user: this.sanitizeUser(user),
      ...tokens,
    };
  }

  // ─── Refresh Token ─────────────────────────────────────────
  async refreshTokens(refreshToken: string, ipAddress?: string, userAgent?: string) {
    const tokenHash = hashToken(refreshToken);

    const storedToken = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!storedToken || storedToken.isRevoked || storedToken.expiresAt < new Date()) {
      throw new UnauthorizedException({
        message: 'Invalid or expired refresh token. Please log in again.',
        code: 'INVALID_REFRESH_TOKEN',
      });
    }

    // Revoke the used refresh token (token rotation). Conditional, so when the same
    // token arrives twice at once only one request wins and gets a new pair.
    const { count: claimed } = await this.prisma.refreshToken.updateMany({
      where: { id: storedToken.id, isRevoked: false },
      data: { isRevoked: true, revokedAt: new Date() },
    });
    if (claimed === 0) {
      throw new UnauthorizedException({
        message: 'Invalid or expired refresh token. Please log in again.',
        code: 'INVALID_REFRESH_TOKEN',
      });
    }

    const user = storedToken.user;
    if (!user.isActive) {
      throw new UnauthorizedException({ message: 'Account deactivated.', code: 'ACCOUNT_DEACTIVATED' });
    }

    if (storedToken.deviceId) {
      const device = await this.prisma.device.findUnique({ where: { id: storedToken.deviceId } });
      if (!device || !device.isActive || device.isBlocked) {
        throw new UnauthorizedException({
          message: 'This device was signed out. Please log in again.',
          code: 'DEVICE_SIGNED_OUT',
        });
      }
    }

    // Issue new token pair
    const tokens = await this.generateTokens(
      user.id,
      user.email,
      user.role,
      storedToken.deviceId ?? undefined,
      ipAddress,
      userAgent,
    );

    await this.securityService.logEvent({
      userId: user.id,
      type: SecurityEventType.TOKEN_REFRESH,
      description: 'Access token refreshed',
      ipAddress,
      userAgent,
      severity: 'INFO',
    });

    return tokens;
  }

  // ─── Logout ────────────────────────────────────────────────
  async logout(userId: string, refreshToken?: string) {
    if (refreshToken) {
      const tokenHash = hashToken(refreshToken);
      await this.prisma.refreshToken.updateMany({
        where: { tokenHash, userId },
        data: { isRevoked: true, revokedAt: new Date() },
      });
    }
    // Revoke all sessions for this user (full logout)
    await this.prisma.session.updateMany({
      where: { userId, isActive: true },
      data: { isActive: false, revokedAt: new Date(), revokedReason: 'LOGOUT' },
    });

    await this.securityService.logEvent({
      userId,
      type: SecurityEventType.LOGOUT,
      description: 'User logged out',
      severity: 'INFO',
    });
  }

  // ─── Forgot Password ───────────────────────────────────────
  async forgotPassword(email: string, ipAddress?: string) {
    const user = await this.prisma.user.findUnique({ where: { email: email.toLowerCase() } });

    // Always return success (don't reveal if email exists)
    if (!user) {
      this.logger.warn(`Password reset requested for non-existent email: ${email}`);
      return { message: 'If an account with that email exists, a reset link has been sent.' };
    }

    // Invalidate previous reset tokens
    await this.prisma.passwordResetToken.updateMany({
      where: { userId: user.id, isUsed: false },
      data: { isUsed: true },
    });

    const token = generateToken(32);
    const tokenHash = hashToken(token);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await this.prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash, expiresAt },
    });

    await this.securityService.logEvent({
      userId: user.id,
      type: SecurityEventType.PASSWORD_RESET_REQUESTED,
      description: 'Password reset requested',
      ipAddress,
      severity: 'INFO',
    });

    const frontendUrl = this.configService.get<string>('FRONTEND_URL', 'http://localhost:3000');
    const resetLink = `${frontendUrl}/auth/reset-password?token=${token}`;
    const sent = await this.emailService.sendPasswordResetEmail(user.email, resetLink);
    if (!sent && this.configService.get<string>('NODE_ENV') !== 'production') {
      // Dev only: surface the link so the reset flow can be exercised without email
      this.logger.log(`[dev] Password reset link: ${resetLink}`);
    }

    return { message: 'If an account with that email exists, a reset link has been sent.' };
  }

  // ─── Reset Password ────────────────────────────────────────
  async resetPassword(token: string, newPassword: string, ipAddress?: string) {
    const tokenHash = hashToken(token);

    const resetToken = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!resetToken || resetToken.isUsed || resetToken.expiresAt < new Date()) {
      throw new BadRequestException({
        message: 'This password reset link is invalid or has expired.',
        code: 'INVALID_RESET_TOKEN',
      });
    }

    const passwordHash = await hashPassword(newPassword);

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: resetToken.userId },
        data: { passwordHash, failedLoginCount: 0, isLocked: false, lockedUntil: null },
      });
      await tx.passwordResetToken.update({
        where: { id: resetToken.id },
        data: { isUsed: true, usedAt: new Date() },
      });
      // Revoke all refresh tokens on password reset
      await tx.refreshToken.updateMany({
        where: { userId: resetToken.userId },
        data: { isRevoked: true, revokedAt: new Date() },
      });
    });

    await this.securityService.logEvent({
      userId: resetToken.userId,
      type: SecurityEventType.PASSWORD_RESET_COMPLETED,
      description: 'Password successfully reset',
      ipAddress,
      severity: 'INFO',
    });

    return { message: 'Password has been reset successfully. Please log in with your new password.' };
  }

  // ─── Private Helpers ───────────────────────────────────────

  private async generateTokens(
    userId: string,
    email: string,
    role: string,
    deviceId?: string,
    ipAddress?: string,
    userAgent?: string,
  ) {
    const jwtSecret = this.configService.get<string>('JWT_SECRET');
    const refreshSecret = this.configService.get<string>('JWT_REFRESH_SECRET');
    const expiresIn = this.configService.get<string>('JWT_EXPIRES_IN', '15m');
    const refreshExpiresIn = this.configService.get<string>('JWT_REFRESH_EXPIRES_IN', '7d');

    if (!jwtSecret || !refreshSecret) {
      throw new Error('JWT secrets are not configured. Set JWT_SECRET and JWT_REFRESH_SECRET in .env');
    }

    const payload = { sub: userId, email, role, deviceId };

    const accessToken = jwt.sign(payload, jwtSecret, { expiresIn } as any);
    const rawRefreshToken = generateToken(48);
    const tokenHash = hashToken(rawRefreshToken);

    // Parse refresh expiry
    const refreshMs = this.parseExpiry(refreshExpiresIn);
    const expiresAt = new Date(Date.now() + refreshMs);

    await this.prisma.refreshToken.create({
      data: {
        userId,
        tokenHash,
        deviceId: deviceId || null,
        expiresAt,
        ipAddress,
        userAgent,
      },
    });

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      expiresIn: this.parseExpiry(expiresIn) / 1000,
    };
  }

  private parseExpiry(expiry: string): number {
    const match = expiry.match(/^(\d+)([smhd])$/);
    if (!match) return 900000; // default 15 min
    const value = parseInt(match[1], 10);
    const unit = match[2];
    const multipliers: Record<string, number> = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
    return value * multipliers[unit];
  }

  private async handleFailedLogin(userId: string, ipAddress?: string, userAgent?: string) {
    const MAX_ATTEMPTS = 5;
    const LOCK_DURATION_MINUTES = 30;

    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { failedLoginCount: { increment: 1 } },
    });

    if (user.failedLoginCount >= MAX_ATTEMPTS) {
      await this.prisma.user.update({
        where: { id: userId },
        data: {
          isLocked: true,
          lockedUntil: new Date(Date.now() + LOCK_DURATION_MINUTES * 60 * 1000),
        },
      });
      await this.securityService.logEvent({
        userId,
        type: SecurityEventType.ACCOUNT_LOCKED,
        description: `Account locked after ${MAX_ATTEMPTS} failed login attempts`,
        ipAddress,
        userAgent,
        severity: 'CRITICAL',
      });
    } else {
      await this.securityService.logEvent({
        userId,
        type: SecurityEventType.LOGIN_FAILED,
        description: `Failed login attempt (${user.failedLoginCount}/${MAX_ATTEMPTS})`,
        ipAddress,
        userAgent,
        severity: 'WARN',
      });
    }
  }

  private async registerDevice(
    userId: string,
    deviceData: {
      deviceId: string;
      deviceName?: string;
      deviceType?: DeviceType;
      ipAddress?: string;
      userAgent?: string;
    },
  ) {
    return this.prisma.device.upsert({
      where: { userId_deviceId: { userId, deviceId: deviceData.deviceId } },
      create: {
        userId,
        deviceId: deviceData.deviceId,
        deviceName: deviceData.deviceName,
        deviceType: deviceData.deviceType || DeviceType.WEB,
        lastIpAddress: deviceData.ipAddress,
        lastActiveAt: new Date(),
      },
      update: {
        // A device that was signed out earlier becomes active again
        isActive: true,
        lastIpAddress: deviceData.ipAddress,
        lastActiveAt: new Date(),
        deviceName: deviceData.deviceName || undefined,
      },
    });
  }

  private async handleDeviceLogin(
    userId: string,
    deviceData: {
      deviceId: string;
      deviceName?: string;
      deviceType?: DeviceType;
      ipAddress?: string;
      userAgent?: string;
    },
    replaceDeviceId?: string,
  ) {
    const existingDevice = await this.prisma.device.findUnique({
      where: { userId_deviceId: { userId, deviceId: deviceData.deviceId } },
    });

    if (existingDevice?.isBlocked) {
      throw new ForbiddenException({
        message: 'This device has been blocked. Please contact support.',
        code: 'DEVICE_BLOCKED',
      });
    }
    if (existingDevice?.isActive) {
      return this.prisma.device.update({
        where: { id: existingDevice.id },
        data: { lastIpAddress: deviceData.ipAddress, lastActiveAt: new Date() },
      });
    }

    // New (or previously signed-out) device — enforce the device limit for students
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (user?.role === Role.STUDENT) {
      const maxDevices = Number(this.configService.get('MAX_DEVICES_PER_STUDENT', 2));
      let activeDevices = await this.prisma.device.findMany({
        where: { userId, isActive: true, isBlocked: false },
        orderBy: { lastActiveAt: 'desc' },
        select: { id: true, deviceName: true, deviceType: true, lastActiveAt: true, registeredAt: true },
      });

      // The student chose a device to sign out so this one can take its place
      if (activeDevices.length >= maxDevices && replaceDeviceId) {
        if (activeDevices.some((d) => d.id === replaceDeviceId)) {
          await this.securityService.revokeDevice(userId, replaceDeviceId, 'REPLACED_AT_LOGIN');
          activeDevices = activeDevices.filter((d) => d.id !== replaceDeviceId);
        }
      }

      if (activeDevices.length >= maxDevices) {
        // The password is already verified here, so the device list is safe to return.
        throw new ForbiddenException({
          message: `You are already signed in on ${maxDevices} devices. Sign out of one of them to continue on this device.`,
          code: 'MAX_DEVICES_EXCEEDED',
          data: { maxDevices, devices: activeDevices },
        });
      }
    }

    // The first device an account ever signs in on is not news to its owner
    const knownDevices = await this.prisma.device.count({ where: { userId } });
    const device = await this.registerDevice(userId, deviceData);
    if (knownDevices > 0) {
      this.notifications.newDeviceSignIn(userId, {
        userAgent: deviceData.userAgent,
        ipAddress: deviceData.ipAddress,
      });
    }

    await this.securityService.logEvent({
      userId,
      type: SecurityEventType.NEW_DEVICE_REGISTERED,
      description: `New device registered: ${deviceData.deviceName || deviceData.deviceId}`,
      ipAddress: deviceData.ipAddress,
      userAgent: deviceData.userAgent,
      deviceId: device.id,
      severity: 'WARN',
    });

    return device;
  }

  private sanitizeUser(user: any) {
    const { passwordHash, ...sanitized } = user;
    return sanitized;
  }
}
