import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';

/**
 * Basic input sanitization middleware.
 * Strips null bytes and limits string length to prevent oversized payloads
 * from reaching controllers.
 *
 * The primary defense against injection is Prisma (parameterized queries)
 * and class-validator whitelist:true. This is a secondary defense.
 */
@Injectable()
export class SanitizeMiddleware implements NestMiddleware {
  private readonly MAX_STRING_LENGTH = 10000;

  use(req: Request, _res: Response, next: NextFunction) {
    if (req.body && typeof req.body === 'object') {
      req.body = this.sanitize(req.body);
    }
    next();
  }

  private sanitize(obj: any): any {
    if (typeof obj === 'string') {
      // Remove null bytes, control characters (except newlines)
      return obj
        .replace(/\0/g, '')
        .replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
        .substring(0, this.MAX_STRING_LENGTH);
    }
    if (Array.isArray(obj)) {
      return obj.slice(0, 1000).map((item) => this.sanitize(item));
    }
    if (obj !== null && typeof obj === 'object') {
      const sanitized: Record<string, any> = {};
      for (const [key, value] of Object.entries(obj)) {
        // Only allow string keys, skip prototype pollution attempts
        if (
          key === '__proto__' ||
          key === 'constructor' ||
          key === 'prototype'
        ) {
          continue;
        }
        sanitized[key] = this.sanitize(value);
      }
      return sanitized;
    }
    return obj;
  }
}
