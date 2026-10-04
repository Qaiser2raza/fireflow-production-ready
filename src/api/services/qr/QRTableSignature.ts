/**
 * QR Table Signature Utility
 * 
 * Generates and verifies HMAC-SHA256 signatures for dining table QR codes.
 * Prevents customers from spoofing table numbers in the URL.
 * 
 * URL format: https://menu.fireflow.app/{slug}/order?table=5&sig=a9f24d31&ts=1716200000
 */

import crypto from 'crypto';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../../../shared/lib/prisma';
import { getQrTableSecret } from '../../../config/env';

type QRDb = Pick<PrismaClient, 'restaurants' | 'tables'>;

// Signature validity window: 24 hours (so printed QR codes work all day)
// Removed: printed table QR codes are permanent; the HMAC signature provides
// tamper protection. Revocation/rotation is a separate mechanism (future work).
// const SIG_VALIDITY_MS = 24 * 60 * 60 * 1000;

/**
 * Generates a URL-safe HMAC-SHA256 signature for a table QR code.
 * 
 * @param restaurantId  - UUID of the restaurant
 * @param tableNumber   - Integer table number
 * @param secret        - Per-restaurant HMAC secret (from qr_table_secrets)
 * @param timestamp     - Unix timestamp in seconds (default: now)
 */
export function generateTableSignature(
    restaurantId: string,
    tableNumber: number,
    secret: string,
    timestamp: number = Math.floor(Date.now() / 1000)
): { sig: string; ts: number } {
    const payload = `${restaurantId}:${tableNumber}:${timestamp}`;
    const sig = crypto
        .createHmac('sha256', secret)
        .update(payload)
        .digest('hex')
        .substring(0, 16); // 16 hex chars = 64-bit security, URL-friendly

    return { sig, ts: timestamp };
}

/**
 * Verifies a table QR signature.
 *
 * The signature is a static HMAC-SHA256 over `restaurantId:tableNumber:ts`.
 * It does NOT expire — printed table QR codes are permanent. Tamper protection
 * comes from the HMAC: only someone holding QR_TABLE_SECRET could have produced
 * a valid signature for this restaurant+table pair. Revocation/rotation is a
 * separate mechanism (re-signing printed codes after a secret rotation).
 *
 * The `ts` parameter is still validated as present (it is part of the signed
 * payload) but is NOT checked for freshness.
 *
 * @param restaurantId  - UUID from local restaurant context
 * @param tableNumber   - Table number from URL param
 * @param sig           - Signature from URL param
 * @param ts            - Timestamp from URL param (seconds, must be present)
 * @param secret        - Per-restaurant HMAC secret
 */
export function verifyTableSignature(
    restaurantId: string,
    tableNumber: number,
    sig: string,
    ts: number,
    secret: string
): { valid: boolean; reason?: string } {
    // The timestamp must be a valid positive integer (part of the signed payload).
    if (typeof ts !== 'number' || isNaN(ts) || ts <= 0) {
        return { valid: false, reason: 'Invalid timestamp.' };
    }

    // Recompute expected signature from the same payload
    const { sig: expectedSig } = generateTableSignature(restaurantId, tableNumber, secret, ts);

    // 3. Constant-time comparison to prevent timing attacks
    const sigBuffer   = Buffer.from(sig.padEnd(32, '0'));
    const expectedBuf = Buffer.from(expectedSig.padEnd(32, '0'));

    if (sigBuffer.length !== expectedBuf.length) {
        return { valid: false, reason: 'Signature format mismatch.' };
    }

    const matches = crypto.timingSafeEqual(sigBuffer, expectedBuf);
    if (!matches) {
        return { valid: false, reason: 'Invalid table signature. Order rejected.' };
    }

    return { valid: true };
}

/**
 * Generates a random HMAC secret for a restaurant (called once at onboarding).
 */
export function generateTableSecret(): string {
    return crypto.randomBytes(32).toString('hex');
}

/**
 * Builds the full QR code URL for a dining table.
 */
export function buildTableQRUrl(
    baseUrl: string,
    restaurantSlug: string,
    restaurantId: string,
    tableNumber: number,
    secret: string
): string {
    const { sig, ts } = generateTableSignature(restaurantId, tableNumber, secret);
    return `${baseUrl}/menu/${restaurantSlug}/order?table=${tableNumber}&sig=${sig}&ts=${ts}`;
}

/**
 * Verifies a QR credential (slug + table + sig + ts) and returns the
 * resolved restaurant and table.
 *
 * This is the authoritative trust boundary for public QR routes. The slug
 * identifies the restaurant; the HMAC signature proves the table number was
 * issued by someone holding the server-side QR_TABLE_SECRET. Signatures do
 * NOT expire — printed table QR codes are permanent. Revocation/rotation
 * is a separate mechanism (re-signing after secret rotation).
 *
 * Fail-closed: missing slug, unknown slug, missing/invalid signature, or
 * a table that doesn't belong to the restaurant all return an error.
 */
export interface ResolvedQRTable {
    restaurantId: string;
    restaurantSlug: string;
    tableId: string;
    tableNumber: number;
    tableLabel: string;
}

export async function verifyQRRequest(
    slug: string | undefined,
    table: string | number | undefined,
    sig: string | undefined,
    ts: string | number | undefined,
    db: QRDb = prisma
): Promise<{ valid: true; restaurantId: string; table: ResolvedQRTable } | { valid: false; reason: string }> {
    if (!slug) {
        return { valid: false, reason: 'slug is required for QR tenant resolution' };
    }

    const normalizedSlug = slug.toLowerCase().trim();

    const restaurant = await db.restaurants.findFirst({
        where: { slug: normalizedSlug },
        select: { id: true, slug: true },
    });

    if (!restaurant) {
        return { valid: false, reason: 'Restaurant not found for this QR code' };
    }

    if (!sig || !ts) {
        return { valid: false, reason: 'Signature and timestamp are required' };
    }

    const tableNumber = typeof table === 'string' ? parseInt(table, 10) : table;
    if (typeof tableNumber !== 'number' || isNaN(tableNumber) || tableNumber <= 0) {
        return { valid: false, reason: 'Invalid table number' };
    }

    // Verify the HMAC table signature
    const secret = getQrTableSecret();
    const result = verifyTableSignature(restaurant.id, tableNumber, sig, Number(ts), secret);

    if (!result.valid) {
        return { valid: false, reason: result.reason || 'Invalid table signature' };
    }

    // Resolve the table within this restaurant
    const tableRow = await db.tables.findFirst({
        where: { restaurant_id: restaurant.id, name: String(tableNumber) },
        select: { id: true, name: true },
    });

    if (!tableRow) {
        return { valid: false, reason: `Table ${tableNumber} not found at this restaurant` };
    }

    return {
        valid: true,
        restaurantId: restaurant.id,
        table: {
            restaurantId: restaurant.id,
            restaurantSlug: restaurant.slug || '',
            tableId: tableRow.id,
            tableNumber: tableNumber,
            tableLabel: tableRow.name,
        },
    };
}
