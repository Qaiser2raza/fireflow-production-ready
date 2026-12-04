import { Router, Request, Response } from 'express';
import { prisma } from '../../shared/lib/prisma';
import { authMiddleware } from '../middleware/authMiddleware';
import { StaffDeviceService } from '../services/auth/StaffDeviceService';

export const TERMINAL_DEVICE_COOKIE = 'ff_device';
const TERMINAL_ADMIN_ROLES = new Set(['OWNER', 'MANAGER', 'ADMIN', 'SUPER_ADMIN']);
const staffDeviceService = new StaffDeviceService(prisma);

const router = Router();
router.use(authMiddleware);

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

export default router;
