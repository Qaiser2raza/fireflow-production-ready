import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';

const PROTECTED_SHOWCASE_SLUG = 'fireflow-showcase';
const FIXTURE_SLUG_PREFIX = 'fireflow-test-';

declare const fixtureHandleBrand: unique symbol;
export type FixtureTenantHandle = { readonly [fixtureHandleBrand]: true };
export type FixtureRestaurantCreateData = Omit<Prisma.restaurantsUncheckedCreateInput, 'id' | 'slug'>;
export type FixtureRestaurant = Awaited<ReturnType<PrismaClient['restaurants']['create']>>;

export interface FixtureCleanupScope {
    createRestaurant(data: FixtureRestaurantCreateData): Promise<{ tenant: FixtureRestaurant; handle: FixtureTenantHandle }>;
    cleanup(handle: FixtureTenantHandle): Promise<void>;
    close(): Promise<void>;
}

type ScopeState = {
    status: 'open' | 'closing' | 'closed';
    handles: Set<FixtureTenantHandle>;
    creations: Set<Promise<unknown>>;
    cleanups: Set<Promise<void>>;
    closePromise?: Promise<void>;
};

const scopeStates = new WeakMap<object, ScopeState>();
const handleStates = new WeakMap<object, { scope: object; restaurantId: string }>();

async function deleteFixtureTenant(prisma: PrismaClient, restaurantId: string): Promise<void> {
    await prisma.$transaction(async (tx) => {
        // Server-side statement cancellation plus an interactive-transaction
        // deadline bound lock waits and roll back the whole fixture deletion.
        await tx.$executeRaw`SET LOCAL statement_timeout = '45000ms'`;
        const lockedTenants = await tx.$queryRaw<Array<{ id: string; slug: string }>>`
            SELECT "id", "slug"
            FROM "restaurants"
            WHERE "id" = CAST(${restaurantId} AS uuid)
            FOR UPDATE
        `;
        if (lockedTenants.length !== 1) {
            throw new Error('Cleanup refused: registered fixture tenant no longer exists.');
        }
        const tenant = lockedTenants[0];
        if (tenant.slug === PROTECTED_SHOWCASE_SLUG) {
            throw new Error('Cleanup refused: FireFlow showcase tenant is protected.');
        }

        const tenantId = tenant.id;
        const staffRows = await tx.staff.findMany({ where: { restaurant_id: tenantId }, select: { id: true } });
        const staffIds = staffRows.map((row) => row.id);
        const deletions = [
            tx.refresh_tokens.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.email_verification_tokens.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.order_items.deleteMany({ where: { orders: { restaurant_id: tenantId } } }),
            tx.fire_batches.deleteMany({ where: { orders: { restaurant_id: tenantId } } }),
            tx.order_intelligence.deleteMany({ where: { orders: { restaurant_id: tenantId } } }),
            tx.dine_in_orders.deleteMany({ where: { orders: { restaurant_id: tenantId } } }),
            tx.takeaway_orders.deleteMany({ where: { orders: { restaurant_id: tenantId } } }),
            tx.delivery_orders.deleteMany({ where: { orders: { restaurant_id: tenantId } } }),
            tx.reservation_orders.deleteMany({ where: { orders: { restaurant_id: tenantId } } }),
            tx.payment_attempts.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.payments.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.refunds.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.fiscal_attempts.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.fiscal_documents.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.integration_deliveries.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.integrations.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.outbox.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.transactions.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.order_type_defaults.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.approval_logs.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.customer_ledgers.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.orders.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.menu_item_variants.deleteMany({ where: { menu_items: { restaurant_id: tenantId } } }),
            tx.recipe_items.deleteMany({ where: { menu_items: { restaurant_id: tenantId } } }),
            tx.menu_items.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.menu_categories.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.stock_movements.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.stock_count_lines.deleteMany({ where: { stock_counts: { restaurant_id: tenantId } } }),
            tx.stock_counts.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.purchase_order_items.deleteMany({ where: { purchase_orders: { restaurant_id: tenantId } } }),
            tx.purchase_orders.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.recipe_items.deleteMany({ where: { inventory_items: { restaurant_id: tenantId } } }),
            tx.inventory_items.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.supplier_ledgers.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.suppliers.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.vendors.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.journal_entry_lines.deleteMany({ where: { journal_entries: { restaurant_id: tenantId } } }),
            tx.journal_entries.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.ledger_entries.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.chart_of_accounts.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.customer_addresses.deleteMany({ where: { customers: { restaurant_id: tenantId } } }),
            tx.customers.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.cashier_shift_logs.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.cashier_sessions.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.finance_entries.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.shift_sessions.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.staff_wallet_logs.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.staff_password_reset_tokens.deleteMany({ where: { staff_id: { in: staffIds } } }),
            tx.installation_logs.deleteMany({ where: { staff: { restaurant_id: tenantId } } }),
            tx.rider_settlements.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.rider_shifts.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.staff_devices.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.registered_devices.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.pairing_codes.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.printers.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.tables.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.sections.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.stations.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.reservations.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.parked_orders.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.payouts.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.expenses.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.security_events.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.support_sessions.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.system_logs.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.audit_logs.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.fbr_sync_logs.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.license_keys.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.subscription_payments.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.subscription_events.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.memberships.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.user_sessions.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.owner_invites.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.staff.deleteMany({ where: { restaurant_id: tenantId } }),
            tx.restaurant_features.deleteMany({ where: { restaurant_id: tenantId } }),
        ];
        for (const deletion of deletions) await deletion;
        const tenantDeletion = await tx.restaurants.deleteMany({
            where: { id: tenantId, slug: { not: PROTECTED_SHOWCASE_SLUG } },
        });
        if (tenantDeletion.count !== 1) {
            throw new Error('Fixture cleanup refused: tenant was protected or missing.');
        }
    }, { maxWait: 5_000, timeout: 60_000 });
}

export function createFixtureCleanupScope(prisma: PrismaClient): FixtureCleanupScope {
    const identity = {};
    const scope: FixtureCleanupScope = Object.freeze({
        async createRestaurant(data: FixtureRestaurantCreateData) {
            const state = scopeStates.get(identity);
            if (!state || state.status !== 'open') {
                throw new Error('Fixture creation refused: scope is not open.');
            }
            if (!data || Object.prototype.hasOwnProperty.call(data, 'id') || Object.prototype.hasOwnProperty.call(data, 'slug')) {
                throw new Error('Fixture creation refused: id and slug are managed by the fixture scope.');
            }

            const creation = (async () => {
                const slug = `${FIXTURE_SLUG_PREFIX}${randomUUID()}`;
                if (slug === PROTECTED_SHOWCASE_SLUG) throw new Error('Fixture creation refused: reserved slug.');
                const tenant = await prisma.restaurants.create({ data: { ...data, slug } });
                const handle = Object.freeze({}) as FixtureTenantHandle;
                handleStates.set(handle as object, { scope: identity, restaurantId: tenant.id });
                state.handles.add(handle);
                return { tenant, handle };
            })();
            state.creations.add(creation);
            try {
                return await creation;
            } finally {
                state.creations.delete(creation);
            }
        },
        async cleanup(handle: FixtureTenantHandle) {
            const state = scopeStates.get(identity);
            const fixture = handle && handleStates.get(handle as object);
            if (!state || state.status !== 'open' || !fixture || fixture.scope !== identity || !state.handles.has(handle)) {
                throw new Error('Cleanup refused: invalid, foreign, consumed, or closed-scope fixture handle.');
            }
            const cleanup = (async () => {
                await deleteFixtureTenant(prisma, fixture.restaurantId);
                // Consume only after commit. A failed or timed-out transaction
                // leaves this registered handle retryable by this same scope.
                state.handles.delete(handle);
                handleStates.delete(handle as object);
            })();
            state.cleanups.add(cleanup);
            try {
                await cleanup;
            } finally {
                state.cleanups.delete(cleanup);
            }
        },
        async close() {
            const state = scopeStates.get(identity);
            if (!state) throw new Error('Fixture scope is invalid.');
            if (state.status === 'closed') return;
            if (state.closePromise) return state.closePromise;

            state.status = 'closing';
            const closing = (async () => {
                await Promise.allSettled([...state.creations]);
                await Promise.allSettled([...state.cleanups]);
                const failures: unknown[] = [];
                for (const handle of [...state.handles]) {
                    const fixture = handleStates.get(handle as object);
                    if (!fixture || fixture.scope !== identity) {
                        failures.push(new Error('Fixture scope contains an invalid cleanup handle.'));
                        continue;
                    }
                    try {
                        await deleteFixtureTenant(prisma, fixture.restaurantId);
                        state.handles.delete(handle);
                        handleStates.delete(handle as object);
                    } catch (error) {
                        failures.push(error);
                    }
                }
                if (failures.length > 0) {
                    throw new AggregateError(failures, `Fixture scope cleanup failed for ${failures.length} fixture(s).`);
                }
                state.status = 'closed';
            })();
            state.closePromise = closing;
            try {
                await closing;
            } catch (error) {
                state.closePromise = undefined;
                throw error;
            }
        },
    });
    scopeStates.set(identity, { status: 'open', handles: new Set(), creations: new Set(), cleanups: new Set() });
    return scope;
}
