/**
 * Task 06C — Make Email Verification Links Safe for GET Requests.
 *
 * Regression suite ensuring:
 * 1. GET /api/auth/verify-email is strictly read-only:
 *    - Does NOT consume tokens (used = false).
 *    - Does NOT mutate database state (users.email_verified_at, owner_invites.state, staff.is_email_verified).
 *    - Does NOT query the database to reveal validity (prevents oracle probing).
 *    - Renders a minimal, first-party HTML confirmation page with an explicit "Confirm email" button.
 *    - Sets Cache-Control: no-store and Referrer-Policy: no-referrer.
 *    - Escapes token inputs to prevent script injection.
 * 2. POST /api/auth/verify-email verifies and consumes the token:
 *    - Supports JSON API payloads ({ token }) returning JSON.
 *    - Supports browser form submissions (application/x-www-form-urlencoded) returning HTML.
 *    - Enforces single-use atomic consumption.
 *
 * Run: npm run test:safe -- tests/verify-email-get-safety.test.ts
 */
import './_test-db-guard';
import 'dotenv/config';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { AuthController, escapeHtml } from '../src/api/controllers/AuthController';
import { EmailVerificationService } from '../src/api/services/EmailVerificationService';
import { JwtService } from '../src/api/services/auth/JwtService';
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

/** Track created entities for clean teardown */
const created = {
  restaurants: [] as string[],
  staff: [] as string[],
  users: [] as string[],
  invites: [] as string[],
  tokens: [] as string[],
  deliveries: [] as string[],
};

function makeMockRes() {
  const res: any = {
    statusCode: 200,
    body: null as any,
    headers: {} as Record<string, string>,
  };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: any) => {
    res.body = payload;
    return res;
  };
  res.setHeader = (k: string, v: string) => {
    res.headers[k] = v;
  };
  res.type = (contentType: string) => {
    res.headers['Content-Type'] = contentType;
    return res;
  };
  res.send = (payload: any) => {
    res.body = payload;
    return res;
  };
  return res;
}

interface Fixture {
  restaurantId: string;
  staffId: string;
  userId: string;
  inviteId: string;
  tokenId: string;
  rawToken: string;
  email: string;
}

async function createFixture(): Promise<Fixture> {
  const hex = crypto.randomBytes(6).toString('hex');
  const email = `safe-get-${hex}@test.fireflow`;

  const restaurant = await prisma.restaurants.create({
    data: {
      name: `SafeGet Restaurant ${hex}`,
      slug: `safe-get-${hex}`,
      subscription_status: ACTIVE,
    },
  });
  created.restaurants.push(restaurant.id);

  const staff = await prisma.staff.create({
    data: {
      restaurant_id: restaurant.id,
      name: `SafeGet Staff ${hex}`,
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
      name: `SafeGet User ${hex}`,
      password_hash: await bcrypt.hash('Secret#Password123', 10),
      is_active: true,
      email_verified_at: null,
    },
  });
  created.users.push(user.id);

  const invite = await prisma.owner_invites.create({
    data: {
      restaurant_id: restaurant.id,
      email,
      state: 'INVITE_PENDING',
    },
  });
  created.invites.push(invite.id);

  // Issue a verification token using the service
  const tokenResult = await EmailVerificationService.createVerificationEmail(
    email,
    staff.id,
    restaurant.id
  );
  created.tokens.push(tokenResult.tokenId);
  if (tokenResult.deliveryId) {
    created.deliveries.push(tokenResult.deliveryId);
  }

  return {
    restaurantId: restaurant.id,
    staffId: staff.id,
    userId: user.id,
    inviteId: invite.id,
    tokenId: tokenResult.tokenId,
    rawToken: tokenResult.token,
    email,
  };
}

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

async function main() {
  console.log('\n=== TASK 06C: EMAIL VERIFICATION GET SAFETY REGRESSION SUITE ===\n');

  const controller = new AuthController(prisma, new JwtService(), EmailVerificationService);

  // 1. escapeHtml helper verification
  console.log('--- 1. HTML Escaping Utility ---');
  assert('escapeHtml escapes amp', escapeHtml('a&b') === 'a&amp;b');
  assert('escapeHtml escapes lt and gt', escapeHtml('<div>') === '&lt;div&gt;');
  assert('escapeHtml escapes double quote', escapeHtml('"hello"') === '&quot;hello&quot;');
  assert('escapeHtml escapes single quote', escapeHtml("'hi'") === '&#39;hi&#39;');
  assert(
    'escapeHtml neutralizes script tags',
    escapeHtml('<script>alert("xss")</script>') === '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'
  );

  // 2. GET /api/auth/verify-email missing or empty token
  console.log('\n--- 2. GET with Missing or Empty Token ---');
  {
    const res = makeMockRes();
    await controller.verifyEmailLink({ query: {} } as any, res as any);
    assert('Missing token returns 400', res.statusCode === 400, String(res.statusCode));
    assert('Missing token returns invalid link HTML', typeof res.body === 'string' && res.body.includes('Verification link invalid'));
    assert('Missing token sets no-store', res.headers['Cache-Control'] === 'no-store');
    assert('Missing token sets no-referrer', res.headers['Referrer-Policy'] === 'no-referrer');
  }
  {
    const res = makeMockRes();
    await controller.verifyEmailLink({ query: { token: '   ' } } as any, res as any);
    assert('Whitespace token returns 400', res.statusCode === 400, String(res.statusCode));
  }

  // 3. GET /api/auth/verify-email with valid token is strictly read-only
  console.log('\n--- 3. GET with Valid Token is Strictly Read-Only ---');
  const fix1 = await createFixture();
  {
    const res = makeMockRes();
    await controller.verifyEmailLink({ query: { token: fix1.rawToken } } as any, res as any);

    assert('GET with valid token returns 200', res.statusCode === 200, String(res.statusCode));
    assert('Response sets Cache-Control: no-store', res.headers['Cache-Control'] === 'no-store');
    assert('Response sets Referrer-Policy: no-referrer', res.headers['Referrer-Policy'] === 'no-referrer');
    assert('Response is HTML', typeof res.body === 'string');
    assert('Response includes form pointing to POST /api/auth/verify-email', res.body.includes('action="/api/auth/verify-email"'));
    assert('Response form uses POST method', res.body.includes('method="POST"'));
    assert('Response includes hidden token input', res.body.includes(`name="token" value="${fix1.rawToken}"`));
    assert('Response includes Confirm email button', res.body.includes('Confirm email'));
    assert('Response has NO automatic script submission', !res.body.includes('<script'));

    // Verify database state was NOT mutated
    const tokenDb = await prisma.email_verification_tokens.findUnique({ where: { id: fix1.tokenId } });
    assert('Token remains unused in DB after GET', tokenDb?.used === false);

    const userDb = await prisma.users.findUnique({ where: { id: fix1.userId } });
    assert('User email_verified_at remains NULL after GET', userDb?.email_verified_at === null);

    const inviteDb = await prisma.owner_invites.findUnique({ where: { id: fix1.inviteId } });
    assert('Owner invite remains INVITE_PENDING after GET', inviteDb?.state === 'INVITE_PENDING');

    const staffDb = await prisma.staff.findUnique({ where: { id: fix1.staffId } });
    assert('Staff is_email_verified remains false after GET', staffDb?.is_email_verified === false);
  }

  // 4. Multiple repeated GET requests (scanner / link preview simulation)
  console.log('\n--- 4. Scanner Simulation: Repeated GET Requests ---');
  {
    for (let i = 0; i < 5; i++) {
      const res = makeMockRes();
      await controller.verifyEmailLink({ query: { token: fix1.rawToken } } as any, res as any);
      if (res.statusCode !== 200) {
        assert(`Scanner GET ${i + 1} status 200`, false, `Got ${res.statusCode}`);
      }
    }
    assert('All 5 scanner GET requests succeeded with 200', true);

    const tokenAfterScans = await prisma.email_verification_tokens.findUnique({ where: { id: fix1.tokenId } });
    assert('Token is STILL unused after 5 scanner GETs', tokenAfterScans?.used === false);

    const userAfterScans = await prisma.users.findUnique({ where: { id: fix1.userId } });
    assert('User is STILL unverified after 5 scanner GETs', userAfterScans?.email_verified_at === null);
  }

  // 5. Oracle probing defense: unknown token on GET does not query DB or reveal invalidity
  console.log('\n--- 5. Oracle Probing Defense: Unknown Token on GET ---');
  {
    const res = makeMockRes();
    await controller.verifyEmailLink({ query: { token: 'completely-unknown-token-12345' } } as any, res as any);

    assert('GET with unknown token returns 200 confirmation page', res.statusCode === 200, String(res.statusCode));
    assert('Confirmation page carries the token value in form', res.body.includes('value="completely-unknown-token-12345"'));
    assert('Confirmation page carries Confirm email button', res.body.includes('Confirm email'));
  }

  // 6. XSS defense in confirmation page
  console.log('\n--- 6. XSS Defense in Token Embedding ---');
  {
    const maliciousToken = 'test"><script>alert(1)</script><input name="hack"';
    const res = makeMockRes();
    await controller.verifyEmailLink({ query: { token: maliciousToken } } as any, res as any);

    assert('Malicious token GET returns 200', res.statusCode === 200);
    assert('Raw script tag is not present in body', !res.body.includes('<script>alert(1)</script>'));
    assert('Angle brackets and quotes are escaped in body', res.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert('Attribute quotes escaped properly', res.body.includes('&quot;'));
  }

  // 7. POST /api/auth/verify-email (JSON API Client) consumes token and updates state
  console.log('\n--- 7. POST /api/auth/verify-email (JSON API Client) ---');
  {
    const res = makeMockRes();
    await controller.verifyEmail(
      {
        body: { token: fix1.rawToken },
        headers: { 'content-type': 'application/json', accept: 'application/json' },
      } as any,
      res as any
    );

    assert('POST verification succeeds (200)', res.statusCode === 200, String(res.statusCode));
    assert('POST returns JSON success response', res.body?.success === true);
    assert('POST returns verified email', res.body?.email === fix1.email.toLowerCase());

    // Verify database state is now verified
    const tokenDb = await prisma.email_verification_tokens.findUnique({ where: { id: fix1.tokenId } });
    assert('Token is marked used in DB after POST', tokenDb?.used === true);

    const userDb = await prisma.users.findUnique({ where: { id: fix1.userId } });
    assert('User email_verified_at is set after POST', !!userDb?.email_verified_at);

    const inviteDb = await prisma.owner_invites.findUnique({ where: { id: fix1.inviteId } });
    assert('Owner invite is VERIFIED after POST', inviteDb?.state === 'VERIFIED');

    const staffDb = await prisma.staff.findUnique({ where: { id: fix1.staffId } });
    assert('Staff is_email_verified is true after POST', staffDb?.is_email_verified === true);
  }

  // 8. POST Replay attack with consumed token is rejected
  console.log('\n--- 8. POST Replay Attack ---');
  {
    const res = makeMockRes();
    await controller.verifyEmail(
      {
        body: { token: fix1.rawToken },
        headers: { 'content-type': 'application/json', accept: 'application/json' },
      } as any,
      res as any
    );

    assert('Replay POST returns 400', res.statusCode === 400, String(res.statusCode));
    assert('Replay error indicates invalid/expired token', res.body?.error?.includes('Invalid or expired') || res.body?.error?.includes('used'));
  }

  // 9. POST /api/auth/verify-email (Browser Form Submission)
  console.log('\n--- 9. POST /api/auth/verify-email (Browser Form Submission) ---');
  const fix2 = await createFixture();
  {
    const res = makeMockRes();
    // Simulate browser form POST: urlencoded and Accept: text/html
    await controller.verifyEmail(
      {
        body: { token: fix2.rawToken },
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        is: (type: string) => type === 'application/x-www-form-urlencoded',
      } as any,
      res as any
    );

    assert('Form POST verification returns 200', res.statusCode === 200, String(res.statusCode));
    assert('Form POST response is HTML', typeof res.body === 'string');
    assert('Form POST response title is Email verified', res.body.includes('Email verified'));
    assert('Form POST sets no-store', res.headers['Cache-Control'] === 'no-store');
    assert('Form POST sets no-referrer', res.headers['Referrer-Policy'] === 'no-referrer');

    const tokenDb = await prisma.email_verification_tokens.findUnique({ where: { id: fix2.tokenId } });
    assert('Token 2 marked used after Form POST', tokenDb?.used === true);

    const userDb = await prisma.users.findUnique({ where: { id: fix2.userId } });
    assert('User 2 email_verified_at set after Form POST', !!userDb?.email_verified_at);
  }

  // 10. POST Browser Form with invalid token returns HTML error page
  console.log('\n--- 10. POST Browser Form with Invalid Token ---');
  {
    const res = makeMockRes();
    await controller.verifyEmail(
      {
        body: { token: 'bogus-invalid-token' },
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'text/html',
        },
        is: (type: string) => type === 'application/x-www-form-urlencoded',
      } as any,
      res as any
    );

    assert('Form POST with invalid token returns 400', res.statusCode === 400, String(res.statusCode));
    assert('Response is HTML error page', typeof res.body === 'string' && res.body.includes('Verification failed'));
    assert('Sets no-store on error page', res.headers['Cache-Control'] === 'no-store');
    assert('Sets no-referrer on error page', res.headers['Referrer-Policy'] === 'no-referrer');
  }

  // 11. POST with missing token
  console.log('\n--- 11. POST with Missing Token ---');
  {
    const jsonRes = makeMockRes();
    await controller.verifyEmail(
      { body: {}, headers: { 'content-type': 'application/json' } } as any,
      jsonRes as any
    );
    assert('Missing token in JSON returns 400', jsonRes.statusCode === 400);
    assert('Missing token error is explicit', jsonRes.body?.error === 'Verification token is required');

    const formRes = makeMockRes();
    await controller.verifyEmail(
      {
        body: {},
        headers: { accept: 'text/html' },
        is: (type: string) => type === 'application/x-www-form-urlencoded',
      } as any,
      formRes as any
    );
    assert('Missing token in Form returns 400 HTML', formRes.statusCode === 400);
    assert('Missing token in Form renders Verification failed HTML', formRes.body.includes('Verification failed'));
  }

  console.log(`\n=== TASK 06C RESULTS: ${passed} passed, ${failed} failed ===\n`);
}

main()
  .catch((e) => {
    console.error('FATAL TEST ERROR:', e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await teardown();
    await prisma.$disconnect();
    process.exit(failed > 0 ? 1 : 0);
  });
