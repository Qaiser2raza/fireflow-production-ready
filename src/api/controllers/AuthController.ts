// src/api/controllers/AuthController.ts
import { Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { JwtService } from '../services/auth/JwtService';
import { EmailVerificationService } from '../services/EmailVerificationService';
import { refreshTokenService } from '../services/auth/RefreshTokenService';
import { StaffDeviceService } from '../services/auth/StaffDeviceService';
import { userSessionService, MAX_FAILED_LOGINS, ACCOUNT_LOCK_MINUTES } from '../services/auth/UserSessionService';
import {
  buildTenantAccessWarning,
  getTenantAccess,
  TENANT_ACCESS_BLOCKED_CODE,
} from '../services/tenant/getTenantAccess';
import { EmailTemplateService } from '../services/email/EmailTemplateService';
import { EmailDeliveryService } from '../services/email/EmailDeliveryService';
import { getEmailAdapter } from '../services/email/EmailAdapterFactory';
import { getPublicApiUrl } from '../../config/env';

// Shared bcrypt cost for every credential hash in the system (login, reset,
// provisioning). Provisioning imports this so identity hashes cannot drift.
export const BCRYPT_COST = 14;
const DUMMY_PIN_HASH = '$2b$12$GYLhc.xEurgMkyT0l46AZumEF7vrGJ0zgcZPyfk3OvFc6d0jY2CJy';
// Cost-14 hash of a random throwaway value. Comparing against it keeps the
// "email does not exist" path the same length as a real failed comparison.
const DUMMY_PASSWORD_HASH = '$2b$14$5Fb3WNZWDzVivHBXPkbexehd37QUDPeKXzP0Jxb8h1aWty9k8znxO';

// In-memory rate limiting trackers
const loginRateLimitTracker = new Map<string, number[]>();
const resendVerificationTracker = new Map<string, number[]>();
const resetPasswordRateLimitTracker = new Map<string, number[]>();

/**
 * HTML escape helper to safely embed untrusted inputs in HTML responses.
 */
export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Clears the in-memory auth rate-limit trackers.
 * Exported for regression tests only; the application never calls it.
 */
export function resetLoginRateLimitTrackersForTests(): void {
  loginRateLimitTracker.clear();
  resendVerificationTracker.clear();
  resetPasswordRateLimitTracker.clear();
}

export class AuthController {
  private prisma: PrismaClient;
  private jwtService: JwtService;
  private emailVerificationService: typeof EmailVerificationService;
  private staffDeviceService: StaffDeviceService;

  constructor(
    prisma: PrismaClient,
    jwtService: JwtService,
    emailVerificationService: typeof EmailVerificationService
  ) {
    this.prisma = prisma;
    this.jwtService = jwtService;
    this.emailVerificationService = emailVerificationService;
    this.staffDeviceService = new StaffDeviceService(prisma);

    // Bind methods to preserve `this` context when passed directly as Express handlers
    this.register = this.register.bind(this);
    this.login = this.login.bind(this);
    this.selectRestaurant = this.selectRestaurant.bind(this);
    this.verifyEmail = this.verifyEmail.bind(this);
    this.verifyEmailLink = this.verifyEmailLink.bind(this);
    this.resendVerification = this.resendVerification.bind(this);
    this.changePassword = this.changePassword.bind(this);
    this.requestPasswordReset = this.requestPasswordReset.bind(this);
    this.resetPassword = this.resetPassword.bind(this);
    this.listDevices = this.listDevices.bind(this);
    this.revokeDevice = this.revokeDevice.bind(this);
  }

  /**
   * Helper to check and record attempts in rate limiter
   */
  private checkRateLimit(tracker: Map<string, number[]>, key: string, maxAttempts: number, windowMs: number): boolean {
    const now = Date.now();
    const windowStart = now - windowMs;
    const timestamps = (tracker.get(key) || []).filter(ts => ts > windowStart);
    if (timestamps.length >= maxAttempts) {
      return false;
    }
    timestamps.push(now);
    tracker.set(key, timestamps);
    return true;
  }

  /**
   * Helper to validate password complexity
   * (Min 8 chars, at least 1 uppercase, 1 lowercase, 1 number)
   */
  private isPasswordStrong(password: string): boolean {
    if (!password || typeof password !== 'string' || password.length < 8) return false;
    const hasUpper = /[A-Z]/.test(password);
    const hasLower = /[a-z]/.test(password);
    const hasNumber = /[0-9]/.test(password);
    return hasUpper && hasLower && hasNumber;
  }

  /**
   * Helper to validate email format
   */
  private isEmailValid(email: string): boolean {
    if (!email || typeof email !== 'string') return false;
    const trimmed = email.trim();
    return trimmed.includes('@') && trimmed.includes('.');
  }

  /**
   * POST /api/auth/register
   * Registers a tenant staff member with email + password
   */
  async register(req: Request, res: Response): Promise<void> {
    try {
      const { email, password, name, role, pin } = req.body;
      const restaurant_id = (req as any).restaurantId;

      if (!name || typeof name !== 'string' || !name.trim()) {
        res.status(400).json({ error: 'Name is required' });
        return;
      }

      if (!restaurant_id || typeof restaurant_id !== 'string') {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }

      if (!role || typeof role !== 'string') {
        res.status(400).json({ error: 'role is required' });
        return;
      }

      if (!this.isEmailValid(email)) {
        res.status(400).json({ error: 'A valid email address is required' });
        return;
      }

      if (!this.isPasswordStrong(password)) {
        res.status(400).json({
          error: 'Password must be at least 8 characters long and contain at least one uppercase letter, one lowercase letter, and one number'
        });
        return;
      }

      const normalizedEmail = email.toLowerCase().trim();

      // Verify restaurant exists
      const restaurant = await this.prisma.restaurants.findUnique({
        where: { id: restaurant_id },
        select: { id: true, is_active: true }
      });

      if (!restaurant || !restaurant.is_active) {
        res.status(404).json({ error: 'Restaurant not found or inactive' });
        return;
      }

      // Check if staff member with that email already exists for this restaurant
      const existingStaff = await this.prisma.staff.findFirst({
        where: {
          restaurant_id,
          email: normalizedEmail
        }
      });

      if (existingStaff) {
        res.status(409).json({ error: 'A staff member with this email already exists for this restaurant' });
        return;
      }

      // Hash password with bcrypt cost 14
      const password_hash = await bcrypt.hash(password, BCRYPT_COST);

      if (pin !== undefined && (typeof pin !== 'string' || !/^\d{6}$/.test(pin))) {
        res.status(400).json({ error: 'PIN must be exactly 6 digits' });
        return;
      }
      const fastAuthPin = pin || Math.floor(100000 + Math.random() * 900000).toString();
      const hashedPin = await bcrypt.hash(fastAuthPin, 12);

      const staff = await this.prisma.staff.create({
        data: {
          restaurant_id,
          name: name.trim(),
          role: role.toUpperCase(),
          email: normalizedEmail,
          password_hash,
          pin: '', // Never store plaintext PIN
          hashed_pin: hashedPin,
          must_change_password: true,
          must_change_pin: true,
          is_email_verified: false,
          status: 'active',
        }
      });

      // Create an email verification token record (48h expiry)
      const verificationResult = await this.emailVerificationService.createVerificationEmail(
        normalizedEmail,
        staff.id,
        restaurant_id
      );

      // Dispatch the verification email in memory after the transaction commits.
      // The raw token is passed to the adapter and never persisted in the database.
      if (verificationResult.token && verificationResult.deliveryId) {
        // Atomically claim the delivery (PENDING → PROCESSING) so the inline
        // sender is the exclusive sender. The generic dispatcher never claims
        // email_verification deliveries.
        const claimed = await EmailDeliveryService.claimForInlineSend(verificationResult.deliveryId);
        if (!claimed) {
          await EmailDeliveryService.markFailed(
            verificationResult.deliveryId,
            'Delivery already claimed by another process'
          );
        } else {
          try {
            const rendered = await EmailTemplateService.renderVerificationEmail(
              verificationResult.tokenId,
              getPublicApiUrl(),
              verificationResult.token
            );
            const sendResult = await getEmailAdapter().send({
              to: rendered.to,
              verificationTokenId: verificationResult.tokenId,
              rawToken: verificationResult.token,
              template: 'email_verification',
              publicApiUrl: getPublicApiUrl(),
              deliveryId: verificationResult.deliveryId,
            });
            if (sendResult.ok) {
              await EmailDeliveryService.markSent(verificationResult.deliveryId, sendResult.provider_message_id);
            } else {
              await EmailDeliveryService.markFailed(verificationResult.deliveryId, sendResult.error);
            }
          } catch (dispatchErr) {
            await EmailDeliveryService.markFailed(
              verificationResult.deliveryId,
              (dispatchErr as Error)?.message || 'Dispatch failed'
            );
          }
        }
      }

      res.status(201).json({
        success: true,
        message: 'Registration successful. Please verify your email.',
        staffId: staff.id
      });
    } catch (err: any) {
      console.error('[AUTH_CONTROLLER] register error:', err);
      res.status(500).json({ error: 'Registration failed' });
    }
  }

  /**
   * POST /api/auth/login
   * Primary mode: email + password
   * Fast-auth mode: email + PIN (requires trusted device)
   */
  async login(req: Request, res: Response): Promise<void> {
    const ipAddress = req.ip || (req.headers['x-forwarded-for'] as string) || 'unknown';

    try {
      const { email, password, pin, otp, device_fingerprint, device_name } = req.body;

      if (!email || typeof email !== 'string') {
        res.status(400).json({ error: 'Email is required' });
        return;
      }

      const normalizedEmail = email.toLowerCase().trim();

      // Rate limit: max 5 attempts per 15 minutes per email
      const rateLimitAllowed = this.checkRateLimit(
        loginRateLimitTracker,
        `login:${normalizedEmail}`,
        5,
        15 * 60 * 1000
      );

      if (!rateLimitAllowed) {
        res.status(429).json({ error: 'Too many login attempts. Please try again in 15 minutes.' });
        return;
      }

      const isPasswordMode = typeof password === 'string' && password.length > 0;
      const isPinMode = typeof pin === 'string' && pin.length > 0;

      if (!isPasswordMode && !isPinMode) {
        res.status(400).json({ error: 'Password or PIN is required' });
        return;
      }
      if (isPasswordMode && isPinMode) {
        res.status(400).json({ error: 'Choose either password or PIN authentication' });
        return;
      }

      const device = StaffDeviceService.normalize({ fingerprint: device_fingerprint, name: device_name });

      // Cloud identity first: an owner account lives in `users` + `memberships`
      // and its session in `user_sessions`. Staff accounts that only exist in
      // `staff` (PIN or legacy email/password) fall through to the path below.
      if (isPasswordMode) {
        const user = await this.prisma.users.findUnique({
          where: { email: normalizedEmail },
          select: { id: true, email: true, name: true, is_active: true, email_verified_at: true, password_hash: true, failed_login_count: true, locked_until: true }
        });

        if (user) {
          await this.loginOwner(req, res, {
            user,
            password: password as string,
            device,
            ipAddress,
          });
          return;
        }

        // Unknown account: burn an equivalent bcrypt compare so response time
        // does not reveal whether the email exists.
        await bcrypt.compare(password as string, DUMMY_PASSWORD_HASH).catch(() => false);
      }

      // Look up staff by email
      const staff = await this.prisma.staff.findFirst({
        where: { email: normalizedEmail },
        include: {
          restaurants: {
            select: { id: true, name: true, slug: true, is_active: true, onboarding_status: true, approval_status: true }
          }
        }
      });

      if (!staff || !staff.restaurants || !staff.restaurants.is_active) {
        // Burn timing equalization compare matching the submitted auth mode
        if (isPinMode) {
          await bcrypt.compare(pin || '000000', DUMMY_PIN_HASH).catch(() => false);
        } else {
          await bcrypt.compare(password || '', DUMMY_PASSWORD_HASH).catch(() => false);
        }
        res.status(401).json({ error: 'Invalid credentials' });
        return;
      }

      const now = Date.now();

      // Check account lock (generic 401 + timing equalization + internal audit)
      if (staff.locked_until && staff.locked_until.getTime() > now) {
        if (isPinMode) {
          await bcrypt.compare(pin || '000000', staff.hashed_pin || DUMMY_PIN_HASH).catch(() => false);
        } else {
          await bcrypt.compare(password || '', staff.password_hash || DUMMY_PASSWORD_HASH).catch(() => false);
        }

        await this.prisma.audit_logs.create({
          data: {
            restaurant_id: staff.restaurant_id,
            staff_id: staff.id,
            action_type: 'STAFF_LOGIN_FAILED',
            entity_type: 'STAFF',
            entity_id: staff.id,
            details: {
              reason: 'account_locked',
              mode: isPasswordMode ? 'password' : 'pin',
              ip_address: ipAddress,
            },
          },
        });

        res.status(401).json({ error: 'Invalid credentials' });
        return;
      }

      if (staff.status?.toLowerCase() !== 'active') {
        res.status(403).json({ error: 'Account is inactive', code: 'STAFF_INACTIVE' });
        return;
      }

      // Task 04: same tenant status / trial check as the owner paths. A suspended
      // (READ_ONLY) tenant still signs in and sees the warning; only BLOCKED is
      // rejected, and reads are never blocked here.
      // Super Admin is never blocked by tenant status — manages all tenants.
      let tenantAccess = null;
      if (staff.role !== 'SUPER_ADMIN') {
        try {
          tenantAccess = await getTenantAccess(this.prisma, staff.restaurant_id);
        } catch {
          tenantAccess = null;
        }

        if (tenantAccess && tenantAccess.mode === 'BLOCKED') {
          res.status(403).json({
            error: 'This restaurant account is blocked. Please contact support.',
            code: TENANT_ACCESS_BLOCKED_CODE,
          });
          return;
        }

        // Task 07b: Invite-created restaurants start PENDING_APPROVAL; block login
        // until a SaaS admin approves the onboarding request.
        if (staff.restaurants.approval_status === 'PENDING_APPROVAL') {
          res.status(403).json({
            error: 'This restaurant is pending approval. Please contact support.',
            code: 'TENANT_PENDING_APPROVAL'
          });
          return;
        }
      }

      // Check email verification status
      if (!staff.is_email_verified) {
        // Only invite-submitted owners with a pending OTP go through the OTP flow.
        // Existing users with email_verified=false but no OTP hash get the legacy error.
        if (!staff.otp_hash) {
          res.status(403).json({
            error: 'Please verify your email address before logging in.',
            code: 'EMAIL_NOT_VERIFIED'
          });
          return;
        }

        // OTP not yet provided → ask the frontend to prompt for it
        if (!otp) {
          res.status(202).json({
            error: 'Email verification required',
            code: 'OTP_REQUIRED',
            email: staff.email
          });
          return;
        }

        // OTP provided: verify sha256(otp) against stored hash
        if (!staff.otp_expires_at || staff.otp_expires_at < new Date()) {
          res.status(403).json({
            error: 'No valid OTP on file. Request a new one.',
            code: 'OTP_NOT_FOUND'
          });
          return;
        }
        if (staff.otp_attempts >= 5) {
          res.status(403).json({
            error: 'Too many OTP attempts. Request a new one.',
            code: 'OTP_ATTEMPTS_EXCEEDED'
          });
          return;
        }

        const otpMatch = crypto.createHash('sha256').update(otp).digest('hex') === staff.otp_hash;
        if (!otpMatch) {
          await this.prisma.staff.update({
            where: { id: staff.id },
            data: { otp_attempts: (staff.otp_attempts || 0) + 1 }
          });
          await this.prisma.audit_logs.create({
            data: {
              restaurant_id: staff.restaurant_id,
              staff_id: staff.id,
              action_type: 'STAFF_LOGIN_FAILED',
              entity_type: 'STAFF',
              entity_id: staff.id,
              details: { reason: 'otp_mismatch', attempts: (staff.otp_attempts || 0) + 1 },
              ip_address: ipAddress
            }
          });
          res.status(403).json({
            error: 'Invalid verification code',
            code: 'OTP_INVALID'
          });
          return;
        }

        // OTP matched: mark email verified, clear OTP fields
        await this.prisma.staff.update({
          where: { id: staff.id },
          data: {
            is_email_verified: true,
            otp_hash: null,
            otp_expires_at: null,
            otp_attempts: 0
          }
        });
      }

      // Handle PRIMARY MODE (Email + Password)
      if (isPasswordMode) {
        if (!staff.password_hash) {
          // No password hash configured yet
          await bcrypt.compare(password, DUMMY_PASSWORD_HASH).catch(() => false);
          res.status(401).json({ error: 'Invalid credentials' });
          return;
        }

        const passwordMatch = await bcrypt.compare(password, staff.password_hash);
        if (!passwordMatch) {
          const newFailed = (staff.failed_login_count || 0) + 1;
          const updateData: any = { failed_login_count: newFailed };
          if (newFailed >= 5) {
            updateData.locked_until = new Date(now + 30 * 60 * 1000); // 30 mins
          }
          await this.prisma.staff.update({ where: { id: staff.id }, data: updateData });

          res.status(401).json({ error: 'Invalid credentials' });
          return;
        }
      }

      // Handle FAST-AUTH MODE (Email + PIN)
      if (isPinMode) {
        if (!device || !await this.staffDeviceService.isTrusted(staff.id, staff.restaurant_id, device.fingerprint)) {
          await bcrypt.compare(pin, staff.hashed_pin || DUMMY_PIN_HASH).catch(() => false);

          await this.prisma.audit_logs.create({
            data: {
              restaurant_id: staff.restaurant_id,
              staff_id: staff.id,
              action_type: 'STAFF_LOGIN_FAILED',
              entity_type: 'STAFF',
              entity_id: staff.id,
              details: {
                reason: 'device_not_trusted',
                mode: 'pin',
                ip_address: ipAddress,
              },
            },
          });

          res.status(401).json({ error: 'Invalid credentials' });
          return;
        }

        if (!staff.hashed_pin) {
          await bcrypt.compare(pin, DUMMY_PIN_HASH).catch(() => false);
          res.status(401).json({ error: 'Invalid credentials' });
          return;
        }

        const pinMatch = await bcrypt.compare(pin, staff.hashed_pin);
        if (!pinMatch) {
          const newFailed = (staff.failed_login_count || 0) + 1;
          const updateData: any = { failed_login_count: newFailed };
          if (newFailed >= 5) {
            updateData.locked_until = new Date(now + 30 * 60 * 1000);
          }
          await this.prisma.staff.update({ where: { id: staff.id }, data: updateData });

          res.status(401).json({ error: 'Invalid credentials' });
          return;
        }

        if (staff.pin_expires_at && staff.pin_expires_at.getTime() <= now) {
          await this.prisma.audit_logs.create({
            data: {
              restaurant_id: staff.restaurant_id,
              staff_id: staff.id,
              action_type: 'STAFF_LOGIN_FAILED',
              entity_type: 'STAFF',
              entity_id: staff.id,
              details: {
                reason: 'pin_expired',
                mode: 'pin',
                ip_address: ipAddress,
              },
            },
          });

          res.status(403).json({
            error: 'PIN_EXPIRED',
            code: 'PIN_EXPIRED',
            message: 'This PIN has expired and cannot be used. Request a new PIN from FireFlow support.',
          });
          return;
        }
      }

      let deviceTrusted = device
        ? await this.staffDeviceService.isTrusted(staff.id, staff.restaurant_id, device.fingerprint)
        : false;

      // Password login alone never auto-trusts a terminal. Only an explicit
      // owner/manager trust action (`POST /api/terminals/trust`) grants PIN trust.
      if (isPinMode && device) {
        await this.staffDeviceService.touch(staff.id, staff.restaurant_id, device.fingerprint);
      }

      // Task 07b: Device governance on login.
      // When device_fingerprint is supplied and no registered device exists,
      // create a PENDING device (subject to max_devices quota). Backward
      // compatible: logins without device_fingerprint outside cloud mode
      // skip device checks entirely.
      const deviceRecord = device
        ? await this.prisma.registered_devices.findFirst({
            where: {
              restaurant_id: staff.restaurant_id,
              device_fingerprint: device.fingerprint
            }
          })
        : null;

      if (device) {
        // Super Admin bypasses device governance — always auto-activated and trusted.
        // Do NOT touch registered_devices when restaurant_id is null/empty (non-null FK).
        if (staff.role === 'SUPER_ADMIN') {
          if (staff.restaurant_id) {
            if (!deviceRecord) {
              await this.prisma.registered_devices.create({
                data: {
                  restaurant_id: staff.restaurant_id,
                  staff_id: staff.id,
                  device_name: device?.name || 'HQ Super Admin Device',
                  device_fingerprint: device.fingerprint,
                  device_mode: 'PERSONAL_DEVICE',
                  user_id: staff.id,
                  device_status: 'ACTIVE',
                  device_external_id: crypto.randomBytes(16).toString('hex'),
                  last_ip: ipAddress,
                  last_seen_at: new Date()
                },
              });
            } else if (deviceRecord.device_status !== 'ACTIVE') {
              await this.prisma.registered_devices.update({
                where: { id: deviceRecord.id },
                data: { device_status: 'ACTIVE', last_seen_at: new Date(), last_ip: ipAddress }
              });
            }
          }
          deviceTrusted = true;
        } else {
          if (!deviceRecord) {
            // No registered device for this fingerprint — check quota and create PENDING.
            const restaurant = await this.prisma.restaurants.findUnique({
              where: { id: staff.restaurant_id },
              select: { max_devices: true }
            });
            const activeCount = await this.prisma.registered_devices.count({
              where: { restaurant_id: staff.restaurant_id, device_status: 'ACTIVE' }
            });
            const maxDevices = restaurant?.max_devices ?? 5;
            if (activeCount >= maxDevices) {
              res.status(403).json({
                error: 'Device limit reached for this restaurant.',
                code: 'DEVICE_LIMIT_REACHED'
              });
              return;
            }
            const pairingCode = 'FF-' + crypto.randomBytes(3).toString('hex').toUpperCase();
            const newDevice = await this.prisma.registered_devices.create({
              data: {
                restaurant_id: staff.restaurant_id,
                staff_id: staff.id,
                device_name: device?.name || 'Unknown Device',
                device_fingerprint: device.fingerprint,
                device_type: undefined,
                device_mode: 'PERSONAL_DEVICE',
                user_id: staff.id,
                device_status: 'PENDING',
                device_external_id: crypto.randomBytes(16).toString('hex'),
                pairing_code: pairingCode,
                last_ip: ipAddress,
                last_seen_at: new Date()
              },
            });
            await this.prisma.audit_logs.create({
              data: {
                restaurant_id: staff.restaurant_id,
                staff_id: staff.id,
                action_type: 'DEVICE_PENDING_APPROVAL',
                entity_type: 'REGISTERED_DEVICE',
                details: { pairing_code: pairingCode, device_name: device?.name },
                ip_address: ipAddress
              }
            });
            res.status(202).json({
              status: 'DEVICE_PENDING_APPROVAL',
              deviceId: newDevice.id,
              pairingCode,
              message: 'Device created pending approval. Please contact your restaurant admin.'
            });
            return;
          }

          if (deviceRecord.device_status === 'REVOKED') {
            await this.prisma.audit_logs.create({
              data: {
                restaurant_id: staff.restaurant_id,
                staff_id: staff.id,
                action_type: 'STAFF_LOGIN_FAILED',
                entity_type: 'STAFF',
                entity_id: staff.id,
                details: { reason: 'device_revoked', device_id: deviceRecord.id },
                ip_address: ipAddress
              }
            });
            res.status(403).json({
              error: 'This device has been revoked. Please contact support.',
              code: 'DEVICE_REVOKED'
            });
            return;
          }
          if (deviceRecord.device_status === 'ACTIVE') {
            if (deviceRecord.device_mode === 'PERSONAL_DEVICE' && deviceRecord.user_id && deviceRecord.user_id !== staff.id) {
              res.status(403).json({
                error: 'This device is assigned to another user.',
                code: 'DEVICE_ASSIGNED_TO_OTHER_USER'
              });
              return;
            }
            // Update last_seen_at and last_ip
            await this.prisma.registered_devices.update({
              where: { id: deviceRecord.id },
              data: { last_seen_at: new Date(), last_ip: ipAddress }
            });
          }
          // PENDING devices fall through — token generation will be skipped below
        }
      }

      const lastLoginAt = new Date();
      await this.prisma.staff.update({
        where: { id: staff.id },
        data: {
          last_login: lastLoginAt,
          failed_login_count: 0,
          locked_until: null
        }
      });

      // Generate Access and Refresh tokens
      // Super Admin accounts must always have a restaurant_id (HQ) for token generation.
      // If a SUPER_ADMIN has no restaurant_id, attach them to the HQ restaurant so
      // refresh_tokens and audit_logs (both non-null FK to restaurants) can be written.
      if (!staff.restaurant_id && staff.role === 'SUPER_ADMIN') {
        const hqRestaurant = await this.prisma.restaurants.upsert({
          where: { slug: 'fireflow-hq' },
          update: { name: 'Fireflow HQ', is_active: true },
          create: {
            name: 'Fireflow HQ',
            slug: 'fireflow-hq',
            currency: 'PKR',
            address: 'System Management',
            phone: '0000000000',
            is_active: true,
            subscription_status: 'ACTIVE',
            subscription_plan: 'PREMIUM',
          },
        });
        await this.prisma.staff.update({
          where: { id: staff.id },
          data: { restaurant_id: hqRestaurant.id },
        });
        staff.restaurant_id = hqRestaurant.id;
      }

      if (!staff.restaurant_id) {
        res.status(403).json({
          error: 'Account is not configured with a headquarters restaurant.',
          code: 'SUPER_ADMIN_NO_HQ',
        });
        return;
      }

      const accessToken = this.jwtService.generateAccessToken(
        staff.id,
        staff.restaurant_id,
        staff.role,
        staff.name
      );

      const { token: refreshToken } = await refreshTokenService.createStaffRefreshToken(
        staff.id,
        staff.restaurant_id
      );

      await this.prisma.audit_logs.create({
        data: {
          restaurant_id: staff.restaurant_id,
          staff_id: staff.id,
          action_type: 'STAFF_LOGIN',
          entity_type: 'STAFF',
          entity_id: staff.id,
          details: {
            mode: isPasswordMode ? 'password' : 'pin',
            ip_address: ipAddress
          }
        }
      });

      res.json({
        success: true,
        accessToken,
        refreshToken,
        staff: {
          id: staff.id,
          name: staff.name,
          email: staff.email,
          role: staff.role,
          restaurant_id: staff.restaurant_id,
          status: staff.status,
          must_change_password: staff.must_change_password === true,
          must_change_pin: staff.must_change_pin === true,
          is_email_verified: staff.is_email_verified,
          last_login: lastLoginAt
        },
        device: { trusted: deviceTrusted, enrolled: false },
        restaurant: staff.restaurants,
        // Task 04: null for a fully entitled tenant, otherwise a banner payload.
        warning: tenantAccess ? buildTenantAccessWarning(tenantAccess) : null,
        tokens: {
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_in: 15 * 60
        }
      });
    } catch (err: any) {
      console.error('[AUTH LOGIN 500]', err);
      res.status(500).json({ error: 'Login failed' });
    }
  }

  /**
   * Cloud-identity login: `users` + `memberships` + `user_sessions`.
   *
   * Runs only when a `users` row exists for the email. Staff-only accounts are
   * untouched and keep using the legacy staff path in `login`.
   */
  private async loginOwner(
    req: Request,
    res: Response,
    ctx: {
      user: {
        id: string;
        email: string;
        name: string;
        is_active: boolean;
        email_verified_at: Date | null;
        password_hash: string;
        failed_login_count: number;
        locked_until: Date | null;
      };
      password: string;
      device: { fingerprint: string; name?: string } | null;
      ipAddress: string;
    }
  ): Promise<void> {
    const { user, password, device, ipAddress } = ctx;
    const now = Date.now();

    if (user.locked_until && user.locked_until.getTime() > now) {
      res.status(403).json({
        error: 'Account is temporarily locked due to multiple failed attempts. Please try again later.',
        code: 'ACCOUNT_LOCKED',
      });
      return;
    }

    const passwordMatch = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatch) {
      const failed = (user.failed_login_count || 0) + 1;
      await this.prisma.users.update({
        where: { id: user.id },
        data: {
          failed_login_count: failed,
          locked_until: failed >= MAX_FAILED_LOGINS ? new Date(now + ACCOUNT_LOCK_MINUTES * 60 * 1000) : null,
        },
      });
      // Identical response for a wrong password and an unknown account.
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }

    if (!user.is_active) {
      res.status(403).json({ error: 'Account is inactive', code: 'ACCOUNT_INACTIVE' });
      return;
    }

    if (!user.email_verified_at) {
      res.status(403).json({
        error: 'Please verify your email address before logging in.',
        code: 'EMAIL_NOT_VERIFIED',
      });
      return;
    }

    const memberships = await this.prisma.memberships.findMany({
      where: { user_id: user.id },
      include: {
        restaurant: {
          select: { id: true, name: true, slug: true, is_active: true, onboarding_status: true },
        },
      },
      orderBy: { created_at: 'asc' },
    });

    if (memberships.length === 0) {
      res.status(403).json({
        error: 'This account is not a member of any restaurant yet.',
        code: 'NO_MEMBERSHIP',
      });
      return;
    }

    await this.prisma.users.update({
      where: { id: user.id },
      data: { failed_login_count: 0, locked_until: null, last_login_at: new Date() },
    });

    // Two or more workspaces: no session yet, only a short-lived
    // single-purpose selection token.
    if (memberships.length > 1) {
      const selectionToken = this.jwtService.generateSelectionToken(user.id);
      res.status(200).json({
        requires_restaurant_selection: true,
        restaurants: memberships.map((m) => ({
          restaurant_id: m.restaurant_id,
          name: m.restaurant.name,
          slug: m.restaurant.slug,
          role: m.role,
        })),
        selection_token: selectionToken,
      });
      return;
    }

    await this.issueOwnerSession(req, res, user, memberships[0], device, ipAddress);
  }

  /**
   * POST /api/auth/select-restaurant
   * Second step for accounts that belong to more than one restaurant.
   */
  async selectRestaurant(req: Request, res: Response): Promise<void> {
    try {
      const { selection_token, restaurant_id, device_fingerprint, device_name } = req.body;
      const ipAddress = req.ip || (req.headers['x-forwarded-for'] as string) || 'unknown';

      if (!selection_token || typeof selection_token !== 'string') {
        res.status(400).json({ error: 'selection_token is required' });
        return;
      }
      if (!restaurant_id || typeof restaurant_id !== 'string') {
        res.status(400).json({ error: 'restaurant_id is required' });
        return;
      }

      const decoded = this.jwtService.verifySelectionToken(selection_token);
      if (!decoded.valid || !decoded.payload) {
        res.status(401).json({
          error: 'Restaurant selection is invalid or has expired. Please sign in again.',
          code: 'INVALID_SELECTION_TOKEN',
        });
        return;
      }

      const user = await this.prisma.users.findUnique({
        where: { id: decoded.payload.userId },
        select: { id: true, email: true, name: true, is_active: true, email_verified_at: true },
      });

      if (!user || !user.is_active || !user.email_verified_at) {
        res.status(401).json({
          error: 'Restaurant selection is invalid or has expired. Please sign in again.',
          code: 'INVALID_SELECTION_TOKEN',
        });
        return;
      }

      // Membership is the authority: a foreign restaurant_id is rejected.
      const membership = await this.prisma.memberships.findFirst({
        where: { user_id: user.id, restaurant_id },
        include: {
          restaurant: {
            select: { id: true, name: true, slug: true, is_active: true, onboarding_status: true },
          },
        },
      });

      if (!membership) {
        res.status(403).json({
          error: 'You do not have access to this restaurant.',
          code: 'NO_MEMBERSHIP_FOR_RESTAURANT',
        });
        return;
      }

      const device = StaffDeviceService.normalize({ fingerprint: device_fingerprint, name: device_name });
      await this.issueOwnerSession(req, res, user, membership, device, ipAddress);
    } catch (err: any) {
      console.error('[AUTH_CONTROLLER] selectRestaurant error:', err.message);
      res.status(500).json({ error: 'Restaurant selection failed' });
    }
  }

  /**
   * Issues the owner session: an access token with the exact staff claims the
   * app already expects, plus a `user_sessions` row whose raw token only ever
   * travels in an httpOnly cookie.
   */
  private async issueOwnerSession(
    req: Request,
    res: Response,
    user: { id: string; email: string; name: string },
    membership: { restaurant_id: string; staff_id: string | null; role: string; restaurant: { id: string; name: string; slug: string | null; is_active: boolean; onboarding_status: string } },
    device: { fingerprint: string; name?: string } | null,
    ipAddress: string
  ): Promise<void> {
    if (!membership.staff_id) {
      res.status(403).json({
        error: 'This account is not linked to a staff profile in this restaurant yet.',
        code: 'STAFF_LINK_MISSING',
      });
      return;
    }

    const staff = await this.prisma.staff.findUnique({
      where: { id: membership.staff_id },
      select: {
        id: true,
        restaurant_id: true,
        name: true,
        role: true,
        status: true,
        must_change_pin: true,
        is_email_verified: true,
        last_login: true,
      },
    });

    if (!staff || staff.restaurant_id !== membership.restaurant_id) {
      res.status(403).json({
        error: 'The staff profile linked to this membership is no longer available.',
        code: 'STAFF_LINK_MISSING',
      });
      return;
    }

    if (staff.status !== 'active') {
      res.status(403).json({ error: 'Account is inactive', code: 'STAFF_INACTIVE' });
      return;
    }

    if (!membership.restaurant.is_active) {
      res.status(403).json({ error: 'Restaurant is inactive', code: 'RESTAURANT_INACTIVE' });
      return;
    }

    // Task 04: the single tenant status / trial check — after the membership is
    // resolved, before any session is issued. Only BLOCKED rejects; a suspended
    // (READ_ONLY) or grace-period tenant still gets a session plus a warning.
    let tenantAccess;
    try {
      tenantAccess = await getTenantAccess(this.prisma, membership.restaurant_id);
    } catch {
      tenantAccess = null;
    }

    if (tenantAccess && tenantAccess.mode === 'BLOCKED') {
      res.status(403).json({
        error: 'This restaurant account is blocked. Please contact support.',
        code: TENANT_ACCESS_BLOCKED_CODE,
      });
      return;
    }

    const accessToken = this.jwtService.generateAccessToken(
      staff.id,
      membership.restaurant_id,
      staff.role,
      staff.name
    );

    const issued = await userSessionService.createUserSession({
      userId: user.id,
      // Task 03b: the session is bound to the chosen restaurant, so a refresh can
      // never silently switch tenant.
      restaurantId: membership.restaurant_id,
      userAgent: (req.headers['user-agent'] as string) || null,
      ipAddress,
    });

    // Raw refresh token: cookie only, never in the response body.
    userSessionService.setRefreshCookie(res, issued.token);

    // Password login never implicitly trusts a terminal for fast PIN switching.
    const deviceTrusted = device
      ? await this.staffDeviceService.isTrusted(staff.id, membership.restaurant_id, device.fingerprint)
      : false;

    const lastLogin = new Date();
    await this.prisma.staff.update({
      where: { id: staff.id },
      data: { last_login: lastLogin, failed_login_count: 0, locked_until: null },
    });

    await this.prisma.audit_logs.create({
      data: {
        restaurant_id: membership.restaurant_id,
        staff_id: staff.id,
        action_type: 'USER_LOGIN',
        entity_type: 'USER',
        entity_id: user.id,
        details: {
          membership_role: membership.role,
          ip_address: ipAddress,
        },
      },
    });

    res.json({
      success: true,
      accessToken,
      staff: {
        id: staff.id,
        name: staff.name,
        email: user.email,
        role: staff.role,
        restaurant_id: membership.restaurant_id,
        status: staff.status,
        must_change_password: false,
        must_change_pin: staff.must_change_pin === true,
        is_email_verified: staff.is_email_verified,
        last_login: lastLogin,
      },
      device: { trusted: deviceTrusted, enrolled: false },
      restaurant: membership.restaurant,
      // Task 04: null for a fully entitled tenant, otherwise a banner payload.
      warning: tenantAccess ? buildTenantAccessWarning(tenantAccess) : null,
      tokens: {
        access_token: accessToken,
        expires_in: 15 * 60,
      },
    });
  }

  /** List trusted devices for the authenticated staff member or a manager's tenant staff. */
  async listDevices(req: Request, res: Response): Promise<void> {
    const actorId = (req as any).staffId;
    const restaurantId = (req as any).restaurantId;
    const targetStaffId = req.params.staffId;
    if (!actorId || !restaurantId || !targetStaffId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (actorId !== targetStaffId && !['MANAGER', 'ADMIN', 'SUPER_ADMIN'].includes(String((req as any).role).toUpperCase())) {
      res.status(403).json({ error: 'Insufficient permissions' });
      return;
    }
    const target = await this.prisma.staff.findFirst({ where: { id: targetStaffId, restaurant_id: restaurantId }, select: { id: true } });
    if (!target) {
      res.status(404).json({ error: 'Staff member not found' });
      return;
    }
    res.json({ devices: await this.staffDeviceService.list(targetStaffId, restaurantId) });
  }

  /** Revoke a trusted device within the authenticated tenant only. */
  async revokeDevice(req: Request, res: Response): Promise<void> {
    const actorId = (req as any).staffId;
    const restaurantId = (req as any).restaurantId;
    const targetStaffId = req.params.staffId;
    const deviceId = req.params.deviceId;
    if (!actorId || !restaurantId || !targetStaffId || !deviceId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (actorId !== targetStaffId && !['MANAGER', 'ADMIN', 'SUPER_ADMIN'].includes(String((req as any).role).toUpperCase())) {
      res.status(403).json({ error: 'Insufficient permissions' });
      return;
    }
    if (!await this.staffDeviceService.revoke(deviceId, targetStaffId, restaurantId)) {
      res.status(404).json({ error: 'Trusted device not found' });
      return;
    }
    await this.prisma.audit_logs.create({ data: { restaurant_id: restaurantId, staff_id: actorId, action_type: 'STAFF_DEVICE_REVOKED', entity_type: 'STAFF_DEVICE', entity_id: deviceId, details: { target_staff_id: targetStaffId } } });
    res.json({ success: true });
  }

  /**
   * Applies the result of a successful token verification.
   *
   * A verified email is recorded on the cloud identity row (`users`), which is
   * what the owner login path reads. The `staff` flag is kept in step for
   * staff-only accounts registered through /api/auth/register.
   */
  private async applyVerification(email: string, staffId?: string | null): Promise<void> {
    const normalizedEmail = email.toLowerCase();

    // Owner invite state row (cloud provisioning ledger).
    await this.prisma.owner_invites.updateMany({
      where: {
        email: normalizedEmail,
        state: 'INVITE_PENDING'
      },
      data: {
        state: 'VERIFIED',
        updated_at: new Date()
      }
    });

    await this.prisma.users.update({
      where: { email: normalizedEmail },
      data: { email_verified_at: new Date() }
    }).catch(() => {});

    // Staff rows registered through the tenant-scoped registration route have
    // no `users` identity, so the staff flag still has to move for them.
    if (staffId) {
      await this.prisma.staff.update({
        where: { id: staffId },
        data: { is_email_verified: true }
      }).catch(() => {});
    } else {
      await this.prisma.staff.updateMany({
        where: { email: normalizedEmail },
        data: { is_email_verified: true }
      }).catch(() => {});
    }
  }

  /**
   * POST /api/auth/verify-email
   * Consumes a single-use verification token and marks account/invite/staff verified.
   * Accepts JSON payloads ({ token }) or form submissions (application/x-www-form-urlencoded).
   * Returns JSON for API clients or a rendered HTML confirmation page for browser clients.
   */
  async verifyEmail(req: Request, res: Response): Promise<void> {
    const wantsHtml = Boolean(
      (typeof req.is === 'function' && req.is('application/x-www-form-urlencoded')) ||
      (typeof req.headers?.accept === 'string' && req.headers.accept.includes('text/html'))
    );

    const renderHtmlResponse = (status: number, title: string, message: string, ok: boolean) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      const page = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,sans-serif;background:#020617;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><main style="max-width:32rem;padding:2rem;border:1px solid #1e293b;border-radius:1rem;background:#0f172a"><h1 style="font-size:1.25rem;margin:0 0 .75rem;color:${ok ? '#34d399' : '#f87171'}">${escapeHtml(title)}</h1><p style="font-size:.875rem;line-height:1.6;margin:0">${escapeHtml(message)}</p></main></body></html>`;
      res.status(status).type('text/html').send(page);
    };

    try {
      const token = req.body?.token;
      if (!token || typeof token !== 'string' || !token.trim()) {
        if (wantsHtml) {
          renderHtmlResponse(400, 'Verification failed', 'Verification token is required', false);
        } else {
          res.status(400).json({ error: 'Verification token is required' });
        }
        return;
      }

      const result = await this.emailVerificationService.verifyToken(token.trim());
      if (!result.valid || !result.email) {
        if (wantsHtml) {
          renderHtmlResponse(
            400,
            'Verification failed',
            result.error || 'This verification link is invalid or has expired. Request a new one from the sign-in screen.',
            false
          );
        } else {
          res.status(400).json({ error: result.error || 'Invalid or expired verification token' });
        }
        return;
      }

      await this.applyVerification(result.email, result.staffId);

      if (wantsHtml) {
        renderHtmlResponse(
          200,
          'Email verified',
          'Your account is verified. You can now sign in with your email and password.',
          true
        );
      } else {
        res.json({
          success: true,
          message: 'Email verified successfully',
          email: result.email
        });
      }
    } catch (err: any) {
      console.error('[AUTH_CONTROLLER] verifyEmail error:', err);
      if (wantsHtml) {
        renderHtmlResponse(500, 'Verification failed', 'Email verification failed', false);
      } else {
        res.status(500).json({ error: 'Email verification failed' });
      }
    }
  }

  /**
   * GET /api/auth/verify-email?token=...
   * Entry point for verification links in emails.
   * Strictly read-only: does not consume tokens, does not mutate account
   * or invitation state, and does not query the database (preventing oracle probing).
   * Renders an explicit confirmation page with a form that submits POST /api/auth/verify-email.
   * Sets Cache-Control: no-store and Referrer-Policy: no-referrer.
   */
  async verifyEmailLink(req: Request, res: Response): Promise<void> {
    const token = typeof req.query?.token === 'string' ? req.query.token : '';

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const statusPage = (title: string, message: string, ok: boolean) =>
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,sans-serif;background:#020617;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><main style="max-width:32rem;padding:2rem;border:1px solid #1e293b;border-radius:1rem;background:#0f172a"><h1 style="font-size:1.25rem;margin:0 0 .75rem;color:${ok ? '#34d399' : '#f87171'}">${escapeHtml(title)}</h1><p style="font-size:.875rem;line-height:1.6;margin:0">${escapeHtml(message)}</p></main></body></html>`;

    if (!token || !token.trim()) {
      res.status(400).type('text/html').send(statusPage('Verification link invalid', 'This link is missing its verification token.', false));
      return;
    }

    const escapedToken = escapeHtml(token.trim());
    const confirmPage = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Confirm Email Verification</title></head><body style="font-family:system-ui,sans-serif;background:#020617;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><main style="max-width:32rem;padding:2rem;border:1px solid #1e293b;border-radius:1rem;background:#0f172a;text-align:center"><h1 style="font-size:1.25rem;margin:0 0 .75rem;color:#f8fafc">Confirm Email Verification</h1><p style="font-size:.875rem;line-height:1.6;margin:0 0 1.5rem;color:#94a3b8">Click the button below to complete verifying your email address.</p><form method="POST" action="/api/auth/verify-email"><input type="hidden" name="token" value="${escapedToken}" /><button type="submit" style="background:#3b82f6;color:#ffffff;border:none;border-radius:0.5rem;padding:0.75rem 1.5rem;font-size:0.875rem;font-weight:600;cursor:pointer">Confirm email</button></form></main></body></html>`;

    res.status(200).type('text/html').send(confirmPage);
  }

  /**
   * POST /api/auth/resend-verification
   */
  async resendVerification(req: Request, res: Response): Promise<void> {
    try {
      const { email } = req.body;
      if (!this.isEmailValid(email)) {
        res.status(400).json({ error: 'A valid email address is required' });
        return;
      }

      const normalizedEmail = email.toLowerCase().trim();

      const allowed = this.checkRateLimit(
        resendVerificationTracker,
        `resend:${normalizedEmail}`,
        3,
        60 * 60 * 1000
      );

      if (!allowed) {
        res.status(429).json({
          error: 'Too many verification requests. Please wait an hour before requesting another email.'
        });
        return;
      }

      const [invite, staff] = await Promise.all([
        this.prisma.owner_invites.findFirst({
          where: { email: normalizedEmail }
        }),
        this.prisma.staff.findFirst({
          where: { email: normalizedEmail }
        })
      ]);

      if (invite || staff) {
        const verificationResult = await this.emailVerificationService.createVerificationEmail(
          normalizedEmail,
          staff?.id || null,
          invite?.restaurant_id || staff?.restaurant_id || null
        );

        // Dispatch the verification email in memory after the transaction commits.
        if (verificationResult.token && verificationResult.deliveryId) {
          const claimed = await EmailDeliveryService.claimForInlineSend(verificationResult.deliveryId);
          if (!claimed) {
            await EmailDeliveryService.markFailed(
              verificationResult.deliveryId,
              'Delivery already claimed by another process'
            );
          } else {
            try {
              const rendered = await EmailTemplateService.renderVerificationEmail(
                verificationResult.tokenId,
                getPublicApiUrl(),
                verificationResult.token
              );
              const sendResult = await getEmailAdapter().send({
                to: rendered.to,
                verificationTokenId: verificationResult.tokenId,
                rawToken: verificationResult.token,
                template: 'email_verification',
                publicApiUrl: getPublicApiUrl(),
                deliveryId: verificationResult.deliveryId,
              });
              if (sendResult.ok) {
                await EmailDeliveryService.markSent(verificationResult.deliveryId, sendResult.provider_message_id);
              } else {
                await EmailDeliveryService.markFailed(verificationResult.deliveryId, sendResult.error);
              }
            } catch (dispatchErr) {
              await EmailDeliveryService.markFailed(
                verificationResult.deliveryId,
                (dispatchErr as Error)?.message || 'Dispatch failed'
              );
            }
          }
        }
      }

      res.json({
        success: true,
        message: 'Verification email resent'
      });
    } catch (err: any) {
      console.error('[AUTH_CONTROLLER] resendVerification error:', err);
      res.status(500).json({ error: 'Failed to process resend request' });
    }
  }

  /**
   * POST /api/auth/change-password
   * Requires authenticated tenant staff
   */
  async changePassword(req: Request, res: Response): Promise<void> {
    try {
      const staffId = (req as any).staffId;
      const restaurantId = (req as any).restaurantId;

      if (!staffId) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }

      const { current_password, new_password } = req.body;

      if (!current_password || typeof current_password !== 'string') {
        res.status(400).json({ error: 'Current password is required' });
        return;
      }

      if (!this.isPasswordStrong(new_password)) {
        res.status(400).json({
          error: 'New password must be at least 8 characters long and contain at least one uppercase letter, one lowercase letter, and one number'
        });
        return;
      }

      const staff = await this.prisma.staff.findUnique({
        where: { id: staffId },
        select: { id: true, password_hash: true, restaurant_id: true }
      });

      if (!staff || !staff.password_hash) {
        res.status(401).json({ error: 'Invalid current credentials' });
        return;
      }

      const passwordMatch = await bcrypt.compare(current_password, staff.password_hash);
      if (!passwordMatch) {
        res.status(401).json({ error: 'Current password does not match' });
        return;
      }

      const newHash = await bcrypt.hash(new_password, BCRYPT_COST);

      await this.prisma.staff.update({
        where: { id: staffId },
        data: {
          password_hash: newHash,
          must_change_password: false
        }
      });

      // Revoke all refresh tokens for this staff member
      await refreshTokenService.revokeAllStaffRefreshTokens(staffId, restaurantId || staff.restaurant_id);

      res.json({
        success: true,
        message: 'Password changed successfully'
      });
    } catch (err: any) {
      console.error('[AUTH_CONTROLLER] changePassword error:', err);
      res.status(500).json({ error: 'Password change failed' });
    }
  }

  /**
   * POST /api/auth/password-reset/request
   */
  async requestPasswordReset(req: Request, res: Response): Promise<void> {
    try {
      const { email } = req.body;
      if (!this.isEmailValid(email)) {
        res.status(400).json({ error: 'A valid email address is required' });
        return;
      }

      const normalizedEmail = email.toLowerCase().trim();

      const allowed = this.checkRateLimit(
        resetPasswordRateLimitTracker,
        `reset:${normalizedEmail}`,
        3,
        60 * 60 * 1000
      );

      if (!allowed) {
        res.status(429).json({
          error: 'Too many password reset requests. Please wait an hour before requesting again.'
        });
        return;
      }

      const staff = await this.prisma.staff.findFirst({
        where: { email: normalizedEmail }
      });

      if (staff) {
        const token = crypto.randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

        // Invalidate prior unused tokens
        await this.prisma.staff_password_reset_tokens.updateMany({
          where: {
            staff_id: staff.id,
            used: false
          },
          data: { used: true }
        });

        await this.prisma.staff_password_reset_tokens.create({
          data: {
            staff_id: staff.id,
            email: normalizedEmail,
            token,
            expires_at: expiresAt,
            used: false
          }
        });
      }

      // Generic response to avoid leaking account existence
      res.json({
        success: true,
        message: 'If an account exists, a reset link has been sent'
      });
    } catch (err: any) {
      console.error('[AUTH_CONTROLLER] requestPasswordReset error:', err);
      res.status(500).json({ error: 'Failed to process password reset request' });
    }
  }

  /**
   * POST /api/auth/password-reset/complete
   */
  async resetPassword(req: Request, res: Response): Promise<void> {
    try {
      const { token, new_password } = req.body;

      if (!token || typeof token !== 'string') {
        res.status(400).json({ error: 'Reset token is required' });
        return;
      }

      if (!this.isPasswordStrong(new_password)) {
        res.status(400).json({
          error: 'New password must be at least 8 characters long and contain at least one uppercase letter, one lowercase letter, and one number'
        });
        return;
      }

      const resetRecord = await this.prisma.staff_password_reset_tokens.findUnique({
        where: { token: token.trim() }
      });

      if (!resetRecord || resetRecord.used || new Date() > resetRecord.expires_at) {
        res.status(400).json({ error: 'Invalid or expired password reset token' });
        return;
      }

      const newHash = await bcrypt.hash(new_password, BCRYPT_COST);

      await this.prisma.$transaction(async (tx) => {
        await tx.staff.update({
          where: { id: resetRecord.staff_id },
          data: {
            password_hash: newHash,
            must_change_password: false,
            failed_login_count: 0,
            locked_until: null
          }
        });

        await tx.staff_password_reset_tokens.update({
          where: { id: resetRecord.id },
          data: { used: true }
        });
      });

      res.json({
        success: true,
        message: 'Password reset successful'
      });
    } catch (err: any) {
      console.error('[AUTH_CONTROLLER] resetPassword error:', err);
      res.status(500).json({ error: 'Password reset failed' });
    }
  }
}
