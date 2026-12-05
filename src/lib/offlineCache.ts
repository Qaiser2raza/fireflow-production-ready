// ==========================================
// OFFLINE CACHE UTILITY (POLISHED VERSION)
// ==========================================
// Location: src/shared/lib/offlineCache.ts
// Changes: Added TTL, cleanup, and expiration handling

import { openDB, DBSchema, IDBPDatabase } from 'idb';
import { isTerminalTrusted } from '../shared/lib/deviceFingerprint';

interface CacheEntry<T> {
  value: T;
  expires: number;
}

export interface OfflineMutation {
  mutationId: string;
  restaurantId: string;
  type: 'CREATE_ORDER' | 'UPDATE_ORDER' | 'PROCESS_PAYMENT';
  orderId: string;
  endpoint: string;
  method: 'POST' | 'PUT' | 'PATCH';
  payload: Record<string, unknown>;
  createdAt: number;
  retryCount: number;
  status: 'PENDING' | 'SYNCING' | 'FAILED';
  lastError?: string;
}

interface CacheDB extends DBSchema {
  configs: {
    key: string;
    value: CacheEntry<any>;
  };
  orders: {
    key: string;
    value: CacheEntry<any>;
  };
  offline_mutations: {
    key: string;
    value: OfflineMutation;
    indexes: { 'by-createdAt': number; 'by-status': string };
  };
}

const DB_NAME = 'FireflowCache';
const DB_VERSION = 2;
const DEFAULT_TTL_DAYS = 7;
const MAX_RETRY_COUNT = 5;

let dbInstance: IDBPDatabase<CacheDB> | null = null;

/**
 * Initialize and get database instance
 */
async function getDB(): Promise<IDBPDatabase<CacheDB>> {
  if (dbInstance) return dbInstance;

  dbInstance = await openDB<CacheDB>(DB_NAME, DB_VERSION, {
    upgrade(db, oldVersion) {
      // Create object stores if they don't exist (fresh install)
      if (!db.objectStoreNames.contains('configs')) {
        db.createObjectStore('configs');
      }
      if (!db.objectStoreNames.contains('orders')) {
        db.createObjectStore('orders');
      }
      // v1 -> v2 migration: add the offline mutation queue store + indexes.
      // Existing configs/orders stores are preserved untouched.
      if (oldVersion < 2 && !db.objectStoreNames.contains('offline_mutations')) {
        const store = db.createObjectStore('offline_mutations', { keyPath: 'mutationId' });
        store.createIndex('by-createdAt', 'createdAt');
        store.createIndex('by-status', 'status');
      }
    },
  });

  return dbInstance;
}

/**
 * Save data to cache with TTL
 * @param ttlDays Time to live in days (default: 7)
 */
export async function cacheSet<T>(
  store: 'configs' | 'orders',
  key: string,
  value: T,
  ttlDays: number = DEFAULT_TTL_DAYS
): Promise<void> {
  try {
    const db = await getDB();
    const entry: CacheEntry<T> = {
      value,
      expires: Date.now() + ttlDays * 24 * 60 * 60 * 1000
    };
    await db.put(store, entry, key);
  } catch (error) {
    console.error(`Failed to cache ${store}/${key}:`, error);
  }
}

/**
 * Get data from cache (checks expiration)
 * Returns undefined if expired or not found
 */
export async function cacheGet<T>(
  store: 'configs' | 'orders',
  key: string
): Promise<T | undefined> {
  try {
    const db = await getDB();
    const entry = await db.get(store, key) as CacheEntry<T> | undefined;

    if (!entry) return undefined;

    // Check if expired
    if (Date.now() > entry.expires) {
      // Auto-cleanup expired entry
      await db.delete(store, key);
      return undefined;
    }

    return entry.value;
  } catch (error) {
    console.error(`Failed to read cache ${store}/${key}:`, error);
    return undefined;
  }
}

/**
 * Delete data from cache
 */
export async function cacheDelete(
  store: 'configs' | 'orders',
  key: string
): Promise<void> {
  try {
    const db = await getDB();
    await db.delete(store, key);
  } catch (error) {
    console.error(`Failed to delete cache ${store}/${key}:`, error);
  }
}

/**
 * Clear all data from a store
 */
export async function cacheClear(store: 'configs' | 'orders'): Promise<void> {
  try {
    const db = await getDB();
    await db.clear(store);
  } catch (error) {
    console.error(`Failed to clear cache ${store}:`, error);
  }
}

/**
 * Cleanup expired entries from cache
 * Should be called periodically (e.g., on app load)
 */
export async function cleanupExpiredCache(): Promise<number> {
  try {
    const db = await getDB();
    let deletedCount = 0;

    // Cleanup configs store
    const configTx = db.transaction('configs', 'readwrite');
    const configStore = configTx.objectStore('configs');
    const configKeys = await configStore.getAllKeys();

    for (const key of configKeys) {
      const entry = await configStore.get(key) as CacheEntry<any> | undefined;
      if (entry && Date.now() > entry.expires) {
        await configStore.delete(key);
        deletedCount++;
      }
    }

    await configTx.done;

    // Cleanup orders store
    const orderTx = db.transaction('orders', 'readwrite');
    const orderStore = orderTx.objectStore('orders');
    const orderKeys = await orderStore.getAllKeys();

    for (const key of orderKeys) {
      const entry = await orderStore.get(key) as CacheEntry<any> | undefined;
      if (entry && Date.now() > entry.expires) {
        await orderStore.delete(key);
        deletedCount++;
      }
    }

    await orderTx.done;

    console.log(`Cleaned up ${deletedCount} expired cache entries`);
    return deletedCount;
  } catch (error) {
    console.error('Failed to cleanup cache:', error);
    return 0;
  }
}

/**
 * Get cache statistics
 */
export async function getCacheStats(): Promise<{
  configsCount: number;
  ordersCount: number;
  totalSize: number;
}> {
  try {
    const db = await getDB();
    
    const configKeys = await db.getAllKeys('configs');
    const orderKeys = await db.getAllKeys('orders');

    // Estimate size (rough approximation)
    const configsSize = await db.getAll('configs');
    const ordersSize = await db.getAll('orders');
    const totalSize = JSON.stringify([...configsSize, ...ordersSize]).length;

    return {
      configsCount: configKeys.length,
      ordersCount: orderKeys.length,
      totalSize
    };
  } catch (error) {
    console.error('Failed to get cache stats:', error);
    return { configsCount: 0, ordersCount: 0, totalSize: 0 };
  }
}

/**
 * Check if browser is online
 */
export function isOnline(): boolean {
  return navigator.onLine;
}

/**
 * Create cache key for operations config
 */
export function getOperationsConfigKey(restaurantId: string): string {
  return `operations_${restaurantId}`;
}

/**
 * Initialize cache cleanup on app load
 * Call this once when app starts
 */
export async function initializeCache(): Promise<void> {
  try {
    await cleanupExpiredCache();
  } catch (error) {
    console.error('Failed to initialize cache:', error);
  }
}

/**
 * Enqueue an offline mutation for later sync. Generates a UUID mutationId,
 * stamps createdAt, sets retryCount = 0 and status = 'PENDING'.
 * Returns the assigned mutationId.
 */
export async function queueMutation(
  mutation: Omit<OfflineMutation, 'mutationId' | 'createdAt' | 'retryCount' | 'status'>
): Promise<string> {
  // Trusted-terminal guard: never queue an offline mutation on an untrusted
  // terminal. This keeps the offline queue writable only by terminals the
  // backend has explicitly paired/activated for this restaurant.
  if (!isTerminalTrusted(mutation.restaurantId)) {
    throw new Error('TERMINAL_NOT_TRUSTED');
  }

  const db = await getDB();
  const mutationId = crypto.randomUUID();
  const entry: OfflineMutation = {
    ...mutation,
    mutationId,
    createdAt: Date.now(),
    retryCount: 0,
    status: 'PENDING'
  };
  await db.put('offline_mutations', entry);
  return mutationId;
}

/**
 * Fetch all PENDING mutations in FIFO order (oldest createdAt first),
 * optionally scoped to one restaurant.
 */
export async function getPendingMutations(restaurantId?: string): Promise<OfflineMutation[]> {
  const db = await getDB();
  const tx = db.transaction('offline_mutations', 'readonly');
  const store = tx.objectStore('offline_mutations');
  const index = store.index('by-createdAt');
  const all = await index.getAll();
  await tx.done;
  let filtered = all.filter((m): m is OfflineMutation => m.status === 'PENDING');
  if (restaurantId) {
    filtered = filtered.filter((m) => m.restaurantId === restaurantId);
  }
  return filtered.sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Fetch the oldest PENDING mutation (head of the FIFO queue),
 * optionally scoped to one restaurant.
 */
export async function getNextMutation(restaurantId?: string): Promise<OfflineMutation | undefined> {
  const pending = await getPendingMutations(restaurantId);
  return pending[0];
}

/**
 * Mark a mutation as SYNCING (in-flight). No-op if the mutation does not exist.
 */
export async function markMutationSyncing(mutationId: string): Promise<void> {
  const db = await getDB();
  const existing = await db.get('offline_mutations', mutationId);
  if (!existing) return;
  existing.status = 'SYNCING';
  await db.put('offline_mutations', existing);
}

/**
 * Mark a mutation as synced by removing it from the queue. No-op if missing.
 */
export async function markMutationSynced(mutationId: string): Promise<void> {
  const db = await getDB();
  await db.delete('offline_mutations', mutationId);
}

/**
 * Mark a mutation as FAILED, increment retryCount and record lastError.
 * No-op if the mutation does not exist.
 */
export async function markMutationFailed(mutationId: string, lastError?: string): Promise<void> {
  const db = await getDB();
  const existing = await db.get('offline_mutations', mutationId);
  if (!existing) return;
  existing.status = 'FAILED';
  existing.retryCount += 1;
  existing.lastError = lastError;
  await db.put('offline_mutations', existing);
}

/**
 * Reset a FAILED mutation back to PENDING WITHOUT incrementing retryCount.
 * Used by the flush engine on transient network errors so a dropped connection
 * never burns a retry budget. No-op if the mutation does not exist.
 */
export async function resetMutationPending(mutationId: string): Promise<void> {
  const db = await getDB();
  const existing = await db.get('offline_mutations', mutationId);
  if (!existing) return;
  existing.status = 'PENDING';
  existing.lastError = undefined;
  await db.put('offline_mutations', existing);
}

/**
 * Reset FAILED mutations back to PENDING for retry (up to MAX_RETRY_COUNT).
 * Optionally scoped to one restaurant. Returns the mutations that were retried.
 */
export async function retryFailedMutations(restaurantId?: string): Promise<OfflineMutation[]> {
  const db = await getDB();
  const tx = db.transaction('offline_mutations', 'readwrite');
  const store = tx.objectStore('offline_mutations');
  const index = store.index('by-status');
  const failed = await index.getAll('FAILED');
  const retried: OfflineMutation[] = [];
  for (const m of failed) {
    if (restaurantId && m.restaurantId !== restaurantId) continue;
    if (m.retryCount >= MAX_RETRY_COUNT) continue;
    m.status = 'PENDING';
    m.lastError = undefined;
    await store.put(m);
    retried.push(m);
  }
  await tx.done;
  return retried;
}

/**
 * Return queue statistics: counts of PENDING / SYNCING / FAILED and total.
 */
export async function getMutationStats(): Promise<{
  pending: number;
  syncing: number;
  failed: number;
  total: number;
}> {
  const db = await getDB();
  const tx = db.transaction('offline_mutations', 'readonly');
  const store = tx.objectStore('offline_mutations');
  const all = await store.getAll();
  await tx.done;
  const pending = all.filter((m) => m.status === 'PENDING').length;
  const syncing = all.filter((m) => m.status === 'SYNCING').length;
  const failed = all.filter((m) => m.status === 'FAILED').length;
  return { pending, syncing, failed, total: all.length };
}