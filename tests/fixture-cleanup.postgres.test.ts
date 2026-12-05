import './_test-db-guard';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { createFixtureCleanupScope } from './helpers/fixtureCleanup';

const prisma = new PrismaClient();
const observerPrisma = new PrismaClient();
const teardownPrisma = new PrismaClient();
const concurrentClientA = new PrismaClient();
const concurrentClientB = new PrismaClient();
const advisoryLockClient = new PrismaClient();

const OBSERVER_STATEMENT_TIMEOUT_MS = 1_000;
const OBSERVER_TRANSACTION_TIMEOUT_MS = 2_500;
const OBSERVER_CLIENT_WAIT_MS = 3_500;
const ACTIVITY_OBSERVATION_DEADLINE_MS = 15_000;
const PROCESS_WATCHDOG_MS = 28 * 60_000;
const disconnectPromises = new WeakMap<PrismaClient, Promise<void>>();

function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

type ActivityRow = {
    pid: number;
    query: string;
    wait_event_type: string | null;
    wait_event: string | null;
    blocking_pids: number[];
};

function disconnectClient(client: PrismaClient): Promise<void> {
    let disconnect = disconnectPromises.get(client);
    if (!disconnect) {
        try {
            disconnect = client.$disconnect();
        } catch (error) {
            disconnect = Promise.reject(error);
        }
        disconnectPromises.set(client, disconnect);
    }
    void disconnect.catch(() => undefined);
    return disconnect;
}

async function executeTeardownSql(action: (tx: any) => Promise<unknown>): Promise<unknown> {
    return teardownPrisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '3000ms'`;
        return action(tx);
    }, { maxWait: 2_000, timeout: 5_000 });
}

async function queryActivity(description: string, remainingMs: number): Promise<ActivityRow[]> {
    if (remainingMs <= 1_500) {
        throw new Error(`PostgreSQL activity observation deadline expired before ${description}; no lock evidence accepted.`);
    }
    const clientWaitMs = Math.min(OBSERVER_CLIENT_WAIT_MS, remainingMs);
    const transactionTimeoutMs = Math.min(OBSERVER_TRANSACTION_TIMEOUT_MS, clientWaitMs - 100);
    const maxWaitMs = Math.min(750, Math.floor(transactionTimeoutMs / 2));
    const query = observerPrisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${`${OBSERVER_STATEMENT_TIMEOUT_MS}ms`}, true)`;
        return tx.$queryRaw<ActivityRow[]>`
            SELECT pid, query, wait_event_type, wait_event, pg_blocking_pids(pid) AS blocking_pids
            FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> pg_backend_pid()
              AND wait_event_type = 'Lock'
        `;
    }, { maxWait: maxWaitMs, timeout: transactionTimeoutMs });
    void query.catch(() => undefined);

    let clientDeadlineExpired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clientDeadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            clientDeadlineExpired = true;
            // This closes the dedicated observer pool to interrupt its request;
            // PostgreSQL statement_timeout and Prisma's transaction timeout are
            // independent server/client cancellation bounds as well.
            void disconnectClient(observerPrisma);
            reject(new Error(`Observer client wait exceeded ${clientWaitMs}ms.`));
        }, clientWaitMs);
    });

    try {
        return await Promise.race([query, clientDeadline]);
    } catch (error) {
        const reason = clientDeadlineExpired
            ? `client deadline expired for ${description}; disconnect was requested, and the database outcome is unknown`
            : `PostgreSQL/Prisma observer query failed for ${description}; no lock evidence accepted`;
        throw new Error(reason, { cause: error });
    } finally {
        if (timer) clearTimeout(timer);
    }
}

async function waitForActivity(description: string, predicate: (row: ActivityRow) => boolean): Promise<ActivityRow> {
    const deadline = Date.now() + ACTIVITY_OBSERVATION_DEADLINE_MS;
    while (Date.now() < deadline) {
        const remainingMs = deadline - Date.now();
        const rows = await queryActivity(description, remainingMs);
        const match = rows.find(predicate);
        if (match) return match;
        // Poll for database state; the condition, not elapsed time, controls progress.
        await new Promise((resolve) => setTimeout(resolve, Math.min(20, Math.max(1, deadline - Date.now()))));
    }
    throw new Error(`Timed out waiting for PostgreSQL evidence: ${description}.`);
}

async function createRestrictiveChildren(restaurantId: string) {
    const suffix = randomUUID();
    const item = await prisma.inventory_items.create({
        data: { restaurant_id: restaurantId, name: `Fixture ${suffix}`, unit_of_measure: 'UNIT' },
    });
    const movement = await prisma.stock_movements.create({
        data: {
            restaurant_id: restaurantId,
            inventory_item_id: item.id,
            movement_type: 'RECEIVE',
            quantity: new Decimal(1),
            reference_type: 'FIXTURE_TEST',
            operation_key: `fixture-${suffix}`,
        },
    });

    const account = await prisma.chart_of_accounts.create({
        data: { restaurant_id: restaurantId, code: suffix.slice(0, 20), name: 'Fixture account', type: 'ASSET' },
    });
    const journal = await prisma.journal_entries.create({
        data: { restaurant_id: restaurantId, reference_type: 'FIXTURE_TEST', date: new Date(), description: 'Fixture cleanup test' },
    });
    const journalLine = await prisma.journal_entry_lines.create({
        data: {
            journal_entry_id: journal.id,
            account_id: account.id,
            reference_id: suffix,
            reference_type: 'FIXTURE_TEST',
        },
    });

    const order = await prisma.orders.create({
        data: { restaurant_id: restaurantId, type: 'DINE_IN', order_number: suffix.slice(0, 20) },
    });
    const payment = await prisma.payments.create({
        data: { restaurant_id: restaurantId, order_id: order.id, amount: new Decimal(1), provider: 'fixture-test' },
    });
    const paymentAttempt = await prisma.payment_attempts.create({
        data: {
            restaurant_id: restaurantId,
            payment_id: payment.id,
            provider: 'fixture-test',
            request_idempotency_key: `request-${suffix}`,
            provider_idempotency_key: `provider-${suffix}`,
            correlation_id: `correlation-${suffix}`,
        },
    });

    return { item, movement, account, journal, journalLine, order, payment, paymentAttempt };
}

async function expectChildrenAbsent(children: Awaited<ReturnType<typeof createRestrictiveChildren>>): Promise<void> {
    assert.equal(await prisma.stock_movements.count({ where: { id: children.movement.id } }), 0);
    assert.equal(await prisma.inventory_items.count({ where: { id: children.item.id } }), 0);
    assert.equal(await prisma.journal_entry_lines.count({ where: { id: children.journalLine.id } }), 0);
    assert.equal(await prisma.journal_entries.count({ where: { id: children.journal.id } }), 0);
    assert.equal(await prisma.chart_of_accounts.count({ where: { id: children.account.id } }), 0);
    assert.equal(await prisma.payment_attempts.count({ where: { id: children.paymentAttempt.id } }), 0);
    assert.equal(await prisma.payments.count({ where: { id: children.payment.id } }), 0);
    assert.equal(await prisma.orders.count({ where: { id: children.order.id } }), 0);
}

async function run(): Promise<void> {
    const rollbackSuffix = randomUUID().replace(/-/g, '');
    const concurrencySuffix = randomUUID().replace(/-/g, '');
    const rollbackFunction = `ff_fixture_reject_${rollbackSuffix}`;
    const rollbackTrigger = `ff_fixture_reject_${rollbackSuffix}`;
    const concurrencyFunction = `ff_fixture_hold_${concurrencySuffix}`;
    const concurrencyTrigger = `ff_fixture_hold_${concurrencySuffix}`;
    const targetScope = createFixtureCleanupScope(prisma);
    const unrelatedScope = createFixtureCleanupScope(prisma);
    const foreignScope = createFixtureCleanupScope(prisma);
    const showcaseScope = createFixtureCleanupScope(prisma);
    const rollbackScope = createFixtureCleanupScope(prisma);
    // The scope still owns one opaque handle, while this test-only facade routes
    // its two cleanup transactions to two distinct PrismaClient pools.
    let concurrentTransactionIndex = 0;
    const concurrentPrisma = {
        restaurants: concurrentClientA.restaurants,
        $transaction: (callback: any, options?: any) => {
            const client = concurrentTransactionIndex++ % 2 === 0 ? concurrentClientA : concurrentClientB;
            return client.$transaction(callback, options);
        },
    } as any;
    const concurrentScope = createFixtureCleanupScope(concurrentPrisma);
    const coordinatorReady = deferred<void>();
    const coordinatorRelease = deferred<void>();
    let coordinatorPromise: Promise<unknown> | undefined;
    let firstConcurrentCleanup: Promise<void> | undefined;
    let secondConcurrentCleanup: Promise<void> | undefined;
    let concurrentOutcomesObserved = false;
    let testFailure: unknown;
    const teardownFailures: unknown[] = [];
    const recordTeardownFailure = (error: unknown) => {
        teardownFailures.push(error);
        console.error('[fixture-cleanup.postgres] teardown failure:', error);
    };

    const attemptTeardown = async (
        label: string,
        action: () => Promise<unknown>,
        timeoutMs: number,
        onTimeout?: () => void,
    ) => {
        const operation = Promise.resolve().then(action);
        void operation.catch(() => undefined);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let expired = false;
        const deadline = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
                expired = true;
                try {
                    onTimeout?.();
                } catch (error) {
                    recordTeardownFailure(new Error(`${label} timeout cancellation request failed.`, { cause: error }));
                }
                reject(new Error(`${label} exceeded ${timeoutMs}ms; the underlying operation may still be active.`));
            }, timeoutMs);
        });
        try {
            await Promise.race([operation, deadline]);
        } catch (error) {
            const kind = expired ? 'timed out' : 'failed';
            recordTeardownFailure(new Error(`${label} ${kind}.`, { cause: error }));
        } finally {
            if (timer) clearTimeout(timer);
        }
    };

    try {
        const target = await targetScope.createRestaurant({ name: 'Fixture cleanup target' });
        const unrelated = await unrelatedScope.createRestaurant({ name: 'Unrelated preserved tenant' });
        await assert.rejects(() => foreignScope.cleanup(target.handle), /invalid, foreign, consumed, or closed-scope/);
        await assert.rejects(() => targetScope.cleanup({} as any), /invalid, foreign, consumed, or closed-scope/);
        await assert.rejects(() => targetScope.createRestaurant({ name: 'Existing tenant ID', id: unrelated.tenant.id } as any), /id and slug are managed/);
        const targetChildren = await createRestrictiveChildren(target.tenant.id);
        const unrelatedItem = await prisma.inventory_items.create({
            data: { restaurant_id: unrelated.tenant.id, name: 'Unrelated preserved item', unit_of_measure: 'UNIT' },
        });

        await targetScope.cleanup(target.handle);
        assert.equal(await prisma.restaurants.count({ where: { id: target.tenant.id } }), 0);
        await expectChildrenAbsent(targetChildren);
        assert.equal(await prisma.restaurants.count({ where: { id: unrelated.tenant.id } }), 1);
        assert.equal(await prisma.inventory_items.count({ where: { id: unrelatedItem.id, restaurant_id: unrelated.tenant.id } }), 1);

        await assert.rejects(() => targetScope.cleanup(target.handle), /invalid, foreign, consumed, or closed-scope/);
        await assert.rejects(() => unrelatedScope.cleanup(target.handle), /invalid, foreign, consumed, or closed-scope/);
        await assert.rejects(() => unrelatedScope.cleanup({} as any), /invalid, foreign, consumed, or closed-scope/);

        const showcaseExists = await prisma.restaurants.findUnique({ where: { slug: 'fireflow-showcase' }, select: { id: true } });
        assert.equal(showcaseExists, null, 'dedicated empty CI database must not already contain the showcase tenant');
        const showcase = await showcaseScope.createRestaurant({ name: 'Protected showcase fixture' });
        await prisma.restaurants.update({ where: { id: showcase.tenant.id }, data: { slug: 'fireflow-showcase' } });
        await assert.rejects(() => showcaseScope.cleanup(showcase.handle), /showcase tenant is protected/);
        assert.equal(await prisma.restaurants.count({ where: { id: showcase.tenant.id } }), 1);
        await prisma.restaurants.update({ where: { id: showcase.tenant.id }, data: { slug: showcase.tenant.slug } });
        await showcaseScope.close();

        const rollback = await rollbackScope.createRestaurant({ name: 'Rollback fixture' });
        const rollbackChildren = await createRestrictiveChildren(rollback.tenant.id);
        await prisma.$executeRawUnsafe(`
            CREATE FUNCTION public.${rollbackFunction}() RETURNS trigger
            LANGUAGE plpgsql AS $$
            BEGIN
                IF OLD.slug LIKE 'fireflow-test-%' THEN
                    RAISE EXCEPTION 'injected fixture cleanup failure';
                END IF;
                RETURN OLD;
            END;
            $$
        `);
        await prisma.$executeRawUnsafe(`
            CREATE TRIGGER ${rollbackTrigger}
            BEFORE DELETE ON public.restaurants
            FOR EACH ROW EXECUTE FUNCTION public.${rollbackFunction}()
        `);
        await assert.rejects(() => rollbackScope.cleanup(rollback.handle), /injected fixture cleanup failure/);
        assert.equal(await prisma.restaurants.count({ where: { id: rollback.tenant.id } }), 1);
        assert.equal(await prisma.stock_movements.count({ where: { id: rollbackChildren.movement.id } }), 1);
        assert.equal(await prisma.journal_entry_lines.count({ where: { id: rollbackChildren.journalLine.id } }), 1);
        assert.equal(await prisma.payment_attempts.count({ where: { id: rollbackChildren.paymentAttempt.id } }), 1);
        await prisma.$executeRawUnsafe(`DROP TRIGGER ${rollbackTrigger} ON public.restaurants`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION public.${rollbackFunction}()`);
        await rollbackScope.close();

        const concurrent = await concurrentScope.createRestaurant({ name: 'Concurrent cleanup fixture' });
        const concurrentChildren = await createRestrictiveChildren(concurrent.tenant.id);

        // The test-only trigger runs after fixtureCleanup's SELECT ... FOR UPDATE
        // and child deletions. It then waits on a transaction-scoped advisory lock
        // held by another backend, keeping the restaurant row locked for the probe.
        await prisma.$executeRawUnsafe(`
            CREATE FUNCTION public.${concurrencyFunction}() RETURNS trigger
            LANGUAGE plpgsql AS $$
            BEGIN
                IF OLD.id::text = TG_ARGV[0] THEN
                    PERFORM pg_advisory_xact_lock(hashtextextended(TG_ARGV[0], 0));
                END IF;
                RETURN OLD;
            END;
            $$
        `);
        await prisma.$executeRawUnsafe(`
            CREATE TRIGGER ${concurrencyTrigger}
            BEFORE DELETE ON public.restaurants
            FOR EACH ROW
            WHEN (OLD.id = '${concurrent.tenant.id}'::uuid)
            EXECUTE FUNCTION public.${concurrencyFunction}('${concurrent.tenant.id}')
        `);

        // Hold the trigger's advisory key on a dedicated PostgreSQL connection.
        coordinatorPromise = advisoryLockClient.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_lock(hashtextextended(${concurrent.tenant.id}, 0))`;
            coordinatorReady.resolve();
            await coordinatorRelease.promise;
            const unlocked = await tx.$queryRaw<Array<{ unlocked: boolean }>>`
                SELECT pg_advisory_unlock(hashtextextended(${concurrent.tenant.id}, 0)) AS unlocked
            `;
            assert.equal(unlocked[0]?.unlocked, true, 'coordinator releases the advisory lock');
        }, { timeout: 60_000 });
        void coordinatorPromise.catch((error) => coordinatorReady.reject(error));
        await coordinatorReady.promise;

        firstConcurrentCleanup = concurrentScope.cleanup(concurrent.handle);
        void firstConcurrentCleanup.catch(() => undefined);
        const firstBackend = await waitForActivity('first cleanup waiting in its fixture-specific trigger', (row) =>
            row.wait_event === 'advisory'
            && row.query.toLowerCase().startsWith('delete')
            && row.query.toLowerCase().includes('restaurants'));

        secondConcurrentCleanup = concurrentScope.cleanup(concurrent.handle);
        void secondConcurrentCleanup.catch(() => undefined);
        const secondBackend = await waitForActivity('second cleanup blocked by the first cleanup on FOR UPDATE', (row) =>
            row.query.toLowerCase().includes('for update')
            && row.query.toLowerCase().includes('restaurants')
            && row.blocking_pids.map(Number).includes(Number(firstBackend.pid)));

        assert.notEqual(Number(firstBackend.pid), Number(secondBackend.pid), 'cleanup attempts use separate PostgreSQL backends');
        assert.ok(secondBackend.blocking_pids.map(Number).includes(Number(firstBackend.pid)),
            'pg_blocking_pids identifies the first transaction as the second transaction blocker');

        // Releasing the coordinator lets A commit; B then resumes its SELECT FOR
        // UPDATE, sees no row, and fails through the helper's missing-tenant guard.
        coordinatorRelease.resolve();
        await coordinatorPromise;
        const outcomes = await Promise.allSettled([firstConcurrentCleanup, secondConcurrentCleanup]);
        concurrentOutcomesObserved = true;
        assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
        assert.equal(outcomes.filter((outcome) => outcome.status === 'rejected').length, 1);
        const secondOutcome = outcomes[1];
        assert.equal(secondOutcome.status, 'rejected');
        if (secondOutcome.status === 'rejected') {
            assert.match(String(secondOutcome.reason), /registered fixture tenant no longer exists/);
        }
        assert.equal(await prisma.restaurants.count({ where: { id: concurrent.tenant.id } }), 0);
        await expectChildrenAbsent(concurrentChildren);
        assert.equal(await prisma.restaurants.count({ where: { id: unrelated.tenant.id } }), 1);
        assert.equal(await prisma.inventory_items.count({ where: { id: unrelatedItem.id, restaurant_id: unrelated.tenant.id } }), 1);
        await assert.rejects(() => concurrentScope.cleanup(concurrent.handle), /invalid, foreign, consumed, or closed-scope/);

        await assert.rejects(() => foreignScope.createRestaurant({ name: 'closed-scope check' }).then(async ({ handle }) => {
            await foreignScope.close();
            await foreignScope.cleanup(handle);
        }), /invalid, foreign, consumed, or closed-scope/);
        await assert.rejects(() => foreignScope.createRestaurant({ name: 'after close' }), /scope is not open/);

        console.log('fixture-cleanup.postgres: lifecycle, FK order, rollback, tenant isolation, and concurrency passed');
    } catch (error) {
        testFailure = error;
        // Emit the primary failure immediately in case a later teardown wait
        // reaches the process watchdog before the final AggregateError is built.
        console.error('[fixture-cleanup.postgres] primary test failure:', error);
    } finally {
        // Gate release is synchronous and first so a blocked transaction can
        // make progress before any other teardown operation waits.
        coordinatorRelease.resolve();

        if (coordinatorPromise) {
            await attemptTeardown('settle advisory lock coordinator', async () => { await coordinatorPromise; }, 10_000,
                () => { void disconnectClient(advisoryLockClient); });
        }

        const pendingCleanups = [firstConcurrentCleanup, secondConcurrentCleanup].filter(
            (pending): pending is Promise<void> => pending !== undefined,
        );
        if (pendingCleanups.length > 0) {
            await attemptTeardown('settle concurrent cleanup attempts', async () => {
                const results = await Promise.allSettled(pendingCleanups);
                if (!concurrentOutcomesObserved) {
                    for (const result of results) {
                        if (result.status === 'rejected') recordTeardownFailure(result.reason);
                    }
                }
            }, 65_000, () => {
                void disconnectClient(concurrentClientA);
                void disconnectClient(concurrentClientB);
            });
        }

        // Each DDL cleanup is a separate bounded transaction. A timeout requests
        // teardown-client disconnect; it does not claim the server operation was
        // canceled, and the disposable job service remains the final boundary.
        const dropTrigger = (trigger: string) => executeTeardownSql((tx) => tx.$executeRawUnsafe(
            `DROP TRIGGER IF EXISTS ${trigger} ON public.restaurants`,
        ));
        const dropFunction = (fn: string) => executeTeardownSql((tx) => tx.$executeRawUnsafe(
            `DROP FUNCTION IF EXISTS public.${fn}()`,
        ));

        await attemptTeardown('drop rollback test trigger', () => dropTrigger(rollbackTrigger), 7_000,
            () => { void disconnectClient(teardownPrisma); });
        await attemptTeardown('drop rollback test function', () => dropFunction(rollbackFunction), 7_000,
            () => { void disconnectClient(teardownPrisma); });
        await attemptTeardown('drop concurrency test trigger', () => dropTrigger(concurrencyTrigger), 7_000,
            () => { void disconnectClient(teardownPrisma); });
        await attemptTeardown('drop concurrency test function', () => dropFunction(concurrencyFunction), 7_000,
            () => { void disconnectClient(teardownPrisma); });

        const scopeClosures: Array<[string, ReturnType<typeof createFixtureCleanupScope>]> = [
            ['target fixture scope', targetScope],
            ['unrelated fixture scope', unrelatedScope],
            ['foreign fixture scope', foreignScope],
            ['showcase fixture scope', showcaseScope],
            ['rollback fixture scope', rollbackScope],
            ['concurrent fixture scope', concurrentScope],
        ];
        await Promise.all(scopeClosures.map(([label, scope]) => attemptTeardown(
            `close ${label}`,
            () => scope.close(),
            65_000,
            () => {
                void disconnectClient(prisma);
                void disconnectClient(concurrentClientA);
                void disconnectClient(concurrentClientB);
            }
        )));

        for (const [label, client] of [
            ['observer', observerPrisma],
            ['fixture setup and verification', prisma],
            ['teardown DDL', teardownPrisma],
            ['first cleanup', concurrentClientA],
            ['second cleanup', concurrentClientB],
            ['advisory-lock coordinator', advisoryLockClient],
        ] as const) {
            await attemptTeardown(`disconnect ${label} Prisma client`, () => disconnectClient(client), 5_000,
                () => { void disconnectClient(client); });
        }
    }

    if (testFailure && teardownFailures.length > 0) {
        throw new AggregateError([testFailure, ...teardownFailures], 'Integration test failed and one or more teardown actions also failed.');
    }
    if (testFailure) throw testFailure;
    if (teardownFailures.length > 0) throw new AggregateError(teardownFailures, 'Integration test teardown failed.');
}

const processWatchdog = setTimeout(() => {
    console.error('Hard deadline reached: unresolved PostgreSQL work may remain; terminating this isolated test process.');
    process.exit(1);
}, PROCESS_WATCHDOG_MS);

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => clearTimeout(processWatchdog));
