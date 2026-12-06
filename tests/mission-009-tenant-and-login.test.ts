/**
 * Mission 009 — Tenant, Trial, Login & Trusted Terminal Unification
 *
 * Verifies:
 *  1. Public signup feature flag (ENABLE_PUBLIC_SIGNUP defaults to false -> 403 SIGNUP_DISABLED)
 *     and GET /api/auth/config exposes { publicSignupEnabled: false, deploymentMode: 'cloud' }.
 *  2. Super Admin provisioning with owner_password + normalized subscription_status ('active' -> ACTIVE,
 *     'TRIAL' -> 14-day trial), creating users + memberships + staff atomically with immediate login.
 *  3. Cloud deployment mode bypasses hardware-bound license.lic checks on protected routes & licensing status.
 *  4. Unified Trusted Terminal contract:
 *     - Password login does NOT auto-trust a terminal (device.trusted === false)
 *     - Untrusted terminal PIN fast-switch fails with generic 401 Invalid credentials
 *     - Cashier (non-manager) cannot call POST /api/terminals/trust (403)
 *     - Owner/Manager calls POST /api/terminals/trust (sets ff_device cookie, ACTIVE status, roster)
 *     - Any active staff member (Cashier) can now PIN fast-switch on that trusted terminal
 *     - Expired PIN still fails with 403 PIN_EXPIRED
 *     - Owner lists terminals (GET /api/terminals) and revokes (DELETE /api/terminals/:id) -> PIN rejected again
 *
 * Run: npm run test:safe -- tests/mission-009-tenant-and-login.test.ts
 */
import './_test-db-guard';
import 'dotenv/config';
import { createHash } from 'node:crypto';
import bcrypt from 'bcrypt';
import { PrismaClient } from '@prisma/client';
import { ACTIVE } from './helpers/tenantFixtures';
import { enrollStaffDevice, prepareStaffAuthFixture } from './helpers/staffAuthFixtures';
import { isCloudDeploymentMode, isPublicSignupEnabled } from '../src/config/env';

const BASE = 'http://localhost:3001';
const prisma = new PrismaClient();

let passed = 0;
let failed = 0;
function assert(name: string, cond: boolean, detail?: string) {
  if (cond) {
    passed++;
    console.log(`PASS: ${name}`);
  } else {
    failed++;
    console.log(`FAIL: ${name}${detail ? ` :: ${detail}` : ''}`);
  }
}

async function reqJson(
  method: string,
  path: string,
  body?: unknown,
  token?: string
): Promise<{ status: number; data: any; headers: Headers }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data, headers: res.headers };
}

async function cleanupRestaurants(restaurantIds: string[], userEmails: string[]) {
  for (const rid of restaurantIds) {
    await prisma.$transaction([
      prisma.user_sessions.deleteMany({ where: { restaurant_id: rid } }),
      prisma.memberships.deleteMany({ where: { restaurant_id: rid } }),
      prisma.refresh_tokens.deleteMany({ where: { restaurant_id: rid } }),
      prisma.audit_logs.deleteMany({ where: { restaurant_id: rid } }),
      prisma.email_verification_tokens.deleteMany({ where: { restaurant_id: rid } }),
      prisma.owner_invites.deleteMany({ where: { restaurant_id: rid } }),
      prisma.outbox.deleteMany({ where: { restaurant_id: rid } }),
      prisma.staff_devices.deleteMany({ where: { restaurant_id: rid } }),
      prisma.registered_devices.deleteMany({ where: { restaurant_id: rid } }),
      prisma.order_type_defaults.deleteMany({ where: { restaurant_id: rid } }),
      prisma.chart_of_accounts.deleteMany({ where: { restaurant_id: rid } }),
      prisma.tables.deleteMany({ where: { restaurant_id: rid } }),
      prisma.sections.deleteMany({ where: { restaurant_id: rid } }),
      prisma.staff.deleteMany({ where: { restaurant_id: rid } }),
      prisma.restaurants.deleteMany({ where: { id: rid } }),
    ]).catch(() => {});
  }
  for (const email of userEmails) {
    await prisma.users.deleteMany({ where: { email } }).catch(() => {});
  }
}

async function main() {
  const ts = Date.now();
  const createdRestaurants: string[] = [];
  const createdUserEmails: string[] = [];

  // Bootstrap a temporary SUPER_ADMIN tenant only for issuing Vault provision calls.
  const saRestaurant = await prisma.restaurants.create({
    data: { name: `M009_SA_${ts}`, slug: `m009-sa-${ts}`, subscription_status: ACTIVE },
  });
  createdRestaurants.push(saRestaurant.id);

  const saStaff = await prisma.staff.create({
    data: {
      restaurant_id: saRestaurant.id,
      name: 'SuperM009',
      role: 'SUPER_ADMIN',
      pin: '',
      hashed_pin: await bcrypt.hash('135791', 12),
      status: 'active',
    },
  });
  const saAuth = await prepareStaffAuthFixture(prisma, saStaff.id);
  await prisma.registered_devices.create({
    data: {
      restaurant_id: saRestaurant.id,
      staff_id: saStaff.id,
      device_name: 'M009 SA Terminal',
      device_fingerprint: saAuth.deviceFingerprint,
      device_external_id: `sa-${ts}-${saAuth.deviceFingerprint}`,
      is_active: false,
      device_status: 'PENDING',
      device_mode: 'SHARED_TERMINAL',
    },
  });
  const saLogin = await enrollStaffDevice(`${BASE}/api/auth/login`, saAuth);
  const superTok: string = saLogin.body.tokens.access_token;

  try {
    // 1. Env defaults & public signup gate
    assert('Default public signup helper is false', isPublicSignupEnabled() === false, String(isPublicSignupEnabled()));
    assert('Default deployment mode helper is cloud', isCloudDeploymentMode() === true, String(isCloudDeploymentMode()));

    const cfg = await reqJson('GET', '/api/auth/config');
    assert('GET /api/auth/config returns 200', cfg.status === 200, String(cfg.status));
    assert('Config disables public signup by default', cfg.data?.publicSignupEnabled === false, JSON.stringify(cfg.data));
    assert('Config reports cloud deployment mode', cfg.data?.deploymentMode === 'cloud', JSON.stringify(cfg.data));

    const blockedStart = await reqJson('POST', '/api/onboarding/start', {
      name: 'Blocked Self Serve',
      owner_name: 'Owner',
      owner_email: `blocked-${ts}@m009.test`,
      password: 'VeryStrongPassword#99',
    });
    assert('POST /api/onboarding/start returns 403 SIGNUP_DISABLED',
      blockedStart.status === 403 && blockedStart.data?.code === 'SIGNUP_DISABLED', JSON.stringify(blockedStart.data));

    const blockedVerify = await reqJson('POST', '/api/onboarding/verify-setup-token', {
      setup_token: '00000000-0000-0000-0000-000000000000',
    });
    assert('POST /api/onboarding/verify-setup-token returns 403 SIGNUP_DISABLED',
      blockedVerify.status === 403 && blockedVerify.data?.code === 'SIGNUP_DISABLED', JSON.stringify(blockedVerify.data));

    // 2. Super Admin provisioning: lowercase 'active' normalizes to ACTIVE
    const activeEmail = `active-owner-${ts}@m009.test`;
    createdUserEmails.push(activeEmail);
    const activeProv = await reqJson('POST', '/api/super-admin/restaurants/provision', {
      name: `M009 Active Bistro ${ts}`,
      slug: `m009-active-${ts}`,
      subscription_plan: 'PREMIUM',
      subscription_status: 'active',
      owner_name: 'Active Owner',
      owner_email: activeEmail,
      owner_password: 'OwnerPass#2026!',
    }, superTok);
    assert('Super Admin provision with lowercase active succeeds (201)', activeProv.status === 201, JSON.stringify(activeProv.data));
    if (activeProv.data?.restaurant?.id) createdRestaurants.push(activeProv.data.restaurant.id);
    assert('Lowercase active status normalized to ACTIVE in DB',
      activeProv.data?.restaurant?.subscription_status === 'ACTIVE', String(activeProv.data?.restaurant?.subscription_status));
    assert('Provisioned restaurant has 0 menu categories (blank slate)',
      await prisma.menu_categories.count({ where: { restaurant_id: activeProv.data.restaurant.id } }) === 0);

    // 3. Super Admin provisioning: TRIAL (14-day) + owner_password immediate login
    const trialEmail = `trial-owner-${ts}@m009.test`;
    const trialPassword = 'TrialOwner#2026!';
    createdUserEmails.push(trialEmail);
    const beforeProvision = Date.now();
    const trialProv = await reqJson('POST', '/api/super-admin/restaurants/provision', {
      name: `M009 Trial Cafe ${ts}`,
      slug: `m009-trial-${ts}`,
      subscription_plan: 'STANDARD',
      subscription_status: 'TRIAL',
      owner_name: 'Trial Owner',
      owner_email: trialEmail,
      owner_password: trialPassword,
    }, superTok);
    assert('Super Admin provision with TRIAL + owner_password returns 201', trialProv.status === 201, JSON.stringify(trialProv.data));
    const rid: string = trialProv.data.restaurant.id;
    createdRestaurants.push(rid);

    const trialDiffDays = Math.round(
      (new Date(trialProv.data.restaurant.trial_ends_at).getTime() - beforeProvision) / (24 * 60 * 60 * 1000)
    );
    assert('Trial duration defaults to 14 days', trialDiffDays === 14, String(trialDiffDays));
    assert('Response includes ownerAccount login metadata',
      trialProv.data?.ownerAccount?.email === trialEmail && trialProv.data?.ownerAccount?.role === 'OWNER');

    // Mark onboarding ACTIVE so operational endpoints + PIN switch tests run cleanly
    await prisma.restaurants.update({ where: { id: rid }, data: { onboarding_status: 'ACTIVE' } });
    await prisma.staff.update({
      where: { id: trialProv.data.ownerStaff.id },
      data: { must_change_pin: false, pin_expires_at: null },
    });

    const terminalFp = createHash('sha256').update(`m009-browser-terminal-${ts}`).digest('hex');

    await prisma.registered_devices.create({
      data: {
        restaurant_id: rid,
        staff_id: trialProv.data.ownerStaff.id,
        device_name: 'M009 Chrome POS',
        device_fingerprint: terminalFp,
        device_external_id: `owner-${ts}-${terminalFp}`,
        is_active: false,
        device_status: 'PENDING',
        device_mode: 'SHARED_TERMINAL',
      },
    });

    // Owner signs in immediately with email + owner_password -> does NOT auto-trust terminal
    const ownerLogin = await reqJson('POST', '/api/auth/login', {
      email: trialEmail,
      password: trialPassword,
      device_fingerprint: terminalFp,
      device_name: 'M009 Chrome POS',
    });
    assert('Provisioned owner can log in immediately with email + password',
      ownerLogin.status === 200 && Boolean(ownerLogin.data?.tokens?.access_token), JSON.stringify(ownerLogin.data));
    assert('Password login alone does NOT auto-trust terminal',
      ownerLogin.data?.device?.trusted === false && ownerLogin.data?.device?.enrolled === false, JSON.stringify(ownerLogin.data?.device));
    const ownerTok: string = ownerLogin.data.tokens.access_token;

    // 4. Cloud licensing bypass without license.lic
    const licStatus = await reqJson('GET', '/api/licensing/status', undefined, ownerTok);
    assert('GET /api/licensing/status active in cloud/test mode without license.lic',
      licStatus.status === 200 && licStatus.data?.status === 'active' && licStatus.data?.cloudMode === true, JSON.stringify(licStatus.data));

    const protectedStaffList = await reqJson('GET', '/api/staff', undefined, ownerTok);
    assert('Protected API route succeeds without license.lic', protectedStaffList.status === 200, String(protectedStaffList.status));

    // 5. Trusted Terminal lifecycle + staff PIN switching + PIN expiry
    const cashierEmail = `cashier-${ts}@m009.test`;
    const cashierPin = '246810';
    const cashier = await prisma.staff.create({
      data: {
        restaurant_id: rid,
        name: 'Cashier Switcher',
        role: 'CASHIER',
        email: cashierEmail,
        pin: '',
        hashed_pin: await bcrypt.hash(cashierPin, 12),
        password_hash: await bcrypt.hash('CashierPass#99', 12),
        is_email_verified: true,
        status: 'active',
        pin_expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    // Get a Cashier JWT via password login (should NOT trust terminal either)
    const cashierPassLogin = await reqJson('POST', '/api/auth/login', {
      email: cashierEmail,
      password: 'CashierPass#99',
      device_fingerprint: terminalFp,
    });
    assert('Cashier password login does NOT auto-trust terminal',
      cashierPassLogin.status === 200 && cashierPassLogin.data?.device?.trusted === false);
    const cashierTok: string = cashierPassLogin.data.tokens.access_token;

    const statusBefore = await reqJson('GET', `/api/terminals/status?device_fingerprint=${terminalFp}`, undefined, cashierTok);
    assert('GET /api/terminals/status is false before trust',
      statusBefore.status === 200 && statusBefore.data?.trusted === false, JSON.stringify(statusBefore.data));

    // Cashier cannot trust a terminal (403)
    const cashierTrustAttempt = await reqJson('POST', '/api/terminals/trust', {
      device_fingerprint: terminalFp,
      device_name: 'Unauthorized Cashier',
    }, cashierTok);
    assert('Non-manager cannot trust terminal (403)', cashierTrustAttempt.status === 403, String(cashierTrustAttempt.status));

    // Untrusted terminal rejects PIN fast-switch with generic 401
    const untrustedPinAttempt = await reqJson('POST', '/api/auth/login', {
      email: cashierEmail,
      pin: cashierPin,
      device_fingerprint: terminalFp,
    });
    assert('Untrusted terminal rejects PIN switch with generic 401',
      untrustedPinAttempt.status === 401 && untrustedPinAttempt.data?.error === 'Invalid credentials',
      JSON.stringify(untrustedPinAttempt.data));

    // Owner explicitly trusts the terminal
    const trustRes = await reqJson('POST', '/api/terminals/trust', {
      device_fingerprint: terminalFp,
      device_name: 'Front Counter Terminal 1',
    }, ownerTok);
    const setCookieHeader = trustRes.headers.get('set-cookie') || '';
    assert('Owner POST /api/terminals/trust succeeds',
      trustRes.status === 200 && trustRes.data?.trusted === true && trustRes.data?.terminal?.device_status === 'ACTIVE',
      JSON.stringify(trustRes.data));
    assert('Trust sets httpOnly ff_device cookie',
      setCookieHeader.includes('ff_device=') && setCookieHeader.toLowerCase().includes('httponly'), setCookieHeader);
    assert('Trust returns safe active staff roster',
      Array.isArray(trustRes.data?.staff_roster) && trustRes.data.staff_roster.some((s: any) => s.email === cashierEmail));
    const terminalId: string = trustRes.data.terminal.id;

    // Cashier PIN fast-switch now succeeds on the trusted terminal
    const trustedPinLogin = await reqJson('POST', '/api/auth/login', {
      email: cashierEmail,
      pin: cashierPin,
      device_fingerprint: terminalFp,
    });
    assert('Cashier PIN fast-switch succeeds after terminal is trusted',
      trustedPinLogin.status === 200 && trustedPinLogin.data?.device?.trusted === true && Boolean(trustedPinLogin.data?.tokens?.access_token),
      JSON.stringify(trustedPinLogin.data));

    // Expired PIN still rejected (403 PIN_EXPIRED) on trusted terminal
    await prisma.staff.update({
      where: { id: cashier.id },
      data: { pin_expires_at: new Date(Date.now() - 60_000) },
    });
    const expiredPinLogin = await reqJson('POST', '/api/auth/login', {
      email: cashierEmail,
      pin: cashierPin,
      device_fingerprint: terminalFp,
    });
    assert('Expired PIN still returns 403 PIN_EXPIRED on trusted terminal',
      expiredPinLogin.status === 403 && expiredPinLogin.data?.code === 'PIN_EXPIRED',
      JSON.stringify(expiredPinLogin.data));

    // Restore valid PIN expiry, then revoke terminal
    await prisma.staff.update({
      where: { id: cashier.id },
      data: { pin_expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
    });

    const listRes = await reqJson('GET', '/api/terminals', undefined, ownerTok);
    assert('GET /api/terminals lists ACTIVE terminal',
      listRes.status === 200 && listRes.data?.terminals?.some((t: any) => t.id === terminalId && t.device_status === 'ACTIVE'));

    const revokeRes = await reqJson('DELETE', `/api/terminals/${terminalId}`, undefined, ownerTok);
    assert('DELETE /api/terminals/:id revokes terminal',
      revokeRes.status === 200 && revokeRes.data?.revoked === true && revokeRes.data?.terminal?.device_status === 'REVOKED',
      JSON.stringify(revokeRes.data));

    const postRevokeStatus = await reqJson('GET', `/api/terminals/status?device_fingerprint=${terminalFp}`, undefined, cashierTok);
    assert('GET /api/terminals/status returns false after revocation',
      postRevokeStatus.status === 200 && postRevokeStatus.data?.trusted === false);

    const postRevokePinLogin = await reqJson('POST', '/api/auth/login', {
      email: cashierEmail,
      pin: cashierPin,
      device_fingerprint: terminalFp,
    });
    assert('PIN fast-switch rejected with 401 after terminal revocation',
      postRevokePinLogin.status === 401 && postRevokePinLogin.data?.error === 'Invalid credentials',
      JSON.stringify(postRevokePinLogin.data));
  } finally {
    await cleanupRestaurants(createdRestaurants, createdUserEmails);
    await prisma.$disconnect();
  }

  console.log(`\n=== MISSION 009 REPORT: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal error in Mission 009 test:', err);
  process.exit(1);
});
