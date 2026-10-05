# Task 07a — Device / Pairing / Trusted-Device Audit (READ ONLY)

**Date**: 2026-10-05  
**Scope**: Existing device, pairing, PIN-trust, trusted-device, session/device binding, and offline/edge code. No file was modified, schema was not changed, no database was touched, no commit was made.  
**Status**: Complete. Findings confirmed by prior `docs/AUDIT_DEVICES.md` (2026-10-02).

---

## 1. Current Implementation

### 1.1 Device tables (prisma/schema.prisma)

| Table | Lines | Purpose | Status |
|---|---|---|---|
| `pairing_codes` | 536–554 | 6-hex-char pairing session codes (15-min expiry, 5 attempts, bcrypt hash) | **Active** |
| `registered_devices` | 639–664 | Pairing/licensing device sessions; stores `auth_token_hash`, `device_fingerprint` | **Active** |
| `staff_devices` | 717–734 | M035 PIN-trust; "staff used full credentials here, allow PIN fast-auth" | **Active** |
| `installation_logs` | 250–258 | Has `device_id` column | **Dead** (only deleted in seed.ts:65-66; never read/written in src/) |

**Supabase device tables**: None exist. `supabase/saas_schema.sql` (202 lines) has `license_keys`, `restaurants_cloud`, `subscription_payments` — zero device matches. The claim of a Supabase `devices` table in `docs/architecture/FIREFLOW_MASTER_AUDIT.md:798,930` and `docs/architecture/CLOUD_ARCH_RECONCILIATION.md:59,284` is **factually wrong for this repo**.

### 1.2 Active routes (src/api/server.ts)

| Method | Path | Lines | Auth |
|---|---|---|---|
| POST | `/api/pairing/generate` | 4796–4837 | `authMiddleware` + `pairingGenerateLimiter` (5/min) |
| POST | `/api/pairing/verify` | 4855–4934 | **none** + `pairingVerifyLimiter` (10/min) |
| GET | `/api/pairing/devices` | 4956–4971 | `authMiddleware` (stale TODO at 4954) |
| DELETE | `/api/pairing/devices/:deviceId` | 4979–5004 | `authMiddleware` |
| GET | `/api/auth/staff/:staffId/devices` | 710 → AuthController:784 | `authMiddleware` + role |
| DELETE | `/api/auth/staff/:staffId/devices/:deviceId` | 711 → AuthController:805 | `authMiddleware` + role |

Background job: `cleanupExpiredCodes` runs every 5 min (server.ts:5007-5013).

### 1.3 Services

**`PairingService.ts`** (395 lines): `generatePairingCode` (36), `verifyPairingCode` (129), `cleanupExpiredCodes` (320), `listPairedDevices` (339), `disableDevice` (366). Manages `pairing_codes` and `registered_devices`.

**`StaffDeviceService.ts`** (68 lines): `normalize` (16, requires `/^[a-f0-9]{64}$/i` SHA-256), `isTrusted` (24), `trust` (30), `touch` (47), `list` (54), `revoke` (62, hard delete). Manages `staff_devices`.

**`AuthController.ts`** (1,172 lines): Login (217-467) accepts `device_fingerprint`/`device_name` in body; PIN gate at 341-347 returns `403 DEVICE_NOT_TRUSTED`; enrollment at 370-371 (password) and 690-692 (owner); `listDevices` (784), `revokeDevice` (805).

### 1.4 Client

**`deviceFingerprint.ts`** (27 lines) — **two incompatible schemes**:
- `getDeviceFingerprint()`: 32-bit DJB2 hash of `userAgent|language|WxH|timezoneOffset` → feeds `registered_devices.device_fingerprint`
- `getTrustedDeviceFingerprint()`: SHA-256 over `localStorage['fireflow-device-id']|userAgent|W|H|tz` → feeds `staff_devices.device_fingerprint`

These cannot be joined on fingerprint.

### 1.5 Electron

- `electron-main.cjs:6-37`: `electron-store` init with **hardcoded** `encryptionKey: 'fireflow-secret-key-2026'` (line 11)
- `electron/main.ts:59-66`: BrowserWindow with `webSecurity: false`, injects **no** device identity
- No `window.electron.store.set` call exists in any reachable code path

---

## 2. Device Identity — Basis and Mechanism

| Layer | Basis | Entropy | Location |
|---|---|---|---|
| Pairing device | 32-bit DJB2 hash of UA+language+WxH+tz | ~32 bits (low) | `deviceFingerprint.ts:4-10` |
| PIN-trust device | SHA-256 of localStorage UUID + UA + W + H + tz | 256 bits | `deviceFingerprint.ts:13-23` |
| Pairing code | 6 hex chars from `crypto.randomBytes(4)` | 30^6 (~178M) | `PairingService.ts:58` |
| Pairing token | `crypto.randomBytes(32)` hex | 256 bits | `PairingService.ts:212` |
| Owner session | JWT + refresh cookie (`ff_user_refresh`) | 256-bit JWT | `AuthController.ts:687` |
| Terminal ID | Client-asserted `x-terminal-id` header | None (unenforced) | `sessionGate.ts:35` |
| Staff identity | Staff UUID (from JWT) | Per UUID | `authMiddleware.ts` |

**No machine fingerprinting, no hardware identifiers, no IP-based identity.** The pairing device identifier is a 32-bit hash — insufficient for reliable device identity.

---

## 3. Reuse

The existing components can safely form the foundation for Task 07b–07e:

| Component | Reuse rationale |
|---|---|
| `registered_devices` table + columns | Extend with lifecycle columns; do not create a parallel `devices` table (`AGENT_HANDOFF.md:46-47`) |
| `pairing_codes` table + PairingService | Code generation, expiry, attempt-count, bcrypt hashing — reuse as `device_pairing_codes` |
| `staff_devices` table + PIN gate | M035 PIN-trust gate (`AuthController.ts:341-347`) is correct in principle |
| `StaffView.tsx:290` staff device list/revoke | Functional UI; scope it to the parent `registered_devices` row |
| Owner session cookie pattern (Task 03) | `ff_user_refresh` httpOnly cookie pattern — reuse for device auth cookie |
| `audit_logs` table + `DEVICE_PAIR`/`STAFF_DEVICE_REVOKED` | Extend with `device_id` column and approval/revoke events |

---

## 4. Legacy / Dead / Duplicated

| Item | Location | Status |
|---|---|---|
| `DeviceManagementView.tsx` | `src/features/settings/DeviceManagementView.tsx` | **Dead UI** — mounted at `SettingsView.tsx:24,113,281` but calls nonexistent `GET /api/devices` and `DELETE /api/devices/:id` |
| `DevicePairingVerificationView.tsx` | `src/auth/views/DevicePairingVerificationView.tsx` | **Unreachable** — `App.tsx:1062` `useState(false)`, only ever set to `false` |
| `pairingSchemas.ts` | `src/api/schemas/pairingSchemas.ts` | **Dead** — zero importers; server.ts:4855 hand-rolls validation |
| `QRCodePairing.tsx.bak` | `src/features/settings/QRCodePairing.tsx.bak` | **Stale duplicate** |
| `debug_prisma.ts` / `debug_dmmf.ts` | Repo root | **Scratch files** — Prisma DMMF exploration |
| `sync-agent/` | `sync-agent/` | **Unrelated** — Prisma + ioredis + BullMQ heartbeat, no device logic |
| `installation_logs` table | `schema.prisma:250-258` | **Dead** — only deleted in seed |
| `server.cjs` | Repo root (84,572 lines) | **Stale artifact** — not used; committed in 448c518 cleanup |

---

## 5. Security Risks

1. **Unauthenticated cross-tenant pairing verify** (`server.ts:4881-4896`): if `restaurantId`/`codeId` are absent, `POST /api/pairing/verify` searches **all tenants** for a matching 6-hex-char code. Combined with no auth middleware and 10/min/IP rate limiting, this is an exploitable cross-tenant device registration vector.

2. **Write-only device token** (`PairingService.ts:212-213,260,279`; `registered_devices.auth_token_hash`): a 32-byte random token is generated, bcrypt-hashed, stored, returned to the client once, then **never validated**. There is no device-auth middleware. The token is effectively cosmetic.

3. **Plaintext pairing codes** (`PairingService.ts:70`; `pairing_codes.pairing_code`): codes are stored in plaintext AND embedded in QR URLs. The prior audit claimed "no plaintext codes" — this is false (`AUDIT_DEVICES.md:124-125`).

4. **Incompatible fingerprint schemes**: `registered_devices.device_fingerprint` (DJB2-32) cannot join `staff_devices.device_fingerprint` (SHA-256). No shared device identity across the two models.

5. **Hardcoded Electron store key** (`electron-main.cjs:11`): `encryptionKey: 'fireflow-secret-key-2026'` — device tokens or credentials stored via electron-store are protected only by a publicly visible key.

6. **Revocation by hard delete** (`StaffDeviceService.ts:62-67`): password login silently re-enrolls any fingerprint (`AuthController.ts:370-371`). A revoked PIN-trust device can be re-enrolled by any full login — no approval required.

7. **`x-terminal-id` client-asserted** (`sessionGate.ts:35,82-87`): warn-only, never enforced. KDS station filtering is client-side (`KDSView.tsx:15-52`).

8. **`DEVICE_NOT_TRUSTED` rejections unlogged** (`AuthController.ts:342-346`). Device enrollment unlogged (`370-371`, `690-692`).

9. **`staff_devices` unique key missing `restaurant_id`** (`schema.prisma:731`): `@@unique([staff_id, device_fingerprint])` — if a staff UUID were reused across tenants, the second enrollment would update the first row instead of creating a new one. Not exploitable today (UUIDs are random), but a latent design smell.

---

## 6. Cloud Risks

1. **Device state is local-only**: `registered_devices` and `staff_devices` live in local PostgreSQL. No device sync to Supabase. Under the cloud-first architecture (`CLOUD_ARCH_RECONCILIATION.md:113`), device trust is established locally and never reconciles with the cloud.

2. **Supabase `devices` table doesn't exist**: docs claim it does — it does not. `cloudClient.ts` has zero device-related exports (grep confirmed). `SupabaseAdminService.ts` touches only `restaurants_cloud`.

3. **No device identity for rider phones**: the pairing flow uses a 32-bit DJB2 fingerprint — inadequate for a rider device that may be shared or lost.

4. **Cloud-only deployment breaks local pairing**: `/api/pairing/verify` is called directly from the device browser to the local Express API (port 3001). A cloud-only deployment with no local server cannot handle this flow.

5. **Offline edge**: `staff_devices.last_used_at` is the only heartbeat, and it's only updated on login — not on normal requests. No request-time device presence tracking. `registered_devices.last_sync_at` is never written at all.

---

## 7. Questions 1–12 (from audit directive)

1. **Which tables are active?** `pairing_codes`, `registered_devices`, `staff_devices`.
2. **Which are legacy/dead/duplicated?** `installation_logs` (dead), `DeviceManagementView` (dead UI), `DevicePairingVerificationView` (unreachable), `pairingSchemas.ts` (no importers), `QRCodePairing.tsx.bak` (stale duplicate). See §4.
3. **Device → restaurant → staff → session identity?** `registered_devices.restaurant_id` (cascade), `.staff_id` (cascade). `staff_devices` same. No link to `user_sessions` (owner) or JWT sessions (staff). Identity is split across two un-joinable tables.
4. **Pairing lifecycle?** Generate (15-min code) → verify (insert `registered_devices` with `is_active=true`) → list/disable. No approval step. No PENDING state.
5. **Trust/revocation lifecycle?** PIN trust granted by full-credential login (existence-based). Revoked by hard delete (`staff_devices`) or soft `is_active=false` (`registered_devices`). No `revoked_at`, no permanent tombstone.
6. **Can a device cross tenants?** Yes — `/api/pairing/verify` searches all tenants for codes when `restaurantId` is absent (`server.ts:4881-4896`). No auth on the endpoint.
7. **State location?** Entirely local PostgreSQL. No Supabase device tables. Supabase reduced to license keys, platform admin auth, QR inbound queue.
8. **What breaks in multi-restaurant cloud deployment?** The cross-tenant pairing verify (§6.1), the lack of device sync to cloud (§6.1), and the local-only pairing endpoints (§6.4).
9. **What should a rider phone use?** Currently nothing. Needs a proper device token with httpOnly cookie storage, not a 32-bit fingerprint or localStorage.
10. **What should an Electron POS use?** Should inject a device UUID at startup and bind it to a `registered_devices` row. Currently injects nothing; relies on renderer localStorage.
11. **What must survive restart/offline?** Device trust entries (`staff_devices`, `registered_devices`) — these are in PostgreSQL and persist. Device ID (localStorage UUID) persists in browser storage. Pairing codes expire.
12. **Minimum changes for reliable v1?** See §8.

---

## 8. Minimum Required Changes

1. **Add lifecycle columns to `registered_devices`** (additive migration): `status` (PENDING/ACTIVE/REVOKED), `approved_by`, `approved_at`, `revoked_at`, `device_type`, `last_seen_at`. Backfill `is_active` → status mapping.

2. **Make `/api/pairing/verify` create PENDING devices**: insert `registered_devices` with `status='PENDING'` instead of `is_active=true`.

3. **Add approval endpoint**: `POST /api/pairing/devices/:id/approve` guarded by `requireRole(MANAGER/ADMIN/OWNER)`.

4. **Add `deviceAuthMiddleware`**: validate device token (bcrypt compare against `auth_token_hash`), resolve `{ restaurant_id, staff_id, device_type, status }`, reject REVOKED. Deliver via httpOnly cookie (`ff_device`, `SameSite=Lax`, `Secure` in prod).

5. **Link `staff_devices` → `registered_devices`**: add `device_id UUID?` FK, cascade revocation. Fix unique key to include `restaurant_id`.

6. **Fix `x-terminal-id`**: make `sessionGate.ts` enforce, not warn. Bind to device identity.

7. **Add `device_id` to `audit_logs`**: emit `DEVICE_PAIRED`, `DEVICE_APPROVED`, `DEVICE_REVOKED`, `DEVICE_NOT_TRUSTED`.

8. **Fix cross-tenant pairing verify**: require `restaurantId` in the verify request (no cross-tenant code search).

---

## 9. Deferred Improvements

- KDS station-scoped server enforcement (Task 08)
- Manager override with second-person PIN + short-lived single-use token
- Migration of existing plaintext pairing codes to hash-only
- Removal of hardcoded Electron store encryption key
- Full device token migration (invalidate old localStorage tokens)
- Per-device PIN lockout / rate limit
- `device_type` enum: POS, KDS, RIDER, PRINTER, WAITER, etc.
- Removal of `sync-agent/` dead code

---

## Verification Evidence

All findings verified via:
- `grep` across `src/`, `tests/`, `supabase/`, `prisma/`, `docs/`
- `read` for line-level inspection of `QROrderBridge.ts`, `PairingService.ts`, `StaffDeviceService.ts`, `AuthController.ts`, `server.ts`, `schema.prisma`, `deviceFingerprint.ts`, `sessionGate.ts`, `cloudClient.ts`
- `glob` for file inventory across `src/api/`, `tests/`, `scripts/`, `electron/`
- `wc -l` for file size verification

No executable code was run that modified state, no database writes were performed, no schemas were altered. Test database was guarded via `_test-db-guard.ts`.
