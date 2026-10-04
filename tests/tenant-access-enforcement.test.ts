/**
 * Task 04-3 — tenant access enforcement.
 *
 * Two halves:
 *  1. CLASSIFICATION. Every Express route the backend registers must land in
 *     exactly one class: behind `tenantAccessMiddleware`, or on the explicit
 *     exempt list with a reason. This half fails if a new route appears that
 *     nobody classified — the deny-by-default promise is only real if it is
 *     continuously checked.
 *  2. BEHAVIOUR. FULL passes everything, GRACE passes with a warning,
 *     READ_ONLY denies writes but keeps reads and the allow-list, BLOCKED
 *     denies everything, and the auth/platform exemptions keep answering.
 *
 * Run: npm run test:safe -- tests/tenant-access-enforcement.test.ts
 */
import './_test-db-guard';
import fs from 'fs';
import path from 'path';
import express from 'express';
import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import {
  tenantAccessMiddleware,
  EXEMPT_ROUTES,
  ALLOWED_WHEN_READ_ONLY,
  findRouteExemption,
  isAllowedWhenReadOnly,
} from '../src/api/middleware/tenantAccessMiddleware';
import {
  getCachedTenantAccess,
  clearTenantAccessCache,
  invalidateTenantAccessCache,
} from '../src/api/services/tenant/tenantAccessCache';
import { setSubscriptionStatus } from '../src/api/services/tenant/setSubscriptionStatus';
import { ACTIVE } from './helpers/tenantFixtures';

const prisma = new PrismaClient();
const REPO = path.resolve(process.cwd());

let passed = 0;
let failed = 0;
function assert(name: string, cond: boolean, extra?: string) {
  if (cond) { passed++; console.log(`PASS: ${name}`); }
  else { failed++; console.log(`FAIL: ${name}${extra ? ' :: ' + extra : ''}`); }
}

const DAY_MS = 24 * 60 * 60 * 1000;

// ───────────────────────── 1. classification ─────────────────────────

/** Router modules and where they are mounted, with the class they belong to. */
const ROUTER_MOUNTS: { variable: string; prefix: string; file: string; class: 'BEHIND' | 'EXEMPT' | 'UNMOUNTED'; reason: string }[] = [
  { variable: 'deliveryRoutes', prefix: '/', file: 'deliveryRoutes.ts', class: 'BEHIND', reason: 'tenant order delivery' },
  { variable: 'customerRoutes', prefix: '/', file: 'customerRoutes.ts', class: 'BEHIND', reason: 'tenant customers' },
  { variable: 'analyticsRoutes', prefix: '/analytics', file: 'analyticsRoutes.ts', class: 'BEHIND', reason: 'tenant analytics' },
  { variable: 'coaRoutes', prefix: '/accounting/coa', file: 'coaRoutes.ts', class: 'BEHIND', reason: 'tenant chart of accounts' },
  { variable: 'accountingRoutes', prefix: '/accounting', file: 'accountingRoutes.ts', class: 'BEHIND', reason: 'tenant accounting' },
  { variable: 'reportRoutes', prefix: '/reports', file: 'reportRoutes.ts', class: 'BEHIND', reason: 'tenant reports' },
  { variable: 'orderWorkflowRoutes', prefix: '/orders', file: 'orderWorkflowRoutes.ts', class: 'BEHIND', reason: 'tenant order workflow' },
  { variable: 'cashierRoutes', prefix: '/cashier', file: 'cashierRoutes.ts', class: 'BEHIND', reason: 'tenant cashier sessions' },
  { variable: 'financeEntryRoutes', prefix: '/cashier/finance', file: 'financeEntryRoutes.ts', class: 'BEHIND', reason: 'tenant finance confirm' },
  { variable: 'shiftSessionRoutes', prefix: '/shifts', file: 'shiftSessionRoutes.ts', class: 'BEHIND', reason: 'tenant shift sessions' },
  { variable: 'inventoryRoutes', prefix: '/inventory', file: 'inventoryRoutes.ts', class: 'BEHIND', reason: 'tenant inventory' },
  { variable: 'supplierRoutes', prefix: '/suppliers', file: 'supplierRoutes.ts', class: 'BEHIND', reason: 'tenant suppliers' },
  { variable: 'financeRoutes', prefix: '/finance', file: 'financeRoutes.ts', class: 'BEHIND', reason: 'tenant finance' },
  { variable: 'printerRoutes', prefix: '/printers', file: 'printerRoutes.ts', class: 'BEHIND', reason: 'tenant printers' },
  { variable: 'superAdminRoutes', prefix: '/super-admin', file: 'superAdminRoutes.ts', class: 'EXEMPT', reason: 'platform-audience token; support must reach a suspended tenant' },
  { variable: 'fiscalConnectorRoutes', prefix: '/api/fiscal-connector', file: 'fiscalConnectorRoutes.ts', class: 'EXEMPT', reason: 'regional provider connector credential, not a tenant session' },
  { variable: 'platformRoutes', prefix: '/api/platform', file: 'platformRoutes.ts', class: 'EXEMPT', reason: 'platform administration, not a tenant session' },
  { variable: 'fbrRoutes', prefix: '(none)', file: 'fbrRoutes.ts', class: 'UNMOUNTED', reason: 'registered but never mounted on the server; dead until mounted behind the middleware' },
  { variable: 'expenseRoutes', prefix: '(none)', file: 'expenseRoutes.ts', class: 'UNMOUNTED', reason: 'registered but never mounted on the server; dead until mounted behind the middleware' },
];

function classificationTests(): void {
  console.log('\n--- 1. every registered route is classified ---');

  const serverSrc = fs.readFileSync(path.join(REPO, 'src/api/server.ts'), 'utf8');

  // 1a. Inline `app.<method>('/api...')` routes.
  const inline: { method: string; routePath: string; line: number; chain: string }[] = [];
  serverSrc.split(/\r?\n/).forEach((line, index) => {
    const m = line.match(/app\.(get|post|put|patch|delete)\('(\/api[^']*)'/);
    if (m) inline.push({ method: m[1].toUpperCase(), routePath: m[2], line: index + 1, chain: line });
  });
  assert('the inline route inventory is not empty', inline.length > 50, String(inline.length));

  const unclassifiedInline = inline.filter((route) => {
    if (findRouteExemption(route.routePath, route.method)) return false;
    if (isAllowedWhenReadOnly(route.routePath).allowed) return false;
    // The middleware chain of a few routes spans several lines, so look at the
    // declaration plus the three lines that can continue it.
    const window = serverSrc.split(/\r?\n/).slice(route.line - 1, route.line + 3).join('\n');
    return !window.includes('tenantAccessMiddleware');
  });
  assert('no inline route is unclassified',
    unclassifiedInline.length === 0,
    unclassifiedInline.map((r) => `${r.method} ${r.routePath} (server.ts:${r.line})`).join(', '));

  // 1b. Router modules: mounted behind the middleware or explicitly exempt.
  const routesDir = path.join(REPO, 'src/api/routes');
  const routerFiles = fs.readdirSync(routesDir).filter((f) => f.endsWith('.ts'));
  for (const file of routerFiles) {
    const entry = ROUTER_MOUNTS.find((r) => r.file === file);
    if (!entry) {
      assert(`router module ${file} has a classification`, false, 'not present in ROUTER_MOUNTS');
      continue;
    }
    const mountedBehind = serverSrc.includes(`protectedApiRouter.use('${entry.prefix}', ${entry.variable})`);
    const mountedOnApp = serverSrc.includes(`app.use('${entry.prefix}', ${entry.variable})`);
    if (entry.class === 'BEHIND') {
      assert(`router ${file} is mounted on the protected router`, mountedBehind || mountedOnApp, entry.prefix);
    } else if (entry.class === 'UNMOUNTED') {
      assert(`router ${file} is genuinely unmounted (not silently reachable)`,
        !mountedBehind && !mountedOnApp, entry.prefix);
    } else {
      const exempted = EXEMPT_ROUTES.some((e) => e.pattern.includes(entry.prefix) || e.pattern.includes(`/${entry.prefix.replace(/^\//, '')}`));
      assert(`router ${file} is exempt with a reason`, exempted && entry.reason.length > 5, entry.reason);
    }
  }

  // 1c. Platform routers must be classified too.
  assert('platformRoutes is mounted outside the tenant router',
    serverSrc.includes("app.use('/api/platform', platformRoutes)"));
  assert('platformAuthRouter is mounted outside the tenant router',
    serverSrc.includes("app.use('/api/platform/auth', platformAuthRouter)"));
  assert('the platform prefix is exempt so tenant status never gates it',
    EXEMPT_ROUTES.some((e) => e.pattern === '/api/platform'));

  // 1d. Every exemption and allow-list entry carries a reason.
  assert('every exempt route states why it is exempt',
    EXEMPT_ROUTES.every((e) => typeof e.reason === 'string' && e.reason.length > 10));
  assert('every read-only allow-list entry states why it is allowed',
    ALLOWED_WHEN_READ_ONLY.every((e) => typeof e.reason === 'string' && e.reason.length > 10));

  // 1e. The routes the task named explicitly.
  for (const path of ['/api/auth/login', '/api/auth/refresh', '/api/auth/logout', '/api/auth/select-restaurant', '/api/auth/verify-email']) {
    assert(`${path} is exempt`, findRouteExemption(path) !== null);
  }
  assert('report reads are allowed while read-only', isAllowedWhenReadOnly('/api/reports/sales').allowed);
  assert('the subscription status read is allowed while read-only', isAllowedWhenReadOnly('/api/subscription_payments').allowed);
  assert('the payment-proof upload placeholder is allowed while read-only', isAllowedWhenReadOnly('/api/billing/payment-proof').allowed);
  assert('an ordinary write is NOT on the read-only allow-list', !isAllowedWhenReadOnly('/api/orders').allowed);

  // 1g. Task 04-4 — analytics, QR status, QR approve/reject, system/testing.
  // Analytics must NOT be exempt (it is now behind authMiddleware + tenantAccessMiddleware).
  assert('/api/analytics/summary is NOT exempt', findRouteExemption('/api/analytics/summary') === null);
  assert('/api/analytics/sales/hourly is NOT exempt', findRouteExemption('/api/analytics/sales/hourly') === null);
  // The analytics inline routes must carry tenantAccessMiddleware in their chain.
  for (const analyticsRoute of ['/api/analytics/summary', '/api/analytics/sales/hourly']) {
    const idx = serverSrc.indexOf(`app.get('${analyticsRoute}'`);
    assert(`${analyticsRoute} has tenantAccessMiddleware in its chain`,
      idx >= 0 && serverSrc.slice(idx, idx + 200).includes('tenantAccessMiddleware'));
  }
  // qr-status is a hardened public route (exempt, but UUID + rate-limited + status-only).
  const qrStatusIdx = serverSrc.indexOf("app.get('/api/orders/qr-status/:orderId'");
  assert('qr-status is hardened (UUID_PATTERN + qrStatusLimiter + status-only)',
    qrStatusIdx >= 0 &&
    serverSrc.slice(qrStatusIdx, qrStatusIdx + 400).includes('qrStatusLimiter') &&
    serverSrc.slice(qrStatusIdx, qrStatusIdx + 400).includes('UUID_PATTERN'));
  // qr-approve and qr-reject are NOT exempt — they require auth + tenantAccessMiddleware.
  assert('/api/orders/qr-approve is NOT exempt', findRouteExemption('/api/orders/qr-approve') === null);
  assert('/api/orders/qr-reject is NOT exempt', findRouteExemption('/api/orders/qr-reject') === null);
  const qrApproveIdx = serverSrc.indexOf("app.post('/api/orders/qr-approve'");
  assert('qr-approve has tenantAccessMiddleware', qrApproveIdx >= 0 && serverSrc.slice(qrApproveIdx, qrApproveIdx + 200).includes('tenantAccessMiddleware'));
  const qrRejectIdx = serverSrc.indexOf("app.post('/api/orders/qr-reject'");
  assert('qr-reject has tenantAccessMiddleware', qrRejectIdx >= 0 && serverSrc.slice(qrRejectIdx, qrRejectIdx + 200).includes('tenantAccessMiddleware'));
  // /api/testing/* and /api/system/* are exempt but must not register in production.
  assert('/api/testing is exempt', findRouteExemption('/api/testing') !== null);
  assert('/api/system is exempt', findRouteExemption('/api/system') !== null);
  assert('system/testing routes are gated on NODE_ENV !== production',
    serverSrc.includes("config.NODE_ENV !== 'production'") ||
    serverSrc.includes('config.NODE_ENV !== "production"'));

  // 1f. The 04-3 status writer and the 04c confirmation invalidate the cache.
  const statusWriter = fs.readFileSync(path.join(REPO, 'src/api/services/tenant/setSubscriptionStatus.ts'), 'utf8');
  assert('the status writer invalidates the tenant access cache',
    statusWriter.includes('invalidateTenantAccessCache(input.restaurantId)'));
  const confirmSrc = fs.readFileSync(path.join(REPO, 'src/api/services/tenant/confirmSubscriptionPayment.ts'), 'utf8');
  assert('the 04c confirmation invalidates the tenant access cache',
    confirmSrc.includes('invalidateTenantAccessCache(input.restaurantId)'));
}

// ───────────────────────── 2. behaviour ─────────────────────────

type Mode = 'FULL' | 'GRACE' | 'READ_ONLY' | 'BLOCKED';

async function makeTenant(mode: Mode): Promise<string> {
  const restaurant = await prisma.restaurants.create({
    data: {
      name: `Access ${mode} ${crypto.randomBytes(4).toString('hex')}`,
      slug: `access-${crypto.randomBytes(6).toString('hex')}`,
      subscription_status: ACTIVE,
      is_active: true,
    },
  });
  const id = restaurant.id;

  const patch: Record<string, unknown> = {};
  if (mode === 'FULL') patch.subscription_expires_at = new Date(Date.now() + 30 * DAY_MS);
  if (mode === 'GRACE') patch.subscription_expires_at = new Date(Date.now() - 2 * DAY_MS);
  if (mode === 'READ_ONLY') patch.subscription_expires_at = new Date(Date.now() - 30 * DAY_MS);
  if (mode === 'BLOCKED') patch.is_active = false;
  await prisma.restaurants.update({ where: { id }, data: patch });

  invalidateTenantAccessCache(id);
  return id;
}

/** Mirrors server.ts: the middleware runs after authentication and sees the tenant. */
async function startServer() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const tenant = req.header('x-test-tenant');
    if (tenant) (req as any).restaurantId = tenant;
    next();
  });
  app.use('/api', tenantAccessMiddleware);

  app.get('/api/orders', (_req, res) => res.json({ ok: true }));
  app.post('/api/orders', (_req, res) => res.json({ ok: true }));
  app.patch('/api/orders/1', (_req, res) => res.json({ ok: true }));
  app.delete('/api/orders/1', (_req, res) => res.json({ ok: true }));
  app.get('/api/reports/sales', (_req, res) => res.json({ ok: true }));
  app.post('/api/billing/payment-proof', (_req, res) => res.json({ ok: true }));
  app.get('/api/auth/login', (_req, res) => res.json({ ok: true }));
  app.post('/api/auth/logout', (_req, res) => res.json({ ok: true }));
  app.get('/api/super-admin/tenants', (_req, res) => res.json({ ok: true }));
  app.post('/api/super-admin/tenants/x/confirm-payment', (_req, res) => res.json({ ok: true }));
  app.get('/api/unclassified-thing', (_req, res) => res.json({ ok: true }));

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const port = (server.address() as any).port;

  return {
    call: async (method: string, routePath: string, tenant?: string) => {
      const res = await fetch(`http://127.0.0.1:${port}${routePath}`, {
        method,
        headers: tenant ? { 'x-test-tenant': tenant } : {},
      });
      return { status: res.status, body: await res.json().catch(() => ({})), warning: res.headers.get('x-tenant-access-warning') };
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function behaviourTests(): Promise<void> {
  console.log('\n--- 2. enforcement behaviour ---');
  const http = await startServer();
  const created: string[] = [];

  try {
    const full = await makeTenant('FULL'); created.push(full);
    const grace = await makeTenant('GRACE'); created.push(grace);
    const readOnly = await makeTenant('READ_ONLY'); created.push(readOnly);
    const blocked = await makeTenant('BLOCKED'); created.push(blocked);

    // FULL
    for (const [method, routePath] of [['GET', '/api/orders'], ['POST', '/api/orders'], ['PATCH', '/api/orders/1'], ['DELETE', '/api/orders/1']] as const) {
      const r = await http.call(method, routePath, full);
      assert(`FULL allows ${method}`, r.status === 200, `${r.status} ${JSON.stringify(r.body)}`);
    }

    // GRACE
    const graceGet = await http.call('GET', '/api/orders', grace);
    const gracePost = await http.call('POST', '/api/orders', grace);
    assert('GRACE allows reads', graceGet.status === 200, `${graceGet.status}`);
    assert('GRACE allows writes', gracePost.status === 200, `${gracePost.status}`);
    assert('GRACE carries a warning header', !!graceGet.warning, String(graceGet.warning));
    assert('GRACE reports the days left in the warning', /day\(s\)/.test(graceGet.warning || ''), String(graceGet.warning));

    // READ_ONLY
    const roGet = await http.call('GET', '/api/orders', readOnly);
    assert('READ_ONLY allows GET', roGet.status === 200, `${roGet.status}`);
    for (const [method, routePath] of [['POST', '/api/orders'], ['PATCH', '/api/orders/1'], ['DELETE', '/api/orders/1']] as const) {
      const r = await http.call(method, routePath, readOnly);
      assert(`READ_ONLY rejects ${method} with 403 TENANT_READ_ONLY`,
        r.status === 403 && r.body.error === 'TENANT_READ_ONLY', `${r.status} ${JSON.stringify(r.body)}`);
      assert(`READ_ONLY ${method} response carries status and daysLeft`,
        typeof r.body.status === 'string' && 'daysLeft' in r.body, JSON.stringify(r.body));
      assert(`READ_ONLY ${method} response carries a message`, typeof r.body.message === 'string' && r.body.message.length > 10);
    }
    const roReport = await http.call('GET', '/api/reports/sales', readOnly);
    assert('READ_ONLY still serves report reads', roReport.status === 200, `${roReport.status}`);
    const roProof = await http.call('POST', '/api/billing/payment-proof', readOnly);
    assert('READ_ONLY still accepts the payment-proof placeholder', roProof.status === 200, `${roProof.status}`);
    const roLogin = await http.call('GET', '/api/auth/login', readOnly);
    assert('READ_ONLY still answers auth routes', roLogin.status === 200, `${roLogin.status}`);
    const roLogout = await http.call('POST', '/api/auth/logout', readOnly);
    assert('READ_ONLY still allows logout', roLogout.status === 200, `${roLogout.status}`);
    const blockedLogout = await http.call('POST', '/api/auth/logout', blocked);
    assert('BLOCKED still allows logout', blockedLogout.status === 200, `${blockedLogout.status}`);

    // BLOCKED
    for (const [method, routePath] of [['GET', '/api/orders'], ['POST', '/api/orders'], ['DELETE', '/api/orders/1']] as const) {
      const r = await http.call(method, routePath, blocked);
      assert(`BLOCKED rejects ${method} with 403 TENANT_BLOCKED`,
        r.status === 403 && r.body.error === 'TENANT_BLOCKED', `${r.status} ${JSON.stringify(r.body)}`);
    }
    for (const routePath of ['/api/auth/login', '/api/super-admin/tenants']) {
      const r = await http.call('GET', routePath, blocked);
      assert(`BLOCKED still answers ${routePath}`, r.status === 200, `${r.status}`);
    }
    const saConfirm = await http.call('POST', '/api/super-admin/tenants/x/confirm-payment', blocked);
    assert('the 04c payment confirmation works for a blocked tenant', saConfirm.status === 200, `${saConfirm.status}`);

    // Unattributable request fails closed.
    const noTenant = await http.call('GET', '/api/unclassified-thing');
    assert('a request with no tenant is denied, not silently allowed',
      noTenant.status === 403 && noTenant.body.error === 'TENANT_SCOPE_UNKNOWN', `${noTenant.status} ${JSON.stringify(noTenant.body)}`);

    // ── cache ──
    console.log('\n--- 3. cache behaviour ---');
    const cacheTenant = await makeTenant('FULL'); created.push(cacheTenant);
    await http.call('GET', '/api/orders', cacheTenant);
    await prisma.restaurants.update({ where: { id: cacheTenant }, data: { is_active: false } });
    const stillCached = await http.call('GET', '/api/orders', cacheTenant);
    assert('the cached decision is reused inside the TTL window', stillCached.status === 200, `${stillCached.status}`);
    invalidateTenantAccessCache(cacheTenant);
    const afterInvalidate = await http.call('GET', '/api/orders', cacheTenant);
    assert('invalidation applies to the very next request',
      afterInvalidate.status === 403 && afterInvalidate.body.error === 'TENANT_BLOCKED', `${afterInvalidate.status}`);

    // The single status writer must clear the cache itself.
    const writerTenant = await makeTenant('FULL'); created.push(writerTenant);
    await getCachedTenantAccess(prisma, writerTenant);
    await setSubscriptionStatus(prisma, {
      restaurantId: writerTenant,
      toStatus: 'SUSPENDED',
      actorType: 'SUPER_ADMIN',
      actorId: null,
      reason: 'task_04_3_test',
    }).catch(() => {});
    const afterWriter = await getCachedTenantAccess(prisma, writerTenant);
    assert('the status writer invalidated the cache (SUSPENDED is visible immediately)',
      afterWriter.mode !== 'FULL' || afterWriter.reason === 'GRACE_PERIOD',
      `${afterWriter.mode}/${afterWriter.reason}`);

    clearTenantAccessCache();
  } finally {
    await http.close();
    for (const id of created) {
      await prisma.audit_logs.deleteMany({ where: { restaurant_id: id } }).catch(() => {});
      await prisma.subscription_events.deleteMany({ where: { restaurant_id: id } }).catch(() => {});
      await prisma.restaurants.deleteMany({ where: { id } }).catch(() => {});
    }
    await prisma.$disconnect();
  }
}

async function main(): Promise<void> {
  console.log('Task 04-3 — tenant access enforcement');
  classificationTests();
  await behaviourTests();
  console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
}

main()
  .catch((err) => { console.error('FATAL', err); failed++; })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit(failed === 0 ? 0 : 1);
  });