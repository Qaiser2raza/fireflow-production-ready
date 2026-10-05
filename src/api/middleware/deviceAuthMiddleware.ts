// src/api/middleware/deviceAuthMiddleware.ts
/**
 * Task 07b — Device Authentication Middleware
 *
 * Identifies the device via an opaque auth token stored in an httpOnly cookie
 * (`ff_device`). The token is validated (bcrypt compare) against
 * `registered_devices.auth_token_hash`. The device must be ACTIVE (not PENDING,
 * not REVOKED).
 *
 * This middleware identifies the device; it does NOT replace staff/user authentication.
 * Device auth answers "who is this device?" — staff auth (authMiddleware) answers
 * "who is the person using it?".
 *
 * Never logs the token or hash.
 */
import type { Request, Response, NextFunction } from 'express';
import { validateDeviceToken } from '../services/pairing/PairingService';
import { isProduction } from '../../config/env';

const DEVICE_COOKIE_NAME = 'ff_device';

function readDeviceCookie(req: Request): string | null {
  const header = req.headers.cookie;
  if (!header || typeof header !== 'string') return null;

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    if (name !== DEVICE_COOKIE_NAME) continue;
    const value = part.slice(separator + 1).trim();
    if (!value) return null;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

export async function deviceAuthMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const deviceToken = readDeviceCookie(req) || req.headers['x-device-token'] as string | undefined;

  if (!deviceToken) {
    res.status(401).json({ error: 'Device authentication required', code: 'DEVICE_AUTH_REQUIRED' });
    return;
  }

  const device = await validateDeviceToken(deviceToken);
  if (!device) {
    res.status(401).json({ error: 'Invalid or revoked device', code: 'DEVICE_AUTH_INVALID' });
    return;
  }

  req.deviceId = device.id;
  req.deviceRestaurantId = device.restaurant_id;
  req.deviceStaffId = device.staff_id;
  req.deviceStatus = device.device_status;

  next();
}

export function issueDeviceCookie(res: Response, deviceToken: string, deviceExpiresAt: Date): void {
  const options: string[] = [
    `Path=/`,
    `HttpOnly`,
    `SameSite=Lax`,
    `Expires=${deviceExpiresAt.toUTCString()}`,
  ];

  if (isProduction()) {
    options.push('Secure');
  }

  res.setHeader('Set-Cookie', `${DEVICE_COOKIE_NAME}=${encodeURIComponent(deviceToken)}; ${options.join('; ')}`);
}

declare global {
  namespace Express {
    interface Request {
      deviceId?: string;
      deviceRestaurantId?: string;
      deviceStaffId?: string;
      deviceStatus?: string;
    }
  }
}
