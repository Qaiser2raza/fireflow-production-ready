/**
 * Task 04-3 — short-lived cache for derived tenant access.
 *
 * `getTenantAccess` is a database read, and the edge middleware runs on every
 * request. The cache keeps a 30 s window so a burst of requests does not become a
 * burst of queries, and it is invalidated explicitly whenever the status writer
 * commits — so a suspension applies to the very next write in the same process
 * rather than up to 30 s later.
 *
 * The cache is deliberately a plain in-process Map: one API process, one truth.
 * `invalidateTenantAccessCache` is called by the single status writer and by the
 * 04c payment confirmation, which are the only two places a status changes.
 */
import type { PrismaClient } from '@prisma/client';
import { getTenantAccess, TenantNotFoundError, type TenantAccess } from './getTenantAccess';

export const TENANT_ACCESS_CACHE_TTL_MS = 30_000;

interface CacheEntry {
  access: TenantAccess;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

/** Exposed for tests: drops the whole cache. */
export function clearTenantAccessCache(): void {
  cache.clear();
}

/**
 * Invalidates one tenant, or every tenant when no id is given.
 *
 * A tenant that no longer exists is removed rather than cached, so a deleted
 * tenant cannot keep whatever access it last had.
 */
export function invalidateTenantAccessCache(restaurantId?: string | null): void {
  if (!restaurantId) {
    cache.clear();
    return;
  }
  cache.delete(restaurantId);
}

export async function getCachedTenantAccess(
  db: PrismaClient,
  restaurantId: string,
  now?: Date
): Promise<TenantAccess> {
  const hit = cache.get(restaurantId);
  const clock = now ? now.getTime() : Date.now();
  if (hit && hit.expiresAt > clock) return hit.access;

  try {
    const access = await getTenantAccess(db, restaurantId, now);
    cache.set(restaurantId, { access, expiresAt: clock + TENANT_ACCESS_CACHE_TTL_MS });
    return access;
  } catch (error) {
    if (error instanceof TenantNotFoundError) {
      cache.delete(restaurantId);
      throw error;
    }
    throw error;
  }
}