import { createHash } from 'node:crypto';
import bcrypt from 'bcrypt';
import type { PrismaClient } from '@prisma/client';

export type StaffAuthFixture = {
    email: string;
    password: string;
    deviceFingerprint: string;
};

export type StaffLoginResult = {
    status: number;
    body: any;
};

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

export async function enrollStaffDevice(
    loginUrl: string,
    credentials: StaffAuthFixture,
): Promise<StaffLoginResult> {
    const result = await loginStaffWithPassword(loginUrl, credentials, true);
    if (result.status !== 200 || result.body?.device?.enrolled !== true) {
        throw new Error(`Staff fixture password enrollment failed (${result.status}): ${result.body?.code || result.body?.error || 'unexpected response'}`);
    }
    return result;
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
