/**
 * CaptureEmailAdapter — dev/test only in-memory capture adapter.
 *
 * Stores rendered emails in a bounded in-memory buffer that tests can inspect.
 * Production rejections are handled in env.ts config validation; this class
 * also guards defensively.
 */
import type { EmailPort, SendOptions, SendResult } from './EmailPort';
import { EmailTemplateService } from './EmailTemplateService';
import { config } from '../../../config/env';

export interface CapturedEmail {
  to: string;
  subject: string;
  messageId: string;
  html: string;
  text: string;
}

export class CaptureEmailAdapter implements EmailPort {
  readonly providerName = 'capture';
  private _captured: CapturedEmail[] = [];
  private readonly maxSize: number;

  constructor(maxSize: number = 100) {
    this.maxSize = maxSize;
    if (config.NODE_ENV === 'production') {
      throw new Error('CaptureEmailAdapter must never be used in production.');
    }
  }

  async send(opts: SendOptions): Promise<SendResult> {
    const rendered = await EmailTemplateService.renderVerificationEmail(
      opts.verificationTokenId,
      opts.publicApiUrl,
      opts.rawToken
    );

    const captured: CapturedEmail = {
      to: rendered.to,
      subject: rendered.subject,
      messageId: this.deterministicMessageId(opts.deliveryId),
      html: rendered.html,
      text: rendered.text,
    };

    // Bounded buffer — drop oldest when full.
    if (this._captured.length >= this.maxSize) {
      this._captured.shift();
    }
    this._captured.push(captured);

    return { ok: true, provider_message_id: captured.messageId };
  }

  /** Deterministic Message-ID derived from delivery id (UUID → base32). */
  deterministicMessageId(deliveryId: string): string {
    const clean = deliveryId.replace(/-/g, '');
    return `<${clean.slice(0, 16)}@fireflow.local>`;
  }

  get captured(): CapturedEmail[] {
    return [...this._captured];
  }

  get count(): number {
    return this._captured.length;
  }

  clear(): void {
    this._captured = [];
  }
}
