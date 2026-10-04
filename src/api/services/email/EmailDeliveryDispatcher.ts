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
 */
import { EmailDeliveryService } from './EmailDeliveryService';
import { getEmailProvider } from '../../../config/env';

const POLL_INTERVAL_MS = 5000;
const LOCK_OWNER = 'email-delivery-dispatcher';
const LOCK_TTL_SEC = 30;

export class EmailDeliveryDispatcher {
  private intervalId: NodeJS.Timeout | null = null;
  private readonly pollIntervalMs: number;
  private readonly running: Set<string> = new Set();

  constructor(pollIntervalMs: number = POLL_INTERVAL_MS) {
    this.pollIntervalMs = pollIntervalMs;
  }

  start(): void {
    if (this.intervalId) return;

    this.intervalId = setInterval(() => {
      this.processPending().catch((err: any) => {
        console.error('[EmailDeliveryDispatcher] Unhandled error in poll cycle:', err.message);
      });
    }, this.pollIntervalMs);

    console.log(`[EmailDeliveryDispatcher] Started (interval: ${this.pollIntervalMs}ms)`);
  }

  stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
      console.log('[EmailDeliveryDispatcher] Stopped');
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
