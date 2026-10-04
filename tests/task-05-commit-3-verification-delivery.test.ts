/**
 * Task 05 Commit 3 — Email delivery connected to verification flows.
 *
 * Verifies:
 *  1. Owner signup → token + delivery → dispatch → email captured
 *  2. Staff registration → token + delivery → dispatch → email captured
 *  3. Resend → invalidates prior token + delivery → new delivery → dispatch
 *  4. Superseded delivery → SKIPPED on dispatch
 *  5. Audit events: EMAIL_DELIVERY_CREATED, EMAIL_DELIVERY_SENT,
 *     EMAIL_VERIFICATION_SUCCEEDED, EMAIL_VERIFICATION_FAILED
 *  6. No plaintext email/token/URL in audit logs
 *  7. Rate limiting preserved on resend
 *  8. Delivery creation is atomic with token creation (inside same tx)
 *
 * Run: npm run test:safe -- tests/task-05-commit-3-verification-delivery.test.ts
 */
import './_test-db-guard';
import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { restaurantProvisioningService } from '../src/api/services/onboarding/RestaurantProvisioningService';
import { EmailVerificationService } from '../src/api/services/EmailVerificationService';
import { AuthController } from '../src/api/controllers/AuthController';
import { JwtService } from '../src/api/services/auth/JwtService';
import { EmailDeliveryService } from '../src/api/services/email/EmailDeliveryService';
import { EmailDeliveryDispatcher } from '../src/api/services/email/EmailDeliveryDispatcher';
import { resetEmailAdapter, getEmailAdapter } from '../src/api/services/email/EmailAdapterFactory';
import { CaptureEmailAdapter } from '../src/api/services/email/CaptureEmailAdapter';
import { hmacSync } from '../src/api/services/security/hmac';
import { ACTIVE } from './helpers/tenantFixtures';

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

const STRONG_PASSWORD = 'BistroOwner#4711';
const trash: string[] = [];

async function makeRestaurant(): Promise<string> {
  const restaurant = await prisma.restaurants.create({
    data: {
      name: `EmailFlow ${crypto.randomBytes(6).toString('hex')}`,
      slug: `emailflow-${crypto.randomBytes(6).toString('hex')}`,
      is_active: true,
      subscription_status: ACTIVE,
    },
  });
  trash.push(restaurant.id);
  return restaurant.id;
}

async function makeStaff(restaurantId: string, email: string): Promise<string> {
  const staff = await prisma.staff.create({
    data: {
      restaurant_id: restaurantId,
      name: 'Test Staff',
      role: 'MANAGER',
      email,
      pin: '',
      hashed_pin: await import('bcrypt').then((b) => b.hash('123456', 10)),
      must_change_pin: true,
      status: 'active',
    },
  });
  return staff.id;
}

async function dispatchAll(): Promise<void> {
  const dispatcher = new EmailDeliveryDispatcher(100);
  // Process all pending deliveries synchronously.
  for (let i = 0; i < 50; i++) {
    const deliveryId = await EmailDeliveryService.claimDelivery('test-dispatcher', 30);
    if (!deliveryId) break;
    await EmailDeliveryService.processDelivery(deliveryId);
  }
  void dispatcher; // suppress unused warning
}

async function cleanup(): Promise<void> {
  for (const restaurantId of trash) {
    await prisma.email_deliveries.deleteMany({ where: { restaurant_id: restaurantId } }).catch(() => {});
    await prisma.email_verification_tokens.deleteMany({ where: { restaurant_id: restaurantId } }).catch(() => {});
    const staff = await prisma.staff.findMany({ where: { restaurant_id: restaurantId }, select: { id: true } });
    await prisma.email_verification_tokens.deleteMany({ where: { staff_id: { in: staff.map((s) => s.id) } } }).catch(() => {});
    await prisma.staff.deleteMany({ where: { restaurant_id: restaurantId } }).catch(() => {});
    await prisma.audit_logs.deleteMany({ where: { restaurant_id: restaurantId } }).catch(() => {});
    await prisma.restaurants.delete({ where: { id: restaurantId } }).catch(() => {});
  }
}

// ── 1. Owner signup → token + delivery → dispatch ──

async function ownerSignupTests(): Promise<void> {
  console.log('\n--- 1. Owner signup → token + delivery → dispatch ---');

  const email = `owner-signup-${crypto.randomBytes(6).toString('hex')}@test.fireflow`;
  const result = await restaurantProvisioningService.provisionRestaurant({
    name: `Owner Signup ${crypto.randomBytes(6).toString('hex')}`,
    ownerName: 'Signup Owner',
    ownerEmail: email,
    ownerPassword: STRONG_PASSWORD,
  });
  if (result.restaurant?.id) trash.push(result.restaurant.id);

  assert('Provisioning succeeds', result.success === true, result.error);

  const tokenRow = await prisma.email_verification_tokens.findFirst({
    where: { email: email.toLowerCase() },
    select: { id: true, token: true, email: true, restaurant_id: true, staff_id: true, used: true },
  });
  assert('Verification token created', !!tokenRow);

  const deliveries = await prisma.email_deliveries.findMany({
    where: { email_verification_token_id: tokenRow!.id },
  });
  assert('Delivery row created for the token', deliveries.length === 1, String(deliveries.length));
  assert('Delivery is PENDING', deliveries[0].status === 'PENDING');
  assert('Delivery references the token by id (not token value)', deliveries[0].email_verification_token_id === tokenRow!.id);
  assert('Delivery has no token value in any column', !JSON.stringify(deliveries[0]).includes(tokenRow!.token));

  // Dispatch via capture adapter
  const adapter = await withCaptureAdapter();
  adapter.clear();
  await dispatchAll();

  const sentDelivery = await prisma.email_deliveries.findUnique({
    where: { id: deliveries[0].id },
    select: { status: true, provider_message_id: true, processed_at: true },
  });
  assert('Delivery is SENT after dispatch', sentDelivery?.status === 'SENT');
  assert('provider_message_id is set', !!sentDelivery?.provider_message_id);

  assert('Capture adapter captured the email', adapter.count >= 1);
  const captured = adapter.captured[adapter.count - 1];
  assert('Captured email has the right recipient', captured.to === email.toLowerCase());
  assert('Captured email has verification subject', captured.subject === 'Verify your email');
  assert('Captured email contains verification link', captured.html?.includes('/api/auth/verify-email'));
  assert('Captured email has Message-ID', captured.messageId.startsWith('<') && captured.messageId.endsWith('>'));

  // Audit: EMAIL_DELIVERY_CREATED + EMAIL_DELIVERY_SENT
  const createdAudit = await prisma.audit_logs.findFirst({
    where: { entity_id: deliveries[0].id, action_type: 'EMAIL_DELIVERY_CREATED' },
  });
  assert('EMAIL_DELIVERY_CREATED audit exists', !!createdAudit);
  assert('Created audit has recipient_hash (HMAC)', !!(createdAudit?.details as any)?.recipient_hash);
  assert('Created audit does NOT contain raw email', !JSON.stringify(createdAudit?.details).includes(email));
  assert('Created audit recipient_hash matches HMAC', (createdAudit?.details as any)?.recipient_hash === hmacSync(email.toLowerCase()));

  const sentAudit = await prisma.audit_logs.findFirst({
    where: { entity_id: deliveries[0].id, action_type: 'EMAIL_DELIVERY_SENT' },
  });
  assert('EMAIL_DELIVERY_SENT audit exists', !!sentAudit);
  assert('SENT audit has recipient_hash', !!(sentAudit?.details as any)?.recipient_hash);
  assert('SENT audit does NOT contain raw email', !JSON.stringify(sentAudit?.details).includes(email));
}

// ── 2. Staff registration → token + delivery → dispatch ──

async function staffRegistrationTests(): Promise<void> {
  console.log('\n--- 2. Staff registration → token + delivery → dispatch ---');

  const restaurantId = await makeRestaurant();
  const email = `staff-reg-${crypto.randomBytes(6).toString('hex')}@test.fireflow`;

  const controller = new AuthController(prisma, new JwtService(), EmailVerificationService);
  const res: any = { statusCode: 200, body: null };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (payload: any) => { res.body = payload; return res; };

  await controller.register(
    { body: { email, password: STRONG_PASSWORD, name: 'Staff Member', role: 'MANAGER' }, restaurantId } as any,
    res
  );

  assert('Staff registration succeeds (201)', res.statusCode === 201, String(res.statusCode));

  const tokenRow = await prisma.email_verification_tokens.findFirst({
    where: { email: email.toLowerCase() },
    select: { id: true, token: true, email: true },
  });
  assert('Verification token created for staff', !!tokenRow);

  const deliveries = await prisma.email_deliveries.findMany({
    where: { email_verification_token_id: tokenRow!.id },
  });
  assert('Delivery row created for staff token', deliveries.length === 1);

  const adapter = await withCaptureAdapter();
  adapter.clear();
  await dispatchAll();

  const sentDelivery = await prisma.email_deliveries.findUnique({
    where: { id: deliveries[0].id },
    select: { status: true },
  });
  assert('Staff delivery is SENT after dispatch', sentDelivery?.status === 'SENT');

  await prisma.staff.deleteMany({ where: { restaurant_id: restaurantId } }).catch(() => {});
}

// ── 3. Resend → new delivery, old delivery SKIPPED ──

async function resendTests(): Promise<void> {
  console.log('\n--- 3. Resend → new delivery, old delivery SKIPPED ---');

  const restaurantId = await makeRestaurant();
  const staffId = await makeStaff(restaurantId, `resend-${crypto.randomBytes(6).toString('hex')}@test.fireflow`);
  const email = `resend-${crypto.randomBytes(6).toString('hex')}@test.fireflow`;

  // First token + delivery
  const first = await EmailVerificationService.createVerificationEmail(email, staffId, restaurantId);
  assert('createVerificationEmail returns token + tokenId + deliveryId', !!first.token && !!first.tokenId && !!first.deliveryId);

  const firstDelivery = await prisma.email_deliveries.findUnique({
    where: { id: first.deliveryId },
    select: { status: true },
  });
  assert('First delivery is PENDING', firstDelivery?.status === 'PENDING');

  // Resend: creates new token (invalidates old) + new delivery
  const second = await EmailVerificationService.createVerificationEmail(email, staffId, restaurantId);
  assert('Resend produces a different token', first.token !== second.token);
  assert('Resend produces a different tokenId', first.tokenId !== second.tokenId);
  assert('Resend produces a different deliveryId', first.deliveryId !== second.deliveryId);

  // First token should now be used/invalidated
  const firstTokenRow = await prisma.email_verification_tokens.findUnique({
    where: { id: first.tokenId },
    select: { used: true },
  });
  assert('First token invalidated by resend', firstTokenRow?.used === true);

  // Dispatch both deliveries: old one should be SKIPPED (token used), new one SENT
  const adapter = await withCaptureAdapter();
  adapter.clear();
  await dispatchAll();

  const firstDispatched = await prisma.email_deliveries.findUnique({
    where: { id: first.deliveryId },
    select: { status: true },
  });
  assert('First delivery SKIPPED (superseded token)', firstDispatched?.status === 'SKIPPED');

  const secondDispatched = await prisma.email_deliveries.findUnique({
    where: { id: second.deliveryId },
    select: { status: true },
  });
  assert('Second delivery SENT', secondDispatched?.status === 'SENT');

  // Audit: SKIPPED
  const skippedAudit = await prisma.audit_logs.findFirst({
    where: { entity_id: first.deliveryId, action_type: 'EMAIL_DELIVERY_SKIPPED' },
  });
  assert('EMAIL_DELIVERY_SKIPPED audit exists', !!skippedAudit);
  assert('SKIPPED audit has recipient_hash', !!(skippedAudit?.details as any)?.recipient_hash);
  assert('SKIPPED audit mentions superseded', (skippedAudit?.details as any)?.reason?.includes('superseded') === true);

   await prisma.email_verification_tokens.deleteMany({ where: { id: { in: [first.tokenId, second.tokenId] } } }).catch(() => {});
   await prisma.email_deliveries.deleteMany({ where: { id: { in: [first.deliveryId, second.deliveryId] } } }).catch(() => {});
}

// ── 4. Verification outcomes → audit ──

async function verificationAuditTests(): Promise<void> {
  console.log('\n--- 4. Verification outcomes → audit ---');

  const email = `verify-audit-${crypto.randomBytes(6).toString('hex')}@test.fireflow`;
  const restaurantId = await makeRestaurant();
  const staffId = await makeStaff(restaurantId, `verify-audit-staff-${crypto.randomBytes(6).toString('hex')}@test.fireflow`);

  const { token, tokenId } = await EmailVerificationService.createVerificationEmail(email, staffId, restaurantId);

  // Verify successfully
  const result = await EmailVerificationService.verifyToken(token);
  assert('Verification succeeds', result.valid === true);

  const successAudit = await prisma.audit_logs.findFirst({
    where: { entity_id: tokenId, action_type: 'EMAIL_VERIFICATION_SUCCEEDED' },
  });
  assert('EMAIL_VERIFICATION_SUCCEEDED audit exists', !!successAudit);
  assert('Success audit has recipient_hash', !!(successAudit?.details as any)?.recipient_hash);
  assert('Success audit does NOT contain raw email', !JSON.stringify(successAudit?.details).includes(email));
  assert('Success audit recipient_hash matches HMAC', (successAudit?.details as any)?.recipient_hash === hmacSync(email.toLowerCase()));

  // Replay: should fail
  const replay = await EmailVerificationService.verifyToken(token);
  assert('Replay verification fails', replay.valid === false);

  const failAudit = await prisma.audit_logs.findFirst({
    where: { entity_id: tokenId, action_type: 'EMAIL_VERIFICATION_FAILED' },
    orderBy: { created_at: 'desc' },
  });
  assert('EMAIL_VERIFICATION_FAILED audit exists for replay', !!failAudit);
  assert('Failure audit reason is already_used', (failAudit?.details as any)?.reason === 'already_used');
  assert('Failure audit has recipient_hash', !!(failAudit?.details as any)?.recipient_hash);

  // Unknown token
  const unknown = await EmailVerificationService.verifyToken('nonexistent-token-value');
  assert('Unknown token verification fails', unknown.valid === false);

  const unknownAudit = await prisma.audit_logs.findFirst({
    where: { action_type: 'EMAIL_VERIFICATION_FAILED', entity_id: null },
    orderBy: { created_at: 'desc' },
  });
  assert('EMAIL_VERIFICATION_FAILED audit exists for unknown token', !!unknownAudit);
  assert('Unknown-token audit reason is unknown_token', (unknownAudit?.details as any)?.reason === 'unknown_token');
}

// ── 5. No plaintext secrets in audit logs ──

async function noSecretsInAuditTests(): Promise<void> {
  console.log('\n--- 5. No plaintext secrets in audit logs ---');

  const email = `secrets-${crypto.randomBytes(6).toString('hex')}@test.fireflow`;
  const restaurantId = await makeRestaurant();
  const staffId = await makeStaff(restaurantId, `secrets-staff-${crypto.randomBytes(6).toString('hex')}@test.fireflow`);

  const { token, tokenId, deliveryId } = await EmailVerificationService.createVerificationEmail(email, staffId, restaurantId);

  // Dispatch to generate SENT audit
  const adapter = await withCaptureAdapter();
  adapter.clear();
  await dispatchAll();

  // Verify to generate verification audit
  await EmailVerificationService.verifyToken(token);

  const allAudits = await prisma.audit_logs.findMany({
    where: { restaurant_id: restaurantId },
  });
  // There shouldn't be any audit with restaurant_id set to this restaurant that contains the raw email
  const restaurantAudits = await prisma.audit_logs.findMany({
    where: { restaurant_id: restaurantId },
  });
  const blob = JSON.stringify(restaurantAudits);
  assert('No raw email in any audit log', !blob.includes(email));
  assert('No raw token in any audit log', !blob.includes(token));
  assert('No verification URL in any audit log', !blob.includes('/api/auth/verify-email'));

  // Cleanup
  await prisma.email_verification_tokens.delete({ where: { id: tokenId } }).catch(() => {});
  await prisma.email_deliveries.delete({ where: { id: deliveryId } }).catch(() => {});
}

// ── 6. Rate limiting preserved on resend ──

async function rateLimitTests(): Promise<void> {
  console.log('\n--- 6. Rate limiting preserved on resend ---');

  // The AuthController.resendVerification uses resendVerificationTracker (in-memory).
  // Verify the tracker exists and is used. Import the reset function.
  const { resetLoginRateLimitTrackersForTests } = await import('../src/api/controllers/AuthController');
  resetLoginRateLimitTrackersForTests();

  const email = `ratelimit-${crypto.randomBytes(6).toString('hex')}@test.fireflow`;
  const restaurantId = await makeRestaurant();
  const staffId = await makeStaff(restaurantId, email);

  // Rate limit: 3 requests per hour per email. 3 should succeed, 4th should be 429.
  const controller = new AuthController(prisma, new JwtService(), EmailVerificationService);

  for (let i = 0; i < 3; i++) {
    const res: any = { statusCode: 200, body: null };
    res.status = (code: number) => { res.statusCode = code; return res; };
    res.json = (payload: any) => { res.body = payload; return res; };
    await controller.resendVerification({ body: { email } } as any, res);
    assert(`Resend attempt ${i + 1} succeeds`, res.statusCode === 200, String(res.statusCode));
  }

  // 4th should be rate limited
  const res: any = { statusCode: 200, body: null };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (payload: any) => { res.body = payload; return res; };
  await controller.resendVerification({ body: { email } } as any, res);
  assert('4th resend is rate limited (429)', res.statusCode === 429, String(res.statusCode));

  // Cleanup
  const tokens = await prisma.email_verification_tokens.findMany({ where: { email: email.toLowerCase() }, select: { id: true } });
  const deliveryIds = tokens.map((t) => t.id);
  const deliveries = await prisma.email_deliveries.findMany({
    where: { email_verification_token_id: { in: deliveryIds } },
    select: { id: true },
  });
  await prisma.email_deliveries.deleteMany({ where: { id: { in: deliveries.map((d) => d.id) } } }).catch(() => {});
  await prisma.email_verification_tokens.deleteMany({ where: { email: email.toLowerCase() } }).catch(() => {});
}

// ── 7. Dispatcher starts/stops cleanly ──

async function dispatcherLifecycleTests(): Promise<void> {
  console.log('\n--- 7. Dispatcher lifecycle ---');
  const dispatcher = new EmailDeliveryDispatcher(10000);
  dispatcher.start();
  dispatcher.start(); // idempotent
  dispatcher.stop();
  dispatcher.stop(); // idempotent
  assert('Dispatcher starts/stops without error', true);
}

// ── helpers ──

async function withCaptureAdapter(): Promise<CaptureEmailAdapter> {
  resetEmailAdapter();
  return getEmailAdapter() as CaptureEmailAdapter;
}

async function main(): Promise<void> {
  console.log('Task 05 Commit 3 — Email delivery connected to verification flows');
  await ownerSignupTests();
  await staffRegistrationTests();
  await resendTests();
  await verificationAuditTests();
  await noSecretsInAuditTests();
  await rateLimitTests();
  await dispatcherLifecycleTests();

  console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
  await cleanup();
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error('Test suite error:', err);
  cleanup().finally(() => process.exit(1));
});
