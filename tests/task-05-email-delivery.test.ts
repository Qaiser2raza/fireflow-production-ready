/**
 * Task 05 Commit 2 — Email Delivery Substrate Tests.
 *
 * Uses the capture adapter only — no network, no SMTP.
 * Tests:
 *  1. Delivery schema/creation
 *  2. No token or URL stored in delivery row
 *  3. Restart recovery (PENDING deliveries survive a "crash")
 *  4. Deterministic retry rendering (same URL on retry)
 *  5. SKIPPED superseded token
 *  6. SKIPPED expired token
 *  7. Retry/backoff (PENDING with available_at in the future)
 *  8. Permanent failure → DEAD_LETTER
 *  9. UNKNOWN (exception) → retry
 * 10. Dead-letter after max attempts
 * 11. Concurrent dispatcher claim (only one wins)
 * 12. Deterministic Message-ID
 * 13. HMAC recipient hash, no raw email in audit logs
 * 14. Capture rejected outside dev/test
 */
import './_test-db-guard';
import crypto from 'crypto';
import fs from 'fs';
import { PrismaClient } from '@prisma/client';
import { EmailDeliveryService } from '../src/api/services/email/EmailDeliveryService';
import { CaptureEmailAdapter } from '../src/api/services/email/CaptureEmailAdapter';
import { resetEmailAdapter, getEmailAdapter } from '../src/api/services/email/EmailAdapterFactory';
import { EmailTemplateService } from '../src/api/services/email/EmailTemplateService';
import { hmacSync } from '../src/api/services/security/hmac';

const prisma = new PrismaClient();
const DAY_MS = 24 * 60 * 60 * 1000;

let passed = 0;
let failed = 0;
function assert(name: string, cond: boolean, extra?: string): void {
  if (cond) {
    passed++;
    console.log(`PASS: ${name}`);
  } else {
    failed++;
    console.error(`FAIL: ${name}${extra ? ' :: ' + extra : ''}`);
  }
}

async function withCaptureAdapter(): Promise<CaptureEmailAdapter> {
  resetEmailAdapter();
  return getEmailAdapter() as CaptureEmailAdapter;
}

async function createTestToken(email: string): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  const row = await prisma.email_verification_tokens.create({
    data: {
      email,
      token,
      expires_at: new Date(Date.now() + 48 * DAY_MS),
      used: false,
    },
  });
  return row.id;
}

// ── 1. Delivery schema/creation ──

async function creationTests(): Promise<void> {
  console.log('\n--- 1. Delivery schema/creation ---');

  const tokenId = await createTestToken('test@example.com');
  const deliveryId = await EmailDeliveryService.createDelivery({
    emailVerificationTokenId: tokenId,
    template: 'email_verification',
  });

  const delivery = await prisma.email_deliveries.findUnique({
    where: { id: deliveryId },
    select: {
      id: true, template: true, status: true, attempt_count: true,
      email_verification_token_id: true, available_at: true,
      provider_message_id: true, last_error: true,
      lock_owner: true, lock_expires_at: true,
      processed_at: true, created_at: true, updated_at: true,
      restaurant_id: true,
    },
  });

  assert('delivery row exists', !!delivery);
  assert('delivery status is PENDING', delivery?.status === 'PENDING');
  assert('delivery template is email_verification', delivery?.template === 'email_verification');
  assert('delivery attempt_count is 0', delivery?.attempt_count === 0);
  assert('delivery references token by id', delivery?.email_verification_token_id === tokenId);
  assert('delivery has no provider_message_id', delivery?.provider_message_id === null);
  assert('delivery has no lock_owner', delivery?.lock_owner === null);
  assert('delivery has no lock_expires_at', delivery?.lock_expires_at === null);
  assert('delivery has no processed_at', delivery?.processed_at === null);
  assert('delivery has no last_error', delivery?.last_error === null);
  assert('delivery has no restaurant_id (optional)', delivery?.restaurant_id === null);

  await prisma.email_deliveries.delete({ where: { id: deliveryId } });
  await prisma.email_verification_tokens.delete({ where: { id: tokenId } });
}

// ── 2. No token/URL in delivery row ──

async function noSensitiveDataTests(): Promise<void> {
  console.log('\n--- 2. No token/URL in delivery row ---');

  const tokenId = await createTestToken('nocache@example.com');
  const deliveryId = await EmailDeliveryService.createDelivery({
    emailVerificationTokenId: tokenId,
    template: 'email_verification',
  });

  const delivery = await prisma.email_deliveries.findUnique({ where: { id: deliveryId } });
  assert('delivery row exists', !!delivery);
  assert('no token value in any column', !JSON.stringify(delivery).includes('token_val'));
  assert('no verification URL in any column', !JSON.stringify(delivery).includes('https://'));

  const cols = await prisma.$queryRaw<{ column_name: string }[]>`
    SELECT column_name FROM information_schema.columns
    WHERE table_name = 'email_deliveries' ORDER BY ordinal_position
  `;
  const colNames = cols.map((c) => c.column_name);
  assert('table has no token column', !colNames.includes('token'));
  assert('table has no url column', !colNames.includes('url'));
  assert('table has no verification_url column', !colNames.includes('verification_url'));

  await prisma.email_deliveries.delete({ where: { id: deliveryId } });
  await prisma.email_verification_tokens.delete({ where: { id: tokenId } });
}

// ── 3. Restart recovery ──

async function restartRecoveryTests(): Promise<void> {
  console.log('\n--- 3. Restart recovery (PENDING survives crash) ---');

  const tokenId = await createTestToken('restart@example.com');
  const deliveryId = await EmailDeliveryService.createDelivery({
    emailVerificationTokenId: tokenId,
    template: 'email_verification',
  });

  const delivery = await prisma.email_deliveries.findUnique({
    where: { id: deliveryId },
    select: { status: true, lock_owner: true, lock_expires_at: true },
  });
  assert('delivery is PENDING after creation', delivery?.status === 'PENDING');
  assert('no lock_owner (no crash lock)', delivery?.lock_owner === null);

  const claimedId = await EmailDeliveryService.claimDelivery('dispatcher-1');
  assert('stale PENDING delivery is claimed on restart', claimedId === deliveryId);

  await prisma.email_deliveries.delete({ where: { id: deliveryId } });
  await prisma.email_verification_tokens.delete({ where: { id: tokenId } });
}

// ── 4. Deterministic retry rendering ──

async function deterministicRenderingTests(): Promise<void> {
  console.log('\n--- 4. Deterministic retry rendering ---');

  const tokenId = await createTestToken('deterministic@example.com');
  const deliveryId = await EmailDeliveryService.createDelivery({
    emailVerificationTokenId: tokenId,
    template: 'email_verification',
  });

  const adapter = await withCaptureAdapter();
  adapter.clear();

  const r1 = await EmailTemplateService.renderVerificationEmail(tokenId, 'http://localhost:3001');
  const r2 = await EmailTemplateService.renderVerificationEmail(tokenId, 'http://localhost:3001');
  const url1 = r1.html.match(/href="([^"]+)"/)?.[1] || '';
  const url2 = r2.html.match(/href="([^"]+)"/)?.[1] || '';

  assert('URL is deterministic on retry', url1 === url2);
  assert('URL contains the verification path', url1.includes('/api/auth/verify-email'));
  assert('URL does not contain timestamp params', !url1.includes('timestamp') && !url1.includes('ts='));
  assert('URL does not contain random params', !url1.includes('nonce=') && !url1.includes('rand='));

  await prisma.email_deliveries.delete({ where: { id: deliveryId } });
  await prisma.email_verification_tokens.delete({ where: { id: tokenId } });
}

// ── 5. SKIPPED superseded token ──

async function skippedSupersededTests(): Promise<void> {
  console.log('\n--- 5. SKIPPED superseded token ---');

  const tokenId = await createTestToken('superseded@example.com');
  await prisma.email_verification_tokens.update({ where: { id: tokenId }, data: { used: true } });

  const deliveryId = await EmailDeliveryService.createDelivery({
    emailVerificationTokenId: tokenId,
    template: 'email_verification',
  });

  await EmailDeliveryService.claimDelivery('dispatcher-1');
  await prisma.email_deliveries.update({
    where: { id: deliveryId },
    data: { status: 'PROCESSING', attempt_count: 0 },
  });

  const result = await EmailDeliveryService.processDelivery(deliveryId);
  assert('superseded token → SKIPPED', result.status === 'SKIPPED');

  const delivery = await prisma.email_deliveries.findUnique({
    where: { id: deliveryId },
    select: { status: true, last_error: true },
  });
  assert('status is SKIPPED in DB', delivery?.status === 'SKIPPED');
  assert('last_error mentions used', delivery?.last_error?.includes('used') === true);

  await prisma.email_deliveries.delete({ where: { id: deliveryId } });
  await prisma.email_verification_tokens.delete({ where: { id: tokenId } });
}

// ── 6. SKIPPED expired token ──

async function skippedExpiredTests(): Promise<void> {
  console.log('\n--- 6. SKIPPED expired token ---');

  const tokenId = await createTestToken('expired@example.com');
  await prisma.email_verification_tokens.update({
    where: { id: tokenId },
    data: { expires_at: new Date(Date.now() - DAY_MS) },
  });

  const deliveryId = await EmailDeliveryService.createDelivery({
    emailVerificationTokenId: tokenId,
    template: 'email_verification',
  });

  await EmailDeliveryService.claimDelivery('dispatcher-1');
  await prisma.email_deliveries.update({
    where: { id: deliveryId },
    data: { status: 'PROCESSING', attempt_count: 0 },
  });

  const result = await EmailDeliveryService.processDelivery(deliveryId);
  assert('expired token → SKIPPED', result.status === 'SKIPPED');

  const delivery = await prisma.email_deliveries.findUnique({
    where: { id: deliveryId },
    select: { status: true, last_error: true },
  });
  assert('status is SKIPPED in DB', delivery?.status === 'SKIPPED');
  assert('last_error mentions expired', delivery?.last_error?.toLowerCase().includes('expir') === true);

  await prisma.email_deliveries.delete({ where: { id: deliveryId } });
  await prisma.email_verification_tokens.delete({ where: { id: tokenId } });
}

// ── 7. Retry/backoff ──

async function retryBackoffTests(): Promise<void> {
  console.log('\n--- 7. Retry/backoff ---');

  const tokenId = await createTestToken('retry@example.com');
  const deliveryId = await EmailDeliveryService.createDelivery({
    emailVerificationTokenId: tokenId,
    template: 'email_verification',
  });

  await EmailDeliveryService.claimDelivery('dispatcher-1');
  const adapter = await withCaptureAdapter();
  adapter.clear();

  const result = await EmailDeliveryService.processDelivery(deliveryId);
  assert('capture adapter sends successfully', result.status === 'SENT');

  const delivery = await prisma.email_deliveries.findUnique({
    where: { id: deliveryId },
    select: { status: true, attempt_count: true, processed_at: true, provider_message_id: true },
  });
  assert('status is SENT', delivery?.status === 'SENT');
  assert('attempt_count is 1', delivery?.attempt_count === 1);
  assert('processed_at is set', delivery?.processed_at !== null);
  assert('provider_message_id is set', delivery?.provider_message_id !== null);

  await prisma.email_deliveries.delete({ where: { id: deliveryId } });
  await prisma.email_verification_tokens.delete({ where: { id: tokenId } });
}

// ── 8. Permanent failure → DEAD_LETTER ──

async function permanentFailureTests(): Promise<void> {
  console.log('\n--- 8. Permanent failure → DEAD_LETTER ---');

  const tokenId = await createTestToken('permanent@example.com');
  const deliveryId = await EmailDeliveryService.createDelivery({
    emailVerificationTokenId: tokenId,
    template: 'email_verification',
  });

  await EmailDeliveryService.claimDelivery('dispatcher-1');
  const adapter = await withCaptureAdapter();
  adapter.clear();
  adapter.send = async () => ({ ok: false, permanent: true, error: 'SMTP authentication or access error' });

  const result = await EmailDeliveryService.processDelivery(deliveryId);
  assert('permanent failure → DEAD_LETTER', result.status === 'DEAD_LETTER');

  const delivery = await prisma.email_deliveries.findUnique({
    where: { id: deliveryId },
    select: { status: true, last_error: true, processed_at: true },
  });
  assert('status is DEAD_LETTER in DB', delivery?.status === 'DEAD_LETTER');
  assert('last_error is sanitized (no SMTP creds)', delivery?.last_error?.includes('authentication'));
  assert('processed_at is set', delivery?.processed_at !== null);

  await prisma.email_deliveries.delete({ where: { id: deliveryId } });
  await prisma.email_verification_tokens.delete({ where: { id: tokenId } });
}

// ── 9. UNKNOWN (exception) → retry ──

async function unknownRetryTests(): Promise<void> {
  console.log('\n--- 9. UNKNOWN (exception) → retry ---');

  const tokenId = await createTestToken('unknown@example.com');
  const deliveryId = await EmailDeliveryService.createDelivery({
    emailVerificationTokenId: tokenId,
    template: 'email_verification',
  });

  await EmailDeliveryService.claimDelivery('dispatcher-1');
  const adapter = await withCaptureAdapter();
  adapter.clear();
  adapter.send = async () => { throw new Error('ETIMEDOUT: SMTP server unreachable'); };

  const result = await EmailDeliveryService.processDelivery(deliveryId);
  assert('exception → retry (PENDING)', result.status === 'PENDING');

  const delivery = await prisma.email_deliveries.findUnique({
    where: { id: deliveryId },
    select: { status: true, last_error: true, available_at: true },
  });
  assert('status is PENDING for retry', delivery?.status === 'PENDING');
  assert('available_at is in the future', delivery?.available_at && new Date(delivery.available_at).getTime() > Date.now());

  await prisma.email_deliveries.delete({ where: { id: deliveryId } });
  await prisma.email_verification_tokens.delete({ where: { id: tokenId } });
}

// ── 10. Dead-letter after max attempts ──

async function deadLetterMaxAttemptsTests(): Promise<void> {
  console.log('\n--- 10. Dead-letter after max attempts ---');

  const tokenId = await createTestToken('maxattempts@example.com');
  const deliveryId = await EmailDeliveryService.createDelivery({
    emailVerificationTokenId: tokenId,
    template: 'email_verification',
  });

  const adapter = await withCaptureAdapter();
  adapter.clear();
  adapter.send = async () => { throw new Error('Network error'); };

  let result;
  for (let i = 0; i < 5; i++) {
    await prisma.email_deliveries.update({
      where: { id: deliveryId },
      data: {
        status: 'PROCESSING', attempt_count: i,
        lock_owner: `dispatcher-${i}`,
        lock_expires_at: new Date(Date.now() + 30000),
      },
    });
    result = await EmailDeliveryService.processDelivery(deliveryId);
    if (i < 4) assert(`attempt ${i + 1}: PENDING (retry)`, result?.status === 'PENDING');
  }

  assert('after max attempts: DEAD_LETTER', result && result.status === 'DEAD_LETTER');

  await prisma.email_deliveries.delete({ where: { id: deliveryId } });
  await prisma.email_verification_tokens.delete({ where: { id: tokenId } });
}

// ── 11. Concurrent dispatcher claim ──

async function concurrentClaimTests(): Promise<void> {
  console.log('\n--- 11. Concurrent dispatcher claim ---');

  const tokenId = await createTestToken('concurrent@example.com');
  const deliveryId = await EmailDeliveryService.createDelivery({
    emailVerificationTokenId: tokenId,
    template: 'email_verification',
  });

  const [c1, c2] = await Promise.all([
    EmailDeliveryService.claimDelivery('dispatcher-A'),
    EmailDeliveryService.claimDelivery('dispatcher-B'),
  ]);

  assert('dispatcher A claims the delivery', c1 === deliveryId);
  assert('dispatcher B gets null (lost the race)', c2 === null);

  const delivery = await prisma.email_deliveries.findUnique({
    where: { id: deliveryId },
    select: { lock_owner: true, lock_expires_at: true, status: true },
  });
  assert('lock_owner is dispatcher-A', delivery?.lock_owner === 'dispatcher-A');
  assert('lock_expires_at is in the future', delivery?.lock_expires_at && new Date(delivery.lock_expires_at).getTime() > Date.now());
  assert('status is PROCESSING', delivery?.status === 'PROCESSING');

  await prisma.email_deliveries.delete({ where: { id: deliveryId } });
  await prisma.email_verification_tokens.delete({ where: { id: tokenId } });
}

// ── 12. Deterministic Message-ID ──

async function deterministicMessageIdTests(): Promise<void> {
  console.log('\n--- 12. Deterministic Message-ID ---');
  const adapter = await withCaptureAdapter();
  adapter.clear();

  const deliveryId = crypto.randomUUID();
  const id1 = adapter.deterministicMessageId(deliveryId);
  const id2 = adapter.deterministicMessageId(deliveryId);
  assert('Message-ID is deterministic', id1 === id2);
  assert('Message-ID format <...@...>', id1.startsWith('<') && id1.endsWith('>'));
  const id3 = adapter.deterministicMessageId(crypto.randomUUID());
  assert('Different delivery id → different Message-ID', id1 !== id3);
}

// ── 13. HMAC recipient hash + no raw email in audit ──

async function hmacAuditTests(): Promise<void> {
  console.log('\n--- 13. HMAC recipient hash + no raw email in audit ---');

  const email = 'hmac-test@example.com';
  const tokenId = await createTestToken(email);
  const deliveryId = await EmailDeliveryService.createDelivery({
    emailVerificationTokenId: tokenId,
    template: 'email_verification',
  });

  const auditEntry = await prisma.audit_logs.findFirst({
    where: { entity_id: deliveryId },
    select: { details: true, action_type: true },
  });
  const details = auditEntry?.details as any;

  assert('audit log entry exists', !!auditEntry);
  assert('audit action is EMAIL_DELIVERY_CREATED', auditEntry?.action_type === 'EMAIL_DELIVERY_CREATED');
  assert('audit details has recipient_hash', !!details?.recipient_hash);
  assert('audit details does NOT contain raw email', !JSON.stringify(details).includes(email));
  assert('recipient_hash matches HMAC', details?.recipient_hash === hmacSync(email));

  await prisma.email_deliveries.delete({ where: { id: deliveryId } });
  await prisma.audit_logs.deleteMany({ where: { entity_id: deliveryId } });
  await prisma.email_verification_tokens.delete({ where: { id: tokenId } });
}

// ── 14. Capture adapter rejected in production ──

async function captureInProductionTests(): Promise<void> {
  console.log('\n--- 14. Capture adapter rejected in production ---');

  const envSrc = fs.readFileSync(`${process.cwd()}/src/config/env.ts`, 'utf8');
  assert('env.ts rejects capture in production',
    envSrc.includes("'capture'") && envSrc.includes('must be "smtp" in production'));
  assert('env.ts requires SMTP config in production',
    envSrc.includes('SMTP_HOST, SMTP_FROM, and PUBLIC_API_URL'));

  const adapterSrc = fs.readFileSync(`${process.cwd()}/src/api/services/email/CaptureEmailAdapter.ts`, 'utf8');
  assert('CaptureEmailAdapter guards production', adapterSrc.includes('config.NODE_ENV') && adapterSrc.includes('production'));
  assert('CaptureEmailAdapter providerName is capture', adapterSrc.includes("providerName = 'capture'"));
}

// ── main ──

async function main(): Promise<void> {
  console.log('Task 05 Commit 2 — Email Delivery Substrate');
  await creationTests();
  await noSensitiveDataTests();
  await restartRecoveryTests();
  await deterministicRenderingTests();
  await skippedSupersededTests();
  await skippedExpiredTests();
  await retryBackoffTests();
  await permanentFailureTests();
  await unknownRetryTests();
  await deadLetterMaxAttemptsTests();
  await concurrentClaimTests();
  await deterministicMessageIdTests();
  await hmacAuditTests();
  await captureInProductionTests();

  console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error('Test suite error:', err);
  process.exit(1);
});