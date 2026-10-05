import { PrismaClient } from '@prisma/client';

export type DeviceDetails = {
  fingerprint: string;
  name?: string;
};

/**
 * Trusted devices for tenant staff authentication.
 * Deliberately separate from registered_devices, which is a licensing/pairing
 * session model and must never grant PIN-authentication trust.
 *
 * Task 07b: `staff_devices` is now linked to `registered_devices` via `device_id`.
 * A revoked parent device (staff_devices) means the PIN-trust entry is also
 * invalid — the parent lifecycle governs both.
 */
export class StaffDeviceService {
  constructor(private readonly prisma: PrismaClient) {}

  static normalize(details: DeviceDetails | undefined): DeviceDetails | null {
    if (!details || typeof details.fingerprint !== 'string') return null;
    const fingerprint = details.fingerprint.trim();
    if (!/^[a-f0-9]{64}$/i.test(fingerprint)) return null;
    const name = typeof details.name === 'string' ? details.name.trim().slice(0, 100) : undefined;
    return { fingerprint, name: name || undefined };
  }

  async isTrusted(staffId: string, restaurantId: string, fingerprint: string): Promise<boolean> {
    const entry = await (this.prisma as any).staff_devices.findFirst({
      where: { staff_id: staffId, restaurant_id: restaurantId, device_fingerprint: fingerprint },
      include: {
        registered_devices: {
          select: { device_status: true }
        }
      }
    });
    if (!entry) return false;
    // If the parent device is REVOKED or PENDING, trust is revoked
    const status = entry.registered_devices?.device_status;
    if (status !== 'ACTIVE') return false;
    return true;
  }

  async trust(staffId: string, restaurantId: string, details: DeviceDetails): Promise<void> {
    // Task 07b: Check if there's a registered_devices row for this fingerprint
    // and link staff_devices to it. If the device is REVOKED, refuse enrollment.
    const registeredDevice = await (this.prisma as any).registered_devices.findFirst({
      where: {
        restaurant_id: restaurantId,
        device_fingerprint: details.fingerprint
      },
      select: { id: true, device_status: true }
    });

    if (registeredDevice && registeredDevice.device_status === 'REVOKED') {
      return; // Refuse to re-enroll a revoked device
    }

    const deviceId = registeredDevice?.id ?? null;
    const existing = await (this.prisma as any).staff_devices.findFirst({
      where: { staff_id: staffId, restaurant_id: restaurantId, device_fingerprint: details.fingerprint }
    });
    const now = new Date();
    if (existing) {
      await (this.prisma as any).staff_devices.update({
        where: { id: existing.id },
        data: { device_name: details.name, last_used_at: now }
      });
      return;
    }
    await (this.prisma as any).staff_devices.create({
      data: {
        staff_id: staffId,
        restaurant_id: restaurantId,
        device_fingerprint: details.fingerprint,
        device_name: details.name,
        device_id: deviceId,
        last_used_at: now
      }
    });
  }

  async touch(staffId: string, restaurantId: string, fingerprint: string): Promise<void> {
    await (this.prisma as any).staff_devices.updateMany({
      where: { staff_id: staffId, restaurant_id: restaurantId, device_fingerprint: fingerprint },
      data: { last_used_at: new Date() }
    });
  }

  async list(staffId: string, restaurantId: string) {
    return (this.prisma as any).staff_devices.findMany({
      where: { staff_id: staffId, restaurant_id: restaurantId },
      select: { id: true, device_name: true, last_used_at: true, created_at: true },
      orderBy: { last_used_at: 'desc' }
    });
  }

  async revoke(deviceId: string, staffId: string, restaurantId: string): Promise<boolean> {
    const result = await (this.prisma as any).staff_devices.deleteMany({
      where: { id: deviceId, staff_id: staffId, restaurant_id: restaurantId }
    });
    return result.count === 1;
  }
}
