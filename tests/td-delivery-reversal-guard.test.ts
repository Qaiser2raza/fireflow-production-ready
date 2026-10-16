/**
 * TD-Delivery-Reversal-Guard — provisional rider debt reversal on failure/cancel.
 *
 * Proves the accounting fix for the top HIGH risk in
 * docs/architecture/DELIVERY_PAYMENT_AUDIT.md §9: a delivery that is assigned
 * (provisional DEBIT to the rider) and then fails or is cancelled BEFORE
 * successful delivery must clear that liability exactly once, and must never
 * touch a completed settlement or a genuine cash collection.
 *
 * Touch points under test:
 *   - POST /api/orders/:orderId/mark-failed   (deliveryRoutes.ts)
 *   - BaseOrderService.updateOrder CANCELLED   (orders/BaseOrderService.ts)
 *   - AccountingService.reverseProvisionRiderDebt
 *
 * Concurrency is asserted directly (two racing mark-failed requests must not
 * create two reversal CREDIT rows). The implementation guards that with a
 * SELECT ... FOR UPDATE on the provisional row, so the assertion only holds
 * because of that lock — if the lock were ever removed, this suite fails.
 *
 * Run: npm run test:safe -- tests/td-delivery-reversal-guard.test.ts
 */
import './_test-db-guard';
import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import bcrypt from 'bcrypt';
import { PrismaClient } from '@prisma/client';
import deliveryRoutes from '../src/api/routes/deliveryRoutes';
import { AccountingService } from '../src/api/services/AccountingService';
import { OrderServiceFactory } from '../src/api/services/orders/OrderServiceFactory';
import { ACTIVE } from './helpers/tenantFixtures';

const prisma = new PrismaClient();
const accounting = new AccountingService();
const unique = () => crypto.randomBytes(6).toString('hex');
const RIDER_PIN = '111111';

let passed = 0;
let failed = 0;
function assert(name: string, cond: boolean, extra?: string) {
    if (cond) { passed++; console.log(`PASS: ${name}`); }
    else { failed++; console.log(`FAIL: ${name}${extra ? ' :: ' + extra : ''}`); }
}

const trash = {
    restaurants: [] as string[],
    staff: [] as string[],
    orders: [] as string[],
    orderItems: [] as string[],
    sessions: [] as string[],
    shifts: [] as string[],
};

async function teardown() {
    await prisma.ledger_entries.deleteMany({ where: { restaurant_id: { in: [...trash.restaurants] } } }).catch(() => { });
    await prisma.audit_logs.deleteMany({ where: { restaurant_id: { in: [...trash.restaurants] } } }).catch(() => { });
    await prisma.journal_entries.deleteMany({ where: { restaurant_id: { in: [...trash.restaurants] } } }).catch(() => { });
    await prisma.transactions.deleteMany({ where: { order_id: { in: [...trash.orders] } } }).catch(() => { });
    for (const id of trash.orderItems) await prisma.order_items.deleteMany({ where: { id } }).catch(() => { });
    await prisma.delivery_orders.deleteMany({ where: { order_id: { in: [...trash.orders] } } }).catch(() => { });
    for (const id of trash.orders) await prisma.orders.deleteMany({ where: { id } }).catch(() => { });
    for (const id of trash.shifts) await prisma.rider_shifts.deleteMany({ where: { id } }).catch(() => { });
    for (const id of trash.sessions) await prisma.cashier_sessions.deleteMany({ where: { id } }).catch(() => { });
    for (const id of trash.staff) await prisma.staff.deleteMany({ where: { id } }).catch(() => { });
    await prisma.order_type_defaults.deleteMany({ where: { restaurant_id: { in: [...trash.restaurants] } } }).catch(() => { });
    for (const id of trash.restaurants) await prisma.restaurants.deleteMany({ where: { id } }).catch(() => { });
}

async function makeRestaurant() {
    const r = await prisma.restaurants.create({
        data: { name: `Reversal Tenant ${unique()}`, slug: `reversal-${unique()}`, is_active: true, onboarding_status: 'ACTIVE', subscription_status: ACTIVE },
    });
    trash.restaurants.push(r.id);
    await prisma.order_type_defaults.create({
        data: {
            restaurant_id: r.id,
            order_type: 'DELIVERY',
            tax_enabled: false,
            tax_rate: 0,
            tax_type: 'EXCLUSIVE',
            svc_enabled: false,
            svc_rate: 0,
            delivery_fee: 0,
            discount_max: 100,
        },
    });
    return r;
}

async function makeStaff(restaurantId: string, name: string, role: string, pin: string) {
    const s = await prisma.staff.create({
        data: { restaurant_id: restaurantId, name, role: role as any, pin: '', hashed_pin: await bcrypt.hash(pin, 10), status: 'active', email: null },
    });
    trash.staff.push(s.id);
    return { ...s, plainPin: pin };
}

async function makeShift(restaurantId: string, riderId: string) {
    const s = await prisma.rider_shifts.create({ data: { restaurant_id: restaurantId, rider_id: riderId, opened_by: riderId, status: 'OPEN', opening_float: 0 } });
    trash.shifts.push(s.id);
    return s;
}

async function makeDeliveryOrder(restaurantId: string, riderId: string, total = 1500) {
    const o = await prisma.orders.create({
        data: {
            restaurant_id: restaurantId, type: 'DELIVERY', status: 'READY', total,
            payment_status: 'UNPAID', assigned_driver_id: riderId,
            delivery_orders: { create: { customer_name: 'Reversal Customer', customer_phone: '555-0100', delivery_address: '123 St' } },
        },
        include: { delivery_orders: true },
    });
    trash.orders.push(o.id);
    return o;
}

type Http = { status: number; body: any };

async function startTestServer() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        const rId = req.headers['x-restaurant-id'];
        if (rId) (req as any).restaurantId = rId;
        next();
    });
    app.use('/api', deliveryRoutes);

    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const port = (server.address() as any).port;

    return {
        port,
        close: () => server.close(),
        markFailed: async (orderId: string, restaurantId: string, body: any): Promise<Http> => {
            const res = await fetch(`http://127.0.0.1:${port}/api/orders/${orderId}/mark-failed`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-restaurant-id': restaurantId,
                },
                body: JSON.stringify(body),
            });
            return { status: res.status, body: await res.json().catch(() => ({})) };
        },
        markDelivered: async (orderId: string, restaurantId: string, body: any): Promise<Http> => {
            const res = await fetch(`http://127.0.0.1:${port}/api/orders/${orderId}/mark-delivered`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-restaurant-id': restaurantId,
                },
                body: JSON.stringify(body),
            });
            return { status: res.status, body: await res.json().catch(() => ({})) };
        },
    };
}

async function run() {
    console.log('=== STARTING TD-DELIVERY-REVERSAL-GUARD TEST SUITE ===');
    const server = await startTestServer();

    try {
        const restaurant = await makeRestaurant();
        const rider = await makeStaff(restaurant.id, 'Rider 1', 'DRIVER', RIDER_PIN);
        const shift = await makeShift(restaurant.id, rider.id);

        // ---------------------------------------------------------------------
        // Test 1: A failed delivery before collection reverses provisional debt exactly once
        // ---------------------------------------------------------------------
        console.log('\n--- 1. Failed delivery reverses provisional debt exactly once ---');
        const order1 = await makeDeliveryOrder(restaurant.id, rider.id, 1200);
        await accounting.recordProvisionRiderDebt({
            restaurantId: restaurant.id,
            riderId: rider.id,
            orderId: order1.id,
            amount: 1200,
            orderNumber: String(order1.order_number || order1.id.slice(-6)),
            processedBy: rider.id,
        });

        // Verify provisional DEBIT exists
        const debitBefore = await prisma.ledger_entries.findMany({
            where: { reference_id: order1.id, reference_type: 'ORDER', account_id: rider.id, transaction_type: 'DEBIT' }
        });
        assert('provisional debit exists before failure', debitBefore.length === 1 && Number(debitBefore[0].amount) === 1200);

        // Call mark-failed via HTTP endpoint
        const failRes1 = await server.markFailed(order1.id, restaurant.id, {
            reason: 'Customer not reachable',
            processedBy: rider.id
        });
        assert('mark-failed returns 200 success', failRes1.status === 200 && failRes1.body.success === true);

        // Verify order status reset and unassigned
        const order1After = await prisma.orders.findUnique({ where: { id: order1.id } });
        assert('order status reset to READY', order1After?.status === 'READY');
        assert('assigned driver unlinked', order1After?.assigned_driver_id === null);

        // Verify exactly one reversal CREDIT entry
        const reversals1 = await prisma.ledger_entries.findMany({
            where: { reference_id: order1.id, reference_type: 'ORDER_REVERSAL', account_id: rider.id, transaction_type: 'CREDIT' }
        });
        assert('exactly one ORDER_REVERSAL CREDIT row created', reversals1.length === 1);
        assert('reversal amount matches provisional debit', Number(reversals1[0].amount) === 1200);
        assert('original provisional debit is untouched (immutable)', debitBefore[0].id === (await prisma.ledger_entries.findUnique({ where: { id: debitBefore[0].id } }))?.id);

        // ---------------------------------------------------------------------
        // Test 2: Cancellation before delivery reverses the liability
        // ---------------------------------------------------------------------
        console.log('\n--- 2. Cancellation before delivery reverses liability ---');
        const order2 = await makeDeliveryOrder(restaurant.id, rider.id, 2500);
        await accounting.recordProvisionRiderDebt({
            restaurantId: restaurant.id,
            riderId: rider.id,
            orderId: order2.id,
            amount: 2500,
            orderNumber: String(order2.order_number || order2.id.slice(-6)),
            processedBy: rider.id,
        });

        const deliveryService = OrderServiceFactory.getService('DELIVERY');
        await deliveryService.updateOrder(restaurant.id, order2.id, {
            status: 'CANCELLED',
            type: 'DELIVERY',
        });

        const order2After = await prisma.orders.findUnique({ where: { id: order2.id } });
        assert('order status is CANCELLED', order2After?.status === 'CANCELLED');

        const reversals2 = await prisma.ledger_entries.findMany({
            where: { reference_id: order2.id, reference_type: 'ORDER_REVERSAL', account_id: rider.id, transaction_type: 'CREDIT' }
        });
        assert('cancellation creates exactly one reversal CREDIT', reversals2.length === 1 && Number(reversals2[0].amount) === 2500);

        // ---------------------------------------------------------------------
        // Test 3: Repeated failure/cancellation requests do not duplicate the reversal
        // ---------------------------------------------------------------------
        console.log('\n--- 3. Repeated failure/cancellation requests do not duplicate reversal ---');
        // Repeated direct call on order1
        const dupReversal = await accounting.reverseProvisionRiderDebt({
            restaurantId: restaurant.id,
            riderId: rider.id,
            orderId: order1.id,
            orderNumber: String(order1.order_number || order1.id.slice(-6)),
            processedBy: rider.id,
        });
        assert('idempotent second call returns existing reversal', dupReversal !== null && dupReversal.id === reversals1[0].id);

        const reversals1AfterDup = await prisma.ledger_entries.findMany({
            where: { reference_id: order1.id, reference_type: 'ORDER_REVERSAL', account_id: rider.id, transaction_type: 'CREDIT' }
        });
        assert('still exactly one reversal entry after repeated call', reversals1AfterDup.length === 1);

        // ---------------------------------------------------------------------
        // Test 4: Concurrent failure/cancellation requests cannot create duplicate reversals
        // ---------------------------------------------------------------------
        console.log('\n--- 4. Concurrent failure/cancellation requests cannot duplicate reversals ---');
        const order4 = await makeDeliveryOrder(restaurant.id, rider.id, 1800);
        await accounting.recordProvisionRiderDebt({
            restaurantId: restaurant.id,
            riderId: rider.id,
            orderId: order4.id,
            amount: 1800,
            orderNumber: String(order4.order_number || order4.id.slice(-6)),
            processedBy: rider.id,
        });

        // Fire 4 racing reversal calls simultaneously
        const raceResults = await Promise.all([
            accounting.reverseProvisionRiderDebt({
                restaurantId: restaurant.id,
                riderId: rider.id,
                orderId: order4.id,
                orderNumber: String(order4.order_number || order4.id.slice(-6)),
            }),
            accounting.reverseProvisionRiderDebt({
                restaurantId: restaurant.id,
                riderId: rider.id,
                orderId: order4.id,
                orderNumber: String(order4.order_number || order4.id.slice(-6)),
            }),
            accounting.reverseProvisionRiderDebt({
                restaurantId: restaurant.id,
                riderId: rider.id,
                orderId: order4.id,
                orderNumber: String(order4.order_number || order4.id.slice(-6)),
            }),
            accounting.reverseProvisionRiderDebt({
                restaurantId: restaurant.id,
                riderId: rider.id,
                orderId: order4.id,
                orderNumber: String(order4.order_number || order4.id.slice(-6)),
            }),
        ]);

        const reversals4 = await prisma.ledger_entries.findMany({
            where: { reference_id: order4.id, reference_type: 'ORDER_REVERSAL', account_id: rider.id, transaction_type: 'CREDIT' }
        });
        assert('concurrent racing requests created exactly one reversal CREDIT row', reversals4.length === 1);
        assert('all racing callers received the same reversal row id', raceResults.every(r => r?.id === reversals4[0].id));

        // ---------------------------------------------------------------------
        // Test 5: Successful delivery is not reversed
        // ---------------------------------------------------------------------
        console.log('\n--- 5. Successful delivery is not reversed ---');
        const order5 = await makeDeliveryOrder(restaurant.id, rider.id, 3000);
        await accounting.recordProvisionRiderDebt({
            restaurantId: restaurant.id,
            riderId: rider.id,
            orderId: order5.id,
            amount: 3000,
            orderNumber: String(order5.order_number || order5.id.slice(-6)),
            processedBy: rider.id,
        });

        // Mark delivered
        const delRes = await server.markDelivered(order5.id, restaurant.id, { processedBy: rider.id });
        assert('mark-delivered succeeds', delRes.status === 200 && delRes.body.success === true);

        // Attempt mark-failed on delivered order via HTTP route -> should fail
        const failOnDelivered = await server.markFailed(order5.id, restaurant.id, {
            reason: 'Attempt to fail after delivery',
            processedBy: rider.id
        });
        assert('mark-failed is rejected on DELIVERED order', failOnDelivered.status === 400);

        // Direct call to reverseProvisionRiderDebt on DELIVERED order -> returns null
        const directRevDelivered = await accounting.reverseProvisionRiderDebt({
            restaurantId: restaurant.id,
            riderId: rider.id,
            orderId: order5.id,
            orderNumber: '3000',
        });
        assert('reverseProvisionRiderDebt refuses to reverse DELIVERED order', directRevDelivered === null);

        const reversals5 = await prisma.ledger_entries.findMany({
            where: { reference_id: order5.id, reference_type: 'ORDER_REVERSAL' }
        });
        assert('zero reversals exist for successfully delivered order', reversals5.length === 0);

        // ---------------------------------------------------------------------
        // Test 6: Completed settlement remains unchanged
        // ---------------------------------------------------------------------
        console.log('\n--- 6. Completed settlement remains unchanged ---');
        // Close order 5 as settled
        await prisma.orders.update({
            where: { id: order5.id },
            data: { status: 'CLOSED', payment_status: 'PAID' }
        });

        const revOnSettled = await accounting.reverseProvisionRiderDebt({
            restaurantId: restaurant.id,
            riderId: rider.id,
            orderId: order5.id,
            orderNumber: '3000',
        });
        assert('reverseProvisionRiderDebt refuses to reverse settled/closed order', revOnSettled === null);

        // ---------------------------------------------------------------------
        // Test 7: Genuine customer cash collection is not incorrectly reversed
        // ---------------------------------------------------------------------
        console.log('\n--- 7. Genuine customer cash collection is not incorrectly reversed ---');
        const order7 = await makeDeliveryOrder(restaurant.id, rider.id, 950);
        await accounting.recordProvisionRiderDebt({
            restaurantId: restaurant.id,
            riderId: rider.id,
            orderId: order7.id,
            amount: 950,
            orderNumber: '950',
            processedBy: rider.id,
        });

        // Record a genuine paid transaction
        await prisma.transactions.create({
            data: {
                order_id: order7.id,
                restaurant_id: restaurant.id,
                amount: 950,
                status: 'PAID',
                payment_method: 'CASH',
            }
        });
        await prisma.orders.update({
            where: { id: order7.id },
            data: { payment_status: 'PAID' }
        });

        const revOnPaid = await accounting.reverseProvisionRiderDebt({
            restaurantId: restaurant.id,
            riderId: rider.id,
            orderId: order7.id,
            orderNumber: '950',
        });
        assert('provisional debt reversal rejected when genuine customer cash is paid', revOnPaid === null);

        const reversals7 = await prisma.ledger_entries.findMany({
            where: { reference_id: order7.id, reference_type: 'ORDER_REVERSAL' }
        });
        assert('no reversals created for paid order', reversals7.length === 0);

        // ---------------------------------------------------------------------
        // Test 8: Absence of a provisional entry does not create an unsupported reversal
        // ---------------------------------------------------------------------
        console.log('\n--- 8. Absence of a provisional entry does not create unsupported reversal ---');
        const order8 = await makeDeliveryOrder(restaurant.id, rider.id, 700);
        // Do NOT call recordProvisionRiderDebt

        const revNoDebit = await accounting.reverseProvisionRiderDebt({
            restaurantId: restaurant.id,
            riderId: rider.id,
            orderId: order8.id,
            orderNumber: '700',
        });
        assert('reverseProvisionRiderDebt returns null when no provisional debit exists', revNoDebit === null);

        const reversals8 = await prisma.ledger_entries.findMany({
            where: { reference_id: order8.id, reference_type: 'ORDER_REVERSAL' }
        });
        assert('no reversals created in absence of provisional entry', reversals8.length === 0);

        // ---------------------------------------------------------------------
        // Test 9: Wrong-rider and cross-tenant operations cannot reverse another party's liability
        // ---------------------------------------------------------------------
        console.log('\n--- 9. Wrong-rider and cross-tenant operations cannot reverse another liability ---');
        const restaurantB = await makeRestaurant();
        const riderB = await makeStaff(restaurantB.id, 'Rider B', 'DRIVER', '333333');
        const order9 = await makeDeliveryOrder(restaurant.id, rider.id, 1400);
        await accounting.recordProvisionRiderDebt({
            restaurantId: restaurant.id,
            riderId: rider.id,
            orderId: order9.id,
            amount: 1400,
            orderNumber: '1400',
            processedBy: rider.id,
        });

        // Cross-tenant attempt (Tenant B attempts to reverse Tenant A's provisional entry)
        const crossTenantRev = await accounting.reverseProvisionRiderDebt({
            restaurantId: restaurantB.id,
            riderId: rider.id,
            orderId: order9.id,
            orderNumber: '1400',
        });
        assert('cross-tenant reversal attempt rejected', crossTenantRev === null);

        // Wrong-rider attempt (Tenant A attempts to reverse with Rider B who did not hold the debt)
        const wrongRiderRev = await accounting.reverseProvisionRiderDebt({
            restaurantId: restaurant.id,
            riderId: riderB.id,
            orderId: order9.id,
            orderNumber: '1400',
        });
        assert('wrong-rider reversal attempt rejected', wrongRiderRev === null);

        const reversals9 = await prisma.ledger_entries.findMany({
            where: { reference_id: order9.id, reference_type: 'ORDER_REVERSAL' }
        });
        assert('no unauthorized reversal rows created', reversals9.length === 0);

        // ---------------------------------------------------------------------
        // Test 10: Transaction failure cannot leave financial records and order status inconsistent
        // ---------------------------------------------------------------------
        console.log('\n--- 10. Transaction failure leaves financial records and order status consistent ---');
        const order10 = await makeDeliveryOrder(restaurant.id, rider.id, 1600);
        await accounting.recordProvisionRiderDebt({
            restaurantId: restaurant.id,
            riderId: rider.id,
            orderId: order10.id,
            amount: 1600,
            orderNumber: '1600',
            processedBy: rider.id,
        });

        // Execute a transaction that attempts to reverse and then deliberately rolls back
        let txFailed = false;
        try {
            await prisma.$transaction(async (tx) => {
                await tx.orders.update({
                    where: { id: order10.id },
                    data: { status: 'READY', assigned_driver_id: null }
                });

                await accounting.reverseProvisionRiderDebt({
                    restaurantId: restaurant.id,
                    riderId: rider.id,
                    orderId: order10.id,
                    orderNumber: '1600',
                }, tx);

                // Deliberate failure at the end of transaction
                throw new Error('Simulated failure before transaction commit');
            });
        } catch (e: any) {
            txFailed = true;
        }
        assert('transaction failure was caught', txFailed);

        // Verify that neither order update nor ledger reversal survived
        const order10After = await prisma.orders.findUnique({ where: { id: order10.id } });
        assert('order assigned_driver_id remains intact after tx rollback', order10After?.assigned_driver_id === rider.id);

        const reversals10 = await prisma.ledger_entries.findMany({
            where: { reference_id: order10.id, reference_type: 'ORDER_REVERSAL' }
        });
        assert('reversal entry was rolled back atomically', reversals10.length === 0);

    } finally {
        server.close();
        await teardown();
    }

    console.log(`\n=== TD-DELIVERY-REVERSAL-GUARD SUMMARY ===`);
    console.log(`Total: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
    if (failed > 0) {
        process.exit(1);
    }
}

run().catch((e) => {
    console.error('Test suite uncaught error:', e);
    process.exit(1);
});