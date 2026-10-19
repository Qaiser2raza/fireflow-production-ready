/**
 * Task 06C.2 — Route-Level Verification for Email Verification Links.
 *
 * Exercises the actual mounted Express routes (GET and POST
 * /api/auth/verify-email) over real HTTP, not controller methods with mock
 * req/res objects. Verifies middleware, body parsing, response headers,
 * JSON/browser response behavior, database state, and application log redaction.
 *
 * Run: npm run test:safe -- tests/verify-email-routes.test.ts
 */
import './_test-db-guard';
import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import bcrypt from 'bcrypt';
import { PrismaClient } from '@prisma/client';
import { AuthController, escapeHtml } from '../src/api/controllers/AuthController';
import { EmailVerificationService } from '../src/api/services/EmailVerificationService';
import { JwtService } from '../src/api/services/auth/JwtService';
import { requestLoggerMiddleware, logger, sanitizeRequestQuery } from '../src/shared/lib/logger';
import { ACTIVE } from './helpers/tenantFixtures';

const prisma = new PrismaClient();

let passed = 0;
let failed = 0;
function assert(name: string, cond: boolean, extra?: string) {
  if (cond) {
    passed++;
    console.log(`PASS: ${name}`);
  } else {
    failed++;
    console.log(`FAIL: ${name}${extra ? ' :: ' + extra : ''}`);
  }
}

const created = {
  restaurants: [] as string[],
  staff: [] as string[],
  users: [] as string[],
  invites: [] as string[],
  tokens: [] as string[],
  deliveries: [] as string[],
};

async function teardown() {
  for (const id of created.deliveries) {
    await prisma.email_deliveries.delete({ where: { id } }).catch(() => {});
  }
  for (const id of created.tokens) {
    await prisma.email_deliveries.deleteMany({ where: { email_verification_token_id: id } }).catch(() => {});
    await prisma.email_verification_tokens.delete({ where: { id } }).catch(() => {});
  }
  for (const id of created.invites) {
    await prisma.owner_invites.delete({ where: { id } }).catch(() => {});
  }
  for (const id of created.staff) {
    await prisma.staff.delete({ where: { id } }).catch(() => {});
  }
  for (const id of created.users) {
    await prisma.users.delete({ where: { id } }).catch(() => {});
  }
  for (const id of created.restaurants) {
    await prisma.restaurants.delete({ where: { id } }).catch(() => {});
  }
}

/** Build a minimal Express app that mirrors the verify-email route wiring in server.ts. */
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use(requestLoggerMiddleware);

  const controller = new AuthController(prisma, new JwtService(), EmailVerificationService);

  app.get('/api/auth/verify-email', controller.verifyEmailLink.bind(controller));
  app.post('/api/auth/verify-email', controller.verifyEmail.bind(controller));

  return app;
}

async function startServer(app: express.Application) {
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const address = server.address() as any;
  const port = typeof address === 'object' && address ? address.port : 0;

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}${path}`, init);
  }

  return { request, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function createFixture(): Promise<{ rawToken: string; tokenId: string; staffId: string; restaurantId: string; userId: string; inviteId: string; email: string }> {
  const hex = crypto.randomBytes(6).toString('hex');
  const email = `route-get-${hex}@test.fireflow`;

  const restaurant = await prisma.restaurants.create({
    data: { name: `RouteGet Restaurant ${hex}`, slug: `route-get-${hex}`, subscription_status: ACTIVE },
  });
  created.restaurants.push(restaurant.id);

  const staff = await prisma.staff.create({
    data: {
      restaurant_id: restaurant.id,
      name: `RouteGet Staff ${hex}`,
      role: 'OWNER',
      email,
      pin: '',
      hashed_pin: await bcrypt.hash('123456', 10),
      is_email_verified: false,
      status: 'active',
    },
  });
  created.staff.push(staff.id);

  const user = await prisma.users.create({
    data: {
      email,
      name: `RouteGet User ${hex}`,
      password_hash: await bcrypt.hash('Secret#Password123', 10),
      is_active: true,
      email_verified_at: null,
    },
  });
  created.users.push(user.id);

  const invite = await prisma.owner_invites.create({
    data: { restaurant_id: restaurant.id, email, state: 'INVITE_PENDING' },
  });
  created.invites.push(invite.id);

  const tokenResult = await EmailVerificationService.createVerificationEmail(email, staff.id, restaurant.id);
  created.tokens.push(tokenResult.tokenId);
  if (tokenResult.deliveryId) created.deliveries.push(tokenResult.deliveryId);

  return {
    rawToken: tokenResult.token,
    tokenId: tokenResult.tokenId,
    staffId: staff.id,
    restaurantId: restaurant.id,
    userId: user.id,
    inviteId: invite.id,
    email,
  };
}

async function main() {
  console.log('\n=== TASK 06C.2: ROUTE-LEVEL VERIFICATION FOR EMAIL VERIFICATION ===\n');

  // ── 1. GET /api/auth/verify-email is read-only over real HTTP ──
  console.log('\n--- 1. GET /api/auth/verify-email (read-only over HTTP) ---');
  {
    const app = buildApp();
    const { request, close } = await startServer(app);
    try {
      const fix = await createFixture();

      const res = await request(`/api/auth/verify-email?token=${encodeURIComponent(fix.rawToken)}`);
      const body = await res.text();

      assert('GET returns 200', res.status === 200, `got ${res.status}`);
      assert('GET sets Cache-Control: no-store', res.headers.get('cache-control') === 'no-store', res.headers.get('cache-control'));
      assert('GET sets Referrer-Policy: no-referrer', res.headers.get('referrer-policy') === 'no-referrer', res.headers.get('referrer-policy'));
      assert('GET response is HTML', body.includes('<!DOCTYPE html>'));
      assert('GET includes Confirm email form', body.includes('method="POST"') && body.includes('action="/api/auth/verify-email"'));
      assert('GET includes hidden token input', body.includes(`name="token" value="${escapeHtml(fix.rawToken)}"`));
      assert('GET includes Confirm email button', body.includes('Confirm email'));
      assert('GET has no auto-submit script', !body.includes('<script'));

      // Database state must NOT be mutated by GET
      const tokenDb = await prisma.email_verification_tokens.findUnique({ where: { id: fix.tokenId } });
      assert('Token remains unused after GET', tokenDb?.used === false);
      const userDb = await prisma.users.findUnique({ where: { id: fix.userId } });
      assert('User email_verified_at remains NULL after GET', userDb?.email_verified_at === null);
      const inviteDb = await prisma.owner_invites.findUnique({ where: { id: fix.inviteId } });
      assert('Owner invite remains INVITE_PENDING after GET', inviteDb?.state === 'INVITE_PENDING');
      const staffDb = await prisma.staff.findUnique({ where: { id: fix.staffId } });
      assert('Staff is_email_verified remains false after GET', staffDb?.is_email_verified === false);

      await close();
    } finally {
      await prisma.$disconnect().catch(() => {});
    }
  }

  // ── 2. POST /api/auth/verify-email (JSON) consumes token ──
  console.log('\n--- 2. POST /api/auth/verify-email (JSON client) ---');
  {
    const app = buildApp();
    const { request, close } = await startServer(app);
    try {
      const fix = await createFixture();

      const res = await request('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ token: fix.rawToken }),
      });
      const body = await res.json();

      assert('POST JSON returns 200', res.status === 200, `got ${res.status}`);
      assert('POST JSON returns success', body.success === true, JSON.stringify(body));
      assert('POST JSON returns verified email', body.email === fix.email.toLowerCase(), JSON.stringify(body));

      const tokenDb = await prisma.email_verification_tokens.findUnique({ where: { id: fix.tokenId } });
      assert('Token marked used after POST JSON', tokenDb?.used === true);
      const userDb = await prisma.users.findUnique({ where: { id: fix.userId } });
      assert('User email_verified_at set after POST JSON', !!userDb?.email_verified_at);
      const inviteDb = await prisma.owner_invites.findUnique({ where: { id: fix.inviteId } });
      assert('Owner invite VERIFIED after POST JSON', inviteDb?.state === 'VERIFIED');
      const staffDb = await prisma.staff.findUnique({ where: { id: fix.staffId } });
      assert('Staff is_email_verified true after POST JSON', staffDb?.is_email_verified === true);

      await close();
    } finally {
      await prisma.$disconnect().catch(() => {});
    }
  }

  // ── 3. POST /api/auth/verify-email (browser form) consumes token ──
  console.log('\n--- 3. POST /api/auth/verify-email (browser form) ---');
  {
    const app = buildApp();
    const { request, close } = await startServer(app);
    try {
      const fix = await createFixture();

      const formData = new URLSearchParams();
      formData.set('token', fix.rawToken);

      const res = await request('/api/auth/verify-email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'text/html,application/xhtml+xml',
        },
        body: formData.toString(),
      });
      const body = await res.text();

      assert('Form POST returns 200', res.status === 200, `got ${res.status}`);
      assert('Form POST response is HTML', typeof body === 'string' && body.includes('<!DOCTYPE html>'));
      assert('Form POST response title is Email verified', body.includes('Email verified'));
      assert('Form POST sets Cache-Control: no-store', res.headers.get('cache-control') === 'no-store');
      assert('Form POST sets Referrer-Policy: no-referrer', res.headers.get('referrer-policy') === 'no-referrer');

      const tokenDb = await prisma.email_verification_tokens.findUnique({ where: { id: fix.tokenId } });
      assert('Token marked used after Form POST', tokenDb?.used === true);

      await close();
    } finally {
      await prisma.$disconnect().catch(() => {});
    }
  }

  // ── 4. Invalid token on POST is rejected ──
  console.log('\n--- 4. POST with invalid token rejected ---');
  {
    const app = buildApp();
    const { request, close } = await startServer(app);
    try {
      const res = await request('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ token: 'bogus-invalid-token' }),
      });
      const body = await res.json();

      assert('Invalid token returns 400', res.status === 400, `got ${res.status}`);
      assert('Invalid token returns error JSON', body.error === 'Invalid or unknown verification token', JSON.stringify(body));

      await close();
    } finally {
      await prisma.$disconnect().catch(() => {});
    }
  }

  // ── 5. Replay POST with consumed token is rejected ──
  console.log('\n--- 5. POST replay attack with consumed token ---');
  {
    const app = buildApp();
    const { request, close } = await startServer(app);
    try {
      const fix = await createFixture();

      // First POST consumes the token
      const first = await request('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ token: fix.rawToken }),
      });
      assert('First POST succeeds', first.status === 200, `got ${first.status}`);

      // Replay POST with same token
      const replay = await request('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ token: fix.rawToken }),
      });
      const replayBody = await replay.json();

      assert('Replay POST returns 400', replay.status === 400, `got ${replay.status}`);
      assert('Replay error indicates invalid/used token', replayBody.error?.includes('Invalid or expired') || replayBody.error?.includes('used'), JSON.stringify(replayBody));

      await close();
    } finally {
      await prisma.$disconnect().catch(() => {});
    }
  }

  // ── 6. Missing token on POST ──
  console.log('\n--- 6. POST with missing token ---');
  {
    const app = buildApp();
    const { request, close } = await startServer(app);
    try {
      const jsonRes = await request('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({}),
      });
      const jsonBody = await jsonRes.json();
      assert('Missing token in JSON returns 400', jsonRes.status === 400, `got ${jsonRes.status}`);
      assert('Missing token error explicit', jsonBody.error === 'Verification token is required', JSON.stringify(jsonBody));

      const formRes = await request('/api/auth/verify-email', {
        method: 'POST',
        headers: { Accept: 'text/html' },
        body: '',
      });
      const formBody = await formRes.text();
      assert('Missing token in Form returns 400 HTML', formRes.status === 400, `got ${formRes.status}`);
      assert('Missing token in Form renders Verification failed', formBody.includes('Verification failed'));

      await close();
    } finally {
      await prisma.$disconnect().catch(() => {});
    }
  }

  // ── 7. Application request logs do not contain raw token ──
  console.log('\n--- 7. Application logs do not contain raw verification token ---');
  {
    logger.clearLogQueueForTests();
    const app = buildApp();
    const { request, close } = await startServer(app);
    try {
      const fix = await createFixture();

      // Make a GET request with the token in query — this goes through requestLoggerMiddleware
      const res = await request(`/api/auth/verify-email?token=${encodeURIComponent(fix.rawToken)}`);
      await res.text();

      // Inspect the queued log entries for any raw token leakage
      const queue = logger.getLogQueueForTests();
      let foundRawToken = false;
      for (const entry of queue) {
        const serialized = JSON.stringify(entry);
        if (serialized.includes(fix.rawToken)) {
          foundRawToken = true;
          console.log(`  RAW TOKEN FOUND IN LOG: ${serialized}`);
        }
      }
      assert('Raw token not present in any log entry', !foundRawToken);

      // Also verify the sanitized query metadata contains [REDACTED]
      let foundRedacted = false;
      for (const entry of queue) {
        const metadata = entry.metadata as any;
        if (metadata && metadata.query) {
          const serialized = JSON.stringify(metadata.query);
          if (serialized.includes('[REDACTED]')) {
            foundRedacted = true;
          }
        }
      }
      assert('Logged query metadata contains [REDACTED] for token', foundRedacted);

      await close();
    } finally {
      logger.clearLogQueueForTests();
      await prisma.$disconnect().catch(() => {});
    }
  }

  // ── 8. sanitizeRequestQuery standalone checks ──
  console.log('\n--- 8. sanitizeRequestQuery standalone ---');
  {
    const lower = sanitizeRequestQuery({ token: 'SECRET_TEST_VALUE', page: '1' });
    assert('lowercase token redacted', lower.token === '[REDACTED]', JSON.stringify(lower));
    assert('ordinary param preserved', lower.page === '1', JSON.stringify(lower));

    const upper = sanitizeRequestQuery({ TOKEN: 'ABC123' });
    assert('uppercase TOKEN redacted', upper.TOKEN === '[REDACTED]', JSON.stringify(upper));

    const mixed = sanitizeRequestQuery({ ToKen: 'XYZ789' });
    assert('mixed case ToKen redacted', mixed.ToKen === '[REDACTED]', JSON.stringify(mixed));

    const nested = sanitizeRequestQuery({ filter: { token: 'nested-secret' }, sort: 'asc' });
    assert('nested token redacted', nested.filter.token === '[REDACTED]', JSON.stringify(nested));

    const noToken = sanitizeRequestQuery({ page: '1', limit: '10' });
    assert('no token: query unchanged', JSON.stringify(noToken) === JSON.stringify({ page: '1', limit: '10' }), JSON.stringify(noToken));
  }

  console.log(`\n=== TASK 06C.2 RESULTS: ${passed} passed, ${failed} failed ===\n`);
}

main()
  .catch((e) => {
    console.error('FATAL TEST ERROR:', e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await teardown();
    await prisma.$disconnect().catch(() => {});
    logger.clearLogQueueForTests();
    process.exit(failed > 0 ? 1 : 0);
  });
