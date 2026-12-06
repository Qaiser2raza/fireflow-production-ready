const DEVICE_ID_KEY = 'fireflow-device-id';
const TERMINAL_TRUST_KEY = 'fireflow-terminal-trust';
export const TERMINAL_TRUST_CHANGED_EVENT = 'fireflow:terminal-trust-changed';

export interface TrustedStaffMember {
  id: string;
  name: string;
  email: string | null;
  role: string;
  image?: string | null;
  must_change_pin?: boolean;
  pin_expires_at?: string | null;
}

interface StoredTerminalTrust {
  restaurantId: string;
  trusted: boolean;
  staffRoster: TrustedStaffMember[];
}

export interface DeviceMetadata {
  deviceFingerprint: string;
  deviceName: string;
  deviceType: 'DESKTOP' | 'TABLET' | 'MOBILE';
}

const DEVICE_META_KEY = 'fireflow-device-meta';

/** Detect device type from user agent. */
function detectDeviceType(): 'DESKTOP' | 'TABLET' | 'MOBILE' {
  if (typeof navigator === 'undefined') return 'DESKTOP';
  const ua = navigator.userAgent.toLowerCase();
  const isTablet = /ipad|tablet|(android(?!.*mobile))/i.test(ua);
  const isMobile = /mobile|android|iphone|ipod|blackberry|iemobile|opera mini/i.test(ua);
  if (isTablet) return 'TABLET';
  if (isMobile) return 'MOBILE';
  return 'DESKTOP';
}

/** Persist device metadata to IndexedDB (idb) so iOS/mobile keep stable identity across sessions. */
async function persistDeviceMetaToIndexedDB(meta: DeviceMetadata): Promise<void> {
  if (typeof window === 'undefined' || !window.indexedDB) return;
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = window.indexedDB.open('FireflowDeviceMeta', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ key: DEVICE_META_KEY, ...meta });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // IndexedDB may be blocked/quota-exceeded; localStorage is the fallback.
  }
}

/** Read device metadata from IndexedDB. */
async function readDeviceMetaFromIndexedDB(): Promise<DeviceMetadata | null> {
  if (typeof window === 'undefined' || !window.indexedDB) return null;
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = window.indexedDB.open('FireflowDeviceMeta', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction('meta', 'readonly');
    const record = await new Promise<any>((resolve, reject) => {
      const r = tx.objectStore('meta').get(DEVICE_META_KEY);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    db.close();
    return record || null;
  } catch {
    return null;
  }
}

/** Single SHA-256 browser-local pseudonymous terminal identifier used everywhere. */
export async function getTrustedDeviceFingerprint(): Promise<string | null> {
  if (typeof window === 'undefined' || !window.crypto?.subtle) return null;
  let deviceId = localStorage.getItem(DEVICE_ID_KEY);
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    localStorage.setItem(DEVICE_ID_KEY, deviceId);
  }
  const source = [
    deviceId,
    navigator.userAgent,
    screen.width,
    screen.height,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  ].join('|');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Returns stable device metadata (fingerprint + name + type) for all browsers/devices.
 * Persists device identifier in both localStorage and IndexedDB so iOS/mobile
 * browsers keep stable device identity across sessions.
 */
export async function getDeviceMetadata(): Promise<DeviceMetadata> {
  // Try IndexedDB first (iOS/mobile stability)
  const indexedMeta = await readDeviceMetaFromIndexedDB();
  if (indexedMeta) {
    // Ensure localStorage has the same fingerprint
    if (!localStorage.getItem(DEVICE_ID_KEY)) {
      localStorage.setItem(DEVICE_ID_KEY, indexedMeta.deviceFingerprint);
    }
    return indexedMeta;
  }

  const fingerprint = await getTrustedDeviceFingerprint();
  if (!fingerprint) {
    // Fallback: generate a random fingerprint
    const fallback = crypto.randomUUID().replace(/-/g, '').slice(0, 64);
    const meta: DeviceMetadata = {
      deviceFingerprint: fallback,
      deviceName: getDeviceName(),
      deviceType: detectDeviceType(),
    };
    await persistDeviceMetaToIndexedDB(meta);
    return meta;
  }

  const meta: DeviceMetadata = {
    deviceFingerprint: fingerprint,
    deviceName: getDeviceName(),
    deviceType: detectDeviceType(),
  };
  await persistDeviceMetaToIndexedDB(meta);
  return meta;
}

export function getDeviceName(): string {
  if (typeof navigator === 'undefined') return 'FireFlow Terminal';
  return navigator.userAgent.slice(0, 100);
}

function readStoredTrust(): StoredTerminalTrust | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(TERMINAL_TRUST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.restaurantId !== 'string') return null;
    return {
      restaurantId: parsed.restaurantId,
      trusted: parsed.trusted === true,
      staffRoster: Array.isArray(parsed.staffRoster) ? parsed.staffRoster : [],
    };
  } catch {
    return null;
  }
}

function emitTrustChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(TERMINAL_TRUST_CHANGED_EVENT));
  }
}

/**
 * Verified client gate for PIN fast-switching and upcoming offline POS queue.
 * True ONLY when the backend explicitly confirmed this SHA-256 terminal
 * fingerprint is ACTIVE for the currently active restaurant.
 */
export function isTerminalTrusted(restaurantId?: string | null): boolean {
  if (typeof window === 'undefined') return false;
  const activeRestaurantId = restaurantId ?? localStorage.getItem('restaurant_id');
  if (!activeRestaurantId) return false;
  const stored = readStoredTrust();
  return Boolean(stored && stored.restaurantId === activeRestaurantId && stored.trusted === true);
}

export function getCachedTerminalRoster(restaurantId?: string | null): TrustedStaffMember[] {
  if (typeof window === 'undefined') return [];
  const activeRestaurantId = restaurantId ?? localStorage.getItem('restaurant_id');
  if (!activeRestaurantId) return [];
  const stored = readStoredTrust();
  if (!stored || stored.restaurantId !== activeRestaurantId || !stored.trusted) return [];
  return stored.staffRoster;
}

export function setTerminalTrustState(
  restaurantId: string | null,
  trusted: boolean,
  staffRoster?: TrustedStaffMember[]
): void {
  if (typeof window === 'undefined') return;
  if (!restaurantId) {
    localStorage.removeItem(TERMINAL_TRUST_KEY);
    emitTrustChanged();
    return;
  }
  const previous = readStoredTrust();
  const nextRoster = trusted
    ? (staffRoster ?? (previous?.restaurantId === restaurantId ? previous.staffRoster : []))
    : [];
  localStorage.setItem(
    TERMINAL_TRUST_KEY,
    JSON.stringify({ restaurantId, trusted, staffRoster: nextRoster })
  );
  emitTrustChanged();
}

export function clearTerminalTrustState(): void {
  if (typeof window === 'undefined') return;
  localStorage.removeItem(TERMINAL_TRUST_KEY);
  emitTrustChanged();
}

/** Synchronizes browser terminal trust state with GET /api/terminals/status. */
export async function syncTerminalTrust(
  restaurantId: string
): Promise<{ trusted: boolean; staff_roster: TrustedStaffMember[] }> {
  if (typeof window === 'undefined') return { trusted: false, staff_roster: [] };
  const fingerprint = await getTrustedDeviceFingerprint();
  if (!fingerprint) {
    setTerminalTrustState(restaurantId, false, []);
    return { trusted: false, staff_roster: [] };
  }

  const token = localStorage.getItem('accessToken');
  if (!token) {
    return { trusted: isTerminalTrusted(restaurantId), staff_roster: getCachedTerminalRoster(restaurantId) };
  }

  try {
    const res = await fetch(`/api/terminals/status?device_fingerprint=${encodeURIComponent(fingerprint)}`, {
      headers: { Authorization: `Bearer ${token}` },
      credentials: 'include',
    });
    if (!res.ok) {
      return { trusted: isTerminalTrusted(restaurantId), staff_roster: getCachedTerminalRoster(restaurantId) };
    }
    const data = await res.json();
    const trusted = data?.trusted === true;
    const staff_roster = Array.isArray(data?.staff_roster) ? data.staff_roster : [];
    setTerminalTrustState(restaurantId, trusted, staff_roster);
    return { trusted, staff_roster };
  } catch {
    return { trusted: isTerminalTrusted(restaurantId), staff_roster: getCachedTerminalRoster(restaurantId) };
  }
}
