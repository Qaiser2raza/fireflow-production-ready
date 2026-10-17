/**
 * EmailPort — the outbound email abstraction (Task 05 Commit 2).
 *
 * A provider implementation of this interface renders templates and delivers
 * email through a concrete transport (SMTP, capture, etc.). The delivery row
 * itself is created by EmailDeliveryService; the adapter is only responsible
 * for the actual network/capture call.
 *
 * Invariants:
 * - The adapter NEVER receives the plaintext verification token or URL.
 * - The adapter NEVER logs the recipient, token, subject, body, or SMTP credentials.
 * - The adapter returns a result that the dispatcher can classify as
 *   retryable (UNKNOWN/permanent error) or permanent.
 */

export type SendResult =
  | { ok: true; provider_message_id: string }
  | { ok: false; permanent: boolean; error: string };

export interface SendOptions {
  /** The email address to send to (adapter resolves this from the delivery row). */
  to: string;
  /** The verification token id — the adapter renders the URL from this, never from a raw token. */
  verificationTokenId: string;
  /** Transient raw verification token for email rendering during dispatch.
   *  Supplied by the caller in memory; never persisted in the database. */
  rawToken?: string | null;
  /** Template identifier (e.g. 'email_verification'). */
  template: string;
  /** The public base URL (no trailing slash). */
  publicApiUrl: string;
  /** Optional delivery row id for deterministic Message-ID derivation. */
  deliveryId: string;
}

export interface EmailPort {
  /**
   * Deliver a single email. Must not block indefinitely.
   * Returns a result the dispatcher can classify.
   */
  send(opts: SendOptions): Promise<SendResult>;

  /** Human-readable name for logging (e.g. 'smtp', 'capture'). */
  readonly providerName: string;
}
