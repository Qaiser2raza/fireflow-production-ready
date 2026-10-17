/**
 * EmailDeliveryDispatcher — background poller for email_deliveries rows.
 *
 * Follows the same claim/process pattern as OutboxReader: polls for PENDING
 * deliveries, claims them atomically via EmailDeliveryService.claimDelivery,
 * then processes each claimed delivery through the EmailPort adapter.
 *
 * Started in server.ts alongside OutboxReader and IntegrationDispatcher.
 *
 * Invariants:
 * - Never logs tokens, URLs, or raw email addresses.
 * - Failures during claim/process do not crash the dispatcher.
 * - Cleanup failures do not stop delivery polling.
 */
import { EmailDeliveryService } from './EmailDeliveryService';
import { getEmailProvider } from '../../../config/env';

const POLL_INTERVAL_MS = 5000;
const LOCK_OWNER = 'email-delivery-dispatcher';
const LOCK_TTL_SEC = 30;

/**
 * How often to retire stale verification deliveries.
 * Five minutes is a safe cadence: abandoned deliveries are cleaned up
 * well before any UI timeout, but recent deliveries (< STALE_AGE_SEC)
 * are never touched.
 */
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
/**
 * A verification delivery older than this threshold (and still PENDING or
 * PROCESSING with an expired lock) is considered abandoned.
 * 900 seconds = 15 minutes. A user retries or requests a new link long
 * before this window closes, so false positives are not possible in practice.
 */
const STALE_AGE_SEC = 900; // 15 minutes

export class EmailDeliveryDispatcher {
  private intervalId: NodeJS.Timeout | null = null;
  private cleanupIntervalId: NodeJS.Timeout | null = null;
  private cleanupInProgress: boolean = false;
  private readonly pollIntervalMs: number;
  private readonly cleanupIntervalMs: number;
  private readonly running: Set<string> = new Set();

  constructor(
    pollIntervalMs: number = POLL_INTERVAL_MS,
    cleanupIntervalMs: number = CLEANUP_INTERVAL_MS
  ) {
    this.pollIntervalMs = pollIntervalMs;
    this.cleanupIntervalMs = cleanupIntervalMs;
  }

  start(): void {
    if (this.intervalId) return; // idempotent — also guards cleanupIntervalId

    this.intervalId = setInterval(() => {
      this.processPending().catch((err: any) => {
        console.error('[EmailDeliveryDispatcher] Unhandled error in poll cycle:', err.message);
      });
    }, this.pollIntervalMs);

    // Separate cleanup timer — fires every cleanupIntervalMs, independent of
    // delivery polling. Single-flight guard prevents overlapping runs if a
    // previous cleanup is still in progress.
    this.cleanupIntervalId = setInterval(() => {
      if (this.cleanupInProgress) return;
      this.cleanupInProgress = true;

      EmailDeliveryService.cleanupStaleVerificationDeliveries(STALE_AGE_SEC)
        .then((count) => {
          if (count > 0) {
            console.log(`[EmailDeliveryDispatcher] Retired ${count} stale verification delivery(s)`);
          }
        })
        .catch((err: any) => {
          console.error('[EmailDeliveryDispatcher] Stale verification cleanup error (non-fatal):', err.message);
        })
        .finally(() => {
          this.cleanupInProgress = false;
        });
    }, this.cleanupIntervalMs);

    console.log(`[EmailDeliveryDispatcher] Started (interval: ${this.pollIntervalMs}ms, cleanup interval: ${this.cleanupIntervalMs}ms)`);
  }

  stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.cleanupIntervalId) {
      clearInterval(this.cleanupIntervalId);
      this.cleanupIntervalId = null;
      console.log('[EmailDeliveryDispatcher] Stopped');
    }
  }

  /** True while both the delivery poll and cleanup timers are active. */
  isRunning(): boolean {
    return this.intervalId !== null;
  }

  /** True while the cleanup timer is active. */
  isCleanupRunning(): boolean {
    return this.cleanupIntervalId !== null;
  }

  /** True if a cleanup pass is actively executing. */
  isCleanupActive(): boolean {
    return this.cleanupInProgress;
  }

  /**
   * Trigger a cleanup cycle immediately, outside the scheduled interval.
   * Intended for tests that cannot wait for the real 5-minute cadence.
   * Uses single-flight guard to avoid concurrent runs with the timer.
   */
  async runCleanupNow(maxAgeSec: number = STALE_AGE_SEC): Promise<number> {
    if (this.cleanupInProgress) return 0;
    this.cleanupInProgress = true;
    try {
      return await EmailDeliveryService.cleanupStaleVerificationDeliveries(maxAgeSec);
    } finally {
      this.cleanupInProgress = false;
    }
  }

  private async processPending(): Promise<void> {
    try {
      const deliveryId = await EmailDeliveryService.claimDelivery(LOCK_OWNER, LOCK_TTL_SEC);
      if (!deliveryId) return;

      this.running.add(deliveryId);
      try {
        await EmailDeliveryService.processDelivery(deliveryId);
      } finally {
        this.running.delete(deliveryId);
      }
    } catch (err: any) {
      console.error('[EmailDeliveryDispatcher] Error claiming/processing delivery:', err.message);
    }
  }
}

/**
 * Whether the email dispatcher should run. Returns true when an email
 * provider is configured, or when running in dev/test (which defaults to
 * the capture adapter). Always false in production without smtp.
 */
export function shouldRunEmailDispatcher(): boolean {
  if (getEmailProvider()) return true;
  // In dev/test with no explicit provider, capture is implied.
  const env = process.env.NODE_ENV;
  return env !== 'production' && env !== 'staging';
}
