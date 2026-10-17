/**
 * EmailDeliveryService — transactional dispatcher.
 *
 * Responsibilities:
 * - Create email_deliveries rows (PENDING).
 * - Claim/lease a delivery atomically (transactional), preventing double-send.
 * - Dispatch via the EmailPort.
 * - Classify results: SENT, SKIPPED, DEAD_LETTER, PENDING (retry).
 * - Superseded/expired tokens → SKIPPED (not DEAD_LETTER).
 * - Retry with exponential backoff.
 */
import { prisma } from '../../../shared/lib/prisma';
import type { PrismaClient } from '@prisma/client';
import type { EmailDeliveryStatus } from '@prisma/client';
import { getEmailAdapter } from './EmailAdapterFactory';
import { getPublicApiUrl, getEmailTimingConfig } from '../../../config/env';
import { hmac } from '../security/hmac';

export interface CreateDeliveryInput {
  restaurantId?: string | null;
  emailVerificationTokenId?: string | null;
  template: string;
}

type DeliveryDb = Pick<PrismaClient, 'email_deliveries' | 'audit_logs' | 'email_verification_tokens'>;

export interface DispatchResult {
  deliveryId: string;
  status: EmailDeliveryStatus;
}

export class EmailDeliveryService {
  /**
   * Log a delivery-outcome audit event. Never stores plaintext email, token, or URL.
   */
  private static async logDeliveryAudit(
    deliveryId: string,
    actionType: string,
    details: Record<string, any>
  ): Promise<void> {
    await prisma.audit_logs.create({
      data: {
        action_type: actionType,
        entity_type: 'email_delivery',
        entity_id: deliveryId,
        details,
      },
    }).catch(() => {});
  }

  /**
   * Create a new delivery row in PENDING state.
   * The delivery row NEVER stores the token value or rendered URL —
   * only the token id (UUID reference).
   */
  static async createDelivery(input: CreateDeliveryInput, db?: DeliveryDb): Promise<string> {
    const client = db || prisma;
    const delivery = await client.email_deliveries.create({
      data: {
        restaurant_id: input.restaurantId || undefined,
        email_verification_token_id: input.emailVerificationTokenId || undefined,
        template: input.template,
        status: 'PENDING',
        available_at: new Date(),
      },
    });

    // Audit log (no plaintext email/token/URL — only HMAC recipient hash).
    if (input.emailVerificationTokenId) {
      const tokenRow = await client.email_verification_tokens.findUnique({
        where: { id: input.emailVerificationTokenId },
        select: { email: true },
      });
      if (tokenRow) {
        const recipientHash = await hmac(tokenRow.email);
        await client.audit_logs.create({
          data: {
            restaurant_id: input.restaurantId || undefined,
            action_type: 'EMAIL_DELIVERY_CREATED',
            entity_type: 'email_delivery',
            entity_id: delivery.id,
            details: {
              template: input.template,
              recipient_hash: recipientHash,
            },
          },
        });
      }
    }

    return delivery.id;
  }

  /**
   * Claim a pending delivery for processing (transactional lease).
   * Two dispatchers racing: only one wins; the other gets null.
   */
  static async claimDelivery(lockOwner: string, lockTtlSec: number = 30): Promise<string | null> {
    const now = new Date();
    const lockExpiry = new Date(Date.now() + lockTtlSec * 1000);

    const delivery = await prisma.$transaction(async (tx) => {
      const candidate = await tx.email_deliveries.findFirst({
        where: {
          // Verification deliveries require an in-memory raw token that only
          // the caller holds. The generic dispatcher never claims them.
          template: { not: 'email_verification' },
          OR: [
            { status: 'PENDING' },
            { status: 'PROCESSING', lock_expires_at: { lt: now } },
          ],
          available_at: { lte: now },
        },
        orderBy: { available_at: 'asc' },
        select: { id: true },
      });

      if (!candidate) return null;

      const claimed = await tx.email_deliveries.updateMany({
        where: {
          id: candidate.id,
          template: { not: 'email_verification' },
          OR: [
            { status: 'PENDING' },
            { status: 'PROCESSING', lock_expires_at: { lt: now } },
          ],
        },
        data: {
          status: 'PROCESSING',
          lock_owner: lockOwner,
          lock_expires_at: lockExpiry,
          attempt_count: { increment: 1 },
        },
      });

      if (claimed.count === 0) return null;
      return candidate;
    });

    return delivery?.id || null;
  }

  /**
   * Atomically claim a verification delivery for inline sending (PENDING → PROCESSING).
   * The inline sender holds the raw token in memory and is the only process that
   * may send this delivery. Returns true if the claim succeeded.
   *
   * Guarded by status so concurrent claimants cannot both proceed.
   */
  static async claimForInlineSend(deliveryId: string): Promise<boolean> {
    const result = await prisma.email_deliveries.updateMany({
      where: {
        id: deliveryId,
        template: 'email_verification',
        status: 'PENDING' as const,
      },
      data: {
        status: 'PROCESSING',
        lock_owner: 'inline-sender',
        lock_expires_at: new Date(Date.now() + 300000),
        attempt_count: { increment: 1 },
      },
    });
    return result.count > 0;
  }

  /**
   * Process a single delivery: render, send, classify result.
   *
   * For `email_verification` templates, a raw token must be supplied by the
   * caller (it was returned from `createVerificationEmail` and is only available
   * in memory). The background dispatcher never has the raw token, so it skips
   * verification deliveries. Users can request a fresh verification email to
   * retry.
   */
  static async processDelivery(deliveryId: string, rawToken?: string | null): Promise<DispatchResult> {
    const adapter = getEmailAdapter();
    const timing = getEmailTimingConfig();
    const publicApiUrl = getPublicApiUrl();

    const delivery = await prisma.email_deliveries.findUnique({
      where: { id: deliveryId },
      select: {
        id: true,
        status: true,
        attempt_count: true,
        email_verification_token_id: true,
        template: true,
        restaurant_id: true,
      },
    });

    if (!delivery || delivery.status !== 'PROCESSING') {
      await this.logDeliveryAudit(deliveryId, 'EMAIL_DELIVERY_SKIPPED', {
        reason: 'delivery row not found or not in PROCESSING state',
      });
      return { deliveryId, status: 'SKIPPED' };
    }

    // Check token state BEFORE attempting delivery.
    // Superseded or expired token → SKIPPED (not DEAD_LETTER).
    let recipientHash: string | null = null;
    if (delivery.email_verification_token_id) {
      const tokenRow = await prisma.email_verification_tokens.findUnique({
        where: { id: delivery.email_verification_token_id },
        select: { used: true, expires_at: true, email: true },
      });

      if (!tokenRow) {
        await this.markSkipped(deliveryId, 'token row not found (possibly deleted)');
        return { deliveryId, status: 'SKIPPED' };
      }

      recipientHash = await hmac(tokenRow.email);

      if (tokenRow.used) {
        await this.markSkipped(deliveryId, 'verification token already used (superseded)', recipientHash);
        return { deliveryId, status: 'SKIPPED' };
      }

      if (new Date() > tokenRow.expires_at) {
        await this.markSkipped(deliveryId, 'verification token expired', recipientHash);
        return { deliveryId, status: 'SKIPPED' };
      }
    }

    // Verification emails require the raw token, which is only available to
    // the caller that created the token. The background dispatcher never has
    // it. If missing, skip safely — the user can request a resend.
    if (delivery.template === 'email_verification' && !rawToken) {
      await this.markSkipped(deliveryId, 'verification token not available for dispatch', recipientHash);
      return { deliveryId, status: 'SKIPPED' };
    }

    // Render + send. The adapter receives the raw token via SendOptions.rawToken.
    try {
      const result = await adapter.send({
        to: '',
        verificationTokenId: delivery.email_verification_token_id || '',
        rawToken,
        template: delivery.template,
        publicApiUrl,
        deliveryId: delivery.id,
      });

      if (result.ok) {
        await prisma.email_deliveries.update({
          where: { id: deliveryId },
          data: {
            status: 'SENT',
            provider_message_id: result.provider_message_id,
            processed_at: new Date(),
            lock_owner: null,
            lock_expires_at: null,
          },
        });
        if (recipientHash) {
          await this.logDeliveryAudit(deliveryId, 'EMAIL_DELIVERY_SENT', {
            template: delivery.template,
            recipient_hash: recipientHash,
            provider_message_id: result.provider_message_id,
          });
        }
        return { deliveryId, status: 'SENT' };
      }

      return this.handleFailure(delivery, result.permanent, result.error, timing);
    } catch (err: any) {
      const errorMessage = err?.message || 'Unknown dispatch error';
      const sanitized = errorMessage.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED]');
      return this.handleFailure(delivery, false, sanitized, timing);
    }
  }

  private static async handleFailure(
    delivery: { attempt_count: number; id: string; template: string; restaurant_id: string | null },
    permanent: boolean,
    errorMessage: string,
    timing: { maxAttempts: number; initialBackoffSec: number; maxBackoffSec: number }
  ): Promise<DispatchResult> {
    const nextAttempt = delivery.attempt_count + 1;

    if (permanent) {
      // Only transition from PROCESSING (set by claimDelivery). If another
      // process already moved this delivery to a terminal state, do not
      // overwrite it.
      const result = await prisma.email_deliveries.updateMany({
        where: {
          id: delivery.id,
          status: 'PROCESSING' as const,
        },
        data: {
          status: 'DEAD_LETTER',
          last_error: errorMessage,
          processed_at: new Date(),
          lock_owner: null,
          lock_expires_at: null,
        },
      });
      if (result.count > 0) {
        await this.logDeliveryAudit(delivery.id, 'EMAIL_DELIVERY_DEAD_LETTER', {
          template: delivery.template,
          error_category: 'permanent',
          last_error: errorMessage,
        });
      }
      return { deliveryId: delivery.id, status: 'DEAD_LETTER' };
    }

    if (nextAttempt >= timing.maxAttempts) {
      const result = await prisma.email_deliveries.updateMany({
        where: {
          id: delivery.id,
          status: 'PROCESSING' as const,
        },
        data: {
          status: 'DEAD_LETTER',
          last_error: `${errorMessage} (exhausted ${nextAttempt} attempts)`,
          processed_at: new Date(),
          lock_owner: null,
          lock_expires_at: null,
        },
      });
      if (result.count > 0) {
        await this.logDeliveryAudit(delivery.id, 'EMAIL_DELIVERY_DEAD_LETTER', {
          template: delivery.template,
          error_category: 'max_attempts_exhausted',
          last_error: errorMessage,
        });
      }
      return { deliveryId: delivery.id, status: 'DEAD_LETTER' };
    }

    const backoffSec = Math.min(
      timing.initialBackoffSec * Math.pow(2, delivery.attempt_count),
      timing.maxBackoffSec
    );

    const result = await prisma.email_deliveries.updateMany({
      where: {
        id: delivery.id,
        status: 'PROCESSING' as const,
      },
      data: {
        status: 'PENDING',
        last_error: errorMessage,
        available_at: new Date(Date.now() + backoffSec * 1000),
        lock_owner: null,
        lock_expires_at: null,
      },
    });
    if (result.count > 0) {
      await this.logDeliveryAudit(delivery.id, 'EMAIL_DELIVERY_RETRY', {
        template: delivery.template,
        error_category: 'transient',
        next_attempt: nextAttempt,
        backoff_sec: backoffSec,
        last_error: errorMessage,
      });
    }

    return { deliveryId: delivery.id, status: 'PENDING' };
  }

  private static async markSkipped(deliveryId: string, reason: string, recipientHash?: string | null): Promise<void> {
    const result = await prisma.email_deliveries.updateMany({
      where: {
        id: deliveryId,
        status: { in: ['PENDING', 'PROCESSING'] as const },
      },
      data: {
        status: 'SKIPPED',
        last_error: reason,
        processed_at: new Date(),
        lock_owner: null,
        lock_expires_at: null,
      },
    });
    // If another process already moved this delivery to a terminal state
    // (e.g., inline sender marked it SENT), do not overwrite it.
    if (result.count === 0) {
      return;
    }
    if (recipientHash) {
      await this.logDeliveryAudit(deliveryId, 'EMAIL_DELIVERY_SKIPPED', {
        reason,
        recipient_hash: recipientHash,
      });
    }
  }

  /**
   * Mark a delivery as SENT after the caller successfully dispatched it
   * in memory (raw token passed directly to the adapter, never persisted).
   * Logs the EMAIL_DELIVERY_SENT audit with the recipient HMAC.
   */
  static async markSent(
    deliveryId: string,
    providerMessageId: string
  ): Promise<void> {
    let recipientHash: string | null = null;
    const delivery = await prisma.email_deliveries.findUnique({
      where: { id: deliveryId },
      select: { email_verification_token_id: true },
    });
    if (delivery?.email_verification_token_id) {
      const tokenRow = await prisma.email_verification_tokens.findUnique({
        where: { id: delivery.email_verification_token_id },
        select: { email: true },
      });
      if (tokenRow) {
        recipientHash = await hmac(tokenRow.email);
      }
    }

    // Only transition from PENDING or PROCESSING. If another process
    // (e.g., the background dispatcher) already moved this delivery to a
    // terminal state, do not overwrite it.
    const result = await prisma.email_deliveries.updateMany({
      where: {
        id: deliveryId,
        status: { in: ['PENDING', 'PROCESSING'] as const },
      },
      data: {
        status: 'SENT',
        provider_message_id: providerMessageId,
        processed_at: new Date(),
        lock_owner: null,
        lock_expires_at: null,
      },
    });
    if (result.count === 0) {
      return;
    }
    if (recipientHash) {
      await this.logDeliveryAudit(deliveryId, 'EMAIL_DELIVERY_SENT', {
        recipient_hash: recipientHash,
      });
    }
  }

  /**
   * Mark a delivery as DEAD_LETTER after the caller failed to dispatch it
   * in memory. No secret is persisted. The user can request a fresh
   * verification email to retry.
   */
  static async markFailed(deliveryId: string, error: string): Promise<void> {
    // Only transition from PENDING or PROCESSING. If another process
    // (e.g., the background dispatcher) already moved this delivery to a
    // terminal state, do not overwrite it.
    const result = await prisma.email_deliveries.updateMany({
      where: {
        id: deliveryId,
        status: { in: ['PENDING', 'PROCESSING'] as const },
      },
      data: {
        status: 'DEAD_LETTER',
        last_error: error,
        processed_at: new Date(),
        lock_owner: null,
        lock_expires_at: null,
      },
    });
    if (result.count === 0) {
      return;
    }
  }

  /**
   * Retire stale verification deliveries that were never sent.
   *
   * Two failure modes are handled:
   *   1. PROCESSING rows: process crashed after `claimForInlineSend`. The lock
   *      expiry is set on claim, so `lock_expires_at < cutoff` correctly
   *      identifies abandoned claims.
   *   2. PENDING rows with NULL lock_expires_at: process crashed after the
   *      delivery row was committed but before `claimForInlineSend` was called
   *      (e.g. server crashed inside the inline-send path). SQL evaluates
   *      `NULL < cutoff` as NULL (falsy), so the previous single-condition
   *      query silently skipped every un-claimed PENDING row. We catch these
   *      using `created_at` as the age anchor instead.
   *
   * Both legs use conditional updateMany so a concurrent inline sender that is
   * legitimately PROCESSING cannot have its delivery incorrectly retired — the
   * WHERE filters on both `status` and the age field, ensuring only rows that
   * are both stale AND in the expected state are affected.
   *
   * Safe to run periodically. Does not delete audit history and does not
   * affect verification tokens (they expire independently).
   */
  static async cleanupStaleVerificationDeliveries(maxAgeSec: number = 900): Promise<number> {
    const cutoff = new Date(Date.now() - maxAgeSec * 1000);

    // Leg 1: PROCESSING with expired lock (crash after claim).
    const processingResult = await prisma.email_deliveries.updateMany({
      where: {
        template: 'email_verification',
        status: 'PROCESSING' as const,
        lock_expires_at: { lt: cutoff },
      },
      data: {
        status: 'DEAD_LETTER',
        last_error: 'Abandoned after claim — user may request a new verification email',
        processed_at: new Date(),
        lock_owner: null,
        lock_expires_at: null,
      },
    });

    // Leg 2: PENDING with no lock (created_at is always non-null).
    // lock_expires_at is NULL here (never claimed), so we use created_at.
    const pendingResult = await prisma.email_deliveries.updateMany({
      where: {
        template: 'email_verification',
        status: 'PENDING' as const,
        created_at: { lt: cutoff },
      },
      data: {
        status: 'DEAD_LETTER',
        last_error: 'Abandoned before claim — user may request a new verification email',
        processed_at: new Date(),
        lock_owner: null,
        lock_expires_at: null,
      },
    });

    return processingResult.count + pendingResult.count;
  }
}
