import { createHash } from 'node:crypto';
import bcrypt from 'bcrypt';
import { PrismaClient } from '@prisma/client';
import { StaffDeviceService } from '../../src/api/services/auth/StaffDeviceService';

export type StaffAuthFixture = {
    email: string;
    password: string;
    deviceFingerprint: string;
};

export type StaffLoginResult = {
    status: number;
    body: any;
};

const fixturePrisma = new PrismaClient();
const fixtureDeviceService = new StaffDeviceService(fixturePrisma);

/**
 * Complete a synthetic staff fixture's email/password prerequisites without
 * changing production auth behavior. Status and tenant eligibility remain the
 * responsibility of the suite that created the staff row.
 */
export async function prepareStaffAuthFixture(
    prisma: PrismaClient,
    staffId: string,
): Promise<StaffAuthFixture> {
    const email = `staff-${staffId}@fixtures.fireflow.invalid`;
    const password = `R5-fixture-${staffId}-Password!`;
    const deviceFingerprint = createHash('sha256')
        .update(`fireflow-mission-008b-r6:${staffId}`)
        .digest('hex');

    await prisma.staff.update({
        where: { id: staffId },
        data: {
            email,
            password_hash: await bcrypt.hash(password, 12),
            is_email_verified: true,
        },
    });

    const restaurantId = (await prisma.staff.findUnique({ where: { id: staffId }, select: { restaurant_id: true } }))?.restaurant_id;

    const existing = await prisma.registered_devices.findFirst({
        where: { restaurant_id: restaurantId, staff_id: staffId, device_fingerprint: deviceFingerprint },
    });
    if (existing) {
        await prisma.registered_devices.update({
            where: { id: existing.id },
            data: { device_status: 'ACTIVE' },
        });
    } else {
        await prisma.registered_devices.create({
            data: {
                restaurant_id: restaurantId,
                staff_id: staffId,
                device_name: 'Fixture Device',
                device_fingerprint: deviceFingerprint,
                device_type: 'DESKTOP',
                device_mode: 'PERSONAL_DEVICE',
                user_id: staffId,
                device_status: 'ACTIVE',
                device_external_id: `fixture-${staffId}-${deviceFingerprint}`,
            },
        });
    }

    return { email, password, deviceFingerprint };
    return { email, password, deviceFingerprint };
}

async function requestLogin(loginUrl: string, body: Record<string, unknown>): Promise<StaffLoginResult> {
    const response = await fetch(loginUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    const responseText = await response.text();
    let parsed: any;
    try {
        parsed = JSON.parse(responseText);
    } catch {
        parsed = { error: responseText };
    }
    return { status: response.status, body: parsed };
}

export async function loginStaffWithPassword(
    loginUrl: string,
    credentials: StaffAuthFixture,
    enrollDevice = false,
): Promise<StaffLoginResult> {
    return requestLogin(loginUrl, {
        email: credentials.email,
        password: credentials.password,
        ...(enrollDevice ? { device_fingerprint: credentials.deviceFingerprint, device_name: 'R5 test fixture' } : {}),
    });
}

/**
 * Authenticates via password and explicitly trusts the fixture terminal.
 * Managers/owners/super-admins use `POST /api/terminals/trust`; non-manager
 * fixtures fall back to direct StaffDeviceService terminal trust in test setup.
 */
export async function enrollStaffDevice(
    loginUrl: string,
    credentials: StaffAuthFixture,
): Promise<StaffLoginResult> {
    const result = await loginStaffWithPassword(loginUrl, credentials, true);
    if (result.status !== 200 || !result.body?.tokens?.access_token || !result.body?.staff?.id || !result.body?.staff?.restaurant_id) {
        throw new Error(`Staff fixture password login failed (${result.status}): ${result.body?.code || result.body?.error || 'unexpected response'}`);
    }

    const trustUrl = new URL('/api/terminals/trust', loginUrl).toString();
    const trustRes = await fetch(trustUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${result.body.tokens.access_token}`,
        },
        body: JSON.stringify({
            device_fingerprint: credentials.deviceFingerprint,
            device_name: 'R5 test fixture',
        }),
    });

    if (trustRes.ok) {
        return result;
    }

    if (trustRes.status === 403) {
        await fixtureDeviceService.trustTerminal({
            restaurantId: result.body.staff.restaurant_id,
            trustedByStaffId: result.body.staff.id,
            fingerprint: credentials.deviceFingerprint,
            name: 'R5 test fixture',
        });
        return result;
    }

    const trustBody = await trustRes.json().catch(() => ({}));
    throw new Error(`Staff fixture terminal trust failed (${trustRes.status}): ${trustBody?.code || trustBody?.error || 'unexpected response'}`);
}

export async function loginStaffWithPin(
    loginUrl: string,
    credentials: StaffAuthFixture,
    pin: string,
    deviceFingerprint = credentials.deviceFingerprint,
): Promise<StaffLoginResult> {
    return requestLogin(loginUrl, {
        email: credentials.email,
        pin,
        device_fingerprint: deviceFingerprint,
    });
}
