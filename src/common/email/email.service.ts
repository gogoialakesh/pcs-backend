import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

interface SendEmailParams {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface EmailMessage {
  subject: string;
  /** Plain-text paragraphs; rendered escaped, with line breaks kept. */
  lines: string[];
  buttonLabel?: string;
  buttonUrl?: string;
  footer?: string;
}

export interface EmailRecipient {
  email: string;
  firstName?: string | null;
}

/** Resend accepts at most this many emails in one batch call. */
const BATCH_SIZE = 100;

/**
 * Transactional email through Resend (https://resend.com).
 * Without RESEND_API_KEY nothing is sent and the message is logged instead,
 * so the flows can still be exercised in development.
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  constructor(private config: ConfigService) {}

  /** The platform name used in subjects and bodies. */
  get brand(): string {
    return this.config.get<string>('EMAIL_FROM_NAME', 'PCS Academy');
  }

  private get apiKey(): string | undefined {
    return this.config.get<string>('RESEND_API_KEY') || undefined;
  }

  private get from(): string {
    const address = this.config.get<string>('EMAIL_FROM_ADDRESS', 'onboarding@resend.dev');
    const name = this.config.get<string>('EMAIL_FROM_NAME', 'PCS Academy');
    return `${name} <${address}>`;
  }

  /** Returns true when the provider accepted the message. Never throws. */
  async send({ to, subject, html, text }: SendEmailParams): Promise<boolean> {
    if (!this.apiKey) {
      this.logger.warn(`RESEND_API_KEY is not set — email to ${to} ("${subject}") was not sent.`);
      return false;
    }
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: this.from, to: [to], subject, html, text }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 500);
        this.logger.error(`Resend rejected email to ${to} (${res.status}): ${detail}`);
        return false;
      }
      return true;
    } catch (err) {
      this.logger.error(`Could not reach Resend for email to ${to}: ${(err as Error).message}`);
      return false;
    }
  }

  /** One templated message to one person. */
  async sendMessage(recipient: EmailRecipient, message: EmailMessage): Promise<boolean> {
    return this.send({ to: recipient.email, ...this.render(recipient, message) });
  }

  /**
   * The same message to many people, each as their own email (nobody sees the
   * other recipients). Returns how many the provider accepted. Never throws.
   */
  async sendMessageToMany(recipients: EmailRecipient[], message: EmailMessage): Promise<number> {
    if (recipients.length === 0) return 0;
    if (!this.apiKey) {
      this.logger.warn(`RESEND_API_KEY is not set — "${message.subject}" was not sent to ${recipients.length} recipient(s).`);
      return 0;
    }

    let accepted = 0;
    for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
      const chunk = recipients.slice(i, i + BATCH_SIZE);
      const body = chunk.map((r) => ({ from: this.from, to: [r.email], ...this.render(r, message) }));
      try {
        const res = await fetch('https://api.resend.com/emails/batch', {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20000),
        });
        if (res.ok) {
          accepted += chunk.length;
        } else {
          this.logger.error(`Resend rejected a batch of ${chunk.length} for "${message.subject}" (${res.status}): ${(await res.text()).slice(0, 500)}`);
        }
      } catch (err) {
        this.logger.error(`Could not reach Resend for a batch of "${message.subject}": ${(err as Error).message}`);
      }
      // Stay under Resend's requests-per-second limit between batches
      if (i + BATCH_SIZE < recipients.length) await new Promise((r) => setTimeout(r, 600));
    }
    return accepted;
  }

  private render(recipient: EmailRecipient, message: EmailMessage) {
    const greeting = `Hi ${recipient.firstName || 'there'},`;
    const text = [
      greeting,
      ...message.lines,
      ...(message.buttonUrl ? [`${message.buttonLabel || 'Open'}: ${message.buttonUrl}`] : []),
      ...(message.footer ? [message.footer] : []),
    ].join('\n\n');
    const paragraphs = message.lines
      .map((line) => `<p style="font-size:15px;line-height:1.5;margin:0 0 16px">${escapeHtml(line).replace(/\n/g, '<br>')}</p>`)
      .join('\n  ');
    const button = message.buttonUrl
      ? `<p style="margin:8px 0 24px"><a href="${escapeHtml(message.buttonUrl)}" style="background:#1d4ed8;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold;display:inline-block">${escapeHtml(message.buttonLabel || 'Open')}</a></p>`
      : '';
    const footer = message.footer
      ? `<p style="font-size:13px;color:#64748b;line-height:1.5;margin:16px 0 0">${escapeHtml(message.footer)}</p>`
      : '';
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#0f172a">
  <p style="font-size:16px;margin:0 0 12px">${escapeHtml(greeting)}</p>
  ${paragraphs}
  ${button}
  ${footer}
</div>`;
    return { subject: message.subject, html, text };
  }

  async sendVerificationEmail(to: string, firstName: string | undefined, link: string): Promise<boolean> {
    const name = this.config.get<string>('EMAIL_FROM_NAME', 'PCS Academy');
    return this.send({
      to,
      subject: `Verify your email for ${name}`,
      text: `Hi ${firstName || 'there'},\n\nConfirm your email address to finish creating your ${name} account:\n${link}\n\nThis link expires in 24 hours. If you did not create an account, you can ignore this email.`,
      html: this.layout(
        `Hi ${escapeHtml(firstName || 'there')},`,
        `Confirm your email address to finish creating your ${escapeHtml(name)} account.`,
        'Verify email',
        link,
        'This link expires in 24 hours. If you did not create an account, you can ignore this email.',
      ),
    });
  }

  async sendPasswordResetEmail(to: string, link: string): Promise<boolean> {
    const name = this.config.get<string>('EMAIL_FROM_NAME', 'PCS Academy');
    return this.send({
      to,
      subject: `Reset your ${name} password`,
      text: `We received a request to reset your ${name} password. Choose a new one here:\n${link}\n\nThis link expires in 1 hour. If you did not ask for this, you can ignore this email.`,
      html: this.layout(
        'Hello,',
        `We received a request to reset your ${escapeHtml(name)} password.`,
        'Choose a new password',
        link,
        'This link expires in 1 hour. If you did not ask for this, you can ignore this email.',
      ),
    });
  }

  private layout(greeting: string, body: string, button: string, link: string, footer: string): string {
    const href = escapeHtml(link);
    return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#0f172a">
  <p style="font-size:16px;margin:0 0 12px">${greeting}</p>
  <p style="font-size:15px;line-height:1.5;margin:0 0 24px">${body}</p>
  <p style="margin:0 0 24px"><a href="${href}" style="background:#1d4ed8;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold;display:inline-block">${button}</a></p>
  <p style="font-size:13px;color:#475569;line-height:1.5;margin:0 0 8px">Or paste this link into your browser:<br><a href="${href}" style="color:#1d4ed8;word-break:break-all">${href}</a></p>
  <p style="font-size:13px;color:#64748b;line-height:1.5;margin:16px 0 0">${footer}</p>
</div>`;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
