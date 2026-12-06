/**
 * Mission 011 — SaaS Invite-Link Onboarding, Device Governance & Fast PIN
 *
 * Verifies:
 *  1. Super Admin creates invite (POST /api/super-admin/invites) -> returns token
 *  2. Owner submits invite (POST /api/auth/invite/:token/submit) -> PENDING_APPROVAL
 *  3. GET /api/auth/invite/:token validates pending invite
 *  4. Super Admin approves onboarding (POST /api/super-admin/onboarding-requests/:inviteId/approve)
 *  5. Owner login with OTP_REQUIRED then OTP verification -> email_verified = true
 *  6. Second device login with fingerprint -> 202 DEVICE_PENDING_APPROVAL
 *  7. Super Admin approves device (POST /api/super-admin/devices/:id/approve)
 *  8. Third device blocked with 403 DEVICE_LIMIT_REACHED (maxDevices: 2)
 *  9. Revoke second device frees seat
 *  10. Pairing token (POST /api/terminals/pairing-token) + redeem (POST /api/terminals/redeem-pairing)
 *  11. Setup PIN (POST /api/auth/setup-pin) + verify-pin device binding
 *
 * Run: npm run test:safe -- tests/mission-011-invite-device-governance.test.ts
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
      prisma.restaurant_invites.deleteMany({ where: { restaurant_id: rid } }),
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
    data: { name: `M011_SA_${ts}`, slug: `m011-sa-${ts}`, subscription_status: ACTIVE },
  });
  createdRestaurants.push(saRestaurant.id);

  const saStaff = await prisma.staff.create({
    data: {
      restaurant_id: saRestaurant.id,
      name: 'SuperM011',
      role: 'SUPER_ADMIN',
      pin: '',
      hashed_pin: await bcrypt.hash('135791', 12),
      status: 'active',
    },
  });
  const saAuth = await prepareStaffAuthFixture(prisma, saStaff.id);
  const existingDevice = await prisma.registered_devices.findFirst({
    where: {
      restaurant_id: saRestaurant.id,
      staff_id: saStaff.id,
      device_fingerprint: saAuth.deviceFingerprint,
    },
  });
  await prisma.registered_devices.update({
    where: { id: existingDevice.id },
    data: {
      device_name: 'M011 SA Terminal',
      device_external_id: `sa-${ts}-${saAuth.deviceFingerprint}`,
      is_active: false,
      device_status: 'PENDING',
      device_mode: 'SHARED_TERMINAL',
    },
  });
  const saLogin = await enrollStaffDevice(`${BASE}/api/auth/login`, saAuth);
  const superTok: string = saLogin.body.tokens.access_token;

  try {
    // ================================================================
    // 1. Super Admin generates invite
    // ================================================================
    const inviteRes = await reqJson('POST', '/api/super-admin/invites', {
      restaurantHint: `M011 Bistro ${ts}`,
      ownerEmailHint: `owner-${ts}@m011.test`,
      createdBy: saStaff.id,
    }, superTok);
    assert('POST /api/super-admin/invites returns 201', inviteRes.status === 201, JSON.stringify(inviteRes.data));
    assert('Invite returns token', typeof inviteRes.data?.token === 'string' && inviteRes.data.token.length > 0, JSON.stringify(inviteRes.data));
    assert('Invite returns invitePath', typeof inviteRes.data?.invitePath === 'string', JSON.stringify(inviteRes.data));
    assert('Invite returns expiresAt', typeof inviteRes.data?.expiresAt === 'string', JSON.stringify(inviteRes.data));
    const inviteToken: string = inviteRes.data.token;
    const inviteId: string = inviteRes.data.inviteId;

    // ================================================================
    // 2. GET /api/auth/invite/:token validates pending invite
    // ================================================================
    const validateRes = await reqJson('GET', `/api/auth/invite/${inviteToken}`);
    assert('GET /api/auth/invite/:token returns 200', validateRes.status === 200, JSON.stringify(validateRes.data));
    assert('Invite valid: true', validateRes.data?.valid === true, JSON.stringify(validateRes.data));
    assert('Invite has restaurantHint', validateRes.data?.restaurantHint === `M011 Bistro ${ts}`, JSON.stringify(validateRes.data));

    // ================================================================
    // 3. Owner submits invite -> PENDING_APPROVAL
    // ================================================================
    const ownerEmail = `owner-${ts}@m011.test`;
    createdUserEmails.push(ownerEmail);
    const ownerPassword = 'OwnerPass#2026!';
    const deviceFp1 = createHash('sha256').update(`m011-device-1-${ts}`).digest('hex');

    const submitRes = await reqJson('POST', `/api/auth/invite/${inviteToken}/submit`, {
      restaurantName: `M011 Bistro ${ts}`,
      ownerName: 'Owner One',
      ownerEmail,
      password: ownerPassword,
      deviceFingerprint: deviceFp1,
      deviceName: 'POS Terminal 1',
      deviceType: 'TABLET'
    });
    assert('POST /api/auth/invite/:token/submit returns 201', submitRes.status === 201, JSON.stringify(submitRes.data));
    assert('Restaurant status PENDING_APPROVAL', submitRes.data?.status === 'PENDING_APPROVAL', JSON.stringify(submitRes.data));
    assert('RestaurantId present', typeof submitRes.data?.restaurantId === 'string', JSON.stringify(submitRes.data));
    assert('DeviceId present', typeof submitRes.data?.deviceId === 'string', JSON.stringify(submitRes.data));
    assert('PairingCode present', typeof submitRes.data?.pairingCode === 'string', JSON.stringify(submitRes.data));

    const restaurantId: string = submitRes.data.restaurantId;
    const deviceId1: string = submitRes.data.deviceId;
    createdRestaurants.push(restaurantId);

    // Verify restaurant is PENDING_APPROVAL in DB
    const dbRestaurant = await prisma.restaurants.findUnique({ where: { id: restaurantId } });
    assert('Restaurant approval_status is PENDING_APPROVAL', dbRestaurant?.approval_status === 'PENDING_APPROVAL', String(dbRestaurant?.approval_status));
    assert('Restaurant max_devices is 1', dbRestaurant?.max_devices === 1, String(dbRestaurant?.max_devices));

    // Verify invite is SUBMITTED
    const dbInvite = await prisma.restaurant_invites.findUnique({ where: { id: inviteId } });
    assert('Invite status is SUBMITTED', dbInvite?.status === 'SUBMITTED', String(dbInvite?.status));

    // Verify owner staff exists with email_verified=false
    const ownerStaff = await prisma.staff.findFirst({ where: { restaurant_id: restaurantId, role: 'OWNER' } });
    assert('Owner staff exists', ownerStaff !== null);
    assert('Owner email_verified is false', ownerStaff?.is_email_verified === false, String(ownerStaff?.is_email_verified));
    // Invite submit sets hashed_pin (not password_hash). Set password_hash so
    // password login works for device-governance tests below.
    await prisma.staff.update({
        where: { id: ownerStaff.id },
        data: { password_hash: await bcrypt.hash(ownerPassword, 12) }
    });

    // Verify device is PENDING
    const dbDevice1 = await prisma.registered_devices.findUnique({ where: { id: deviceId1 } });
    assert('Device status is PENDING', dbDevice1?.device_status === 'PENDING', String(dbDevice1?.device_status));
    assert('Device mode is SHARED_TERMINAL', dbDevice1?.device_mode === 'SHARED_TERMINAL', String(dbDevice1?.device_mode));

    // ================================================================
    // 4. Super Admin approves onboarding
    // ================================================================
    const approveRes = await reqJson('POST', `/api/super-admin/onboarding-requests/${inviteId}/approve`, {
      subscriptionPlan: 'PREMIUM',
      maxDevices: 2,
      trialDays: 7
    }, superTok);
    assert('POST /approve returns 200', approveRes.status === 200, JSON.stringify(approveRes.data));
    assert('Approve returns ok: true', approveRes.data?.ok === true, JSON.stringify(approveRes.data));
    assert('Approve returns otpPreview', typeof approveRes.data?.otpPreview === 'string' && approveRes.data.otpPreview.length === 6, JSON.stringify(approveRes.data));
    const otpPreview: string = approveRes.data.otpPreview;

    // Verify restaurant is APPROVED
    const dbRestaurant2 = await prisma.restaurants.findUnique({ where: { id: restaurantId } });
    assert('Restaurant approval_status is APPROVED', dbRestaurant2?.approval_status === 'APPROVED', String(dbRestaurant2?.approval_status));
    assert('Restaurant subscription_status is TRIAL', dbRestaurant2?.subscription_status === 'TRIAL', String(dbRestaurant2?.subscription_status));
    assert('Restaurant max_devices is 2', dbRestaurant2?.max_devices === 2, String(dbRestaurant2?.max_devices));

    // Verify invite is APPROVED
    const dbInvite2 = await prisma.restaurant_invites.findUnique({ where: { id: inviteId } });
    assert('Invite status is APPROVED', dbInvite2?.status === 'APPROVED', String(dbInvite2?.status));

    // Verify device is ACTIVE
    const dbDevice2 = await prisma.registered_devices.findUnique({ where: { id: deviceId1 } });
    assert('Device status is ACTIVE after approval', dbDevice2?.device_status === 'ACTIVE', String(dbDevice2?.device_status));

    // Verify owner has otp_hash set
    const ownerStaff2 = await prisma.staff.findFirst({ where: { restaurant_id: restaurantId, role: 'OWNER' } });
    assert('Owner otp_hash is set after approve', typeof ownerStaff2?.otp_hash === 'string' && ownerStaff2?.otp_hash.length > 0);
    assert('Owner otp_attempts is 0', ownerStaff2?.otp_attempts === 0, String(ownerStaff2?.otp_attempts));
    assert('Owner email_verified is still false', ownerStaff2?.is_email_verified === false, String(ownerStaff2?.is_email_verified));

    // ================================================================
    // 5. Owner login with OTP_REQUIRED, then OTP verification
    // ================================================================
    // First login without OTP -> 202 OTP_REQUIRED
    const loginNoOtp = await reqJson('POST', '/api/auth/login', {
      email: ownerEmail,
      password: ownerPassword
    });
    assert('Login without OTP returns 202', loginNoOtp.status === 202, JSON.stringify(loginNoOtp.data));
    assert('Login without OTP code is OTP_REQUIRED', loginNoOtp.data?.code === 'OTP_REQUIRED', JSON.stringify(loginNoOtp.data));

    // Login with correct OTP -> success
    const loginWithOtp = await reqJson('POST', '/api/auth/login', {
      email: ownerEmail,
      password: ownerPassword,
      otp: otpPreview
    });
    assert('Login with OTP returns 200', loginWithOtp.status === 200, JSON.stringify(loginWithOtp.data));
    assert('Login with OTP returns accessToken', typeof loginWithOtp.data?.tokens?.access_token === 'string', JSON.stringify(loginWithOtp.data));
    const ownerTok: string = loginWithOtp.data.tokens.access_token;

    // Verify email_verified is now true
    const ownerStaff3 = await prisma.staff.findFirst({ where: { restaurant_id: restaurantId, role: 'OWNER' } });
    assert('Owner email_verified is true after OTP', ownerStaff3?.is_email_verified === true, String(ownerStaff3?.is_email_verified));
    assert('Owner otp_hash is cleared', ownerStaff3?.otp_hash === null);
    assert('Owner otp_attempts is 0', ownerStaff3?.otp_attempts === 0);

    // ================================================================
    // 6. Second device login with fingerprint -> 202 DEVICE_PENDING_APPROVAL
    // ================================================================
    const deviceFp2 = createHash('sha256').update(`m011-device-2-${ts}`).digest('hex');
    const loginDevice2 = await reqJson('POST', '/api/auth/login', {
      email: ownerEmail,
      password: ownerPassword,
      device_fingerprint: deviceFp2,
      device_name: 'POS Terminal 2'
    });
    assert('Second device login returns 202', loginDevice2.status === 202, JSON.stringify(loginDevice2.data));
    assert('Second device status is DEVICE_PENDING_APPROVAL', loginDevice2.data?.status === 'DEVICE_PENDING_APPROVAL', JSON.stringify(loginDevice2.data));
    assert('Second device has pairingCode', typeof loginDevice2.data?.pairingCode === 'string', JSON.stringify(loginDevice2.data));
    const deviceId2: string = loginDevice2.data.deviceId;

    // Verify device is PENDING in DB
    const dbDevicePending = await prisma.registered_devices.findUnique({ where: { id: deviceId2 } });
    assert('Second device status is PENDING', dbDevicePending?.device_status === 'PENDING', String(dbDevicePending?.device_status));
    assert('Second device mode is PERSONAL_DEVICE', dbDevicePending?.device_mode === 'PERSONAL_DEVICE', String(dbDevicePending?.device_mode));
    assert('Second device user_id is owner', dbDevicePending?.user_id === ownerStaff3?.id, String(dbDevicePending?.user_id));

    // ================================================================
    // 7. Super Admin approves second device
    // ================================================================
    const approveDevice2 = await reqJson('POST', `/api/super-admin/devices/${deviceId2}/approve`, {}, superTok);
    assert('Approve device 2 returns 200', approveDevice2.status === 200, JSON.stringify(approveDevice2.data));
    assert('Approve device 2 ok: true', approveDevice2.data?.ok === true, JSON.stringify(approveDevice2.data));

    const dbDevice2Active = await prisma.registered_devices.findUnique({ where: { id: deviceId2 } });
    assert('Device 2 status is ACTIVE', dbDevice2Active?.device_status === 'ACTIVE', String(dbDevice2Active?.device_status));

    // ================================================================
    // 8. Third device blocked with 403 DEVICE_LIMIT_REACHED (maxDevices: 2)
    // ================================================================
    const deviceFp3 = createHash('sha256').update(`m011-device-3-${ts}`).digest('hex');
    const loginDevice3 = await reqJson('POST', '/api/auth/login', {
      email: ownerEmail,
      password: ownerPassword,
      device_fingerprint: deviceFp3,
      device_name: 'POS Terminal 3'
    });
    assert('Third device login returns 403', loginDevice3.status === 403, JSON.stringify(loginDevice3.data));
    assert('Third device code is DEVICE_LIMIT_REACHED', loginDevice3.data?.code === 'DEVICE_LIMIT_REACHED', JSON.stringify(loginDevice3.data));

    // ================================================================
    // 9. Revoke second device frees the seat
    // ================================================================
    const revokeDevice2 = await reqJson('POST', `/api/super-admin/devices/${deviceId2}/revoke`, {}, superTok);
    assert('Revoke device 2 returns 200', revokeDevice2.status === 200, JSON.stringify(revokeDevice2.data));
    assert('Revoke device 2 ok: true', revokeDevice2.data?.ok === true, JSON.stringify(revokeDevice2.data));

    const dbDevice2Revoked = await prisma.registered_devices.findUnique({ where: { id: deviceId2 } });
    assert('Device 2 status is REVOKED', dbDevice2Revoked?.device_status === 'REVOKED', String(dbDevice2Revoked?.device_status));

    // Now third device should be able to create PENDING (seat freed)
    const loginDevice3b = await reqJson('POST', '/api/auth/login', {
      email: ownerEmail,
      password: ownerPassword,
      device_fingerprint: deviceFp3,
      device_name: 'POS Terminal 3'
    });
    assert('Third device login after revoke returns 202', loginDevice3b.status === 202, JSON.stringify(loginDevice3b.data));
    assert('Third device status is DEVICE_PENDING_APPROVAL', loginDevice3b.data?.status === 'DEVICE_PENDING_APPROVAL', JSON.stringify(loginDevice3b.data));

    // ================================================================
    // 10. Pairing token + redeem-pairing activates PERSONAL_DEVICE
    // ================================================================
    // Generate pairing token as Super Admin (or owner)
    const pairingRes = await reqJson('POST', '/api/terminals/pairing-token', {}, ownerTok);
    assert('Pairing token returns 200', pairingRes.status === 200, JSON.stringify(pairingRes.data));
    assert('Pairing token present', typeof pairingRes.data?.pairingToken === 'string', JSON.stringify(pairingRes.data));
    const pairingToken: string = pairingRes.data.pairingToken;

    // Redeem pairing token with a new device fingerprint
    const deviceFp4 = createHash('sha256').update(`m011-device-4-${ts}`).digest('hex');
    const redeemRes = await reqJson('POST', '/api/terminals/redeem-pairing', {
      pairingToken,
      deviceFingerprint: deviceFp4,
      deviceName: 'POS Terminal 4',
      deviceType: 'DESKTOP'
    }, ownerTok);
    assert('Redeem pairing returns 200', redeemRes.status === 200, JSON.stringify(redeemRes.data));
    assert('Redeem ok: true', redeemRes.data?.ok === true, JSON.stringify(redeemRes.data));
    assert('Redeem returns deviceId', typeof redeemRes.data?.deviceId === 'string', JSON.stringify(redeemRes.data));
    assert('Redeem returns restaurantId', redeemRes.data?.restaurantId === restaurantId, JSON.stringify(redeemRes.data));
    assert('Redeem deviceMode is PERSONAL_DEVICE', redeemRes.data?.deviceMode === 'PERSONAL_DEVICE', JSON.stringify(redeemRes.data));

    const deviceId4: string = redeemRes.data.deviceId;

    // Verify device is ACTIVE and PERSONAL_DEVICE
    const dbDevice4 = await prisma.registered_devices.findUnique({ where: { id: deviceId4 } });
    assert('Device 4 status is ACTIVE', dbDevice4?.device_status === 'ACTIVE', String(dbDevice4?.device_status));
    assert('Device 4 mode is PERSONAL_DEVICE', dbDevice4?.device_mode === 'PERSONAL_DEVICE', String(dbDevice4?.device_mode));
    assert('Device 4 user_id is owner', dbDevice4?.user_id === ownerStaff3?.id, String(dbDevice4?.user_id));

    // ================================================================
    // 11. Setup PIN on the approved device
    // ================================================================
    const setupPinRes = await reqJson('POST', '/api/auth/setup-pin', {
      pin: '123456',
      deviceFingerprint: deviceFp4
    }, ownerTok);
    assert('Setup PIN returns 200', setupPinRes.status === 200, JSON.stringify(setupPinRes.data));
    assert('Setup PIN ok: true', setupPinRes.data?.ok === true, JSON.stringify(setupPinRes.data));

    // Verify hashed_pin is set on staff
    const ownerStaff4 = await prisma.staff.findFirst({ where: { restaurant_id: restaurantId, role: 'OWNER' } });
    assert('Owner hashed_pin is set', typeof ownerStaff4?.hashed_pin === 'string' && ownerStaff4?.hashed_pin.length > 0);

    // ================================================================
    // 12. Verify-pin succeeds on approved device
    // ================================================================
    const verifyPinOk = await reqJson('POST', '/api/auth/verify-pin', {
      pin: '123456',
      deviceFingerprint: deviceFp4
    }, ownerTok);
    assert('Verify-pin on approved device returns 200', verifyPinOk.status === 200, JSON.stringify(verifyPinOk.data));
    assert('Verify-pin success: true', verifyPinOk.data?.success === true, JSON.stringify(verifyPinOk.data));

    // ================================================================
    // 13. Verify-pin fails on unapproved/different device
    // ================================================================
    const deviceFp5 = createHash('sha256').update(`m011-device-5-${ts}`).digest('hex');
    const verifyPinBad = await reqJson('POST', '/api/auth/verify-pin', {
      pin: '123456',
      deviceFingerprint: deviceFp5
    }, ownerTok);
    assert('Verify-pin on unregistered device returns 403', verifyPinBad.status === 403, JSON.stringify(verifyPinBad.data));
    assert('Verify-pin code is DEVICE_NOT_ACTIVE', verifyPinBad.data?.code === 'DEVICE_NOT_ACTIVE', JSON.stringify(verifyPinBad.data));

    // ================================================================
    // 14. GET /api/auth/device-status polling
    // ================================================================
    const deviceStatusRes = await reqJson('GET', `/api/auth/device-status?deviceFingerprint=${deviceFp4}&restaurantId=${restaurantId}`);
    assert('Device status returns 200', deviceStatusRes.status === 200, JSON.stringify(deviceStatusRes.data));
    assert('Device status is ACTIVE', deviceStatusRes.data?.status === 'ACTIVE', JSON.stringify(deviceStatusRes.data));

  } finally {
    await cleanupRestaurants(createdRestaurants, createdUserEmails);
    await prisma.$disconnect();
  }

  console.log(`\nMISSION 011 RESULTS: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('UNCAUGHT TEST ERROR:', err);
  process.exit(1);
});
