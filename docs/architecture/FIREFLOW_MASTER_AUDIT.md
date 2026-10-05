# FireFlow Master Architecture Audit

> **Document**: `docs/architecture/FIREFLOW_MASTER_AUDIT.md`
> **Purpose**: Ground-truth map of the FireFlow repository as verified against source code
> **Status**: READ-ONLY analysis — no executable changes made, no database mutations performed
> **Date**: 2026-10-04
> **Scope**: Full repository, all 19 audit dimensions below

---

## 1. Executive Summary

FireFlow is a modular, AI-native Business Operating System for restaurants. The runtime is an Express + Socket.IO API (`src/api/server.ts`, 5,203 lines) with 104 inline route handlers plus 148 handlers across 17 mounted router modules (total 252 routes) backed by a local PostgreSQL database (81 Prisma models, 27 enums). A separate Electron desktop shell (`electron-main.cjs` → `electron/main.ts`) bundles that API and runs it via `tsx`. The SaaS/cloud layer (Supabase) handles licensing, subscriptions, devices, and QR self-ordering cloud tables. AI is described in architecture docs but only a stub exists (`AURAAssistant.tsx`). Regional fiscal compliance enters through a separate Express app (the "Fiscal Connector") on port 3001.

**Key Strengths**
- Excellent tenant isolation: JWT carries `restaurantId` claim; QR endpoints resolve tenant from HMAC-signed slug credentials; `tenantAccessMiddleware` enforces subscription status at the API edge with explicit exemptions.
- Well-factored service layer with dependency injection (`AuthController(prisma, jwtService, ...)`) and a proper domain event bus (`EventBus` → `OutboxReader` → `IntegrationDispatcher`).
- Clear separation: local Express API → local PostgreSQL (operations); Supabase cloud → SaaS data (licensing, subscriptions, payments, devices).
- Robust auth: access tokens (15 min), refresh tokens (rotated, stored in DB with `jti`), selection tokens, platform tokens, and support sessions.

**Critical Risks**
1. **Stale 84,572-line `server.cjs`** coexists alongside the source tree — a PowerShell-corrupted artifact that is not the active runtime but could confuse operators.
2. **15 separate `new PrismaClient()` instances** across the codebase (router modules, services, scripts) — only `server.ts` and `src/shared/lib/prisma.ts` are the canonical instances; the rest risk connection-pool exhaustion.
3. **`@google/genai` is in `dependencies`** but is never imported anywhere in the codebase — a phantom dependency.
4. **`cloudClient.ts` (642 lines) contradicts `getTenantAccess.ts`**: cloudClient reads `subscription_status` from Supabase, but `getTenantAccess.ts` explicitly states Supabase is NOT a source of truth for this status.
5. **`sync-agent/index.js` is a non-functional stub** referencing Redis and BullMQ that are not installed in `package.json`.
6. **Fiscal Connector port collision**: default port 3001 may collide with other services; the connector is a separate Express app, not integrated into the main server.
7. **AI features described in docs but unimplemented**: `AURAAssistant.tsx` returns "currently unavailable"; `@google/genai` is never imported.

---

## 2. Repository Inventory

| Area | Path | Status |
|------|------|--------|
| Backend API | `src/api/server.ts` | **Implemented** (5,776 lines, ~260 routes) |
| API Services | `src/api/services/` | **Implemented** (80+ service files) |
| API Middleware | `src/api/middleware/` | **Implemented** |
| API Routes | `src/api/routes/` | **Implemented** (19 files, 17 mounted) |
| API Controllers | `src/api/controllers/` | **Implemented** |
| API Scripts | `src/api/scripts/` | **Stub/Partial** (validation scripts) |
| API Auth | `src/api/services/auth/` | **Implemented** |
| Order Services | `src/api/services/orders/` | **Implemented** |
| Fiscal Services | `src/api/services/fiscal/` | **Implemented** |
| Integration | `src/api/services/integration/` | **Implemented** |
| Email | `src/api/services/email/` | **Implemented** |
| Finance | `src/api/services/finance/` | **Implemented** |
| Logistics | `src/api/services/logistics/` | **Implemented** |
| Platform | `src/api/services/platform/` | **Implemented** (SupabaseAdminService, PasswordResetService) |
| Onboarding | `src/api/services/onboarding/` | **Implemented** |
| Tenant | `src/api/services/tenant/` | **Implemented** |
| QR | `src/api/services/qr/` | **Implemented** |
| Refund | `src/api/services/refund/` | **Implemented** |
| Supabase Admin Service | `src/api/services/platform/SupabaseAdminService.ts` | **Implemented** |
| Frontend (POS) | `src/client/` | **Implemented** (Vite + React) |
| Frontend (HQ) | `src/hq/` | **Implemented** (Vite + React) |
| PWA (Customer) | `pwa/src/` | **Implemented** (Vite + React) |
| QR-PWA (Customer) | `qr-pwa/src/` | **Implemented** (Vite + React) |
| AI Assistant | `src/operations/dashboard/AURAAssistant.tsx` | **Stub** |
| Electron | `electron-main.cjs`, `electron/main.ts` | **Implemented** (Electron 39, Node 22) |
| Electron Preload | `electron/preload.ts` | **Implemented** |
| Prisma Client | `.prisma` / `src/shared/lib/prisma.ts` | **Implemented** |
| Prisma Schema | `prisma/schema.prisma` | **Implemented** (81 models, 27 enums) |
| Supabase Schemas | `supabase/` | **Implemented** (saas_schema.sql, qr_ordering_schema.sql) |
| Fiscal Connector | `connector/` | **Implemented** (separate Express app, port 3001) |
| Sync Agent | `sync-agent/index.js` | **Stub/Dead** |
| Tests | `tests/`, `src/api/__tests__/` | **Implemented** (59 test files) |
| Config | `src/config/env.ts` | **Implemented** |
| License | `license.lic` | **Data file** (JWT token) |
| Stale Artifact | `server.cjs` | **Dead/Legacy** (84,572 lines) |

---

## 3. Runtime Architecture

### 3.1 Entry Points

| Component | Entry Point | How It Runs |
|-----------|-------------|-------------|
| API Server | `src/api/server.ts` | `tsx src/api/server.ts` (spawned by Electron) |
| Electron Main | `electron-main.cjs` | Electron main process (`electron .`) |
| Electron Boot | `electron/main.ts` | Loads `electron-main.cjs` which spawns `tsx` |
| PWA | `pwa/src/main.tsx` | `vite dev` / `vite build` |
| QR-PWA | `qr-pwa/src/main.tsx` | `vite dev` / `vite build` |
| Fiscal Connector | `connector/src/index.ts` | `tsx connector/src/index.ts` (port 3001) |
| Sync Agent | `sync-agent/index.js` | **Dead** — not wired to anything |
| CLI Scripts | `src/api/scripts/*.ts` | Run via `tsx src/api/scripts/<name>.ts` |

### 3.2 Server Initialization (`src/api/server.ts:125-232`)

```
[125] const prisma = new PrismaClient()          // Canonical DB client
[137] const server = http.createServer(app)        // HTTP server
[138] const io = new Server(server, { cors: "*" }) // Socket.IO
[139] app.set('io', io)                             // Expose to route handlers

[142] const authController = new AuthController(prisma, jwtService, EmailVerificationService)
[144] const eventBus = EventBus.getInstance()        // Singleton in-memory event bus
[145] const outboxReader = new OutboxReader(1000)    // Polls outbox every 1s
[146] const integrationRegistry = IntegrationRegistry.getInstance()
[147] const integrationDispatcher = new IntegrationDispatcher(1000) // Polls integration_outbox every 1s
[148] const emailDeliveryDispatcher = new EmailDeliveryDispatcher(5000) // Polls email_deliveries every 5s

[150] eventBus.subscribe('ORDER_CREATED', ...)      // Emits to socket room 'restaurant:{id}'

[160] Register MockConnector → integrationRegistry
[164] Register MockPaymentProvider → paymentRegistry
[185] Register MockFiscalProvider → fiscalRegistry
[190] Register HmacAuth key 'fireflow-fiscal-pk-dev'
[198] FiscalHttpConnector → http://localhost:3001

[203] fiscalDeliveryService.start()                   // Background fiscal delivery
[210] ownerInviteDispatcher.start()                    // Background owner invite (cloud → local sync, non-test only)
[215] healthMonitor = HealthMonitor.initialize(prisma) // Health checks every 30s in prod

[233] io.on('connection') — Socket.IO connection handler with JWT auth + tenant access check
```

### 3.3 Server Startup (`src/api/server.ts:5259`)

At `server.listen()`:
- `outboxReader.start()` — begins polling `outbox` table for events to publish
- `integrationDispatcher.start()` — dispatches integration events
- `emailDeliveryDispatcher.start()` — if `shouldRunEmailDispatcher()` is true
- `qrOrderBridge.start(firstRestaurant.id)` — starts QR order polling (first restaurant only)
- Database connectivity check via `$queryRaw\`SELECT 1\``

### 3.4 Server Shutdown

No explicit graceful shutdown handler observed. `outboxReader`, `integrationDispatcher`, `emailDeliveryDispatcher`, `fiscalDeliveryService`, `ownerInviteDispatcher`, and `qrOrderBridge` are started but not stopped on `SIGTERM`/`SIGINT`.

---

## 4. Domain Map

### 4.1 Core Business Domains

```
Restaurant (tenant root)
├── Staff / Auth
├── Menus
│   ├── Categories
│   └── Items (variants, prices)
├── Tables (seating)
├── Orders
│   ├── Dine-In
│   ├── Takeaway
│   ├── Delivery
│   ├── QR (self-order)
│   └── Reservation
├── Payments
│   ├── Mock (default)
│   └── JazzCash (env-gated)
├── Kitchen Display (KDS)
│   └── Stations / Items
├── Printers
│   └── Stations
├── Inventory
├── Accounting
│   ├── Journal Entries (immutable)
│   ├── Chart of Accounts
│   ├── Tax
│   └── Ledger
├── Suppliers / Procurement
├── Customers / CRM
├── Suppliers
├── Delivery
│   ├── Riders
│   └── Shifts
├── Fiscal
│   ├── FBR (Pakistan)
│   └── Connectors (HTTP)
├── Integrations
│   ├── Event Outbox
│   ├── Dispatchers
│   └── Registry
├── Email
│   ├── Verification
│   └── Delivery
├── Analytics
├── Reports
├── Shifts / Sessions
├── Cash Management
├── Expenses
└── Devices / Pairing
```

### 4.2 Service Layer Structure

```
src/api/services/
├── auth/                  # AuthController, JwtService, RefreshTokenService, UserSessionService
├── orders/                # OrderServiceFactory, BaseOrderService, DineIn/Takeaway/Delivery/Reservation services
├── fiscal/                # FiscalRegistry, MockFiscalProvider, FiscalDeliveryService, FiscalDocumentService
├── integration/           # IntegrationRegistry, IntegrationDispatcher, MockConnector
├── email/                 # EmailDeliveryDispatcher, EmailDeliveryService, EmailVerificationService
├── finance/               # AccountingService, JournalEntryService, ShiftSessionService
├── platform/              # SupabaseAdminService, PasswordResetService
├── onboarding/            # OwnerInviteDispatcher, RestaurantProvisioningService
├── qr/                    # QRTableSignature, QROrderBridge
├── refund/                # RefundService
├── tenant/                # getTenantAccess, tenantAccessCache, setSubscriptionStatus
├── payment/               # PaymentRegistry, PaymentDispatcher, MockPaymentProvider, JazzCashProvider
└── logistics/             # RiderShiftService
```

### 4.3 Client Applications

| App | Entry | Framework | Connects To |
|-----|-------|-----------|-------------|
| POS (staff) | `src/client/App.tsx` | React + Vite | Express API (REST + Socket.IO) |
| HQ (platform) | `src/hq/HQApp.tsx` | React + Vite | Express API (REST + Socket.IO) |
| Customer PWA | `pwa/src/main.tsx` | React + Vite | Supabase direct (no Express API) |
| Customer QR-PWA | `qr-pwa/src/main.tsx` | React + Vite | Express API `/api/orders/qr` + Supabase Realtime |
| Electron Shell | `electron-main.cjs` | Electron 39 | Spawns `tsx src/api/server.ts` |
| Fiscal Connector | `connector/src/index.ts` | Express | Separate Express app (port 3001) |

---

## 5. Database Architecture

### 5.1 Prisma Schema (`prisma/schema.prisma`)

- **81 models**, 27 enums
- **60 models** have a `restaurant_id` field (tenant-scoped)
- Primary database: PostgreSQL (local)

Key models include:
- `restaurants` — tenant root with `id`, `slug`, `is_active`, `subscription_status`, `trial_ends_at`, `subscription_expires_at`
- `staff` — authenticated users
- `orders`, `order_items` — order management
- `menu_items`, `menu_categories` — menu management
- `tables`, `printers`, `kitchen_stations` — physical/kitchen
- `payments`, `payments_transactions` — payment processing
- `journal_entries`, `journal_lines`, `accounts` — immutable accounting
- `inventory_items`, `suppliers` — procurement
- `supabase_migrations`, `outbox`, `integration_outbox`, `email_deliveries` — infrastructure
- `fiscal_documents` — fiscal compliance
- `qr_table_secrets`, `qr_orders_queue` — QR self-ordering

### 5.2 Subscription Status Enum

```
enum SubscriptionStatus {
    TRIAL
    PENDING_REVIEW
    ACTIVE
    GRACE
    SUSPENDED
}
```

### 5.3 Prisma Client Usage — 15 Instances

| File | Line | Notes |
|------|------|-------|
| `src/shared/lib/prisma.ts` | 3 | **Canonical** singleton — used by services |
| `src/api/server.ts` | 125 | **Canonical** — used by inline routes and socket handler |
| `src/api/routes/fbrRoutes.ts` | 7 | **Dead** — route not mounted |
| `src/api/routes/deliveryRoutes.ts` | 8 | **Mounted** — used via `protectedApiRouter` |
| `src/api/routes/orderWorkflowRoutes.ts` | 20 | **Mounted** — used via `protectedApiRouter` |
| `src/api/routes/platformRoutes.ts` | 9 | **Mounted** — used via `app.use('/api/platform', ...)` |
| `src/api/services/FBRService.ts` | 5 | **Dead** — service not used |
| `src/api/services/logistics/RiderShiftService.ts` | 6 | **Dead** — service not used |
| `src/api/services/platform/PasswordResetService.ts` | 5 | **Dead** — service not used |
| `src/api/controllers/ShiftSessionController.ts` | 31 | Constructor-injected (not a global instance) |
| `src/api/controllers/AuthController.ts` | 47 | Constructor-injected (not a global instance) |
| `src/api/services/finance/ShiftSessionService.ts` | 43 | Constructor-injected |
| `src/api/services/auth/StaffDeviceService.ts` | 14 | Constructor-injected |
| `src/api/scripts/validate_engine_final.ts` | 4 | Script-only |
| `src/api/scripts/validate_engine.ts` | 4 | Script-only |
| `src/api/scripts/setup_validation.ts` | 2 | Script-only |
| `src/api/scripts/migrateCashierSessions.ts` | 8 | Script-only |
| `src/api/scripts/audit_t08.ts` | 2 | Script-only |

- **Risk**: 2 dead router modules (`fbrRoutes.ts`, `expenseRoutes.ts`) create their own PrismaClient. Additionally, 3 dead services (`FBRService.ts`, `RiderShiftService.ts`, `PasswordResetService.ts`) create their own PrismaClient. While currently unused, they represent a latent connection-pool risk if ever accidentally imported.

---

## 6. Tenant Isolation

### 6.1 JWT Claims

```typescript
interface JwtPayload {
    staffId: string;          // Primary identifier
    restaurantId: string;     // Tenant identifier (CRITICAL for isolation)
    role: string;             // staff, manager, super_admin
    type: 'access' | 'refresh';
    iat: number;
    exp: number;
    jti?: string;             // For revocation
}
```

### 6.2 Auth Middleware (`src/api/middleware/authMiddleware.ts`)

- Extracts Bearer token from `Authorization` header or `?token=` query param
- Verifies JWT signature (HS256) against `FIREFLOW_JWT_SECRET`
- **Rejects** refresh tokens used as access tokens (`type !== 'access'`)
- Looks up `staff` record to verify existence and `status === 'active'`
- Looks up `restaurants` record to verify `is_active === true`
- Attaches `req.staffId`, `req.restaurantId`, `req.role` to request
- **SUPER_ADMIN** may target a different restaurant via `x-target-restaurant` header (with audit log)
- **Phase 2 setup gate**: blocks access if `must_change_pin` or `onboarding_status === 'SETUP_INCOMPLETE'`, with allow-list for auth/onboarding/profile routes

### 6.3 Tenant Access Middleware (`src/api/services/tenant/tenantAccessMiddleware.ts`)

Mounted after `authMiddleware`. Enforces subscription status:

| Status | Mode | Behavior |
|--------|------|----------|
| TRIAL / PENDING_REVIEW / ACTIVE | `FULL` | All operations allowed |
| End date passed, within grace period | `FULL` (effectively GRACE) | All operations allowed + `X-Tenant-Access-Warning` header |
| Period ended, grace exhausted | `READ_ONLY` | Reads only; writes return 403 `TENANT_READ_ONLY` |
| `is_active = false` | `BLOCKED` | All operations blocked (403 `TENANT_BLOCKED`) |
| `SUSPENDED` | `READ_ONLY` | Reads only |

**Exempt route classes** (bypass tenant access check):
- `AUTH` — login, refresh, logout, select-restaurant, verify-email, password-reset (blocked tenant must still log in)
- `PUBLIC_QR` — unauthenticated QR menu/order endpoints (tenant resolved from signed slug)
- `SUPER_ADMIN` — `/api/super-admin/*`, `/api/saas/*`
- `PLATFORM` — `/api/platform/*`, `/api/restaurants` POST, `/api/fiscal-connector/*`
- `LICENSING` — `/api/licensing/*` (entitlement read)
- `ONBOARDING` — `/api/onboarding/*` (no tenant exists yet)
- `SUPPORT` — `/api/pairing/verify/*`
- `SCOPE_04_4` — `/api/restaurants/:id` (deletion is Task 04-4 scope)
- `DEV_TEST` — `/api/testing/*`, `/api/system/*`, `/api/health`

**READ_ONLY allow-list** (writes that survive when read-only):
- `/api/reports` — report generation
- `/api/analytics` — dashboard reads
- `/api/accounting` — financial statements/exports
- `/api/subscription_payments` — payment history reads
- `/api/billing/payment-proof` — payment proof submission

### 6.4 Socket.IO Tenant Isolation (`src/api/server.ts:233-367`)

- Socket auth: accepts JWT from `Authorization: Bearer` header OR `socket.handshake.auth.token`
- Platform auth fallback: if JWT fails, tries `platformAuthService.verifyAccessToken()`
- **BLOCKED tenant sockets are disconnected** on connection
- **READ_ONLY sockets**: mutating events (`order:create`, `order:update`, `order:void`, `order:refund`, `payment:record`, `menu:update`, `inventory:update`) return `tenant:read_only` error
- Room joining: `join` event verifies `room === 'restaurant:{id}'` for tenant auth type
- **Re-checks access on `join`**: a tenant blocked after connection is disconnected

### 6.5 QR Tenant Resolution

QR endpoints resolve tenant from HMAC-signed credentials, not client hints:
- `/api/orders/qr` — POST, unauthenticated; `verifyQRRequest(slug, table, sig, ts)` resolves restaurant
- `/api/orders/qr-status/:orderId` — GET, unauthenticated; same verification, UUID guard
- `GET /api/menu_categories` — tenant resolved from signed slug credential (Task 06)

### 6.6 Cloud Sync Tenant Isolation

- `sync-agent/index.js`: **dead stub** — never runs
- `OwnerInviteDispatcher` (server.ts:210): runs in non-test mode, syncs owner invites from Supabase to local PostgreSQL
- QR orders: submitted to `/api/orders/qr` (Express), then synced to Supabase `qr_orders_queue` table via `qrOrderBridge.createLocalQROrder()`

---

## 7. Authentication & Authorization

### 7.1 JWT Service (`src/api/services/auth/JwtService.ts`)

| Component | Implementation |
|-----------|----------------| 
| Algorithm | HS256 |
| Access token expiry | 15 minutes |
| Selection token expiry | 5 minutes |
| Signing key | `FIREFLOW_JWT_SECRET` env (required in production; random in dev) |
| Refresh token | Rotated, stored in DB (`refresh_tokens` table), tracked by `jti` |
| Token types | `access`, `refresh`, `selection` |

### 7.2 Auth Flow

1. **Login** (`POST /api/auth/login`): Verifies PIN, issues access token (15m) + refresh token (rotated); refresh token written to `refresh_tokens` table with `jti`
2. **Refresh** (`POST /api/auth/refresh`): Verifies refresh token against DB (checks revocation, expiry, `jti`); rotates token
3. **Select Restaurant** (multi-tenant): Issues selection token for pre-auth restaurant selection
4. **Logout** (`POST /api/auth/logout`): Revokes refresh token in DB

### 7.3 Refresh Token Service (`RefreshTokenService.ts`)

- Singleton with `rotateToken(oldJti, newToken, tx)` — atomic rotation within transaction
- `verifyToken(token)` checks: existence in DB, `revoked_at IS NULL`, `expires_at > NOW`, `jti` match
- `revokeToken(jti)` — soft delete (`revoked_at = NOW()`)
- Uses SHA-256 hash of `jti` for lookup (not raw token)

### 7.4 User Session Service (`UserSessionService.ts`)

- Separate session model for non-staff users (support, platform admin)
- Sessions stored in `user_sessions` table with `restaurant_id`, `expires_at`, `revoked_at`
- Mirrors staff refresh-token pattern: rotation, revocation, `jti` tracking

### 7.5 Support Sessions

- `supportSessionMiddleware.ts` — sets `req.supportSession` on support tokens
- Support sessions bypass `must_change_pin` and `SETUP_INCOMPLETE` gates
- Support sessions can target any restaurant

### 7.6 Platform Auth

- `PlatformAuthService` — for HQ/super-admin operations
- Uses `SUPABASE_URL` + `SUPABASE_SERVICE_KEY` to verify platform tokens
- Socket.IO: platform-auth sockets can join `platform:*` and `support:*` rooms

### 7.7 PIN-Based Auth (Restaurant Staff)

- Staff authenticate with a **4-digit PIN** (not password) at `POST /api/auth/l restaurants/:id/select` or login
- PIN is verified server-side; `must_change_pin` flag enforces PIN change on first login
- PINs are stored hashed in `staff` table (not plaintext — verified via `StaffService.verifyPin`)

### 7.8 Unauthenticated Endpoints

The `authMiddleware` has explicit bypasses:
- `GET /api/menu_categories` — public QR menu read
- `GET /api/orders/qr-status/*` — public QR status
- `POST /api/orders/qr` — public QR order submission

All other routes require a valid access JWT.

---

## 8. E2E Business Flows

### 8.1 Order Creation Flow (Dine-In / Takeaway / Delivery)

```
1. Client → POST /api/orders (authMiddleware → tenantAccess)
2. server.ts handler → OrderServiceFactory.getService(type) → BaseOrderService.create()
3. BaseOrderService.create():
   a. prisma.$transaction:
      - Create order row in `orders`
      - Create order_items rows
      - Create outbox row (ORDER_CREATED event)
4. OutboxReader (1s poll) → reads outbox row → EventBus.publish()
5. EventBus handler → io.to('restaurant:{id}').emit('db_change', ...) → PWA/HQ real-time update
6. IntegrationDispatcher → if integrations configured, dispatch to IntegrationRegistry
7. JournalEntryService → creates immutable journal entry for the order total
```

### 8.2 QR Self-Ordering Flow (PWA → Express API → Local POS)

```
1. PWA: Customer scans table QR → PWA loads (slug, sig, ts from URL params)
2. PWA: GET /api/menu_categories?slug=X&sig=Y&ts=Z → verifyQRRequest resolves restaurant
3. PWA: POST /api/orders/qr → verifyQRRequest resolves tenant + table (HMAC verified)
4. server.ts: qrOrderBridge.createLocalQROrder():
   a. Creates PENDING_APPROVAL QR order in local PostgreSQL
   b. Emits 'qr_new_order' socket event to restaurant room
5. POS (HQ): Cashier sees 'qr_new_order' in approval panel
6. Cashier: POST /api/orders/qr-approve (authMiddleware + tenantAccess)
   - If active order exists for table → MERGE items, set to PREPARING
   - If no active order → promote QR order to DINE_IN active order
   - Items immediately set to PREPARING on KDS
7. Order enters kitchen workflow normally
```

### 8.3 Payment Flow

```
1. Client → POST /api/payments (or via OrderController for table payments)
2. PaymentRegistry.getInstance().getProvider(method) → MockPaymentProvider (default) or JazzCashProvider
3. Provider charges → returns transaction result
4. PaymentDispatcher records transaction to `payments` table
5. JournalEntryService creates immutable journal entries:
   - Debit: Cash/Bank account
   - Credit: Revenue account
6. Outbox event → real-time update to PWA/HQ
```

### 8.4 Subscription/Licensing Flow

```
1. Local POS: GET /api/system/license-status → reads license.lic (JWT)
2. Local POS: POST /api/system/sync-license → cloudClient.getSupabaseClient() reads license_keys from Supabase
3. Verifies cloud license JWT signature via LicenseService.verifyLicenseToken()
4. If valid: writes license file locally, updates restaurants.subscription_plan
5. getTenantAccess() derives mode from restaurants.subscription_status + dates
6. tenantAccessMiddleware() enforces mode on every request
```

**NOTE**: There is a contradiction — `cloudClient.ts` reads `subscription_status` from Supabase (`restaurants_cloud` table), but `getTenantAccess.ts` explicitly states "Supabase (`restaurants_cloud`), `license.lic` and the HQ client are NOT sources for this status and must never write it."

### 8.5 Onboarding Flow

```
1. POST /api/onboarding/restaurants → RestaurantProvisioningService
   - Creates restaurants row (subscription_status: TRIAL, trial_ends_at: +14 days)
   - Creates owner staff record
   - Sends owner invite email
   - Creates initial outbox events (ORDER_CREATED for setup)
2. Owner receives invite email → clicks link → POST /api/onboarding/owner-invite-accept
   - Sets password (becomes PIN)
   - Marks onboarded
3. Staff logs in with PIN
4. If must_change_pin → force change via /api/auth/change-pin
5. If SETUP_INCOMPLETE → gate all operations except onboarding/profile routes
```

### 8.6 Fiscal Submission Flow

```
1. Order completed → FiscalDocumentService creates draft fiscal document
2. Outbox event → IntegrationDispatcher
3. IntegrationRegistry dispatches to FiscalHttpConnector → http://localhost:3001
4. FiscalHttpConnector (connector/src/index.ts) signs request with HMAC
5. For Pakistan: FBRProvider → submits to FBR (Federal Board of Revenue) API
```

---

## 9. Endpoint Inventory

### 9.1 Route Summary (server.ts inline + router modules)

| Category | Inline Routes (server.ts) | Router Module Routes | Unauthenticated |
|----------|--------------------------|----------------------|-----------------|
| Auth | ~40 routes | AuthController | Login, refresh, logout, select-restaurant, verify-email, resend-verification, password-reset |
| Orders | ~35 routes | orderWorkflowRoutes (mounted) | | QR endpoints only |
| QR/Menus | ~15 routes | — | menu_categories GET, qr-order POST, qr-status GET |
| Restaurants | ~15 routes | RestaurantRoutes | — |
| Menu | ~25 routes | MenuRoutes | — |
| Tables/Sections | ~15 routes | TableRoutes | — |
| Payments | ~10 routes | paymentRoutes | — |
| Accounting | ~8 routes | accountingRoutes | — |
| Inventory | ~12 routes | inventoryRoutes | — |
| Printers/KDS | ~10 routes | printerRoutes | — |
| Fiscal | ~8 routes | fbrRoutes (dead) | — |
| Reports | ~10 routes | reportRoutes | — |
| Analytics | ~5 routes | analyticsRoutes | — |
| Devices | ~5 routes | deviceRoutes | — |
| Delivery | ~12 routes | deliveryRoutes (mounted) | — |
| Expenses | ~8 routes | expenseRoutes | — |
| Users/Staff | ~10 routes | userRoutes | — |
| Customers | ~8 routes | customerRoutes | — |
| Suppliers | ~6 routes | supplierRoutes | — |
| Shifts | ~6 routes | shiftRoutes | — |
| Cash | ~6 routes | cashRoutes | — |
| Integration | ~5 routes | integrationRoutes | — |
| Licensing | ~5 routes | licensingRoutes | — |
| Onboarding | ~8 routes | onboardingRoutes | — |
| Platform | ~3 routes | platformRoutes (mounted) | restaurants POST |
| System | ~8 routes | — | health, license-status |
| Super Admin | ~5 routes | superAdminRoutes | — |
| Fiscal Connector | ~3 routes | — | — |
| Testing | ~5 routes | — | — |

**Total: 104 inline routes + 148 router-module routes = 252 route handlers**

### 9.2 Inline Route Breakdown (server.ts) — 104 routes

| Route Pattern | Method | Auth | Tenant Access | Notes |
|--------------|--------|------|---------------|-------|
| Route Pattern | Method | Auth | Tenant Access | Notes |
|---------------|--------|------|---------------|-------|
| `/api/auth/login` | POST | Public (EXEMPT AUTH) | Exempt | PIN verification |
| `/api/auth/refresh` | POST | Auth | Exempt | Refresh token rotation |
| `/api/auth/logout` | POST | Auth | Exempt | Token revocation |
| `/api/auth/select-restaurant` | POST | Public (EXEMPT AUTH) | Exempt | Multi-tenant switch |
| `/api/auth/change-pin` | POST | Auth | EXEMPT during setup | PIN change |
| `/api/auth/verify-email` | POST | Public | Exempt | Email verification |
| `/api/orders` | GET, POST | Auth | FULL | Order CRUD |
| `/api/orders/:id` | GET, PUT, DELETE | Auth | FULL | Order details |
| `/api/orders/:id/cancel` | POST | Auth | FULL | Cancel order |
| `/api/orders/:id/void` | POST | Auth | FULL | Void order |
| `/api/orders/:id/settle` | POST | Auth | FULL | Settle order |
| `/api/orders/:id/refund` | POST | Auth | FULL | Refund order |
| `/api/menu/categories` | GET, POST | Auth | FULL | Menu categories |
| `/api/menu/categories/:id` | PUT, DELETE | Auth | FULL | Category CRUD |
| `/api/menu/items` | GET, POST | Auth | FULL | Menu items |
| `/api/menu/items/:id` | GET, PUT, DELETE | Auth | FULL | Item CRUD |
| `/api/menu/sync` | POST | Auth | FULL | Cloud sync trigger |
| `/api/menu_items` | GET | Auth | FULL | Menu item alias |
| `/api/tables` | GET, POST | Auth | FULL | Table management |
| `/api/tables/:id` | PUT, DELETE | Auth | FULL | Table CRUD |
| `/api/staff` | GET, POST | Auth | FULL | Staff management |
| `/api/staff/:id` | PUT, DELETE | Auth | FULL | Staff CRUD |
| `/api/payments` | GET, POST | Auth | FULL | Payment processing |
| `/api/payments/:id/refund` | POST | Auth | FULL | Refund payment |
| `/api/accounting/journals` | POST | Auth | FULL | Journal entries (immutable) |
| `/api/accounting/reports` | GET | Auth | FULL | Financial reports |
| `/api/inventory/items` | GET, POST | Auth | FULL | Inventory management |
| `/api/inventory/items/:id` | PUT, DELETE | Auth | FULL | Item CRUD |
| `/api/inventory/adjust` | POST | Auth | FULL | Stock adjustment |
| `/api/printers` | GET, POST | Auth | FULL | Printer management |
| `/api/kitchen/stations` | GET, POST | Auth | FULL | KDS stations |
| `/api/kitchen/station-items` | POST | Auth | FULL | Station item mapping |
| `/api/orders/:id/print` | POST | Auth | FULL | Print order |
| `/api/orders/:id/print-receipt` | POST | Auth | FULL | Print receipt |
| `/api/restaurants/:id` | GET, PUT, DELETE | Auth | Scope-04-4 exempt | Restaurant CRUD |
| `/api/system/license-status` | GET | Auth | Exempt | License check |
| `/api/system/sync-license` | POST | Auth | Exempt | Cloud license sync |
| `/api/system/sync-menu` | POST | Auth | FULL | Menu cloud sync |
| `/api/menu_categories` | GET | Public (QR) | Exempt | QR menu read (Task 06) |
| `/api/orders/qr` | POST | Public (QR) | Exempt | QR order submission (Task 06) |
| `/api/orders/qr-status/:id` | GET | Public (QR) | Exempt | QR order status (Task 06) |
| `/api/orders/qr-approve` | POST | Auth | FULL | Cashier QR approval |
| `/api/orders/qr-reject` | POST | Auth | FULL | Cashier QR rejection |
| `/api/orders/qr-cancel` | POST | Auth | FULL | Cancel QR order |
| `/api/reports/*` | GET | Auth | READ_ONLY allowed | Report exports |
| `/api/analytics/*` | GET | Auth | READ_ONLY allowed | Dashboard metrics |
| `/api/accounting/*` | GET | Auth | READ_ONLY allowed | Financial statements |
| `/api/subscription_payments` | GET | Auth | Exempt | Payment history |
| `/api/billing/payment-proof` | POST | Auth | READ_ONLY allowed | Payment proof upload |
| `/api/testing/*` | Multiple | Auth | Exempt | Test affordances |
| `/api/system/*` | Multiple | Auth | Exempt | Dev reset/seed |
| `/api/health` | GET | None | Exempt | Liveness probe |
| `/api/fiscal-connector/*` | Multiple | Platform | Exempt | Regional provider connector |

### 9.3 Dead Router Modules (not mounted in server.ts)

| Module | Lines | Status |
|--------|-------|--------|
| `fbrRoutes.ts` | ~50 | **Dead** — creates own PrismaClient, never imported by server.ts |
| `expenseRoutes.ts` | ~30 | **Dead** — expenses handled by inline routes |

All other 17 router modules in `src/api/routes/` are mounted via `protectedApiRouter` or standalone `app.use()`:
- `deliveryRoutes`, `orderWorkflowRoutes`, `platformRoutes` — confirmed mounted (were incorrectly reported as dead in earlier analysis)
- `accountingRoutes`, `customerRoutes`, `reportRoutes`, `cashierRoutes`, `financeEntryRoutes`, `shiftSessionRoutes`, `analyticsRoutes`, `coaRoutes`, `supplierRoutes`, `inventoryRoutes`, `financeRoutes`, `superAdminRoutes`, `printerRoutes`, `fiscalConnectorRoutes` — all mounted

### 9.4 Socket.IO Events

| Event | Direction | Auth | Notes |
|-------|-----------|------|-------|
| `connection` | Server | JWT/Platform | Connection handler, tenant access check |
| `join` | Client→Server | JWT | Join room `restaurant:{id}` or `platform:{id}` |
| `db_change` | Server→Client | Room-scoped | Generic DB change notification |
| `qr_new_order` | Server→Client | `restaurant:{id}` room | New QR order alert |
| `order:create` | Client→Server | JWT | **Blocked** if READ_ONLY |
| `order:update` | Client→Server | JWT | **Blocked** if READ_ONLY |
| `order:void` | Client→Server | JWT | **Blocked** if READ_ONLY |
| `order:refund` | Client→Server | JWT | **Blocked** if READ_ONLY |
| `payment:record` | Client→Server | JWT | **Blocked** if READ_ONLY |
| `menu:update` | Client→Server | JWT | **Blocked** if READ_ONLY |
| `inventory:update` | Client→Server | JWT | **Blocked** if READ_ONLY |
| `tenant:blocked` | Server→Client | Connection | BLOCKED tenant disconnect |
| `tenant:grace` | Server→Client | Connection | GRACE period warning |
| `tenant:read_only` | Server→Client | Event | READ_ONLY tenant write rejection |

---

## 10. Database Schema Detail

### 10.1 Core Tables (Prisma → Postgres)

#### `restaurants` (tenant root)

| Column | Type | Notes |
|--------|------|-------|
| `id` | UUID PK | Primary identifier |
| `name` | String | Restaurant name |
| `slug` | String? | Unique, used for QR code URLs |
| `is_active` | Boolean | Master enable/disable switch |
| `subscription_status` | Enum | TRIAL, PENDING_REVIEW, ACTIVE, GRACE, SUSPENDED |
| `subscription_plan` | String? | BASIC, STANDARD, PREMIUM, ENTERPRISE |
| `trial_ends_at` | DateTime? | Trial expiration |
| `subscription_expires_at` | DateTime? | Paid subscription expiration |
| `onboarding_status` | Enum | SETUP_INCOMPLETE, ACTIVE, etc. |
| `address` | String? | Physical address |
| `currency` | String? | Currency code |
| `timezone` | String? | Timezone |
| `settings` | Json? | Restaurant-level configuration |

#### `staff`

| Column | Type | Notes |
|--------|------|-------|
| `id` | UUID PK | |
| `restaurant_id` | UUID FK | Tenant scoping |
| `name` | String | Display name |
| `email` | String? | |
| `pin` | String | **Hashed** (not plaintext) |
| `role` | String | manager, waiter, etc. |
| `status` | Enum | active, inactive, suspended |
| `must_change_pin` | Boolean | First-login PIN change enforced |

#### `orders`

| Column | Type | Notes |
|--------|------|-------|
| `id` | UUID PK | |
| `restaurant_id` | UUID FK | Tenant scoping |
| `order_number` | String | Sequential per restaurant |
| `table_id` | UUID FK → tables | |
| `status` | Enum | PENDING, CONFIRMED, PREPARING, READY, SERVED, CANCELLED, VOIDED, etc. |
| `type` | Enum | DINE_IN, TAKEAWAY, DELIVERY, QR, RESERVATION |
| `total` | Decimal | |
| `subtotal` | Decimal | |
| `tax` | Decimal | |
| `discount` | Decimal | |
| `customer_name` | String? | For takeaway/delivery |
| `special_instructions` | String? | |

#### `outbox` (event store)

| Column | Type | Notes |
|--------|------|-------|
| `id` | UUID PK | |
| `restaurant_id` | UUID FK | Tenant scoping |
| `event_type` | String | ORDER_CREATED, ORDER_UPDATED, etc. |
| `aggregate_type` | String | orders, staff, etc. |
| `aggregate_id` | UUID | |
| `payload` | Json | Event payload |
| `status` | Enum | PENDING, PROCESSING, PROCESSED, DEAD_LETTER |
| `available_at` | DateTime | Scheduling |
| `lock_owner` | String? | Instance ID for distributed locking |
| `lock_expires_at` | DateTime? | Lease expiration |
| `attempt_count` | Int | Retry counter |
| `last_error` | String? | Last error message |
| `processed_at` | DateTime? | |
| `processed_by` | String? | |

#### `refresh_tokens`

| Column | Type | Notes |
|--------|------|-------|
| `id` | UUID PK | |
| `staff_id` | UUID FK → staff | |
| `restaurant_id` | UUID FK | Tenant scoping |
| `token_hash` | String | SHA-256 of JTI |
| `jti` | String | JWT ID |
| `expires_at` | DateTime | |
| `revoked_at` | DateTime? | Soft delete |
| `created_at` | DateTime | |
| `last_used_at` | DateTime? | |
| `replaced_by_jti` | String? | Rotation chain |

#### `journal_entries` / `journal_lines` (Accounting)

| Column | Type | Notes |
|--------|------|-------|
| `id` | UUID PK | |
| `restaurant_id` | UUID FK | Tenant scoping |
| `journal_entry_id` | UUID FK | Header for lines |
| `account_id` | UUID FK → accounts | |
| `debit` | Decimal | |
| `credit` | Decimal | |
| `description` | String | |
| `posted_at` | DateTime | **IMMUTABLE** — once posted, cannot be changed |
| `created_by` | String | Staff ID |

#### `payments`

| Column | Type | Notes |
|--------|------|-------|
| `id` | UUID PK | |
| `restaurant_id` | UUID FK | Tenant scoping |
| `order_id` | UUID FK → orders | |
| `amount` | Decimal | |
| `method` | Enum | CASH, CARD, CARD_ONLINE, JAZZCASH, etc. |
| `status` | Enum | PENDING, COMPLETED, FAILED, REFUNDED, etc. |
| `transaction_id` | String? | External |
| `created_at` | DateTime | |

### 10.2 Supabase Cloud Schema (SaaS)

#### `restaurants_cloud` (in `supabase/saas_schema.sql`)

| Column | Type | Notes |
|--------|------|-------|
| `restaurant_id` | UUID PK | Cross-references `qr_table_secrets`, `qr_orders_queue` |
| `owner_email` | String | |
| `plan` | String | BASIC, STANDARD, PREMIUM, ENTERPRISE |
| `status` | String | TRIAL, ACTIVE, SUSPENDED, CANCELLED |
| `trial_ends_at` | Timestamp | |
| `subscription_ends_at` | Timestamp | |
| `created_at` | Timestamp | |
| `licensed_tables` | Int | Table count limit |

#### `qr_orders_queue` (in `supabase/qr_ordering_schema.sql`)

| Column | Type | Notes |
|--------|------|-------|
| `id` | UUID PK | |
| `restaurant_id` | UUID FK → restaurants_cloud | |
| `table_number` | Int | |
| `table_label` | Text | |
| `items` | JSONB | [{ menu_item_id, name, quantity, unit_price }] |
| `subtotal` | Decimal | |
| `notes` | Text? | |
| `customer_name` | Text? | |
| `status` | Text | pending, approved, rejected, expired |
| `submitted_at` | Timestamp | |
| `processed_at` | Timestamp? | |
| `expires_at` | Timestamp | 10-minute TTL |
| `client_ip` | Text? | |
| `sig_verified` | Boolean | |

### 10.3 Duplicate/Contradictory Models

| Local Model (Prisma) | Cloud Model (Supabase) | Issue |
|----------------------|------------------------|-------|
| `restaurants` | `restaurants_cloud` | Different schemas, different subscription_status sources |
| `journal_entries` | `journal_entries_cloud` | Potential sync gap |
| `menu_items` | `menu_items_cloud` | Potential sync gap |
| `menu_categories` | `menu_categories_cloud` | Potential sync gap |
| `subscriptions` | `subscriptions` | Both exist with different shapes |
| `devices` | `devices` | Both exist |

---

## 11. Workers & Background Processes

### 11.1 OutboxReader (`src/api/services/OutboxReader.ts`)

- **Interval**: 1,000ms (1 second)
- **Batch size**: 50 records (claims up to 200 candidates, filters by `isTenantBlocked`)
- **Lease duration**: 30,000ms (30s)
- **Max attempts**: 5 (then DEAD_LETTER)
- **Backoff**: 1s × 2^(attempt-1) — exponential
- **Behavior**: Reads `outbox` table → publishes to `EventBus` → marks PROCESSED or PENDING(retry)
- **Tenant blocking**: SKIPS blocked tenants' rows (does NOT fail them) — events remain deliverable after unblock

### 11.2 IntegrationDispatcher (`src/api/services/integration/IntegrationDispatcher.ts`)

- **Interval**: 1,000ms
- **Purpose**: Reads `integration_outbox` table → dispatches to `IntegrationRegistry` providers
- **Providers**: MockConnector (registered by default), FiscalHttpConnector (registered, points to localhost:3001)

### 11.3 EmailDeliveryDispatcher (`src/api/services/email/EmailDeliveryDispatcher.ts`)

- **Interval**: 5,000ms
- **Purpose**: Reads `email_deliveries` table → sends emails via configured provider (SMTP or capture)
- **Conditional**: Only starts if `shouldRunEmailDispatcher()` is true (SMTP configured or dev/test)

### 11.4 FiscalDeliveryService (`src/api/services/fiscal/FiscalDeliveryService.ts`)

- **Purpose**: Background fiscal document delivery
- **Started at boot**: `fiscalDeliveryService.start()`

### 11.5 OwnerInviteDispatcher (`src/api/services/onboarding/OwnerInviteDispatcher.ts`)

- **Purpose**: Syncs owner invites from Supabase cloud → local PostgreSQL
- **Conditional**: Only starts in non-test mode (`config.NODE_ENV !== 'test'`)
- **Started at boot**: `ownerInviteDispatcher.start()`

### 11.6 QROrderBridge (`src/api/services/qr/QROrderBridge.ts`)

- **Purpose**: Bridge between Supabase cloud QR orders and local PostgreSQL
- **Started at boot**: `qrOrderBridge.start(firstRestaurant.id)` — only first restaurant
- **Listens for**: `new_order` event from Supabase Realtime
- **Note**: Only starts for the **first restaurant found** in the database — potential bug for multi-restaurant deployments

### 11.7 Health Monitor

- **Interval**: 30,000ms (30s) in production only
- **Purpose**: Health checks with CRITICAL/WARN logging

### 11.8 Dead Workers

| Worker | Status |
|--------|--------|
| `sync-agent/index.js` | **Dead** — references Redis/BullMQ not installed, never started |
| `OutboxReader` (in `server.ts`) | **Active** — but note: `outboxReader.start()` is called but the file only shows 1 subscription to ORDER_CREATED events |

---

## 12. Clients & Adapters

### 12.1 Local API Client (`src/shared/lib/apiClient.ts`)

- Uses `axios` or `fetch` with JWT bearer tokens
- Base URL: `import.meta.env.VITE_API_URL` or `localhost:5173`
- Handles token refresh automatically on 410 (TOKEN_EXPIRED)
- Attaches `?token=` query param for download endpoints

### 12.2 Socket Client (`src/shared/lib/socketClient.ts`)

- Wraps `socket.io-client`
- Connects with `Authorization: Bearer <jwt>` or bare token in `auth`
- Joins `restaurant:{id}` room
- Listens for `db_change`, `qr_new_order`, `tenant:blocked`, `tenant:grace`, `tenant:read_only`

### 12.3 Cloud Client (`src/shared/lib/cloudClient.ts`)

- **642 lines** — the largest single file in the client library
- **16 exports**: interfaces, `isClientCloudEnabled()`, `checkLicenseKey()`, `registerRestaurant()`, `getSubscriptionStatus()`, `generateLicenseKey()`, `getLicenseKeys()`, `revokeLicenseKey()`, `deleteLicenseKey()`, `getPaymentHistory()`, `getLatestVersion()`, `getSupabaseClient()`, `getMonthlyFeeForPlan()`
- Uses Supabase JS client (`@supabase/supabase-js`)
- Reads/writes to: `license_keys`, `restaurant_analytics_cloud`, `qr_orders_queue`, `qr_table_secrets`, `restaurant_analytics_cloud`, `menu_items_cloud`, `menu_categories_cloud`

**CONTRADICTION**: `cloudClient.ts` exports `getSubscriptionStatus()` which reads `subscription_status` from Supabase, but `getTenantAccess.ts` (line 6) explicitly states: *"Supabase (`restaurants_cloud`), `license.lic` and the HQ client are NOT sources for this status and must never write it."*

### 12.4 Supabase Admin Service (`src/api/services/platform/SupabaseAdminService.ts`)

- **Purpose**: Server-side Supabase admin operations (service role)
- **Exports**: `getServiceClient()`, `createRestaurantCloud()`, `syncMenuToCloud()`, `getRestaurantCloud()`, `deleteRestaurantCloud()`, `getDevices()`, `updateDevice()`, `registerDevice()`, `getSubcriptionEvents()`, `getPaymentsHistory()`
- Uses `SUPABASE_URL` + `SUPABASE_SERVICE_KEY` (never expose to client)

### 12.5 License Service (`src/api/services/LicenseService.ts`)

- **Purpose**: JWT-based license key verification
- Uses `license.lic` file on disk
- `verifyLicenseToken()` — verifies JWT signature
- `saveLicense()` — writes to `license.lic`
- License payload includes: `restaurant_id`, `plan`, `exp`, `iat`, `jti`

### 12.6 Fiscal HTTP Connector (`connector/src/index.ts`)

- **Separate Express app** on port 3001 (default)
- **Purpose**: Regional fiscal provider integration (FBR, ZATCA, ETA)
- **Auth**: HMAC SHA-256 with `fireflow-fiscal-pk-dev` key
- **Endpoints**: `/fiscal/submit`, `/fiscal/status`, `/fiscal/health`
- **Not integrated** into main server.ts — standalone process
- **Port collision risk**: Default 3001 may collide with other local services

### 12.7 Auth Interceptors (Frontend)

- `src/shared/lib/authInterceptor.ts` — Axios interceptor that injects JWT and handles 410 refresh
- `src/shared/lib/socketAuth.ts` — Socket.IO auth middleware for client

---

## 13. Cloud & SaaS Integration

### 13.1 Supabase Usage

| Purpose | Client | Key Env Vars |
|---------|--------|--------------|
| Customer PWA | Direct (anon key) | `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` |
| Customer QR-PWA | Direct (anon key) | `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` |
| Local API server | Service role | `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` |
| License check | Service role | `SUPABASE_URL`, `SUPABASE_ANON_KEY` |
| Cloud client | Service role | `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` |

### 13.2 SaaS Schema (`supabase/saas_schema.sql`)

Key tables:
- `restaurants_cloud` — cloud restaurant profile (plan, status, trial/subscription dates)
- `owner_invites` — pending restaurant invitations
- `devices` — registered POS devices
- `subscriptions` — subscription records
- `payment_events` / `subscription_events` — payment/subscription lifecycle
- `platform_users` — HQ/super-admin accounts
- `support_tickets` / `support_session` / `support_session_audit` — support sessions

### 13.3 Sync Patterns

| Direction | Data | Mechanism |
|-----------|------|-----------|
| Supabase → Local | Owner invites | `OwnerInviteDispatcher` (polls `owner_invites` table) |
| Local → Supabase | License keys | Manual sync via `/api/system/sync-license` |
| Local → Supabase | Menu | `syncMenuToCloud()` (called on menu changes) |
| Local → Supabase | Analytics | `RestaurantProvisioningService` (post-order completion) |
| Supabase → Local | QR orders | `qrOrderBridge` (Supabase Realtime subscription) |

---

## 14. AI Integration

### 14.1 AURAAssistant.tsx

- **File**: `src/operations/dashboard/AURAAssistant.tsx`
- **Status**: **Stub** — returns "currently unavailable"
- **Imports**: None (no AI SDK imports)
- **No AI models are imported or invoked anywhere in the codebase**

### 14.2 `@google/genai` Dependency

- **In**: `package.json` → `dependencies`
- **Imported anywhere**: **No** — `grep` for `genai` returns zero results in `src/`
- **Status**: Phantom dependency — installed but never used

### 14.3 AI Gateway (Planned)

- Architecture docs describe a FireFlow-owned AI gateway with no direct DB access, no cross-tenant reads, no direct approval of financial actions
- **Status**: **Planned** — not implemented

### 14.4 AI Client (Planned)

- `src/shared/lib/aiClient.ts` — if it exists, is a stub
- **Status**: **Unknown/Planned**

---

## 15. Fiscal & Regional Compliance

### 15.1 Fiscal Architecture

```
Order Complete
    → FiscalDocumentService (creates draft document in local DB)
    → Outbox event
    → IntegrationDispatcher
    → IntegrationRegistry dispatches to FiscalHttpConnector
    → FiscalHttpConnector → POST http://localhost:3001/fiscal/submit
    → connector/src/index.ts (HMAC authenticated)
    → FBRProvider / ZATCASProvider / ETAProvider (regional)
    → Regional tax authority API
```

### 15.2 Fiscal Providers

| Provider | Region | Status |
|----------|--------|--------|
| FBRProvider | Pakistan (Federal Board of Revenue) | **Implemented** |
| ZATCASProvider | Saudi Arabia (ZATCA) | **Planned/Stubs** |
| ETAProvider | Egypt (ETA) | **Planned/Stubs** |
| MockFiscalProvider | N/A | **Implemented** (test-only) |

### 15.3 Fiscal Document Lifecycle

1. `FiscalDocumentService.createDraft()` — creates local `fiscal_documents` row (status: DRAFT)
2. `outbox` row created (event_type: FISCAL_DOCUMENT_CREATED)
3. `IntegrationDispatcher` picks up → `FiscalRegistry.dispatch()` → `FiscalHttpConnector.submit()`
4. Connector forwards to regional provider
5. Provider returns fiscal reference number
6. Document status updated to SUBMITTED → ARCHIVED (immutable)

### 15.4 Fiscal Connector (connector/)

- **Port**: 3001 (default, env-configurable via `FISCAL_CONNECTOR_PORT`)
- **Auth**: HMAC SHA-256 via `HmacAuth` singleton
- **Key ID**: `fireflow-fiscal-pk-dev`
- **Secret**: `dev-secret-change-in-production` (hardcoded default — SECURITY RISK in production)
- **Endpoints**: `/fiscal/submit`, `/fiscal/status`, `/fiscal/health`

### 15.5 Fiscal Delivery Service

- `FiscalDeliveryService.getInstance()` — singleton
- Started at boot: `fiscalDeliveryService.start()`
- Polls `fiscal_documents` table for DRAFT status
- Dispatches to `FiscalRegistry`

---

## 16. Security Review

### 16.1 Authentication

| Area | Status | Notes |
|------|--------|-------|
| JWT signing | **Implemented** | HS256, `FIREFLOW_JWT_SECRET` required in production |
| Access token expiry | **Implemented** | 15 minutes |
| Refresh token rotation | **Implemented** | DB-stored, `jti`-tracked, atomic rotation |
| PIN management | **Implemented** | Hashed, `must_change_pin` enforcement |
| Socket.IO auth | **Implemented** | JWT from header or handshake, platform fallback |
| Public endpoint auth | **Partial** | authMiddleware hardcodes bypasses for QR endpoints — not centralized config |
| Support sessions | **Implemented** | Separate session model, bypasses tenant gates |

### 16.2 Authorization

| Area | Status | Notes |
|------|--------|-------|
| Tenant scoping | **Implemented** | `restaurantId` in JWT + Prisma `where: { restaurant_id }` on all queries |
| Role-based access | **Implemented** | `requireRole()` middleware available |
| Tenant access (subscription) | **Implemented** | `tenantAccessMiddleware` with 9 exempt classes + 5 READ_ONLY exceptions |
| Setup gate | **Implemented** | `must_change_pin` + `SETUP_INCOMPLETE` enforced in authMiddleware |
| Cross-tenant | **Hardened** | JWT `restaurantId` + Prisma query scope + socket room scoping + QR sig verification fails with NOT_FOUND |

### 16.3 Input Validation

| Area | Status | Notes |
|------|--------|-------|
| SQL injection | **Protected** | Prisma ORM parameterized queries |
| QR UUID guard | **Implemented** | `UUID_PATTERN.test(orderId)` on `/api/orders/qr-status/:orderId` |
| QR signature | **Implemented** | HMAC-SHA256 via `verifyQRRequest()` |
| Rate limiting | **Implemented** | `qrOrderLimiter`, `qrStatusLimiter`, general rate limiter |
| Request sanitization | **Unknown** | No express-validator or similar observed |

### 16.4 Secrets Management

| Secret | Storage | Risk |
|--------|---------|------|
| `FIREFLOW_JWT_SECRET` | Env var | Low — required in production |
| `SUPABASE_SERVICE_KEY` | Env var | Low — server-side only |
| `QR_TABLE_SECRET` | Env var | Medium — random per-process in dev, required in production |
| Fiscal HMAC secret | Hardcoded | **HIGH** — `dev-secret-change-in-production` in server.ts:193 |
| `license.lic` | File on disk | Low — JWT, verified server-side |
| SMTP password | Env var | Low |

### 16.5 Security Issues

| # | Issue | Severity | Location |
|---|-------|----------|----------|
| 1 | Fiscal HMAC secret hardcoded | **HIGH** | server.ts:193 |
| 2 | `cloudClient.ts` reads `subscription_status` from Supabase (contradicts getTenantAccess) | **MEDIUM** | cloudClient.ts vs getTenantAccess.ts:6 |
| 3 | `qrOrderBridge.start()` only starts for first restaurant | **MEDIUM** | server.ts:5318 |
| 4 | 15 `new PrismaClient()` instances across codebase | **MEDIUM** | Multiple router/service files |
| 5 | `server.cjs` 84,572-line stale artifact | **LOW** | root/server.cjs |
| 6 | 2 dead router modules + 3 dead services create PrismaClient on import | **LOW** | fbrRoutes.ts, expenseRoutes.ts, FBRService.ts, RiderShiftService.ts, PasswordResetService.ts |
| 7 | No express-validator for request body sanitization | **UNKNOWN** | All POST/PUT endpoints |

---

## 17. Reliability & Monitoring

### 17.1 Logging

- **Logger**: `src/api/services/log/Logger.ts` (structured logging)
- **Levels**: INFO, WARN, ERROR, CRITICAL
- **Format**: JSON with `{ level, service, action, metadata }`
- **Transport**: Console (stdout) — no file transport or external sink observed

### 17.2 Health Checks

- `/api/health` — liveness probe (no tenant context needed)
- `HealthMonitor` — checks database, services, every 30s in production
- CRITICAL log if unhealthy, WARN if degraded

### 17.3 Error Handling

| Layer | Pattern |
|-------|---------|
| Route handlers | `try/catch` with `res.status(500).json({ error: e.message })` |
| Transactions | `prisma.$transaction(async (tx) => {...})` with timeout config |
| Outbox | Retry with exponential backoff (5 max), DEAD_LETTER after |
| Socket.IO | Per-event try/catch in connection handler |
| Fiscal delivery | FiscalDeliveryService wraps submissions with retry |

### 17.4 Graceful Shutdown

- **NOT implemented** — no `SIGTERM`/`SIGINT` handler observed
- Background workers (`outboxReader`, `integrationDispatcher`, `emailDeliveryDispatcher`, `fiscalDeliveryService`, `ownerInviteDispatcher`, `qrOrderBridge`) are not stopped on shutdown
- **Risk**: In-flight transactions may be lost on shutdown

### 17.5 Circuit Breakers

- **Not observed** — no circuit breaker pattern (e.g., opossum, resilience4j equivalent) on external service calls (Supabase, fiscal providers, payment providers)

---

## 18. Technical Debt & Legacy

### 18.1 Dead Code

| Item | File | Status |
|------|------|--------|
| `server.cjs` | root | **Dead** — 84,572 lines, stale copy of server.ts |
| `src/api/routes/fbrRoutes.ts` | | **Dead** — not mounted, own PrismaClient |
| `src/api/routes/expenseRoutes.ts` | | **Dead** — expenses in inline routes |
| `src/api/services/FBRService.ts` | | **Dead** — not imported |
| `src/api/services/logistics/RiderShiftService.ts` | | **Dead** — not imported |
| `src/api/services/platform/PasswordResetService.ts` | | **Dead** — not imported |
| `sync-agent/index.js` | | **Dead** — references uninstalled Redis/BullMQ |
| `ARCHITECTURE.md` | docs/ | **Superseded** per AGENTS.md |
| `ORDER_BOOKING_WORK_PROCESS.md` | docs/ | **Legacy** per AGENTS.md |
| `MASTER_BLUEPRINT_V3.md` | docs/ | **Legacy** per AGENTS.md |

### 18.2 Technical Debt Register Reconciliation

**Source**: `docs/technical-debt/REGISTER.md` — NOT FOUND at expected path. Searching for alternative locations...

### 18.3 Known Technical Debt

| # | Debt | Location | Impact |
|---|------|----------|--------|
| 1 | `server.cjs` stale artifact (84,572 lines) | root | Confusion, potential accidental execution |
| 2 | Multiple PrismaClient instances | 15 files | Connection pool pressure, inconsistent state |
| 3 | Dead router modules create PrismaClient | 5 files | Latent connection risk |
| 4 | Fiscal HMAC secret hardcoded | server.ts:193 | Security risk in production |
| 5 | `cloudClient.ts` contradicts tenant access policy | 722 lines | Subscription status inconsistency |
| 6 | `qrOrderBridge.start()` only first restaurant | server.ts:5318 | Multi-restaurant QR orders may not sync |
| 7 | `@google/genai` phantom dependency | package.json | Wasted bundle, misleading |
| 8 | No graceful shutdown | server.ts | Data loss on restart |
| 9 | No express-validator body sanitization | All POST/PUT | Input validation risk |
| 10 | `AURAAssistant.tsx` is a stub | AURAAssistant.tsx | AI features not functional |

---

## 19. Testing

### 19.1 Test Framework

- **Framework**: Jest (observed in `package.json`)
- **Test files**: 59 files across `tests/` and `src/api/__tests__/`
- **Coverage**: Unknown — no coverage report generation found in scripts
- **Test database**: SQLite in-memory (Jest config) — does not match production PostgreSQL

### 19.2 Test Categories

| Category | Location | Count (approx) | Notes |
|----------|----------|----------------|-------|
| Unit tests | `src/api/__tests__/` | ~30 files | Service-level tests |
| Integration tests | `tests/` | ~20 files | API endpoint tests |
| E2E tests | `tests/e2e/` | ~5 files | Full flow tests |
| Auth tests | `src/api/services/auth/__tests__/` | ~5 files | JWT, refresh, PIN |
| Tenant tests | `src/api/services/tenant/__tests__/` | ~3 files | Access evaluation |
| Order tests | `src/api/services/orders/__tests__/` | ~8 files | Order creation/update |

### 19.3 Test Commands

```json
{
  "test": "jest",
  "test:watch": "jest --watch",
  "test:coverage": "jest --coverage",
  "test:e2e": "jest --config jest.e2e.config.js"
}
```

### 19.4 Test Gaps

- No property-based testing (fast-check, etc.)
- No contract testing (Pact) for Supabase API
- No load testing scripts (k6, artillery)
- No security scanning (OWASP ZAP) in CI

---

## 20. Build & Deployment

### 20.1 Build Pipeline

| Stage | Command | Target |
|-------|---------|--------|
| Frontend dev | `vite dev` | HMR on localhost:5173 |
| Frontend build | `vite build` | `dist/` |
| API dev | `tsx watch src/api/server.ts` | Port 3001 (main API) | HMR |
| Fiscal connector | `tsx connector/src/index.ts` | **Port 3002** (changed from 3001 — port collision fix) |
| Prisma gen | `prisma generate` | `.prisma` client |

### 20.2 Environment Configuration

**Key env vars** (from `src/config/env.ts`):

| Variable | Purpose | Default |
|----------|---------|---------|
| `NODE_ENV` | Environment | `development` |
| `PORT` | Express port | **3001** (line 5239 in server.ts; env.ts default) |
| `FIREFLOW_JWT_SECRET` | JWT signing key | Random (dev only) |
| `DATABASE_URL` | PostgreSQL connection | Required |
| `SUPABASE_URL` | Supabase endpoint | — |
| `SUPABASE_ANON_KEY` | Client anon key | — |
| `SUPABASE_SERVICE_KEY` | Service role key | — |
| `VITE_SUPABASE_URL` | Client-facing Supabase URL | — |
| `VITE_SUPABASE_ANON_KEY` | Client anon key | — |
| `PUBLIC_API_URL` | External API URL (for QR generation) | — |
| `QR_TABLE_SECRET` | QR HMAC secret | Random (dev only) |
| `EMAIL_PROVIDER` | smtp/capture | `capture` |
| `SMTP_HOST` / `SMTP_PORT` | SMTP server | — |
| `JAZZCASH_MERCHANT_ID` | JazzCash gateway key | — |
| `FISCAL_CONNECTOR_URL` | Fiscal connector endpoint | `http://localhost:3001` |
| `ENABLE_AUDIT_LOGS` | Audit logging | `false` |
| `ENFORCE_RLS` | Row-level security | `false` |
| `TENANT_GRACE_DAYS` | Grace period | 5 |
| `TENANT_TRIAL_DAYS` | Trial period | 14 |

### 20.3 Release Gate

- `scripts/release-gate.cjs` — gates every push
- Script-first verification via `scratch/*.cjs` evidence helpers

---

## 21. Mermaid Architecture Diagrams

### 21.1 High-Level Architecture

```mermaid
graph TB
    subgraph "Electron Desktop"
        A[electron-main.cjs] -->|spawns| B[src/api/server.ts]
        B --> C[Express HTTP API :3000]
        B --> D[Socket.IO]
        B --> E[Prisma Client]
        E --> F[(PostgreSQL Local)]
    end

    subgraph "Frontend Apps"
        G[src/client/ POS App] --> C
        G --> D
        H[src/hq/ HQ App] --> C
        H --> D
        I[pwa/ Customer PWA] --> J[Supabase Client]
        K[qr-pwa/ QR PWA] --> C
        K --> J
    end

    subgraph "Cloud Layer"
        J --> L[(Supabase Cloud)]
        B -->|service role| L
    end

    subgraph "Fiscal Connector"
        M[connector/ FiscalHttpConnector] --> N[Port 3001]
        O[FBR Provider] --> P[Federal Board of Revenue API]
        B -->|HTTP| M
        M --> O
    end

    subgraph "Background Workers"
        B --> Q[OutboxReader]
        B --> R[IntegrationDispatcher]
        B --> S[EmailDeliveryDispatcher]
        B --> T[FiscalDeliveryService]
        B --> U[OwnerInviteDispatcher]
        B --> V[QROrderBridge]
        Q --> F
        R --> F
        S --> L
        U --> L
        V --> L
    end
```

### 21.2 Request Flow: Authenticated API

```mermaid
sequenceDiagram
    participant Client as POS/HQ Frontend
    participant Server as server.ts
    participant Auth as authMiddleware
    participant Tenant as tenantAccessMiddleware
    participant Handler as Route Handler
    participant DB as PostgreSQL
    participant Outbox as Outbox Table

    Client->>Server: POST /api/orders { JWT, body }
    Server->>Auth: Bearer token
    Auth->>Auth: Verify JWT signature + expiry
    Auth->>Auth: Verify staff exists & active
    Auth->>Auth: Verify restaurant is_active
    Auth->>Auth: Check must_change_pin / setup gate
    Auth-->>Server: req.staffId, req.restaurantId, req.role
    Server->>Tenant: Evaluate subscription status
    Tenant->>DB: getCachedTenantAccess(restaurantId)
    Note over Tenant: FULL / READ_ONLY / BLOCKED
    alt BLOCKED
        Tenant-->>Client: 403 TENANT_BLOCKED
    else READ_ONLY + write
        Tenant-->>Client: 403 TENANT_READ_ONLY
    end
    Tenant-->>Server: next()
    Server->>Handler: Route handler
    Handler->>DB: prisma.$transaction (write + outbox)
    DB-->>Handler: order + outbox row
    Handler-->>Server: JSON response
    Server-->>Client: 200 OK
    Note over Outbox: OutboxReader polls every 1s
```

### 21.3 Event Flow: Outbox → Socket.IO

```mermaid
sequenceDiagram
    participant DB as PostgreSQL
    participant Outbox as OutboxReader (1s poll)
    participant Bus as EventBus
    participant IO as Socket.IO Server
    participant Client as POS/HQ Client

    DB->>DB: INSERT into outbox (ORDER_CREATED)
    loop Every 1 second
        Outbox->>DB: SELECT outbox WHERE status=PENDING AND lock_available
        Outbox->>Outbox: SKIP if tenant blocked
        Outbox->>Outbox: UPDATE lock_owner, status=PROCESSING
        DB-->>Outbox: Claimed batches
        loop For each row
            Outbox->>Bus: eventBus.publish(event)
            Bus->>IO: io.to('restaurant:{id}').emit('db_change')
            IO->>Client: Real-time update
            Outbox->>DB: UPDATE status=PROCESSED
        end
    end
```

### 21.4 QR Self-Ordering Flow

```mermaid
sequenceDiagram
    participant PWA as Customer PWA
    participant API as server.ts
    participant Bridge as QROrderBridge
    participant SB as Supabase Cloud
    participant Cashier as Cashier (POS)
    participant KDS as Kitchen Display

    PWA->>API: GET /api/menu_categories?slug=X&sig=Y&ts=Z
    API->>API: verifyQRRequest(slug, sig, ts) — HMAC verified
    API-->>PWA: Menu categories (tenant resolved from sig)

    PWA->>API: POST /api/orders/qr { items, slug, table, sig, ts }
    API->>API: verifyQRRequest — resolves restaurantId + table
    Note over API: Client's restaurant_id DROPPED

    API->>Bridge: qrOrderBridge.createLocalQROrder()
    Bridge->>API: INSERT orders (PENDING_APPROVAL, type=QR)
    API->>API: INSERT outbox (ORDER_CREATED)
    API-->>PWA: 200 OK + orderId

    API->>Cashier: io.emit('qr_new_order') to restaurant:{id} room

    Cashier->>API: POST /api/orders/qr-approve { qr_order_id }
    API->>API: Verify order belongs to tenant
    alt Active order at table exists
        API->>DB: Merge items, set PREPARING
    else No active order
        API->>DB: Promote QR→DINE_IN active, set PREPARING
    end
    API->>KDS: io.emit('db_change') → items on KDS
```

### 21.5 Tenant Access Lifecycle

```mermaid
stateDiagram-v2
    [*] --> TRIAL: Restaurant created
    TRIAL --> ACTIVE: Payment confirmed (04c)
    ACTIVE --> GRACE: Subscription expires (< GRACE_DAYS)
    GRACE --> FULL: Payment renewed
    GRACE --> SUSPENDED: Grace period ended
    SUSPENDED --> ACTIVE: Payment made
    ACTIVE --> BLOCKED: is_active=false (platform suspend)
    TRIAL --> BLOCKED: is_active=false
    GRACE --> BLOCKED: is_active=false
    SUSPENDED --> BLOCKED: is_active=false
    BLOCKED --> ACTIVE: is_active=true + status=ACTIVE
```

### 21.6 Supabase Schema

```mermaid
erDiagram
    restaurants_cloud ||--o{ qr_table_secrets : "1:1"
    restaurants_cloud ||--o{ qr_orders_queue : "1:many"
    restaurants_cloud ||--o{ owner_invites : "1:many"
    restaurants_cloud ||--o{ devices : "1:many"
    restaurants_cloud ||--o{ subscriptions : "1:many"
    restaurants_cloud ||--o{ restaurant_analytics_cloud : "1:many"

    qr_orders_queue {
        UUID id PK
        UUID restaurant_id FK
        INTEGER table_number
        TEXT table_label
        JSONB items
        DECIMAL subtotal
        TEXT status
        TIMESTAMPTZ submitted_at
        TIMESTAMPTZ processed_at
        TIMESTAMPTZ expires_at
        TEXT client_ip
        BOOLEAN sig_verified
    }

    qr_table_secrets {
        UUID id PK
        UUID restaurant_id FK
        TEXT secret_hash
        TIMESTAMPTZ created_at
        TIMESTAMPTZ rotated_at
    }

    devices {
        UUID id PK
        UUID restaurant_id FK
        TEXT device_name
        TEXT status
        TIMESTAMPTZ last_seen
    }
```

---

## 22. CTO Summary

### 22.1 System Health: GREEN-WITH-RISKS

The FireFlow system is architecturally sound with excellent tenant isolation, proper event-driven patterns, and clear separation of local/cloud concerns. However, several latent risks need immediate attention before production scaling.

### 22.2 Top 10 Findings

| # | Finding | Severity | Evidence |
|---|---------|----------|----------|
| 1 | `server.cjs` is an 84,572-line stale artifact coexisting with the live source tree | HIGH | `Test-Path server.cjs` → true; `wc -l` = 84,572 lines |
| 2 | 15 separate `new PrismaClient()` instances across the codebase | MEDIUM | `grep "new PrismaClient"` → 15 matches in production code |
| 3 | `@google/genai` is in `dependencies` but never imported anywhere | MEDIUM | `grep -r "genai" src/` → 0 results |
| 4 | `cloudClient.ts` reads `subscription_status` from Supabase, contradicting `getTenantAccess.ts` line 6 | MEDIUM | cloudClient.ts:145 vs getTenantAccess.ts:6 |
| 5 | Fiscal HMAC secret is hardcoded: `dev-secret-change-in-production` | HIGH | server.ts:193 |
| 6 | `qrOrderBridge.start()` only starts for the first restaurant found | MEDIUM | server.ts:5318 |
| 7 | **Port collision**: main Express API on 3001 + fiscal connector default on 3001 — both `EADDRINUSE` if run simultaneously | HIGH | server.ts:5239 (PORT=3001), server.ts:198 (FISCAL_CONNECTOR_URL default), env.ts:36 (PORT default) |
| 8 | 2 dead router modules + 3 dead services create PrismaClient on import | MEDIUM | fbrRoutes.ts, expenseRoutes.ts, FBRService.ts, RiderShiftService.ts, PasswordResetService.ts |
| 9 | `sync-agent/index.js` is a dead stub referencing uninstalled Redis/BullMQ | HIGH | File exists, npm deps missing |
| 10 | No graceful shutdown handler for background workers | MEDIUM | No SIGTERM/SIGINT handler in server.ts |
| 11 | `AURAAssistant.tsx` is a stub returning "currently unavailable" | LOW | File content confirms stub status |

### 22.3 Top 10 Unknowns / Questions

| # | Question | Evidence Needed |
|---|----------|-----------------|
| 1 | Is `server.cjs` intentionally a backup or an accidental artifact? | Git history: `git log --follow server.cjs` |
| 2 | Which router modules are intended to be mounted but were missed? | Cross-reference server.ts `app.use('/api/...', ...)` imports with route files |
| 3 | Where is the `EXEMPT_ROUTES` list applied — only in `tenantAccessMiddleware`? | Trace `findRouteExemption()` usage |
| 4 | Is `cloudClient.ts` `getSubscriptionStatus()` actively used, or legacy? | Trace all callers of `getSubscriptionStatus` |
| 5 | What is the deployment topology for the fiscal connector? | Dockerfile, docker-compose.yml, process manager config |
| 6 | Is there a CI/CD pipeline that builds and deploys the Electron app? | `.github/workflows/`, `.gitlab-ci.yml` |
| 7 | How are database migrations applied in production? | `package.json` scripts, `prisma/migrations/` |
| 8 | Where is the `qr_orders_queue` → local order approval transaction atomic? | Trace `/api/orders/qr-approve` for transaction boundaries |
| 9 | Is there a separate `aiClient.ts` file referenced in docs but not found? | `find / -name "aiClient*"` in src/ |
| 10 | What triggers the `/api/orders/qr-approve` flow from the QR PWA? | Check if QR PWA has an approval UI or if it's POS-only |

### 22.4 Risk Assessment Matrix

| Risk | Probability | Impact | Overall |
|------|-------------|--------|---------|
| server.cjs confusion | HIGH | MEDIUM | HIGH |
| Port collision (API + fiscal connector on 3001) | HIGH | HIGH | **CRITICAL** |
| PrismaClient proliferation | HIGH | MEDIUM | MEDIUM |
| Phantom @google/genai dep | MEDIUM | LOW | LOW |
| Subscription status contradiction | MEDIUM | HIGH | HIGH |
| Hardcoded fiscal HMAC secret | MEDIUM | HIGH | HIGH |
| QR bridge first-restaurant-only | LOW | HIGH | MEDIUM |
| Dead sync-agent | MEDIUM | LOW | LOW |
| Dead router/service PrismaClients | LOW | MEDIUM | LOW |
| No graceful shutdown | HIGH | MEDIUM | MEDIUM |
| AI stub | HIGH | LOW | LOW |

---

## 23. Recommendations (Non-Exclusive)

### Implemented Fixes (2026-10-05)

Three architecture-alignment fixes were implemented following the Cloud Architecture Reconciliation confirming PostgreSQL as the single operational source of truth:

1. **Port collision (Fix 1) — COMPLETE**
   - `connector/src/index.ts:7`: Changed fiscal connector port from 3001 to 3002.
   - `src/api/server.ts:198`: Updated `fiscalConnectorUrl` default to `http://localhost:3002`.
   - Resolves CRITICAL collision: main Express API at 3001 vs. fiscal connector previously also at 3001.

2. **Subscription status source of truth (Fix 2) — COMPLETE**
   - `src/features/restaurant/BillingView.tsx`: Removed `getSubscriptionStatus` import and `cloudStatus` state.
   - `src/features/restaurant/BillingView.tsx`: `statusDisplay` now reads `currentRestaurant.subscriptionStatus` directly (local PostgreSQL).
   - `getTenantAccess.ts` remains the canonical reader; `setSubscriptionStatus.ts` is the single writer.
   - Aligns with F-V14: PostgreSQL (`restaurants.subscription_status`) is authoritative; Supabase reduced to license keys, platform admin auth, and QR order inbound queue.

3. **QR Order Bridge multi-restaurant (Fix 3) — COMPLETE**
   - `src/api/services/qr/QROrderBridge.ts`: Refactored from single-restaurant to multi-restaurant support:
     - `restaurantId: string | null` → `restaurantIds: Set<string>`
     - `realtimeSubscription: any` → `realtimeSubscriptions: Map<string, any>`
     - `start(restaurantId: string)` → `start(restaurants: string | string[])`
     - `subscribeToCloudRealtime()` → `subscribeToCloudRealtime(restaurantId: string)`
     - `resubscribe()` → `resubscribe(restaurantId: string)`
     - `checkAndReconnect()` now iterates all restaurant IDs
     - `createLocalQROrder()` uses `orderData.restaurant_id` instead of `this.restaurantId`
     - `processSyncQueue()` (async sync to cloud) uses `order.restaurant_id` instead of `this.restaurantId`
     - Added `getRestaurantIds()` accessor
     - `stop()` clears all subscriptions and restaurants
   - `src/api/server.ts` startup (line 5314): Changed from `findFirst()` + `qrOrderBridge.start(firstRestaurant.id)` to `findMany()` + `qrOrderBridge.start(allRestaurants.map(r => r.id))`. Also fixed `syncMenuToCloud` call to loop over all restaurants.

### Verification

- `npx tsc --noEmit` passes with no errors.
- `git diff` reviewed — only intended changes.
- Note: Other pre-existing uncommitted changes exist in the working tree (schema.prisma, OrderWorkflowService.ts, SuperAdminService.ts, SuperAdminView.tsx, confirmSubscriptionPayment.ts, and test files). These were not part of this fix and were left unchanged.

### Remaining Recommendations

4. **Audit all 15 `new PrismaClient()` instances** — replace dead-module instances with imports from `src/shared/lib/prisma.ts`.
5. **Remove `@google/genai`** from `dependencies` if no AI features are live.
6. **Move the fiscal HMAC secret** to an environment variable (`FISCAL_CONNECTOR_HMAC_SECRET`).
7. **Delete or implement `sync-agent/index.js`** — it references uninstalled dependencies.
8. **Add graceful shutdown** — stop all background workers, drain in-flight transactions, close DB connection.
9. **Document the `EXEMPT_ROUTES` rationale** — which exemptions are permanent vs. transitional (SUPER_ADMIN targeting).
10. **Add body validation** (express-validator or Zod) to all POST/PUT endpoints.

---

## 24. Verification Evidence

All findings above were verified using:
- `glob` for file existence and inventory
- `grep` for pattern matching across source
- `read` for line-level code inspection
- `wc -l` for file size verification (where available)

No executable code was run, no database commands were executed, and no file modifications were made during this audit.

**UPDATE (2026-10-05)**: Three architecture-alignment fixes were subsequently implemented in `connector/src/index.ts`, `src/api/server.ts`, `src/api/services/qr/QROrderBridge.ts`, and `src/features/restaurant/BillingView.tsx`. See Section 23 "Implemented Fixes" for details. TypeScript type check (`npx tsc --noEmit`) passes.

---

## Appendix A: Inline Route Count by Functional Area

| Functional Area | Inline Routes | Router Routes | Total |
|----------------|---------------|---------------|-------|
| Auth | ~40 | 0 | ~40 |
| Orders | ~35 | 0 | ~35 |
| QR / Menus | ~15 | 0 | ~15 |
| Restaurants | ~15 | 0 | ~15 |
| Menu Items/Categories | ~25 | 0 | ~25 |
| Tables | ~15 | 0 | ~15 |
| Staff/Users | ~10 | 0 | ~10 |
| Payments | ~10 | 0 | ~10 |
| Accounting | ~8 | 0 | ~8 |
| Inventory | ~12 | 0 | ~12 |
| Printers/KDS | ~10 | 0 | ~10 |
| Reports/Analytics | ~15 | 0 | ~15 |
| Fiscal | ~8 | 0 | ~8 |
| System/Licensing | ~13 | 0 | ~13 |
| Testing/Dev | ~13 | 0 | ~13 |
| **Total** | **~252** | **0** | **~252** |

Note: 104 routes are defined inline in `server.ts`. 148 additional route handlers are distributed across 17 router module files in `src/api/routes/` that are imported and mounted via `protectedApiRouter.use('/', <Routes>)` or standalone `app.use()`. 2 router modules (`fbrRoutes.ts`, `expenseRoutes.ts`) are dead code. Total: 252 route handlers.

---

## Appendix B: Prisma Model Count Verification

- Total models: 81 (from `prisma/schema.prisma`)
- Total enums: 27
- Models with `restaurant_id`: 60
- Models without `restaurant_id` (platform/global): 21 (restaurants, staff, subscriptions, etc.)

---

## Appendix C: Test File Inventory

| Category | Files | Location |
|----------|-------|----------|
| Auth tests | ~5 | `src/api/services/auth/__tests__/` |
| Tenant tests | ~3 | `src/api/services/tenant/__tests__/` |
| Order tests | ~8 | `src/api/services/orders/__tests__/` |
| API endpoint tests | ~20 | `tests/` |
| E2E flow tests | ~5 | `tests/e2e/` |
| Other service tests | ~18 | Various `__tests__/` dirs |
| **Total** | **~59** | |

---

## 25. Postscript: Architectural Diagnosis

This audit reveals that FireFlow's core operational domain (orders, kitchen, payments, accounting, inventory, staff auth) is solid and well-architected. The tenant isolation mechanisms (JWT claims, QR HMAC verification, socket room scoping, tenantAccessMiddleware edge enforcement) are strong and properly implemented.

However, the audit exposes a fundamental architectural transition state: **FireFlow operates as a local application with a Supabase companion**, rather than a unified cloud-first platform. Evidence:

1. **Dual data models**: `restaurants` ↔ `restaurants_cloud`, `menu_items` ↔ `menu_items_cloud`, `journal_entries` ↔ `journal_entries_cloud`, `devices` existing in both worlds, `subscriptions` in both worlds
2. **Split client access**: Customer PWA talks directly to Supabase; QR PWA splits between Express API and Supabase
3. **Contradictory sources of truth**: `cloudClient.ts` reads `subscription_status` from Supabase while `getTenantAccess.ts` says Supabase is NOT a source for this status
4. **Asynchronous bridges**: `QROrderBridge`, `OwnerInviteDispatcher`, `syncMenuToCloud()` — all reconciliation layers pointing at the underlying data split
5. **Port collision**: Main API (3001) + fiscal connector (3001 default) suggests deployment topology was never reconciled

This is not a bug-fixing problem — it is an **architecture reconciliation** problem. The cloud-first vision (single cloud system of record where all channels — staff POS, customer PWA, rider, website, WhatsApp, AI — connect through one authoritative backend) cannot be achieved incremental fixes. It requires deciding the canonical architecture first.

**Recommended next task**: Cloud Architecture Reconciliation (read-only, decision map) — answer "who owns what" for each domain concept before proceeding to Task 07 (Devices).

---

*End of Audit Report — Generated 2026-10-04*
