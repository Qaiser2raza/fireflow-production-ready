/**
 * HMAC helper for audit-log recipient hashing (Task 05 Commit 2).
 *
 * Uses the server-side AUDIT_HMAC_KEY to hash email addresses before
 * writing them to audit_logs. This prevents plaintext PII in audit rows
 * while still allowing correlation (same email → same hash).
 */
import crypto from 'crypto';
import { getAuditHmacKey } from '../../../config/env';

export async function hmac(value: string): Promise<string> {
  const key = getAuditHmacKey();
  return crypto.createHmac('sha256', key).update(value).digest('hex');
}

/**
 * Synchronous version — throws if AUDIT_HMAC_KEY is not configured.
 * Used only by code paths that cannot await.
 */
export function hmacSync(value: string): string {
  const key = getAuditHmacKey();
  return crypto.createHmac('sha256', key).update(value).digest('hex');
}
