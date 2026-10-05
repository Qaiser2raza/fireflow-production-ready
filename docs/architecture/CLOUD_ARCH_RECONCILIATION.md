# FireFlow Cloud Architecture Reconciliation

> **Document**: `docs/architecture/CLOUD_ARCH_RECONCILIATION.md`
> **Purpose**: Decide the authoritative system of record for every data domain
> **Status**: READ-ONLY analysis — no code changes, no schema changes, no migrations, no commits
> **Date**: 2026-10-04
> **Evidence basis**: `FIREFLOW_MASTER_AUDIT.md` + source code traces

---

## 1. Target Architecture

The target is a single cloud-first system where all channels connect to one authoritative backend:

```
                    FIREflow CLOUD
                  SINGLE BUSINESS TRUTH
                           │
        ┌──────────────────┼──────────────────┐
        │                  │                  │
      Staff/POS         Customers           Riders
      Web/Electron      QR + Website         PWA
        │                  │                  │
        └──────────────────┼──────────────────┘
                           │
                       Core API
                           │
                    Operational DB (PostgreSQL)
                           │
                 Workers / Realtime
                           │
                  External integrations
                           │
                          AI
```

---

## 2. Data Domain Source-of-Truth Table

| Domain | Current Local Storage | Current Cloud Storage | Current Writer (Local) | Current Writer (Cloud) | Current Readers | Actual Source of Truth | Desired Cloud Source | Conflict |
|--------|----------------------|-----------------------|------------------------|------------------------|-----------------|----------------------|---------------------|----------|
| **restaurant** | `restaurants` (Prisma) | `restaurants_cloud` (Supabase) | `RestaurantProvisioningService` via Prisma | `OwnerInviteDispatcher` (via SupabaseAdminService) | POS/HQ via Prisma; cloud via Supabase | **Local PostgreSQL** (write), Supabase (read cache) | Local PostgreSQL | Yes — dual models with different schemas |
| **identity/users** | `staff` (Prisma) | `auth.users` (Supabase) | `AuthController` (Prisma) | `SupabaseAdminService.createUser()` | POS/HQ via JWT; PWA may use Supabase auth | **Local PostgreSQL** (staff) — Supabase auth only for HQ onboarding | Local PostgreSQL | Yes — Supabase auth.users only for platform admins |
| **memberships** | `memberships` (Prisma, via staff) | Not in Supabase | Local auth | N/A | POS/HQ via JWT role | **Local PostgreSQL** | Local PostgreSQL | No |
| **staff** | `staff` (Prisma) | Not in Supabase | `AuthController`, staff routes | N/A | POS/HQ via JWT + Prisma | **Local PostgreSQL** | Local PostgreSQL | No |
| **subscriptions** | `restaurants.subscription_status` | `restaurants_cloud.subscription_status` | `setSubscriptionStatus()` (local, authoritative) | `cloudClient.getSubscriptionStatus()` (reads cloud) | `getTenantAccess` reads local; `BillingView` reads cloud | **Local PostgreSQL** (write) | Local PostgreSQL | **Yes — hard contradiction** |
| **payments** | `payments`, `subscription_payments` (Prisma) | `subscription_payments` (Supabase) | `PaymentService`, `confirmSubscriptionPayment` | `cloudClient.getPaymentHistory()` (reads Supabase) | POS/HQ via Prisma; BillingView via Supabase | **Local PostgreSQL** (write) | Local PostgreSQL | Yes — dual payment tables |
| **menu** | `menu_items`, `menu_categories` (Prisma) | `menu_items_cloud`, `menu_categories_cloud` (Supabase) | POS menu CRUD (Prisma) | `syncMenuToCloud()` (writes Supabase) | POS via Prisma; PWA via Supabase direct | **Local PostgreSQL** (write) | Local PostgreSQL | Yes — dual models |
| **tables** | `tables` (Prisma) | Not in Supabase | POS table CRUD | N/A | POS/HQ via Prisma | **Local PostgreSQL** | Local PostgreSQL | No |
| **orders** | `orders`, `order_items` (Prisma) | Not in Supabase (QR orders queue only) | `OrderService` | Not applicable for regular orders | POS/HQ via Prisma | **Local PostgreSQL** | Local PostgreSQL | No |
| **order_items** | `order_items` (Prisma) | Not in Supabase | `BaseOrderService` | N/A | POS/HQ/KDS via Prisma + Socket.IO | **Local PostgreSQL** | Local PostgreSQL | No |
| **customers** | `customers` (Prisma) | Not in Supabase | POS customer CRUD | N/A | POS/HQ via Prisma | **Local PostgreSQL** | Local PostgreSQL | No |
| **inventory** | `inventory_items`, `stock_movements` (Prisma) | Not in Supabase | POS inventory CRUD | N/A | POS/HQ via Prisma | **Local PostgreSQL** | Local PostgreSQL | No |
| **suppliers** | `suppliers`, `purchase_orders` (Prisma) | Not in Supabase | POS procurement CRUD | N/A | POS/HQ via Prisma | **Local PostgreSQL** | Local PostgreSQL | No |
| **accounting** | `journal_entries`, `journal_entry_lines` (Prisma) | `journal_entries_cloud` (Supabase, NOT in current schema SQL) | `JournalEntryService` (immutable) | Not actively written | POS/HQ via Prisma | **Local PostgreSQL** (immutable) | Local PostgreSQL | **Potential** — `journal_entries_cloud` exists in QR schema but not SaaS schema |
| **fiscal documents** | `fiscal_documents` (Prisma) | Not in Supabase | `FiscalDocumentService` | `FiscalDeliveryService` (to external API) | POS via Prisma | **Local PostgreSQL** | Local PostgreSQL | No — but fiscal connector is external |
| **QR orders** | `orders` (local, type=QR) | `qr_orders_queue` (Supabase) | `/api/orders/qr` → `QROrderBridge.createLocalQROrder()` | PWA/website writes `qr_orders_queue` directly | PWA via Supabase Realtime; POS via QROrderBridge | **Split** — cloud→local via bridge | See Section 5 | Yes — dual write paths |
| **devices** | `registered_devices`, `staff_devices` (Prisma) | `devices` (Supabase, in saas_schema.sql) | `PairingService` (local), `OwnerInviteDispatcher`/`SupabaseAdminService` (cloud) | `PairingService` writes local; cloud writes via SupabaseAdminService | POS via Prisma + `/api/pairing/devices`; cloud via Supabase | **Split** — local is pairing/trust, cloud is licensing | See Section 8 | Yes — dual models |
| **reservations** | `reservations`, `reservation_orders` (Prisma) | Not in Supabase | POS reservation CRUD | N/A | POS/HQ via Prisma | **Local PostgreSQL** | Local PostgreSQL | No |
| **delivery/riders** | `delivery_orders`, `rider_shifts`, `rider_settlements` (Prisma) | Not in Supabase | `DeliveryService` (local) | N/A | POS via Prisma | **Local PostgreSQL** | Local PostgreSQL | No |
| **audit logs** | `audit_logs` (Prisma) | Not in Supabase (separate `support_session_audit` in cloud) | `authMiddleware`, `confirmSubscriptionPayment`, etc. | N/A | POS/HQ via Prisma | **Local PostgreSQL** | Local PostgreSQL | No |
| **outbox/events** | `outbox`, `integration_deliveries` (Prisma) | Not in Supabase | All service writes (transactional) | N/A | `OutboxReader`, `IntegrationDispatcher` | **Local PostgreSQL** | Local PostgreSQL | No |
| **email_deliveries** | `email_deliveries` (Prisma) | Not in Supabase | `EmailDeliveryService` | N/A | `EmailDeliveryDispatcher` | **Local PostgreSQL** | Local PostgreSQL | No |

**Key finding**: Local PostgreSQL is the actual source of truth for **all operational data**. Supabase stores: license keys, cloud restaurant profiles, subscription payments (duplicated), QR orders queue, and is queried by `BillingView.tsx` directly from the PWA client.

---

## 3. Local PostgreSQL vs Supabase — Analysis

### A. PostgreSQL as Authoritative

The evidence overwhelmingly supports making **local PostgreSQL the single authoritative system** for operational data, with Supabase reduced to specific cloud-only functions:

**Evidence: Local PostgreSQL is authoritative**
- `getTenantAccess.ts:6` explicitly states: *"the `restaurants` row in the main Postgres database is the single source of truth... Supabase (`restaurants_cloud`), `license.lic` and the HQ client are NOT sources for this status and must never write it."* — server.ts:524
- `setSubscriptionStatus.ts:3` states: *"the single writer for tenant status"* — writes to local PostgreSQL `restaurants.subscription_status` + `subscription_events`
- `confirmSubscriptionPayment.ts:9` states: *"Source of truth: the LOCAL `restaurants` row."*
- The **only** writes to `restaurants.subscription_status` go through `setSubscriptionStatus()` → local PostgreSQL
- All operational services (orders, payments, inventory, accounting) write exclusively to local PostgreSQL via Prisma

**Evidence: Supabase is supplementary**
- Supabase stores: `license_keys`, `restaurants_cloud`, `subscription_payments`, `qr_orders_queue`, `qr_table_secrets`
- `OwnerInviteDispatcher` syncs invitations from local → Supabase (not vice versa)
- `syncMenuToCloud()` mirrors menu data local → Supabase (one-way)
- `QROrderBridge` reads from Supabase Realtime and creates orders locally (cloud → local, one-way)
- `cloudClient.getSubscriptionStatus()` is called once from `BillingView.tsx` (display only) — not used in any enforcement path

### B. The Contradiction: subscription_status

This is the critical finding:

1. **`getTenantAccess.ts:6`**: "Supabase is NOT a source for this status"
2. **`server.ts:524`**: License sync writes `subscription_plan` + `subscription_expires_at` (NOT `subscription_status`) to local PostgreSQL
3. **`setSubscriptionStatus.ts`**: Is the single writer for `restaurants.subscription_status` — local PostgreSQL only
4. **`cloudClient.ts:365`**: `getSubscriptionStatus()` reads `restaurants_cloud.subscription_status` from Supabase
5. **`BillingView.tsx:55`**: Calls `cloudClient.getSubscriptionStatus()` and displays result as `cloudStatus`
6. **Line 74**: `const statusDisplay = cloudStatus || currentRestaurant.subscriptionStatus;` — **cloud status takes priority in the UI display!**

This means: the cloud subscription status **overrides** the local subscription status in the UI, even though the audit says cloud is NOT a source of truth. This is a genuine contradiction — not just documentation.

### C. Conclusion

**Recommendation: PostgreSQL is authoritative, Supabase becomes an integration/legacy layer.**

| Approach | Consequences | Risk |
|----------|-------------|------|
| **A. PostgreSQL authoritative, Supabase reduced** | All operational state stays local; Supabase only for: license key distribution, platform admin auth, QR order inbound, menu read cache for PWA | Requires removing `cloudClient.getSubscriptionStatus()` usage; PWA must call Express API instead of Supabase directly |
| **B. Supabase retains authority for specific domains** | Keeps `restaurants_cloud`, `devices`, `subscription_payments` as authoritative — requires resolving the `subscription_status` contradiction, bidirectional sync, and dual-write consistency | High complexity; data divergence risk; breaks local-first (offline) capability |
| **C. Hybrid (current state)** | Neither approach — data lives in two places, sync is one-way or broken | Unacceptable for cloud-first multi-client design |

**Decision: A.** PostgreSQL is the authoritative database for all business operations. Supabase is reduced to: (1) license key management, (2) platform admin auth, (3) QR order inbound queue, (4) optional read cache for PWA. All duplicated models (`restaurants_cloud`, `subscription_payments`, `devices`, `_cloud` menu tables) are deprecated.

---

## 4. Channel Architecture

### Current State

```
Electron POS (staff)  → Local PostgreSQL via Express API + Socket.IO
Staff Web (src/client) → Local PostgreSQL via Express API + Socket.IO  
                      → ALSO reads subscription_payments FROM SUPABASE directly (RestaurantContext.tsx:64)
HQ → Local PostgreSQL via Express API (protectedApiRouter)
   → ALSO uses Platform Auth (Supabase auth.users)
Customer PWA → SUPABASE DIRECT (creates separate supabase client)
QR PWA → Express API (QR endpoints) + QROrderBridge → Supabase qr_orders_queue
```

### Target State

```
Electron POS       ──┐
Staff Web          ──┤
Customer QR        ──┤──→ Core API ──→ PostgreSQL (truth)
Restaurant Website ──┤         │
Rider PWA          ──┤         └──→ Supabase (license, QR inbound only)
WhatsApp           ──┤         └──→ External integrations
External API       ──┤
AI/MCP             ──┘
```

### Channel → Auth → API → DB Mapping

| Channel | Authentication | API Path | Business Service | Database |
|---------|---------------|----------|------------------|----------|
| **Electron POS** | Tenant JWT (staff PIN) → access token | Express API | All services via Prisma | Local PostgreSQL |
| **Staff Web** | Tenant JWT (access token) | Express API | All services via Prisma | Local PostgreSQL |
| **Customer QR** | Signed slug credential (HMAC) | Express API (`/api/orders/qr`, `/api/menu_categories`) | QRTableSignature → OrderService | Local PostgreSQL |
| **Restaurant Website** | (to be designed — domain-based tenant ID) | Express API | Menu/orders via Prisma | Local PostgreSQL |
| **Rider PWA** | (to be designed — rider identity as staff or separate) | Express API | Order assignment via Prisma | Local PostgreSQL |
| **WhatsApp** | Platform/MCP token | Integration endpoint | MessagingService | To be defined |
| **External API** | API key / OAuth | Integration endpoint | IntegrationService | To be defined |
| **AI/MCP** | Actor-bound token | Core API tools | All services via Prisma | Local PostgreSQL |

### Current Bypasses of Core API

1. **Customer PWA** (`pwa/src/`) — calls Supabase directly for `restaurants_cloud`, `menu_items_cloud`, `qr_orders_queue`
2. **RestaurantContext.tsx:64** — staff POS app reads `subscription_payments` from Supabase directly (bypasses Express API)
3. **cloudClient.ts callers** — any code path using `cloudClient.getSubscriptionStatus()` reads from Supabase instead of local PostgreSQL
4. **QROrderBridge** — reads from Supabase Realtime, writes to local PostgreSQL (this is an intentional bridge, but represents a cloud→local flow)

---

## 5. QR Architecture

### Current QR Flow

```
Customer scans QR code (slug + sig + ts)
  → PWA loads with signed credentials
  → POST /api/orders/qr (Express, tenant resolved from HMAC)
  → QROrderBridge.createLocalQROrder() creates PENDING_APPROVAL order in local PostgreSQL
  → QROrderBridge.asyncSyncToCloud() writes to Supabase qr_orders_queue (for cloud PWA ordering)
  → Cashier approves via /api/orders/qr-approve
  → Order promoted to DINE_IN or merged with existing table order
```

### Key Observations

1. **Dual QR entry points**: QR orders can come from:
   - Local PWA via `/api/orders/qr` (Express API — tenant verified)
   - Cloud PWA via Supabase Realtime `qr_orders_queue` (QROrderBridge picks up)

2. **QR secrets**: `qr_table_secrets` exists in Supabase (`qr_ordering_schema.sql`) AND `QRTableSignature` uses local env `QR_TABLE_SECRET`. The Supabase table is **not actively used** by any code — `QRTableSignature.ts` reads from local config only.

3. **First-restaurant-only bug**: `server.ts:5318` — `qrOrderBridge.start(firstRestaurant.id)` only starts the bridge for the first restaurant. In a multi-tenant deployment, only one restaurant receives cloud QR orders.

4. **QROrderBridge is a bridge, not a source**: It reads from Supabase and writes to local PostgreSQL. It is NOT authoritative for either side.

### Recommendations

- **Keep QR table signing local** — HMAC secrets should remain in local PostgreSQL/config (already the case via `QRTableSignature.ts`)
- **QROrderBridge should be per-tenant** — start for all restaurants, not just the first
- **Customer PWA should POST to Express API** — not write directly to Supabase `qr_orders_queue`. The current dual-write (Express → local + async → Supabase) is redundant if PWA goes through Express
- **Eventually, QROrderBridge can be retired** if all channels route through Express API

---

## 6. Website Architecture

### Current Gaps

- No website entry point exists in the repository. `docs/` describe a website, but no `src/website/` directory found.
- `qr-pwa/src/` is the closest to a public-facing web experience but is specifically for QR table ordering.

### Target Architecture

```
<restaurant>.fireflow.restaurant → DNS → FireFlow Cloud
                                      ↓
                           Core API (tenant resolved from slug)
                                      ↓
                            PostgreSQL (authoritative)
```

**Tenant identification from domain**: Similar to the QR slug system. The restaurant slug resolves to a tenant. A DNS-level mapping or a wildcard routing layer maps custom domains to tenant slugs.

**Requirements**:
- `GET /api/restaurants/by-slug/:slug` — resolve tenant from verified domain
- Public menu read via `/api/menu_categories?slug=X&sig=Y` pattern (same as QR)
- Customer session: anonymous cookie-based session, no JWT required
- Orders: `POST /api/orders/website` — tenant resolved from slug, HMAC-signed order token
- Order tracking: `GET /api/orders/:id/status?slug=X&sig=Y&ts=Z`

**No client-supplied restaurant ID** — tenant is always derived from the verified domain/slug.

---

## 7. Rider Architecture

### Current State

The `staff` model already supports rider functionality:

```prisma
model staff {
  ...
  delivery_orders delivery_orders[]    @relation("orders_assigned_driver_idTostaff")
  rider_shifts    rider_shifts[]
  rider_settlements rider_settlements[]
  ...
}
```

Rider-specific models exist:
- `rider_shifts` (shift management)
- `rider_settlements` (payout tracking)
- `delivery_orders` (order assignment, GPS tracking)

### Decision

**Use the existing `staff` model for riders in v1.**

Reasons:
1. Rider identity is already modeled as staff with `delivery_orders`, `rider_shifts`, `rider_settlements`
2. Authentication can reuse the same JWT system (staff login via PIN/email)
3. Role-based access control (`requireRole('RIDER')`) is sufficient for v1
4. Adding a separate rider identity system would duplicate auth, sessions, and device trust infrastructure

**When to consider a separate model**: When riders need features that don't map to staff (e.g., independent payment accounts, external gig-platform integration, non-restaurant-scoped identity).

### Target Rider Flow

```
Rider → Staff login (PIN/email) → JWT access token
  → GET /api/delivery/assignments (role: RIDER)
  → GET /api/delivery/orders/:id (assigned delivery order)
  → PATCH /api/delivery/orders/:id/status (update delivery status)
  → GET /api/delivery/shifts (rider shift management)
```

---

## 8. Device Architecture Dependency

### Current Device Models

| Model | Purpose | Location |
|-------|---------|----------|
| `registered_devices` | Device pairing, licensing, trust | Local PostgreSQL |
| `staff_devices` | Staff authentication trust (different from registered_devices) | Local PostgreSQL |
| `devices` | Supabase cloud table for SaaS device tracking | Supabase |
| `pairing_codes` | Device pairing flow | Local PostgreSQL |

### What Task 07 Must Know

The device architecture must be designed around the **local PostgreSQL as source of truth**:

1. **Device identity**: UUIDs generated and stored in local PostgreSQL `registered_devices`
2. **Restaurant**: `restaurant_id` in `registered_devices` (FK)
3. **User/staff**: `staff_id` in `registered_devices` (FK) — staff device relationship
4. **Trust/pairing**: `pairing_codes` + `PairingService.ts` — already implements pairing flow
5. **Session**: `auth_token_hash` in `registered_devices` — per-device token
6. **Revocation**: `is_active` flag + `expires_at` — already modeled
7. **Last seen**: `last_sync_at` column — already exists
8. **Offline state**: `QROrderBridge` uses disk queue (`data/qr_sync_queue.json`) — pattern to follow

### Task 07 Design Requirements

- **Single source of truth**: `registered_devices` in local PostgreSQL (NOT Supabase `devices`)
- **Pairing**: Reuse `PairingService.ts` (already implements pairing code flow)
- **Trust**: Per-device JWT or token bound to `staff_id` + `restaurant_id`
- **Offline**: Device registration must survive server restarts (already does — persisted)
- **Multi-instance**: Device state must be queryable by all API instances (in PostgreSQL, not in-memory)

---

## 9. AI Architecture Dependency

### Boundary Requirements

```
ChatGPT / Claude / Gemini / MCP
        ↓
 FireFlow AI tools (local code)
        ↓
 authenticated actor (JWT with tenant context)
        ↓
    Core API (Express)
        ↓
  Business services → PostgreSQL
```

### Minimum Required Capabilities

| Capability | Requirement | Current Infrastructure |
|-----------|-------------|----------------------|
| **Read tools** | AI queries read from PostgreSQL via Express API | `apiClient.ts` (LocalDatabaseBuilder), Prisma client |
| **Write tools** | AI proposes changes → authenticated actor confirms | Outbox event pattern + Socket.IO → existing |
| **Permission checks** | Each tool checks `req.role` against allowed roles | `requireRole()` middleware in authMiddleware |
| **Audit** | AI actions logged with actor identity | `audit_logs` table + authMiddleware writes |
| **Confirmation** | Destructive actions require explicit approval | Approval flow in `approval_logs` + socket `order:create` blocked for READ_ONLY |
| **Idempotency** | AI tool calls must be safely retryable | `outbox` table has `@@unique([aggregate_type, aggregate_id, event_type])` |

### What AI Must NOT Do

- Direct database access — must go through Express API
- Cross-tenant reads — JWT `restaurantId` enforces this
- Approve financial/payment actions — must be user-confirmed
- Bypass tenant access middleware — all routes enforce it

### Target Flow

```
AI tool call → MCP server → Core API (JWT with tenant) → Service → PostgreSQL
                    ↖                    ↗
               AI proposes    Auth confirms tenant + role
```

The AI/MCP layer connects as an **authenticated actor** with a specific tenant + role. It does not have special privileges — it must go through the same `authMiddleware` → `tenantAccessMiddleware` → business service path as any other client.

---

## 10. Connector Dependency

### Architecture Requirements for Clean Integration

The target architecture must expose the following cleanly for future integrations:

| Integration | Required Architecture Surface | Current State |
|------------|------------------------------|---------------|
| **FBR/tax** | `FiscalRegistry` + `FiscalHttpConnector` pattern | Implemented (port 3001 — COLLISION) |
| **QuickBooks/Xero** | `IntegrationRegistry` + `IntegrationDispatcher` + outbox pattern | Outbox/Dispatcher implemented; registry has MockConnector |
| **WhatsApp** | External webhook endpoint + auth | NOT implemented — would need new route category |
| **Payment gateways** | `PaymentRegistry` + `PaymentDispatcher` pattern | Implemented with MockPaymentProvider + JazzCashProvider |
| **Websites** | Public API endpoints (no auth) with slug-based tenant resolution | Partially implemented (QR pattern) |
| **Delivery platforms** | Webhook + Order API | NOT implemented |
| **AI/MCP** | Authenticated API with tool surface | Not implemented (stub only) |

### Critical Requirement: Integration Outbox

The `integration_deliveries` table already provides idempotent, retryable delivery:
- `idempotency_key` (UNIQUE constraint) prevents duplicate delivery
- `status` enum: PENDING → PROCESSING → COMPLETED/DEAD_LETTER
- `lock_owner`/`lock_expires_at` for multi-instance safety
- Connected to `outbox` via `outbox_id`

Any new connector must use this pattern, NOT direct side-effects in business logic.

---

## 11. Multi-Tenant Asynchronous Architecture

| Component | Current Design | 100 Tenants + Multi-Instance | Assessment |
|-----------|----------------|------------------------------|------------|
| **outbox** | Local PostgreSQL, per-tenant rows, `lock_owner` field | ✅ Safe — row-level locking via `lock_owner` + `lock_expires_at` | **Safe now** |
| **integration_deliveries** | Local PostgreSQL, linked to outbox, `lock_owner` field | ✅ Safe — same distributed locking pattern | **Safe now** |
| **email_deliveries** | Local PostgreSQL | ✅ Safe — workers poll with locking | **Safe now** |
| **QROrderBridge** | Per-restaurant Supabase Realtime subscription, singleton per process | ❌ **Single-instance only** — `start(firstRestaurant.id)` only subscribes one restaurant; Supabase channel tied to single process | **Single-instance only** |
| **OwnerInviteDispatcher** | Local PostgreSQL poll, 2s interval | ✅ Safe — polls all pending invites, idempotent state transitions | **Safe now** |
| **FiscalDeliveryService** | Local PostgreSQL poll | ✅ Safe — singleton per instance, polls by status | **Safe now** |
| **Socket.IO** | In-memory rooms, single process | ❌ **Single-instance only** — `io.to()` is in-memory; rooms won't propagate across instances | **Single-instance only** |
| **EventBus (in-memory)** | `EventBus.getInstance()` — process-local EventEmitter | ❌ **Single-instance only** — events are in-process only | **Single-instance only** |
| **tenantAccessCache** | In-memory Map (30s TTL) | ❌ **Single-instance only** — cache is per-process, not shared | **Single-instance only** |
| **Rate limiting** | Express rate limiter (in-memory) | ❌ **Single-instance only** — counts are per-process | **Single-instance only** |

### Scalability Gap Summary

**Safe for multi-instance**:
- All database-backed queues (outbox, integration_deliveries, email_deliveries, fiscal delivery, owner invite)

**Requires redesign for multi-instance**:
- **Socket.IO** — needs Redis adapter or external pub/sub
- **EventBus** — already backed by outbox table; the in-memory EventBus is for same-process events only (this is actually correct — the outbox is the cross-process mechanism)
- **tenantAccessCache** — needs Redis or shared cache
- **Rate limiting** — needs Redis or external store
- **QROrderBridge** — needs to subscribe per-tenant, not per-process

**Note on EventBus**: The in-memory `EventBus` is **not** a cross-process message bus. The `outbox` table IS the cross-process mechanism. `OutboxReader` reads from `outbox` and publishes to the in-memory `EventBus`, which then emits to `Socket.IO`. This is correct for single-instance but means the EventBus itself doesn't scale across processes.

---

## 12. Port/Runtime Topology

### Current Configuration

| Service | Port (Default) | Source |
|---------|----------------|--------|
| Main Express API | **3001** | `server.ts:5239` (`const PORT = 3001`) |
| Fiscal Connector | **3001** | `server.ts:198` (`FISCAL_CONNECTOR_URL || 'http://localhost:3001'`) |
| PWA (dev) | 5173 | Vite default |
| QR-PWA (dev) | 5174 | Vite default |
| Electron | OS-assigned | Electron manages ports |

### The Port Collision

Both the main API and fiscal connector default to **3001**. If both run simultaneously:
- `server.listen(3001)` succeeds first
- Fiscal connector's Express app fails with `EADDRINUSE`
- OR if fiscal connector starts first, the main API fails

### Recommended Target Topology

```text
┌─────────────────────────────────────────┐
│        Single Process (Electron)        │
│                                          │
│  ┌───────────┐    ┌─────────────────┐  │
│  │ Express   │ :3001 (API + Workers)  │
│  │ API Server│    │                 │
│  └───────────┘    │ • OutboxReader  │
│                   │ • Integration   │
│                   │ • Email dispatch│
│                   │ • FiscalDelivery│
│                   │ • OwnerInvite   │
│                   │ • QROrderBridge │
│                   └─────────────────┘
│                                          │
│  ┌───────────┐                           │
│  │ Fiscal    │ :3002 (Connector only)     │
│  │ Connector │    (or merge into API)    │
│  └───────────┘                           │
│                                          │
│  ┌───────────┐    Port 5432              │
│  │ PostgreSQL│    (local database)      │
│  └───────────┘                           │
│                                          │
│  ┌───────────┐    Port 5433              │
│  │ Supabase  │    (cloud services)       │
│  │ (optional)│    (license, QR inbound) │
│  └───────────┘                           │
└─────────────────────────────────────────┘
```

**Options**:
1. **Change fiscal connector port to 3002** — smallest change, avoids collision
2. **Merge fiscal connector into main API** — mount `fiscalConnectorRoutes` inside the main server (`server.ts:3556` already imports `fiscalConnectorRoutes`)
3. **Run fiscal connector in-process** — call `FiscalRegistry` directly instead of HTTP

**Recommendation**: Option 2 — merge fiscal connector routes into the main API. The `FiscalHttpConnector` pattern was for external connectors, but the local fiscal connector can be an in-process registry dispatch. This eliminates the port collision entirely and the HTTP overhead.

---

## 13. Desired Architecture

```mermaid
graph TB
    subgraph "FIREflow Cloud"
        direction TB
        subgraph "Authoritative Data"
            PG[("PostgreSQL\nLocal DB\nAll operational state")]
        end

        subgraph "Core API"
            API[Express API :3001]
            SOCK[Socket.IO]
        end

        subgraph "Workers"
            OUTBOX[OutboxReader\n1s poll]
            INTEG[IntegrationDispatcher\n1s poll]
            EMAIL[EmailDeliveryDispatcher\n5s poll]
            FISCAL[FiscalDelivery\nBackground]
            QRB[OOrderBridge\nPer-tenant]
            INVITE[OwnerInviteDispatcher\n2s poll]
        end

        subgraph "Cloud Services (Limited Scope)"
            SB[(Supabase Cloud)]
            SB -->|License keys| LIC[FiscalHttpConnector]
            SB -->|QR orders queue| QRB
        end

        subgraph "External"
            FBR[FBR API]
            WC[WhatsApp]
            AI[AI/MCP Tools]
        end
    end

    subgraph "Channels"
        POS[Electron POS]
        STAFF[Staff Web]
        HQ[HQ Admin]
        PWA[Customer PWA]
        QR[QR-PWA]
        WEB[Restaurant Website]
        RIDER[Rider PWA]
    end

    POS --> API
    STAFF --> API
    HQ --> API
    PWA --> API
    QR --> API
    WEB --> API
    RIDER --> API

    API --> PG
    SOCK --> PG
    OUTBOX --> PG
    INTEG --> PG
    EMAIL --> PG
    FISCAL --> PG
    QRB --> PG
    INVITE --> PG
    INVITE --> SB

    API --> SOCK
    API --> OUTBOX
    API --> SB
    SOCK --> POS
    SOCK --> STAFF
    SOCK --> HQ

    QRB -.->|Realtime| SB
    SB -.->|QR orders| QRB

    AI -->|MCP tools| API
    API --> FBR
    API --> AI

    classDef authoritative fill:#1a365d,color:#fff
    classDef worker fill:#2d3748,color:#fff
    classDef cloud fill:#764ba2,color:#fff
    classDef external fill:#c53030,color:#fff
    classDef channel fill:#38a169,color:#fff

    class PG authoritative
    class API,SOCK core
    class OUTBOX,INTEG,EMAIL,FISCAL,QRB,INVITE worker
    class SB,QRB cloud
    class FBR,WC,AI external
    class POS,STAFF,HQ,PWA,QR,WEB,RIDER channel
```

---

## 14. Migration Strategy

### Stage 1: Architecture Alignment (Current → Target)
**What changes:**
- Fix port collision (3001 → 3002 for fiscal connector or merge in-process)
- Remove `cloudClient.getSubscriptionStatus()` from `BillingView.tsx` — read local PostgreSQL instead
- Fix `qrOrderBridge.start()` to subscribe to ALL restaurants, not just the first

**What remains temporarily:**
- Supabase `restaurants_cloud` and `devices` tables remain (not yet migrated)
- Customer PWA still reads from Supabase directly
- `QROrderBridge` still syncs local → Supabase (one-way)

**What becomes deprecated:**
- `cloudClient.getSubscriptionStatus()` — no longer called from UI
- `server.cjs` — stale artifact (delete or archive)
- `@google/genai` dependency — not used

**Must verify:**
- All subscription status reads now go through `getTenantAccess()` (local PostgreSQL)
- No code path writes to Supabase `restaurants_cloud.subscription_status`
- QR orders from all restaurants receive bridge events

### Stage 2: PWA Alignment
**What changes:**
- Customer PWA switches from direct Supabase reads to Express API endpoints
- QR-PWA routes all orders through `/api/orders/qr` (already does this)

**What remains temporarily:**
- Supabase `qr_orders_queue` remains the inbound table for cloud-originated orders
- `QROrderBridge` continues to bridge cloud → local

**What becomes deprecated:**
- Customer PWA's direct Supabase client initialization
- `menu_items_cloud` / `menu_categories_cloud` tables (no longer read by PWA)

**Must verify:**
- All menu reads go through Express API (`/api/menu_categories`, `/api/menu_items`)
- `syncMenuToCloud()` can be made optional (for cloud-side PWA menu caching)

### Stage 3: Cloud Schema Consolidation
**What changes:**
- `restaurants_cloud` becomes a view or is removed; subscription data lives in local `restaurants`
- `devices` cloud table removed; `registered_devices` in local PostgreSQL is authoritative
- `subscription_payments` cloud table removed; local `subscription_payments` is authoritative

**What remains temporarily:**
- `license_keys` stays in Supabase (for cloud license distribution)
- `qr_orders_queue` stays in Supabase (for external website/WhatsApp order submission)

**What becomes deprecated:**
- All `_cloud` suffix tables except `license_keys` and `qr_orders_queue`

**Must verify:**
- All subscription writes go through `setSubscriptionStatus()` (local)
- All payment reads come from local `subscription_payments`
- License activation still works from Supabase `license_keys`

### Stage 4: Device Architecture (Task 07)
**What changes:**
- Device identity, trust, pairing, sessions all in local PostgreSQL `registered_devices`
- No Supabase `devices` table needed

**What remains temporarily:**
- N/A

**What becomes deprecated:**
- Supabase `devices` table (if it exists)

**Must verify:**
- Device pairing flow uses local `pairing_codes` + `registered_devices`
- Device revocation is immediate (is_active = false)
- Multi-instance safe (device state in PostgreSQL, not in-memory)

### Stage 5: Single-Process Consolidation (Optional)
**What changes:**
- Multiple app instances consolidate to one API process per tenant cluster
- In-memory caches, rate limiting, Socket.IO rooms work correctly

**What remains temporarily:**
- N/A

**What becomes deprecated:**
- In-memory caches that need Redis backing

**Must verify:**
- Horizontal scaling is achieved via multiple server processes + Redis adapter
- No hot-reload required for multi-instance support

---

## 15. Final CTO Recommendation

### A. Recommended Authoritative Architecture

**Local PostgreSQL is the single authoritative system for all operational data.**
Supabase is reduced to: license key distribution, platform admin auth, and QR order inbound queue.

Rationale:
- 5 code-level comments explicitly state local PostgreSQL is the source of truth
- `setSubscriptionStatus()` is the single writer for subscription status (local)
- All business services (orders, payments, inventory, accounting) write to local PostgreSQL
- Local-first design enables offline operation (critical for restaurant POS)
- Supabase's real value is license key management + platform admin auth + real-time QR order delivery

### B. What We Should Keep

1. **Local PostgreSQL as source of truth** — all operational state
2. **`setSubscriptionStatus()` as the single subscription status writer** — local PostgreSQL
3. **Outbox pattern for cross-process events** — `outbox` + `integration_deliveries` + `email_deliveries`
4. **JWT auth with restaurantId claims** — tenant isolation via token claims
5. **QR HMAC signature verification** — tenant from signed slug, not client hints
6. **Socket.IO for real-time updates** — within a single server instance
7. **QROrderBridge pattern** — cloud → local order delivery (but fix the first-restaurant bug)
8. **OwnerInviteDispatcher** — local → cloud invitation sync
9. **Supabase for license keys** — external license distribution
10. **`syncMenuToCloud()`** — one-way menu mirror for PWA caching (optional)

### C. What We Should Gradually Retire

1. **`cloudClient.getSubscriptionStatus()`** — read from local PostgreSQL instead
2. **Customer PWA's direct Supabase reads** — route through Express API
3. **Supabase `restaurants_cloud`** — mirror to local PostgreSQL only
4. **Supabase `devices` table** — use local `registered_devices`
5. **`server.cjs`** (84,572 lines) — delete or archive
6. **`@google/genai` dependency** — remove if AI not live
7. **`sync-agent/index.js`** — delete (dead code)
8. **5 dead router/service PrismaClient instances** — clean up

### D. What Must Be Fixed Before Task 07

1. **Fix the port collision** — main API (3001) + fiscal connector (3001) collide. Merge fiscal connector routes into main API or change port to 3002.
2. **Fix `getSubscriptionStatus` contradiction** — remove `cloudClient.getSubscriptionStatus()` from `BillingView.tsx`; ensure all status reads go through local PostgreSQL.
3. **Fix `qrOrderBridge.start()`** — subscribe to all restaurants, not just the first.

### E. What Task 07 Must Be Designed For

1. **Authoritative store**: `registered_devices` in local PostgreSQL (not Supabase `devices`)
2. **Pairing flow**: Reuse `PairingService.ts` (pairing codes + verification)
3. **Device trust**: `staff_devices` for auth trust (separate from `registered_devices` for licensing)
4. **Multi-instance safety**: Device state in PostgreSQL, not in-memory
5. **Offline resilience**: Follow QROrderBridge's disk-queue pattern for sync queues
6. **Tenant isolation**: Device `restaurant_id` must match JWT `restaurantId`

### F. What Must Wait Until After Core Cloud Migration

1. **AI tool/MCP layer** — must go through core API with proper auth (Section 9)
2. **WhatsApp integration** — needs new webhook surface
3. **Website orders** — needs domain-to-tenant resolution
4. **External delivery platform integration** — needs public API + idempotency
5. **Multi-instance Socket.IO** — needs Redis adapter (not needed for single-process Electron)

### G. What Absolutely Should NOT Be Built Now

1. **New Supabase tables** for operational data — PostgreSQL is the source of truth
2. **Direct PWA → Supabase writes** for operational data — route through Express API
3. **Separate rider identity model** — staff model with RIDER role is sufficient for v1
4. **Dual-write patterns** (write to both PostgreSQL and Supabase) — single source of truth only
5. **New cloud-only services** for data that belongs locally — local PostgreSQL is authoritative
6. **Any architecture that bypasses `authMiddleware` / `tenantAccessMiddleware`** — these are the security boundaries

---

*End of Cloud Architecture Reconciliation — 2026-10-04*
