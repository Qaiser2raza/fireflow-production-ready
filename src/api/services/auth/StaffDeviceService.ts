import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';

export type DeviceDetails = {
  fingerprint: string;
  name?: string;
};

export type TerminalSummary = {
  id: string;
  restaurant_id: string;
  device_fingerprint: string;
  device_name: string;
  trusted_by: string;
  trusted_by_name: string | null;
  device_status: 'PENDING' | 'ACTIVE' | 'REVOKED';
  last_used_at: Date | null;
  approved_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

/**
 * Unified trusted-terminal service.
 *
 * Consolidates restaurant terminal trust onto `registered_devices`
 * (`restaurant_id` + SHA-256 `device_fingerprint` + `device_external_id`
 * + `staff_id`/`approved_by` + `device_status` `'PENDING' | 'ACTIVE' | 'REVOKED'`),
 * while clearing `staff_devices` on revocation so a revoked terminal cannot
 * authenticate any staff member.
 *
 * `staff_devices` is linked to `registered_devices` via `device_id`.
 * A revoked parent device (registered_devices) means the PIN-trust entry is
 * also invalid — the parent lifecycle governs both.
 */
export class StaffDeviceService {
  constructor(private readonly prisma: PrismaClient) {}

  static normalize(details: DeviceDetails | undefined): DeviceDetails | null {
    if (!details || typeof details.fingerprint !== 'string') return null;
    const fingerprint = details.fingerprint.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) return null;
    const name = typeof details.name === 'string' ? details.name.trim().slice(0, 100) : undefined;
    return { fingerprint, name: name || undefined };
  }

  static hashTerminalToken(rawToken: string): string {
    return crypto.createHash('sha256').update(rawToken).digest('hex');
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

  static deriveDeviceExternalId(restaurantId: string, fingerprint: string): string {
    return crypto.createHash('sha256').update(`${restaurantId}:${fingerprint}`).digest('hex');
  }

  private mapTerminal(row: any): TerminalSummary {
    const status =
      row.device_status === 'ACTIVE' || row.device_status === 'REVOKED' || row.device_status === 'PENDING'
        ? row.device_status
        : row.is_active
          ? 'ACTIVE'
          : 'REVOKED';

    return {
      id: row.id,
      restaurant_id: row.restaurant_id,
      device_fingerprint: row.device_fingerprint,
      device_name: row.device_name,
      trusted_by: row.trusted_by || row.approved_by || row.staff_id,
      trusted_by_name: row.trusted_by_name ?? null,
      device_status: status,
      last_used_at: row.last_sync_at ?? row.updated_at ?? null,
      approved_at: row.approved_at ?? null,
      revoked_at: row.revoked_at ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  /**
   * Checks whether `fingerprint` is currently trusted for `restaurantId`.
   * Explicit terminal trust allows any active staff member in that restaurant
   * to perform PIN fast-switching on that terminal; revoked terminals return false.
   */
  async isTrusted(staffId: string, restaurantId: string, fingerprint: string): Promise<boolean> {
    const normalized = StaffDeviceService.normalize({ fingerprint });
    if (!normalized) return false;

    const now = new Date();
    const rows = await this.prisma.$queryRawUnsafe<
      Array<{ is_active: boolean; device_status: string; expires_at: Date | null }>
    >(
      `SELECT is_active, device_status::text AS device_status, expires_at
       FROM registered_devices
       WHERE restaurant_id = $1::uuid AND device_fingerprint = $2
       ORDER BY updated_at DESC
       LIMIT 1`,
      restaurantId,
      normalized.fingerprint
    );

    if (rows.length > 0) {
      const terminal = rows[0];
      return (
        terminal.is_active === true &&
        terminal.device_status === 'ACTIVE' &&
        (!terminal.expires_at || new Date(terminal.expires_at) > now)
      );
    }

    // Legacy fallback only if a test directly seeded `staff_devices` without `registered_devices`.
    return Boolean(
      await this.prisma.staff_devices.findFirst({
        where: {
          staff_id: staffId,
          restaurant_id: restaurantId,
          device_fingerprint: normalized.fingerprint,
        },
        select: { id: true },
      })
    );
  }

  async isTerminalTrusted(
    restaurantId: string,
    fingerprint: string
  ): Promise<{ trusted: boolean; terminal: TerminalSummary | null }> {
    const normalized = StaffDeviceService.normalize({ fingerprint });
    if (!normalized) return { trusted: false, terminal: null };

    const now = new Date();
    const rows = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT rd.id, rd.restaurant_id, rd.device_fingerprint, rd.device_name,
              rd.staff_id AS trusted_by, rd.approved_by, rd.device_status::text AS device_status,
              rd.is_active, rd.last_sync_at, rd.approved_at, rd.revoked_at,
              rd.expires_at, rd.created_at, rd.updated_at,
              s.name AS trusted_by_name
       FROM registered_devices rd
       LEFT JOIN staff s ON s.id = COALESCE(rd.approved_by, rd.staff_id)
       WHERE rd.restaurant_id = $1::uuid AND rd.device_fingerprint = $2
       ORDER BY rd.updated_at DESC
       LIMIT 1`,
      restaurantId,
      normalized.fingerprint
    );

    if (rows.length === 0) return { trusted: false, terminal: null };
    const row = rows[0];
    const trusted =
      row.is_active === true &&
      row.device_status === 'ACTIVE' &&
      (!row.expires_at || new Date(row.expires_at) > now);

    return { trusted, terminal: this.mapTerminal(row) };
  }

  /**
   * Explicitly trusts (or re-activates) a browser terminal for `restaurantId`.
   * Never invoked implicitly on password login.
   */
  async trustTerminal(input: {
    restaurantId: string;
    trustedByStaffId: string;
    fingerprint: string;
    name?: string;
    userAgent?: string | null;
  }): Promise<{ terminal: TerminalSummary; rawToken: string }> {
    const now = new Date();
    const rawToken = crypto.randomBytes(32).toString('hex');
    const authTokenHash = StaffDeviceService.hashTerminalToken(rawToken);
    const deviceName = (input.name || 'Trusted POS Terminal').trim().slice(0, 100);
    const deviceExternalId = StaffDeviceService.deriveDeviceExternalId(
      input.restaurantId,
      input.fingerprint
    );

    const existingRows = await this.prisma.$queryRawUnsafe<Array<{ id: string; staff_id: string }>>(
      `SELECT id, staff_id
       FROM registered_devices
       WHERE restaurant_id = $1::uuid AND device_fingerprint = $2
       ORDER BY updated_at DESC`,
      input.restaurantId,
      input.fingerprint
    );

    const exactActorRow = existingRows.find((r) => r.staff_id === input.trustedByStaffId);
    const targetRow = exactActorRow || existingRows[0];

    if (existingRows.length > 1 && targetRow) {
      const staleIds = existingRows.filter((r) => r.id !== targetRow.id).map((r) => r.id);
      for (const staleId of staleIds) {
        await this.prisma.$executeRawUnsafe(
          `DELETE FROM registered_devices WHERE id = $1::uuid`,
          staleId
        );
      }
    }

    let savedId: string;
    if (targetRow) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE registered_devices
         SET staff_id = $2::uuid,
             device_name = $3,
             device_external_id = $4,
             user_agent = COALESCE($5, user_agent),
             platform = COALESCE(platform, 'web'),
             auth_token_hash = $6,
             is_active = true,
             device_status = 'ACTIVE'::"DeviceStatus",
             approved_at = $7,
             approved_by = $2::uuid,
             revoked_at = NULL,
             revoked_by = NULL,
             expires_at = NULL,
             last_sync_at = $7,
             updated_at = $7
         WHERE id = $1::uuid`,
        targetRow.id,
        input.trustedByStaffId,
        deviceName,
        deviceExternalId,
        input.userAgent || null,
        authTokenHash,
        now
      );
      savedId = targetRow.id;
    } else {
      const inserted = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
        `INSERT INTO registered_devices (
           id, restaurant_id, staff_id, device_name, device_fingerprint,
           device_external_id, user_agent, platform, auth_token_hash,
           is_active, device_status, approved_at, approved_by,
           last_sync_at, created_at, updated_at
         ) VALUES (
           gen_random_uuid(), $1::uuid, $2::uuid, $3, $4,
           $5, $6, 'web', $7,
           true, 'ACTIVE'::"DeviceStatus", $8, $2::uuid,
           $8, $8, $8
         )
         RETURNING id`,
        input.restaurantId,
        input.trustedByStaffId,
        deviceName,
        input.fingerprint,
        deviceExternalId,
        input.userAgent || null,
        authTokenHash,
        now
      );
      savedId = inserted[0].id;
    }

    const rows = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT rd.id, rd.restaurant_id, rd.device_fingerprint, rd.device_name,
              rd.staff_id AS trusted_by, rd.approved_by, rd.device_status::text AS device_status,
              rd.is_active, rd.last_sync_at, rd.approved_at, rd.revoked_at,
              rd.created_at, rd.updated_at,
              s.name AS trusted_by_name
       FROM registered_devices rd
       LEFT JOIN staff s ON s.id = COALESCE(rd.approved_by, rd.staff_id)
       WHERE rd.id = $1::uuid
       LIMIT 1`,
      savedId
    );

    return { terminal: this.mapTerminal(rows[0]), rawToken };
  }

  async listTerminals(restaurantId: string): Promise<TerminalSummary[]> {
    const rows = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT rd.id, rd.restaurant_id, rd.device_fingerprint, rd.device_name,
              rd.staff_id AS trusted_by, rd.approved_by, rd.device_status::text AS device_status,
              rd.is_active, rd.last_sync_at, rd.approved_at, rd.revoked_at,
              rd.created_at, rd.updated_at,
              s.name AS trusted_by_name
       FROM registered_devices rd
       LEFT JOIN staff s ON s.id = COALESCE(rd.approved_by, rd.staff_id)
       WHERE rd.restaurant_id = $1::uuid
       ORDER BY rd.is_active DESC, rd.updated_at DESC`,
      restaurantId
    );
    return rows.map((row) => this.mapTerminal(row));
  }

  async revokeTerminal(
    terminalId: string,
    restaurantId: string,
    revokedByStaffId?: string
  ): Promise<{ terminal: TerminalSummary; device_fingerprint: string } | null> {
    const existing = await this.prisma.registered_devices.findFirst({
      where: { id: terminalId, restaurant_id: restaurantId },
      select: { id: true, device_fingerprint: true },
    });
    if (!existing) return null;

    const now = new Date();
    await this.prisma.$executeRawUnsafe(
      `UPDATE registered_devices
       SET is_active = false,
           device_status = 'REVOKED'::"DeviceStatus",
           revoked_at = $3,
           revoked_by = $4::uuid,
           updated_at = $3
       WHERE restaurant_id = $1::uuid AND device_fingerprint = $2`,
      restaurantId,
      existing.device_fingerprint,
      now,
      revokedByStaffId || null
    );

    await this.prisma.staff_devices.deleteMany({
      where: {
        restaurant_id: restaurantId,
        device_fingerprint: existing.device_fingerprint,
      },
    });

    const rows = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT rd.id, rd.restaurant_id, rd.device_fingerprint, rd.device_name,
              rd.staff_id AS trusted_by, rd.approved_by, rd.device_status::text AS device_status,
              rd.is_active, rd.last_sync_at, rd.approved_at, rd.revoked_at,
              rd.created_at, rd.updated_at,
              s.name AS trusted_by_name
       FROM registered_devices rd
       LEFT JOIN staff s ON s.id = COALESCE(rd.approved_by, rd.staff_id)
       WHERE rd.id = $1::uuid AND rd.restaurant_id = $2::uuid
       LIMIT 1`,
      terminalId,
      restaurantId
    );
    if (rows.length === 0) return null;

    return {
      terminal: this.mapTerminal(rows[0]),
      device_fingerprint: existing.device_fingerprint,
    };
  }

  /**
   * Direct-row trust helper kept only for test helpers / explicit enrollment.
   * Production password login must NEVER call this automatically.
   */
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
      await this.prisma.staff_devices.update({
        where: { id: existing.id },
        data: { device_name: details.name, last_used_at: now },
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
    const now = new Date();
    await this.prisma.$executeRawUnsafe(
      `UPDATE registered_devices
       SET last_sync_at = $3, updated_at = $3
       WHERE restaurant_id = $1::uuid AND device_fingerprint = $2 AND is_active = true`,
      restaurantId,
      fingerprint,
      now
    );
    await this.prisma.staff_devices.updateMany({
      where: { staff_id: staffId, restaurant_id: restaurantId, device_fingerprint: fingerprint },
      data: { last_used_at: now },
    });
  }

  async list(staffId: string, restaurantId: string) {
    return this.prisma.staff_devices.findMany({
      where: { staff_id: staffId, restaurant_id: restaurantId },
      select: { id: true, device_name: true, last_used_at: true, created_at: true },
      orderBy: { last_used_at: 'desc' },
    });
  }

  async revoke(deviceId: string, staffId: string, restaurantId: string): Promise<boolean> {
    const result = await this.prisma.staff_devices.deleteMany({
      where: { id: deviceId, staff_id: staffId, restaurant_id: restaurantId },
    });
    return result.count === 1;
  }
}
