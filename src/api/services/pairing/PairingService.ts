// src/api/services/pairing/PairingService.ts
/**
 * Secure Device Pairing Service (Task 07b)
 * 
 * Responsibilities:
 * - Generate one-time pairing codes (bcrypt-hashed, never plaintext after fix)
 * - Verify codes with device fingerprint
 * - Register devices as PENDING (awaiting manager approval)
 * - Approve/revoke devices through the canonical lifecycle (PENDING → ACTIVE → REVOKED)
 * - Validate device auth tokens for device-authenticated requests
 * - Cleanup expired codes
 * 
 * Security approach (Task 07b):
 * - Codes are 6-char alphanumeric, hashed for DB storage, never stored plaintext
 * - Device fingerprint prevents code reuse across devices
 * - Rate limiting on verify endpoint (10/min per restaurant)
 * - One code = one use only
 * - Devices start as PENDING; require manager approval before ACTIVE
 * - auth_token_hash is a real credential validated by deviceAuthMiddleware
 * - Cross-tenant lookup is rejected — restaurant context is required
 */

import { prisma } from '../../../shared/lib/prisma';
import bcrypt from 'bcrypt';
import crypto from 'crypto';

const SALT_ROUNDS = 12;
const CODE_EXPIRY_MINUTES = 15; // Pairing code valid for 15 minutes
const MAX_VERIFY_ATTEMPTS = 5; // Lock after 5 failed attempts

/**
 * Generate a new pairing code for a restaurant
 * 
 * @param restaurantId - Restaurant requesting the code
 * @param generatedByStaffId - Manager generating the code
 * @param targetStaffId - Staff member who will scan this
 * @param durationHours - Session duration in hours
 */
export async function generatePairingCode(
  restaurantId: string,
  generatedByStaffId: string,
  targetStaffId: string,
  durationHours: number
): Promise<{ 
  code: string; 
  expiresAt: Date; 
  id: string;
  qr_payload: string;
  qr_expires_in: number;
  target_staff_name: string;
  session_duration_hours: number;
}> {
  // 1. Validate targetStaffId exists and belongs to restaurant
  const targetStaff = await prisma.staff.findFirst({
    where: { id: targetStaffId, restaurant_id: restaurantId }
  });
  if (!targetStaff) throw new Error('STAFF_NOT_FOUND');

  // Generate 6-char alphanumeric code
  const plainCode = crypto.randomBytes(4).toString('hex').substring(0, 6).toUpperCase();
  const hashedCode = await bcrypt.hash(plainCode, SALT_ROUNDS);

  const expiresAt = new Date();
  expiresAt.setMinutes(expiresAt.getMinutes() + CODE_EXPIRY_MINUTES);

  // 2. Create in transaction, storing duration in device_expiry_duration
  // and targetStaffId in used_by (as the intended user)
  // NOTE: only the bcrypt hash is stored; the plaintext code is returned to the caller once.
  const pairingCode = await prisma.$transaction(async (tx) => {
    return await (tx.pairing_codes).create({
      data: {
        restaurant_id: restaurantId,
        hashed_code: hashedCode,
        expires_at: expiresAt,
        device_expiry_duration: durationHours * 60, // Store in minutes for compatibility
        used_by: targetStaff.id, // Store target staff here
        is_used: false,
        attempt_count: 0
      }
    });
  });

  // Generate QR Payload
  const port = process.env.PORT || 3001;
  const timestamp = Math.floor(Date.now() / 1000);
  // QR payload carries the code ID, not the plaintext code.
  // The pairing code must be entered or scanned, then verified server-side.
  const qr_payload = `http://localhost:${port}/pair?codeId=${pairingCode.id}&restaurant=${restaurantId}&t=${timestamp}`;
  const qr_expires_in = CODE_EXPIRY_MINUTES * 60;

  // Audit: Log code generation
  await prisma.audit_logs.create({
    data: {
      restaurant_id: restaurantId,
      staff_id: generatedByStaffId,
      action_type: 'DEVICE_PAIR',
      entity_type: 'STAFF',
      details: {
        event: 'pairing_code_generated',
        code_id: pairingCode.id,
        target_staff_id: targetStaffId,
        duration_hours: durationHours
      }
    }
  });

  return {
    code: plainCode,
    expiresAt,
    id: pairingCode.id,
    qr_payload,
    qr_expires_in,
    target_staff_name: targetStaff.name,
    session_duration_hours: durationHours
  };
}


/**
 * Verify pairing code + device fingerprint, register device
 * 
 * @param restaurantId - Restaurant attempting to pair
 * @param codeId - Pairing code ID
 * @param providedCode - Plaintext code from user
 * @param deviceFingerprint - Hash of device identity
 * @param deviceName - User-friendly device name
 * @param userAgent - Device's user agent string
 * @param platform - OS platform (ios, android, linux, darwin, win32)
 * @returns session details including JWT
 */
export async function verifyPairingCode(
  restaurantId: string,
  codeId: string,
  providedCode: string,
  deviceFingerprint: string,
  deviceName: string,
  userAgent: string,
  platform: string
): Promise<{
    authToken: string;
    deviceId: string;
    deviceStatus: 'PENDING';
    staffId: string;
    staffName: string;
    staffRole: string;
    expiresAt: string;
  }> {
  // Fetch code record (with expiry + attempt check)
  const rawPairingCode = await prisma.pairing_codes.findFirst({
    where: { id: codeId, restaurant_id: restaurantId }
  });

  if (!rawPairingCode) {
    throw new Error('INVALID_CODE');
  }
  const pairingCode = rawPairingCode as any;

  // Check expiry
  if (new Date() > pairingCode.expires_at) {
    await prisma.pairing_codes.delete({ where: { id: codeId } });
    throw new Error('CODE_EXPIRED');
  }

  // Check already used
  if (pairingCode.is_used) {
    throw new Error('CODE_ALREADY_USED');
  }

  // Check attempt limit
  if (pairingCode.attempt_count >= MAX_VERIFY_ATTEMPTS) {
    await (prisma.pairing_codes as any).update({
      where: { id: codeId },
      data: { is_used: true } // Lock it
    });
    throw new Error('TOO_MANY_ATTEMPTS');
  }

  // NEW: Fingerprint locking (Fix 4)
  // If the code record already has a verified_fingerprint saved (from a previous attempt),
  // ensure the incoming fingerprint matches it.
  if (pairingCode.verified_fingerprint && pairingCode.verified_fingerprint !== deviceFingerprint) {
    throw new Error('INVALID_DEVICE');
  }

  // If no fingerprint is saved yet, save this one as the "sticky" identity for this code
  if (!pairingCode.verified_fingerprint) {
    await (prisma.pairing_codes as any).update({
      where: { id: codeId },
      data: { verified_fingerprint: deviceFingerprint }
    });
  }

  // Verify code (bcrypt compare)
  const codeMatches = await bcrypt.compare(providedCode, pairingCode.hashed_code);
  if (!codeMatches) {
    // Increment attempt counter
    await prisma.pairing_codes.update({
      where: { id: codeId },
      data: { attempt_count: { increment: 1 } }
    });
    throw new Error('INVALID_CODE');
  }

  // 1. Look up target staff member (stored in used_by)
  const targetStaffId = pairingCode.used_by;
  if (!targetStaffId) throw new Error('STAFF_NOT_FOUND');

  const targetStaff = await prisma.staff.findUnique({
    where: { id: targetStaffId }
  });
  if (!targetStaff) throw new Error('STAFF_NOT_FOUND');

  // 2. Register/Update device — created as PENDING, requires approval before ACTIVE
  // The auth_token_hash is a real credential, validated by deviceAuthMiddleware.
  // It is returned to the caller once; the client stores it in an httpOnly cookie.
  const authToken = crypto.randomBytes(32).toString('hex');
  const authTokenHash = await bcrypt.hash(authToken, SALT_ROUNDS);
  const deviceExternalId = crypto.randomUUID();

  // Calculate session expiry
  const durationMinutes = pairingCode.device_expiry_duration || (8 * 60); // Default 8h if 0
  const sessionExpiresAt = new Date();
  sessionExpiresAt.setMinutes(sessionExpiresAt.getMinutes() + durationMinutes);

  // Register device in transaction as PENDING (not ACTIVE)
  // Task 07b: A pairing code identifies a pending pairing request. It does not itself
  // become a permanent device credential. Approval is a separate step.
  const device = await prisma.$transaction(async (tx) => {
    // One-session-per-device enforcement: deactivate old PENDING/ACTIVE devices for this fingerprint
    await (tx.registered_devices as any).updateMany({
      where: {
        device_fingerprint: deviceFingerprint,
        restaurant_id: restaurantId,
        device_status: { in: ['PENDING', 'ACTIVE'] }
      },
      data: { device_status: 'REVOKED' }
    });

    // Mark code as used
    await (tx.pairing_codes as any).update({
      where: { id: codeId },
      data: { is_used: true }
    });

    // Upsert device — always PENDING until approved by a manager/owner
    const existing = await (tx.registered_devices as any).findFirst({
      where: {
        restaurant_id: restaurantId,
        staff_id: targetStaffId,
        device_fingerprint: deviceFingerprint
      }
    });

    const deviceData: any = {
      restaurant_id: restaurantId,
      staff_id: targetStaffId,
      device_name: deviceName,
      device_fingerprint: deviceFingerprint,
      user_agent: userAgent,
      platform: platform,
      auth_token_hash: authTokenHash,
      device_status: 'PENDING',
      is_active: false,
      device_external_id: deviceExternalId,
      pairing_code_id: codeId,
      expires_at: sessionExpiresAt,
      updated_at: new Date()
    };

    if (existing) {
      return await (tx.registered_devices as any).update({
        where: { id: existing.id },
        data: deviceData
      });
    } else {
      return await (tx.registered_devices as any).create({
        data: deviceData
      });
    }
  });

  // Audit: Log successful pairing (device is PENDING — not yet ACTIVE)
  await prisma.audit_logs.create({
    data: {
      restaurant_id: restaurantId,
      staff_id: targetStaffId,
      action_type: 'DEVICE_PAIR',
      entity_type: 'STAFF',
      entity_id: device.id,
      details: {
        event: 'device_pending',
        device_id: device.id,
        device_external_id: deviceExternalId,
        staff_name: targetStaff.name,
        expires_at: sessionExpiresAt
      }
    }
  });

  return {
    authToken,
    deviceId: device.id,
    deviceStatus: 'PENDING' as const,
    staffId: targetStaff.id,
    staffName: targetStaff.name,
    staffRole: targetStaff.role,
    expiresAt: sessionExpiresAt.toISOString()
  };
}

/**
 * Cleanup job: Delete expired pairing codes
 * Run every 5 minutes
 */
export async function cleanupExpiredCodes(): Promise<number> {
  const result = await prisma.pairing_codes.deleteMany({
    where: {
      expires_at: {
        lt: new Date()
      }
    }
  });

  if (result.count > 0) {
    console.log(`🧹 Cleaned up ${result.count} expired pairing codes`);
  }

  return result.count;
}

/**
 * List all paired devices for a staff member
 */
export async function listPairedDevices(
  restaurantId: string,
  staffId: string
): Promise<any[]> {
  return await prisma.registered_devices.findMany({
    where: {
      restaurant_id: restaurantId,
      staff_id: staffId,
      is_active: true
    },
    select: {
      id: true,
      device_name: true,
      platform: true,
      created_at: true,
      last_sync_at: true,
      expires_at: true,
      is_active: true,
      device_fingerprint: false // Never expose fingerprint to client
    } as any,
    orderBy: { last_sync_at: 'desc' }
  });
}

/**
 * Disable a device (revoke without deleting history)
 * Task 07b: sets device_status = REVOKED (permanent tombstone), not just is_active=false.
 */
export async function revokeDevice(
  deviceId: string,
  approverStaffId: string,
  restaurantId: string
): Promise<void> {
  const device = await prisma.registered_devices.findUnique({
    where: { id: deviceId },
    select: { id: true, staff_id: true, restaurant_id: true, device_status: true }
  });

  if (!device) {
    throw new Error('DEVICE_NOT_FOUND');
  }
  if (device.restaurant_id !== restaurantId) {
    throw new Error('DEVICE_NOT_FOUND');
  }

  if (device.device_status === 'REVOKED') {
    throw new Error('DEVICE_ALREADY_REVOKED');
  }

  await prisma.registered_devices.update({
    where: { id: deviceId },
    data: {
      device_status: 'REVOKED',
      is_active: false,
      revoked_at: new Date(),
      revoked_by: approverStaffId
    }
  });

  // Audit
  await prisma.audit_logs.create({
    data: {
      restaurant_id: restaurantId,
      staff_id: approverStaffId,
      action_type: 'DEVICE_REVOKED',
      entity_type: 'REGISTERED_DEVICE',
      entity_id: deviceId,
      details: { event: 'device_revoked' }
    }
  });
}

/**
 * Approve a PENDING device, transitioning it to ACTIVE.
 * Only a manager, admin, or owner of the restaurant may approve.
 * Task 07b: separates pairing (PENDING) from trust (ACTIVE).
 */
export async function approveDevice(
  deviceId: string,
  approverStaffId: string,
  restaurantId: string
): Promise<void> {
  const device = await prisma.registered_devices.findUnique({
    where: { id: deviceId },
    select: { id: true, restaurant_id: true, device_status: true, staff_id: true }
  });

  if (!device || device.restaurant_id !== restaurantId) {
    throw new Error('DEVICE_NOT_FOUND');
  }

  if (device.device_status !== 'PENDING') {
    throw new Error('DEVICE_NOT_PENDING');
  }

  // Verify approver exists and belongs to this restaurant
  const approver = await prisma.staff.findFirst({
    where: { id: approverStaffId, restaurant_id: restaurantId }
  });
  if (!approver) throw new Error('UNAUTHORIZED_APPROVER');

  await prisma.registered_devices.update({
    where: { id: deviceId },
    data: {
      device_status: 'ACTIVE',
      is_active: true,
      approved_by: approverStaffId,
      approved_at: new Date()
    }
  });

  // Audit
  await prisma.audit_logs.create({
    data: {
      restaurant_id: restaurantId,
      staff_id: approverStaffId,
      action_type: 'DEVICE_APPROVED',
      entity_type: 'REGISTERED_DEVICE',
      entity_id: deviceId,
      details: { event: 'device_approved' }
    }
  });
}

/**
 * Validate a device auth token against the stored bcrypt hash.
 * Returns the device record if valid, null if invalid.
 * Task 07b: turns auth_token_hash into a real credential.
 * Never logs the token or hash.
 */
export async function validateDeviceToken(
  authToken: string
): Promise<{ id: string; restaurant_id: string; staff_id: string; device_status: string } | null> {
  if (!authToken) return null;

  // Fetch all ACTIVE devices and find the one matching this token.
  // We cannot do an equality lookup on the bcrypt hash; we must compare
  // against candidate devices. findFirst returns only one record, so if
  // multiple devices are ACTIVE we must check each.
  const devices = await prisma.registered_devices.findMany({
    where: { is_active: true, device_status: 'ACTIVE' },
    select: {
      id: true,
      restaurant_id: true,
      staff_id: true,
      device_status: true,
      auth_token_hash: true
    }
  });

  for (const device of devices) {
    const valid = await bcrypt.compare(authToken, device.auth_token_hash);
    if (valid) {
      return {
        id: device.id,
        restaurant_id: device.restaurant_id,
        staff_id: device.staff_id,
        device_status: device.device_status
      };
    }
  }

  return null;
}

/**
 * Get a device by ID, scoped to restaurant.
 * Returns device metadata + status.
 */
export async function getPairedDevice(
  deviceId: string,
  restaurantId: string
): Promise<any | null> {
  return await prisma.registered_devices.findFirst({
    where: { id: deviceId, restaurant_id: restaurantId },
    select: {
      id: true,
      device_name: true,
      platform: true,
      device_status: true,
      is_active: true,
      created_at: true,
      updated_at: true,
      expires_at: true,
      approved_at: true,
      revoked_at: true,
      staff: { select: { id: true, name: true, email: true } }
    }
  });
}
