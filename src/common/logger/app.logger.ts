import { Injectable, LoggerService, LogLevel } from '@nestjs/common';

/**
 * Structured application logger.
 *
 * Outputs JSON in production for log aggregation systems (Datadog, Logtail, etc.)
 * Outputs human-readable format in development.
 */
@Injectable()
export class AppLogger implements LoggerService {
  private readonly isProduction = process.env.NODE_ENV === 'production';
  private readonly logLevel = process.env.LOG_LEVEL || 'debug';

  private readonly levels: LogLevel[] = ['error', 'warn', 'log', 'debug', 'verbose'];

  private shouldLog(level: LogLevel): boolean {
    const levelMap: Record<string, number> = {
      error: 0, warn: 1, log: 2, debug: 3, verbose: 4,
    };
    const configuredLevel = this.logLevel as LogLevel;
    return (levelMap[level] ?? 0) <= (levelMap[configuredLevel] ?? 3);
  }

  log(message: any, context?: string) {
    if (!this.shouldLog('log')) return;
    this.write('INFO', message, context);
  }

  error(message: any, trace?: string, context?: string) {
    if (!this.shouldLog('error')) return;
    this.write('ERROR', message, context, trace);
  }

  warn(message: any, context?: string) {
    if (!this.shouldLog('warn')) return;
    this.write('WARN', message, context);
  }

  debug(message: any, context?: string) {
    if (!this.shouldLog('debug')) return;
    this.write('DEBUG', message, context);
  }

  verbose(message: any, context?: string) {
    if (!this.shouldLog('verbose')) return;
    this.write('VERBOSE', message, context);
  }

  private write(level: string, message: any, context?: string, trace?: string) {
    const timestamp = new Date().toISOString();

    if (this.isProduction) {
      // Structured JSON for log aggregation
      const entry: Record<string, any> = {
        timestamp,
        level,
        message: typeof message === 'string' ? message : JSON.stringify(message),
        service: 'civil-services-backend',
      };
      if (context) entry.context = context;
      if (trace) entry.trace = trace;
      // Avoid logging sensitive fields
      console.log(JSON.stringify(entry));
    } else {
      // Human-readable for development
      const ctx = context ? `[${context}]` : '';
      const prefix = `${timestamp} ${level.padEnd(7)} ${ctx}`;
      if (level === 'ERROR') {
        console.error(prefix, message, trace || '');
      } else if (level === 'WARN') {
        console.warn(prefix, message);
      } else {
        console.log(prefix, message);
      }
    }
  }
}
