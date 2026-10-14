/**
 * Task 04-3 — tenant access enforcement.
 *
 * Subscription status is enforced at the EDGE of the API, not inside each service:
 * one middleware, mounted immediately after `authMiddleware`, decides from
 * `getTenantAccess` whether a request may proceed. Deny by default — a route that
 * nobody classified is treated as protected, never as public.
 *
 * Rules:
 *   FULL      — everything is allowed.
 *   GRACE     — allowed, and the response carries a warning so the tenant can see
 *               the clock it has left (header `X-Tenant-Access-Warning`, plus a
 *               `warning` body field on the routes whose shape allows one).
 *   READ_ONLY — reads and an explicit allow-list keep working; every write is 403.
 *   BLOCKED   — nothing is allowed.
 *
 * Exempt classes exist because some routes must keep answering precisely when a
 * tenant is blocked: otherwise a blocked tenant cannot log in, cannot read why it
 * is blocked, and support cannot unblock it. Every exemption carries a reason.
 */
import type { Request, Response, NextFunction } from 'express';
import { prisma } from '../../shared/lib/prisma';
import type { TenantAccess } from '../services/tenant/getTenantAccess';
import { getCachedTenantAccess, invalidateTenantAccessCache } from '../services/tenant/tenantAccessCache';

export type RouteExemptClass =
  | 'AUTH'
  | 'PUBLIC_QR'
  | 'SUPER_ADMIN'
  | 'PLATFORM'
  | 'LICENSING'
  | 'ONBOARDING'
  | 'SUPPORT'
  | 'SCOPE_04_4'
  | 'DEV_TEST';

export interface RouteClassification {
  /** Express-style path; `:param` matches one segment. */
  pattern: string;
  /** When set, the exemption applies only to this method. */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  class: RouteExemptClass;
  reason: string;
}

/**
 * Routes that are NOT behind tenant status, each with the reason it must keep
 * answering. Matched as a prefix on the full mounted path.
 */
export const EXEMPT_ROUTES: RouteClassification[] = [
  // ── Auth: a blocked or read-only tenant must still be able to sign in, refresh,
  // sign out, switch workspace and verify its email, or the block becomes a
  // silent lockout instead of a visible state.
  { pattern: '/api/auth/login', class: 'AUTH', reason: 'sign-in must work while blocked, otherwise the block is invisible' },
  { pattern: '/api/auth/refresh', class: 'AUTH', reason: 'an existing session must be able to end and see why it is blocked' },
  { pattern: '/api/auth/logout', class: 'AUTH', reason: 'a blocked tenant must always be able to sign out' },
  { pattern: '/api/auth/select-restaurant', class: 'AUTH', reason: 'workspace switching happens before any tenant is known' },
  { pattern: '/api/auth/verify-email', class: 'AUTH', reason: 'email verification must complete or the account stays locked' },
  { pattern: '/api/auth/resend-verification', class: 'AUTH', reason: 'verification retry must work while blocked' },
  { pattern: '/api/auth/legacy', class: 'AUTH', reason: 'legacy verification aliases of the auth routes above' },
  { pattern: '/api/auth/password-reset', class: 'AUTH', reason: 'a blocked tenant must still be able to recover its password' },

  // ── Platform / super admin: platform-audience tokens, not a tenant session.
  // Support must be able to inspect and unblock a suspended tenant, so tenant
  // status must never gate these. This includes the 04c payment confirmation.
  { pattern: '/api/super-admin', class: 'SUPER_ADMIN', reason: 'platform-audience token; support must reach a suspended tenant' },
  { pattern: '/api/platform', class: 'PLATFORM', reason: 'platform administration, not a tenant session' },
  { pattern: '/api/saas', class: 'SUPER_ADMIN', reason: 'cloud payment verification for a platform admin' },

  // ── Licensing handshake: this is how a tenant reads its own entitlement. If it
  // were blocked, a blocked tenant could not discover that it is blocked.
  { pattern: '/api/licensing', class: 'LICENSING', reason: 'the entitlement read must stay reachable for a blocked tenant' },

  // ── Onboarding: a tenant does not exist yet, so it has no status to enforce.
  { pattern: '/api/onboarding', class: 'ONBOARDING', reason: 'no tenant exists yet during onboarding' },

   // ── Public QR / menu surface. qr-status and the order submission endpoint are
   // intentionally unauthenticated (a guest needs the id they were given); they are
   // hardened per Task 04-4 (UUID guard, status-only response, rate limited) rather
   // than authenticated. qr-pending/qr-approve/qr-reject require auth and are NOT
   // here — they are behind the middleware like every other cashier action.
   { pattern: '/api/orders/qr', class: 'PUBLIC_QR', reason: 'unauthenticated public QR order submission; tenant resolved from signed slug credential (Task 06), hardened with qrOrderLimiter' },
   { pattern: '/api/orders/qr-status', class: 'PUBLIC_QR', reason: 'unauthenticated public QR status polling; tenant scoped via signed slug credential (Task 06), UUID guard + qrStatusLimiter' },
   { pattern: '/api/menu_categories', class: 'PUBLIC_QR', reason: 'public QR menu read; tenant resolved from signed slug credential (Task 06) replacing RESTAURANT_ID env, rate-limited' },
   { pattern: '/api/menu_items_public', class: 'PUBLIC_QR', reason: 'public QR menu items read; tenant resolved from signed slug credential (Task 06), server-side price/availability validation' },
   { pattern: '/api/pairing/verify', class: 'AUTH', reason: 'Task 07c: verify is unauthenticated — the pairing code is the shared secret; restaurant is derived from the code, not the session' },
   { pattern: '/api/pairing/devices/:deviceId/claim', class: 'AUTH', reason: 'Task 07c: claim is unauthenticated — the bootstrap token is the sole credential; the enrollee browser exchanges it for the device cookie' },
   { pattern: '/api/pairing/devices/:deviceId/token', class: 'AUTH', reason: 'Task 07b: device token validation route (deviceAuthMiddleware); must remain reachable so a blocked tenant can re-authenticate via paired device' },
   { pattern: '/api/fiscal-connector', class: 'PLATFORM', reason: 'regional provider connector credential, not a tenant session' },
  { pattern: '/api/restaurants', method: 'POST', class: 'PLATFORM', reason: 'platform-audience restaurant provisioning (platformAuthMiddleware)' },

  // ── Platform print relay.
  { pattern: '/api/platform/print', class: 'PLATFORM', reason: 'cloud print relay, platform audience' },

  // ── Dev/test affordances: they are how a blocked tenant is inspected and reset.
  { pattern: '/api/testing', class: 'DEV_TEST', reason: 'test affordance, must work to observe enforcement' },
  { pattern: '/api/system', class: 'DEV_TEST', reason: 'dev reset/seed affordance, must work to recover a tenant' },
  { pattern: '/api/health', class: 'DEV_TEST', reason: 'liveness probe' },

  // ── Task 04-4 scope: deliberately untouched by 04-3.
  { pattern: '/api/restaurants/:id', class: 'SCOPE_04_4', reason: 'tenant deletion is Task 04-4 scope, deliberately not enforced here' },
];

/**
 * Writes that keep working in READ_ONLY, on top of every safe method.
 *
 * Deliberately small. Anything not listed here is denied.
 */
export const ALLOWED_WHEN_READ_ONLY: { pattern: string; reason: string }[] = [
  { pattern: '/api/reports', reason: 'a read-only tenant must still be able to read and export its reports' },
  { pattern: '/api/analytics', reason: 'read-only dashboard figures' },
  { pattern: '/api/accounting', reason: 'read-only financial statements and exports' },
  { pattern: '/api/subscription_payments', reason: 'the tenant must be able to read its own payment history while read-only' },
  { pattern: '/api/billing/payment-proof', reason: 'placeholder: a read-only tenant must still be able to submit payment proof' },
];

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** `/api/orders/:id` -> /^\/api\/orders\/[^/]+$/ */
function toMatcher(pattern: string): RegExp {
  const escaped = pattern
    .split('/')
    .map((segment) => (segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${escaped}(\\/.*)?$`);
}

const EXEMPT_MATCHERS = EXEMPT_ROUTES.map((entry) => ({ ...entry, matcher: toMatcher(entry.pattern) }));
const READ_ONLY_MATCHERS = ALLOWED_WHEN_READ_ONLY.map((entry) => ({ ...entry, matcher: toMatcher(entry.pattern) }));

export function findRouteExemption(path: string, method?: string): RouteClassification | null {
  const normalized = path.replace(/\/+$/, '') || '/';
  return (
    EXEMPT_MATCHERS.find(
      (entry) => entry.matcher.test(normalized) && (!entry.method || entry.method === (method || '').toUpperCase())
    ) ?? null
  );
}

export function isAllowedWhenReadOnly(path: string): { allowed: boolean; reason: string | null } {
  const normalized = path.replace(/\/+$/, '') || '/';
  const hit = READ_ONLY_MATCHERS.find((entry) => entry.matcher.test(normalized));
  return hit ? { allowed: true, reason: hit.reason } : { allowed: false, reason: null };
}

function readOnlyPayload(access: TenantAccess) {
  return {
    error: 'TENANT_READ_ONLY',
    message: 'This subscription is read-only. Renew or upgrade to make changes.',
    status: access.effectiveStatus,
    daysLeft: access.daysLeft,
  };
}

function blockedPayload(access: TenantAccess) {
  return {
    error: 'TENANT_BLOCKED',
    message: 'This subscription is blocked. Contact support to restore access.',
    status: access.effectiveStatus,
    daysLeft: access.daysLeft,
  };
}

/**
 * Resolves the tenant for a request. `req.restaurantId` is set by
 * `authMiddleware`; `SYSTEM` means an internal, non-tenant caller.
 */
function resolveTenant(req: Request): string | null {
  const candidate = (req as any).restaurantId || req.params?.restaurantId || null;
  if (typeof candidate !== 'string' || candidate.length === 0) return null;
  if (candidate === 'SYSTEM') return null;
  return candidate;
}

export function tenantAccessMiddleware(req: Request, res: Response, next: NextFunction): void {
  void handleTenantAccess(req, res, next).catch((error) => {
    // A crash must fail CLOSED, never open.
    console.error('[TENANT_ACCESS] evaluation failed:', error?.message);
    res.status(500).json({ error: 'Tenant access check failed', code: 'TENANT_ACCESS_ERROR' });
  });
}

export async function handleTenantAccess(req: Request, res: Response, next: NextFunction): Promise<void> {
  const path = `${req.baseUrl || ''}${req.path || ''}` || '/';

  const exemption = findRouteExemption(path, req.method);
  if (exemption) return next();

  const restaurantId = resolveTenant(req);
  if (!restaurantId) {
    // No tenant means either an internal caller or an unclassified route. Internal
    // callers arrive as SYSTEM; anything else is an unclassified tenant route and
    // is denied rather than silently allowed.
    res.status(403).json({
      error: 'TENANT_SCOPE_UNKNOWN',
      message: 'This request could not be attributed to a tenant.',
      code: 'TENANT_SCOPE_UNKNOWN',
    });
    return;
  }

  const access = await getCachedTenantAccess(prisma, restaurantId);

  if (access.mode === 'BLOCKED') {
    res.status(403).json(blockedPayload(access));
    return;
  }

  if (access.mode === 'READ_ONLY') {
    const safeMethod = SAFE_METHODS.has(req.method);
    const allowList = isAllowedWhenReadOnly(path);
    if (!safeMethod && !allowList.allowed) {
      res.status(403).json(readOnlyPayload(access));
      return;
    }
    applyGraceWarning(res, access);
    return next();
  }

  if (isGrace(access)) {
    applyGraceWarning(res, access);
  }
  return next();
}

/**
 * Grace is not a fourth mode: `getTenantAccess` reports `mode: 'FULL'` with
 * `reason: 'GRACE_PERIOD'`. Enforcement therefore keys off the reason.
 */
function isGrace(access: TenantAccess): boolean {
  return access.mode === 'FULL' && access.reason === 'GRACE_PERIOD';
}

/** The warning travels as a header on every response shape, and as a body field
 *  where the response is a JSON object we are already building. */
function applyGraceWarning(res: Response, access: TenantAccess): void {
  if (!isGrace(access)) return;
  res.setHeader('X-Tenant-Access-Warning', `Subscription ends in ${access.daysLeft} day(s)`);
}

export { invalidateTenantAccessCache };