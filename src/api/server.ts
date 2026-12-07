import 'dotenv/config';
import express, { Router } from 'express';
import cors from 'cors';
import http from 'http';
import path from 'path';
import { Server } from 'socket.io';
import { PrismaClient } from '@prisma/client';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { logger, LogLevel, requestLoggerMiddleware } from '../shared/lib/logger';
import { config, isCloudEnabled, getAllowedOrigins, isCloudDeploymentMode, isPublicSignupEnabled } from '../config/env';
import { getTenantAccess, TENANT_ACCESS_BLOCKED_CODE } from './services/tenant/getTenantAccess';
import { initializeSentry, setupGlobalErrorHandlers } from '../monitoring/errorTracking';
import HealthMonitor from '../monitoring/HealthMonitor';

import { OrderServiceFactory } from './services/orders/OrderServiceFactory';
import { AccountingService } from './services/AccountingService';
import deliveryRoutes from './routes/deliveryRoutes';
import accountingRoutes from './routes/accountingRoutes';
import customerRoutes from './routes/customerRoutes';
import reportRoutes from './routes/reportRoutes';
import orderWorkflowRoutes from './routes/orderWorkflowRoutes';
import cashierRoutes from './routes/cashierRoutes';
import financeEntryRoutes from './routes/financeEntryRoutes';
import shiftSessionRoutes from './routes/shiftSessionRoutes';
import analyticsRoutes from './routes/analyticsRoutes';
import coaRoutes from './routes/coaRoutes';
import supplierRoutes from './routes/supplierRoutes';
import inventoryRoutes from './routes/inventoryRoutes';
import financeRoutes from './routes/financeRoutes';
import superAdminRoutes from './routes/superAdminRoutes';
import printerRoutes from './routes/printerRoutes';
import platformRoutes from './routes/platformRoutes';
import { platformAuthMiddleware, requirePlatformRole } from './middleware/platformAuthMiddleware';
import { platformAuthService } from './services/platform/PlatformAuthService';
import { platformJwtService } from './services/platform/PlatformJwtService';
import { EmailVerificationService } from './services/EmailVerificationService';
import { RestaurantProvisioningService } from './services/onboarding/RestaurantProvisioningService';
import { AuthController } from './controllers/AuthController';
import { toUTCRange } from '../shared/utils/dateUtils';
import { jwtService } from './services/auth/JwtService';
import { refreshTokenService } from './services/auth/RefreshTokenService';
import { userSessionService } from './services/auth/UserSessionService';
import { StaffDeviceService } from './services/auth/StaffDeviceService';
import { resolveOwnerRefreshTarget, buildOwnerSessionPayload } from './services/auth/ownerSessionRefresh';
import { authMiddleware, requireRole } from './middleware/authMiddleware';
import { tenantAccessMiddleware } from './middleware/tenantAccessMiddleware';
import { getCachedTenantAccess, invalidateTenantAccessCache } from './services/tenant/tenantAccessCache';
import { setSubscriptionStatusInTransaction } from './services/tenant/setSubscriptionStatus';
import { sessionGateMiddleware } from './middleware/sessionGate';
import { sendPaymentVerified, sendPaymentRejected } from './services/notificationService.js';
import { journalEntryService } from './services/JournalEntryService';
import { isSettlementUniquenessConflict, isProofUniquenessConflict } from './services/payment/SettlementGuards';
import { resolveProviderLines, isProviderMediated } from './services/payment/SettleOrchestrator';
import { LicenseService } from './services/licensing/LicenseService';
import { qrOrderBridge } from './services/qr/QROrderBridge';
import { syncMenuToCloud } from './services/qr/MenuSync';
import { verifyQRRequest } from './services/qr/QRTableSignature';
import { EventBus, DomainEvent } from '../shared/lib/EventBus';
import { OutboxReader } from './services/OutboxReader';
import { IntegrationDispatcher } from './services/integration/IntegrationDispatcher';
import { EmailDeliveryDispatcher, shouldRunEmailDispatcher } from './services/email/EmailDeliveryDispatcher';
import { IntegrationRegistry } from './services/integration/IntegrationRegistry';
import { MockConnector } from './services/integration/connectors/MockConnector';
import { PaymentRegistry } from './services/payment/PaymentRegistry';
import { MockPaymentProvider } from './services/payment/providers/MockPaymentProvider';
import { PaymentDispatcher } from './services/payment/PaymentDispatcher';
import { RefundService, RefundError } from './services/refund/RefundService';
import { FiscalRegistry } from './services/fiscal/FiscalRegistry';
import { MockFiscalProvider } from './services/fiscal/providers/MockFiscalProvider';
import { FiscalHttpConnector } from './services/fiscal/connectors/FiscalHttpConnector';
import { HmacAuth } from './services/fiscal/HmacAuth';
import { FiscalDeliveryService } from './services/fiscal/FiscalDeliveryService';
import fiscalConnectorRoutes from './routes/fiscalConnectorRoutes';
import terminalRoutes, { publicRouter } from './routes/terminalRoutes';


const accounting = new AccountingService();
import {
    generatePairingCode,
    verifyPairingCode,
    cleanupExpiredCodes,
    revokeDevice,
    approveDevice,
    claimDeviceCredential,
    getPairedDevice
} from './services/pairing/PairingService';
import { issueDeviceCookie } from './middleware/deviceAuthMiddleware';
import { deviceAuthMiddleware } from './middleware/deviceAuthMiddleware';
import {
    seatPartyWithCapacityCheck,
    updateGuestCount,
    createSection,
    updateSection,
    deleteSection,
    reorderSections,
    createTable,
    updateTable,
    deleteTable,
    getFloorLayout
} from './services/FloorManagementService';

// Initialize enterprise infrastructure
(async () => {
    // Validate environment variables (exits if invalid)
    try {
        logger.log({
            level: LogLevel.INFO,
            service: 'startup',
            action: 'environment_validation',
            metadata: {
                node_env: config.NODE_ENV,
                cloud_enabled: !!config.VITE_SUPABASE_URL
            }
        }, true);
    } catch (err) {
        logger.log({
            level: LogLevel.CRITICAL,
            service: 'startup',
            action: 'environment_validation_failed',
            error: { message: (err as Error).message }
        }, true);
        process.exit(1);
    }

    // Initialize error tracking (Sentry)
    await initializeSentry();
    setupGlobalErrorHandlers();
})();

const prisma = new PrismaClient();

/**
 * Normalize an email for use as a deterministic idempotency key suffix.
 * Used by POST /onboarding/start for clientless dedupe when no Idempotency-Key
 * header is supplied.
 */
function idempotencyKeyNormalizer(email: string): string {
    return email.toLowerCase().trim();
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: getAllowedOrigins(), credentials: true } });
app.set('io', io);

// M035 Phase 2: Instantiate AuthController with dependency injection
const authController = new AuthController(prisma, jwtService, EmailVerificationService);

const eventBus = EventBus.getInstance();
const outboxReader = new OutboxReader(1000);
const integrationRegistry = IntegrationRegistry.getInstance();
const integrationDispatcher = new IntegrationDispatcher(1000);
const emailDeliveryDispatcher = new EmailDeliveryDispatcher(5000);

eventBus.subscribe('ORDER_CREATED', (event: DomainEvent) => {
    io.to(`restaurant:${event.restaurantId}`).emit('db_change', {
        eventId: event.eventId,
        table: 'orders',
        eventType: 'INSERT',
        data: event.payload
    });
});

// Register mock connector for Mission 010
const mockConnector = new MockConnector();
integrationRegistry.register(mockConnector);

// Register mock payment provider for Mission 011
const paymentRegistry = PaymentRegistry.getInstance();
const mockPaymentProvider = new MockPaymentProvider();
paymentRegistry.register(mockPaymentProvider);
const paymentDispatcher = PaymentDispatcher.getInstance();

// M023: Register JazzCash sandbox provider when explicitly configured.
// Invalid/missing JazzCash configuration must fail startup rather than
// silently falling back to mock payments in a non-test environment.
if (process.env.JAZZCASH_MERCHANT_ID) {
    try {
        const { JazzCashProvider } = require('./api/services/payment/providers/JazzCashProvider');
        paymentRegistry.register(new JazzCashProvider());
    } catch (e: any) {
        console.error('[BOOT] JazzCash provider registration failed:', e.message);
        if (process.env.NODE_ENV !== 'test') {
            throw e;
        }
    }
}

// Register mock fiscal provider for Mission 012
const fiscalRegistry = FiscalRegistry.getInstance();
const mockFiscalProvider = new MockFiscalProvider();
fiscalRegistry.register(mockFiscalProvider);

// Register fiscal HTTP connector for Mission 013
const hmacAuth = HmacAuth.getInstance();
hmacAuth.registerKey({
  keyId: 'fireflow-fiscal-pk-dev',
  secret: 'dev-secret-change-in-production',
  audience: 'fireflow-fiscal-pk',
  createdAt: new Date(),
});

const fiscalConnectorUrl = process.env.FISCAL_CONNECTOR_URL || 'http://localhost:3002';
const fiscalHttpConnector = new FiscalHttpConnector(fiscalConnectorUrl, hmacAuth, 'fireflow-fiscal-pk-dev');
integrationRegistry.register(fiscalHttpConnector);

// Start fiscal delivery service
const fiscalDeliveryService = FiscalDeliveryService.getInstance();
fiscalDeliveryService.start();

// Phase 1 slice B: owner-invite + cloud-mirror dispatcher.
// Idle unless Supabase credentials exist; disabled in test mode so the
// release gate never issues real provider calls (tests drive it directly).
if (config.NODE_ENV !== 'test') {
    const { ownerInviteDispatcher } = await import('./services/onboarding/OwnerInviteDispatcher');
    ownerInviteDispatcher.start();
}

// Initialize health monitor
const healthMonitor = HealthMonitor.initialize(prisma);

// Periodic health checks (every 30 seconds in production)
if (config.NODE_ENV === 'production') {
    setInterval(async () => {
        const health = await healthMonitor.checkHealth();
        if (health.status !== 'healthy') {
            logger.log({
                level: health.status === 'unhealthy' ? LogLevel.CRITICAL : LogLevel.WARN,
                service: 'health_check',
                action: 'health_status_check',
                metadata: { status: health.status, checks: health.checks }
            });
        }
    }, 30000);
}

// --- Socket.IO Connection Handler ---
io.on('connection', async (socket) => {
    // Mission 016B (F-SEC-3): identify sockets from BOTH transport forms �
    // an `Authorization: Bearer <jwt>` header or a bare JWT in the handshake
    // auth payload. Previously the bare-handshake form failed the Bearer
    // prefix check and EVERY socket was silently treated as 'none'.
    const rawAuthHeader = socket.handshake.headers?.authorization;
    const handshakeToken = socket.handshake.auth?.token;
    const bearerFromHeader = typeof rawAuthHeader === 'string' && rawAuthHeader.startsWith('Bearer ')
        ? rawAuthHeader.slice('Bearer '.length)
        : undefined;
    const normalizedHandshake = typeof handshakeToken === 'string' && handshakeToken.startsWith('Bearer ')
        ? handshakeToken.slice('Bearer '.length)
        : handshakeToken;
    const token = bearerFromHeader || (typeof normalizedHandshake === 'string' ? normalizedHandshake : undefined);
    let socketUser: { staffId?: string; restaurantId?: string; platformUser?: any; supportSession?: any } = {};
    let socketAuthType: 'tenant' | 'platform' | 'support' | 'none' = 'none';

    if (token && typeof token === 'string') {
            try {
                const decoded = jwtService.verifyToken(token);
                if (decoded.valid && decoded.payload) {
                    socketUser = {
                        staffId: decoded.payload.staffId,
                        restaurantId: decoded.payload.restaurantId
                    };
                    socketAuthType = 'tenant';
                }
            } catch (e) {
                // Token verification failed; try platform auth
                const platformResult = await platformAuthService.verifyAccessToken(token);
                if (platformResult.valid && platformResult.user) {
                    socketUser = { platformUser: platformResult.user };
                    socketAuthType = 'platform';
                }
            }
    }

    socket.data.user = socketUser;
    socket.data.authType = socketAuthType;

    // Task 04-3: a BLOCKED tenant must not keep a live socket. READ_ONLY keeps the
    // connection (reads and the allow-listed events still work) and GRACE is only
    // warned about, exactly like the HTTP edge.
    let socketAccessMode: 'FULL' | 'READ_ONLY' | 'BLOCKED' | null = null;
    if (socketAuthType === 'tenant' && socketUser.restaurantId) {
        try {
            const access = await getCachedTenantAccess(prisma, socketUser.restaurantId);
            socketAccessMode = access.mode;
            socket.data.accessMode = access.mode;
            socket.data.accessReason = access.reason;
            if (access.mode === 'BLOCKED') {
                console.warn(`[SOCKET] Refusing connection for blocked tenant ${socketUser.restaurantId}: ${access.reason}`);
                socket.emit('tenant:blocked', { error: 'TENANT_BLOCKED', status: access.effectiveStatus, reason: access.reason });
                socket.disconnect(true);
                return;
            }
            if (access.reason === 'GRACE_PERIOD') {
                socket.emit('tenant:grace', { status: access.effectiveStatus, daysLeft: access.daysLeft });
            }
        } catch (e: any) {
            // Fail closed: an unreadable tenant must not get a socket.
            console.error('[SOCKET] tenant access check failed:', e?.message);
            socket.emit('tenant:blocked', { error: 'TENANT_ACCESS_ERROR' });
            socket.disconnect(true);
            return;
        }
    }

    console.log(`[SOCKET] User connected: ${socket.id} (${socketAuthType})`);

    // Mutating socket events. A READ_ONLY tenant may still READ and may still send
    // the events a read-only till legitimately needs (kitchen display updates,
    // pings), but anything that writes is refused. READ events are unaffected.
    const READ_ONLY_DENIED_SOCKET_EVENTS = new Set([
        'order:create',
        'order:update',
        'order:void',
        'order:refund',
        'payment:record',
        'menu:update',
        'inventory:update',
    ]);

    if (socketAccessMode === 'READ_ONLY') {
        for (const event of READ_ONLY_DENIED_SOCKET_EVENTS) {
            socket.on(event, () => {
                socket.emit('tenant:read_only', { error: 'TENANT_READ_ONLY', event });
                console.warn(`[SOCKET] Read-only tenant sent mutating event ${event}`);
            });
        }
    }

    socket.on('join', async (data: { room: string }) => {
        const room = data.room;
        if (!room) return;

        let authorized = false;

        if (socketAuthType === 'tenant' && socketUser.restaurantId) {
            authorized = room === `restaurant:${socketUser.restaurantId}`;
            // Task 04-3: joining a tenant room re-checks access, so a tenant blocked
            // after the connection was opened cannot join or receive room events.
            if (authorized) {
                try {
                    const access = await getCachedTenantAccess(prisma, socketUser.restaurantId);
                    if (access.mode === 'BLOCKED') {
                        socket.emit('tenant:blocked', { error: 'TENANT_BLOCKED', status: access.effectiveStatus, reason: access.reason });
                        socket.disconnect(true);
                        return;
                    }
                    socket.data.accessMode = access.mode;
                } catch {
                    socket.disconnect(true);
                    return;
                }
            }
        } else if (socketAuthType === 'platform') {
            authorized = room.startsWith('platform:') || room.startsWith('support:');
        } else if (socketAuthType === 'none') {
            authorized = room === 'public';
        }

        if (!authorized) {
            console.warn(`[SOCKET] Socket ${socket.id} unauthorized for room: ${room} (${socketAuthType})`);
            return;
        }

        socket.join(room);
        console.log(`[SOCKET] Socket ${socket.id} joined room: ${room}`);
    });

    socket.on('disconnect', () => {
        console.log(`[SOCKET] User disconnected: ${socket.id}`);
    });
});

// ==========================================
// 🚨 CRITICAL MIDDLEWARE (MUST BE AT TOP) 🚨
// ==========================================
// CORS with credential support: allows httpOnly cookies (ff_device, owner session)
// to be sent in browser cross-origin requests. Origins are allow-listed via
// ALLOWED_ORIGINS env var; same-origin and localhost development are always allowed.
const allowedOrigins = getAllowedOrigins();
app.use(cors({
    origin: (origin, callback) => {
        // Allow requests with no Origin (mobile apps, curl, Postman, same-origin)
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        return callback(new Error('Not allowed by CORS'));
    },
    credentials: true
}));
app.use(express.json());

// Enterprise logging middleware
app.use(requestLoggerMiddleware);

// Serve the Local PWA Customer Menu
app.use('/pwa', express.static(path.join(process.cwd(), 'public/pwa')));

// Health check for Electron startup with monitoring
app.get('/api/health', async (_req, res) => {
    try {
        const health = await healthMonitor.checkHealth();
        
        // For startup, consider degraded as ok (but log it)
        const statusCode = health.status === 'unhealthy' ? 503 : 200;
        
        res.status(statusCode).json({
            status: health.status,
            timestamp: health.timestamp,
            uptime: health.uptime,
            checks: health.checks,
            cloud_enabled: isCloudEnabled(),
            public_signup_enabled: isPublicSignupEnabled(),
            deployment_mode: isCloudDeploymentMode() ? 'cloud' : 'local',
        });
    } catch (err) {
        logger.log({
            level: LogLevel.ERROR,
            service: 'health_check',
            action: 'health_check_error',
            error: { message: (err as Error).message }
        });
        res.status(503).json({
            status: 'unhealthy',
            error: 'Health check failed'
        });
    }
});

// ==========================================
// 🔑 LICENSING & SUBSCRIPTION (PUBLIC)
// ==========================================

/**
 * GET /api/licensing/fingerprint
 * Returns the unique hardware fingerprint of this machine.
 */
app.get('/api/licensing/fingerprint', (_req, res) => {
    try {
        const fingerprint = LicenseService.getHardwareFingerprint();
        res.json({ fingerprint });
    } catch (e: any) {
        console.error('[ERROR] GET /api/licensing/fingerprint:', e.message);
        res.status(500).json({ error: 'Failed to retrieve hardware fingerprint' });
    }
});

/**
 * POST /api/licensing/activate
 * Accepts a signed cryptographic license token, validates it, and writes it to disk.
 * Body: { licenseToken: "eyJhb..." }
 */
app.post('/api/licensing/activate', async (req, res) => {
    try {
        const { licenseToken } = req.body;
        if (!licenseToken) {
            return res.status(400).json({ error: 'licenseToken is required in request body' });
        }

        // 1. Fetch restaurant ID from active restaurants
        const activeRestaurant = await prisma.restaurants.findFirst({
            select: { id: true }
        });

        if (!activeRestaurant) {
            return res.status(404).json({ error: 'No local restaurant database initialized. Seed the DB first.' });
        }

        // 2. Perform test validation before saving
        const payload = LicenseService.verifyLicenseToken(licenseToken);
        if (!payload) {
            return res.status(422).json({ error: 'Invalid license signature or corrupt license token format' });
        }

        if (payload.restaurant_id !== activeRestaurant.id) {
            return res.status(422).json({ error: `This license belongs to a different restaurant (ID: ${payload.restaurant_id}) and cannot activate this terminal.` });
        }

        const systemFingerprint = LicenseService.getHardwareFingerprint();
        if (payload.hardware_fingerprint && payload.hardware_fingerprint !== systemFingerprint) {
            return res.status(422).json({ error: 'Hardware fingerprint in license does not match this server terminal.' });
        }

        // 3. Write license to disk
        const saved = LicenseService.saveLicense(licenseToken);
        if (!saved) {
            return res.status(500).json({ error: 'Failed to write license file to system disk' });
        }

        res.json({ 
            success: true, 
            message: 'License activated successfully!',
            plan: payload.plan,
            expiresAt: payload.subscription_expires_at
        });
    } catch (e: any) {
        console.error('[ERROR] POST /api/licensing/activate:', e.message);
        res.status(500).json({ error: e.message || 'Activation failed' });
    }
});

/**
 * GET /api/licensing/status
 * Returns full status of local cryptographic license.
 * Phase 1 (condition 4): tenant-scoped evaluation. Authenticated requests bind
 * strictly to req.restaurantId; unauthenticated requests fall back to a
 * single-restaurant node only. On zero/ambiguous rows NO unordered findFirst
 * binding happens � payload-only evaluation instead.
 */
app.get('/api/licensing/status', async (req, res) => {
    try {
        // Mission 016B release controls: mirror verifyLicensingMiddleware's test
        // exemption � this endpoint cannot bind tenants in multi-tenant dev DBs.
        if (process.env.NODE_ENV === 'test') {
            return res.json({ status: 'active', testModeSkip: true, cloudMode: isCloudDeploymentMode() });
        }

        if (isCloudDeploymentMode()) {
            let scopedRestaurantId = (req as any).restaurantId as string | undefined;
            if (!scopedRestaurantId && typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')) {
                const decoded = jwtService.verifyToken(req.headers.authorization.slice(7).trim());
                if (decoded.valid && decoded.payload?.restaurantId) {
                    scopedRestaurantId = decoded.payload.restaurantId;
                }
            }
            if (!scopedRestaurantId || scopedRestaurantId === 'SYSTEM') {
                return res.json({ status: 'active', cloudMode: true });
            }
            try {
                const access = await getTenantAccess(prisma, scopedRestaurantId);
                return res.json({
                    status: access.mode === 'BLOCKED' ? 'expired' : 'active',
                    cloudMode: true,
                    daysRemaining: access.daysLeft ?? 0,
                    effectiveStatus: access.effectiveStatus,
                    mode: access.mode,
                });
            } catch {
                return res.json({ status: 'active', cloudMode: true });
            }
        }

        let activeRestaurant: { id: string; name: string; subscription_plan: string; subscription_status: string } | null = null;

        if ((req as any).restaurantId) {
            const scoped = await prisma.restaurants.findUnique({
                where: { id: (req as any).restaurantId },
                select: { id: true, name: true, subscription_plan: true, subscription_status: true }
            });
            if (!scoped) return res.status(404).json({ error: 'Authenticated restaurant not found' });
            activeRestaurant = scoped;
        } else {
            const rowCount = await prisma.restaurants.count();
            if (rowCount === 1) {
                activeRestaurant = await prisma.restaurants.findFirst({
                    select: { id: true, name: true, subscription_plan: true, subscription_status: true }
                });
            }
        }

        let verification;
        if (activeRestaurant) {
            verification = await LicenseService.evaluateLocalLicenseStatus(activeRestaurant.id);
        } else {
            verification = await LicenseService.evaluateUnboundLicenseStatus();
        }

        // Task 04: license.lic is informational only. It must not write
        // restaurants.subscription_status — the restaurants row is the single
        // source of truth and access is derived from dates by getTenantAccess().
        // Only the plan/expiry the license carries are mirrored.
        if (activeRestaurant && verification.status === 'active' && verification.payload) {
            const currentDbPlan = activeRestaurant.subscription_plan;

            if (currentDbPlan !== verification.payload.plan) {
                await prisma.restaurants.update({
                    where: { id: activeRestaurant.id },
                    data: {
                        subscription_plan: verification.payload.plan,
                        subscription_expires_at: new Date(verification.payload.subscription_expires_at)
                    }
                });
            }
        }

        res.json({
            status: verification.status,
            daysRemaining: verification.daysRemaining || 0,
            error: verification.error,
            plan: verification.payload?.plan || activeRestaurant?.subscription_plan || 'BASIC',
            restaurantName: verification.payload?.restaurant_name || activeRestaurant?.name || 'Fireflow',
            expiresAt: verification.payload?.subscription_expires_at || null
        });
    } catch (e: any) {
        console.error('[ERROR] GET /api/licensing/status:', e.message);
        res.status(500).json({ error: 'Failed to retrieve license status' });
    }
});

/**
 * POST /api/licensing/sync
 * Sync latest license from cloud Supabase
 * Phase 1 (condition 4): same tenant-scoping contract as /status � explicit
 * identity when authenticated, single-restaurant fallback only, otherwise
 * ambiguous ? 409 rather than an arbitrary first-row binding.
 */
app.post('/api/licensing/sync', async (req, res) => {
    try {
        let activeRestaurant: { id: string } | null = null;

        if ((req as any).restaurantId) {
            const scoped = await prisma.restaurants.findUnique({
                where: { id: (req as any).restaurantId },
                select: { id: true }
            });
            if (!scoped) return res.status(404).json({ error: 'Authenticated restaurant not found' });
            activeRestaurant = scoped;
        } else {
            const rowCount = await prisma.restaurants.count();
            if (rowCount === 1) {
                activeRestaurant = await prisma.restaurants.findFirst({ select: { id: true } });
            } else if (rowCount > 1) {
                return res.status(409).json({ error: 'Ambiguous tenant context for license sync; authenticate or reduce to a single restaurant' });
            }
        }

        if (!activeRestaurant) return res.status(404).json({ error: 'No local restaurant initialized' });

        const { getSupabaseClient } = await import('../shared/lib/cloudClient.js');
        const cloud = getSupabaseClient();
        
        const { data, error } = await cloud
            .from('license_keys')
            .select('key')
            .eq('restaurant_id', activeRestaurant.id)
            .neq('status', 'revoked')
            .order('created_at', { ascending: false })
            .limit(1)
            .single();

        if (error || !data) {
            return res.status(404).json({ error: 'No new license key found in cloud' });
        }

        const payload = LicenseService.verifyLicenseToken(data.key);
        if (!payload) return res.status(400).json({ error: 'Cloud license signature invalid' });

        const saved = LicenseService.saveLicense(data.key);
        if (!saved) return res.status(500).json({ error: 'Failed to write license file' });

        await prisma.restaurants.update({
            where: { id: activeRestaurant.id },
            data: {
                subscription_plan: payload.plan,
                subscription_expires_at: new Date(payload.subscription_expires_at)
            }
        });

        res.json({ success: true, message: 'License synced successfully' });
    } catch (e: any) {
        console.error('[ERROR] POST /api/licensing/sync:', e.message);
        res.status(500).json({ error: 'Sync failed' });
    }
});

// ==========================================
// 🛡︝ 1. AUTHENTICATION (SPECIFIC)
// ==========================================

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: Number(process.env.LOGIN_RATE_LIMIT_MAX) || 5, // attempts per window per IP
    keyGenerator: (req) => {
        const ip = req.ip || req.connection.remoteAddress || 'unknown';
        return `login:${ip}`;
    },
    message: 'Too many login attempts, please try again later',
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
});

const verifyPinLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: Number(process.env.VERIFY_PIN_RATE_LIMIT_MAX) || 5, // attempts per window per IP
    keyGenerator: (req) => {
        const ip = req.ip || req.connection.remoteAddress || 'unknown';
        return `verify-pin:${ip}`;
    },
    message: 'Too many PIN verification attempts, please try again later',
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
});

// UUID v4 pattern — used by qr-status guard and the archived delete route.
const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const qrStatusLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    keyGenerator: (req) => req.ip || 'unknown',
    message: 'Too many status lookups, please try again later',
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
});

const qrOrderLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    keyGenerator: (req) => req.ip || 'unknown',
    message: 'Too many QR order submissions, please try again later',
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
});

const qrMenuLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    keyGenerator: (req) => req.ip || 'unknown',
    message: 'Too many menu requests, please try again later',
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
});

/**
 * POST /api/auth/login
 * PIN-based authentication with JWT token generation
 * 
 * Request: { pin: "123456", restaurant_id?: "uuid" }
 * Response: { 
 *   success: true, 
 *   staff: { id, name, role, ... },
 *   tokens: { 
 *     access_token: "jwt", 
 *     refresh_token: "jwt", 
 *     expires_in: 900 (seconds)
 *   }
 * }
 */
// M035 Phase 2: Delegated to AuthController (supports Email+Password primary mode and PIN fast-auth)
app.get('/api/auth/config', (_req, res) => {
    res.json({
        publicSignupEnabled: isPublicSignupEnabled(),
        deploymentMode: isCloudDeploymentMode() ? 'cloud' : 'local',
    });
});

app.post('/api/auth/login', loginLimiter, authController.login.bind(authController));
// Cloud-identity second step for accounts with more than one restaurant.
app.post('/api/auth/select-restaurant', loginLimiter, authController.selectRestaurant.bind(authController));
app.post('/api/auth/register', authMiddleware, tenantAccessMiddleware, requireRole('MANAGER', 'ADMIN', 'SUPER_ADMIN'), authController.register.bind(authController));
app.post('/api/auth/verify-email', express.urlencoded({ extended: false }), authController.verifyEmail.bind(authController));
app.post('/api/auth/resend-verification', authController.resendVerification.bind(authController));
app.post('/api/auth/change-password', authMiddleware, tenantAccessMiddleware, authController.changePassword.bind(authController));
app.post('/api/auth/password-reset/request', authController.requestPasswordReset.bind(authController));
app.post('/api/auth/password-reset/complete', authController.resetPassword.bind(authController));
app.get('/api/auth/staff/:staffId/devices', authMiddleware, tenantAccessMiddleware, authController.listDevices.bind(authController));
app.delete('/api/auth/staff/:staffId/devices/:deviceId', authMiddleware, tenantAccessMiddleware, authController.revokeDevice.bind(authController));

// ==========================================
// PUBLIC INVITE ONBOARDING (Task 07b)
// ==========================================

/**
 * GET /api/auth/invite/:token
 * Public: validates an invite token (SHA-256 hashed) without revealing it.
 */
app.get('/api/auth/invite/:token', async (req, res) => {
    try {
        const { token } = req.params;
        if (!token) {
            return res.status(400).json({ error: 'Invite token is required' });
        }
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

        const invite = await prisma.restaurant_invites.findUnique({
            where: { token_hash: tokenHash },
            select: {
                id: true, status: true, expires_at: true,
                restaurant_hint: true, owner_email_hint: true
            }
        });

        if (!invite) {
            return res.status(404).json({ error: 'Invite not found', code: 'INVITE_NOT_FOUND' });
        }
        if (invite.status !== 'PENDING') {
            return res.status(410).json({ error: 'Invite is no longer valid', code: 'INVITE_NOT_PENDING' });
        }
        if (invite.expires_at < new Date()) {
            await prisma.restaurant_invites.update({
                where: { id: invite.id },
                data: { status: 'EXPIRED' }
            });
            return res.status(410).json({ error: 'Invite has expired', code: 'INVITE_EXPIRED' });
        }

        res.json({
            valid: true,
            restaurantHint: invite.restaurant_hint,
            ownerEmailHint: invite.owner_email_hint,
            expiresAt: invite.expires_at.toISOString()
        });
    } catch (err: any) {
        console.error('[AUTH] GET /invite/:token error:', err.message);
        res.status(500).json({ error: 'Failed to validate invite' });
    }
});

/**
 * POST /api/auth/invite/:token/submit
 * Public: submits owner self-setup data against a PENDING invite.
 * Creates restaurant (PENDING_APPROVAL), OWNER staff (email_verified=false),
 * and registered device (PENDING, SHARED_TERMINAL) inside a transaction.
 */
app.post('/api/auth/invite/:token/submit', async (req, res) => {
    try {
        const { token } = req.params;
        const {
            restaurantName, ownerName, ownerEmail, password,
            deviceFingerprint, deviceName, deviceType
        } = req.body || {};

        if (!restaurantName || !ownerName || !ownerEmail || !password || !deviceFingerprint || !deviceName) {
            return res.status(400).json({ error: 'restaurantName, ownerName, ownerEmail, password, deviceFingerprint, deviceName are required' });
        }
        if (!deviceType || !['DESKTOP', 'TABLET', 'MOBILE'].includes(deviceType)) {
            return res.status(400).json({ error: 'deviceType must be DESKTOP, TABLET, or MOBILE' });
        }
        if (password.length < 8) {
            return res.status(400).json({ error: 'Password must be at least 8 characters' });
        }

        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const ipAddress = req.ip || 'unknown';
        const pairingCode = 'FF-' + crypto.randomBytes(3).toString('hex').toUpperCase();

        const invite = await prisma.restaurant_invites.findUnique({
            where: { token_hash: tokenHash }
        });

        if (!invite) {
            return res.status(404).json({ error: 'Invite not found', code: 'INVITE_NOT_FOUND' });
        }
        if (invite.status !== 'PENDING') {
            return res.status(410).json({ error: 'Invite is no longer valid', code: 'INVITE_NOT_PENDING' });
        }
        if (invite.expires_at < new Date()) {
            await prisma.restaurant_invites.update({
                where: { id: invite.id },
                data: { status: 'EXPIRED' }
            });
            return res.status(410).json({ error: 'Invite has expired', code: 'INVITE_EXPIRED' });
        }

        const passwordHash = await bcrypt.hash(password, 12);
        const slug = restaurantName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

        const result = await prisma.$transaction(async (tx) => {
            // Mark invite SUBMITTED
            await tx.restaurant_invites.update({
                where: { id: invite.id },
                data: { status: 'SUBMITTED' }
            });

            // Create restaurant
            const restaurant = await tx.restaurants.create({
                data: {
                    name: restaurantName,
                    slug: slug || undefined,
                    approval_status: 'PENDING_APPROVAL',
                    subscription_status: 'TRIAL',
                    subscription_plan: 'BASIC',
                    max_devices: 1,
                    currency: 'PKR',
                    timezone: 'Asia/Karachi'
                }
            });

            // Create OWNER staff
            const ownerStaff = await tx.staff.create({
                data: {
                    restaurant_id: restaurant.id,
                    name: ownerName,
                    role: 'OWNER',
                    pin: '000000',
                    hashed_pin: passwordHash,
                    password_hash: passwordHash,
                    email: ownerEmail.toLowerCase().trim(),
                    is_email_verified: false,
                    status: 'active'
                }
            });

            // Register device
            const device = await tx.registered_devices.create({
                data: {
                    restaurant_id: restaurant.id,
                    staff_id: ownerStaff.id,
                    device_name: deviceName,
                    device_fingerprint: deviceFingerprint,
                    device_type: deviceType,
                    device_mode: 'SHARED_TERMINAL',
                    user_id: ownerStaff.id,
                    device_status: 'PENDING',
                    device_external_id: crypto.randomBytes(16).toString('hex'),
                    pairing_code: pairingCode,
                    last_ip: ipAddress,
                    last_seen_at: new Date()
                }
            });

            // Link invite to restaurant + device
            await tx.restaurant_invites.update({
                where: { id: invite.id },
                data: {
                    restaurant_id: restaurant.id,
                    submitted_device_id: device.id
                }
            });

            await tx.audit_logs.create({
                data: {
                    restaurant_id: restaurant.id,
                    staff_id: ownerStaff.id,
                    action_type: 'INVITE_SUBMITTED',
                    entity_type: 'RESTAURANT_INVITE',
                    entity_id: invite.id,
                    details: {
                        restaurant_name: restaurantName,
                        owner_email: ownerEmail,
                        device_name: deviceName,
                        device_type: deviceType,
                        pairing_code: pairingCode
                    },
                    performed_by_role: 'OWNER'
                }
            });

            return { restaurant, ownerStaff, device };
        });

        res.status(201).json({
            status: 'PENDING_APPROVAL',
            restaurantId: result.restaurant.id,
            deviceId: result.device.id,
            pairingCode: result.device.pairing_code
        });
    } catch (err: any) {
        console.error('[AUTH] POST /invite/:token/submit error:', err.message);
        res.status(500).json({ error: 'Failed to submit invite' });
    }
});

/**
 * GET /api/auth/device-status
 * Public: polls device status by fingerprint + restaurantId (or deviceId).
 * Used by the pending-device screen to wait until ACTIVE or REVOKED.
 */
app.get('/api/auth/device-status', async (req, res) => {
    try {
        const { deviceFingerprint, restaurantId, deviceId } = req.query;
        if (!deviceFingerprint && !deviceId) {
            return res.status(400).json({ error: 'deviceFingerprint or deviceId is required' });
        }

        let where: any = {};
        if (deviceId) {
            where.id = deviceId as string;
        } else {
            where.device_fingerprint = deviceFingerprint as string;
            if (restaurantId) {
                where.restaurant_id = restaurantId as string;
            }
        }

        const device = await prisma.registered_devices.findFirst({
            where,
            select: {
                id: true,
                device_status: true,
                device_mode: true,
                device_name: true,
                restaurant_id: true,
                user_id: true,
                pairing_code: true,
                created_at: true,
                updated_at: true
            }
        });

        if (!device) {
            return res.status(404).json({ error: 'Device not found', code: 'DEVICE_NOT_FOUND' });
        }

        res.json({
            deviceId: device.id,
            status: device.device_status,
            deviceMode: device.device_mode,
            deviceName: device.device_name,
            restaurantId: device.restaurant_id,
            userId: device.user_id,
            pairingCode: device.pairing_code,
            createdAt: device.created_at,
            updatedAt: device.updated_at
        });
    } catch (err: any) {
        console.error('[AUTH] GET /device-status error:', err.message);
        res.status(500).json({ error: 'Failed to get device status' });
    }
});

app.use('/api/terminals', terminalRoutes);
app.use('/api/terminals', publicRouter);

// --- PUBLIC SELF-SERVICE ONBOARDING (M034-D) ---

/**
 * POST /onboarding/start
 * Public, idempotent entry point for self-service tenant creation.
 *
 * The owner chooses their own password. The provisioning transaction creates
 * the cloud identity rows (`users` + `memberships` with role OWNER) and
 * dual-writes the credentials onto `staff` so Email + Password login works
 * today (TEMP; removed in Task 03).
 *
 * Idempotency: client supplies an `Idempotency-Key` (UUIDv4) header OR the
 * server derives one from the owner email. Same key → returns existing tenant.
 * The entire provisioning happens inside the atomic tx in
 * RestaurantProvisioningService.provisionRestaurant().
 *
 * Returns: tenant slug, setup-token (= owner_invites.id), and a one-time PIN
 * shown in the browser exactly once (never persisted in plaintext, never emailed).
 * The verification token is NEVER returned; outside production it is printed
 * to the server console by EmailVerificationService instead.
 */
// Signup is per-IP abuse controlled. Follow-up: move these in-memory counters
// to a shared store when the API runs on more than one instance.
const signupLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour
    max: Number(process.env.SIGNUP_RATE_LIMIT_MAX) || 5, // signups per window per IP
    keyGenerator: (req) => {
        const ip = req.ip || req.connection.remoteAddress || 'unknown';
        return `signup:${ip}`;
    },
    message: 'Too many signups from this network, please try again later',
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
});

const verifyEmailLinkLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: Number(process.env.VERIFY_EMAIL_RATE_LIMIT_MAX) || 20,
    keyGenerator: (req) => {
        const ip = req.ip || req.connection.remoteAddress || 'unknown';
        return `verify-email-link:${ip}`;
    },
    message: 'Too many verification attempts, please try again later',
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
});

// Browser entry point for the verification link. Same single-use token as the
// POST endpoint; it is never echoed back in the response.
app.get('/api/auth/verify-email', verifyEmailLinkLimiter, authController.verifyEmailLink.bind(authController));

app.post('/api/onboarding/start', signupLimiter, async (req, res) => {
    try {
        if (!isPublicSignupEnabled()) {
            return res.status(403).json({
                error: 'Public self-service signup is disabled. Contact FireFlow support to create a workspace.',
                code: 'SIGNUP_DISABLED',
            });
        }
        const { name, slug, phone, address, city, owner_name, owner_email, owner_phone, password } = req.body;

        if (!name) return res.status(400).json({ error: 'Restaurant name is required' });
        if (!owner_name || !owner_email) return res.status(400).json({ error: 'Owner name and email are required' });
        if (name.length < 2) return res.status(400).json({ error: 'Restaurant name must be at least 2 characters' });

        // The owner chooses their own password; same rules as the form.
        const normalizedEmail = String(owner_email).trim().toLowerCase();
        const passwordError = RestaurantProvisioningService.validateOwnerPassword(password, normalizedEmail);
        if (passwordError) return res.status(400).json({ error: passwordError });

        // One identity per email. An existing account must sign in, never sign
        // up again; checked before any tenant row is created.
        const existingUser = await prisma.users.findUnique({
            where: { email: normalizedEmail },
            select: { id: true }
        });
        if (existingUser) {
            return res.status(409).json({
                error: 'This email already has an account. Sign in instead.',
                code: 'EMAIL_ALREADY_REGISTERED',
            });
        }

        // Idempotency: look up an existing provisioning for this owner email.
        // Per M034-B §5, the key is the client Idempotency-Key header OR derived
        // from the owner email. We check owner_invites.email (unique per tenant)
        // to detect a prior self-service provisioning.
        const existingInvite = await prisma.owner_invites.findFirst({
            where: { email: idempotencyKeyNormalizer(owner_email) },
            include: { restaurants: { select: { id: true, slug: true, name: true } } },
            orderBy: { created_at: 'desc' }
        });

        if (existingInvite) {
            return res.status(200).json({
                already_exists: true,
                restaurant: {
                    id: existingInvite.restaurants.id,
                    slug: existingInvite.restaurants.slug,
                    name: existingInvite.restaurants.name,
                },
                setup_token: existingInvite.id,
            });
        }

        const { restaurantProvisioningService } = await import('./services/onboarding/RestaurantProvisioningService');
        const result = await restaurantProvisioningService.provisionRestaurant({
            name,
            slug: slug || undefined,
            phone: phone || owner_phone,
            address,
            city,
            subscriptionPlan: undefined,
            subscriptionStatus: undefined,
            ownerName: owner_name,
            ownerEmail: owner_email,
            ownerPhone: owner_phone,
            ownerPassword: password,
        });

        if (!result.success) {
            if (result.errorCode === 'EMAIL_ALREADY_REGISTERED') {
                return res.status(409).json({ error: result.error, code: result.errorCode });
            }
            return res.status(400).json({ error: result.error || 'Provisioning failed' });
        }

        console.log(`[SELF-SERVICE] New restaurant provisioned: ${result.restaurant.name} (${result.restaurant.id})`);
        res.status(201).json({
            restaurant: {
                id: result.restaurant.id,
                slug: result.restaurant.slug,
                name: result.restaurant.name,
            },
            setup_token: result.ownerInviteId,
            temporary_pin: result.ownerStaff.temporary_pin,
            verification_required: true,
        });
    } catch (error: any) {
        console.error('[ERROR] POST /onboarding/start:', error.message);
        res.status(500).json({ error: 'Provisioning failed' });
    }
});

/**
 * POST /onboarding/verify-setup-token
 * Public, token-bound endpoint. Validates a one-time setup token and returns
 * the tenant identity so the client can initiate the first-login flow.
 *
 * The setup token is the owner_invites.id created during provisioning. It is
 * bound to a specific restaurant + owner email. After verification the client
 * proceeds to POST /auth/login with the one-time PIN.
 */
app.post('/api/onboarding/verify-setup-token', async (req, res) => {
    try {
        if (!isPublicSignupEnabled()) {
            return res.status(403).json({
                error: 'Public self-service signup is disabled. Contact FireFlow support to create a workspace.',
                code: 'SIGNUP_DISABLED',
            });
        }
        const { setup_token } = req.body;

        if (!setup_token) {
            return res.status(400).json({ error: 'Setup token is required' });
        }

        let invite;
        try {
            invite = await prisma.owner_invites.findUnique({
                where: { id: setup_token },
                include: {
                    restaurants: {
                        select: { id: true, slug: true, name: true, onboarding_status: true }
                    }
                }
            });
        } catch {
            return res.status(404).json({ error: 'Invalid or expired setup token' });
        }

        if (!invite) {
            return res.status(404).json({ error: 'Invalid or expired setup token' });
        }

        res.json({
            valid: true,
            restaurant: {
                id: invite.restaurants.id,
                slug: invite.restaurants.slug,
                name: invite.restaurants.name,
            },
            owner_email: invite.email,
            onboarding_status: invite.restaurants.onboarding_status,
        });
    } catch (error: any) {
        console.error('[ERROR] POST /onboarding/verify-setup-token:', error.message);
        res.status(500).json({ error: 'Token verification failed' });
    }
});

// --- NEW: RESTAURANT & STAFF REGISTRATION ---

/**
 * POST /api/restaurants
 * Provision a new restaurant with atomic onboarding
 */
app.post('/api/restaurants', platformAuthMiddleware, requirePlatformRole('PLATFORM_OWNER'), async (req, res) => {
    try {
        const { name, slug, phone, address, city, subscription_plan, subscription_status, owner_name, owner_email, owner_phone } = req.body;

        if (!name) return res.status(400).json({ error: 'Restaurant name is required' });
        if (!owner_name || !owner_email) return res.status(400).json({ error: 'Owner name and email are required' });

        const { restaurantProvisioningService } = await import('./services/onboarding/RestaurantProvisioningService');
        const result = await restaurantProvisioningService.provisionRestaurant({
            name,
            slug,
            phone: phone || owner_phone,
            address,
            city,
            subscriptionPlan: subscription_plan,
            subscriptionStatus: subscription_status,
            ownerName: owner_name,
            ownerEmail: owner_email,
            ownerPhone: owner_phone,
            actorId: req.platformUser?.id,
        });

        if (!result.success) {
            return res.status(400).json({ error: result.error || 'Provisioning failed' });
        }

        console.log(`[REGISTRATION] New restaurant provisioned: ${result.restaurant.name} (${result.restaurant.id})`);
        res.status(201).json({
            restaurant: result.restaurant,
            owner_staff: {
                id: result.ownerStaff.id,
                name: result.ownerStaff.name,
                role: result.ownerStaff.role,
            },
            message: 'Restaurant created successfully. Use the owner credentials to log in.',
        });
    } catch (error: any) {
        console.error('[ERROR] POST /api/restaurants:', error.message);
        res.status(500).json({ error: error.message || 'Failed to create restaurant' });
    }
});

// ==========================================
// PHASE 2: FIRST-LOGIN WIZARD CONTRACT
// ==========================================

/**
 * POST /api/auth/change-pin
 * Self-service PIN change. Allowlisted for restricted (must_change_pin /
 * SETUP_INCOMPLETE) sessions in the authMiddleware setup gate.
 * Clears must_change_pin and pin expiry on success.
 */
app.post('/api/auth/change-pin', verifyPinLimiter, authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const { old_pin, new_pin } = req.body;
        if (typeof old_pin !== 'string' || typeof new_pin !== 'string') {
            return res.status(400).json({ error: 'old_pin and new_pin are required' });
        }
        if (!/^\d{6}$/.test(new_pin)) {
            return res.status(400).json({ error: 'new_pin must be exactly 6 digits' });
        }
        if (old_pin === new_pin) {
            return res.status(400).json({ error: 'New PIN must differ from the current PIN' });
        }

        const me = await prisma.staff.findUnique({
            where: { id: req.staffId },
            select: { id: true, hashed_pin: true, previous_hashed_pin: true, restaurant_id: true }
        });
        if (!me || !me.hashed_pin || !(await bcrypt.compare(old_pin, me.hashed_pin))) {
            await prisma.audit_logs.create({
                data: {
                    restaurant_id: me?.restaurant_id,
                    staff_id: me?.id,
                    action_type: 'STAFF_PIN_CHANGE_FAILED',
                    entity_type: 'STAFF',
                    entity_id: me?.id,
                    details: { reason: 'old_pin_mismatch' }
                }
            });
            return res.status(401).json({ error: 'Invalid credentials' });
        }
        // Phase 2 matrix: the new PIN must differ from the current AND the most
        // recent previous PIN (covers re-using a just-issued one-time PIN).
        if (await bcrypt.compare(new_pin, me.hashed_pin) ||
            (me.previous_hashed_pin && await bcrypt.compare(new_pin, me.previous_hashed_pin))) {
            return res.status(400).json({ error: 'New PIN must differ from recently used PINs' });
        }

        const newHash = await bcrypt.hash(new_pin, 12);
        await prisma.staff.update({
            where: { id: me.id },
            data: {
                hashed_pin: newHash,
                previous_hashed_pin: me.hashed_pin,
                pin: '',
                must_change_pin: false,
                pin_expires_at: null,
                failed_login_count: 0,
                locked_until: null
            }
        });

        await prisma.audit_logs.create({
            data: {
                restaurant_id: me.restaurant_id,
                staff_id: me.id,
                action_type: 'STAFF_PIN_CHANGED',
                entity_type: 'STAFF',
                entity_id: me.id,
                details: { self_service: true }
            }
        });

        res.json({ success: true });
    } catch (e: any) {
        console.error('[ERROR] POST /api/auth/change-pin:', e.message);
        res.status(500).json({ error: 'PIN change failed' });
    }
});

// ==========================================
// ✉️ EMAIL VERIFICATION ENDPOINTS (M035-Phase1)
// ==========================================

const resendVerificationTracker = new Map<string, number[]>();

/**
 * POST /api/auth/verify-email
 * Verifies an email token (48h expiry).
 * If owner invite matches, marks owner_invites state as VERIFIED.
 * If staff record matches, sets staff.is_email_verified = true.
 */
app.post('/api/auth/legacy/verify-email', async (req, res) => {
    try {
        const { token } = req.body;
        if (!token || typeof token !== 'string') {
            return res.status(400).json({ error: 'Verification token is required' });
        }

        const result = await EmailVerificationService.verifyToken(token);
        if (!result.valid || !result.email) {
            return res.status(400).json({ error: result.error || 'Invalid or expired verification token' });
        }

        // Update matching owner_invites
        await prisma.owner_invites.updateMany({
            where: {
                email: result.email.toLowerCase(),
                state: 'INVITE_PENDING'
            },
            data: {
                state: 'VERIFIED',
                updated_at: new Date()
            }
        });

        // Update matching staff record if staffId is attached or by email
        if (result.staffId) {
            await prisma.staff.update({
                where: { id: result.staffId },
                data: { is_email_verified: true }
            }).catch(() => {});
        }

        res.json({
            success: true,
            message: 'Email verified successfully',
            email: result.email
        });
    } catch (e: any) {
        console.error('[ERROR] POST /api/auth/verify-email:', e.message);
        res.status(500).json({ error: 'Email verification failed' });
    }
});

/**
 * POST /api/auth/resend-verification
 * Rate limit: max 3 requests per hour per email.
 * Invalidates old unused tokens and creates a new 48h verification token.
 * Never leaks account/email existence.
 */
app.post('/api/auth/legacy/resend-verification', async (req, res) => {
    try {
        const { email } = req.body;
        if (!email || typeof email !== 'string' || !email.includes('@')) {
            return res.status(400).json({ error: 'A valid email address is required' });
        }

        const normalizedEmail = email.toLowerCase().trim();
        const now = Date.now();
        const oneHourAgo = now - 60 * 60 * 1000;

        // In-memory rate limiting: max 3 requests per hour per email
        const timestamps = (resendVerificationTracker.get(normalizedEmail) || []).filter(ts => ts > oneHourAgo);
        if (timestamps.length >= 3) {
            return res.status(429).json({
                error: 'Too many verification requests. Please wait an hour before requesting another email.'
            });
        }
        timestamps.push(now);
        resendVerificationTracker.set(normalizedEmail, timestamps);

        // Check if an invite exists for this email
        const invite = await prisma.owner_invites.findFirst({
            where: { email: normalizedEmail }
        });

        if (invite) {
            await EmailVerificationService.createVerificationEmail(
                normalizedEmail,
                null,
                invite.restaurant_id
            );
        }

        // Generic success response to avoid leaking account existence
        res.json({
            success: true,
            message: 'Verification email resent'
        });
    } catch (e: any) {
        console.error('[ERROR] POST /api/auth/resend-verification:', e.message);
        res.status(500).json({ error: 'Failed to process resend request' });
    }
});

/**
 * GET /api/onboarding/status
 * Wizard state for the authenticated tenant (trusted claims only).
 */
app.get('/api/onboarding/status', authMiddleware, async (req, res) => {
    try {
        const [restaurant, me] = await Promise.all([
            prisma.restaurants.findUnique({
                where: { id: req.restaurantId },
                select: { onboarding_status: true, name: true, address: true, phone: true }
            }),
            prisma.staff.findUnique({
                where: { id: req.staffId },
                select: { must_change_pin: true }
            })
        ]);
        if (!restaurant) return res.status(404).json({ error: 'Tenant not found' });
        res.json({
            onboarding_status: restaurant.onboarding_status,
            requirements: {
                pin_change_required: me?.must_change_pin === true,
                profile_fields: {
                    name: !!restaurant.name,
                    address: !!restaurant.address,
                    phone: !!restaurant.phone
                }
            }
        });
    } catch (e: any) {
        console.error('[ERROR] GET /api/onboarding/status:', e.message);
        res.status(500).json({ error: 'Failed to load onboarding status' });
    }
});

/**
 * PATCH /api/onboarding/profile
 * Wizard profile step � allowlisted field set only.
 */
app.patch('/api/onboarding/profile', authMiddleware, requireRole('MANAGER', 'ADMIN', 'SUPER_ADMIN'), async (req, res) => {
    try {
        const allowed: Record<string, unknown> = {};
        for (const f of ['name', 'address', 'phone'] as const) {
            if (typeof req.body[f] === 'string' && req.body[f].trim().length > 0) allowed[f] = req.body[f].trim();
        }
        if (Object.keys(allowed).length === 0) {
            return res.status(400).json({ error: 'No editable profile fields provided (name, address, phone)' });
        }
        if (allowed.name !== undefined && String(allowed.name).length < 2) {
            return res.status(400).json({ error: 'Restaurant name must be at least 2 characters' });
        }

        const updated = await prisma.restaurants.update({
            where: { id: req.restaurantId },
            data: { ...allowed, updated_at: new Date() },
            select: { id: true, name: true, address: true, phone: true, onboarding_status: true }
        });

        await prisma.audit_logs.create({
            data: {
                restaurant_id: req.restaurantId!,
                staff_id: req.staffId,
                action_type: 'ONBOARDING_PROFILE_UPDATED',
                entity_type: 'RESTAURANT',
                entity_id: req.restaurantId!,
                details: { fields: Object.keys(allowed) },
                performed_by_role: req.role
            }
        });

        res.json({ success: true, restaurant: updated });
    } catch (e: any) {
        console.error('[ERROR] PATCH /api/onboarding/profile:', e.message);
        res.status(500).json({ error: 'Profile update failed' });
    }
});

/**
 * POST /api/onboarding/complete
 * Transactional lifecycle transition SETUP_INCOMPLETE ? ACTIVE.
 * Replays refuse safely with 409; never demotes an active tenant.
 */
app.post('/api/onboarding/complete', authMiddleware, requireRole('MANAGER', 'ADMIN', 'SUPER_ADMIN'), async (req, res) => {
    try {
        const me = await prisma.staff.findUnique({
            where: { id: req.staffId },
            select: { must_change_pin: true }
        });
        if (me?.must_change_pin === true) {
            return res.status(409).json({ error: 'Change your PIN before completing setup', code: 'PIN_CHANGE_REQUIRED' });
        }

        const result = await prisma.$transaction(async (tx) => {
            const r = await tx.restaurants.findUnique({
                where: { id: req.restaurantId },
                select: { onboarding_status: true, name: true }
            });
            if (!r) throw Object.assign(new Error('Tenant not found'), { statusCode: 404 });
            if (!r.name || r.name.trim().length < 2) {
                throw Object.assign(new Error('Restaurant name is required before completing setup'), { statusCode: 400 });
            }
            const updated = await tx.restaurants.updateMany({
                where: { id: req.restaurantId!, onboarding_status: 'SETUP_INCOMPLETE' },
                data: { onboarding_status: 'ACTIVE', updated_at: new Date() }
            });
            if (updated.count === 0) {
                throw Object.assign(new Error('Setup already completed'), { statusCode: 409 });
            }
            await tx.audit_logs.create({
                data: {
                    restaurant_id: req.restaurantId!,
                    staff_id: req.staffId,
                    action_type: 'ONBOARDING_COMPLETED',
                    entity_type: 'RESTAURANT',
                    entity_id: req.restaurantId!,
                    details: {},
                    performed_by_role: req.role
                }
            });
            return true;
        });

        if (result) return res.json({ success: true, onboarding_status: 'ACTIVE' });
    } catch (e: any) {
        const code = e?.statusCode;
        if (code === 409) return res.status(409).json({ error: e.message, code: 'ALREADY_ACTIVE' });
        if (code === 404) return res.status(404).json({ error: e.message });
        if (code === 400) return res.status(400).json({ error: e.message });
        console.error('[ERROR] POST /api/onboarding/complete:', e.message);
        res.status(500).json({ error: 'Completion failed' });
    }
});

/**
 * POST /api/staff
 * Create a new staff record (Initial Owner or regular staff)
 */
app.post('/api/staff', authMiddleware, tenantAccessMiddleware, requireRole('MANAGER', 'ADMIN', 'SUPER_ADMIN'), async (req, res) => {
    try {
        const { id, name, role, pin, status } = req.body;
        const restaurant_id = req.restaurantId;

        if (!restaurant_id || !name || !role || !pin) {
            return res.status(400).json({ error: 'Missing required staff fields' });
        }
        // F-V5: auth verifies against hashed_pin exclusively; the plaintext pin
        // column is never read. Store only the bcrypt hash (never plaintext),
        // and enforce the same 6-digit rule the login endpoint applies.
        if (!/^\d{6}$/.test(pin)) {
            return res.status(400).json({ error: 'PIN must be exactly 6 digits' });
        }
        const hashed_pin = await bcrypt.hash(pin, 12);

        const staffData: any = {
            restaurant_id,
            name,
            role,
            hashed_pin,
            pin: '',
            status: status || 'active'
        };
        if (id && typeof id === 'string' && id.trim().length > 0) {
            staffData.id = id.trim();
        }

        const staff = await prisma.staff.create({ data: staffData });

        console.log(`[REGISTRATION] Staff created: ${staff.name} as ${staff.role} for ${restaurant_id}`);
        const { pin: _pin, hashed_pin: _hashed_pin, ...sanitizedStaff } = staff;
        res.status(201).json(sanitizedStaff);
    } catch (error: any) {
        console.error('[ERROR] POST /api/staff:', error.message);
        res.status(500).json({ error: error.message || 'Failed to create staff' });
    }
});

/**
 * PATCH /api/staff
 * Update an existing staff record
 */
app.patch('/api/staff', authMiddleware, tenantAccessMiddleware, requireRole('MANAGER', 'ADMIN', 'SUPER_ADMIN'), async (req, res) => {
    try {
        const { id, name, role, pin, status, active_tables, image } = req.body;

        if (!id) {
            return res.status(400).json({ error: 'Staff ID is required for update' });
        }

        const existing = await prisma.staff.findUnique({ where: { id } });
        if (!existing || existing.restaurant_id !== req.restaurantId) {
            return res.status(403).json({ error: 'Access denied: Staff does not belong to this restaurant' });
        }

        const staffData: any = {};
        if (name !== undefined) staffData.name = name;
        if (role !== undefined) staffData.role = role;
        // F-V5: PIN changes go through the bcrypt pipeline only. Empty/absent
        // pin means "no change"; plaintext is never stored.
        if (pin !== undefined && pin !== null && pin !== '') {
            if (!/^\d{6}$/.test(pin)) {
                return res.status(400).json({ error: 'PIN must be exactly 6 digits' });
            }
            staffData.hashed_pin = await bcrypt.hash(pin, 12);
            staffData.pin = '';
        }
        if (status !== undefined) staffData.status = status;
        if (active_tables !== undefined) staffData.active_tables = active_tables;
        if (image !== undefined) staffData.image = image;

        const updatedStaff = await prisma.staff.update({
            where: { id },
            data: staffData
        });

        console.log(`[STAFF] Staff updated: ${updatedStaff.name} (${updatedStaff.id})`);
        const { pin: _pin, hashed_pin: _hashed_pin, ...sanitizedUpdated } = updatedStaff;
        res.json(sanitizedUpdated);
    } catch (error: any) {
        console.error('[ERROR] PATCH /api/staff:', error.message);
        res.status(500).json({ error: error.message || 'Failed to update staff' });
    }
});

/**
 * DELETE /api/staff
 * Delete a staff record
 */
app.delete('/api/staff', authMiddleware, tenantAccessMiddleware, requireRole('MANAGER', 'ADMIN', 'SUPER_ADMIN'), async (req, res) => {
    try {
        const { id } = req.query;
        
        if (!id || typeof id !== 'string') {
            return res.status(400).json({ error: 'Staff ID is required for deletion' });
        }

        const existing = await prisma.staff.findUnique({ where: { id } });
        if (!existing || existing.restaurant_id !== req.restaurantId) {
            return res.status(403).json({ error: 'Access denied: Staff does not belong to this restaurant' });
        }

        await prisma.staff.delete({
            where: { id }
        });

        console.log(`[STAFF] Staff deleted: ${id}`);
        res.json({ success: true, message: 'Staff deleted successfully' });
    } catch (error: any) {
        console.error('[ERROR] DELETE /api/staff:', error.message);
        res.status(500).json({ error: error.message || 'Failed to delete staff' });
    }
});

/**
 * GET /api/restaurants
 * Fetch all restaurants (for super admin dashboard)
 */
app.get('/api/restaurants', authMiddleware, tenantAccessMiddleware, async (_req, res) => {
    try {
        const restaurants = await prisma.restaurants.findMany({
            select: {
                id: true,
                name: true,
                slug: true,
                phone: true,
                address: true,
                subscription_plan: true,
                subscription_status: true,
                created_at: true,
                updated_at: true,
                logo_url: true
            }
        });
        res.json(restaurants);
    } catch (error: any) {
        console.error('[ERROR] GET /api/restaurants:', error.message);
        res.status(500).json({ error: error.message || 'Failed to fetch restaurants' });
    }
});

/**
 * DELETE /api/restaurants/:id
 * Archive a restaurant (soft-delete). Replaces the previous hard delete.
 *
 * Task 04-4: instead of deleting rows (which violates RESTRICT FK constraints on
 * financial tables), the restaurant is archived:
 *   - is_active = false  (tenantAccessMiddleware now reports BLOCKED)
 *   - subscription_status = SUSPENDED via setSubscriptionStatus (writes a
 *     subscription_events row so the lifecycle history survives)
 *   - audit-logged with the platform actor identity
 *
 * Hard delete is ONLY available through a dev script that refuses production and
 * any database containing orders, payments, or journal entries.
 */
app.delete('/api/restaurants/:id', platformAuthMiddleware, requirePlatformRole('PLATFORM_OWNER'), async (req, res) => {
    const { id } = req.params;
    const actor = req.platformUser;
    if (!actor) {
        return res.status(401).json({ error: 'Platform authentication required' });
    }
    try {
        const restaurant = await prisma.restaurants.findUnique({
            where: { id },
            select: { id: true, is_active: true, subscription_status: true },
        });
        if (!restaurant) {
            return res.status(404).json({ error: 'Restaurant not found' });
        }
        if (!restaurant.is_active) {
            return res.status(409).json({ error: 'Restaurant already archived' });
        }

        await prisma.$transaction(async (tx) => {
            // Archive: flip is_active off (BLOCKED) and drive status to SUSPENDED
            // through the single writer so subscription_events is written atomically.
            await tx.restaurants.update({
                where: { id },
                data: { is_active: false },
            });
            await setSubscriptionStatusInTransaction(tx, {
                restaurantId: id,
                toStatus: 'SUSPENDED',
                actorType: 'SUPER_ADMIN',
                actorId: actor.id,
                reason: 'tenant_archived_by_platform_admin',
            });

            await tx.audit_logs.create({
                data: {
                    restaurant_id: id,
                    staff_id: null,
                    action_type: 'RESTAURANT_ARCHIVED',
                    entity_type: 'restaurant',
                    entity_id: id,
                    details: {
                        actor_id: actor.id,
                        actor_email: actor.email,
                        actor_role: actor.role,
                        actor_name: actor.name,
                        reason: 'platform_admin_archive',
                    },
                },
            });
        });

        invalidateTenantAccessCache(id);
        res.json({ success: true, message: 'Restaurant archived', id, restaurant_id: id });
    } catch (error: any) {
        console.error('[ERROR] DELETE /api/restaurants/:id:', error.message);
        res.status(500).json({ error: error.message || 'Failed to archive restaurant' });
    }
});

/**
 * POST /api/auth/verify-pin
 * Verify a PIN for specific action authorization (Manager PIN override)
 */
app.post('/api/auth/verify-pin', verifyPinLimiter, authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { pin, requiredRole, staff_name } = req.body;
    const ipAddress = req.ip || req.connection.remoteAddress || 'unknown';
    const restaurantId = req.restaurantId;

    if (!pin || typeof pin !== 'string' || !/^\d{6}$/.test(pin)) {
        return res.status(400).json({ error: 'Invalid credentials' });
    }

    // Mission 016B (F-SEC-1): manager overrides are tenant-bound. The tenant
    // comes exclusively from the authenticated context; candidates are matched
    // by bcrypt against stored hashes � the plaintext column is never read.
    if (!restaurantId) {
        return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Task 07b: Device-bound PIN verification.
    // When deviceFingerprint or ff_device cookie is provided (or cloud mode),
    // verify the device is ACTIVE and belongs to this staff member (or is SHARED).
    const verifyPinDeviceFingerprint = req.body.deviceFingerprint || req.cookies?.ff_device;
    if (verifyPinDeviceFingerprint || isCloudDeploymentMode()) {
        if (verifyPinDeviceFingerprint) {
            const normalized = StaffDeviceService.normalize({ fingerprint: verifyPinDeviceFingerprint });
            if (!normalized) {
                return res.status(400).json({
                    error: 'Invalid device fingerprint',
                    code: 'INVALID_DEVICE_FINGERPRINT'
                });
            }
            const deviceRecord = await prisma.registered_devices.findFirst({
                where: {
                    restaurant_id: restaurantId,
                    device_fingerprint: normalized.fingerprint
                }
            });
            if (!deviceRecord) {
                return res.status(403).json({
                    error: 'Device not registered for this restaurant.',
                    code: 'DEVICE_NOT_ACTIVE'
                });
            }
            if (deviceRecord.device_status !== 'ACTIVE') {
                return res.status(403).json({
                    error: 'Device is not active.',
                    code: 'DEVICE_NOT_ACTIVE'
                });
            }
            if (deviceRecord.device_mode === 'PERSONAL_DEVICE' && deviceRecord.user_id && deviceRecord.user_id !== req.staffId) {
                return res.status(403).json({
                    error: 'This device is assigned to another user.',
                    code: 'DEVICE_PIN_MISMATCH'
                });
            }
        }
    }

    try {
        const nameFilter = typeof staff_name === 'string' && staff_name.trim().length > 0 ? staff_name.trim() : undefined;

        const candidates = await prisma.staff.findMany({
            where: {
                restaurant_id: restaurantId,
                status: 'active',
                hashed_pin: { not: null },
                ...(nameFilter ? { name: nameFilter } : {})
            },
            select: {
                id: true,
                name: true,
                role: true,
                restaurant_id: true,
                hashed_pin: true,
                pin_expires_at: true,
                failed_login_count: true,
                locked_until: true
            }
        });

        const now = new Date();
        const eligible = candidates.filter(c => !c.locked_until || c.locked_until <= now);

        let staff: (typeof eligible)[number] | null = null;
        for (const candidate of eligible) {
            try {
                if (candidate.hashed_pin && await bcrypt.compare(pin, candidate.hashed_pin)) {
                    staff = candidate;
                    break;
                }
            } catch (e) {
                await prisma.audit_logs.create({
                    data: {
                        restaurant_id: restaurantId,
                        staff_id: candidate.id,
                        action_type: 'STAFF_LOGIN_FAILED',
                        entity_type: 'STAFF',
                        entity_id: candidate.id,
                        details: {
                            reason: 'bcrypt_error',
                            context: 'verify-pin',
                            error: (e as Error).message,
                            ip_address: ipAddress
                        }
                    }
                });
            }
        }

        if (!staff) {
            if (eligible.length === 1) {
                const c = eligible[0];
                const newFailedCount = (c.failed_login_count || 0) + 1;
                const updateData: any = { failed_login_count: newFailedCount };

                if (newFailedCount >= 5) {
                    updateData.locked_until = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes
                    await prisma.audit_logs.create({
                        data: {
                            restaurant_id: restaurantId,
                            staff_id: c.id,
                            action_type: 'STAFF_LOCKED',
                            entity_type: 'STAFF',
                            entity_id: c.id,
                            details: {
                                failed_count: newFailedCount,
                                locked_until: updateData.locked_until.toISOString(),
                                context: 'verify-pin',
                                ip_address: ipAddress
                            }
                        }
                    });
                }

                await prisma.staff.update({
                    where: { id: c.id },
                    data: updateData
                });

                await prisma.audit_logs.create({
                    data: {
                        restaurant_id: restaurantId,
                        staff_id: c.id,
                        action_type: 'STAFF_LOGIN_FAILED',
                        entity_type: 'STAFF',
                        entity_id: c.id,
                        details: {
                            reason: 'invalid_pin',
                            failed_count: newFailedCount,
                            context: 'verify-pin',
                            ip_address: ipAddress
                        }
                    }
                });
            } else {
                await prisma.audit_logs.create({
                    data: {
                        restaurant_id: restaurantId,
                        action_type: 'STAFF_LOGIN_FAILED',
                        entity_type: 'RESTAURANT',
                        entity_id: restaurantId,
                        details: {
                            reason: 'invalid_pin_multi_candidate',
                            context: 'verify-pin',
                            candidates: eligible.length,
                            ip_address: ipAddress
                        }
                    }
                });
            }

            return res.status(401).json({ error: 'Invalid credentials' });
        }

        if (staff.pin_expires_at && staff.pin_expires_at <= now) {
            await prisma.audit_logs.create({
                data: {
                    restaurant_id: restaurantId,
                    staff_id: staff.id,
                    action_type: 'STAFF_LOGIN_FAILED',
                    entity_type: 'STAFF',
                    entity_id: staff.id,
                    details: {
                        reason: 'pin_expired',
                        context: 'verify-pin',
                        ip_address: ipAddress
                    }
                }
            });
            return res.status(403).json({
                error: 'PIN_EXPIRED',
                code: 'PIN_EXPIRED',
                message: 'This PIN has expired and cannot be used. Request a new PIN from FireFlow support.'
            });
        }

        if (requiredRole && staff.role !== requiredRole && staff.role !== 'SUPER_ADMIN') {
            return res.status(403).json({ error: 'Insufficient privileges for required role: ' + requiredRole });
        }

        await prisma.staff.update({
            where: { id: staff.id },
            data: { failed_login_count: 0, locked_until: null }
        });

        res.json({
            success: true,
            staff: {
                id: staff.id,
                name: staff.name,
                role: staff.role
            }
        });
    } catch (e: any) {
        res.status(500).json({ error: 'Verification failed' });
    }
});

/**
 * POST /api/auth/setup-pin
 * Authenticated user sets a Fast PIN on their ACTIVE device.
 * Body: { pin, deviceFingerprint? }
 */
app.post('/api/auth/setup-pin', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { pin, deviceFingerprint } = req.body || {};
    const staffId = req.staffId;
    const restaurantId = req.restaurantId;

    if (!pin || typeof pin !== 'string' || !/^\d{4,6}$/.test(pin)) {
        return res.status(400).json({ error: 'PIN must be 4-6 digits' });
    }
    if (!staffId || !restaurantId) {
        return res.status(401).json({ error: 'Authentication required' });
    }

    // Resolve device fingerprint from body or ff_device cookie
    const fp = deviceFingerprint || req.cookies?.ff_device;

    try {
        // Verify the caller's device is ACTIVE for this restaurant
        const deviceRecord = fp
            ? await prisma.registered_devices.findFirst({
                where: {
                    restaurant_id: restaurantId,
                    device_fingerprint: fp
                }
            })
            : null;

        if (!deviceRecord) {
            return res.status(403).json({
                error: 'No active device found for this restaurant.',
                code: 'DEVICE_NOT_ACTIVE'
            });
        }

        if (deviceRecord.device_status !== 'ACTIVE') {
            return res.status(403).json({
                error: 'Device is not active.',
                code: 'DEVICE_NOT_ACTIVE'
            });
        }

        if (deviceRecord.device_mode === 'PERSONAL_DEVICE' && deviceRecord.user_id && deviceRecord.user_id !== staffId) {
            return res.status(403).json({
                error: 'This device is assigned to another user.',
                code: 'DEVICE_ASSIGNED_TO_OTHER_USER'
            });
        }

        // Hash the PIN using bcrypt (same cost as staff PIN)
        const pinHash = await bcrypt.hash(pin, 12);

        await prisma.staff.update({
            where: { id: staffId },
            data: {
                hashed_pin: pinHash,
                pin: '',
                must_change_pin: false
            }
        });

        await prisma.audit_logs.create({
            data: {
                restaurant_id: restaurantId,
                staff_id: staffId,
                action_type: 'STAFF_PIN_SETUP',
                entity_type: 'STAFF',
                entity_id: staffId,
                details: {
                    device_id: deviceRecord.id,
                    device_fingerprint_prefix: fp.slice(0, 12)
                },
                ip_address: req.ip || 'unknown'
            }
        });

        res.json({ ok: true });
    } catch (e: any) {
        console.error('[AUTH] POST /setup-pin error:', e.message);
        res.status(500).json({ error: 'PIN setup failed' });
    }
});

/**
 * Owner session refresh (`user_sessions`), keyed by the httpOnly cookie.
 *
 * Rotates inside the token family; replaying a rotated token revokes the whole
 * family and forces a fresh sign-in. The raw token never appears in the body.
 */
async function handleUserSessionRefresh(req: any, res: any, cookieToken: string): Promise<void> {
    try {
        const result = await userSessionService.rotateUserRefreshToken(cookieToken);

        if ('error' in result) {
            if (result.error === 'TOKEN_REUSE_DETECTED') {
                userSessionService.clearRefreshCookie(res);
                await prisma.system_logs.create({
                    data: {
                        level: 'WARN',
                        service: 'auth',
                        action: 'USER_REFRESH_TOKEN_REUSE',
                        metadata: { ip_address: req.ip || 'unknown' },
                    },
                }).catch(() => { });
                return res.status(401).json({
                    error: 'Refresh token reuse detected. All sessions have been revoked.',
                    code: 'TOKEN_REUSE_DETECTED',
                });
            }
            if (result.error === 'SESSION_RESTAURANT_UNBOUND') {
                // Task 03b: pre-03b session row. Already revoked with its family.
                userSessionService.clearRefreshCookie(res);
                await prisma.system_logs.create({
                    data: {
                        level: 'WARN',
                        service: 'auth',
                        action: 'USER_SESSION_RESTAURANT_UNBOUND',
                        metadata: { ip_address: req.ip || 'unknown' },
                    },
                }).catch(() => { });
                return res.status(401).json({
                    error: 'Session is not bound to a restaurant. Please sign in again.',
                    code: 'SESSION_RESTAURANT_UNBOUND',
                });
            }
            return res.status(401).json({
                error: 'Invalid or expired refresh token',
                code: 'INVALID_REFRESH_TOKEN',
            });
        }

        // Task 03b: the tenant comes from the session row, never from
        // "most recently updated membership". The rule itself lives in
        // resolveOwnerRefreshTarget so it can be tested without booting the API.
        const resolution = await resolveOwnerRefreshTarget(prisma, result.session);

        if (!resolution.ok) {
            if (resolution.revokeFamily) {
                userSessionService.clearRefreshCookie(res);
                await userSessionService.revokeUserSessionFamily(result.session.tokenFamilyId);
                await prisma.system_logs.create({
                    data: {
                        level: 'WARN',
                        service: 'auth',
                        action: `USER_REFRESH_${resolution.code}`,
                        metadata: { ip_address: req.ip || 'unknown', token_family_id: result.session.tokenFamilyId },
                    },
                }).catch(() => { });
            }
            return res.status(resolution.status).json({ error: resolution.error, code: resolution.code });
        }

        const { user, staff } = resolution;

        const accessToken = jwtService.generateAccessToken(staff.id, resolution.restaurantId, staff.role, staff.name);

        userSessionService.setRefreshCookie(res, result.token);

        // Task 03f: same shape as the login response so the client can reuse
        // completeLogin() and stay signed in across a reload. The raw refresh
        // token stays in the cookie; nothing sensitive is in the body.
        const payload = buildOwnerSessionPayload({
            accessToken,
            email: user.email,
            staff,
            restaurant: resolution.restaurant,
            lastLogin: staff.last_login,
            tenantAccess: resolution.tenantAccess,
        });

        await prisma.audit_logs.create({
            data: {
                restaurant_id: resolution.restaurantId,
                staff_id: staff.id,
                action_type: 'USER_SESSION_ROTATED',
                entity_type: 'USER',
                entity_id: user.id,
                details: { token_family_id: result.session.tokenFamilyId },
            },
        }).catch(() => { });

        // Task 03f: the login-shaped payload (access_token is kept for older clients).
        res.json({ ...payload, access_token: accessToken, expires_in: 15 * 60 });
    } catch (error: any) {
        console.error('[ERROR] /api/auth/refresh (user session):', error.message);
        res.status(401).json({ error: 'Token refresh failed' });
    }
}

/**
 * POST /api/auth/refresh
 * Generate new access token using refresh token
 * 
 * Request: { refresh_token: "jwt" }
 * Response: {
 *   access_token: "jwt",
 *   expires_in: 900
 * }
 * 
 * TODO (Phase 2c): Implement token rotation (rotate refresh token on use)
 * TODO (Phase 2c): Track refresh token usage to detect token reuse attacks
 */
app.post('/api/auth/refresh', async (req, res) => {
    const { refresh_token } = req.body;

    // Owner sessions carry their refresh token in an httpOnly cookie.
    if (!refresh_token) {
        const cookieToken = userSessionService.readRefreshCookie(req);
        if (cookieToken) {
            await handleUserSessionRefresh(req, res, cookieToken);
            return;
        }
        return res.status(400).json({ error: 'Missing refresh_token' });
    }

    try {
        const tokenHash = refreshTokenService.hashToken(refresh_token);
        const now = new Date();

        const existingToken = await prisma.refresh_tokens.findFirst({
            where: {
                token_hash: tokenHash,
                revoked_at: null,
                expires_at: { gt: now },
            },
            select: {
                id: true,
                token_family_id: true,
                staff_id: true,
                restaurant_id: true,
            },
        });

        if (!existingToken) {
            const isRevoked = await refreshTokenService.isTokenRevoked(refresh_token);
            if (isRevoked) {
                await refreshTokenService.revokeStaffRefreshTokenFamily(
                    (await prisma.refresh_tokens.findFirst({
                        where: { token_hash: tokenHash },
                        select: { token_family_id: true, staff_id: true },
                    }))?.token_family_id || '',
                    (await prisma.refresh_tokens.findFirst({
                        where: { token_hash: tokenHash },
                        select: { staff_id: true },
                    }))?.staff_id || ''
                );
                return res.status(401).json({
                    error: 'Refresh token reuse detected. All sessions have been revoked.',
                    code: 'TOKEN_REUSE_DETECTED'
                });
            }

            return res.status(401).json({
                error: 'Invalid or expired refresh token',
                code: 'INVALID_REFRESH_TOKEN'
            });
        }

        const staff = await prisma.staff.findUnique({
            where: { id: existingToken.staff_id },
            select: { id: true, status: true, restaurant_id: true, role: true, name: true },
        });

        if (!staff || staff.status !== 'active') {
            return res.status(401).json({
                error: 'Staff member is no longer active',
                code: 'STAFF_INACTIVE'
            });
        }

        const restaurant = await prisma.restaurants.findFirst({
            where: { id: existingToken.restaurant_id },
            select: { is_active: true },
        });

        if (!restaurant || !restaurant.is_active) {
            return res.status(403).json({
                error: 'Restaurant is inactive',
                code: 'RESTAURANT_INACTIVE'
            });
        }

        const rotationResult = await refreshTokenService.rotateStaffRefreshToken(refresh_token);
        if (!rotationResult) {
            return res.status(500).json({ error: 'Token rotation failed' });
        }

        const newAccessToken = jwtService.generateAccessToken(
            staff.id,
            staff.restaurant_id,
            staff.role,
            staff.name
        );

        await prisma.audit_logs.create({
            data: {
                restaurant_id: staff.restaurant_id,
                staff_id: staff.id,
                action_type: 'REFRESH_TOKEN_ROTATED',
                entity_type: 'STAFF',
                entity_id: staff.id,
                details: {
                    token_family_id: rotationResult.familyId,
                    timestamp: new Date().toISOString(),
                },
            },
        });

        res.json({
            access_token: newAccessToken,
            refresh_token: rotationResult.newToken,
            expires_in: 15 * 60
        });

    } catch (error: any) {
        console.error('[ERROR] /api/auth/refresh:', error.message);
        res.status(401).json({ error: 'Token refresh failed' });
    }
});

/**
 * POST /api/auth/logout
 * Revoke tokens (placeholder for Phase 2c token blacklist)
 * 
 * TODO (Phase 2c): Implement token blacklist in Redis
 * For now, clients should discard tokens on logout
 */
app.post('/api/auth/logout', authMiddleware, async (req, res) => {
    const staffId = req.staffId;
    const { refresh_token } = req.body;

    if (!staffId) {
        return res.status(401).json({ error: 'Not authenticated' });
    }

    try {
        // Owner sessions: revoke the session carried by the httpOnly cookie.
        const userCookieToken = userSessionService.readRefreshCookie(req);
        let userSessionRevoked = false;
        if (userCookieToken) {
            userSessionRevoked = await userSessionService.revokeUserSession(userCookieToken);
            userSessionService.clearRefreshCookie(res);
        }

        // Mission 016B (F-SEC-4): logout is authoritative server-side. Revoke
        // the caller's active refresh-token family regardless of what the
        // client sends; an explicitly supplied refresh_token is revoked too.
        const activeSession = await prisma.refresh_tokens.findFirst({
            where: { staff_id: staffId, revoked_at: null, expires_at: { gt: new Date() } },
            orderBy: { created_at: 'desc' },
            select: { token_family_id: true },
        });
        let familyRevokedCount = 0;
        if (activeSession?.token_family_id) {
            familyRevokedCount = await refreshTokenService.revokeStaffRefreshTokenFamily(activeSession.token_family_id, staffId);
        }
        if (refresh_token) {
            await refreshTokenService.revokeStaffRefreshToken(refresh_token);
        }

        await prisma.audit_logs.create({
            data: {
                restaurant_id: req.restaurantId,
                staff_id: staffId,
                action_type: 'STAFF_LOGOUT',
                entity_type: 'STAFF',
                entity_id: staffId,
                details: {
                    timestamp: new Date().toISOString(),
                    refresh_token_revoked: !!refresh_token,
                    family_revoked_sessions: familyRevokedCount,
                    user_session_revoked: userSessionRevoked,
                }
            }
        });

        res.json({ success: true, message: 'Logged out successfully' });

    } catch (error: any) {
        console.error('[ERROR] /api/auth/logout:', error.message);
        res.status(500).json({ error: 'Logout failed' });
    }
});


// ==========================================
// ⚙︝ 2. OPERATIONAL ROUTES (SPECIFIC)
// ==========================================

// Get operations config for a restaurant (M034-G2 Unified Endpoint)
app.get('/api/operations/config/:restaurantId', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { restaurantId } = req.params;

    // SaaS Security: Only allow fetching config for own restaurant
    if (req.restaurantId !== restaurantId) {
        return res.status(403).json({ error: 'Access denied: Cannot access configuration for another restaurant' });
    }

    try {
        const [restaurant, dbDefaults, ownerInvite] = await Promise.all([
            prisma.restaurants.findUnique({
                where: { id: restaurantId },
                select: {
                    name: true,
                    address: true,
                    phone: true,
                    currency: true,
                    timezone: true,
                    fbr_ntn: true,
                    tax_enabled: true,
                    tax_rate: true,
                    service_charge_enabled: true,
                    service_charge_rate: true,
                    default_guest_count: true,
                    default_rider_float: true
                }
            }),
            prisma.order_type_defaults.findMany({
                where: { restaurant_id: restaurantId }
            }),
            prisma.owner_invites.findFirst({
                where: {
                    restaurant_id: restaurantId,
                    state: { not: 'REVOKED' }
                },
                orderBy: { created_at: 'desc' },
                select: { email: true }
            })
        ]);

        if (!restaurant) {
            return res.status(404).json({ error: 'Restaurant not found' });
        }

        const order_type_defaults = dbDefaults.reduce((acc, curr) => {
            acc[curr.order_type] = {
                tax_rate: Number(curr.tax_rate),
                tax_type: curr.tax_type,
                tax_enabled: curr.tax_enabled,
                svc_rate: Number(curr.svc_rate),
                svc_enabled: curr.svc_enabled,
                delivery_fee: Number(curr.delivery_fee),
                discount_max: Number(curr.discount_max),
                tax_exempt: false
            };
            return acc;
        }, {} as any);

        // Derive dynamic delivery fee from order_type_defaults (DELIVERY or DINE_IN)
        const deliveryDefault = dbDefaults.find(d => d.order_type === 'DELIVERY');
        const resolvedDeliveryFee = deliveryDefault !== undefined
            ? Number(deliveryDefault.delivery_fee)
            : 250;

        res.json({
            success: true,
            config: {
                // Core Restaurant Identity
                business_name: restaurant.name || '',
                business_address: restaurant.address || '',
                business_phone: restaurant.phone || '',
                business_email: ownerInvite?.email || '',
                ntn_number: restaurant.fbr_ntn || '',
                currency: restaurant.currency || 'PKR',
                timezone: restaurant.timezone || 'Asia/Karachi',

                // Operational Defaults
                order_type_defaults,
                taxEnabled: restaurant.tax_enabled,
                taxRate: Number(restaurant.tax_rate || 0),
                serviceChargeEnabled: restaurant.service_charge_enabled,
                serviceChargeRate: Number(restaurant.service_charge_rate || 0),
                defaultDeliveryFee: resolvedDeliveryFee,
                default_delivery_fee: resolvedDeliveryFee,
                defaultGuestCount: restaurant.default_guest_count || 2,
                defaultRiderFloat: Number(restaurant.default_rider_float || 5000)
            }
        });
    } catch (e: any) {
        console.error('Get operations config error:', e);
        res.status(500).json({ error: e.message });
    }
});

// Get restaurant identity/profile
app.get('/api/restaurants/:restaurantId/profile', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const { restaurantId } = req.params;
        const restaurant = await prisma.restaurants.findUnique({
            where: { id: restaurantId },
            select: { name: true, address: true, phone: true, fbr_ntn: true }
        });
        
        if (!restaurant) {
            return res.status(404).json({ error: 'Restaurant not found' });
        }
        
        res.json({ success: true, restaurant });
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

// Save restaurant identity/profile
app.patch('/api/restaurants/:restaurantId/profile',
  authMiddleware,
  tenantAccessMiddleware,
  requireRole('MANAGER', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    try {
      const { restaurantId } = req.params;
      const { name, address, phone, tax_number } = req.body;
      
      const updated = await prisma.restaurants.update({
        where: { id: restaurantId },
        data: {
          ...(name && { name }),
          ...(address && { address }),
          ...(phone && { phone }),
          ...(tax_number && { fbr_ntn: tax_number })
    }
});

// ==========================================
// 📊 3. ANALYTICS
// ==========================================
      
      res.json({ success: true, restaurant: updated });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message });
    }
  }
);

// Save operations config for a restaurant (M034-G2 Unified Endpoint)
app.patch('/api/operations/config/:restaurantId',
  authMiddleware,
  tenantAccessMiddleware,
  requireRole('MANAGER', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res) => {
    const { restaurantId } = req.params;

    // SaaS Security: Only allow updating own restaurant config
    if (req.restaurantId !== restaurantId) {
        return res.status(403).json({ error: 'Access denied: Cannot update configuration for another restaurant' });
    }

    try {
        const existing = await prisma.restaurants.findUnique({
            where: { id: restaurantId },
            select: { id: true }
        });

        if (!existing) {
            return res.status(404).json({ error: 'Restaurant not found' });
        }

        // Strict Allowlist for restaurants table
        const restaurantData: any = {};
        if (typeof req.body.business_name === 'string' && req.body.business_name.trim().length >= 2) {
            restaurantData.name = req.body.business_name.trim();
        } else if (typeof req.body.name === 'string' && req.body.name.trim().length >= 2) {
            restaurantData.name = req.body.name.trim();
        }

        if (typeof req.body.business_address === 'string') {
            restaurantData.address = req.body.business_address.trim();
        } else if (typeof req.body.address === 'string') {
            restaurantData.address = req.body.address.trim();
        }

        if (typeof req.body.business_phone === 'string') {
            restaurantData.phone = req.body.business_phone.trim();
        } else if (typeof req.body.phone === 'string') {
            restaurantData.phone = req.body.phone.trim();
        }

        if (typeof req.body.ntn_number === 'string') {
            restaurantData.fbr_ntn = req.body.ntn_number.trim();
        } else if (typeof req.body.tax_number === 'string') {
            restaurantData.fbr_ntn = req.body.tax_number.trim();
        }

        if (typeof req.body.currency === 'string') {
            restaurantData.currency = req.body.currency.trim();
        }
        if (typeof req.body.timezone === 'string') {
            restaurantData.timezone = req.body.timezone.trim();
        }

        if (req.body.taxEnabled !== undefined) restaurantData.tax_enabled = Boolean(req.body.taxEnabled);
        if (req.body.taxRate !== undefined) restaurantData.tax_rate = Number(req.body.taxRate) || 0;
        if (req.body.serviceChargeEnabled !== undefined) restaurantData.service_charge_enabled = Boolean(req.body.serviceChargeEnabled);
        if (req.body.serviceChargeRate !== undefined) restaurantData.service_charge_rate = Number(req.body.serviceChargeRate) || 0;
        if (req.body.defaultGuestCount !== undefined) {
            restaurantData.default_guest_count = Math.max(1, Math.min(20, Number(req.body.defaultGuestCount) || 2));
        }
        if (req.body.defaultRiderFloat !== undefined) {
            restaurantData.default_rider_float = Number(req.body.defaultRiderFloat) || 5000;
        }

        const updatedRestaurant = Object.keys(restaurantData).length > 0
            ? await prisma.restaurants.update({
                where: { id: restaurantId },
                data: { ...restaurantData, updated_at: new Date() }
            })
            : await prisma.restaurants.findUnique({ where: { id: restaurantId } });

        const deliveryDefault = await prisma.order_type_defaults.findFirst({
            where: { restaurant_id: restaurantId, order_type: 'DELIVERY' }
        });
        const resolvedDeliveryFee = req.body.defaultDeliveryFee !== undefined
            ? Number(req.body.defaultDeliveryFee)
            : (deliveryDefault ? Number(deliveryDefault.delivery_fee) : 250);

        const config = {
            business_name: updatedRestaurant?.name || '',
            business_address: updatedRestaurant?.address || '',
            business_phone: updatedRestaurant?.phone || '',
            ntn_number: updatedRestaurant?.fbr_ntn || '',
            currency: updatedRestaurant?.currency || 'PKR',
            timezone: updatedRestaurant?.timezone || 'Asia/Karachi',
            taxEnabled: Boolean(updatedRestaurant?.tax_enabled),
            taxRate: Number(updatedRestaurant?.tax_rate || 0),
            serviceChargeEnabled: Boolean(updatedRestaurant?.service_charge_enabled),
            serviceChargeRate: Number(updatedRestaurant?.service_charge_rate || 0),
            defaultDeliveryFee: resolvedDeliveryFee,
            default_delivery_fee: resolvedDeliveryFee,
            defaultGuestCount: updatedRestaurant?.default_guest_count || 2,
            defaultRiderFloat: Number(updatedRestaurant?.default_rider_float || 5000),
            allowOverCapacity: req.body.allowOverCapacity !== undefined ? Boolean(req.body.allowOverCapacity) : true,
            maxOverCapacityGuests: Number(req.body.maxOverCapacityGuests) || 3,
            enableTableMerging: Boolean(req.body.enableTableMerging)
        };

        io.to(`restaurant:${restaurantId}`).emit('config:updated', { restaurantId, config });

        res.json({
            success: true,
            message: 'Configuration saved successfully',
            config
        });
    } catch (e: any) {
        console.error('Update operations config error:', e);
        res.status(500).json({ error: e.message });
    }
});

// GET order-settings (OrderDefaults configs from Prisma)
app.get('/api/operations/order-settings', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const defaults = await prisma.order_type_defaults.findMany({
            where: { restaurant_id: req.restaurantId }
        });
        res.json({ success: true, settings: defaults });
    } catch (e: any) {
        console.error('Get order settings error:', e);
        res.status(500).json({ error: e.message });
    }
});

// PATCH order-settings
app.patch('/api/operations/order-settings', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const { settings } = req.body;
        
        // Save operational defaults (if the table exists, else we simulate it or ignore)
        // E.g., we can update restaurants table if those columns existed, 
        // but for now let's just update order_type_defaults
        
        if (settings) {
            for (const [orderType, config] of Object.entries(settings) as any) {
                const existing = await prisma.order_type_defaults.findFirst({
                    where: { restaurant_id: req.restaurantId, order_type: orderType }
                });
                if (existing) {
                    await prisma.order_type_defaults.update({
                        where: { id: existing.id },
                        data: {
                            tax_enabled: config.tax_enabled,
                            tax_rate: config.tax_rate.toString(),
                            tax_type: config.tax_type,
                            svc_enabled: config.svc_enabled,
                            svc_rate: config.svc_rate.toString(),
                            discount_max: config.discount_max.toString(),
                            delivery_fee: config.delivery_fee?.toString() || '0'
                        }
                    });
                } else {
                    await prisma.order_type_defaults.create({
                        data: {
                            restaurant_id: req.restaurantId!,
                            order_type: orderType,
                            tax_enabled: config.tax_enabled,
                            tax_rate: config.tax_rate.toString(),
                            tax_type: config.tax_type,
                            svc_enabled: config.svc_enabled,
                            svc_rate: config.svc_rate.toString(),
                            discount_max: config.discount_max.toString(),
                            delivery_fee: config.delivery_fee?.toString() || '0'
                        }
                    });
                }
            }
        }
        res.json({ success: true, message: 'Settings saved' });
    } catch (e: any) {
        console.error('Patch order settings error:', e);
        res.status(500).json({ error: e.message });
    }
});

// ==========================================

// ✅ FIXED: Upsert route prioritized to handle order creation and table status
app.post('/api/orders/upsert', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const data = req.body;
        if (!data.type) return res.status(400).json({ error: 'Order type is required' });

        // SaaS Security: Force tenant isolation
        data.restaurant_id = req.restaurantId;
        data.restaurantId = req.restaurantId;

        const service = OrderServiceFactory.getService(data.type);
        let result;

        if (data.id) {
            result = await service.updateOrder(req.restaurantId!, data.id, data);
        } else {
            result = await service.createOrder(data);
        }

        // Logic to update table status if it is a DINE_IN order
        if (data.type === 'DINE_IN' && data.table_id) {
            await prisma.tables.update({
                where: { id: data.table_id },
                data: {
                    status: 'OCCUPIED',
                    active_order_id: result.id
                }
            });
        }

        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'orders', eventType: 'UPDATE', data: result });
        res.json(result);
    } catch (e: any) {
        console.error("Order Upsert Error:", e);
        res.status(500).json({ error: e.message });
    }
});



// New simplified Order CRUD for POS
app.post('/api/orders', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const data = req.body;
        if (!data.type) return res.status(400).json({ error: 'Order type is required' });

        // SaaS Security: Force tenant isolation
        data.restaurant_id = req.restaurantId;
        data.restaurantId = req.restaurantId;

        const service = OrderServiceFactory.getService(data.type);
        const result = await service.createOrder(data);

        res.json(result);
    } catch (e: any) {
        console.error("POST /api/orders error:", e);
        res.status(500).json({ error: e.message });
    }
});

app.patch('/api/orders/:id', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const { id } = req.params;
        const data = req.body;

        if (data.status === 'CANCELLED' || data.status === 'VOIDED') {
            if (req.role !== 'MANAGER' && req.role !== 'ADMIN' && req.role !== 'SUPER_ADMIN') {
                return res.status(403).json({ error: 'Insufficient permissions for void/cancel', code: 'INSUFFICIENT_PERMISSION' });
            }
        }

        // SaaS Security: Force tenant isolation verify
        const order = await prisma.orders.findUnique({
            where: {
                id,
                restaurant_id: req.restaurantId
            }
        });

        if (!order) return res.status(404).json({ error: 'Order not found or unauthorized' });

        if (!data.type) data.type = order.type;

        if (data.refund_transaction_id) {
            return res.status(403).json({ error: 'Refund state cannot be set through generic order update', code: 'REFUND_BOUNDARY_VIOLATION' });
        }

        const service = OrderServiceFactory.getService(data.type);
        const result = await service.updateOrder(req.restaurantId!, id, data);

        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'orders', eventType: 'UPDATE', data: result });
        res.json(result);
    } catch (e: any) {
        console.error("PATCH /api/orders error:", e);
        res.status(500).json({ error: e.message });
    }
});

app.delete('/api/orders/:id', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const { id } = req.params;
        const order = await prisma.orders.findUnique({
            where: {
                id,
                restaurant_id: req.restaurantId // SaaS Security
            }
        });
        if (!order) {
            // [M018-F01] Cross-tenant / unknown probes are logged in the
            // CALLER's tenant: the record captures the attempt without
            // revealing whether the target order exists elsewhere.
            await prisma.audit_logs.create({
                data: {
                    restaurant_id: req.restaurantId!,
                    action_type: 'ORDER_DELETE_BLOCKED',
                    entity_type: 'ORDER',
                    entity_id: id,
                    staff_id: req.staffId,
                    details: { role: req.role, reason: 'ORDER_NOT_FOUND_OR_CROSS_TENANT' }
                }
            });
            return res.status(404).json({ error: 'Order not found or unauthorized' });
        }

        // [M018-F01] Destructive-delete authorization + settled guard.
        // Deletion requires an elevated role (consistent with the void/cancel
        // posture) and is NEVER available for a settled order — reversal of a
        // completed sale belongs to the refund flow (M018 F-02), not to
        // deletion. BOTH blocked and successful deletes leave an audit row.
        const role = (req.role || '').toUpperCase();
        const isAuthorizedRole = ['MANAGER', 'ADMIN', 'SUPER_ADMIN'].includes(role);
        const isSettled = order.payment_status === 'PAID' || order.settlement_key !== null;

        if (!isAuthorizedRole) {
            await prisma.audit_logs.create({
                data: {
                    restaurant_id: req.restaurantId!,
                    action_type: 'ORDER_DELETE_BLOCKED',
                    entity_type: 'ORDER',
                    entity_id: id,
                    staff_id: req.staffId,
                    details: {
                        order_number: order.order_number,
                        role: req.role,
                        payment_status: order.payment_status,
                        settled: isSettled,
                        reason: 'INSUFFICIENT_ROLE'
                    }
                }
            });
            return res.status(403).json({ error: 'Insufficient permissions for order deletion', code: 'INSUFFICIENT_PERMISSION', required_role: ['MANAGER', 'ADMIN', 'SUPER_ADMIN'] });
        }

        if (isSettled) {
            await prisma.audit_logs.create({
                data: {
                    restaurant_id: req.restaurantId!,
                    action_type: 'ORDER_DELETE_BLOCKED',
                    entity_type: 'ORDER',
                    entity_id: id,
                    staff_id: req.staffId,
                    details: {
                        order_number: order.order_number,
                        role: req.role,
                        payment_status: order.payment_status,
                        settled: isSettled,
                        reason: 'ORDER_SETTLED_USE_REFUND_FLOW'
                    }
                }
            });
            return res.status(409).json({ error: 'Cannot delete: order is already settled', code: 'ORDER_SETTLED' });
        }

        // [M018-F01] Accounting reversal before deletion: reverse any posted
        // journal entries and ledger lines for this order inside the same
        // transaction so we never leave orphaned unbalanced ledger entries.
        const reversalSummary = await prisma.$transaction(async (tx) => {
            // Reverse double-entry journals (ORDER_SALE, etc.) posted for this order.
            const reversedJournals = await journalEntryService.reverseJournalByReference('ORDER_SALE', id, req.staffId!, tx);

            // Reverse single-entry ledger lines referencing this order.
            const ledgers = await tx.ledger_entries.findMany({
                where: {
                    reference_type: { in: ['ORDER', 'SETTLEMENT'] },
                    reference_id: id
                }
            });
            for (const l of ledgers) {
                await tx.ledger_entries.create({
                    data: {
                        restaurant_id: l.restaurant_id,
                        account_id: l.account_id,
                        transaction_type: l.transaction_type === 'DEBIT' ? 'CREDIT' : 'DEBIT',
                        amount: l.amount,
                        reference_type: 'VOID_ORDER',
                        reference_id: id,
                        description: `VOID REVERSAL: ${l.description}`,
                        processed_by: req.staffId
                    }
                });
            }

            // 1. Rollback table status if it was DINE_IN
            if (order.type === 'DINE_IN' && order.table_id) {
                await tx.tables.update({
                    where: { id: order.table_id },
                    data: {
                        status: 'AVAILABLE',
                        active_order_id: null
                    }
                });
            }

            // 2. Delete dependent order records (FK constraints)
            await tx.order_items.deleteMany({ where: { order_id: id } });
            await tx.fire_batches.deleteMany({ where: { order_id: id } });
            await tx.order_intelligence.deleteMany({ where: { order_id: id } });
            await tx.dine_in_orders.deleteMany({ where: { order_id: id } });
            await tx.takeaway_orders.deleteMany({ where: { order_id: id } });
            await tx.delivery_orders.deleteMany({ where: { order_id: id } });
            await tx.reservation_orders.deleteMany({ where: { order_id: id } });
            await tx.transactions.deleteMany({ where: { order_id: id } });

            // 3. Delete the order
            await tx.orders.delete({ where: { id } });

            return {
                reversedJournals: reversedJournals.length,
                reversedLedgers: ledgers.length
            };
        });

        await prisma.audit_logs.create({
            data: {
                restaurant_id: req.restaurantId!,
                action_type: 'ORDER_DELETED',
                entity_type: 'ORDER',
                entity_id: id,
                staff_id: req.staffId,
                details: {
                    order_number: order.order_number,
                    role: req.role,
                    previous_status: order.status,
                    payment_status: order.payment_status,
                    total: Number(order.total),
                    type: order.type,
                    reversal_summary: {
                        reversed_journals: reversalSummary.reversedJournals,
                        reversed_ledgers: reversalSummary.reversedLedgers
                    }
                }
            }
        });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'orders', eventType: 'DELETE', id });
        // If it was a DINE_IN order, also notify about table change
        if (order.type === 'DINE_IN' && order.table_id) {
            io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'tables', eventType: 'UPDATE', id: order.table_id, data: { status: 'AVAILABLE', active_order_id: null } });
        }
        res.json({ success: true });
    } catch (e: any) {
        console.error("DELETE /api/orders error:", e);
        res.status(500).json({ error: e.message });
    }
});

// Settle Order (Payment)
app.post('/api/orders/:id/settle', authMiddleware, tenantAccessMiddleware, sessionGateMiddleware, async (req, res) => {
    try {
        const { id } = req.params;
        const {
            paymentMethod, payment_method,
            tax, service_charge, discount, delivery_fee, total,
            payments // array of { method, amount } for split payments
        } = req.body;
        const staffId = req.staffId;

        // sessionGateMiddleware guarantees cashierSession is valid and OPEN
        const sessionId = (req as any).cashierSession?.id || (req.headers['x-session-id'] as string);

        // Build normalised payment lines — support both single and split-payment submissions
        const paymentLines: Array<{ method: string; amount: number }> = Array.isArray(payments) && payments.length > 0
            ? payments.map((p: any) => ({ method: p.method || p.payment_method || 'CASH', amount: Number(p.amount) }))
            : [{ method: paymentMethod || payment_method || 'CASH', amount: Number(total || req.body.amount) }];

        const totalReceivedRaw = paymentLines.reduce((s, l) => s + l.amount, 0);
        if (!totalReceivedRaw || totalReceivedRaw <= 0) {
            return res.status(400).json({ error: 'Valid payment amount required' });
        }

        // [M017-B] Method-routed completion. CASH settles synchronously inside
        // the commit transaction below; every other method is provider-mediated
        // and resolves through PaymentDispatcher BEFORE the commit transaction
        // opens � a provider call never holds a database lock. UNKNOWN leaves
        // the order untouched for reconciliation (invariant 6); FAILED rejects
        // the whole settle with nothing persisted beyond the attempt record.
        const cashLines = paymentLines.filter(l => !isProviderMediated(l.method));
        const providerLines = paymentLines.filter(l => isProviderMediated(l.method));

        let resolvedProviderLines: Array<{ method: string; amount: number; externalReference?: string }> = [];
        if (providerLines.length > 0) {
            const resolution = await resolveProviderLines({
                restaurantId: req.restaurantId as string,
                orderId: id,
                staffId,
                lines: providerLines,
            });
            if (resolution.outcome === 'FAILED') {
                return res.status(402).json({ error: 'PAYMENT_FAILED', method: resolution.method, paymentId: resolution.paymentId, detail: resolution.errorMessage });
            }
            if (resolution.outcome === 'UNKNOWN') {
                return res.status(409).json({ error: 'PAYMENT_UNKNOWN', method: resolution.method, paymentId: resolution.paymentId, hint: 'Reconcile this payment, then re-submit settle.' });
            }
            resolvedProviderLines = resolution.paidLines;
        }

        const effectiveLines: Array<{ method: string; amount: number; externalReference?: string }> = [...cashLines, ...resolvedProviderLines];
        const totalReceived = effectiveLines.reduce((s, l) => s + l.amount, 0);
        if (!totalReceived || totalReceived <= 0) {
            return res.status(400).json({ error: 'Valid payment amount required' });
        }

        // Payment-level idempotency: a replay carrying a stable client
        // idempotency key (payload.id / idempotency_key) returns the existing
        // payment + order state (200) without inserting duplicate payment rows
        // or duplicate accounting journal lines. Matched against the
        // payments.external_reference column, tenant-scoped to this order.
        const paymentIdempotencyKey = req.body.id || req.body.idempotency_key || req.body.external_reference;
        if (paymentIdempotencyKey) {
            const existingPayment = await prisma.payments.findFirst({
                where: {
                    restaurant_id: req.restaurantId,
                    order_id: id,
                    external_reference: paymentIdempotencyKey
                }
            });
            if (existingPayment) {
                const order = await prisma.orders.findFirst({
                    where: { id, restaurant_id: req.restaurantId },
                    include: {
                        order_items: { include: { menu_item_variants: true } },
                        payments: true,
                        transactions: true
                    }
                });
                res.setHeader('X-Payment-Replay', 'true');
                return res.status(200).json({
                    success: true,
                    payment: existingPayment,
                    order,
                    idempotentReplay: true
                });
            }
        }

        // ?? M017 Phase A: settlement idempotency (storage-layer enforced) ??
        // Deterministic identity derived from the stable inputs of the settle
        // request: the tenant-scoped order id. An order settles exactly once;
        // any repeat or racing submission of the same logical operation is a
        // replay and must return the ORIGINAL settlement result verbatim with
        // ZERO side effects. The unique index on orders.settlement_key makes
        // double-settlement impossible even under concurrency.
        const settlementKey = `SETTLE:${req.restaurantId}:${id}`;

        const settledOrder = await prisma.orders.findFirst({
            where: { id, restaurant_id: req.restaurantId }
        });
        if (settledOrder && (settledOrder.settlement_key === settlementKey || settledOrder.payment_status === 'PAID')) {
            console.warn(`[SETTLE] Replay suppressed for order ${settledOrder.order_number || id} � returning original result verbatim`);
            res.setHeader('X-Settlement-Replay', 'true');
            return res.json({ success: true, order: settledOrder });
        }

        // [M019] Kitchen gate � STANDARD mode with enforcement ON only.
        // READ-ONLY eligibility check (design invariants E2/E3): decides WHETHER
        // settlement may begin; never touches provider state, attempts,
        // journals, or events. Zero fired items = READY (explicit tested rule).
        // EXPRESS skips this precondition by mode definition (invariant E1:
        // earlier entry into the SAME unified path, never fewer controls).
        const flowConfig = await prisma.restaurants.findUnique({
            where: { id: req.restaurantId as string },
            select: { order_flow_mode: true, kitchen_gate_enforced: true }
        });
        const kitchenGateActive = flowConfig?.order_flow_mode === 'STANDARD' && flowConfig.kitchen_gate_enforced === true;
        let overrideAudit: { reason: string } | null = null;

        if (kitchenGateActive) {
            const firedCount = await prisma.fire_batches.count({ where: { order_id: id } });
            if (firedCount > 0) {
                const pendingItems = await prisma.order_items.count({
                    where: { order_id: id, item_status: { notIn: ['DONE', 'SERVED'] } }
                });
                if (pendingItems > 0) {
                    // Gate blocks. The ONLY release path is the manager
                    // payment-override: server-side bcrypt re-verification of
                    // the SESSION manager's own PIN (identity never accepted
                    // from the client), non-empty reason, one attempt
                    // (scoped to this request � nothing persisted), audited.
                    const role = (req.role || '').toUpperCase();
                    const override = req.body?.paymentOverride as { pin?: string; reason?: string } | undefined;
                    const overrideEligible = ['MANAGER', 'ADMIN', 'SUPER_ADMIN'].includes(role);
                    let overrideValid = false;

                    if (override && overrideEligible) {
                        const reason = typeof override.reason === 'string' ? override.reason.trim() : '';
                        const manager = req.staffId
                            ? await prisma.staff.findFirst({ where: { id: req.staffId, restaurant_id: req.restaurantId } })
                            : null;
                        overrideValid = !!reason && !!manager?.hashed_pin && await bcrypt.compare(String(override.pin || ''), manager.hashed_pin);
                    }

                    if (!overrideValid) {
                        await prisma.audit_logs.create({
                            data: {
                                restaurant_id: req.restaurantId!,
                                action_type: 'KITCHEN_GATE_BLOCKED',
                                entity_type: 'ORDER',
                                entity_id: id,
                                staff_id: req.staffId,
                                details: {
                                    role: req.role,
                                    pendingItems,
                                    override_attempted: !!override,
                                    ...(override && !overrideEligible ? { override_denied_reason: 'INSUFFICIENT_ROLE' } : {}),
                                    ...(override && overrideEligible ? { override_denied_reason: 'PIN_VERIFICATION_FAILED' } : {})
                                }
                            }
                        });
                        return res.status(409).json({ error: 'KITCHEN_GATE_NOT_RELEASED', code: 'KITCHEN_GATE_NOT_RELEASED', pendingItems });
                    }

                    overrideAudit = { reason: String(override!.reason).trim().slice(0, 255) };
                }
            }
        }
        if (overrideAudit) {
            const overrideDetails = {
                order_number: (settledOrder || (await prisma.orders.findFirst({ where: { id, restaurant_id: req.restaurantId } })))?.order_number || id,
                role: req.role,
                reason: overrideAudit.reason,
                prior_gate_state: 'KITCHEN_GATE_NOT_RELEASED',
                resulting_authorization: 'SINGLE_SETTLE_ATTEMPT'
            };
            await prisma.audit_logs.create({
                data: {
                    restaurant_id: req.restaurantId!,
                    action_type: 'ORDER_PAYMENT_OVERRIDE',
                    entity_type: 'ORDER',
                    entity_id: id,
                    staff_id: req.staffId,
                    details: overrideDetails
                }
            });
            await prisma.outbox.create({
                data: {
                    restaurant_id: req.restaurantId!,
                    event_type: 'ORDER_PAYMENT_OVERRIDE',
                    aggregate_type: 'orders',
                    aggregate_id: id,
                    payload: {
                        orderId: id,
                        tenantId: req.restaurantId,
                        actor: req.staffId,
                        actorRole: req.role,
                        reason: overrideAudit.reason,
                        priorGateState: 'KITCHEN_GATE_NOT_RELEASED',
                        resultingAuthorization: 'SINGLE_SETTLE_ATTEMPT',
                        occurredAt: new Date().toISOString()
                    }
                }
            });
        }

        let result;
        try {
            result = await prisma.$transaction(async (tx) => {
            const order = await tx.orders.findFirst({
                where: { id, restaurant_id: req.restaurantId } // SaaS Security
            });
            if (!order) throw Object.assign(new Error('Order not found or unauthorized'), { code: 'ORDER_NOT_FOUND' });

            const isLogisticsSettle = req.body.source === 'LOGISTICS';
            if (order.type === 'DELIVERY' && !isLogisticsSettle) {
                throw Object.assign(new Error('Delivery orders must be settled via the Logistics Hub, not through POS.'), { code: 'DELIVERY_LOGISTICS_ONLY', status: 422 });
            }

            // 1. Update Order — persist final bill figures and link to cashier session
            const updatedOrder = await tx.orders.update({
                where: { id },
                data: {
                    status: 'CLOSED',
                    payment_status: 'PAID',
                    settlement_key: settlementKey,
                    closed_at: new Date(),
                    session_id: sessionId || undefined,
                    last_action_by: staffId || order.last_action_by || undefined,
                    last_action_at: new Date(),
                    ...(total !== undefined && { total: Number(total) }),
                    ...(tax !== undefined && { tax: Number(tax) }),
                    ...(service_charge !== undefined && { service_charge: Number(service_charge) }),
                    ...(discount !== undefined && { discount: Number(discount) }),
                    ...(delivery_fee !== undefined && { delivery_fee: Number(delivery_fee) })
                }
            });

            // 2. Create one Transaction record per settled payment line (supports
            // split payments). Provider-mediated lines carry the provider's
            // external reference for traceability; CASH keeps the POS pattern.
            const txRef = `POS-${Date.now()}`;
            for (const line of effectiveLines) {
                await tx.transactions.create({
                    data: {
                        restaurant_id: order.restaurant_id,
                        order_id: order.id,
                        amount: line.amount,
                        payment_method: line.method,
                        status: 'PAID',
                        transaction_ref: line.externalReference || `${txRef}-${line.method}`
                    }
                });
            }

            // 3. Clear Table (if Dine-In)
            if (order.type === 'DINE_IN' && order.table_id) {
                await tx.tables.update({
                    where: { id: order.table_id },
                    data: { status: 'DIRTY', active_order_id: null }
                });
            }

            // 4. Accounting entry
            if (isLogisticsSettle) {
                // Delivery settled via Logistics Hub:
                // Revenue already posted when order was assigned to rider
                // Just clear the rider receivable: DR Cash, CR Rider Receivable
                await journalEntryService.recordRiderSettlementJournal({
                    restaurantId: order.restaurant_id,
                    riderId: order.assigned_driver_id || '',
                    amount: totalReceived,
                    settlementId: order.id,
                    processedBy: req.staffId
                }, tx);

                // Also create ledger entry so Calculated Cash updates correctly
                await accounting.createLedgerEntry({
                    restaurantId: order.restaurant_id,
                    transactionType: 'DEBIT',
                    amount: totalReceived,
                    referenceType: 'SETTLEMENT',
                    referenceId: order.id,
                    description: `Delivery order settled via Logistics Hub`,
                    processedBy: req.staffId
                }, tx);
            } else {
                // Normal sale — Dine-In, Takeaway
                await accounting.recordOrderSale(order.id, order.restaurant_id, tx, {
                    amount: totalReceived,
                    paymentMethod: effectiveLines[0].method
                });
            }

            // [M017-A] Durable business facts ride the SAME transaction.
            // Payloads are sanitized business facts (ids, totals, per-method
            // amounts) -- never full aggregates or secrets. The outbox idempotency
            // key (aggregate_type+aggregate_id+event_type) makes duplicate events
            // impossible even under racing replays.
            const settledAtIso = (updatedOrder.closed_at || new Date()).toISOString();
            await tx.outbox.create({
                data: {
                    restaurant_id: updatedOrder.restaurant_id,
                    event_type: 'PAYMENT_COMPLETED',
                    aggregate_type: 'orders',
                    aggregate_id: updatedOrder.id,
                    payload: {
                        orderId: updatedOrder.id,
                        orderNumber: updatedOrder.order_number,
                        restaurantId: updatedOrder.restaurant_id,
                        type: updatedOrder.type,
                        total: Number(updatedOrder.total),
                        currency: 'PKR',
                        sessionId: sessionId || null,
                        settledBy: staffId || null,
                        source: isLogisticsSettle ? 'LOGISTICS' : 'POS',
                        payments: effectiveLines.map(l => ({ method: l.method, amount: l.amount, ...(l.externalReference ? { externalReference: l.externalReference } : {}) })),
                        orderFlowMode: flowConfig?.order_flow_mode || 'STANDARD',
                        settledAt: settledAtIso,
                    },
                },
            });
            await tx.outbox.create({
                data: {
                    restaurant_id: updatedOrder.restaurant_id,
                    event_type: 'ORDER_COMPLETED',
                    aggregate_type: 'orders',
                    aggregate_id: updatedOrder.id,
                    payload: {
                        orderId: updatedOrder.id,
                        orderNumber: updatedOrder.order_number,
                        restaurantId: updatedOrder.restaurant_id,
                        type: updatedOrder.type,
                        total: Number(updatedOrder.total),
                        completedAt: settledAtIso,
                    },
                },
            });

            return updatedOrder;
            });
        } catch (settleError) {
            // Narrow attribution: ONLY conflicts on the settlement idempotency
            // mechanisms themselves (settlement_key, outbox completion-event key)
            // may become replays � and only after read-back confirms a settled
            // order. Every other integrity error propagates unchanged.
            if (isSettlementUniquenessConflict(settleError)) {
                const settled = await prisma.orders.findFirst({
                    where: { id, restaurant_id: req.restaurantId }
                });
                if (settled && (settled.payment_status === 'PAID' || settled.settlement_key)) {
                    console.warn(`[SETTLE] Concurrent duplicate suppressed for order ${settled.order_number || id} (unique constraint)`);
                    res.setHeader('X-Settlement-Replay', 'true');
                    return res.json({ success: true, order: settled });
                }
            }
            throw settleError;
        }

        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'orders', eventType: 'UPDATE', data: result, id });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'transactions', eventType: 'INSERT' });
        if (result.type === 'DINE_IN' && result.table_id) {
            io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'tables', eventType: 'UPDATE', id: result.table_id, data: { id: result.table_id, status: 'DIRTY', active_order_id: null } });
        }

        res.json({ success: true, order: result });
    } catch (e: any) {
        if (e?.code === 'ORDER_NOT_FOUND' || e?.message === 'Order not found or unauthorized') {
            return res.status(404).json({ error: e.message });
        }
        console.error("Order Settle Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// [M019] Restaurant operating-mode configuration (design �1, �13).
// Configuration act, not money movement: MANAGER+ with session-derived
// tenant/actor (no client-supplied tenant identifier), audited, outboxed.
app.patch('/api/restaurant/flow-mode', authMiddleware, tenantAccessMiddleware, requireRole('MANAGER', 'ADMIN', 'SUPER_ADMIN'), async (req, res) => {
    try {
        const { orderFlowMode, kitchenGateEnforced, reason, refundWindowDays } = req.body || {};
        if (orderFlowMode !== 'STANDARD' && orderFlowMode !== 'EXPRESS') {
            return res.status(400).json({ error: 'orderFlowMode must be STANDARD or EXPRESS' });
        }
        // [M018 F-02 design sec.12] Optional refund-window policy on the same
        // MANAGER+ configuration surface: explicit integer day count,
        // 0 = same business day only. Never silently unlimited.
        let refundWindowUpdate: number | undefined;
        if (refundWindowDays !== undefined) {
            if (!Number.isInteger(refundWindowDays) || refundWindowDays < 0 || refundWindowDays > 3650) {
                return res.status(400).json({ error: 'refundWindowDays must be a non-negative integer (days)' });
            }
            refundWindowUpdate = refundWindowDays;
        }
        const restaurant = await prisma.restaurants.findUnique({
            where: { id: req.restaurantId as string },
            select: { id: true, order_flow_mode: true, kitchen_gate_enforced: true, refund_window_days: true }
        });
        if (!restaurant) return res.status(404).json({ error: 'Restaurant not found' });

        // Enforcement is a STANDARD-mode concept; EXPRESS forces it inert so
        // the persisted pair is always coherent (design �1).
        const nextEnforced = orderFlowMode === 'STANDARD' ? Boolean(kitchenGateEnforced) : false;

        const updated = await prisma.restaurants.update({
            where: { id: restaurant.id },
            data: {
                order_flow_mode: orderFlowMode,
                kitchen_gate_enforced: nextEnforced,
                ...(refundWindowUpdate !== undefined ? { refund_window_days: refundWindowUpdate } : {})
            },
            select: { id: true, order_flow_mode: true, kitchen_gate_enforced: true, refund_window_days: true }
        });

        const details = {
            previous_mode: restaurant.order_flow_mode,
            new_mode: orderFlowMode,
            previous_enforced: restaurant.kitchen_gate_enforced,
            new_enforced: nextEnforced,
            previous_refund_window_days: restaurant.refund_window_days,
            new_refund_window_days: updated.refund_window_days,
            reason: typeof reason === 'string' ? reason.slice(0, 255) : null,
            role: req.role
        };
        const auditRow = await prisma.audit_logs.create({
            data: {
                restaurant_id: restaurant.id,
                action_type: 'ORDER_FLOW_MODE_CHANGED',
                entity_type: 'RESTAURANT',
                entity_id: restaurant.id,
                staff_id: req.staffId,
                details
            }
        });
        // Instance-scoped aggregate: mode changes are REPEATABLE config facts,
        // so the outbox idempotency triple keys on the audit-row instance (the
        // restaurant id rides in the payload for consumer routing) � the same
        // pattern as A1's proof events. A restaurant-scoped triple could only
        // ever hold the FIRST change.
        await prisma.outbox.create({
            data: {
                restaurant_id: restaurant.id,
                event_type: 'ORDER_FLOW_MODE_CHANGED',
                aggregate_type: 'restaurant_flow_mode',
                aggregate_id: auditRow.id,
                payload: {
                    restaurantId: restaurant.id,
                    previousMode: restaurant.order_flow_mode,
                    newMode: orderFlowMode,
                    kitchenGateEnforced: nextEnforced,
                    changedBy: req.staffId,
                    changedByRole: req.role,
                    occurredAt: new Date().toISOString()
                }
            }
        });

        res.json({ success: true, restaurant: updated });
    } catch (e: any) {
        console.error("Flow Mode Update Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// [M017-B] Reconciliation � resolves an UNKNOWN provider outcome (invariant 6:
// unknown is never failure; it stays reconcilable). Tenant-scoped via the
// payment aggregate. After a PAID resolution the client re-submits settle and
// the orchestrator fast-path commits without touching the provider again.
app.post('/api/payments/:id/reconcile', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const { id } = req.params;
        const payment = await prisma.payments.findFirst({
            where: { id, restaurant_id: req.restaurantId }
        });
        if (!payment) {
            return res.status(404).json({ error: 'Payment not found' });
        }
        if (payment.status !== 'UNKNOWN') {
            return res.status(409).json({ error: `Payment is not UNKNOWN (status: ${payment.status})` });
        }

        const registry = PaymentRegistry.getInstance();
        const provider = registry.get(payment.provider);

        if (payment.provider === 'MOCK_PAYMENT') {
            const { outcome } = req.body || {};
            if (outcome !== 'PAID' && outcome !== 'FAILED') {
                return res.status(400).json({ error: 'outcome must be PAID or FAILED' });
            }
            await paymentDispatcher.reconcileUnknown(payment.id, {
                paymentId: payment.id,
                restaurantId: req.restaurantId as string,
                orderId: payment.order_id,
                staffId: req.staffId || '',
                correlationId: `reconcile:${payment.id}`,
                requestIdempotencyKey: `reconcile:${payment.id}`,
                providerIdempotencyKey: '',
                source: 'PAYMENT_DISPATCHER',
            }, outcome);
        } else if (provider && typeof (provider as any).retrieveStatus === 'function') {
            const result = await paymentDispatcher.authoritativeReconcile(payment.id, {
                paymentId: payment.id,
                restaurantId: req.restaurantId as string,
                orderId: payment.order_id,
                staffId: req.staffId || '',
                correlationId: `reconcile:${payment.id}`,
                requestIdempotencyKey: `reconcile:${payment.id}`,
                providerIdempotencyKey: '',
                source: 'PAYMENT_DISPATCHER',
            });
            const updated = await prisma.payments.findUnique({ where: { id: payment.id } });
            res.json({ success: true, payment: updated, outcome: result.outcome });
            return;
        } else {
            return res.status(400).json({ error: 'Provider does not support reconciliation' });
        }

        const updated = await prisma.payments.findUnique({ where: { id: payment.id } });
        res.json({ success: true, payment: updated });
    } catch (e: any) {
        console.error("Payment Reconcile Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// [M018 F-02] Refund of a settled order - design:
// docs/work-in-progress/REFUND_FLOW_DESIGN.md (rev2). Authorization chain
// (sec.13): authenticated session -> own-tenant order lookup -> MANAGER+ ->
// money-movement PIN ceremony (session-derived identity) -> structured
// reason -> session-context check (sec.7) -> window check (sec.12) -> race-safe
// aggregate + provider drive + single commit. Session context rides the
// same x-session-id header as settlement; a CASH refund without an OPEN
// session is refused 409 REFUND_NO_OPEN_SESSION, digital-only refunds may
// proceed without one.
app.post('/api/orders/:id/refund', authMiddleware, tenantAccessMiddleware, requireRole('MANAGER', 'ADMIN', 'SUPER_ADMIN'), async (req, res) => {
    try {
        const { id } = req.params;
        const result = await RefundService.requestRefund({
            restaurantId: req.restaurantId!,
            orderId: id,
            staffId: req.staffId!,
            role: req.role || '',
            pin: String(req.body?.pin || ''),
            reasonCode: String(req.body?.reasonCode || ''),
            reasonDetail: req.body?.reasonDetail !== undefined ? String(req.body.reasonDetail) : undefined,
            sessionIdHeader: (req.headers['x-session-id'] as string) || undefined,
        });
        res.json({ success: true, refund: result.refund, refundStatus: result.refundStatus, ...(result.replay ? { replay: true } : {}) });
    } catch (e: any) {
        if (e instanceof RefundError) {
            return res.status(e.statusCode).json({ error: e.code, code: e.code, detail: e.message, ...(e.extra ? { extra: e.extra } : {}) });
        }
        console.error("Order Refund Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// [M018 F-02] Refund reconciliation - resolves an UNKNOWN refund (sec.9).
// MANAGER+ PLUS the money-movement PIN ceremony: reconcile resolves provider
// state recorded on the aggregate; it must not become a journal-mutation
// side door. COMPLETED commits THE reversal exactly once; FAILED leaves the
// order PAID with the refund terminal-failed.
app.post('/api/refunds/:id/reconcile', authMiddleware, tenantAccessMiddleware, requireRole('MANAGER', 'ADMIN', 'SUPER_ADMIN'), async (req, res) => {
    try {
        const { id } = req.params;
        const { pin, outcome } = req.body || {};
        if (outcome !== 'COMPLETED' && outcome !== 'FAILED') {
            return res.status(400).json({ error: 'outcome must be COMPLETED or FAILED' });
        }
        const result = await RefundService.reconcileRefund({
            restaurantId: req.restaurantId!,
            refundId: id,
            staffId: req.staffId!,
            role: req.role || '',
            pin: String(pin || ''),
            resolvedOutcome: outcome,
        });
        res.json({ success: true, refund: result.refund });
    } catch (e: any) {
        if (e instanceof RefundError) {
            return res.status(e.statusCode).json({ error: e.code, code: e.code, detail: e.message, ...(e.extra ? { extra: e.extra } : {}) });
        }
        console.error("Refund Reconcile Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// [M017-B] Test-control surface for the mock provider's outcome mode. Exists
// ONLY under NODE_ENV=test; answers 404 in every other non-production environment.
// Not registered at all in production per Task 04-4.
if (config.NODE_ENV !== 'production') {
app.post('/api/testing/payment-mode', (req, res) => {
    if (process.env.NODE_ENV !== 'test') {
        return res.status(404).json({ error: 'Not found' });
    }
    const mode = req.body?.mode;
    if (mode !== 'SUCCESS' && mode !== 'FAILED' && mode !== 'UNKNOWN') {
        return res.status(400).json({ error: 'mode must be SUCCESS | FAILED | UNKNOWN' });
    }
    const mock = paymentRegistry.get('MOCK_PAYMENT') as MockPaymentProvider;
    mock.setMode(mode);
    mock.clearHistory();
    res.json({ ok: true, mode });
});

// [M018 F-02] Read-back of the mock provider's received-call history -
// the direct evidence surface for the R1 no-double-refund assertions.
// Exists ONLY under NODE_ENV=test; answers 404 in every other non-production environment.
app.get('/api/testing/payment-mode', (_req, res) => {
    if (process.env.NODE_ENV !== 'test') {
        return res.status(404).json({ error: 'Not found' });
    }
    const mock = paymentRegistry.get('MOCK_PAYMENT') as MockPaymentProvider;
    res.json({ ok: true, calls: mock.getReceivedCalls(), refundCalls: mock.getReceivedRefundCalls() });
});
} // End /api/testing/* — not registered in production (Task 04-4)

// A1: Payment-proof submission (EVIDENCE, NOT AUTHORITY) ---------------------
// Records a client-asserted, authenticated payment-evidence claim as a local
// durable fact plus one outbox event. It must NEVER drive subscription
// activation, license/entitlement mutation, revenue recognition, or order
// lifecycle events � authority comes only from the separate HQ verify flow
// under service-role credentials. Contract: plans/a1-payment-proof-spec.md.
app.post('/api/billing/payment-proof', authMiddleware, tenantAccessMiddleware, sessionGateMiddleware, async (req, res) => {
    try {
        const { client_token, billing_period, method, payment_method, amount_minor, reference_note } = req.body;
        const staffId = req.staffId;

        // authMiddleware guarantees tenant context; this guard narrows the type
        // for the persistence layer below and defends in depth.
        if (!req.restaurantId) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        const tenantId: string = req.restaurantId;

        if (!client_token || typeof client_token !== 'string' || client_token.length < 8 || client_token.length > 64) {
            return res.status(400).json({ error: 'Valid client_token required' });
        }
        if (!billing_period || !/^\d{4}-(0[1-9]|1[0-2])$/.test(billing_period)) {
            return res.status(400).json({ error: 'Valid billing_period (YYYY-MM) required' });
        }
        const proofMethod = method || payment_method;
        if (!proofMethod || typeof proofMethod !== 'string' || proofMethod.length > 50) {
            return res.status(400).json({ error: 'Valid payment method required' });
        }
        const minor = Number(amount_minor);
        if (!Number.isInteger(minor) || minor <= 0 || minor > 1000000000) {
            return res.status(400).json({ error: 'Valid amount_minor required' });
        }

        // Deterministic identity: stable inputs + client_token disambiguator
        // (same logical submission retries collide; distinct real payments with
        // identical period/method/amount do NOT, because their tokens differ).
        const proofKey = crypto.createHash('sha256')
            .update([tenantId, billing_period, proofMethod, minor, client_token].join('|'))
            .digest('hex');

        // Fast-path replay: return the original evidence record verbatim.
        const existingProof = await prisma.subscription_payments.findFirst({
            where: { restaurant_id: tenantId, transaction_id: proofKey }
        });
        if (existingProof) {
            console.warn(`[PROOF] Replay suppressed for restaurant ${tenantId} period ${billing_period}`);
            res.setHeader('X-Proof-Replay', 'true');
            return res.json({ success: true, proof: existingProof });
        }

        let proof;
        try {
            proof = await prisma.$transaction(async (tx) => {
                // Write 1 of 2 � the ONLY state this route creates:
                const row = await tx.subscription_payments.create({
                    data: {
                        restaurant_id: tenantId,
                        amount: minor / 100,
                        payment_method: proofMethod,
                        transaction_id: proofKey,
                        status: 'pending',
                        billing_period,
                        reference_note: reference_note ? String(reference_note).slice(0, 255) : null,
                        submitted_by: staffId || null,
                    }
                });
                // Write 2 of 2 � durable fact for the future cloud sync consumer
                // (upsert-by-proof_key contract frozen in the A1 spec).
                await tx.outbox.create({
                    data: {
                        restaurant_id: tenantId,
                        event_type: 'PAYMENT_PROOF_SUBMITTED',
                        aggregate_type: 'subscription_payment_proofs',
                        aggregate_id: row.id,
                        payload: {
                            proofId: row.id,
                            restaurantId: tenantId,
                            billingPeriod: billing_period,
                            method: proofMethod,
                            amountMinor: minor,
                            currency: 'PKR',
                            submittedBy: staffId || null,
                            proofKey,
                            submittedAt: (row.created_at || new Date()).toISOString(),
                        },
                    },
                });
                return row;
            });
        } catch (proofError) {
            // Narrow attribution: only a conflict on the proof key itself is a
            // replay; every other integrity error propagates unchanged.
            if (isProofUniquenessConflict(proofError)) {
                const settledProof = await prisma.subscription_payments.findFirst({
                    where: { restaurant_id: tenantId, transaction_id: proofKey }
                });
                if (settledProof) {
                    console.warn(`[PROOF] Concurrent duplicate suppressed for restaurant ${tenantId} period ${billing_period}`);
                    res.setHeader('X-Proof-Replay', 'true');
                    return res.json({ success: true, proof: settledProof });
                }
            }
            throw proofError;
        }

        res.json({ success: true, proof });
    } catch (e: any) {
        console.error("Payment Proof Error:", e);
        res.status(500).json({ error: e.message });
    }
});

// Floor Management: Seat Party
app.post('/api/floor/seat-party', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const {
            guestCount,
            customerName,
            waiterId,
            preferredSectionId,
            allowOverCapacity,
            tableId
        } = req.body;

        const restaurantId = req.restaurantId; // SaaS Security: Enforce tenant

        if (!restaurantId || !guestCount || !waiterId) {
            return res.status(400).json({ error: 'Missing required fields (guestCount, waiterId)' });
        }

        const result = await seatPartyWithCapacityCheck(
            restaurantId,
            guestCount,
            customerName || 'Guest',
            waiterId,
            io,
            preferredSectionId,
            allowOverCapacity !== undefined ? allowOverCapacity : true,
            tableId
        );
        res.json(result);
    } catch (e: any) {
        console.error("Seat Party Error:", e);
        console.error("Seat Party Stack:", e?.stack);
        console.error("Seat Party Code:", e?.code);
        console.error("Seat Party Meta:", JSON.stringify(e?.meta));
        res.status(500).json({ error: e instanceof Error ? e.message : 'Internal server error' });
    }
});

/**
 * Express middleware to prevent operations if restaurant subscription is expired or tampered.
 */
async function verifyLicensingMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
    try {
        const restaurantId = req.restaurantId;
        if (!restaurantId || restaurantId === 'SYSTEM') {
            return next(); // Skip check for system internal operations
        }

        if (process.env.NODE_ENV === 'test') {
            return next(); // Skip licensing checks in test environment
        }

        // Cloud deployment mode bypasses local hardware-bound license.lic files
        // and relies solely on PostgreSQL `restaurants` subscription/trial state.
        if (isCloudDeploymentMode()) {
            const access = await getTenantAccess(prisma, restaurantId);
            if (access.mode === 'BLOCKED') {
                return res.status(403).json({
                    error: 'This restaurant account is blocked. Please contact support.',
                    code: TENANT_ACCESS_BLOCKED_CODE,
                });
            }
            if (access.mode === 'READ_ONLY' && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase())) {
                return res.status(403).json({
                    error: 'Subscription expired — workspace is read-only until renewed.',
                    code: 'TENANT_READ_ONLY',
                });
            }
            return next();
        }

        const verification = await LicenseService.evaluateLocalLicenseStatus(restaurantId);
        if (verification.status !== 'active') {
            return res.status(402).json({
                error: 'LICENSING_LOCKOUT',
                status: verification.status,
                message: verification.error || 'Your FireFlow license is inactive or expired.'
            });
        }
        next();
    } catch (e: any) {
        console.error('[LICENSING MIDDLEWARE] Validation crash:', e.message);
        res.status(500).json({ error: 'License verification service failed' });
    }
}

// ─── Enterprise Route Guard ────────────────────────────────────────────────
// authMiddleware is applied ONCE on the shared protectedApiRouter.
// Previously each app.use() call added its own authMiddleware instance,
// causing JWT verification to run 3× per request and flooding logs with
// duplicate [AUTH] entries. Now it runs exactly once per request.
const protectedApiRouter = express.Router();
protectedApiRouter.use(authMiddleware);
protectedApiRouter.use(verifyLicensingMiddleware);
// Task 04-3: tenant access (subscription status) is enforced here, immediately
// after authentication and before every mounted router. Deny by default: a route
// is protected unless it appears in the explicit exempt/allow-list in
// tenantAccessMiddleware.ts.
protectedApiRouter.use(tenantAccessMiddleware);

protectedApiRouter.use('/', deliveryRoutes);
protectedApiRouter.use('/', customerRoutes);
protectedApiRouter.use('/analytics', analyticsRoutes);  // moved from standalone app.use below
protectedApiRouter.use('/accounting/coa', coaRoutes);   // must be before /accounting
protectedApiRouter.use('/accounting', accountingRoutes);
protectedApiRouter.use('/reports', reportRoutes);
protectedApiRouter.use('/orders', orderWorkflowRoutes);
protectedApiRouter.use('/cashier', cashierRoutes);
protectedApiRouter.use('/cashier/finance', financeEntryRoutes);
protectedApiRouter.use('/shifts', shiftSessionRoutes);
protectedApiRouter.use('/inventory', inventoryRoutes);
protectedApiRouter.use('/suppliers', supplierRoutes);
protectedApiRouter.use('/finance', financeRoutes);
protectedApiRouter.use('/super-admin', superAdminRoutes);
protectedApiRouter.use('/printers', printerRoutes);

// New unified print endpoint
import { PrinterService } from './services/PrinterService';
protectedApiRouter.post('/print', async (req, res) => {
    try {
        const { printerId, html } = req.body;
        if (!printerId || !html) {
            return res.status(400).json({ error: 'printerId and html are required' });
        }
        await PrinterService.printDocument(printerId, req.restaurantId!, html);
        res.json({ success: true });
    } catch (e: any) {
        console.error('Print error:', e);
        res.status(500).json({ error: e.message });
    }
});

// Fiscal connector service routes � HMAC authenticated, separate from tenant JWT boundary
app.use('/api/fiscal-connector', fiscalConnectorRoutes);

// Platform authentication rate limiters
const platformLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    keyGenerator: (req) => req.ip || 'unknown',
    message: 'Too many platform login attempts, please try again later',
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
});

const platformResetLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 3,
    keyGenerator: (req) => req.ip || 'unknown',
    message: 'Too many reset requests, please try again later',
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
});

const platformResetConfirmLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    keyGenerator: (req) => req.ip || 'unknown',
    message: 'Too many reset attempts, please try again later',
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
});

const platformCreateAccountLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 10,
    keyGenerator: (req) => req.ip || 'unknown',
    message: 'Too many account creation attempts, please try again later',
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
});

// Platform authentication routes � separate from platform admin routes
const platformAuthRouter = Router();

platformAuthRouter.post('/login', platformLoginLimiter, async (req, res) => {
    const { email, password } = req.body;
    const ipAddress = req.ip || req.connection.remoteAddress || 'unknown';
    const userAgent = req.headers['user-agent'];

    if (!email || !password) {
        return res.status(400).json({ error: 'Invalid credentials' });
    }

    try {
        const result = await platformAuthService.authenticate(email, password, ipAddress, userAgent);
        if (!result.valid) {
            return res.status(401).json({ error: result.error || 'Invalid credentials' });
        }

        res.json({
            success: true,
            user: result.user,
            tokens: {
                access_token: result.access_token,
                refresh_token: result.refresh_token,
                expires_in: 15 * 60,
            },
            must_change_password: result.must_change_password,
        });
    } catch (e: any) {
        logger.log({
            level: LogLevel.ERROR,
            service: 'platform-auth',
            action: 'login_error',
            error: { message: e.message },
        });
        res.status(500).json({ error: 'Authentication service temporarily unavailable' });
    }
});

platformAuthRouter.post('/logout', platformAuthMiddleware, async (req, res) => {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;

    if (!token) {
        return res.status(400).json({ error: 'Invalid credentials' });
    }

    try {
        const decoded = platformJwtService.verifyToken(token);
        if (!decoded.valid || !decoded.payload) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        await platformAuthService.revokeSession(decoded.payload.jti);
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: 'Logout failed' });
    }
});

platformAuthRouter.post('/refresh', async (req, res) => {
    const { refresh_token } = req.body;

    if (!refresh_token || typeof refresh_token !== 'string') {
        return res.status(400).json({ error: 'Missing refresh_token' });
    }

    try {
        const tokenHash = crypto.createHash('sha256').update(refresh_token).digest('hex');
        const now = new Date();

        const existingSession = await prisma.platform_sessions.findFirst({
            where: {
                refresh_token_hash: tokenHash,
                revoked_at: null,
                expires_at: { gt: now },
            },
            select: {
                id: true,
                token_family_id: true,
                platform_user_id: true,
            },
        });

        if (!existingSession) {
            const revokedSession = await prisma.platform_sessions.findFirst({
                where: { refresh_token_hash: tokenHash },
                select: { token_family_id: true, platform_user_id: true },
            });

            if (revokedSession && revokedSession.token_family_id) {
                await platformAuthService.revokePlatformTokenFamily(revokedSession.token_family_id, revokedSession.platform_user_id);
                return res.status(401).json({
                    error: 'Refresh token reuse detected. All sessions have been revoked.',
                    code: 'TOKEN_REUSE_DETECTED'
                });
            }

            return res.status(401).json({
                error: 'Invalid or expired refresh token',
                code: 'INVALID_REFRESH_TOKEN'
            });
        }

        const user = await prisma.platform_users.findUnique({
            where: { id: existingSession.platform_user_id },
            select: { id: true, status: true, role: true, name: true, email: true },
        });

        if (!user || user.status !== 'ACTIVE') {
            return res.status(401).json({
                error: 'Account is inactive',
                code: 'ACCOUNT_INACTIVE'
            });
        }

        const rotationResult = await platformAuthService.rotatePlatformRefreshToken(refresh_token, req.headers['user-agent']);
        if (!rotationResult) {
            return res.status(500).json({ error: 'Token rotation failed' });
        }

        const newAccessToken = platformJwtService.generateAccessToken(
            user.id,
            user.role,
            false,
            15,
            rotationResult.newSessionJti
        );

        await prisma.audit_logs.create({
            data: {
                action_type: 'PLATFORM_REFRESH_TOKEN_ROTATED',
                entity_type: 'PLATFORM_USER',
                entity_id: user.id,
                details: {
                    new_session_jti: rotationResult.newSessionJti,
                },
            },
        });

        res.json({
            access_token: newAccessToken,
            refresh_token: rotationResult.newToken,
            expires_in: 15 * 60
        });

    } catch (e: any) {
        console.error('[ERROR] /api/platform/auth/refresh:', e.message);
        res.status(500).json({ error: 'Token refresh failed' });
    }
});

platformAuthRouter.post('/change-password', platformAuthMiddleware, async (req, res) => {
    const { current_password, new_password } = req.body;
    const ipAddress = req.ip || req.connection.remoteAddress || 'unknown';

    if (!current_password || !new_password) {
        return res.status(400).json({ error: 'Invalid credentials' });
    }

    try {
        const result = await platformAuthService.changePassword(
            req.platformUser!.id,
            current_password,
            new_password,
            ipAddress
        );
        if (!result.success) {
            return res.status(400).json({ error: result.error || 'Password change failed' });
        }
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: 'Password change failed' });
    }
});

platformAuthRouter.post('/request-reset', platformResetLimiter, async (req, res) => {
    const { email } = req.body;

    if (!email) {
        return res.status(400).json({ error: 'Invalid credentials' });
    }

    try {
        const result = await platformAuthService.requestPasswordReset(email);
        res.json({ success: true, message: result.message });
    } catch (e: any) {
        res.status(500).json({ error: 'Reset request failed' });
    }
});

platformAuthRouter.post('/reset-password', platformResetConfirmLimiter, async (req, res) => {
    const { token, new_password } = req.body;

    if (!token || !new_password) {
        return res.status(400).json({ error: 'Invalid credentials' });
    }

    try {
        const result = await platformAuthService.resetPassword(token, new_password);
        if (!result.success) {
            return res.status(400).json({ error: result.error || 'Password reset failed' });
        }
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: 'Password reset failed' });
    }
});

platformAuthRouter.post('/create-account', platformCreateAccountLimiter, platformAuthMiddleware, requirePlatformRole('PLATFORM_OWNER'), async (req, res) => {
    const { email, password, name, role } = req.body;

    if (!email || !password || !name || !role) {
        return res.status(400).json({ error: 'Missing required fields' });
    }

    try {
        const result = await platformAuthService.createAccount(
            { email, password, name, role: role as any },
            req.platformUser!.id
        );
        if (!result.success) {
            return res.status(400).json({ error: result.error || 'Account creation failed' });
        }
        res.status(201).json({ success: true, user: result.user });
    } catch (e: any) {
        res.status(500).json({ error: 'Account creation failed' });
    }
});

app.use('/api/platform/auth', platformAuthRouter);

// Platform control plane routes � separate auth boundary
app.use('/api/platform', platformRoutes);

app.use('/api', protectedApiRouter);

// Subscription payments — LOCAL PostgreSQL (Task 04c).
// This used to query Supabase cloud on the claim that the table was not in the
// local DB; it is (see prisma/schema.prisma), and the local restaurants row is
// the subscription source of truth, so an admin reviewing a payment must be
// reading the same row the activation wrote.
app.get('/api/subscription_payments', authMiddleware, requireRole('SUPER_ADMIN'), async (_req, res) => {
    try {
        const data = await prisma.subscription_payments.findMany({
            orderBy: { created_at: 'desc' },
        });
        res.json(data || []);
    } catch (e: any) {
        console.error('[SUPER ADMIN] GET /subscription_payments error:', e.message);
        res.status(500).json({ error: e.message });
    }
});

/**
 * PATCH /api/orders/:id/guest-count
 * Update guest count with capacity check
 */
app.patch(
    '/api/orders/:id/guest-count',
    authMiddleware,
    requireRole('MANAGER', 'ADMIN', 'SUPER_ADMIN'),
    async (req, res) => {
        const { id } = req.params;
        const { guest_count, allow_over_capacity = true } = req.body;
        const staffId = req.staffId || 'SYSTEM';

        if (!guest_count || guest_count < 1) {
            return res.status(400).json({ error: 'Valid guest count required (minimum 1)' });
        }

        try {
            const result = await updateGuestCount(
                req.restaurantId!,
                id,
                guest_count,
                staffId,
                io,
                allow_over_capacity
            );

            res.json(result);
        } catch (error: any) {
            console.error('Failed to update guest count:', error);
            if (error.message.includes('Cannot update')) {
                res.status(403).json({ error: error.message });
            } else if (error.message.includes('Order not found')) {
                res.status(404).json({ error: error.message });
            } else {
                res.status(500).json({ error: error.message });
            }
        }
    }
);

// /api/system/* routes are NOT registered in production (Task 04-4): they are
// dev/reset affordances. Support reaches a blocked tenant via /api/platform
// and /api/super-admin instead.
if (config.NODE_ENV !== 'production') {
// ✅ FIXED: Dev Reset route using prisma transaction for atomic wipe
app.post('/api/system/dev-reset', authMiddleware, async (req, res) => {
    // SaaS Security: Only allow reset for own restaurant data!
    const restaurant_id = req.restaurantId;

    // Optional: Only allow SUPER_ADMIN to reset?
    if (req.role !== 'SUPER_ADMIN' && req.role !== 'MANAGER') {
        return res.status(403).json({ error: 'Privileged action: Manager or Admin required for system reset' });
    }

    // Refuse if the restaurant has payments or journal entries — those are
    // financial records that must not be swept away by a dev reset.
    const financialRows = await prisma.$transaction([
        prisma.payments.count({ where: { restaurant_id } }),
        prisma.journal_entries.count({ where: { restaurant_id: restaurant_id } }),
    ]);
    if (financialRows[0] > 0 || financialRows[1] > 0) {
        console.warn(`[WARN] dev-reset refused for ${restaurant_id}: ${financialRows[0]} payments, ${financialRows[1]} journal entries`);
        return res.status(409).json({ error: 'Restaurant has financial records (payments/journal entries); dev-reset refused' });
    }

    try {
        await prisma.$transaction([
            prisma.order_items.deleteMany({ where: { orders: { restaurant_id } } }),
            prisma.transactions.deleteMany({ where: { restaurant_id } }),
            prisma.dine_in_orders.deleteMany({ where: { orders: { restaurant_id } } }),
            prisma.takeaway_orders.deleteMany({ where: { orders: { restaurant_id } } }),
            prisma.delivery_orders.deleteMany({ where: { orders: { restaurant_id } } }),
            prisma.reservation_orders.deleteMany({ where: { orders: { restaurant_id } } }),
            prisma.order_intelligence.deleteMany({ where: { orders: { restaurant_id } } }),
            prisma.orders.deleteMany({ where: { restaurant_id } }),
            // Reset tables to AVAILABLE (Green) and clear linked orders
            prisma.tables.updateMany({
                where: { restaurant_id },
                data: {
                    status: 'AVAILABLE',
                    active_order_id: null
                }
            })
        ]);
        console.log(`🔄 System Reset: Transactional data cleared for restaurant ${restaurant_id}.`);
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});
} // End /api/system/dev-reset — not registered in production (Task 04-4)
// ==========================================
// 📊 3. ANALYTICS
// ==========================================
// analyticsRoutes is now mounted via protectedApiRouter above.
// The inline analytics handlers below are registered on `app`, NOT on
// protectedApiRouter, so they carry their own authMiddleware. Task 04-4: they
// previously had none and returned tenant revenue to any caller. The tenant comes
// exclusively from the verified token; no client-supplied restaurant id is read.

app.get('/api/analytics/summary', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    if (!req.restaurantId) {
        return res.status(400).json({ error: 'Missing restaurant context' });
    }
    const restaurant_id = req.restaurantId; // SaaS Security
    try {
        const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Karachi' }); // YYYY-MM-DD in PKT
        const { start: todayStart, end: todayEnd } = await toUTCRange(restaurant_id, todayStr);

        // Revenue
        const todayOrders = await prisma.orders.findMany({
            where: {
                restaurant_id, // SaaS Security
                created_at: { gte: todayStart, lte: todayEnd },
                status: { in: ['CLOSED', 'DELIVERED'] }
            }
        });
        const revenue = todayOrders.reduce((sum: number, o: any) => sum + Number(o.total), 0);

        const breakdown = {
             dineIn: 0, takeaway: 0, delivery: 0, tax: 0, serviceCharge: 0, discount: 0
        };
        todayOrders.forEach((o: any) => {
            if (o.type === 'DINE_IN') breakdown.dineIn += Number(o.total || 0);
            if (o.type === 'TAKEAWAY') breakdown.takeaway += Number(o.total || 0);
            if (o.type === 'DELIVERY') breakdown.delivery += Number(o.total || 0);
            breakdown.tax += Number(o.tax || 0);
            breakdown.serviceCharge += Number(o.service_charge || 0);
            breakdown.discount += Number(o.discount || 0);
        });

        // Top Items
        const items = await prisma.order_items.findMany({
            where: {
                orders: {
                    restaurant_id, // SaaS Security
                    created_at: { gte: todayStart, lte: todayEnd },
                    status: { in: ['CLOSED', 'DELIVERED'] }
                }
            },
            include: { menu_items: true }
        });

        const itemCounts: Record<string, number> = {};
        items.forEach((i: any) => {
            if (i.menu_items) {
                itemCounts[i.menu_items.name] = (itemCounts[i.menu_items.name] || 0) + i.quantity;
            }
        });

        const topItems = Object.entries(itemCounts)
            .map(([name, qty]) => ({ name, qty }))
            .sort((a, b) => b.qty - a.qty)
            .slice(0, 5);

        // Additional live stats for the robust V3 Dashboard
        const activeOrdersList = await prisma.orders.findMany({
            where: {
                restaurant_id,
                status: { notIn: ['CLOSED', 'CANCELLED', 'VOIDED'] }
            },
            include: { order_items: true }
        });

        const activeOrders = activeOrdersList.length;
        let kitchenQueue = 0;
        let totalGuests = 0;
        const statusBreakdown: Record<string, number> = {};

        activeOrdersList.forEach((o: any) => {
            statusBreakdown[o.status] = (statusBreakdown[o.status] || 0) + 1;
            if (o.party_size) {
                totalGuests += o.party_size;
            }
            if (o.order_items) {
                o.order_items.forEach((i: any) => {
                    if (['PENDING', 'PREPARING'].includes(i.item_status)) {
                        kitchenQueue += i.quantity || 1;
                    }
                });
            }
        });

        const unitAverage = todayOrders.length > 0 ? Math.round(revenue / todayOrders.length) : 0;

        // v3.0 analytics logic
        try {
            const result = {
                totalSales: revenue,
                totalTransactions: todayOrders.length,
                unitAverage,
                activeOrders,
                kitchenQueue,
                totalGuests,
                statusBreakdown,
                topItems,
                breakdown
            };
            res.json(result);
        } catch (e: any) {
            console.error('Analytics Error:', e);
            res.status(500).json({ error: e.message });
        }
    } catch (e: any) {
        console.error('Analytics Fetch Error:', e);
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/analytics/sales/hourly', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const restaurant_id = req.restaurantId; // SaaS Security
    try {
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);

        const salesAgg = await prisma.transactions.aggregate({
            where: { 
                restaurant_id: String(restaurant_id),
                created_at: {
                    gte: todayStart
                }
            },
            _sum: { amount: true },
            _count: { id: true }
        });

        // v3.0 analytics logic
        const activeOrdersCount = await prisma.orders.count({
            where: {
                restaurant_id: String(restaurant_id),
                status: 'ACTIVE',
                created_at: {
                    gte: new Date(todayStart.getTime() - 24 * 60 * 60 * 1000) // Look back 24h for active orders
                }
            }
        });

        // Calculate breakdown
        const ordersForBreakdown = await prisma.orders.findMany({
            where: {
                restaurant_id: String(restaurant_id),
                status: 'CLOSED', // ONLY paid orders
                created_at: {
                     gte: todayStart // Today
                }
            }
        });

        const breakdown = {
             dineIn: 0, takeaway: 0, delivery: 0, tax: 0, serviceCharge: 0, discount: 0
        };
        ordersForBreakdown.forEach(o => {
            if (o.type === 'DINE_IN') breakdown.dineIn += Number(o.total || 0);
            if (o.type === 'TAKEAWAY') breakdown.takeaway += Number(o.total || 0);
            if (o.type === 'DELIVERY') breakdown.delivery += Number(o.total || 0);
            breakdown.tax += Number(o.tax || 0);
            breakdown.serviceCharge += Number(o.service_charge || 0);
            breakdown.discount += Number(o.discount || 0);
        });

        // --- NEW: LOGISTICS ANALYTICS ---
        const onRoadCount = await prisma.orders.count({
            where: {
                restaurant_id: String(restaurant_id),
                status: 'READY' // In our flow, READY means out for delivery
            }
        });

        const activeShiftsCount = await prisma.rider_shifts.count({
            where: {
                restaurant_id: String(restaurant_id),
                status: 'OPEN'
            }
        });

        const deliveredTodayCount = await prisma.orders.count({
            where: {
                restaurant_id: String(restaurant_id),
                status: 'DELIVERED',
                created_at: {
                    gte: new Date(new Date().setHours(0, 0, 0, 0))
                }
            }
        });

        // Get active order IDs first, then count their pending items
        const activeOrderIds = await prisma.orders.findMany({
            where: {
                restaurant_id: String(restaurant_id),
                status: 'ACTIVE'
            },
            select: { id: true }
        });

        const kitchenQueueCount = activeOrderIds.length > 0 ? await prisma.order_items.count({
            where: {
                order_id: {
                    in: activeOrderIds.map(o => o.id)
                },
                item_status: 'PENDING'
            }
        }) : 0;

        res.json({
            totalSales: Number(salesAgg._sum.amount || 0),
            totalTransactions: salesAgg._count.id || 0,
            unitAverage: salesAgg._count.id > 0 ? Math.round(Number(salesAgg._sum.amount || 0) / salesAgg._count.id) : 0,
            activeOrders: activeOrdersCount,
            kitchenQueue: kitchenQueueCount,
            breakdown,
            logistics: {
                onRoad: onRoadCount,
                activeShifts: activeShiftsCount,
                deliveredToday: deliveredTodayCount
            }
        });
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});


// ==========================================
// 📜 4. MENU & CATEGORIES
// ==========================================

app.get('/api/menu_items', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const restaurant_id = req.restaurantId;
    if (!restaurant_id) return res.status(400).json({ error: 'restaurant_id required' });
    try {
        const items = await prisma.menu_items.findMany({
            where: { restaurant_id },
            include: { menu_categories: true, menu_item_variants: true },
            orderBy: { name: 'asc' }
        });
        
        // Map menu_item_variants to variant for frontend alignment
        // Also expose `available` alias so the PWA can filter without knowing `is_available`
        const mappedItems = items.map((item: any) => {
            const { menu_item_variants, ...rest } = item;
            return {
                ...rest,
                available: item.is_available,  // PWA-compatible alias
                variant: menu_item_variants.map((v: any) => ({
                    id: v.id,
                    name: v.name,
                    name_urdu: v.name_urdu ?? null,
                    price: Number(v.price)
                }))
            };
        });

        res.json(mappedItems);
    } catch (e: any) {
        console.error('GET /api/menu_items ERROR:', e);
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/menu_items', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        // Strip client-sent restaurant_id: tenant identity comes from the JWT only,
        // and the scalar is rejected by Prisma on this multi-relation model (F-V10).
        const { category_id, station_id, prep_time_minutes, restaurant_id, ...data } = req.body;
        const createData: any = { ...data, restaurants: { connect: { id: req.restaurantId } } };
        if (category_id) {
            createData.menu_categories = { connect: { id: category_id } };
        }
        if (station_id) {
            createData.stations = { connect: { id: station_id } };
            const stationRow = await prisma.stations.findUnique({ where: { id: station_id } });
            if (stationRow) createData.station = stationRow.name;
        }

        const item = await prisma.menu_items.create({ data: createData });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'menu_items', eventType: 'INSERT', data: item });
        if (item.restaurant_id) syncMenuToCloud(item.restaurant_id).catch(console.error);
        res.json(item);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.patch('/api/menu_items', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    // Strip client-sent restaurant_id: Prisma rejects the scalar on this model (F-V10).
    const { id, category_id, station_id, prep_time_minutes, restaurant_id, ...data } = req.body;
    if (!id) return res.status(400).json({ error: 'Missing id' });
    try {
        const existing = await prisma.menu_items.findUnique({ where: { id } });
        if (!existing || existing.restaurant_id !== req.restaurantId) {
            return res.status(403).json({ error: 'Unauthorized to modify this menu item' });
        }

        const updateData: any = { ...data };
        
        if (category_id) {
            updateData.menu_categories = { connect: { id: category_id } };
        } else if (category_id === null || category_id === '') {
            updateData.menu_categories = { disconnect: true };
        }

        if (station_id) {
            updateData.stations = { connect: { id: station_id } };
            const stationRow = await prisma.stations.findUnique({ where: { id: station_id } });
            if (stationRow) updateData.station = stationRow.name;
        } else if (station_id === null || station_id === '') {
            updateData.stations = { disconnect: true };
            updateData.station = null;
        }

        const item = await prisma.menu_items.update({
            where: { id }, 
            data: updateData
        });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'menu_items', eventType: 'UPDATE', data: item });
        if (item.restaurant_id) syncMenuToCloud(item.restaurant_id).catch(console.error);
        res.json(item);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.delete('/api/menu_items', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { id } = req.query;
    try {
        const item = await prisma.menu_items.findUnique({
            where: { id: String(id) },
            select: { restaurant_id: true }
        });
        if (item && item.restaurant_id !== req.restaurantId) {
            return res.status(403).json({ error: 'Unauthorized to delete this menu item' });
        }
        await prisma.menu_items.delete({ where: { id: String(id) } });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'menu_items', eventType: 'DELETE', id });
        if (item?.restaurant_id) syncMenuToCloud(item.restaurant_id).catch(console.error);
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

// Categories
app.get('/api/menu_categories', qrMenuLimiter, async (req, res) => {
    // Task 06: tenant is resolved from the QR credential (slug + table + sig + ts),
    // replacing the old RESTAURANT_ID env var. The signature verifies
    // that the request is tied to a legitimate printed QR code.
    const { slug, table, sig, ts } = req.query;
    const { format } = req.query;

    const verified = await verifyQRRequest(
        slug as string | undefined,
        table as string | number | undefined,
        sig as string | undefined,
        ts as string | undefined
    );

    if (!verified.valid) {
        return res.status(404).json({ error: 'Restaurant not found' });
    }

    const restaurantId = verified.restaurantId;

    try {
        const cats = await prisma.menu_categories.findMany({
            where: { restaurant_id: restaurantId },
            select: {
                id: true,
                name: true,
                name_urdu: true,
                priority: true,
            },
            orderBy: { priority: 'asc' }
        });
        if (format === 'names') {
            return res.json(cats.map(c => c.name));
        }
        res.json(cats);
    } catch (e: any) {
        console.error('GET /api/menu_categories ERROR:', e);
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/menu_categories', authMiddleware, async (req, res) => {
    try {
        const cat = await prisma.menu_categories.create({ 
            data: { ...req.body, restaurant_id: req.restaurantId } 
        });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'menu_categories', eventType: 'INSERT', data: cat });
        syncMenuToCloud(cat.restaurant_id).catch(console.error);
        res.json(cat);
    } catch (e: any) {
        console.error('POST /api/menu_categories ERROR:', e);
        res.status(500).json({ error: e.message });
    }
});

app.patch('/api/menu_categories', authMiddleware, async (req, res) => {
    const { id, ...data } = req.body;
    try {
        const cat = await prisma.menu_categories.update({ 
            where: { id: String(id) }, 
            data: { ...data, restaurant_id: req.restaurantId } 
        });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'menu_categories', eventType: 'UPDATE', data: cat });
        syncMenuToCloud(cat.restaurant_id).catch(console.error);
        res.json(cat);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.delete('/api/menu_categories', authMiddleware, async (req, res) => {
    const { id } = req.query;
    try {
        const existing = await prisma.menu_categories.findFirst({ where: { id: String(id), restaurant_id: req.restaurantId } });
        if (!existing) return res.status(403).json({ error: 'Access denied' });
        await prisma.menu_categories.delete({ where: { id: String(id) } });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'menu_categories', eventType: 'DELETE', id });
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

// Public menu items endpoint for QR customer ordering
// Task 06: tenant resolved from QR credential (slug + table + sig + ts), like categories.
// Server-side price/availability validation ensures consistency with order submission.
app.get('/api/menu_items_public', qrMenuLimiter, async (req, res) => {
    const { slug, table, sig, ts } = req.query;

    const verified = await verifyQRRequest(
        slug as string | undefined,
        table as string | number | undefined,
        sig as string | undefined,
        ts as string | undefined
    );

    if (!verified.valid) {
        return res.status(404).json({ error: 'Restaurant not found' });
    }

    const restaurantId = verified.restaurantId;

    try {
        const items = await prisma.menu_items.findMany({
            where: {
                restaurant_id: restaurantId,
                is_available: true
            },
            include: {
                menu_categories: { select: { id: true, name: true } },
                menu_item_variants: { select: { id: true, name: true, name_urdu: true, price: true } }
            },
            orderBy: { name: 'asc' }
        });

        // Return only public fields needed for customer ordering
        const publicItems = items.map((item: any) => ({
            id: item.id,
            name: item.name,
            name_urdu: item.name_urdu ?? null,
            description: item.description ?? null,
            price: Number(item.price), // base price
            available: item.is_available,
            category_id: item.category_id ?? null,
            menu_categories: item.menu_categories ? { id: item.menu_categories.id, name: item.menu_categories.name } : null,
            variants: item.menu_item_variants
                .map((v: any) => ({
                    id: v.id,
                    name: v.name,
                    name_urdu: v.name_urdu ?? null,
                    price: Number(v.price),
                })),
        }));

        res.json(publicItems);
    } catch (e: any) {
        console.error('GET /api/menu_items_public ERROR:', e);
        res.status(500).json({ error: e.message });
    }
});

// ==========================================
// 🝗︝ 5. SECTIONS & TABLES
// ==========================================

// 🚨 SECURITY: RESTRICTED API ROUTES
// Individual routes implemented for security and relational includes

app.get('/api/orders', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const restaurant_id = req.restaurantId;
    try {
        const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const orders = await prisma.orders.findMany({
            where: {
                restaurant_id,
                OR: [
                    { status: { notIn: ['CLOSED', 'CANCELLED', 'VOIDED', 'DELIVERED'] as any[] } },
                    { status: 'DELIVERED', created_at: { gte: sevenDaysAgo } },
                    { status: { in: ['CLOSED', 'CANCELLED', 'VOIDED'] as any[] }, created_at: { gte: twentyFourHoursAgo } }
                ]
            },
            include: {
                order_items: true,
                delivery_orders: true,
                takeaway_orders: true,
                dine_in_orders: true
            },
            orderBy: { created_at: 'desc' },
            take: 500
        });
        res.json(orders);
    } catch (e: any) {
        console.error('GET /api/orders ERROR:', e.message, e.code, e.meta);
        res.status(500).json({ error: e.message || 'Failed to fetch orders', code: e.code });
    }
});

app.get('/api/tables', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const restaurant_id = req.restaurantId;
    try {
        const tables = await prisma.tables.findMany({
            where: { restaurant_id },
            orderBy: { name: 'asc' }
        });
        res.json(tables);
    } catch (e: any) {
        console.error('GET /api/tables ERROR:', e);
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/sections', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const restaurant_id = req.restaurantId;
    try {
        const sections = await prisma.sections.findMany({
            where: { restaurant_id },
            orderBy: { priority: 'asc' }
        });
        res.json(sections);
    } catch (e: any) {
        console.error('GET /api/sections ERROR:', e);
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/staff', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const restaurant_id = req.restaurantId;
    try {
        const staff = await prisma.staff.findMany({
            where: {
                restaurant_id: restaurant_id,
                status: 'active'
            },
            include: {
                rider_shifts: {
                    where: { status: 'OPEN' },
                    take: 1
                }
            },
            orderBy: { name: 'asc' }
        });

        const sanitizedStaff = staff.map(s => {
            const { pin, hashed_pin, ...rest } = s;
            return {
                ...rest,
                active_shift: (s as any).rider_shifts?.[0] || null
            };
        });
        res.json(sanitizedStaff);
    } catch (e: any) {
        console.error('GET /api/staff ERROR:', e);
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/transactions', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const restaurant_id = req.restaurantId;
    try {
        const transactions = await prisma.transactions.findMany({
            where: { restaurant_id },
            orderBy: { created_at: 'desc' }
        });
        res.json(transactions);
    } catch (e: any) {
        console.error('GET /api/transactions ERROR:', e);
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/customers', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const restaurant_id = req.restaurantId;
    if (!restaurant_id) return res.status(400).json({ error: 'restaurant_id required' });
    try {
        const customers = await accounting.getCustomerIntelligence(String(restaurant_id));
        res.json(customers);
    } catch (e: any) {
        console.error('GET /api/customers ERROR:', e);
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/vendors', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const restaurant_id = req.restaurantId;
    try {
        const vendors = await prisma.vendors.findMany({
            where: { restaurant_id },
            orderBy: { name: 'asc' }
        });
        res.json(vendors);
    } catch (e: any) {
        console.error('GET /api/vendors ERROR:', e);
        res.status(500).json({ error: e.message });
    }
});

// Sections
app.post('/api/sections', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const restaurant_id = req.restaurantId;
        if (!restaurant_id) return res.status(400).json({ error: 'Missing restaurant_id' });
        const section = await createSection(restaurant_id, req.body, io);
        res.json(section);
    } catch (e: any) {
        console.error('POST /api/sections ERROR:', e);
        res.status(500).json({ error: e.message });
    }
});

app.patch('/api/sections', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { id, ...data } = req.body;
    const restaurant_id = req.restaurantId;
    if (!id || !restaurant_id) return res.status(400).json({ error: 'Missing id or restaurant_id' });
    try {
        const section = await updateSection(id, restaurant_id, data, io);
        res.json(section);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/sections/reorder', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { reordered_ids } = req.body;
    const restaurant_id = req.restaurantId;
    if (!restaurant_id || !Array.isArray(reordered_ids)) {
        return res.status(400).json({ error: 'Missing restaurant_id or reordered_ids array' });
    }
    try {
        await reorderSections(restaurant_id, reordered_ids, io);
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.delete('/api/sections', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { id } = req.query;
    const restaurant_id = req.restaurantId;
    try {
        await deleteSection(String(id), String(restaurant_id), io);
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

// Tables
app.post('/api/tables', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const restaurant_id = req.restaurantId;
        if (!restaurant_id) return res.status(400).json({ error: 'Missing restaurant_id' });
        const table = await createTable(restaurant_id, req.body, io);
        res.json(table);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.patch('/api/tables', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { id, ...data } = req.body;
    const restaurant_id = req.restaurantId;
    if (!id || !restaurant_id) return res.status(400).json({ error: 'Missing id or restaurant_id' });
    try {
        const table = await updateTable(id, restaurant_id, data, io);
        res.json(table);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.delete('/api/tables', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { id } = req.query;
    const restaurant_id = req.restaurantId;
    try {
        await deleteTable(String(id), String(restaurant_id), io);
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

// Floor Layout
app.get('/api/floor/layout/:restaurantId', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { restaurantId } = req.params;
    if (restaurantId !== req.restaurantId) {
        return res.status(403).json({ error: 'Access denied' });
    }
    try {
        const layout = await getFloorLayout(restaurantId);
        res.json(layout);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

// ==========================================
// 🧑”🤝”🧑 6. CUSTOMERS & VENDORS
// ==========================================

// Customers
app.post('/api/customers', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const { id, ...data } = req.body;
        const customer = await prisma.customers.create({
            data: {
                ...data,
                restaurant_id: req.restaurantId
            }
        });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'customers', eventType: 'INSERT', data: customer });
        res.json(customer);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.patch('/api/customers', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { id, ...data } = req.body;
    try {
        const existing = await prisma.customers.findFirst({ where: { id, restaurant_id: req.restaurantId } });
        if (!existing) return res.status(403).json({ error: 'Access denied' });
        const customer = await prisma.customers.update({ where: { id }, data });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'customers', eventType: 'UPDATE', data: customer });
        res.json(customer);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

// Vendors
app.post('/api/vendors', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const { id, ...data } = req.body;
        const vendor = await prisma.vendors.create({
            data: {
                ...data,
                restaurant_id: req.restaurantId
            }
        });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'vendors', eventType: 'INSERT', data: vendor });
        res.json(vendor);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.patch('/api/vendors', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { id, ...data } = req.body;
    try {
        const existing = await prisma.vendors.findFirst({ where: { id, restaurant_id: req.restaurantId } });
        if (!existing) return res.status(403).json({ error: 'Access denied' });
        const vendor = await prisma.vendors.update({ where: { id }, data });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'vendors', eventType: 'UPDATE', data: vendor });
        res.json(vendor);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

// Stations
app.get('/api/stations', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const restaurant_id = req.restaurantId;
    try {
        const stations = await prisma.stations.findMany({
            where: { restaurant_id },
            orderBy: { name: 'asc' }
        });
        res.json(stations);
    } catch (e: any) {
        console.error('GET /api/stations ERROR:', e);
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/stations', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const station = await prisma.stations.create({ 
            data: { ...req.body, restaurant_id: req.restaurantId } 
        });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'stations', eventType: 'INSERT', data: station });
        res.json(station);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.patch('/api/stations', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { id, ...data } = req.body;
    try {
        const station = await prisma.stations.update({ where: { id }, data: { ...data, restaurant_id: req.restaurantId } });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'stations', eventType: 'UPDATE', data: station });
        res.json(station);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.delete('/api/stations', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { id } = req.query;
    try {
        await prisma.stations.delete({ where: { id: String(id) } });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'stations', eventType: 'DELETE', id });
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});


// ==========================================
// 📦 6. SYSTEM UTILITIES
// ==========================================
// /api/system/* are dev/reset affordances. Not registered in production (Task 04-4):
// see the block closing after reset-environment below.
if (config.NODE_ENV !== 'production') {
app.post('/api/system/seed-restaurant', authMiddleware, requireRole('MANAGER', 'ADMIN', 'SUPER_ADMIN'), async (req, res) => {
    const restaurantId = req.restaurantId;
    if (!restaurantId) return res.status(400).json({ error: 'Restaurant ID required' });

    try {
        const existingMainHall = await prisma.sections.findFirst({
            where: {
                restaurant_id: restaurantId,
                name: 'Main Hall'
            }
        });

        if (existingMainHall) {
            console.log(`✅ Restaurant ${restaurantId} already seeded - skipping (safe idempotent)`);
            return res.json({
                success: true,
                message: "Restaurant already seeded (skipped duplicate)",
                alreadySeeded: true
            });
        }

        const mainHall = await prisma.sections.upsert({
            where: {
                restaurant_id_name: {
                    restaurant_id: restaurantId,
                    name: 'Main Hall'
                }
            },
            update: {},
            create: {
                restaurant_id: restaurantId,
                name: 'Main Hall',
                type: 'DINING',
                priority: 1,
                prefix: 'T'
            }
        });

        // 3. Tables - check existence by name + restaurant (upsert prevents duplicates)
        const tableNames = [
            { name: 'T-1', capacity: 4 },
            { name: 'T-2', capacity: 2 },
            { name: 'T-3', capacity: 6 }
        ];

        for (const table of tableNames) {
            await prisma.tables.upsert({
                where: {
                    restaurant_id_name: {
                        restaurant_id: restaurantId,
                        name: table.name
                    }
                },
                update: {}, // nothing to update if exists
                create: {
                    restaurant_id: restaurantId,
                    section_id: mainHall.id,
                    name: table.name,
                    capacity: table.capacity,
                    status: 'AVAILABLE'
                }
            });
        }

        // 4. Menu Categories (upsert pattern prevents duplicates)
        const catStarters = await prisma.menu_categories.upsert({
            where: {
                restaurant_id_name: {
                    restaurant_id: restaurantId,
                    name: 'Starters'
                }
            },
            update: {}, // nothing to update if exists
            create: {
                restaurant_id: restaurantId,
                name: 'Starters',
                priority: 1
            }
        });

        const catMains = await prisma.menu_categories.upsert({
            where: {
                restaurant_id_name: {
                    restaurant_id: restaurantId,
                    name: 'Mains'
                }
            },
            update: {}, // nothing to update if exists
            create: {
                restaurant_id: restaurantId,
                name: 'Mains',
                priority: 2
            }
        });

        // 5. Menu Items (upsert allows safe re-runs with optional price updates)
        const menuItems = [
            {
                name: 'Chicken Wings',
                name_urdu: 'چکن ونگز',
                category: catStarters,
                price: 450,
                station: 'KITCHEN',
                image_url: 'https://images.unsplash.com/photo-1567620905732-2d1ec7bb7445?auto=format&fit=crop&w=400&q=80'
            },
            {
                name: 'Beef Burger',
                name_urdu: 'بیٝ برگر',
                category: catMains,
                price: 850,
                station: 'KITCHEN',
                image_url: 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?auto=format&fit=crop&w=400&q=80'
            },
            {
                name: 'Soda',
                name_urdu: 'سوڈا',
                category: catMains,
                price: 100,
                station: 'BAR',
                image_url: 'https://images.unsplash.com/photo-1622483767028-3f66f32aef97?auto=format&fit=crop&w=400&q=80'
            }
        ];

        for (const item of menuItems) {
            // Note: menu_items needs a unique constraint on (restaurant_id, name) for upsert to work
            // For now, using findFirst + create fallback
            const exists = await prisma.menu_items.findFirst({
                where: {
                    restaurant_id: restaurantId,
                    name: item.name
                }
            });

            if (!exists) {
                await prisma.menu_items.create({
                    data: {
                        restaurants: { connect: { id: restaurantId } },
                        menu_categories: { connect: { id: item.category.id } },
                        category: item.category.name,
                        name: item.name,
                        name_urdu: item.name_urdu,
                        price: item.price,
                        station: item.station,
                        image_url: item.image_url
                    }
                });
            }
        }

        // 6. Create seed admin staff if not exists (Admin Manager)
        const adminExists = await prisma.staff.findFirst({
            where: {
                restaurant_id: restaurantId,
                name: 'Admin Manager',
                role: 'ADMIN'
            }
        });

        let seededAdminPin: string | undefined;
        if (!adminExists) {
            // F-V5: seed admin follows handover-once semantics � bcrypt hash
            // only; the plaintext is returned exactly once in the response.
            seededAdminPin = String(Math.floor(100000 + Math.random() * 900000));
            await prisma.staff.create({
                data: {
                    restaurant_id: restaurantId,
                    name: 'Admin Manager',
                    role: 'ADMIN',
                    hashed_pin: await bcrypt.hash(seededAdminPin, 12),
                    pin: '',
                    status: 'active'
                }
            });
        }

        console.log(`✅ Seeded restaurant ${restaurantId} successfully (idempotent - safe to run multiple times)`);
        res.json({
            success: true,
            message: "Restaurant seeded successfully (idempotent)",
            alreadySeeded: false,
            admin_temp_pin: seededAdminPin
        });

    } catch (e: any) {
        console.error("Seed Failed:", e);
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/system/reset-environment', authMiddleware, requireRole('SUPER_ADMIN'), async (req, res) => {
    const restaurant_id = req.restaurantId;
    if (!restaurant_id) return res.status(400).json({ error: 'Restaurant ID required' });

    console.log(`🧹 RESET REQUEST FOR RESTAURANT: ${restaurant_id}`);

    try {
        await prisma.$transaction([
            prisma.order_items.deleteMany({ where: { orders: { restaurant_id } } }),
            prisma.transactions.deleteMany({ where: { restaurant_id } }),
            prisma.dine_in_orders.deleteMany({ where: { orders: { restaurant_id } } }),
            prisma.takeaway_orders.deleteMany({ where: { orders: { restaurant_id } } }),
            prisma.delivery_orders.deleteMany({ where: { orders: { restaurant_id } } }),
            prisma.reservation_orders.deleteMany({ where: { orders: { restaurant_id } } }),
            prisma.order_intelligence.deleteMany({ where: { orders: { restaurant_id } } }),
            prisma.orders.deleteMany({ where: { restaurant_id } }),
            prisma.tables.updateMany({
                where: { restaurant_id },
                data: { status: 'AVAILABLE', active_order_id: null, merge_id: null }
            })
        ]);

        console.log('✅ RESET COMPLETE');

        // Broadcast to all clients
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'orders', eventType: 'DELETE', id: 'ALL' });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'tables', eventType: 'UPDATE', id: 'ALL' });
        io.to(`restaurant:${req.restaurantId}`).emit('db_change', { table: 'transactions', eventType: 'DELETE', id: 'ALL' });

        res.json({ success: true, message: "Environment reset successfully. Database is now clean." });
    } catch (e: any) {
        console.error("Reset Failed:", e);
        res.status(500).json({ error: e.message });
    }
});
} // End /api/system/* — not registered in production (Task 04-4)
// (Moved higher up)

/**
 * GET /api/orders/qr-pending
 * Returns the list of QR orders awaiting cashier approval from DB.
 * NOTE: must stay registered ABOVE GET /api/orders/:id or the :id route shadows it.
 */
app.get('/api/orders/qr-pending', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const restaurantId = req.restaurantId;
        const pendingList = await prisma.orders.findMany({
            where: { restaurant_id: restaurantId, type: 'QR', status: 'PENDING_APPROVAL' },
            include: { order_items: true, tables: true },
            orderBy: { created_at: 'asc' }
        });

        // Map to the shape expected by the frontend (IncomingQROrder roughly)
        const mappedList = pendingList.map(order => ({
            id: order.id,
            restaurant_id: order.restaurant_id,
            table_number: order.tables?.name ? Number(order.tables.name) : undefined,
            table_label: order.tables?.name || null,
            items: order.order_items.map(item => ({
                menu_item_id: item.menu_item_id,
                name: item.item_name || 'Unknown',
                quantity: item.quantity,
                unit_price: Number(item.unit_price)
            })),
            subtotal: Number(order.total),
            notes: (order as any).notes,
            customer_name: order.customer_name,
            submitted_at: order.created_at.toISOString(),
            sig_verified: true
        }));

        res.json({ count: mappedList.length, orders: mappedList });
    } catch (e: any) {
        console.error('GET /api/orders/qr-pending error:', e);
        res.status(500).json({ error: e.message });
    }
});

// Route to fetch specific order with all its relational extensions
app.get('/api/orders/:id', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const { id } = req.params;
        const restaurantId = req.restaurantId!;
        if (['all', 'summary', 'upsert', 'fire', 'qr-status', 'qr-pending', 'qr-approve', 'qr-reject', 'qr'].includes(id)) return res.status(404).json({ error: 'Order not found' });

        const order = await prisma.orders.findFirst({
            where: { id, restaurant_id: restaurantId },
            include: {
                order_items: true,
                dine_in_orders: true,
                takeaway_orders: true,
                delivery_orders: true,
                reservation_orders: true
            }
        });
        if (!order) {
            const byNumber = await prisma.orders.findFirst({
                where: { order_number: id, restaurant_id: restaurantId },
                include: {
                    order_items: true,
                    dine_in_orders: true,
                    takeaway_orders: true,
                    delivery_orders: true,
                    reservation_orders: true
                }
            });
            if (byNumber) return res.json(byNumber);
            return res.status(404).json({ error: 'Order not found' });
        }
        res.json(order);
    } catch (e: any) {
        console.error(`GET /api/orders/${req.params.id} ERROR:`, e);
        res.status(500).json({ error: e.message });
    }
});

// NOTE: The canonical POST /api/orders/:id/settle route is defined above (with authMiddleware + sessionGateMiddleware).
// The stale duplicate that existed here has been removed to prevent security regressions.

// ==========================================
// 🔝 DEVICE PAIRING ENDPOINTS (SECURE)
// ==========================================

// ==========================================
// RATE LIMITERS
// ==========================================

// Rate limiters
const pairingGenerateLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute window
    max: 5, // 5 requests per minute per IP
    message: 'Too many pairing code requests, please wait before generating another',
    standardHeaders: true,
    legacyHeaders: false,
});

const pairingVerifyLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10, // 10 attempts per minute
    message: 'Too many pairing attempts, please wait',
    standardHeaders: true,
    legacyHeaders: false,
});

/**
 * POST /api/pairing/generate
 * Generate a new pairing code for device registration
 * 
 * Auth: Required (must be logged-in staff)
 * Rate limit: 5/min per IP
 */
app.post('/api/pairing/generate', authMiddleware, tenantAccessMiddleware, pairingGenerateLimiter, async (req, res) => {
    // Note: req.staffId and req.restaurantId are populated by authMiddleware
    const staffId = req.staffId;
    const restaurantId = req.restaurantId;
    const role = req.role;

    // Input validation
    if (!restaurantId || !staffId) {
        return res.status(400).json({ error: 'Missing restaurantId or staffId' });
    }

    // Task 07b: Only manager/admin/owner may generate pairing codes that issue
    // device credentials. Prevents lower-privileged staff from provisioning
    // trusted devices.
    if (!['manager', 'admin', 'super_admin', 'owner'].includes(role || '')) {
        return res.status(403).json({ error: 'Manager or admin role required to generate pairing codes' });
    }

    try {
        // Verify staff exists and belongs to restaurant
        const staff = await prisma.staff.findUnique({
            where: { id: staffId },
            select: { restaurant_id: true, status: true }
        });

        if (!staff || staff.restaurant_id !== restaurantId || staff.status !== 'active') {
            return res.status(403).json({ error: 'Unauthorized to generate pairing codes' });
        }

        // Generate pairing code
        const { code, expiresAt, id } = await generatePairingCode(
            restaurantId,
            staffId,        // generatedByStaffId (the manager generating the code)
            staffId,        // targetStaffId (same staff in this context)
            24              // durationHours (24 hour default)
        );

        res.json({
            success: true,
            pairing_code: code,
            code_id: id,
            expires_at: expiresAt,
            expires_in_minutes: 15,
            message: 'Pairing code generated. Valid for 15 minutes.'
        });
    } catch (error: any) {
        console.error('[ERROR] /api/pairing/generate:', error.message);
        res.status(500).json({ error: 'Failed to generate pairing code' });
    }
});

/**
 * POST /api/pairing/verify
 * Verify a pairing code and register a device as PENDING.
 *
 * Task 07c: This endpoint no longer requires staff authentication. The pairing code
 * itself is the shared secret that authorizes the verification attempt. The enrollee
 * browser (not the manager browser) calls this endpoint.
 *
 * The route does NOT issue the permanent device credential. It creates the device as
 * PENDING and returns a one-time bootstrap token. The enrollee uses this bootstrap
 * token to claim the permanent credential via POST /api/pairing/devices/claim after
 * a manager has approved the device.
 *
 * Body:
 * - codeId: String (UUID of the pairing code — from QR payload)
 * - code: String (6-char code user entered)
 * - deviceFingerprint: String (SHA-256 of userAgent + screen + timezone)
 * - deviceName: String (user-friendly name)
 * - userAgent: String
 * - platform: String (ios|android|linux|darwin|win32)
 */
app.post('/api/pairing/verify', pairingVerifyLimiter, async (req, res) => {
    const { codeId, code, deviceFingerprint, deviceName, userAgent, platform } = req.body;

    if (!codeId || !code || !deviceFingerprint || !deviceName || !platform) {
        return res.status(400).json({ error: 'Missing required pairing fields: codeId, code, deviceFingerprint, deviceName, platform' });
    }

    // Validate code format (should be 6 chars)
    if (!/^[A-Z0-9]{6}$/.test(code)) {
        return res.status(400).json({ error: 'Invalid code format' });
    }

    try {
        // Look up the pairing code by ID, deriving restaurantId from the code record itself.
        // The pairing code is scoped to a restaurant — no client-supplied restaurantId
        // can influence which tenant's device is created.
        const pairingRecord = await prisma.pairing_codes.findUnique({
            where: { id: codeId },
            select: {
                id: true,
                restaurant_id: true,
                hashed_code: true,
                expires_at: true,
                is_used: true,
                attempt_count: true,
                verified_fingerprint: true,
                device_expiry_duration: true,
                used_by: true,
            }
        });

        if (!pairingRecord) {
            return res.status(404).json({ error: 'Pairing code not found, expired, or already used' });
        }

        const restaurantId = pairingRecord.restaurant_id;

        const { bootstrapToken, deviceId, deviceStatus } = await verifyPairingCode(
            restaurantId,
            pairingRecord.id,
            code,
            deviceFingerprint,
            deviceName,
            userAgent,
            platform
        );

        // Notify restaurant via Socket.IO: new device pending approval
        io.to(`restaurant:${restaurantId}`).emit('device_change', {
            type: 'device_pending',
            device_id: deviceId,
            device_name: deviceName,
            platform: platform
        });

        // Return only the bootstrap token — NOT the permanent device credential.
        // The enrollee stores this and uses it to claim the credential after
        // a manager approves the device.
        res.json({
            success: true,
            device_id: deviceId,
            device_status: deviceStatus,
            bootstrap_token: bootstrapToken,
            message: 'Device registered as PENDING. Awaiting manager approval, then claim your credential.',
            next_steps: 'Wait for manager approval. Then POST /api/pairing/devices/claim with the bootstrap_token to receive your device cookie.'
        });
    } catch (error: any) {
        const errorMap: Record<string, number> = {
            'INVALID_CODE': 401,
            'CODE_EXPIRED': 410,
            'CODE_ALREADY_USED': 409,
            'TOO_MANY_ATTEMPTS': 429,
            'INVALID_DEVICE': 409,
            'STAFF_NOT_FOUND': 404
        };

        const statusCode = errorMap[error.message] || 500;
        console.error('[ERROR] /api/pairing/verify:', error.message);
        res.status(statusCode).json({ error: error.message || 'Pairing verification failed' });
    }
});

/**
 * POST /api/pairing/devices/:deviceId/approve
 * Approve a PENDING device, transitioning it to ACTIVE.
 *
 * Auth: authMiddleware + tenantAccessMiddleware + manager/admin/owner role
 * Task 07b: Separates pairing (PENDING) from trust (ACTIVE).
 */
app.post('/api/pairing/devices/:deviceId/approve', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { deviceId } = req.params;
    const restaurantId = req.restaurantId;
    const staffId = req.staffId;
    const role = req.role;

    if (!restaurantId || !staffId) {
        return res.status(401).json({ error: 'Authentication required' });
    }

    if (!['manager', 'admin', 'super_admin', 'owner'].includes(role || '')) {
        return res.status(403).json({ error: 'Manager or admin role required to approve devices' });
    }

    try {
        await approveDevice(deviceId, staffId, restaurantId);

        io.to(`restaurant:${restaurantId}`).emit('device_change', {
            type: 'device_approved',
            device_id: deviceId
        });

        res.json({ success: true, message: 'Device approved and is now ACTIVE' });
    } catch (error: any) {
        const errorMap: Record<string, number> = {
            'DEVICE_NOT_FOUND': 404,
            'DEVICE_NOT_PENDING': 409,
            'UNAUTHORIZED_APPROVER': 403
        };
        const statusCode = errorMap[error.message] || 500;
        res.status(statusCode).json({ error: error.message || 'Approval failed' });
    }
});

/**
 * POST /api/pairing/devices/:deviceId/claim
 * Exchange a valid bootstrap token for the permanent device credential (httpOnly cookie).
 *
 * Task 07c: The enrollee (not the manager) calls this endpoint after the device
 * has been approved (ACTIVE). The bootstrap token proves the enrollee is the browser
 * that submitted the pairing code. The device_id alone is NOT sufficient.
 *
 * No staff auth required — the enrollee may not have a staff JWT.
 * The bootstrap token is the sole credential.
 *
 * Body:
 * - bootstrap_token: String (one-time token from POST /api/pairing/verify)
 */
app.post('/api/pairing/devices/:deviceId/claim', async (req, res) => {
    const { deviceId } = req.params;
    const { bootstrap_token } = req.body;

    if (!bootstrap_token) {
        return res.status(400).json({ error: 'bootstrap_token is required' });
    }

    try {
        const { authToken, deviceId: claimedDeviceId, expiresAt } = await claimDeviceCredential(
            deviceId,
            bootstrap_token
        );

        // Set the httpOnly device cookie — the enrollee's browser receives it.
        // The auth_token itself is never returned in the response body.
        issueDeviceCookie(res, authToken, new Date(expiresAt));

        // Notify the restaurant that the device has claimed its credential
        io.to(`restaurant:${req.params.deviceId}`).emit('device_change', {
            type: 'device_claimed',
            device_id: claimedDeviceId
        });

        res.json({
            success: true,
            message: 'Device credential issued and stored in httpOnly cookie',
        });
    } catch (error: any) {
        const errorMap: Record<string, number> = {
            'DEVICE_NOT_FOUND': 404,
            'DEVICE_NOT_ACTIVE': 409,
            'BOOTSTRAP_ALREADY_CLAIMED': 409,
            'BOOTSTRAP_EXPIRED': 410,
            'INVALID_BOOTSTRAP_TOKEN': 401,
        };
        const statusCode = errorMap[error.message] || 500;
        res.status(statusCode).json({ error: error.message || 'Claim failed' });
    }
});

/**
 * GET /api/pairing/devices
 * List all paired devices for the current staff member's restaurant.
 * Includes device_status (PENDING/ACTIVE/REVOKED).
 *
 * Auth: authMiddleware + tenantAccessMiddleware
 */
app.get('/api/pairing/devices', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const staffId = req.staffId;
    const restaurantId = req.restaurantId;

    if (!staffId || !restaurantId) {
        return res.status(401).json({ error: 'Authentication required' });
    }

    try {
        const devices = await prisma.registered_devices.findMany({
            where: {
                restaurant_id: restaurantId,
                staff_id: staffId
            },
            select: {
                id: true,
                device_name: true,
                platform: true,
                device_status: true,
                is_active: true,
                created_at: true,
                updated_at: true,
                expires_at: true,
                approved_at: true,
                revoked_at: true
            },
            orderBy: { created_at: 'desc' }
        });
        res.json({ success: true, devices });
    } catch (error: any) {
        console.error('[ERROR] /api/pairing/devices:', error.message);
        res.status(500).json({ error: 'Failed to fetch devices' });
    }
});

/**
 * DELETE /api/pairing/devices/:deviceId
 * Revoke a paired device (permanent REVOKED status).
 *
 * Auth: authMiddleware + tenantAccessMiddleware + manager/admin/owner role
 * Task 07b: Uses revokeDevice which sets device_status = REVOKED.
 */
app.delete('/api/pairing/devices/:deviceId', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { deviceId } = req.params;
    const staffId = req.staffId;
    const restaurantId = req.restaurantId;
    const role = req.role;

    if (!staffId || !restaurantId) {
        return res.status(401).json({ error: 'Authentication required' });
    }

    if (!['manager', 'admin', 'super_admin', 'owner'].includes(role || '')) {
        return res.status(403).json({ error: 'Manager or admin role required to revoke devices' });
    }

    try {
        await revokeDevice(deviceId, staffId as string, restaurantId as string);

        // Notify restaurant: device revoked
        io.to(`restaurant:${restaurantId}`).emit('device_change', {
            type: 'device_revoked',
            device_id: deviceId
        });

        res.json({ success: true, message: 'Device revoked' });
    } catch (error: any) {
        const errorMap: Record<string, number> = {
            'DEVICE_NOT_FOUND': 404,
            'DEVICE_ALREADY_REVOKED': 409
        };
        const statusCode = errorMap[error.message] || 500;
        console.error('[ERROR] /api/pairing/devices DELETE:', error.message);
        res.status(statusCode).json({ error: error.message || 'Failed to revoke device' });
    }
});

/**
 * GET /api/pairing/devices/:deviceId
 * Get a specific device by ID for the current staff member's restaurant.
 *
 * Auth: authMiddleware + tenantAccessMiddleware
 */
app.get('/api/pairing/devices/:deviceId', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { deviceId } = req.params;
    const restaurantId = req.restaurantId;
    const role = req.role;

    if (!restaurantId) {
        return res.status(401).json({ error: 'Authentication required' });
    }

    try {
        let device;
        if (['manager', 'admin', 'super_admin', 'owner'].includes(role || '')) {
            device = await getPairedDevice(deviceId, restaurantId);
        } else {
            device = await getPairedDevice(deviceId, restaurantId);
        }

        if (!device) {
            return res.status(404).json({ error: 'Device not found' });
        }

        res.json({ success: true, device });
    } catch (error: any) {
        console.error('[ERROR] /api/pairing/devices GET:', error.message);
        res.status(500).json({ error: 'Failed to fetch device' });
    }
});

/**
 * GET /api/pairing/devices/:deviceId/token
 * Validate a device's auth token and return device session info.
 * Used by device-authenticated clients (e.g., PIN login flow).
 *
 * Auth: deviceAuthMiddleware (validates the device token cookie)
 */
app.get('/api/pairing/devices/:deviceId/token', deviceAuthMiddleware, async (req, res) => {
    if (req.deviceId !== req.params.deviceId) {
        return res.status(403).json({ error: 'Device token does not match requested device' });
    }

    res.json({
        success: true,
        device_id: req.deviceId,
        restaurant_id: req.deviceRestaurantId,
        device_status: req.deviceStatus
    });
});

// Cleanup job: Delete expired pairing codes every 5 minutes
setInterval(async () => {
    try {
        await cleanupExpiredCodes();
    } catch (error) {
        console.error('Pairing cleanup job failed:', error);
    }
}, 5 * 60 * 1000);

// --- Audit Log Routes ---
app.post('/api/audit-logs', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    try {
        const { staff_id, action_type, entity_type, entity_id, details, ip_address } = req.body;

        const log = await prisma.audit_logs.create({
            data: {
                restaurant_id: req.restaurantId,
                staff_id,
                action_type,
                entity_type,
                entity_id,
                details: details ? (typeof details === 'string' ? JSON.parse(details) : details) : undefined,
                ip_address,
                created_at: new Date()
            }
        });

        res.json({ success: true, log });
    } catch (error: any) {
        console.error('Audit Log Creation Error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/audit-logs', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const restaurant_id = req.restaurantId;
    try {
        const { limit = '100', offset = '0' } = req.query;
        if (!restaurant_id) return res.status(400).json({ error: 'restaurant_id required' });

        const logs = await prisma.audit_logs.findMany({
            where: { restaurant_id },
            orderBy: { created_at: 'desc' },
            take: Number(limit),
            skip: Number(offset),
            include: {
                staff: {
                    select: {
                        id: true,
                        name: true,
                        role: true,
                        restaurant_id: true,
                        status: true
                    }
                }
            }
        });

        res.json({ success: true, logs });
    } catch (error: any) {
        console.error('Audit Log Fetch Error:', error);
        res.status(500).json({ error: error.message });
    }
});

// --- Payment Verification Endpoint (SaaS Admin) ---
/**
 * PATCH /api/saas/payments/:paymentId/verify
 * Admin endpoint to verify or reject subscription payments
 * Updates payment status and sends notification
 */
app.patch('/api/saas/payments/:paymentId/verify', authMiddleware, async (req, res) => {
    try {
        const { paymentId } = req.params;
        const { status, notes } = req.body;

        if (!['verified', 'rejected'].includes(status)) {
            return res.status(400).json({ error: 'Status must be "verified" or "rejected"' });
        }

        if (req.role !== 'SUPER_ADMIN' && req.role !== 'MANAGER') {
            return res.status(403).json({ error: 'Only admins can verify payments' });
        }

        const restaurantId = req.role === 'SUPER_ADMIN' ? (req.body.restaurant_id || req.restaurantId) : req.restaurantId;
        const restaurant = await prisma.restaurants.findUnique({
            where: { id: restaurantId },
            select: { name: true, phone: true, subscription_plan: true }
        });

        if (!restaurant) {
            return res.status(404).json({ error: 'Restaurant not found' });
        }

        console.log(`[PAYMENT] Updating payment ${paymentId} to ${status}`);

        try {
            if (status === 'verified') {
                await sendPaymentVerified({
                    name: restaurant.name,
                    phone: restaurant.phone ?? '',
                    plan: restaurant.subscription_plan || 'STANDARD'
                });
            } else if (status === 'rejected') {
                await sendPaymentRejected({
                    name: restaurant.name,
                    phone: restaurant.phone ?? '',
                    reason: notes
                });
            }
        } catch (notifyErr) {
            console.warn('[NOTIFY] Could not send payment notification:', notifyErr);
        }

        res.json({
            success: true,
            message: `Payment ${status} and notification sent`
        });
    } catch (error: any) {
        console.error('[ERROR] /api/saas/payments/:paymentId/verify:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ==========================================
// GENERIC API ENDPOINTS (Fallback)
// ==========================================

const GENERIC_API_ALLOWED_TABLES = [
    'menu_items',
    'menu_categories',
    'tables',
    'sections',
    'stations'
] as const;

const GENERIC_API_SENSITIVE_TABLES = [
    'staff',
    'audit_logs',
    'security_events',
    'payments',
    'subscription_payments',
    'license_keys',
    'fbr_sync_logs'
] as const;

const GENERIC_API_SENSITIVE_FIELDS = [
    'pin', 'hashed_pin', 'password', 'secret', 'token', 'key',
    'service_role', 'api_key', 'private_key', 'secret_key'
] as const;

app.get('/api/:table', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { table } = req.params;
    const { $limit, $order, ...filters } = req.query;

    if (GENERIC_API_SENSITIVE_TABLES.includes(table as any)) {
        return res.status(403).json({ error: `Table '${table}' is not accessible via generic API` });
    }

    if (!GENERIC_API_ALLOWED_TABLES.includes(table as any)) {
        return res.status(400).json({ error: `Table '${table}' not exposed via generic API` });
    }

    try {
        if (!((prisma as any)[table])) {
            return res.status(404).json({ error: `Table '${table}' not found in database schema` });
        }

        const where: any = { restaurant_id: req.restaurantId };

        Object.entries(filters).forEach(([key, value]) => {
            // restaurant_id is ALWAYS derived from the token, never from a
            // client-supplied query parameter. Block every operator-style variant
            // (restaurant_id[ne], restaurant_id[gte], etc.) and Prisma logical
            // operators ($or, $and, $query, $raw, $where) that could inject a
            // different tenant scope.
            if (
                key === 'restaurant_id' ||
                key.startsWith('restaurant_id') ||
                key.startsWith('$') ||
                GENERIC_API_SENSITIVE_FIELDS.includes(key as any)
            ) {
                return;
            }
            if (typeof value === 'string') {
                if (value.startsWith('neq.')) {
                    where[key] = { not: value.replace('neq.', '') };
                } else {
                    where[key] = value;
                }
            }
        });

        let orderBy: any = { created_at: 'desc' };
        if ($order && typeof $order === 'string') {
            const [field, direction] = $order.split('.');
            if (!GENERIC_API_SENSITIVE_FIELDS.some((sf) => field.toLowerCase().includes(sf.toLowerCase()))) {
                orderBy = { [field]: direction === 'desc' ? 'desc' : 'asc' };
            }
        }

        const data = await (prisma as any)[table].findMany({
            where,
            orderBy,
            take: $limit ? Math.min(Number($limit), 100) : 100
        });

        const sanitized = (data || []).map((row: any) => {
            const sanitizedRow: any = {};
            for (const [key, value] of Object.entries(row)) {
                // Strip any field whose name contains a sensitive substring
                // (password_hash, auth_token_hash, hashed_pin, api_secret, etc.)
                // not just exact matches.
                const isSensitive = GENERIC_API_SENSITIVE_FIELDS.some(
                    (field) => key.toLowerCase().includes(field.toLowerCase())
                );
                if (!isSensitive) {
                    sanitizedRow[key] = value;
                }
            }
            return sanitizedRow;
        });

        res.json(sanitized);
    } catch (error: any) {
        res.status(500).json({ 
            error: error.message || `Failed to fetch ${table}`,
            code: error.code 
        });
    }
});

// Server Initialization
const PORT = 3001;

// Graceful shutdown handler
const shutdown = async (signal: string) => {
    console.log(`[SHUTDOWN] Received ${signal}, closing server...`);

    // Stop accepting new connections
    server.close(async () => {
        console.log('[SHUTDOWN] HTTP server closed');

        // Close Socket.IO
        io.close(() => {
            console.log('[SHUTDOWN] Socket.IO closed');
        });

        // Disconnect Prisma
        await prisma.$disconnect();
        console.log('[SHUTDOWN] Prisma disconnected');

        process.exit(0);
    });

    // Force exit after 10s
    setTimeout(() => {
        console.error('[SHUTDOWN] Force exit after timeout');
        process.exit(1);
    }, 10000);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Graceful error handler — catches EADDRINUSE and prints fix instructions
server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
        console.error(`\n❌ PORT ${PORT} IS ALREADY IN USE\n`);
        console.error(`   Another server process is already running on port ${PORT}.`);
        console.error(`   Fix it with one of these commands:\n`);
        console.error(`   Option 1 — Kill & restart in one step:`);
        console.error(`     npm run server:fresh\n`);
        console.error(`   Option 2 — Kill only:`);
        console.error(`     npm run kill:3001\n`);
        console.error(`   Option 3 — Manual PowerShell kill:`);
        console.error(`     $p=(Get-NetTCPConnection -LocalPort ${PORT} -EA 0).OwningProcess; if($p){Stop-Process -Id $p -Force}\n`);
        process.exit(1);
    } else {
        throw err;
    }
});

server.listen(PORT, '0.0.0.0', async () => {
    console.log(`🚀 Server Engine Online: http://localhost:${PORT}`);
    
    logger.log({
        level: LogLevel.INFO,
        service: 'startup',
        action: 'server_started',
        metadata: {
            port: PORT,
            environment: config.NODE_ENV,
            cloud_enabled: isCloudEnabled(),
            url: `http://localhost:${PORT}`
        }
    }, true);

    // Test database connection
    try {
        const dbStart = Date.now();
        await prisma.$queryRaw`SELECT 1`;
        const dbDuration = Date.now() - dbStart;
        console.log(`✅ Database connection verified (${dbDuration}ms)`);
        
        logger.log({
            level: LogLevel.INFO,
            service: 'startup',
            action: 'database_verified',
            duration_ms: dbDuration
        });
    } catch (error: any) {
        console.error(`❌ Database connection failed: ${error.message}`);
        
        logger.log({
            level: LogLevel.CRITICAL,
            service: 'startup',
            action: 'database_connection_failed',
            error: {
                message: error.message,
                code: error.code
            }
        });
    }


    outboxReader.start();
    integrationDispatcher.start();

    // Task 05 Commit 3: background email delivery dispatcher.
    // Only starts when an email provider is configured (smtp) or in dev/test
    // (defaults to the capture adapter).
    if (shouldRunEmailDispatcher()) {
        emailDeliveryDispatcher.start();
    }

    // QR Order Bridge (Async Background Sync)
    try {
        const allRestaurants = await prisma.restaurants.findMany({
            select: { id: true }
        });
        if (allRestaurants.length > 0) {
            qrOrderBridge.start(allRestaurants.map(r => r.id));
            
            // Listen for incoming cloud orders
            qrOrderBridge.on('new_order', (localOrder) => {
                // Also register the order into AppContext state so UPDATE can merge on top of it
                io.to(`restaurant:${localOrder.restaurant_id}`).emit('db_change', {
                    table: 'orders',
                    eventType: 'INSERT',
                    data: localOrder
                });
                io.to(`restaurant:${localOrder.restaurant_id}`).emit('qr_new_order', {
                    id: localOrder.id,
                    restaurant_id: localOrder.restaurant_id,
                    table_number: localOrder.tables?.name ? Number(localOrder.tables.name) : undefined,
                    table_label: localOrder.tables?.name || null,
                    items: localOrder.order_items || localOrder.items,
                    subtotal: localOrder.total,
                    notes: localOrder.special_instructions || null,
                    customer_name: localOrder.customer_name,
                    submitted_at: localOrder.created_at,
                    sig_verified: true
                });
            });
            
            // Sync menu to cloud on startup (for each restaurant)
            for (const r of allRestaurants) {
                syncMenuToCloud(r.id).catch(console.error);
            }
        }
    } catch (bridgeErr: any) {
        console.warn('[QR BRIDGE] Could not auto-start bridge:', bridgeErr.message);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// 🟡 QR SELF-ORDERING: CASHIER APPROVAL ENDPOINTS
// ─────────────────────────────────────────────────────────────────────────────
// NOTE: GET /api/menu_items and GET /api/menu_categories are handled by the
// canonical routes above (lines ~1650, ~1753). Those routes now support both
// staff POS and PWA via the `available` alias and `?format=names` param.

/**
 * GET /api/orders/qr-status/:orderId
 * Tracks the live status of an order for the PWA
 */
/**
 * Public QR status lookup.
 *
 * Task 04-4: this is unauthenticated by design (a guest polls it with the id they
 * were given), so it is hardened rather than authenticated:
 *  - the id must be a v4 UUID, so it cannot be enumerated
 *  - ONLY `status` is returned.
 *
 * Task 06: the QR credential (slug + sig + ts) is verified and the order is
 * scoped to the resolved restaurant. A UUID from another tenant produces the
 * identical NOT_FOUND response.
 */
app.get('/api/orders/qr-status/:orderId', qrStatusLimiter, async (req, res) => {
    const { orderId } = req.params;
    if (typeof orderId !== 'string' || !UUID_PATTERN.test(orderId)) {
        return res.status(404).json({ status: 'NOT_FOUND' });
    }

    const { slug, sig, ts } = req.query;

    try {
        // Resolve tenant from the QR credential. The signature verifies
        // the table credential; we use the restaurant it resolves to
        // scope the order lookup.
        const verified = await verifyQRRequest(
            slug as string | undefined,
            undefined, // no table needed for status
            sig as string | undefined,
            ts as string | undefined
        );

        if (!verified.valid) {
            // Return NOT_FOUND (not 403) to avoid leaking tenant existence
            return res.status(404).json({ status: 'NOT_FOUND' });
        }

        const restaurantId = verified.restaurantId;

        const order = await prisma.orders.findUnique({
            where: { id: orderId, restaurant_id: restaurantId },
            select: { status: true }
        });

        // Fail closed: unknown order OR order belongs to another tenant
        if (!order) {
            return res.status(404).json({ status: 'NOT_FOUND' });
        }

        let message = '';
        if (order.status === 'PENDING_APPROVAL') message = 'Waiting for cashier approval...';
        else if (order.status === 'ACTIVE') message = 'Order approved! Kitchen is preparing...';
        else if (order.status === 'READY') message = 'Your order is ready! Please ask staff.';
        else if (order.status === 'CANCELLED') message = 'Order cancelled';
        else message = `Order status: ${order.status}`;

        res.json({ status: order.status, message });
    } catch (e: any) {
        console.error('[QR STATUS] lookup failed:', e.message);
        res.status(500).json({ status: 'UNAVAILABLE' });
    }

});
/**
 * POST /api/orders/qr
 * Public endpoint for QR order submission.
 *
 * Task 06: tenant and table are derived from a signed QR credential
 * (slug + table + sig + ts), NOT from RESTAURANT_ID env or client-supplied
 * restaurant_id. Prices are recomputed server-side — client-supplied
 * unit_price/total/subtotal are ignored.
 */
app.post('/api/orders/qr', qrOrderLimiter, async (req, res) => {
    try {
        const { slug, table, sig, ts, items, customerName } = req.body;

        // Verify the QR credential: resolves restaurant by slug, verifies
        // the HMAC signature, and validates the table belongs to that restaurant.
        const verified = await verifyQRRequest(slug, table, sig, ts);
        if (!verified.valid) {
            return res.status(403).json({ error: verified.reason });
        }

        const { restaurantId, table: resolvedTable } = verified;

        if (!items || !Array.isArray(items)) {
            return res.status(400).json({ error: 'items array is required' });
        }

        // Build IncomingQROrder with verified tenant + table.
        // Client-supplied restaurant_id, tableId, and total are deliberately
        // dropped — they are not trusted.
        const orderData: any = {
            restaurant_id: restaurantId,
            table_id: resolvedTable.tableId,
            table_number: resolvedTable.tableNumber,
            table_label: resolvedTable.tableLabel,
            sig_verified: true,
            items: items.map((i: any) => ({
                menu_item_id: i.id,
                name: i.name,
                quantity: i.quantity,
                unit_price: i.price,
            })),
            subtotal: 0, // will be recomputed by the bridge
            customer_name: customerName,
        };

        const localOrder = await qrOrderBridge.createLocalQROrder(orderData);

        // Register the order into AppContext state so the later approval UPDATE can merge correctly
        io.to(`restaurant:${restaurantId}`).emit('db_change', {
            table: 'orders',
            eventType: 'INSERT',
            data: localOrder
        });

        // Also notify the QR approval queue panel specifically
        io.to(`restaurant:${restaurantId}`).emit('qr_new_order', {
            id: localOrder.id,
            restaurant_id: localOrder.restaurant_id,
            table_number: localOrder.tables?.name ? Number(localOrder.tables.name) : undefined,
            table_label: localOrder.tables?.name || null,
            items: localOrder.order_items || localOrder.items,
            subtotal: localOrder.total,
            notes: localOrder.special_instructions || null,
            customer_name: localOrder.customer_name,
            submitted_at: localOrder.created_at,
            sig_verified: true
        });

        res.json({ success: true, orderId: localOrder.id, message: 'Order successfully created' });
    } catch (e: any) {
        console.error('[ERROR] POST /api/orders/qr:', e.message);
        res.status(500).json({ error: e.message || 'Failed to create local QR order' });
    }
});

/**
 * POST /api/orders/qr-approve
 * Cashier approves a pending QR order.
 * - If the table already has an active order, the items are MERGED into it.
 * - If not, the QR order is promoted to an ACTIVE DINE_IN order.
 * - Items are immediately set to PREPARING so they appear on the KDS.
 * Body: { qr_order_id: string, table_id?: string }
 */
app.post('/api/orders/qr-approve', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { qr_order_id, table_id } = req.body;
    if (!qr_order_id) {
        return res.status(400).json({ error: 'qr_order_id is required' });
    }

    try {
        const restaurantId = req.restaurantId;
        const staffId = req.staffId;

        const pending = await prisma.orders.findUnique({
            where: { id: qr_order_id },
            include: { order_items: true, tables: true }
        });

        if (!pending || pending.status !== 'PENDING_APPROVAL' || pending.type !== 'QR') {
            return res.status(404).json({ error: 'QR order not found or already processed.' });
        }

        // Task 06: prevent cross-tenant approve/reject.
        if (pending.restaurant_id !== restaurantId) {
            return res.status(403).json({ error: 'Order does not belong to your restaurant.' });
        }
        // 1. Resolve table_id using multiple strategies
        let resolvedTableId: string | null = table_id || pending.table_id;

        // Fallback: if still null, look up the original cloud order by ID and parse table_label
        if (!resolvedTableId) {
            try {
                const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
                const supabaseKey = process.env.SUPABASE_SERVICE_KEY;
                if (supabaseUrl && supabaseKey) {
                    const { createClient } = await import('@supabase/supabase-js');
                    const sb = createClient(supabaseUrl, supabaseKey);
                    const { data: cloudOrder } = await sb
                        .from('qr_orders_queue')
                        .select('table_label')
                        .eq('id', qr_order_id)
                        .single();

                    if (cloudOrder?.table_label) {
                        // Strategy A: raw UUID
                        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
                        if (uuidRegex.test(cloudOrder.table_label.trim())) {
                            resolvedTableId = cloudOrder.table_label.trim();
                        }
                        // Strategy B: legacy "Table ID: <uuid>"
                        if (!resolvedTableId) {
                            const match = cloudOrder.table_label.match(/Table ID:\s*([0-9a-f-]{36})/i);
                            if (match) resolvedTableId = match[1];
                        }
                        if (resolvedTableId) {
                            console.log(`[QR APPROVE] Resolved table_id from cloud label: ${resolvedTableId}`);
                        }
                    }
                }
            } catch (lookupErr: any) {
                console.warn('[QR APPROVE] Cloud table_label lookup failed:', lookupErr.message);
            }
        }

        // 2. Check if the table already has an active order (merge scenario)
        let existingActiveOrderId: string | null = null;
        if (resolvedTableId) {
            const tableRow = await prisma.tables.findUnique({ where: { id: resolvedTableId } });
            if (tableRow?.active_order_id) {
                const activeOrder = await prisma.orders.findUnique({ where: { id: tableRow.active_order_id } });
                if (activeOrder && activeOrder.status === 'ACTIVE') {
                    existingActiveOrderId = activeOrder.id;
                }
            }
        }

        let finalOrderId: string;
        let broadcastOrder: any;
        let tableUpdate: any = null;

        if (existingActiveOrderId) {
            // ── MERGE: append items into the existing active ticket ─────────
            console.log(`[QR APPROVE] 🔀 Merging QR order ${qr_order_id} into existing ticket ${existingActiveOrderId}`);

            const newItems = await Promise.all(
                pending.order_items.map(item =>
                    prisma.order_items.create({
                        data: {
                            order_id: existingActiveOrderId!,
                            menu_item_id: item.menu_item_id,
                            quantity: item.quantity,
                            unit_price: item.unit_price,
                            total_price: item.total_price,
                            item_name: item.item_name,
                            item_status: 'PREPARING',   // ↝ straight to KDS
                            special_instructions: item.special_instructions || ''
                        }
                    })
                )
            );

            const existingOrder = await prisma.orders.findUnique({ where: { id: existingActiveOrderId } });
            const mergedTotal = Number(existingOrder?.total || 0) + Number(pending.total);

            broadcastOrder = await prisma.orders.update({
                where: { id: existingActiveOrderId },
                data: { total: mergedTotal, updated_at: new Date() },
                include: { order_items: true, tables: true }
            });

            // Remove the temporary pending QR order
            await prisma.order_items.deleteMany({ where: { order_id: qr_order_id } });
            await prisma.orders.delete({ where: { id: qr_order_id } });

            finalOrderId = existingActiveOrderId;

            // Push each new item to KDS immediately
            for (const item of newItems) {
                io.to(`restaurant:${restaurantId}`).emit('db_change', {
                    table: 'order_items',
                    eventType: 'INSERT',
                    data: item
                });
            }

        } else {
            // ── NEW TICKET: promote the QR order to ACTIVE ─────────────────

            // Flip all items to PREPARING so they appear on KDS
            await prisma.order_items.updateMany({
                where: { order_id: qr_order_id },
                data: { item_status: 'PREPARING' }
            });

            // Generate order_number matching the normal dine-in format
            const ts = new Date();
            const qrOrderNumber = `ORD-${ts.getHours()}${ts.getMinutes()}${ts.getSeconds()}-${Math.random().toString(36).substring(2, 5).toUpperCase()}`;

            finalOrderId = qr_order_id;

            // Create dine_in_orders record if needed (do this FIRST so we can include it in the broadcast payload)
            if (resolvedTableId) {
                const existingDineIn = await prisma.dine_in_orders.findUnique({ where: { order_id: finalOrderId } });
                if (!existingDineIn) {
                    await prisma.dine_in_orders.create({
                        data: {
                            order_id: finalOrderId,
                            table_id: resolvedTableId,
                            guest_count: pending.customer_name ? 1 : 1,
                            waiter_id: staffId,
                            seated_at: new Date()
                        }
                    });
                }
            }

            // Mark table OCCUPIED with this order
            if (resolvedTableId) {
                tableUpdate = await prisma.tables.update({
                    where: { id: resolvedTableId },
                    data: { status: 'OCCUPIED', active_order_id: finalOrderId }
                });
            }

            // NOW update the order and fetch it WITH the new dine_in_orders relation for the broadcast
            broadcastOrder = await prisma.orders.update({
                where: { id: qr_order_id },
                data: {
                    status: 'ACTIVE',
                    type: 'DINE_IN',
                    table_id: resolvedTableId,
                    assigned_waiter_id: staffId,
                    order_number: qrOrderNumber,
                    payment_status: 'UNPAID',
                    last_action_by: staffId,
                    last_action_desc: 'QR self-order approved by cashier',
                    updated_at: new Date()
                } as any,
                include: { order_items: true, tables: true, dine_in_orders: true }
            });

            // Push all items to KDS
            for (const item of broadcastOrder.order_items) {
                io.to(`restaurant:${restaurantId}`).emit('db_change', {
                    table: 'order_items',
                    eventType: 'INSERT',
                    data: item
                });
            }
        }

        // 3. Broadcast order update to all POS screens / floor plan
        io.to(`restaurant:${restaurantId}`).emit('db_change', {
            table: 'orders',
            eventType: 'UPDATE',
            data: broadcastOrder
        });

        if (tableUpdate) {
            io.to(`restaurant:${restaurantId}`).emit('db_change', {
                table: 'tables',
                eventType: 'UPDATE',
                data: tableUpdate
            });
        }

        // 4. Notify customer's phone screen
        io.to(`restaurant:${restaurantId}`).emit('qr_order_approved', {
            qr_order_id,
            local_order_id: finalOrderId,
            table_number: broadcastOrder.tables?.name
        });

        console.log(`[QR APPROVE] ✅ Order ${finalOrderId} approved by ${staffId} (${existingActiveOrderId ? 'merged into existing ticket' : 'new ticket created'})`);
        res.json({ success: true, order_id: finalOrderId, message: `QR order approved. Order #${finalOrderId.slice(-6).toUpperCase()} is now ACTIVE.` });

    } catch (e: any) {
        console.error('[ERROR] POST /api/orders/qr-approve:', e.message);
        res.status(500).json({ error: e.message || 'Failed to approve QR order' });
    }
});

/**
 * POST /api/orders/qr-reject
 * Cashier rejects a pending QR order.
 * Body: { qr_order_id: string, reason?: string }
 */
app.post('/api/orders/qr-reject', authMiddleware, tenantAccessMiddleware, async (req, res) => {
    const { qr_order_id, reason } = req.body;
    if (!qr_order_id) {
        return res.status(400).json({ error: 'qr_order_id is required' });
    }

    try {
        const restaurantId = req.restaurantId;
        const pending = await prisma.orders.findUnique({
            where: { id: qr_order_id },
            include: { tables: true }
        });

        if (!pending || pending.status !== 'PENDING_APPROVAL' || pending.type !== 'QR') {
            return res.status(404).json({ error: 'QR order not found or already processed.' });
        }

        // Task 06: prevent cross-tenant reject.
        if (pending.restaurant_id !== restaurantId) {
            return res.status(403).json({ error: 'Order does not belong to your restaurant.' });
        }

        // Mark as CANCELLED
        await prisma.orders.update({
            where: { id: qr_order_id },
            data: {
                status: 'CANCELLED',
                cancellation_reason: reason || 'Order was declined by cashier.',
                updated_at: new Date()
            }
        });

        // Broadcast rejection so cashier UI updates everywhere
        io.to(`restaurant:${restaurantId}`).emit('qr_order_rejected', {
            qr_order_id,
            table_number: pending.tables?.name || 'Unknown',
            reason: reason || 'Order was declined by cashier.'
        });

        console.log(`[QR REJECT] ❌ Order ${qr_order_id} rejected.`);
        res.json({ success: true, message: 'QR order rejected and marked as CANCELLED.' });
    } catch (e: any) {
        console.error('[ERROR] POST /api/orders/qr-reject:', e.message);
        res.status(500).json({ error: e.message || 'Failed to reject QR order' });
    }
});

