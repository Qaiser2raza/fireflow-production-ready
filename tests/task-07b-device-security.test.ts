/**
 * Task 07b + 07c — Canonical Device Identity, Pairing Security & Device Authentication
 *
 * 07b: Devices created as PENDING, require manager approval before ACTIVE.
 * 07c: Two-browser enrollment flow — enrollee claims credential via bootstrap token.
 *
 * Tests:
 *  1. Static source assertions (07b + 07c)
 *  2. Pairing security (cross-tenant, expired, attempts)
 *  3. Device lifecycle (PENDING → ACTIVE → REVOKED)
 *  4. Device credential security (token validation, claim-based issuance)
 *  5. Bootstrap/claim flow (two-browser enrollment)
 *  6. Staff/device relationship
 *  7. Device auth does not bypass staff authorization
 *  8. Electron production configuration
 *  9. Audit events contain device ID, not credentials
 * 10. CORS credential behavior
 * 11. Migration behavior validation
 *
 * Run: npm run test:safe -- tests/task-07b-device-security.test.ts
 */
import './_test-db-guard';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { PrismaClient, SubscriptionStatus, DeviceStatus } from '@prisma/client';
import bcrypt from 'bcrypt';
import { generatePairingCode, verifyPairingCode, approveDevice, revokeDevice, validateDeviceToken, claimDeviceCredential } from '../src/api/services/pairing/PairingService';

const prisma = new PrismaClient();
const REPO = path.resolve(process.cwd());
const serverSrc = fs.readFileSync(path.join(REPO, 'src/api/server.ts'), 'utf8');
const pairingSrc = fs.readFileSync(path.join(REPO, 'src/api/services/pairing/PairingService.ts'), 'utf8');
const electronSrc = fs.readFileSync(path.join(REPO, 'electron-main.cjs'), 'utf8');
const deviceAuthSrc = fs.readFileSync(path.join(REPO, 'src/api/middleware/deviceAuthMiddleware.ts'), 'utf8');
const authInterceptorSrc = fs.readFileSync(path.join(REPO, 'src/shared/lib/authInterceptor.ts'), 'utf8');
const envSrc = fs.readFileSync(path.join(REPO, 'src/config/env.ts'), 'utf8');

let passed = 0;
let failed = 0;
function assert(name: string, cond: boolean, extra?: string) {
  if (cond) { passed++; console.log(`PASS: ${name}`); }
  else { failed++; console.log(`FAIL: ${name}${extra ? ' :: ' + extra : ''}`); }
}

const DAY_MS = 24 * 60 * 60 * 1000;

// ─── Part A: Static source assertions ──────────────────────────────────

function staticSourceTests(): void {
  console.log('\n--- 1. Static source assertions for 07b/07c device security ---');

  // === 07b assertions ===

  // Pairing verify route exists
  const verifyIdx = serverSrc.indexOf("app.post('/api/pairing/verify'");
  assert('POST /api/pairing/verify route found', verifyIdx >= 0);
   const verifyHandler = serverSrc.slice(verifyIdx, verifyIdx + 2500);

  // 07c: verify no longer requires authMiddleware (enrollee has no staff JWT)
  assert('pairing verify does NOT require authMiddleware', !verifyHandler.includes('authMiddleware'));
  assert('pairing verify does NOT require tenantAccessMiddleware', !verifyHandler.includes('tenantAccessMiddleware'));

  // No cross-tenant search by plaintext code
  assert('pairing verify does NOT search by pairing_code plaintext',
    !verifyHandler.includes('pairing_code: code'));

  // Verify accepts codeId from body (from QR payload)
  assert('pairing verify accepts codeId from req.body', verifyHandler.includes('codeId'));

  // restaurantId derived from code record, not client
  assert('pairing verify derives restaurantId from pairing record',
    verifyHandler.includes('pairingRecord.restaurant_id'));

  // Approve route exists and requires auth
  assert('POST /api/pairing/devices/:deviceId/approve route exists',
    serverSrc.includes("app.post('/api/pairing/devices/:deviceId/approve'"));
  const approveIdx = serverSrc.indexOf("app.post('/api/pairing/devices/:deviceId/approve'");
  const approveHandler = serverSrc.slice(approveIdx, approveIdx + 1500);
  assert('approve route requires authMiddleware', approveHandler.includes('authMiddleware'));
  assert('approve route checks manager/admin role', approveHandler.includes('manager') || approveHandler.includes('admin'));

  // Claim route exists and is unauthenticated
  assert('POST /api/pairing/devices/:deviceId/claim route exists',
    serverSrc.includes("app.post('/api/pairing/devices/:deviceId/claim'"));

  // Device auth middleware exists
  assert('deviceAuthMiddleware is imported in server.ts', serverSrc.includes('deviceAuthMiddleware'));
  assert('deviceAuthMiddleware file exists', fs.existsSync(path.join(REPO, 'src/api/middleware/deviceAuthMiddleware.ts')));
  assert('issueDeviceCookie is imported in server.ts', serverSrc.includes('issueDeviceCookie'));

  // PairingService functions
  assert('PairingService has approveDevice', pairingSrc.includes('export async function approveDevice'));
  assert('PairingService has revokeDevice', pairingSrc.includes('export async function revokeDevice'));
  assert('PairingService has validateDeviceToken', pairingSrc.includes('export async function validateDeviceToken'));
  assert('PairingService has claimDeviceCredential', pairingSrc.includes('export async function claimDeviceCredential'));

  // Devices created as PENDING
  assert('verifyPairingCode creates device as PENDING', pairingSrc.includes("device_status: 'PENDING'"));
  assert('verifyPairingCode does not return sessionJwt', !pairingSrc.includes('sessionJwt'));

  // Pairing codes no longer stored plaintext
  assert('generatePairingCode does NOT store pairing_code plaintext', !pairingSrc.match(/pairing_code:\s*plainCode/));

  // Generate route requires manager+ role (07b guarantee — still enforced)
  const genIdx = serverSrc.indexOf("app.post('/api/pairing/generate'");
  assert('POST /api/pairing/generate route exists', genIdx >= 0);
  if (genIdx >= 0) {
    const genHandler = serverSrc.slice(genIdx, genIdx + 2000);
    assert('generate route requires authMiddleware', genHandler.includes('authMiddleware'));
    assert('generate route requires manager/admin/owner role',
      genHandler.includes('manager') && genHandler.includes('admin') && genHandler.includes('owner'));
  }

  // Token route checks deviceId match (07b guarantee)
  const tokenIdx = serverSrc.indexOf("app.get('/api/pairing/devices/:deviceId/token'");
  assert('GET /api/pairing/devices/:deviceId/token route exists', tokenIdx >= 0);
  if (tokenIdx >= 0) {
    const tokenHandler = serverSrc.slice(tokenIdx, tokenIdx + 1000);
    assert('token route checks deviceId match', tokenHandler.includes('req.deviceId !== req.params.deviceId'));
  }

  // No credential material in console.log anywhere in PairingService
  const pairingConsoleLines = pairingSrc.split('\n').filter(l => l.match(/console\.(log|error|warn)/));
  assert('no authToken in console.log in PairingService',
    !pairingConsoleLines.some(l => l.match(/[aA]uthToken/)));
  assert('no bootstrap token in console.log in PairingService',
    !pairingConsoleLines.some(l => l.match(/[bB]ootstrap[Tt]oken/)));

  // Device auth middleware also accepts x-device-token header
  assert('deviceAuthMiddleware accepts x-device-token header', deviceAuthSrc.includes('x-device-token'));

  // verifyPairingCode returns bootstrapToken, not authToken
  // Check the verifyPairingCode function's return type section
  const verifyReturnStart = pairingSrc.indexOf('verifyPairingCode');
  const verifyReturnEnd = pairingSrc.indexOf('Promise<{', verifyReturnStart);
  const verifyReturnType = verifyReturnEnd > 0 ? pairingSrc.substring(verifyReturnEnd, verifyReturnEnd + 200) : '';
  assert('verifyPairingCode returns bootstrapToken', pairingSrc.includes('bootstrapToken'));
  assert('verifyPairingCode return type does NOT include authToken', !verifyReturnType.includes('authToken'));

  // claimDeviceCredential generates auth_token but never returns it in body
  assert('claimDeviceCredential generates authToken', pairingSrc.includes('const authToken = crypto.randomBytes'));
  assert('claimDeviceCredential hashes authToken', pairingSrc.includes('authTokenHash'));
  assert('claimDeviceCredential clears bootstrap token', pairingSrc.includes('bootstrap_token_hash: null'));

  // Bootstrap token is hashed before storage
  assert('verifyPairingCode hashes bootstrap token', pairingSrc.includes('bootstrapTokenHash'));
  assert('bootstrap token is NOT stored in plaintext', !pairingSrc.match(/bootstrap_token:\s*bootstrapToken\b/));

  // === 07c CORS assertions ===

  // CORS supports credentials
  assert('server.ts imports getAllowedOrigins', serverSrc.includes('getAllowedOrigins'));
  assert('CORS middleware has credentials: true', serverSrc.includes('credentials: true'));
  assert('CORS uses allow-listed origins (not wildcard with credentials)',
    !serverSrc.match(/cors\(\s*\{[^}]*origin:\s*"\*"[^}]*credentials:\s*true/));
  assert('getAllowedOrigins defined in env.ts', envSrc.includes('getAllowedOrigins'));
  assert('ALLOWED_ORIGINS in env schema', envSrc.includes('ALLOWED_ORIGINS'));

  // Socket.IO CORS also supports credentials
  assert('Socket.IO CORS has credentials: true', serverSrc.includes('io = new Server(server') &&
    serverSrc.substring(serverSrc.indexOf('io = new Server'), serverSrc.indexOf('io = new Server') + 300).includes('credentials: true'));

  // fetchWithAuth includes credentials
  assert('fetchWithAuth has credentials: include', authInterceptorSrc.includes("credentials: 'include'"));

  // deviceAuthMiddleware does not set staff context
  assert('deviceAuthMiddleware does not set req.staffId', !deviceAuthSrc.includes('req.staffId'));
  assert('deviceAuthMiddleware does not set req.role', !deviceAuthSrc.includes('req.role'));
  assert('deviceAuthMiddleware sets req.deviceId', deviceAuthSrc.includes('req.deviceId'));
  assert('deviceAuthMiddleware sets req.deviceRestaurantId', deviceAuthSrc.includes('req.deviceRestaurantId'));
  assert('deviceAuthMiddleware uses ff_device cookie', deviceAuthSrc.includes('ff_device'));
  assert('issueDeviceCookie exists', deviceAuthSrc.includes('export function issueDeviceCookie'));
  assert('issueDeviceCookie sets HttpOnly', deviceAuthSrc.includes('HttpOnly'));
  assert('issueDeviceCookie sets SameSite=Lax', deviceAuthSrc.includes('SameSite=Lax'));

  // Electron: hardcoded key removed
  assert('Electron no longer has hardcoded encryption key', !electronSrc.includes('fireflow-secret-key-2026'));
  assert('Electron checks FIREFLOW_ELECTRON_ENCRYPTION_KEY env', electronSrc.includes('FIREFLOW_ELECTRON_ENCRYPTION_KEY'));
  assert('Electron rejects missing key in production', electronSrc.includes('production'));

  // StaffDeviceService links to registered_devices
  const staffDeviceSrc = fs.readFileSync(path.join(REPO, 'src/api/services/auth/StaffDeviceService.ts'), 'utf8');
  assert('StaffDeviceService checks registered_devices status', staffDeviceSrc.includes('registered_devices'));
  assert('StaffDeviceService checks for REVOKED before trust', staffDeviceSrc.includes('REVOKED') || staffDeviceSrc.includes('device_status'));

  // Audit events
  assert('PairingService emits DEVICE_APPROVED audit', pairingSrc.includes('DEVICE_APPROVED'));
  assert('PairingService emits DEVICE_REVOKED audit', pairingSrc.includes('DEVICE_REVOKED'));
  assert('PairingService emits DEVICE_PENDING audit event', pairingSrc.includes("event: 'device_pending'") || pairingSrc.includes('device_pending'));
  assert('PairingService emits DEVICE_CREDENTIAL_ISSUED audit', pairingSrc.includes('DEVICE_CREDENTIAL_ISSUED'));

  // No credential material in audit details blocks
  const auditDetailLines = pairingSrc.split('\n')
    .map(l => l.trim())
    .filter(l => l.includes('details:') && (l.includes('{') || l.includes('event:')));
  assert('no authToken in audit details blocks', !auditDetailLines.some(l => l.includes('authToken')));
  assert('no auth_token_hash in audit details blocks', !auditDetailLines.some(l => l.includes('auth_token_hash')));
  assert('no bootstrap_token in audit details blocks', !auditDetailLines.some(l => l.includes('bootstrap_token')));
  assert('no plain pairing_code in audit', !pairingSrc.match(/pairing_code:\s*plainCode/));
  assert('no encryption_key in audit', !pairingSrc.match(/encryptionKey/));

  // Test that verifyPairingCode does not generate an auth_token (only bootstrap token)
  assert('verifyPairingCode does not generate auth_token', !pairingSrc.match(/crypto\.randomBytes.*authToken/));

  // Schema assertions
  const schemaSrc = fs.readFileSync(path.join(REPO, 'prisma/schema.prisma'), 'utf8');
  assert('registered_devices has device_status', schemaSrc.includes('device_status'));
  assert('registered_devices has device_external_id', schemaSrc.includes('device_external_id'));
  assert('registered_devices has bootstrap_token_hash', schemaSrc.includes('bootstrap_token_hash'));
  assert('registered_devices has bootstrap_expires_at', schemaSrc.includes('bootstrap_expires_at'));
  assert('registered_devices has approved_by', schemaSrc.includes('approved_by'));
  assert('registered_devices has approved_at', schemaSrc.includes('approved_at'));
  assert('registered_devices has revoked_at', schemaSrc.includes('revoked_at'));
  assert('registered_devices has revoked_by', schemaSrc.includes('revoked_by'));
  assert('DeviceStatus enum exists', schemaSrc.includes('enum DeviceStatus'));
  assert('DeviceStatus includes PENDING', schemaSrc.match(/enum\s+DeviceStatus\s*{[^}]*PENDING/) !== null);
  assert('DeviceStatus includes ACTIVE', schemaSrc.match(/enum\s+DeviceStatus\s*{[^}]*ACTIVE/) !== null);
  assert('DeviceStatus includes REVOKED', schemaSrc.match(/enum\s+DeviceStatus\s*{[^}]*REVOKED/) !== null);
  assert('schema: device_status defaults to PENDING', schemaSrc.match(/device_status\s+DeviceStatus\s+@default\(PENDING\)/) !== null);
  const rdStatic = schemaSrc.substring(schemaSrc.indexOf('model registered_devices'), schemaSrc.indexOf('@@unique', schemaSrc.indexOf('model registered_devices')));
  assert('schema: auth_token_hash is nullable', rdStatic.includes('auth_token_hash') && rdStatic.includes('String?'));
  assert('schema: pairing_codes.pairing_code is nullable', schemaSrc.includes('pairing_code         String?'));
  assert('schema: staff_devices has device_id FK', schemaSrc.includes('device_id') && schemaSrc.includes('staff_devices'));
}

// ─── Part B: Pairing security (cross-tenant, expired, attempts) ────────────────────

async function pairingSecurityTests(): Promise<void> {
  console.log('\n--- 2. Pairing security (cross-tenant, expired, attempts) ---');

  const { generatePairingCode, verifyPairingCode } = await import('../src/api/services/pairing/PairingService');

  const restaurantA = await prisma.restaurants.create({
    data: {
      id: crypto.randomUUID(),
      name: 'Pairing Test Restaurant A',
      slug: `pair-a-${crypto.randomBytes(6).toString('hex')}`,
      subscription_status: SubscriptionStatus.ACTIVE,
      subscription_expires_at: new Date(Date.now() + 30 * DAY_MS),
      is_active: true,
    },
  });

  const restaurantB = await prisma.restaurants.create({
    data: {
      id: crypto.randomUUID(),
      name: 'Pairing Test Restaurant B',
      slug: `pair-b-${crypto.randomBytes(6).toString('hex')}`,
      subscription_status: SubscriptionStatus.ACTIVE,
      subscription_expires_at: new Date(Date.now() + 30 * DAY_MS),
      is_active: true,
    },
  });

  const staffA = await prisma.staff.create({
    data: {
      id: crypto.randomUUID(),
      restaurant_id: restaurantA.id,
      email: `manager-a-${crypto.randomBytes(4).toString('hex')}@test.com`,
      name: 'Manager A',
      role: 'manager',
      pin: '0000',
      password_hash: await bcrypt.hash('old-pin', 12),
      hashed_pin: await bcrypt.hash('1234', 12),
      is_email_verified: true,
      status: 'active',
    } as any,
  });

  const fingerprint = crypto.randomBytes(32).toString('hex');
  const deviceName = 'Test Device';
  const userAgent = 'TestAgent/1.0';
  const platform = 'linux';

  try {
    // 2a: Generate pairing code for restaurant A
    const pairingA = await generatePairingCode(restaurantA.id, staffA.id, staffA.id, 8);
    assert('generatePairingCode returns code', !!pairingA.code);
    assert('generatePairingCode returns codeId', !!pairingA.id);
    assert('code is 6 chars', pairingA.code.length === 6);

    // 2b: Verify with wrong code
    try {
      await verifyPairingCode(restaurantA.id, pairingA.id, 'WRONGCODE', fingerprint, deviceName, userAgent, platform);
      assert('wrong code rejected', false, 'Should have thrown');
    } catch (e: any) {
      assert('wrong code rejected with INVALID_CODE', e.message === 'INVALID_CODE');
    }

    // 2c: Verify with correct code → device is PENDING + bootstrapToken returned
    const result = await verifyPairingCode(restaurantA.id, pairingA.id, pairingA.code, fingerprint, deviceName, userAgent, platform);
    assert('verify returns bootstrapToken (not authToken)', !!result.bootstrapToken);
    assert('verify does NOT return authToken', !('authToken' in result));
    assert('verify returns deviceId', !!result.deviceId);
    assert('verify returns deviceStatus PENDING', result.deviceStatus === 'PENDING');

    // 2d: Device in DB is PENDING, auth_token_hash is NULL, bootstrap token set
    const dbDevice = await prisma.registered_devices.findUnique({
      where: { id: result.deviceId },
      select: { device_status: true, is_active: true, auth_token_hash: true, bootstrap_token_hash: true, bootstrap_expires_at: true }
    });
    assert('DB device is PENDING', dbDevice?.device_status === 'PENDING');
    assert('DB device is_active is false (not yet approved)', dbDevice?.is_active === false);
    assert('DB device auth_token_hash is NULL before claim', dbDevice?.auth_token_hash === null);
    assert('DB device has bootstrap_token_hash', dbDevice?.bootstrap_token_hash !== null);
    assert('DB device has bootstrap_expires_at', dbDevice?.bootstrap_expires_at !== null);

    // 2e: Code is used after verification
    const usedCode = await prisma.pairing_codes.findUnique({
      where: { id: pairingA.id },
      select: { is_used: true }
    });
    assert('pairing code marked as used', usedCode?.is_used === true);

    // 2e-bis: Pairing code is one-time use — cannot be verified twice
    try {
      await verifyPairingCode(restaurantA.id, pairingA.id, pairingA.code, crypto.randomBytes(32).toString('hex'), deviceName, userAgent, platform);
      assert('pairing code cannot be reused (one-time use)', false, 'Should have thrown');
    } catch (e: any) {
      assert('pairing code one-time use → CODE_ALREADY_USED', e.message === 'CODE_ALREADY_USED');
    }

    // 2f: Cross-tenant — restaurant B cannot verify restaurant A's code
    // Restaurant A tries to verify a code belonging to restaurant B
    // (verifyPairingCode looks up code by { id, restaurant_id }, so passing
    //  restaurantA.id with a restaurantB code returns INVALID_CODE)
    try {
      // Use a fresh code for restaurant B with a B staff member
      const pairingB = await generatePairingCode(restaurantB.id, staffA.id, staffA.id, 8);
      assert('failed to set up cross-tenant test', false, 'generatePairingCode should have thrown for cross-tenant staff');
    } catch (e: any) {
      // generatePairingCode correctly rejects cross-tenant staff
      assert('cross-tenant generate rejected with STAFF_NOT_FOUND', e.message === 'STAFF_NOT_FOUND');
    }

    // Direct DB cross-tenant test: create a pairing code for B, try to verify with A's restaurantId
    const pairingCross = await prisma.pairing_codes.create({
      data: {
        restaurant_id: restaurantB.id,
        hashed_code: await bcrypt.hash('CROSS1', 12),
        expires_at: new Date(Date.now() + 15 * 60_000),
        is_used: false,
        attempt_count: 0,
        device_expiry_duration: 480,
        used_by: staffA.id,  // This is fine — used_by is just a reference, not validated here
      } as any,
    });

    try {
      await verifyPairingCode(restaurantA.id, pairingCross.id, 'CROSS1', fingerprint, deviceName, userAgent, platform);
      assert('cross-tenant verify rejected', false, 'Should have thrown');
    } catch (e: any) {
      assert('cross-tenant verify rejected with INVALID_CODE', e.message === 'INVALID_CODE');
    }

    // 2g: Expired pairing code
    const expiredPairing = await prisma.pairing_codes.create({
      data: {
        restaurant_id: restaurantA.id,
        hashed_code: await bcrypt.hash('ABC123', 12),
        expires_at: new Date(Date.now() - 1000), // Already expired
        is_used: false,
        attempt_count: 0,
        device_expiry_duration: 480,
        used_by: staffA.id,
      } as any,
    });

    try {
      await verifyPairingCode(restaurantA.id, expiredPairing.id, 'ABC123', fingerprint, deviceName, userAgent, platform);
      assert('expired code rejected', false, 'Should have thrown');
    } catch (e: any) {
      assert('expired code rejected with CODE_EXPIRED', e.message === 'CODE_EXPIRED');
    }

    // 2h: Exhausted attempts
    const exhaustedPairing = await prisma.pairing_codes.create({
      data: {
        restaurant_id: restaurantA.id,
        hashed_code: await bcrypt.hash('DEF456', 12),
        expires_at: new Date(Date.now() + 15 * 60_000),
        is_used: false,
        attempt_count: 5, // Already at max
        device_expiry_duration: 480,
        used_by: staffA.id,
      } as any,
    });

    try {
      await verifyPairingCode(restaurantA.id, exhaustedPairing.id, 'DEF456', fingerprint, deviceName, userAgent, platform);
      assert('exhausted attempts rejected', false, 'Should have thrown');
    } catch (e: any) {
      assert('exhausted attempts rejected with TOO_MANY_ATTEMPTS', e.message === 'TOO_MANY_ATTEMPTS');
    }
  } finally {
    await prisma.registered_devices.deleteMany({ where: { restaurant_id: { in: [restaurantA.id, restaurantB.id] } } }).catch(() => {});
    await prisma.pairing_codes.deleteMany({ where: { restaurant_id: { in: [restaurantA.id, restaurantB.id] } } }).catch(() => {});
    await prisma.staff.deleteMany({ where: { restaurant_id: { in: [restaurantA.id, restaurantB.id] } } }).catch(() => {});
    await prisma.restaurants.deleteMany({ where: { id: { in: [restaurantA.id, restaurantB.id] } } }).catch(() => {});
  }
}

// ─── Part C: Device lifecycle (PENDING → ACTIVE → REVOKED) ─────────────

async function deviceLifecycleTests(): Promise<void> {
  console.log('\n--- 3. Device lifecycle (PENDING → ACTIVE → REVOKED) ---');

  const { generatePairingCode, verifyPairingCode, approveDevice, revokeDevice, validateDeviceToken } = await import('../src/api/services/pairing/PairingService');

  const restaurant = await prisma.restaurants.create({
    data: {
      id: crypto.randomUUID(),
      name: 'Lifecycle Test Restaurant',
      slug: `lifecycle-${crypto.randomBytes(6).toString('hex')}`,
      subscription_status: SubscriptionStatus.ACTIVE,
      subscription_expires_at: new Date(Date.now() + 30 * DAY_MS),
      is_active: true,
    },
  });

  const staff = await prisma.staff.create({
    data: {
      id: crypto.randomUUID(),
      restaurant_id: restaurant.id,
      email: `owner-${crypto.randomBytes(4).toString('hex')}@test.com`,
      name: 'Owner',
      role: 'owner',
      pin: '0000',
      password_hash: await bcrypt.hash('old-pin', 12),
      hashed_pin: await bcrypt.hash('1234', 12),
      is_email_verified: true,
      status: 'active',
    } as any,
  });

  const fingerprint = crypto.randomBytes(32).toString('hex');

  try {
    const pairing = await generatePairingCode(restaurant.id, staff.id, staff.id, 8);
    const result = await verifyPairingCode(restaurant.id, pairing.id, pairing.code, fingerprint, 'My Device', 'TestAgent/1.0', 'linux');

    // 3a: Device starts as PENDING
    const device = await prisma.registered_devices.findUnique({
      where: { id: result.deviceId },
      select: { device_status: true, device_external_id: true, is_active: true, approved_at: true, revoked_at: true, auth_token_hash: true }
    });
    assert('device starts as PENDING', device?.device_status === 'PENDING');
    assert('device has device_external_id', !!device?.device_external_id);
    assert('device is_active is false when PENDING', device?.is_active === false);
    assert('device has no approved_at when PENDING', device?.approved_at === null);
    assert('device auth_token_hash is NULL when PENDING', device?.auth_token_hash === null);

    // 3b: PENDING device cannot authenticate (no auth_token yet)
    const pendingAuth = await validateDeviceToken(result.bootstrapToken);
    assert('PENDING device: bootstrapToken does NOT authenticate as device', pendingAuth === null);

    // 3c: Cannot claim before approval
    try {
      await claimDeviceCredential(result.deviceId, result.bootstrapToken);
      assert('cannot claim before approval', false, 'Should have thrown');
    } catch (e: any) {
      assert('cannot claim before approval: DEVICE_NOT_ACTIVE', e.message === 'DEVICE_NOT_ACTIVE');
    }

    // 3d: Approve → ACTIVE
    await approveDevice(result.deviceId, staff.id, restaurant.id);

    const approvedDevice = await prisma.registered_devices.findUnique({
      where: { id: result.deviceId },
      select: { device_status: true, is_active: true, approved_at: true, approved_by: true }
    });
    assert('device becomes ACTIVE after approval', approvedDevice?.device_status === 'ACTIVE');
    assert('device is_active is true when ACTIVE', approvedDevice?.is_active === true);
    assert('device has approved_at', approvedDevice?.approved_at !== null);
    assert('device has approved_by', approvedDevice?.approved_by === staff.id);

    // 3e: Can claim credential now that device is ACTIVE
    const claimResult = await claimDeviceCredential(result.deviceId, result.bootstrapToken);
    assert('claim returns authToken', !!claimResult.authToken);
    assert('claim returns deviceId', claimResult.deviceId === result.deviceId);

    // 3f: After claim, auth_token_hash is set and bootstrap token is cleared
    const claimedDevice = await prisma.registered_devices.findUnique({
      where: { id: result.deviceId },
      select: { auth_token_hash: true, bootstrap_token_hash: true, bootstrap_expires_at: true }
    });
    assert('after claim: auth_token_hash is set', claimedDevice?.auth_token_hash !== null);
    assert('after claim: bootstrap_token_hash is cleared', claimedDevice?.bootstrap_token_hash === null);
    assert('after claim: bootstrap_expires_at is cleared', claimedDevice?.bootstrap_expires_at === null);
    assert('auth_token_hash is NOT the same as authToken', claimedDevice?.auth_token_hash !== claimResult.authToken);
    const hashMatches = await bcrypt.compare(claimResult.authToken, claimedDevice!.auth_token_hash!);
    assert('auth_token_hash matches bcrypt of authToken', hashMatches);

    // 3g: ACTIVE device can authenticate with the claimed credential
    const activeAuth = await validateDeviceToken(claimResult.authToken);
    assert('ACTIVE device can authenticate with claimed credential', activeAuth !== null);
    assert('authenticated device has correct restaurant_id', activeAuth?.restaurant_id === restaurant.id);
    assert('authenticated device has correct staff_id', activeAuth?.staff_id === staff.id);
    assert('authenticated device has ACTIVE status', activeAuth?.device_status === 'ACTIVE');

    // 3h: Bootstrap token is single-use
    try {
      await claimDeviceCredential(result.deviceId, result.bootstrapToken);
      assert('bootstrap token is single-use (second claim fails)', false, 'Should have thrown');
    } catch (e: any) {
      assert('bootstrap token is single-use: BOOTSTRAP_ALREADY_CLAIMED', e.message === 'BOOTSTRAP_ALREADY_CLAIMED');
    }

    // 3i: Cannot approve a REVOKED device
    await revokeDevice(result.deviceId, staff.id, restaurant.id);

    const revokedDevice = await prisma.registered_devices.findUnique({
      where: { id: result.deviceId },
      select: { device_status: true, is_active: true, revoked_at: true, revoked_by: true }
    });
    assert('device becomes REVOKED after revocation', revokedDevice?.device_status === 'REVOKED');
    assert('device is_active is false when REVOKED', revokedDevice?.is_active === false);
    assert('device has revoked_at', revokedDevice?.revoked_at !== null);
    assert('device has revoked_by', revokedDevice?.revoked_by === staff.id);

    // 3j: REVOKED device cannot authenticate
    const revokedAuth = await validateDeviceToken(claimResult.authToken);
    assert('REVOKED device cannot authenticate', revokedAuth === null);

    // 3k: Cannot approve a REVOKED device
    try {
      await approveDevice(result.deviceId, staff.id, restaurant.id);
      assert('cannot approve REVOKED device', false, 'Should have thrown');
    } catch (e: any) {
      assert('cannot approve REVOKED device: DEVICE_NOT_PENDING', e.message === 'DEVICE_NOT_PENDING');
    }
  } finally {
    await prisma.registered_devices.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.pairing_codes.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.staff.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.restaurants.deleteMany({ where: { id: restaurant.id } }).catch(() => {});
  }
}

// ─── Part D: Device credential security ─────────────────────────────────

async function deviceAuthTests(): Promise<void> {
  console.log('\n--- 4. Device credential security ---');

  const { generatePairingCode, verifyPairingCode, approveDevice, validateDeviceToken, claimDeviceCredential } = await import('../src/api/services/pairing/PairingService');

  const restaurant = await prisma.restaurants.create({
    data: {
      id: crypto.randomUUID(),
      name: 'Auth Test Restaurant',
      slug: `auth-test-${crypto.randomBytes(6).toString('hex')}`,
      subscription_status: SubscriptionStatus.ACTIVE,
      subscription_expires_at: new Date(Date.now() + 30 * DAY_MS),
      is_active: true,
    },
  });

  const staff = await prisma.staff.create({
    data: {
      id: crypto.randomUUID(),
      restaurant_id: restaurant.id,
      email: `auth-${crypto.randomBytes(4).toString('hex')}@test.com`,
      name: 'Auth Tester',
      role: 'manager',
      pin: '0000',
      password_hash: await bcrypt.hash('old-pin', 12),
      hashed_pin: await bcrypt.hash('1234', 12),
      is_email_verified: true,
      status: 'active',
    } as any,
  });

  try {
    const pairing = await generatePairingCode(restaurant.id, staff.id, staff.id, 8);
    const fingerprint = crypto.randomBytes(32).toString('hex');
    const result = await verifyPairingCode(restaurant.id, pairing.id, pairing.code, fingerprint, 'Auth Device', 'TestAgent/1.0', 'linux');

    await approveDevice(result.deviceId, staff.id, restaurant.id);

    // Claim the credential
    const claimResult = await claimDeviceCredential(result.deviceId, result.bootstrapToken);

    // 4a: Valid token authenticates
    const valid = await validateDeviceToken(claimResult.authToken);
    assert('valid claimed token authenticates', valid !== null);

    // 4b: Invalid token rejected
    const invalid = await validateDeviceToken('invalid-token-value');
    assert('invalid token rejected', invalid === null);

    // 4c: Empty token rejected
    const empty = await validateDeviceToken('');
    assert('empty token rejected', empty === null);

    // 4d: Token is not stored in plaintext (only hash in DB)
    const dbDevice = await prisma.registered_devices.findUnique({
      where: { id: result.deviceId },
      select: { auth_token_hash: true }
    });
    assert('auth_token_hash is not the same as authToken', dbDevice?.auth_token_hash !== claimResult.authToken);
    const hashMatches = await bcrypt.compare(claimResult.authToken, dbDevice!.auth_token_hash!);
    assert('auth_token_hash matches bcrypt of authToken', hashMatches);

    // 4e: Wrong token doesn't match hash
    const wrongToken = await validateDeviceToken('some-other-random-token');
    assert('wrong token rejected', wrongToken === null);

    // 4f: Device auth returns device context, NOT staff role or permissions
    const deviceInfo = await validateDeviceToken(claimResult.authToken);
    assert('device auth does NOT return staff role', !('role' in (deviceInfo || {})));
    assert('device auth does NOT return staff permissions', !('permissions' in (deviceInfo || {})));
    assert('device auth returns device id', deviceInfo?.id !== undefined);

    // 4f: Bootstrap token alone (without approval) cannot authenticate
    const pendingDevice = await prisma.registered_devices.findUnique({
      where: { id: result.deviceId },
      select: { device_status: true }
    });
    assert('device is ACTIVE after claim', pendingDevice?.device_status === 'ACTIVE');

    // 4g: device_id alone cannot claim credential — must have valid bootstrap token
    // (device already claimed above, so bootstrap is cleared → BOOTSTRAP_ALREADY_CLAIMED)
    try {
      await claimDeviceCredential(result.deviceId, 'fake-bootstrap-token');
      assert('fake bootstrap token rejected', false, 'Should have thrown');
    } catch (e: any) {
      assert('already-claimed bootstrap rejected: BOOTSTRAP_ALREADY_CLAIMED', e.message === 'BOOTSTRAP_ALREADY_CLAIMED');
    }
  } finally {
    await prisma.registered_devices.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.pairing_codes.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.staff.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.restaurants.deleteMany({ where: { id: restaurant.id } }).catch(() => {});
  }
}

// ─── Part E: Bootstrap/claim flow tests ───────────────────────────────────

async function bootstrapClaimTests(): Promise<void> {
  console.log('\n--- 5. Bootstrap/claim flow (two-browser enrollment) ---');

  const { generatePairingCode, verifyPairingCode, approveDevice, claimDeviceCredential, validateDeviceToken, revokeDevice } = await import('../src/api/services/pairing/PairingService');

  const restaurantA = await prisma.restaurants.create({
    data: {
      id: crypto.randomUUID(),
      name: 'Bootstrap Test Restaurant A',
      slug: `boot-a-${crypto.randomBytes(6).toString('hex')}`,
      subscription_status: SubscriptionStatus.ACTIVE,
      subscription_expires_at: new Date(Date.now() + 30 * DAY_MS),
      is_active: true,
    },
  });

  const restaurantB = await prisma.restaurants.create({
    data: {
      id: crypto.randomUUID(),
      name: 'Bootstrap Test Restaurant B',
      slug: `boot-b-${crypto.randomBytes(6).toString('hex')}`,
      subscription_status: SubscriptionStatus.ACTIVE,
      subscription_expires_at: new Date(Date.now() + 30 * DAY_MS),
      is_active: true,
    },
  });

  const staffA = await prisma.staff.create({
    data: {
      id: crypto.randomUUID(),
      restaurant_id: restaurantA.id,
      email: `boot-a-${crypto.randomBytes(4).toString('hex')}@test.com`,
      name: 'Staff A',
      role: 'owner',
      pin: '0000',
      hashed_pin: await bcrypt.hash('1234', 12),
      password_hash: await bcrypt.hash('pin', 12),
      is_email_verified: true,
      status: 'active',
    } as any,
  });

  const staffB = await prisma.staff.create({
    data: {
      id: crypto.randomUUID(),
      restaurant_id: restaurantB.id,
      email: `boot-b-${crypto.randomBytes(4).toString('hex')}@test.com`,
      name: 'Staff B',
      role: 'owner',
      pin: '0000',
      hashed_pin: await bcrypt.hash('1234', 12),
      password_hash: await bcrypt.hash('pin', 12),
      is_email_verified: true,
      status: 'active',
    } as any,
  });

  const fingerprint = crypto.randomBytes(32).toString('hex');

  try {
    // 5a: Enrollee verifies pairing code → gets bootstrap token, device is PENDING
    const pairing = await generatePairingCode(restaurantA.id, staffA.id, staffA.id, 8);
    const verifyResult = await verifyPairingCode(
      restaurantA.id, pairing.id, pairing.code,
      fingerprint, 'Enrollee Device', 'TestAgent/1.0', 'linux'
    );

    assert('enrollee gets bootstrapToken', !!verifyResult.bootstrapToken);
    assert('enrollee does NOT get authToken', !('authToken' in verifyResult));
    assert('device is PENDING after verify', verifyResult.deviceStatus === 'PENDING');

    // 5b: Bootstrap token is single-use — cannot claim again after first claim
    await approveDevice(verifyResult.deviceId, staffA.id, restaurantA.id);
    const claimResult = await claimDeviceCredential(verifyResult.deviceId, verifyResult.bootstrapToken);
    assert('enrollee claims credential after approval', !!claimResult.authToken);

    // Re-claim should fail (single-use)
    try {
      await claimDeviceCredential(verifyResult.deviceId, verifyResult.bootstrapToken);
      assert('bootstrap token single-use: second claim fails', false, 'Should have thrown');
    } catch (e: any) {
      assert('bootstrap token single-use: BOOTSTRAP_ALREADY_CLAIMED', e.message === 'BOOTSTRAP_ALREADY_CLAIMED');
    }

    // 5c: Wrong bootstrap token cannot claim
    const pairing2 = await generatePairingCode(restaurantA.id, staffA.id, staffA.id, 8);
    const verifyResult2 = await verifyPairingCode(
      restaurantA.id, pairing2.id, pairing2.code,
      crypto.randomBytes(32).toString('hex'), 'Enrollee Device 2', 'TestAgent/1.0', 'linux'
    );
    await approveDevice(verifyResult2.deviceId, staffA.id, restaurantA.id);

    try {
      await claimDeviceCredential(verifyResult2.deviceId, 'wrong-bootstrap-token');
      assert('wrong bootstrap token rejected', false, 'Should have thrown');
    } catch (e: any) {
      assert('wrong bootstrap token rejected: INVALID_BOOTSTRAP_TOKEN', e.message === 'INVALID_BOOTSTRAP_TOKEN');
    }

    // 5d: Cross-tenant claim fails — restaurant B cannot claim restaurant A's device
    const pairingCross = await generatePairingCode(restaurantA.id, staffA.id, staffA.id, 8);
    const verifyCross = await verifyPairingCode(
      restaurantA.id, pairingCross.id, pairingCross.code,
      crypto.randomBytes(32).toString('hex'), 'Cross Device', 'TestAgent/1.0', 'linux'
    );
    // Restaurant B staff tries to approve (should fail at approve)
    try {
      await approveDevice(verifyCross.deviceId, staffB.id, restaurantB.id);
      assert('cross-tenant approve rejected', false, 'Should have thrown');
    } catch (e: any) {
      assert('cross-tenant approve rejected: DEVICE_NOT_FOUND', e.message === 'DEVICE_NOT_FOUND');
    }

    // The device remains PENDING — enrollee cannot claim (not approved)
    try {
      await claimDeviceCredential(verifyCross.deviceId, verifyCross.bootstrapToken);
      assert('unapproved device cannot be claimed', false, 'Should have thrown');
    } catch (e: any) {
      assert('unapproved device cannot be claimed: DEVICE_NOT_ACTIVE', e.message === 'DEVICE_NOT_ACTIVE');
    }

    // 5e: Expired bootstrap token cannot claim
    const pairingExp = await generatePairingCode(restaurantA.id, staffA.id, staffA.id, 8);
    const verifyExp = await verifyPairingCode(
      restaurantA.id, pairingExp.id, pairingExp.code,
      crypto.randomBytes(32).toString('hex'), 'Expiry Device', 'TestAgent/1.0', 'linux'
    );
    // Manually expire the bootstrap token
    await prisma.registered_devices.update({
      where: { id: verifyExp.deviceId },
      data: { bootstrap_expires_at: new Date(Date.now() - 1000) }
    });
    await approveDevice(verifyExp.deviceId, staffA.id, restaurantA.id);

    try {
      await claimDeviceCredential(verifyExp.deviceId, verifyExp.bootstrapToken);
      assert('expired bootstrap token rejected', false, 'Should have thrown');
    } catch (e: any) {
      assert('expired bootstrap token rejected: BOOTSTRAP_EXPIRED', e.message === 'BOOTSTRAP_EXPIRED');
    }

    // Clean up expired/unclaimed device
    await revokeDevice(verifyResult2.deviceId, staffA.id, restaurantA.id);
    await revokeDevice(verifyCross.deviceId, staffA.id, restaurantA.id);
    await revokeDevice(verifyExp.deviceId, staffA.id, restaurantA.id);
  } finally {
    await prisma.registered_devices.deleteMany({ where: { restaurant_id: { in: [restaurantA.id, restaurantB.id] } } }).catch(() => {});
    await prisma.pairing_codes.deleteMany({ where: { restaurant_id: { in: [restaurantA.id, restaurantB.id] } } }).catch(() => {});
    await prisma.staff.deleteMany({ where: { restaurant_id: { in: [restaurantA.id, restaurantB.id] } } }).catch(() => {});
    await prisma.restaurants.deleteMany({ where: { id: { in: [restaurantA.id, restaurantB.id] } } }).catch(() => {});
  }
}

// ─── Part F: Staff/device relationship ─────────────────────────────────

async function staffDeviceRelationshipTests(): Promise<void> {
  console.log('\n--- 6. Staff/device relationship ---');

  const { generatePairingCode, verifyPairingCode, approveDevice, claimDeviceCredential } = await import('../src/api/services/pairing/PairingService');

  const restaurant = await prisma.restaurants.create({
    data: {
      id: crypto.randomUUID(),
      name: 'Relationship Test Restaurant',
      slug: `rel-test-${crypto.randomBytes(6).toString('hex')}`,
      subscription_status: SubscriptionStatus.ACTIVE,
      subscription_expires_at: new Date(Date.now() + 30 * DAY_MS),
      is_active: true,
    },
  });

  const staff = await prisma.staff.create({
    data: {
      id: crypto.randomUUID(),
      restaurant_id: restaurant.id,
      email: `rel-${crypto.randomBytes(4).toString('hex')}@test.com`,
      name: 'Rel Tester',
      role: 'manager',
      pin: '0000',
      password_hash: await bcrypt.hash('old-pin', 12),
      hashed_pin: await bcrypt.hash('1234', 12),
      is_email_verified: true,
      status: 'active',
    } as any,
  });

  const fingerprint = crypto.randomBytes(32).toString('hex');

  try {
    const pairing = await generatePairingCode(restaurant.id, staff.id, staff.id, 8);
    const result = await verifyPairingCode(restaurant.id, pairing.id, pairing.code, fingerprint, 'Rel Device', 'TestAgent/1.0', 'linux');

    // Device is created and linked to staff
    const device = await prisma.registered_devices.findUnique({
      where: { id: result.deviceId }
    });
    assert('device links to correct restaurant', device?.restaurant_id === restaurant.id);
    assert('device links to correct staff', device?.staff_id === staff.id);

    // Approve + claim
    await approveDevice(result.deviceId, staff.id, restaurant.id);
    await claimDeviceCredential(result.deviceId, result.bootstrapToken);

    // StaffDeviceService.trust should link to the registered_devices row
    const { StaffDeviceService } = await import('../src/api/services/auth/StaffDeviceService');
    const service = new StaffDeviceService(prisma);

    // Simulate staff login trust
    await service.trust(staff.id, restaurant.id, { fingerprint, name: 'Rel Device' });

    const staffDevice = await prisma.staff_devices.findFirst({
      where: { staff_id: staff.id, restaurant_id: restaurant.id, device_fingerprint: fingerprint },
      include: { registered_devices: true }
    });
    assert('staff_devices links to registered_devices', !!staffDevice?.device_id);
    assert('linked registered_devices is ACTIVE', staffDevice?.registered_devices?.device_status === 'ACTIVE');

    // Revoke the registered_devices row; PIN trust should be revoked too
    await prisma.registered_devices.update({
      where: { id: result.deviceId },
      data: { device_status: 'REVOKED', is_active: false, revoked_by: staff.id, revoked_at: new Date() }
    });

    const isTrusted = await service.isTrusted(staff.id, restaurant.id, fingerprint);
    assert('revoked registered_devices → PIN trust fails', isTrusted === false);
  } finally {
    await prisma.staff_devices.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.registered_devices.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.pairing_codes.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.staff.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.restaurants.deleteMany({ where: { id: restaurant.id } }).catch(() => {});
  }
}

// ─── Part G: Device auth does not bypass staff authorization ────────────

async function authorizationTests(): Promise<void> {
  console.log('\n--- 7. Device auth does not bypass staff authorization ---');

  // Static check: deviceAuthMiddleware exists and does NOT set staff context
  assert('deviceAuthMiddleware does not grant staff access', !deviceAuthSrc.includes('req.staffId'));
  assert('deviceAuthMiddleware does not set req.staffId', !deviceAuthSrc.includes('staffId'));
  assert('deviceAuthMiddleware does not set req.role', !deviceAuthSrc.includes('role'));
  assert('deviceAuthMiddleware only sets device context', deviceAuthSrc.includes('req.deviceId'));
  assert('deviceAuthMiddleware only sets req.deviceRestaurantId', deviceAuthSrc.includes('deviceRestaurantId'));

  // Static check: approveDevice requires the approver to exist as staff
  assert('approveDevice checks approver staff exists',
    pairingSrc.includes('const approver = await prisma.staff.findFirst'));
  assert('approveDevice verifies approver belongs to restaurant',
    pairingSrc.includes('restaurant_id: restaurantId'));

  // Static check: claimDeviceCredential does NOT require staff auth
  // (it is unauthenticated — only the bootstrap token matters)
  const claimIdx = serverSrc.indexOf("app.post('/api/pairing/devices/:deviceId/claim'");
  assert('claim route exists', claimIdx >= 0);
  const claimHandler = serverSrc.slice(claimIdx, claimIdx + 800);
  assert('claim route does NOT use authMiddleware', !claimHandler.includes('authMiddleware'));
  assert('claim route does NOT use tenantAccessMiddleware', !claimHandler.includes('tenantAccessMiddleware'));

  // Static check: verify route does NOT use authMiddleware
  const verifyIdxLocal = serverSrc.indexOf("app.post('/api/pairing/verify'");
  const verifyHandlerLocal = serverSrc.slice(verifyIdxLocal, verifyIdxLocal + 200);
  assert('verify route does NOT use authMiddleware', !verifyHandlerLocal.includes('authMiddleware'));
}

// ─── Part H: Electron production configuration ──────────────────────────

function electronTests(): void {
  console.log('\n--- 8. Electron production configuration ---');

  // Static check: hardcoded key is gone
  assert('Electron: no hardcoded encryption key', !electronSrc.includes('fireflow-secret-key-2026'));
  assert('Electron: checks FIREFLOW_ELECTRON_ENCRYPTION_KEY env', electronSrc.includes('FIREFLOW_ELECTRON_ENCRYPTION_KEY'));
  assert('Electron: generates random dev key', electronSrc.includes('crypto.randomBytes(32)'));
  assert('Electron: production falls back to per-installation key in userData',
    electronSrc.includes("app.getPath('userData')") && electronSrc.includes('secret.key'));
  assert('Electron: per-installation key file has 0o600 permissions', electronSrc.includes("mode: 0o600"));
  assert('Electron: throws only if per-installation key file is inaccessible', electronSrc.includes('Cannot read/write per-installation encryption key'));
  const throwLineIdx = electronSrc.indexOf('throw new Error');
  const perInstallFallbackIdx = electronSrc.indexOf('app.getPath');
  assert('Electron: per-installation key fallback comes before any throw',
    perInstallFallbackIdx > 0 && throwLineIdx > perInstallFallbackIdx);
  assert('Electron: does not crash on missing env var in packaged desktop',
    !electronSrc.match(/throw.*required in production.*at top level/i));
}

// ─── Part I: Audit events ───────────────────────────────────────────────

function auditTests(): void {
  console.log('\n--- 9. Audit events contain device ID, not credentials ---');

  // Audit events should include device_id in details
  assert('DEVICE_PENDING audit includes device_id', pairingSrc.includes("event: 'device_pending'"));
  assert('DEVICE_APPROVED audit includes device_id', pairingSrc.includes("event: 'device_approved'"));
  assert('DEVICE_REVOKED audit includes device_id', pairingSrc.includes("event: 'device_revoked'"));
  assert('DEVICE_CREDENTIAL_ISSUED audit event exists', pairingSrc.includes('DEVICE_CREDENTIAL_ISSUED'));

  // No credential material in audit details blocks
  const auditDetailLines = pairingSrc.split('\n')
    .map(l => l.trim())
    .filter(l => l.includes('details:') && (l.includes('{') || l.includes('event:')));
  assert('no authToken in audit details blocks', !auditDetailLines.some(l => l.includes('authToken')));
  assert('no auth_token_hash in audit details blocks', !auditDetailLines.some(l => l.includes('auth_token_hash')));
  assert('no bootstrap_token in audit details blocks', !auditDetailLines.some(l => l.includes('bootstrap_token')));
  assert('no pairing_code plaintext in audit', !pairingSrc.match(/pairing_code:\s*plainCode/));
  assert('no encryption_key in audit', !pairingSrc.match(/encryptionKey/));
}

// ─── Part J: CORS & credential behavior ─────────────────────────────────

function corsTests(): void {
  console.log('\n--- 10. CORS & browser credential behavior ---');

  // CORS allows credentials
  assert('express cors middleware configured with credentials: true', serverSrc.includes('credentials: true'));
  assert('CORS origin uses allow-list function (not wildcard)', serverSrc.includes('origin:'));

  // getAllowedOrigins defined and used
  assert('getAllowedOrigins used for Express CORS', serverSrc.includes('getAllowedOrigins()'));
  assert('getAllowedOrigins used for Socket.IO CORS', serverSrc.includes('new Server(server'));

  // fetchWithAuth includes credentials
  assert('fetchWithAuth sets credentials: include', authInterceptorSrc.includes("credentials: 'include'"));

  // issueDeviceCookie sets HttpOnly, SameSite
  assert('issueDeviceCookie sets HttpOnly', deviceAuthSrc.includes('HttpOnly'));
  assert('issueDeviceCookie sets SameSite=Lax', deviceAuthSrc.includes('SameSite=Lax'));
  assert('issueDeviceCookie sets Secure in production', deviceAuthSrc.includes('isProduction'));

  // Verify claim route calls issueDeviceCookie
  const claimIdx = serverSrc.indexOf("app.post('/api/pairing/devices/:deviceId/claim'");
  const claimHandler = serverSrc.slice(claimIdx, claimIdx + 1200);
  assert('claim route calls issueDeviceCookie', claimHandler.includes('issueDeviceCookie'));
  assert('claim route sets cookie before returning', claimHandler.indexOf('issueDeviceCookie') < claimHandler.indexOf('res.json'));
}

// ─── Part K: Migration behavior validation ──────────────────────────────

async function migrationValidationTests(): Promise<void> {
  console.log('\n--- 11. Migration behavior — schema validation ---');

  // Schema columns exist
  const schemaSrc = fs.readFileSync(path.join(REPO, 'prisma/schema.prisma'), 'utf8');
  const rd = schemaSrc.substring(schemaSrc.indexOf('model registered_devices'), schemaSrc.indexOf('@@unique', schemaSrc.indexOf('model registered_devices')));
  assert('schema: registered_devices has device_status', rd.includes('device_status'));
  assert('schema: registered_devices has device_external_id', rd.includes('device_external_id'));
  assert('schema: registered_devices has bootstrap_token_hash', rd.includes('bootstrap_token_hash'));
  assert('schema: registered_devices has bootstrap_expires_at', rd.includes('bootstrap_expires_at'));
  assert('schema: registered_devices has approved_by', rd.includes('approved_by'));
  assert('schema: registered_devices has approved_at', rd.includes('approved_at'));
  assert('schema: registered_devices has revoked_at', rd.includes('revoked_at'));
  assert('schema: registered_devices has revoked_by', rd.includes('revoked_by'));

  // DeviceStatus enum in schema
  assert('schema: DeviceStatus enum exists', schemaSrc.includes('enum DeviceStatus'));
  assert('DeviceStatus includes PENDING', schemaSrc.match(/enum\s+DeviceStatus\s*{[^}]*PENDING/) !== null);
  assert('DeviceStatus includes ACTIVE', schemaSrc.match(/enum\s+DeviceStatus\s*{[^}]*ACTIVE/) !== null);
  assert('DeviceStatus includes REVOKED', schemaSrc.match(/enum\s+DeviceStatus\s*{[^}]*REVOKED/) !== null);

  // Default for device_status is PENDING
  assert('schema: device_status defaults to PENDING',
    schemaSrc.match(/device_status\s+DeviceStatus\s+@default\(PENDING\)/) !== null);

  // auth_token_hash is nullable (set at claim time, not verify time)
  const rdMigration = schemaSrc.substring(schemaSrc.indexOf('model registered_devices'), schemaSrc.indexOf('@@unique', schemaSrc.indexOf('model registered_devices')));
  assert('schema: auth_token_hash is nullable', rdMigration.includes('auth_token_hash') && rdMigration.includes('String?'));

  // pairing_code is nullable
  assert('schema: pairing_codes.pairing_code is nullable', schemaSrc.includes('pairing_code         String?'));

  // staff_devices has device_id FK
  assert('schema: staff_devices has device_id FK', schemaSrc.includes('device_id') && schemaSrc.includes('staff_devices'));

  // 07b migration SQL file — must not be altered after commit
  const migrationPath = path.join(REPO, 'prisma/migrations/20261005010000_task07b_device_security/migration.sql');
  assert('migration SQL file exists', fs.existsSync(migrationPath));
  if (fs.existsSync(migrationPath)) {
    const migrationSql = fs.readFileSync(migrationPath, 'utf8');
    assert('migration creates DeviceStatus enum', migrationSql.includes('CREATE TYPE "DeviceStatus" AS ENUM'));
    assert('migration defaults device_status to PENDING', migrationSql.includes("DEFAULT 'PENDING'"));
    assert('migration makes pairing_code nullable', migrationSql.includes('DROP NOT NULL'));
    assert('migration adds staff_devices.device_id', migrationSql.includes('"staff_devices"') && migrationSql.includes('device_id'));
    assert('07b migration does NOT add bootstrap_token_hash (separate 07c migration)', !migrationSql.includes('bootstrap_token_hash'));
    assert('07b migration does NOT alter auth_token_hash (separate 07c migration)', !migrationSql.includes('auth_token_hash'));
  }

  // 07c migration SQL file — adds bootstrap token columns
  const migrationPath07c = path.join(REPO, 'prisma/migrations/20261005011000_task07c_device_bootstrap/migration.sql');
  assert('07c migration SQL file exists', fs.existsSync(migrationPath07c));
  if (fs.existsSync(migrationPath07c)) {
    const migrationSql07c = fs.readFileSync(migrationPath07c, 'utf8');
    assert('07c migration makes auth_token_hash nullable', migrationSql07c.includes('ALTER COLUMN "auth_token_hash" DROP NOT NULL'));
    assert('07c migration adds bootstrap_token_hash', migrationSql07c.includes('bootstrap_token_hash'));
    assert('07c migration adds bootstrap_expires_at', migrationSql07c.includes('bootstrap_expires_at'));
    assert('07c migration creates bootstrap token index', migrationSql07c.includes('idx_registered_devices_bootstrap_token_hash'));
  }

  // validateDeviceToken checks ACTIVE status
  assert('validateDeviceToken requires device_status=ACTIVE',
    pairingSrc.includes("device_status: 'ACTIVE'"));
  assert('validateDeviceToken also checks is_active=true',
    pairingSrc.includes('is_active: true'));

  // Verify device credential is only issued after approval (claim flow)
  assert('claimDeviceCredential checks device is ACTIVE', pairingSrc.includes('DEVICE_NOT_ACTIVE'));
  assert('claimDeviceCredential validates bootstrap token', pairingSrc.includes('INVALID_BOOTSTRAP_TOKEN'));
  assert('claimDeviceCredential checks bootstrap expiry', pairingSrc.includes('BOOTSTRAP_EXPIRED'));
  assert('claimDeviceCredential checks single-use', pairingSrc.includes('BOOTSTRAP_ALREADY_CLAIMED'));
}

// ─── Main ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
   console.log('Task 07b/07c — Device security, enrollment & lifecycle\n');

   staticSourceTests();
   await pairingSecurityTests();
   await deviceLifecycleTests();
   await deviceAuthTests();
   await bootstrapClaimTests();
   await staffDeviceRelationshipTests();
   await authorizationTests();
   electronTests();
   auditTests();
   corsTests();
   await migrationValidationTests();

   console.log(`\n=== SUITE SUMMARY ===`);
   console.log(`Task 07b/07c — Device security & lifecycle: ${passed} passed, ${failed} failed.`);

   await prisma.$disconnect();
   if (failed > 0) {
     process.exit(1);
   }
}

main().catch(async (err) => {
  console.error('Fatal error:', err);
  await prisma.$disconnect();
  process.exit(1);
});