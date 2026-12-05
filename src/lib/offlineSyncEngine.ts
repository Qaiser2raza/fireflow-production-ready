import {
  getPendingMutations,
  markMutationSynced,
  markMutationFailed,
  resetMutationPending,
  retryFailedMutations,
  getMutationStats
} from './offlineCache';

let flushLoopActive = false;
let loopInterval: ReturnType<typeof setInterval> | null = null;

/**
 * True while a flush pass is in-flight. Used by the UI status pill.
 */
export function isFlushActive(): boolean {
  return flushLoopActive;
}

/**
 * Flush the offline mutation queue in FIFO (createdAt) order for one restaurant.
 *
 * - 2xx      -> mark synced, dispatch fireflow:offline-queue-changed, onOrderSynced
 * - network  -> reset to PENDING (no retry burned), stop loop until next online
 * - 4xx/5xx  -> mark FAILED (burns retry), dispatch changed, continue next mutation
 */
export async function flushOfflineQueue(
  restaurantId: string,
  getAuthHeaders: () => Record<string, string>,
  onOrderSynced?: () => Promise<void> | void
): Promise<void> {
  if (flushLoopActive) return;
  flushLoopActive = true;

  try {
    while (true) {
      const pending = await getPendingMutations(restaurantId);
      if (pending.length === 0) break;

      const mutation = pending[0];
      let res: Response;
      try {
        res = await fetch(mutation.endpoint, {
          method: mutation.method,
          headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
          credentials: 'include',
          body: JSON.stringify(mutation.payload)
        });
      } catch (err: any) {
        // Network error: TypeError or thrown while offline. Reset to PENDING
        // WITHOUT burning retry count, then stop until the next online trigger.
        await resetMutationPending(mutation.mutationId);
        window.dispatchEvent(new CustomEvent('fireflow:offline-queue-changed'));
        break;
      }

      if (res.ok) {
        await markMutationSynced(mutation.mutationId);
        window.dispatchEvent(new CustomEvent('fireflow:offline-queue-changed'));
        await onOrderSynced?.();
        continue;
      }

      // HTTP 4xx / 5xx: mark failed so a rejected item never blocks FIFO.
      const errorMessage = `HTTP ${res.status}`;
      await markMutationFailed(mutation.mutationId, errorMessage);
      window.dispatchEvent(new CustomEvent('fireflow:offline-queue-changed'));
      continue;
    }
  } finally {
    flushLoopActive = false;
  }
}

/**
 * Start the background sync loop: flushes on the 'online' event and every
 * 10s while online and pending items exist. Returns a cleanup function.
 */
export function startOfflineSyncLoop(
  restaurantId: string,
  getAuthHeaders: () => Record<string, string>,
  onOrderSynced?: () => Promise<void> | void
): () => void {
  const trigger = () => {
    if (!navigator.onLine) return;
    if (flushLoopActive) return;
    void getPendingMutations(restaurantId).then((pending) => {
      if (pending.length > 0) {
        void flushOfflineQueue(restaurantId, getAuthHeaders, onOrderSynced);
      }
    });
  };

  window.addEventListener('online', trigger);
  loopInterval = setInterval(trigger, 10000);

  return (): void => {
    window.removeEventListener('online', trigger);
    if (loopInterval) {
      clearInterval(loopInterval);
      loopInterval = null;
    }
  };
}

/**
 * Retry every FAILED mutation (up to MAX_RETRY_COUNT) then immediately flush.
 */
export async function retryAndFlush(
  restaurantId: string,
  getAuthHeaders: () => Record<string, string>,
  onOrderSynced?: () => Promise<void> | void
): Promise<void> {
  await retryFailedMutations(restaurantId);
  await flushOfflineQueue(restaurantId, getAuthHeaders, onOrderSynced);
}

export { getMutationStats };
