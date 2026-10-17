/**
 * SmtpEmailAdapter — SMTP implementation via nodemailer.
 *
 * Invariants:
 * - NEVER logs recipient, token, URL, subject, or SMTP credentials.
 * - Message-ID is deterministic, derived from the delivery row id.
 * - Errors are sanitized — no SMTP auth details or raw server responses.
 * - Timeouts are configurable and bounded.
 */
import nodemailer, { Transporter } from 'nodemailer';
import type { EmailPort, SendOptions, SendResult } from './EmailPort';
import { EmailTemplateService } from './EmailTemplateService';
import { getSmtpConfig } from '../../../config/env';

export class SmtpEmailAdapter implements EmailPort {
  readonly providerName = 'smtp';
  private readonly transporter: Transporter;

  constructor() {
    const smtp = getSmtpConfig();
    this.transporter = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      auth: smtp.user && smtp.password ? { user: smtp.user, pass: smtp.password } : undefined,
      // Bounded timeout — prevents hanging on unreachable SMTP servers.
      connectionTimeout: smtp.timeout,
      greetingTimeout: smtp.timeout,
    });
  }

  async send(opts: SendOptions): Promise<SendResult> {
    const rendered = await EmailTemplateService.renderVerificationEmail(
      opts.verificationTokenId,
      opts.publicApiUrl,
      opts.rawToken
    );

    const messageId = this.deterministicMessageId(opts.deliveryId);
    const from = this.formatFrom(getSmtpConfig());

    try {
      const info = await this.transporter.sendMail({
        from,
        to: rendered.to,         // adapter receives the address, never logs it
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        messageId,               // deterministic, derived from delivery id
      });

      return { ok: true, provider_message_id: info.messageId || messageId };
    } catch (err: any) {
      // Sanitize — never expose SMTP credentials or raw server responses.
      const isTimeout = err?.code === 'ESOCKET' || err?.code === 'ETIMEDOUT' || err?.code === 'ECONNECTIONTIMEOUT';
      const isPermanent = !isTimeout && (err?.code === 'EAUTH' || err?.code === 'EACCES' || err?.code === 'EPERM');

      const message = isTimeout
        ? 'SMTP timeout — network or server unreachable'
        : isPermanent
          ? 'SMTP authentication or access error'
          : 'SMTP delivery error';

      return { ok: false, permanent: isPermanent, error: message };
    }
  }

  private deterministicMessageId(deliveryId: string): string {
    const clean = deliveryId.replace(/-/g, '');
    return `<${clean.slice(0, 32)}@fireflow.email>`;
  }

  private formatFrom(cfg: ReturnType<typeof getSmtpConfig>): string {
    if (cfg.fromName) {
      return `"${cfg.fromName}" <${cfg.from}>`;
    }
    return cfg.from;
  }
}
