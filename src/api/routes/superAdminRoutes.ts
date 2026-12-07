/**
 * Super Admin Routes
 * Handles SaaS management endpoints: licenses, payments, restaurants overview
 * License keys are still read from Supabase cloud. Subscription PAYMENTS are
 * local PostgreSQL records (Task 04c): the local `restaurants` row is the
 * subscription source of truth, so payment confirmation never crosses the cloud
 * boundary.
 */

import { Router } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { superAdminService } from '../services/SuperAdminService';
import {
  confirmSubscriptionPayment,
  ConfirmPaymentError,
} from '../services/tenant/confirmSubscriptionPayment';
import { authMiddleware, requireRole } from '../middleware/authMiddleware';
import { prisma } from '../../shared/lib/prisma';

const router = Router();

// All super-admin routes require authentication + SUPER_ADMIN role
router.use(authMiddleware);
router.use(requireRole('SUPER_ADMIN'));

// ==========================================
// LICENSE KEY MANAGEMENT
// ==========================================

/**
 * GET /api/super-admin/licenses
 * Returns all license keys (from Supabase cloud)
 */
router.get('/licenses', async (_req, res) => {
    try {
        const licenses = await superAdminService.getLicenseKeys();
        res.json(licenses || []);
    } catch (err: any) {
        console.error('[SUPER ADMIN] GET /licenses error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/super-admin/licenses/generate
 * Mint a new license key for a given plan
 * Body: { licenseType: 'BASIC' | 'STANDARD' | 'PREMIUM' | 'ENTERPRISE', restaurantId?: string }
 */
router.post('/licenses/generate', async (req, res) => {
    try {
        const { licenseType = 'STANDARD', restaurantId, deviceLimit, expiryMonths, hardwareFingerprint } = req.body;
        const result = await superAdminService.generateLicenseKey({
            restaurantId,
            licenseType,
            deviceLimit,
            expiryMonths,
            hardwareFingerprint
        });
        res.json(result);
    } catch (err: any) {
        console.error('[SUPER ADMIN] POST /licenses/generate error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/super-admin/licenses/apply
 * Apply a license key to a restaurant
 * Body: { restaurantId, key }
 */
router.post('/licenses/apply', async (req, res) => {
    try {
        const { restaurantId, key } = req.body;
        if (!restaurantId || !key) {
            return res.status(400).json({ error: 'restaurantId and key are required' });
        }
        const result = await superAdminService.applyLicenseKey(restaurantId, key);
        res.json(result);
    } catch (err: any) {
        console.error('[SUPER ADMIN] POST /licenses/apply error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * PATCH /api/super-admin/licenses/:id/revoke
 * Revoke a license key
 */
router.patch('/licenses/:id/revoke', async (req, res) => {
    try {
        const { id } = req.params;
        const result = await superAdminService.revokeLicenseKey(id);
        res.json(result);
    } catch (err: any) {
        console.error('[SUPER ADMIN] PATCH /licenses/:id/revoke error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * DELETE /api/super-admin/licenses
 * Permanently delete a license key from cloud
 * Query: ?id=<keyId>
 */
router.delete('/licenses', async (req, res) => {
    try {
        const { id } = req.query as { id: string };
        if (!id) {
            return res.status(400).json({ error: 'License key id is required as query param ?id=' });
        }
        const result = await superAdminService.deleteLicenseKey(id);
        res.json(result);
    } catch (err: any) {
        console.error('[SUPER ADMIN] DELETE /licenses error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ==========================================
// PAYMENT MANAGEMENT
// ==========================================

/**
 * POST /api/super-admin/payments/verify
 * Verify or reject a subscription payment (cloud Supabase record)
 * Body: { paymentId, status: 'verified' | 'rejected', notes? }
 */
router.post('/payments/verify', async (req, res) => {
    try {
        const { paymentId, status, notes: _notes } = req.body;
        if (!paymentId || !status) {
            return res.status(400).json({ error: 'paymentId and status are required' });
        }
        if (!['verified', 'rejected'].includes(status)) {
            return res.status(400).json({ error: 'status must be "verified" or "rejected"' });
        }
        const result = await superAdminService.verifyPayment(paymentId, status, req.staffId);
        res.json({ success: true, payment: result });
    } catch (err: any) {
        console.error('[SUPER ADMIN] POST /payments/verify error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/super-admin/tenants/:restaurantId/confirm-payment
 *
 * Task 04c: the single manual billing action. Records the payment the customer
 * actually made and activates or extends the subscription through
 * `setSubscriptionStatus`. This route never writes subscription status or dates
 * itself, and there is deliberately no route that edits them directly.
 *
 * Body: {
 *   "amount": 2500,                       // amount actually received
 *   "paymentMethod": "BANK_TRANSFER",     // BANK_TRANSFER | EASYPAISA | JAZZCASH | CASH | OTHER
 *   "periodDays": 30,                     // 30 | 90 | 180 | 365
 *   "transactionRef": "TX-12345",         // optional; also the duplicate key
 *   "note": "paid via WhatsApp",          // optional
 *   "proofReference": "wa thread 8842",   // optional
 *   "paymentDate": "2026-10-01"           // optional, not in the future
 * }
 */
router.post('/tenants/:restaurantId/confirm-payment', async (req, res) => {
    try {
        // authMiddleware populates this; fail closed rather than confirming a
        // payment on behalf of an unidentified actor.
        if (!req.staffId) {
            return res.status(401).json({ error: 'Authentication required', code: 'UNAUTHENTICATED' });
        }
        // `paymentId` identifies an EXISTING proof row and exists only for the legacy
        // verify endpoint. Accepting it here would let an admin confirm any pending
        // row without a reference, which is the hole Task 04d closed, so it is
        // refused explicitly rather than silently ignored.
        if (req.body?.paymentId) {
            return res.status(400).json({
                error: 'paymentId is not accepted here; supply the bank or transaction reference',
                code: 'INVALID_INPUT',
            });
        }
        const result = await confirmSubscriptionPayment(prisma, {
            restaurantId: req.params.restaurantId,
            amount: req.body?.amount,
            paymentMethod: req.body?.paymentMethod,
            periodDays: req.body?.periodDays,
            transactionRef: req.body?.transactionRef ?? null,
            note: req.body?.note ?? null,
            proofReference: req.body?.proofReference ?? null,
            paymentDate: req.body?.paymentDate ?? null,
            adminId: req.staffId,
        });

        res.json({ success: true, ...result });
    } catch (err: any) {
        if (err instanceof ConfirmPaymentError) {
            return res.status(err.statusCode).json({ error: err.message, code: err.code });
        }
        // A failed activation must be loud: swallowing it here would leave a
        // verified payment row with no corresponding subscription event.
        console.error('[SUPER ADMIN] POST /tenants/:restaurantId/confirm-payment error:', err);
        res.status(500).json({ error: err.message || 'Payment confirmation failed' });
    }
});

// ==========================================
// RESTAURANT OVERVIEW
// ==========================================

/**
 * GET /api/super-admin/restaurants
 * Get all restaurants with license/subscription status (local DB)
 */
router.get('/restaurants', async (_req, res) => {
    try {
        const restaurants = await superAdminService.getRestaurantsOverview();
        res.json(restaurants || []);
    } catch (err: any) {
        console.error('[SUPER ADMIN] GET /restaurants error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ==========================================
// RESTAURANT PROVISIONING (Phase 1 — SUPER_ADMIN only, D-4)
// ==========================================

/**
 * POST /api/super-admin/restaurants/provision
 * Vault "Create Restaurant": local tenant + manager inside one PG transaction;
 * cloud registration + owner invitation are enqueued as outbox events and
 * performed asynchronously by the dispatcher (never inside the transaction).
 *
 * The plaintext PIN is returned EXACTLY ONCE in this 201 response for the
 * printable handover sheet. It is stored nowhere and can never be re-fetched.
 */
router.post('/restaurants/provision', requireRole('SUPER_ADMIN'), async (req, res) => {
    try {
        const { name, slug, phone, address, city,
                subscription_plan: subscriptionPlan, subscription_status: subscriptionStatus,
                owner_name: ownerName, owner_email: ownerEmail, owner_phone: ownerPhone,
                owner_password: ownerPassword } = req.body;

        if (!name || !ownerName || !ownerEmail) {
            return res.status(400).json({ error: 'name, owner_name and owner_email are required' });
        }
        if (slug && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
            return res.status(400).json({ error: 'slug must be lowercase letters/digits separated by single hyphens' });
        }

        const normalizedStatus = typeof subscriptionStatus === 'string'
            ? subscriptionStatus.trim().toUpperCase()
            : undefined;
        const hasOwnerPassword = ownerPassword !== undefined && ownerPassword !== null && ownerPassword !== '';

        const { restaurantProvisioningService, DUPLICATE_OWNER_EMAIL_CODE } = await import('../services/onboarding/RestaurantProvisioningService');
        const result = await restaurantProvisioningService.provisionRestaurant({
            name, slug, phone, address, city,
            subscriptionPlan,
            subscriptionStatus: normalizedStatus,
            ownerName, ownerEmail, ownerPhone,
            ownerPassword: hasOwnerPassword ? ownerPassword : undefined,
            verifyOwnerEmail: hasOwnerPassword,
            actorId: req.staffId ? String(req.staffId) : 'SYSTEM',
        });

        if (!result.success) {
            const status = result.errorCode === DUPLICATE_OWNER_EMAIL_CODE ? 409 : 400;
            return res.status(status).json({ error: result.error || 'Provisioning failed', code: result.errorCode });
        }

        res.status(201).json({
            restaurant: result.restaurant,
            ownerStaff: {
                id: result.ownerStaff.id,
                name: result.ownerStaff.name,
                role: result.ownerStaff.role,
                must_change_pin: true,
                pin_expires_at: result.ownerStaff.pin_expires_at,
                // One-time secret for the handover sheet:
                temporary_pin: result.ownerStaff.temporary_pin,
            },
            ...(hasOwnerPassword ? {
                ownerAccount: {
                    email: String(ownerEmail).trim().toLowerCase(),
                    role: 'OWNER',
                    login_url: '/#/login',
                },
            } : {}),
            owner_invite_id: result.ownerInviteId,
        });
    } catch (err: any) {
        console.error('[SUPER ADMIN] POST /restaurants/provision error:', err.message);
        res.status(500).json({ error: 'Provisioning service failure' });
    }
});

// ==========================================
// RESTAURANT INVITES (Task 07b — SUPER_ADMIN only)
// ==========================================

/**
 * POST /api/super-admin/invites
 * Creates a restaurant invite with a cryptographically random token.
 * Returns the plaintext token ONCE (for the invite link). Token hash is stored
 * SHA-256; plaintext is never logged or stored.
 * Body: { restaurantHint?, ownerEmailHint?, createdBy? }
 */
router.post('/invites', requireRole('SUPER_ADMIN'), async (req, res) => {
    try {
        const { restaurantHint, ownerEmailHint, createdBy } = req.body || {};
        const actorId = createdBy || req.staffId || 'SYSTEM';
        const token = crypto.randomBytes(24).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000); // 72h

        const invite = await prisma.restaurant_invites.create({
            data: {
                token_hash: tokenHash,
                restaurant_hint: restaurantHint ?? null,
                owner_email_hint: ownerEmailHint ?? null,
                status: 'PENDING',
                expires_at: expiresAt,
                created_by: String(actorId),
            }
        });

        await prisma.audit_logs.create({
            data: {
                action_type: 'INVITE_CREATED',
                entity_type: 'RESTAURANT_INVITE',
                entity_id: invite.id,
                details: {
                    restaurant_hint: restaurantHint,
                    owner_email_hint: ownerEmailHint,
                    expires_at: expiresAt.toISOString()
                },
                performed_by_role: 'SUPER_ADMIN'
            }
        });

        res.status(201).json({
            inviteId: invite.id,
            token,
            invitePath: `/#/invite?token=${token}`,
            expiresAt: expiresAt.toISOString()
        });
    } catch (err: any) {
        console.error('[SUPER ADMIN] POST /invites error:', err.message);
        res.status(500).json({ error: 'Failed to create invite' });
    }
});

// ==========================================
// OWNER INVITES (Phase 1 slice B — SUPER_ADMIN only)
// ==========================================
/**
 * GET /api/super-admin/owner-invites
 * Latest invite state per provisioned restaurant (Vault badge feed).
 * Contains state/error-codes only — never secrets.
 */
router.get('/owner-invites', requireRole('SUPER_ADMIN'), async (_req, res) => {
    try {
        const rows = await prisma.owner_invites.findMany({
            orderBy: { updated_at: 'desc' },
            take: 200,
            include: { restaurants: { select: { name: true } } },
        });
        res.json(rows.map(r => ({
            invite_id: r.id,
            restaurant_id: r.restaurant_id,
            restaurant_name: r.restaurants?.name || null,
            email: r.email,
            state: r.state,
            attempt_count: r.attempt_count,
            last_error: r.last_error,
            invited_at: r.invited_at,
            updated_at: r.updated_at,
        })));
    } catch (err: any) {
        console.error('[SUPER ADMIN] GET /owner-invites error:', err.message);
        res.status(500).json({ error: 'Failed to load invites' });
    }
});

/**
 * POST /api/super-admin/owner-invites/:id/retry
 * Manual recovery: reset a failed/unknown invite to PENDING for the
 * dispatcher's next sweep. Never re-emits any secret.
 */
router.post('/owner-invites/:id/retry', requireRole('SUPER_ADMIN'), async (req, res) => {
    try {
        const { ownerInviteDispatcher } = await import('../services/onboarding/OwnerInviteDispatcher');
        const result = await ownerInviteDispatcher.manualRetry(req.params.id, 'vault-manual-retry');
        if (!result.ok) {
            return res.status(409).json({ error: result.error });
        }
        res.json({ success: true, state: result.state });
    } catch (err: any) {
        console.error('[SUPER ADMIN] POST /owner-invites/:id/retry error:', err.message);
        res.status(500).json({ error: 'Manual retry failed' });
    }
});

// ==========================================
// STAFF PIN RESET (Phase 2 — SUPER_ADMIN only)
// ==========================================

/**
 * POST /api/super-admin/staff/:id/reset-pin
 * Controlled recovery path for lost/expired manager PINs.
 * Issues a fresh CSPRNG one-time PIN (handover-once, same semantics as
 * provisioning), forces change on next login, expires in 7 days, resets
 * lockout counters, and revokes ALL refresh-token families for the staff
 * member. The plaintext PIN is returned exactly once and never stored,
 * logged, or re-emitted.
 */
router.post('/staff/:id/reset-pin', requireRole('SUPER_ADMIN'), async (req, res) => {
    try {
        const staff = await prisma.staff.findUnique({
            where: { id: req.params.id },
            select: { id: true, restaurant_id: true, name: true, status: true }
        });
        if (!staff) {
            return res.status(404).json({ error: 'Staff member not found' });
        }
        if (staff.status !== 'active') {
            return res.status(409).json({ error: 'Staff member is inactive; activate before resetting PIN' });
        }

        const temporaryPin = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
        const pinExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        const pinHash = await bcrypt.hash(temporaryPin, 12);

        const result = await prisma.$transaction(async (tx) => {
            const updated = await tx.staff.update({
                where: { id: staff.id },
                data: {
                    pin: '',
                    hashed_pin: pinHash,
                    must_change_pin: true,
                    pin_expires_at: pinExpiresAt,
                    failed_login_count: 0,
                    locked_until: null
                }
            });

            // Revoke every live refresh token (all families) — old sessions die.
            await tx.refresh_tokens.updateMany({
                where: { staff_id: staff.id, revoked_at: null },
                data: { revoked_at: new Date() }
            });

            await tx.audit_logs.create({
                data: {
                    restaurant_id: staff.restaurant_id,
                    action_type: 'STAFF_PIN_RESET',
                    entity_type: 'STAFF',
                    entity_id: staff.id,
                    details: { target_name: staff.name, expires_at: pinExpiresAt.toISOString() },
                    performed_by_role: 'SUPER_ADMIN'
                }
            });

            return updated;
        });

        res.status(201).json({
            staff_id: result.id,
            name: result.name,
            must_change_pin: true,
            pin_expires_at: result.pin_expires_at,
            // One-time secret for the handover sheet:
            temporary_pin: temporaryPin
        });
    } catch (err: any) {
        console.error('[SUPER ADMIN] POST /staff/:id/reset-pin error:', err.message);
        res.status(500).json({ error: 'PIN reset failed' });
    }
});

// ==========================================
// ONBOARDING REQUESTS (Task 07b — SUPER_ADMIN only)
// ==========================================

/**
 * GET /api/super-admin/onboarding-requests
 * Lists SUBMITTED invites joined with restaurant and submitted-device details.
 */
router.get('/onboarding-requests', requireRole('SUPER_ADMIN'), async (_req, res) => {
    try {
        const invites = await prisma.restaurant_invites.findMany({
            where: { status: 'SUBMITTED' },
            include: {
                restaurants: { select: { id: true, name: true, slug: true, approval_status: true } },
            },
            orderBy: { created_at: 'desc' },
        });

        // Enrich with submitted device details
        const results = await Promise.all(invites.map(async (inv) => {
            let deviceInfo = null;
            if (inv.submitted_device_id) {
                const dev = await prisma.registered_devices.findUnique({
                    where: { id: inv.submitted_device_id },
                    select: {
                        id: true, device_name: true, device_type: true,
                        device_mode: true, device_fingerprint: true,
                        pairing_code: true, last_ip: true, created_at: true
                    }
                });
                deviceInfo = dev;
            }
            return {
                inviteId: inv.id,
                restaurantId: inv.restaurant_id,
                restaurantName: inv.restaurants?.name || null,
                restaurantSlug: inv.restaurants?.slug || null,
                approvalStatus: inv.restaurants?.approval_status || null,
                ownerEmailHint: inv.owner_email_hint,
                restaurantHint: inv.restaurant_hint,
                status: inv.status,
                expiresAt: inv.expires_at,
                createdAt: inv.created_at,
                submittedDevice: deviceInfo
            };
        }));

        res.json(results);
    } catch (err: any) {
        console.error('[SUPER ADMIN] GET /onboarding-requests error:', err.message);
        res.status(500).json({ error: 'Failed to load onboarding requests' });
    }
});

/**
 * POST /api/super-admin/onboarding-requests/:inviteId/approve
 * Approves a SUBMITTED invite: generates OTP, activates restaurant + device,
 * marks invite APPROVED.
 * Body: { subscriptionPlan, maxDevices, trialDays? }
 */
router.post('/onboarding-requests/:inviteId/approve', requireRole('SUPER_ADMIN'), async (req, res) => {
    try {
        const { inviteId } = req.params;
        const { subscriptionPlan, maxDevices, trialDays } = req.body || {};

        if (!subscriptionPlan) {
            return res.status(400).json({ error: 'subscriptionPlan is required' });
        }

        const invite = await prisma.restaurant_invites.findUnique({
            where: { id: inviteId },
            include: { restaurants: true }
        });

        if (!invite) {
            return res.status(404).json({ error: 'Invite not found' });
        }
        if (invite.status !== 'SUBMITTED') {
            return res.status(409).json({ error: 'Invite is not in SUBMITTED status' });
        }
        if (invite.expires_at < new Date()) {
            return res.status(410).json({ error: 'Invite has expired' });
        }

        // Generate 6-digit OTP
        const otp = crypto.randomInt(100000, 999999).toString();
        const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
        const otpExpiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

        const trialEndsAt = trialDays ? new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000) : null;
        const subStatus = trialDays ? 'TRIAL' : 'ACTIVE';

        await prisma.$transaction(async (tx) => {
            // Mark invite APPROVED
            await tx.restaurant_invites.update({
                where: { id: inviteId },
                data: { status: 'APPROVED' }
            });

            // Update restaurant
            const restaurant = await tx.restaurants.update({
                where: { id: invite.restaurant_id! },
                data: {
                    approval_status: 'APPROVED',
                    subscription_plan: subscriptionPlan,
                    subscription_status: subStatus,
                    max_devices: maxDevices ?? 5,
                    ...(trialEndsAt ? { trial_ends_at: trialEndsAt } : {})
                }
            });

            // Activate submitted device
            if (invite.submitted_device_id) {
                await tx.registered_devices.update({
                    where: { id: invite.submitted_device_id },
                    data: {
                        device_status: 'ACTIVE',
                        approved_by: req.staffId ? String(req.staffId) : 'SAAS_ADMIN',
                        approved_at: new Date()
                    }
                });
            }

            // Store OTP on owner staff (find owner staff for this restaurant)
            const ownerStaff = await tx.staff.findFirst({
                where: { restaurant_id: invite.restaurant_id!, role: 'OWNER' }
            });
            if (ownerStaff) {
                await tx.staff.update({
                    where: { id: ownerStaff.id },
                    data: {
                        otp_hash: otpHash,
                        otp_expires_at: otpExpiresAt,
                        otp_attempts: 0
                    }
                });
            }

            await tx.audit_logs.create({
                data: {
                    restaurant_id: invite.restaurant_id!,
                    staff_id: req.staffId ? String(req.staffId) : undefined,
                    action_type: 'ONBOARDING_APPROVED',
                    entity_type: 'RESTAURANT',
                    entity_id: invite.restaurant_id,
                    details: {
                        subscription_plan: subscriptionPlan,
                        max_devices: maxDevices ?? 5,
                        trial_days: trialDays ?? null,
                        otp_expires_at: otpExpiresAt.toISOString()
                    },
                    performed_by_role: 'SUPER_ADMIN'
                }
            });

            return restaurant;
        });

        // OTP preview returned in response so HQ can copy/share it directly.
        // Email dispatch is intentionally non-blocking and graceful if SMTP unset.

        res.json({
            ok: true,
            restaurantId: invite.restaurant_id,
            deviceId: invite.submitted_device_id,
            otpPreview: otp
        });
    } catch (err: any) {
        console.error('[SUPER ADMIN] POST /onboarding-requests/:inviteId/approve error:', err.message);
        res.status(500).json({ error: 'Failed to approve onboarding request' });
    }
});

// ==========================================
// DEVICE MANAGEMENT (Task 07b — SUPER_ADMIN only)
// ==========================================

/**
 * GET /api/super-admin/devices
 * Lists all devices across tenants with quota counts.
 */
router.get('/devices', requireRole('SUPER_ADMIN'), async (_req, res) => {
    try {
        const devices = await prisma.registered_devices.findMany({
            include: {
                restaurants: { select: { id: true, name: true, max_devices: true } },
                staff: { select: { id: true, name: true, role: true } }
            },
            orderBy: { created_at: 'desc' },
            take: 500
        });

        // Compute active counts per restaurant
        const activeCounts: Record<string, number> = {};
        for (const d of devices) {
            if (d.device_status === 'ACTIVE' && d.restaurant_id) {
                activeCounts[d.restaurant_id] = (activeCounts[d.restaurant_id] || 0) + 1;
            }
        }

        const results = devices.map(d => ({
            id: d.id,
            restaurantId: d.restaurant_id,
            restaurantName: d.restaurants?.name || null,
            deviceName: d.device_name,
            deviceType: d.device_type,
            deviceMode: d.device_mode,
            deviceStatus: d.device_status,
            deviceFingerprint: d.device_fingerprint?.slice(0, 12) + '...',
            pairingCode: d.pairing_code,
            lastIp: d.last_ip,
            lastSeenAt: d.last_seen_at,
            createdAt: d.created_at,
            userId: d.user_id,
            userName: d.staff?.name || null,
            activeCount: activeCounts[d.restaurant_id] || 0,
            maxDevices: d.restaurants?.max_devices ?? 5,
            atLimit: (activeCounts[d.restaurant_id] || 0) >= (d.restaurants?.max_devices ?? 5)
        }));

        res.json(results);
    } catch (err: any) {
        console.error('[SUPER ADMIN] GET /devices error:', err.message);
        res.status(500).json({ error: 'Failed to list devices' });
    }
});

/**
 * POST /api/super-admin/devices/:id/approve
 * Approves a PENDING device if under device limit.
 */
router.post('/devices/:id/approve', requireRole('SUPER_ADMIN'), async (req, res) => {
    try {
        const { id } = req.params;

        const device = await prisma.registered_devices.findUnique({
            where: { id },
            include: { restaurants: { select: { id: true, max_devices: true } } }
        });

        if (!device) {
            return res.status(404).json({ error: 'Device not found' });
        }
        if (device.device_status !== 'PENDING') {
            return res.status(409).json({ error: 'Device is not in PENDING status' });
        }

        const activeCount = await prisma.registered_devices.count({
            where: {
                restaurant_id: device.restaurant_id,
                device_status: 'ACTIVE'
            }
        });
        const maxDevices = device.restaurants?.max_devices ?? 5;
        if (activeCount >= maxDevices) {
            return res.status(403).json({ error: 'Device limit reached', code: 'DEVICE_LIMIT_REACHED' });
        }

        await prisma.$transaction([
            prisma.registered_devices.update({
                where: { id },
                data: {
                    device_status: 'ACTIVE',
                    approved_by: req.staffId ? String(req.staffId) : 'SAAS_ADMIN',
                    approved_at: new Date()
                }
            }),
            prisma.audit_logs.create({
                data: {
                    restaurant_id: device.restaurant_id,
                    staff_id: req.staffId ? String(req.staffId) : undefined,
                    action_type: 'DEVICE_APPROVED',
                    entity_type: 'REGISTERED_DEVICE',
                    entity_id: id,
                    details: { device_name: device.device_name },
                    performed_by_role: 'SUPER_ADMIN'
                }
            })
        ]);

        res.json({ ok: true, deviceId: id });
    } catch (err: any) {
        console.error('[SUPER ADMIN] POST /devices/:id/approve error:', err.message);
        res.status(500).json({ error: 'Failed to approve device' });
    }
});

/**
 * POST /api/super-admin/devices/:id/revoke
 * Revokes a device, freeing its seat quota.
 */
router.post('/devices/:id/revoke', requireRole('SUPER_ADMIN'), async (req, res) => {
    try {
        const { id } = req.params;

        const device = await prisma.registered_devices.findUnique({
            where: { id },
            select: { id: true, restaurant_id: true, device_name: true, device_status: true }
        });

        if (!device) {
            return res.status(404).json({ error: 'Device not found' });
        }

        await prisma.$transaction([
            prisma.registered_devices.update({
                where: { id },
                data: {
                    device_status: 'REVOKED',
                    revoked_at: new Date(),
                    revoked_by: req.staffId ? String(req.staffId) : undefined
                }
            }),
            prisma.audit_logs.create({
                data: {
                    restaurant_id: device.restaurant_id,
                    staff_id: req.staffId ? String(req.staffId) : undefined,
                    action_type: 'DEVICE_REVOKED',
                    entity_type: 'REGISTERED_DEVICE',
                    entity_id: id,
                    details: { device_name: device.device_name },
                    performed_by_role: 'SUPER_ADMIN'
                }
            })
        ]);

        res.json({ ok: true, deviceId: id });
    } catch (err: any) {
        console.error('[SUPER ADMIN] POST /devices/:id/revoke error:', err.message);
        res.status(500).json({ error: 'Failed to revoke device' });
    }
});

/**
 * PATCH /api/super-admin/restaurants/:id/device-limit
 * Adjusts max_devices for a restaurant.
 * Body: { maxDevices }
 */
router.patch('/restaurants/:id/device-limit', requireRole('SUPER_ADMIN'), async (req, res) => {
    try {
        const { id } = req.params;
        const { maxDevices } = req.body || {};

        if (typeof maxDevices !== 'number' || maxDevices < 1 || maxDevices > 1000) {
            return res.status(400).json({ error: 'maxDevices must be a number between 1 and 1000' });
        }

        const restaurant = await prisma.restaurants.update({
            where: { id },
            data: { max_devices: maxDevices }
        });

        await prisma.audit_logs.create({
            data: {
                restaurant_id: id,
                staff_id: req.staffId ? String(req.staffId) : undefined,
                action_type: 'DEVICE_LIMIT_CHANGED',
                entity_type: 'RESTAURANT',
                entity_id: id,
                details: { max_devices: maxDevices },
                performed_by_role: 'SUPER_ADMIN'
            }
        });

        res.json({ ok: true, restaurantId: id, maxDevices: restaurant.max_devices });
    } catch (err: any) {
        console.error('[SUPER ADMIN] PATCH /restaurants/:id/device-limit error:', err.message);
        res.status(500).json({ error: 'Failed to update device limit' });
    }
});

export default router;