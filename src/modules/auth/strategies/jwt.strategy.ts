import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../config/prisma.service';

export interface JwtPayload {
  sub: string;     // userId
  email: string;
  role: string;
  sessionId?: string;
  deviceId?: string;
  iat?: number;
  exp?: number;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    private configService: ConfigService,
    private prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('JWT_SECRET') || 'missing-secret',
    });
  }

  async validate(payload: JwtPayload) {
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        role: true,
        isActive: true,
        isLocked: true,
        lockedUntil: true,
      },
    });

    if (!user) {
      throw new UnauthorizedException({
        message: 'Your session has expired. Please log in again.',
        code: 'SESSION_EXPIRED',
      });
    }

    if (!user.isActive) {
      throw new UnauthorizedException({
        message: 'Your account has been deactivated. Please contact support.',
        code: 'ACCOUNT_DEACTIVATED',
      });
    }

    if (user.isLocked) {
      if (user.lockedUntil && user.lockedUntil > new Date()) {
        throw new UnauthorizedException({
          message: 'Your account is temporarily locked due to multiple failed login attempts.',
          code: 'ACCOUNT_LOCKED',
        });
      }
    }

    // A device signed out remotely (or replaced at login) loses access at once,
    // rather than when its access token expires.
    if (payload.deviceId) {
      const device = await this.prisma.device.findUnique({
        where: { id: payload.deviceId },
        select: { isActive: true, isBlocked: true },
      });
      if (!device || !device.isActive || device.isBlocked) {
        throw new UnauthorizedException({
          message: 'This device was signed out. Please log in again.',
          code: 'DEVICE_SIGNED_OUT',
        });
      }
    }

    return {
      id: user.id,
      email: user.email,
      role: user.role,
      sessionId: payload.sessionId,
      deviceId: payload.deviceId,
    };
  }
}
