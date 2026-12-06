import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { prisma } from '../../shared/lib/prisma';
import { authMiddleware } from '../middleware/authMiddleware';
import { StaffDeviceService } from '../services/auth/StaffDeviceService';

export const TERMINAL_DEVICE_COOKIE = 'ff_device';
const TERMINAL_ADMIN_ROLES = new Set(['OWNER', 'MANAGER', 'ADMIN', 'SUPER_ADMIN']);
const staffDeviceService = new StaffDeviceService(prisma);

const router = Router();
router.use(authMiddleware);

// Public router for endpoints that do not require authentication
const publicRouter = Router();

function isTerminalAdmin(role: string | undefined): boolean {
  return TERMINAL_ADMIN_ROLES.has(String(role || '').toUpperCase());
}

async function fetchSafeStaffRoster(restaurantId: string) {
  return prisma.staff.findMany({
    where: {
      restaurant_id: restaurantId,
      status: 'active',
      email: { not: null },
      hashed_pin: { not: null },
    },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      image: true,
      must_change_pin: true,
      pin_expires_at: true,
    },
    orderBy: [{ role: 'asc' }, { name: 'asc' }],
  });
}

/**
 * GET /api/terminals/status
 * Returns whether the caller's SHA-256 terminal fingerprint is currently trusted
 * for `req.restaurantId`, plus safe roster metadata when trusted for PIN switching.
 */
router.get('/status', async (req: Request, res: Response) => {
  try {
    const restaurantId = req.restaurantId;
    if (!restaurantId) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const rawFp =
      (typeof req.query.device_fingerprint === 'string' && req.query.device_fingerprint) ||
      (typeof req.headers['x-device-fingerprint'] === 'string' && req.headers['x-device-fingerprint']) ||
      '';

    const { trusted, terminal } = await staffDeviceService.isTerminalTrusted(restaurantId, rawFp);
    const staffRoster = trusted ? await fetchSafeStaffRoster(restaurantId) : [];

    res.json({
      trusted,
      restaurant_id: restaurantId,
      terminal,
      staff_roster: staffRoster,
    });
  } catch (err: any) {
    console.error('[TERMINALS] GET /status error:', err.message);
    res.status(500).json({ error: 'Failed to check terminal status' });
  }
});

/**
 * GET /api/terminals
 * Lists all active and revoked terminals for `req.restaurantId`.
 */
router.get('/', async (req: Request, res: Response) => {
  try {
    if (!req.restaurantId || !req.staffId) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!isTerminalAdmin(req.role)) {
      return res.status(403).json({ error: 'Only owners or managers can view trusted terminals' });
    }

    const terminals = await staffDeviceService.listTerminals(req.restaurantId);
    res.json({ terminals });
  } catch (err: any) {
    console.error('[TERMINALS] GET / error:', err.message);
    res.status(500).json({ error: 'Failed to list terminals' });
  }
});

/**
 * POST /api/terminals/pairing-token
 * Owner/Manager or Super Admin generates a 15-min single-use device registration
 * token when activeCount < max_devices.
 */
router.post('/pairing-token', async (req: Request, res: Response) => {
  try {
    const restaurantId = req.restaurantId;
    const staffId = req.staffId;
    if (!restaurantId || !staffId) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!isTerminalAdmin(req.role)) {
      return res.status(403).json({ error: 'Only owners or managers can generate pairing tokens' });
    }

    const restaurant = await prisma.restaurants.findUnique({
      where: { id: restaurantId },
      select: { max_devices: true }
    });
    if (!restaurant) {
      return res.status(404).json({ error: 'Restaurant not found' });
    }

    const activeCount = await prisma.registered_devices.count({
      where: { restaurant_id: restaurantId, device_status: 'ACTIVE' }
    });
    if (activeCount >= restaurant.max_devices) {
      return res.status(403).json({ error: 'Device limit reached', code: 'DEVICE_LIMIT_REACHED' });
    }

    const rawToken = crypto.randomBytes(24).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    await prisma.registered_devices.create({
      data: {
        restaurant_id: restaurantId,
        staff_id: staffId,
        device_name: 'Pending Device',
        device_fingerprint: tokenHash,
        device_mode: 'SHARED_TERMINAL',
        device_status: 'PENDING',
        device_external_id: crypto.randomBytes(16).toString('hex'),
        expires_at: expiresAt,
        last_ip: req.ip || null
      }
    });

    res.json({
      pairingToken: rawToken,
      expiresAt: expiresAt.toISOString()
    });
  } catch (err: any) {
    console.error('[TERMINALS] POST /pairing-token error:', err.message);
    res.status(500).json({ error: 'Failed to generate pairing token' });
  }
});

/**
 * POST /api/terminals/trust
 * Explicitly trusts the current browser terminal for `req.restaurantId`.
 */
router.post('/trust', async (req: Request, res: Response) => {
  try {
    const restaurantId = req.restaurantId;
    const staffId = req.staffId;
    if (!restaurantId || !staffId) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!isTerminalAdmin(req.role)) {
      return res.status(403).json({ error: 'Only owners or managers can trust a terminal' });
    }

    const { device_fingerprint, device_name } = req.body || {};
    const normalized = StaffDeviceService.normalize({
      fingerprint: device_fingerprint,
      name: device_name,
    });

    if (!normalized) {
      return res.status(400).json({
        error: 'A valid 64-character SHA-256 device_fingerprint is required',
        code: 'INVALID_DEVICE_FINGERPRINT',
      });
    }

    const { terminal, rawToken } = await staffDeviceService.trustTerminal({
      restaurantId,
      trustedByStaffId: staffId,
      fingerprint: normalized.fingerprint,
      name: normalized.name || (typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 100) : undefined),
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    });

    await prisma.audit_logs.create({
      data: {
        restaurant_id: restaurantId,
        staff_id: staffId,
        action_type: 'TERMINAL_TRUSTED',
        entity_type: 'REGISTERED_DEVICE',
        entity_id: terminal.id,
        details: {
          device_name: terminal.device_name,
          device_fingerprint_prefix: terminal.device_fingerprint.slice(0, 12),
          ip_address: req.ip || null,
        },
        performed_by_role: req.role || null,
      },
    });

    res.cookie(TERMINAL_DEVICE_COOKIE, rawToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/api',
      maxAge: 365 * 24 * 60 * 60 * 1000,
    });

    const staffRoster = await fetchSafeStaffRoster(restaurantId);

    res.status(200).json({
      success: true,
      trusted: true,
      terminal,
      staff_roster: staffRoster,
    });
  } catch (err: any) {
    console.error('[TERMINALS] POST /trust error:', err.message);
    res.status(500).json({ error: 'Failed to trust terminal' });
  }
});

/**
 * DELETE /api/terminals/:terminalId
 * Revokes terminal trust within `req.restaurantId` only.
 */
router.delete('/:terminalId', async (req: Request, res: Response) => {
  try {
    const restaurantId = req.restaurantId;
    const staffId = req.staffId;
    const { terminalId } = req.params;
    if (!restaurantId || !staffId) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!isTerminalAdmin(req.role)) {
      return res.status(403).json({ error: 'Only owners or managers can revoke terminals' });
    }

    const revoked = await staffDeviceService.revokeTerminal(terminalId, restaurantId, staffId);
    if (!revoked) {
      return res.status(404).json({ error: 'Terminal not found' });
    }

    await prisma.audit_logs.create({
      data: {
        restaurant_id: restaurantId,
        staff_id: staffId,
        action_type: 'TERMINAL_REVOKED',
        entity_type: 'REGISTERED_DEVICE',
        entity_id: terminalId,
        details: {
          device_name: revoked.terminal.device_name,
          device_fingerprint_prefix: revoked.device_fingerprint.slice(0, 12),
          ip_address: req.ip || null,
        },
        performed_by_role: req.role || null,
      },
    });

    res.clearCookie(TERMINAL_DEVICE_COOKIE, { path: '/api' });

    res.json({
      success: true,
      revoked: true,
      terminal: revoked.terminal,
    });
  } catch (err: any) {
    console.error('[TERMINALS] DELETE /:terminalId error:', err.message);
    res.status(500).json({ error: 'Failed to revoke terminal' });
  }
});

/**
 * POST /api/terminals/redeem-pairing
 * Public: redeems a pairing token to activate a device.
 * Body: { pairingToken, deviceFingerprint, deviceName, deviceType }
 */
publicRouter.post('/redeem-pairing', async (req: Request, res: Response) => {
  try {
    const { pairingToken, deviceFingerprint, deviceName, deviceType } = req.body || {};
    if (!pairingToken || !deviceFingerprint || !deviceName) {
      return res.status(400).json({ error: 'pairingToken, deviceFingerprint, deviceName are required' });
    }

    const normalized = StaffDeviceService.normalize({ fingerprint: deviceFingerprint, name: deviceName });
    if (!normalized) {
      return res.status(400).json({
        error: 'A valid 64-character SHA-256 device_fingerprint is required',
        code: 'INVALID_DEVICE_FINGERPRINT',
      });
    }

    // Find the pending device created by pairing-token
    const tokenHash = StaffDeviceService.hashTerminalToken(pairingToken);
    const pendingDevice = await prisma.registered_devices.findFirst({
      where: {
        device_fingerprint: tokenHash,
        device_status: 'PENDING'
      },
      select: {
        id: true,
        restaurant_id: true,
        staff_id: true,
        device_status: true,
        expires_at: true
      }
    });

    if (!pendingDevice) {
      return res.status(404).json({ error: 'Pairing token not found or already used', code: 'PAIRING_TOKEN_NOT_FOUND' });
    }

    if (pendingDevice.expires_at && pendingDevice.expires_at < new Date()) {
      return res.status(410).json({ error: 'Pairing token has expired', code: 'PAIRING_TOKEN_EXPIRED' });
    }

    const restaurantId = pendingDevice.restaurant_id;

    // Check device quota
    const restaurant = await prisma.restaurants.findUnique({
      where: { id: restaurantId },
      select: { max_devices: true }
    });
    if (!restaurant) {
      return res.status(404).json({ error: 'Restaurant not found' });
    }

    const activeCount = await prisma.registered_devices.count({
      where: { restaurant_id: restaurantId, device_status: 'ACTIVE' }
    });
    if (activeCount >= restaurant.max_devices) {
      return res.status(403).json({ error: 'Device limit reached', code: 'DEVICE_LIMIT_REACHED' });
    }

    // Update device to ACTIVE
    const now = new Date();
    const updatedDevice = await prisma.registered_devices.update({
      where: { id: pendingDevice.id },
      data: {
        device_fingerprint: normalized.fingerprint,
        device_name: deviceName,
        device_type: deviceType,
        device_mode: 'PERSONAL_DEVICE',
        device_status: 'ACTIVE',
        user_id: pendingDevice.staff_id,
        last_ip: req.ip || null,
        last_seen_at: now,
        expires_at: null
      }
    });

    await prisma.audit_logs.create({
      data: {
        restaurant_id: restaurantId,
        staff_id: pendingDevice.staff_id,
        action_type: 'DEVICE_PAIRED',
        entity_type: 'REGISTERED_DEVICE',
        entity_id: updatedDevice.id,
        details: {
          device_name: deviceName,
          device_type: deviceType,
          device_fingerprint_prefix: normalized.fingerprint.slice(0, 12)
        },
        performed_by_role: 'OWNER'
      }
    });

    // Set ff_device cookie with the raw pairing token as the session marker
    res.cookie(TERMINAL_DEVICE_COOKIE, pairingToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/api',
      maxAge: 365 * 24 * 60 * 60 * 1000,
    });

    res.json({
      ok: true,
      deviceId: updatedDevice.id,
      restaurantId,
      deviceMode: 'PERSONAL_DEVICE'
    });
  } catch (err: any) {
    console.error('[TERMINALS] POST /redeem-pairing error:', err.message);
    res.status(500).json({ error: 'Failed to redeem pairing token' });
  }
});

export { publicRouter };
export default router;
