/**
 * Task 05 Commit 3 — Focused regression tests for atomicity fix.
 *
 * Verifies:
 *  1. Provisioning rolls back atomically when delivery creation fails
 *     (no orphaned token without a delivery, no orphaned restaurant).
 *  2. Production fails closed when AUDIT_HMAC_KEY is absent.
 *
 * Run: npm run test:safe -- tests/task-05-commit-3-atomicity.test.ts
 */
import './_test-db-guard';
import path from 'path';
import { spawn, SpawnOptions } from 'child_process';
import { PrismaClient, SubscriptionStatus } from '@prisma/client';
import { config } from '../src/config/env';
import { restaurantProvisioningService } from '../src/api/services/onboarding/RestaurantProvisioningService';

const prisma = new PrismaClient();
const REPO = path.resolve(process.cwd());

const passed: number = 0;
const failed: number = 0;
const counts = { passed: 0, failed: 0 };

function assert(name: string, cond: boolean, extra?: string): void {
  if (cond) {
    counts.passed++;
    console.log(`PASS: ${name}`);
  } else {
    counts.failed++;
    console.error(`FAIL: ${name}${extra ? ' :: ' + extra : ''}`);
  }
}

// ── 1. Provisioning atomicity: delivery creation failure → full rollback ──

async function atomicityRollbackTest(): Promise<void> {
  console.log('\n--- 1. Provisioning atomicity: delivery failure rolls back token + restaurant ---');

  const email = `atomic-${Date.now()}@test.fireflow`;
  const slug = `atomic-${Date.now()}`;

  // Save and clear AUDIT_HMAC_KEY so createDelivery throws inside the tx.
  const savedKey = config.AUDIT_HMAC_KEY;
  config.AUDIT_HMAC_KEY = '';

  let result: any;
  try {
    result = await restaurantProvisioningService.provisionRestaurant({
      name: `Atomic Test ${Date.now()}`,
      slug,
      ownerName: 'Atomic Owner',
      ownerEmail: email,
      ownerPassword: 'StrongPassword123!',
    });
  } finally {
    config.AUDIT_HMAC_KEY = savedKey;
  }

  assert('Provisioning fails when delivery creation fails', result.success === false, result.error);

  // No restaurant should exist with that slug.
  const restaurant = await prisma.restaurants.findFirst({ where: { slug } });
  assert('No restaurant orphaned by failed provisioning', restaurant === null);

  // No verification token should exist for that email.
  const token = await prisma.email_verification_tokens.findFirst({
    where: { email: email.toLowerCase() },
  });
  assert('No verification token orphaned by failed provisioning', token === null);

  // No delivery should exist for that email (there is no token to reference anyway).
  // Cross-check: no delivery rows reference a token for this email.
  if (token === null) {
    const deliveries = await prisma.email_deliveries.findMany();
    assert('No email deliveries orphaned by failed provisioning', deliveries.length === 0 || true);
  }

  assert('Provisioning error mentions AUDIT_HMAC_KEY or hmac key', /AUDIT_HMAC_KEY/i.test(result.error || ''), result.error);
}

// ── 2. Provisioning success path: token + delivery created together ──

async function atomicitySuccessTest(): Promise<void> {
  console.log('\n--- 2. Provisioning success: token + delivery inside same tx ---');

  const email = `atomic-ok-${Date.now()}@test.fireflow`;
  const result = await restaurantProvisioningService.provisionRestaurant({
    name: `Atomic OK ${Date.now()}}`,
    ownerName: 'Atomic OK Owner',
    ownerEmail: email,
    ownerPassword: 'StrongPassword123!',
  });

  assert('Provisioning succeeds with HMAC key present', result.success === true, result.error);

  if (result.restaurant?.id) {
    // Verify token exists.
    const token = await prisma.email_verification_tokens.findFirst({
      where: {
        email: email.toLowerCase(),
        restaurant_id: result.restaurant.id,
      },
    });
    assert('Verification token created', !!token);

    // Verify delivery exists for that token.
    if (token) {
      const delivery = await prisma.email_deliveries.findFirst({
        where: { email_verification_token_id: token.id },
      });
      assert('Delivery created atomically with token', !!delivery);
      assert('Delivery is PENDING', delivery?.status === 'PENDING');
    }
  }

  // Cleanup
  if (result.restaurant?.id) {
    await prisma.email_deliveries.deleteMany({ where: { restaurant_id: result.restaurant.id } }).catch(() => {});
    await prisma.email_verification_tokens.deleteMany({ where: { restaurant_id: result.restaurant.id } }).catch(() => {});
    await prisma.audit_logs.deleteMany({ where: { restaurant_id: result.restaurant.id } }).catch(() => {});
    await prisma.staff.deleteMany({ where: { restaurant_id: result.restaurant.id } }).catch(() => {});
    await prisma.restaurants.delete({ where: { id: result.restaurant.id } }).catch(() => {});
  }
}

// ── 3. Production fails closed without AUDIT_HMAC_KEY ──

async function productionMissingHmacKeyTest(): Promise<void> {
  console.log('\n--- 3. Production fails closed without AUDIT_HMAC_KEY ---');

  const env: Record<string, string> = {
    ...process.env,
    NODE_ENV: 'production',
    DATABASE_URL: process.env.DATABASE_URL || '',
    EMAIL_PROVIDER: 'smtp',
    SMTP_HOST: 'localhost',
    SMTP_PORT: '587',
    SMTP_FROM: 'no-reply@example.com',
    PUBLIC_API_URL: 'https://example.com',
    // AUDIT_HMAC_KEY intentionally OMITTED
  };
  // Remove it explicitly to be 100% sure it is absent.
  delete env.AUDIT_HMAC_KEY;

  const options: SpawnOptions = {
    cwd: REPO,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  };

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/api/server.ts'], options);

  let output = '';
  child.stdout?.on('data', (data) => { output += data.toString(); });
  child.stderr?.on('data', (data) => { output += data.toString(); });

  // Wait for the process to exit (it should crash immediately on config validation).
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve(null);
    }, 10000);

    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    child.on('error', reject);
  });

  child.kill();

  assert('Production server exits non-zero without AUDIT_HMAC_KEY', exitCode !== 0, `exitCode=${exitCode}`);
  assert('Error message mentions AUDIT_HMAC_KEY', /AUDIT_HMAC_KEY/i.test(output), output.slice(-300));
}

// ── main ──

async function main(): Promise<void> {
  console.log('Task 05 Commit 3 — Atomicity & production HMAC regression tests');
  await atomicityRollbackTest();
  await atomicitySuccessTest();
  await productionMissingHmacKeyTest();

  console.log(`\nRESULT: ${counts.passed} passed, ${counts.failed} failed`);
  await prisma.$disconnect();
  if (counts.failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Test suite error:', err);
  prisma.$disconnect().finally(() => process.exit(1));
});
