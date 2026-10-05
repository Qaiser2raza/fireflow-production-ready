# Task 07c — Browser Device Authentication Audit (READ ONLY)

**Status**: Audit only — no code changes.
**Date**: 2026-10-05
**Scope**: Determine whether/how browser-based clients (Staff Web, Rider PWA) need device credentials, and what the minimal 07c implementation should be.

---

## 1. What exists today

### Three client types identified

| Client | Location | Auth model | Device auth needed? |
|--------|----------|------------|---------------------|
| **Electron POS** | `electron-main.cjs` + `src/client/App.tsx` | JWT (localStorage) + httpOnly refresh cookie | Yes — trusted workstation |
| **Staff Web** | `src/client/App.tsx` | JWT (localStorage) + httpOnly refresh cookie | Potentially (future) |
| **Customer QR-PWA** | `qr-pwa/` | Supabase direct (no Express API) | No — guest ordering only |
| **Rider PWA** | **Does not exist** | N/A | N/A |

### Electron POS — same-origin flow

```
electron-main.cjs
    ├── spawns `src/api/server.ts` (Express, port 3001)
    └── loads renderer from localhost:3001
        ├── Staff PIN login → JWT access token (localStorage)
        ├── `Authorization: Bearer <jwt>` header on every request
        ├── Refresh: httpOnly cookie `ff_user_refresh` via `credentials: 'include'`
        └── Optional: device auth via `ff_device` cookie or `x-device-token` header
```

**CORS does not apply** — the Electron renderer and Express backend share `localhost:3001` origin. Cookies, localStorage, and headers all work normally.

### Staff Web — cross-origin flow (planned)

Uses `src/shared/lib/authInterceptor.ts` (`fetchWithAuth`):

```
Browser (staff-web.example.com)
    ├── Staff PIN login → JWT access token → localStorage
    ├── `Authorization: Bearer <jwt>` header on every request   ✅ WORKS
    ├── Refresh: httpOnly cookie `ff_user_refresh` via `credentials: 'include'`  ❌ BROKEN
    └── CORS: `app.use(cors())` with no options → origin=*, no credentials   ❌ BROKEN
```

### Rider PWA — does not exist yet

No Rider client code exists in the repository. Only the customer QR-PWA (`qr-pwa/`) exists, and it uses Supabase directly for guest ordering.

---

## 2. Answering the required questions

### 1. Should a browser/Rider client receive a device credential at all?

**Yes for Staff Web and Rider. No for QR-PWA (customer).**

- Staff Web and Rider are operated by restaurant staff at fixed terminals (POS terminals, kitchen displays, delivery tablets). These are trusted machines that deserve device credential binding.
- QR-PWA is a guest-facing ordering interface with no staff authentication. Device auth is not applicable.

### 2. If yes, exactly when and how?

The device credential should be issued through the existing pairing flow, then stored as an httpOnly cookie:

```
Manager logs in
    ↓
Manager generates pairing code at POST /api/pairing/generate
    ↓
Manager enters code on the target terminal
    ↓
POST /api/pairing/verify (manager role required) → device created as PENDING
    ↓
Manager approves at POST /api/pairing/devices/:id/approve
    ↓
Device transitions to ACTIVE
    ↓
Browser stores auth_token in httpOnly cookie via issueDeviceCookie()
```

**Current gap**: `issueDeviceCookie()` (`src/api/middleware/deviceAuthMiddleware.ts:68`) is defined but **never called**. The token is returned in the response body instead. For browsers, the token must be set server-side via Set-Cookie.

### 3. Can httpOnly/Secure/SameSite cookies work with the planned cloud domain architecture?

**Electron: Yes.** Same-origin, no CORS constraints.

**Browser: No — currently broken.** Two issues:

1. **CORS configuration** (`src/api/server.ts:374`): `app.use(cors())` with no options defaults to `Access-Control-Allow-Origin: *` with NO `credentials: true`. This means httpOnly cookies are **never sent** in cross-origin browser requests.

2. **fetch credentials** (`src/shared/lib/authInterceptor.ts:118`): `fetchWithAuth` does not call `send(url, { ...options, credentials: 'include' })`. While `ownerSession.ts` correctly uses `credentials: 'include'` for refresh, regular API calls in `authInterceptor.ts` do not.

**Fix needed**: Set `cors({ origin: ['https://app.fireflow.com', 'wss://app.fireflow.com'], credentials: true })` and add `credentials: 'include'` to `fetchWithAuth`.

### 4. How does device identity combine with the existing staff/user JWT?

Two independent middlewares, composable in any order:

| Middleware | Sets on `req` | Answers |
|------------|--------------|---------|
| `authMiddleware` | `req.staffId`, `req.role`, `req.restaurantId` | "Who is the person?" |
| `deviceAuthMiddleware` | `req.deviceId`, `req.deviceRestaurantId`, `req.deviceStaffId`, `req.deviceStatus` | "Which trusted machine?" |

Key property: `deviceAuthMiddleware` **does not set** `req.staffId` or `req.role` (`src/api/middleware/deviceAuthMiddleware.ts:60-63`). This is verified by tests. A device credential alone cannot authorize staff-level operations — it only establishes machine identity.

### 5. What prevents a device credential from being used without staff authorization?

1. `deviceAuthMiddleware` only sets device context fields (`deviceId`, `deviceRestaurantId`, `deviceStaffId`, `deviceStatus`). It does **not** set `staffId` or `role`.
2. Routes that require staff authorization use `authMiddleware` which validates the JWT `Authorization: Bearer` header.
3. The only routes behind `deviceAuthMiddleware` alone are:
   - `GET /api/pairing/devices/:deviceId/token` (device "who am I" endpoint)
   - This route only returns device metadata, not staff-authorization data.
4. `StaffDeviceService.isTrusted()` checks `device_status === 'ACTIVE'` before granting PIN-auth trust.

### 6. What happens after device revocation?

1. `revokeDevice()` sets `device_status = 'REVOKED'` and `is_active = false` on `registered_devices`.
2. `validateDeviceToken()` queries `is_active: true AND device_status: 'ACTIVE'` → REVOKED devices are excluded.
3. `deviceAuthMiddleware` calls `validateDeviceToken()` → returns null → returns 401 `DEVICE_AUTH_INVALID`.
4. `StaffDeviceService.isTrusted()` checks `device_status === 'ACTIVE'` → REVOKED devices cannot establish PIN trust.
5. Revocation is permanent (no "un-revoke" path) — a new pairing is required for re-enrollment.

### 7. Smallest implementation before Rider/Web deployment

| # | Change | File | Reason |
|---|--------|------|--------|
| 1 | Enable CORS credentials | `src/api/server.ts:374` | httpOnly cookies won't work cross-origin without `credentials: true` |
| 2 | Add `credentials: 'include'` to fetchWithAuth | `src/shared/lib/authInterceptor.ts:118` | Regular API calls need cookie + header |
| 3 | Call `issueDeviceCookie()` in `/api/pairing/verify` route | `src/api/server.ts:4857` | Device credential must be set as httpOnly cookie, not returned in body |
| 4 | Document the device/staff auth composition model | `docs/architecture/` | So Rider developers know the pattern |

---

## 3. What to defer

1. **Indexed device-token lookup** — `validateDeviceToken()` currently iterates all ACTIVE devices with bcrypt.compare. This is correct but O(n) per auth request. Defer until performance data justifies the schema change.

2. **OS keychain integration** — `keytar` is not in dependencies. The current per-installation key stored at `userData/secret.key` with `0o600` permissions is acceptable for v1 but doesn't protect against process-scoped attacks.

3. **Rider PWA client** — Does not exist yet. Device auth for Rider can be deferred until the Rider client is started.

4. **Browser device fingerprint standardization** — `src/shared/lib/deviceFingerprint.ts` uses SHA-256 (32 bytes) while `PairingService.ts` uses `crypto.randomBytes(32).toString('hex')` for device fingerprints. Not a security issue but worth reconciling later.

---

## 4. Recommended minimal 07c

1. Fix CORS → `credentials: true` with trusted origins
2. Fix `fetchWithAuth` → `credentials: 'include'`
3. Call `issueDeviceCookie()` in the verify route
4. Add a static assertion in `task-07b-device-security.test.ts` that `issueDeviceCookie` is called from server.ts

Do NOT:
- Add device auth to QR-PWA (customer guest flow)
- Add device auth to browser flows without the CORS fix
- Store device tokens in localStorage (must be httpOnly)
