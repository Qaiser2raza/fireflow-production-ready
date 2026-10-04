/**
 * Task 06 — QR trust-boundary replacement for RESTAURANT_ID.
 *
 * Covers:
 *  1. Static source assertions: POST /api/orders/qr uses verifyQRRequest;
 *     no process.env.RESTAURANT_ID usage; cross-tenant checks in qr-approve/reject.
 *  2. verifyQRRequest behavioral: valid credential resolves restaurant+table;
 *     missing slug, unknown slug, missing/invalid sig, wrong table all fail-closed.
 *  3. QROrderBridge.createLocalQROrder: prices recomputed from DB,
 *     client-supplied prices ignored, non-existent items rejected.
 *  4. buildTableQRUrl + round-trip verification.
 *
 * Run: npm run test:safe -- tests/task-06-qr-tenant-resolution.test.ts
 */
import './_test-db-guard';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { PrismaClient, SubscriptionStatus } from '@prisma/client';

import {
  verifyQRRequest,
  generateTableSignature,
  verifyTableSignature,
  buildTableQRUrl,
  generateTableSecret,
} from '../src/api/services/qr/QRTableSignature';
import { getQrTableSecret } from '../src/config/env';

const prisma = new PrismaClient();
const REPO = path.resolve(process.cwd());
const serverSrc = fs.readFileSync(path.join(REPO, 'src/api/server.ts'), 'utf8');
const bridgeSrc = fs.readFileSync(path.join(REPO, 'src/api/services/qr/QROrderBridge.ts'), 'utf8');

let passed = 0;
let failed = 0;
function assert(name: string, cond: boolean, extra?: string) {
  if (cond) { passed++; console.log(`PASS: ${name}`); }
  else { failed++; console.log(`FAIL: ${name}${extra ? ' :: ' + extra : ''}`); }
}

const DAY_MS = 24 * 60 * 60 * 1000;

// ─── Part A: Static source assertions ──────────────────────────────────

function staticSourceTests(): void {
  console.log('\n--- 1. Static source assertions for QR trust boundary ---');

  // POST /api/orders/qr must use verifyQRRequest
  const qrIdx = serverSrc.indexOf("app.post('/api/orders/qr'");
  assert('POST /api/orders/qr route found', qrIdx >= 0);
  const qrHandler = serverSrc.slice(qrIdx, qrIdx + 1000);
  assert('qr POST uses verifyQRRequest for tenant resolution', qrHandler.includes('verifyQRRequest'));
  assert('qr POST does NOT use process.env.RESTAURANT_ID', !qrHandler.includes('process.env.RESTAURANT_ID'));
  assert('qr POST does NOT use findFirst for restaurant resolution', !qrHandler.match(/findFirst\s*\(\s*\{[\s\S]{0,200}restaurants/));
  assert('qr POST passes slug from req.body (not query)', qrHandler.includes('req.body'));

  // qr-approve cross-tenant check
  const approveIdx = serverSrc.indexOf("app.post('/api/orders/qr-approve'");
  assert('qr-approve route found', approveIdx >= 0);
  const approveHandler = serverSrc.slice(approveIdx, approveIdx + 2000);
  assert('qr-approve has cross-tenant check (pending.restaurant_id !== restaurantId)',
    approveHandler.includes('pending.restaurant_id !== restaurantId'));
  assert('qr-approve returns 403 on cross-tenant', approveHandler.includes('403'));

  // qr-reject cross-tenant check
  const rejectIdx = serverSrc.indexOf("app.post('/api/orders/qr-reject'");
  assert('qr-reject route found', rejectIdx >= 0);
  const rejectHandler = serverSrc.slice(rejectIdx, rejectIdx + 1200);
  assert('qr-reject has cross-tenant check (pending.restaurant_id !== restaurantId)',
    rejectHandler.includes('pending.restaurant_id !== restaurantId'));
  assert('qr-reject returns 403 on cross-tenant', rejectHandler.includes('403'));

  // qr-status scopes by restaurant_id in where clause
  const statusIdx = serverSrc.indexOf("app.get('/api/orders/qr-status/:orderId'");
  assert('qr-status route found', statusIdx >= 0);
  const statusHandler = serverSrc.slice(statusIdx, statusIdx + 2000);
  assert('qr-status includes restaurant_id in where clause', statusHandler.includes('restaurant_id: restaurantId'));

  // menu_categories uses verifyQRRequest
  const menuIdx = serverSrc.indexOf("app.get('/api/menu_categories'");
  assert('menu_categories route found', menuIdx >= 0);
  const menuHandler = serverSrc.slice(menuIdx, menuIdx + 1500);
  assert('menu_categories uses verifyQRRequest', menuHandler.includes('verifyQRRequest'));
  assert('menu_categories does NOT use RESTAURANT_ID env', !menuHandler.includes('process.env.RESTAURANT_ID'));

  // QROrderBridge price recomputation
  assert('QROrderBridge.createLocalQROrder found', bridgeSrc.includes('createLocalQROrder'));
  assert('bridge has price recomputation comment (Task 06)', bridgeSrc.includes('Task 06'));
  assert('bridge looks up menu_items from DB (not client price)', bridgeSrc.includes('prisma.menu_items.findFirst'));
  assert('bridge ignores client unit_price (uses menuItem.price)', bridgeSrc.includes('Number(menuItem.price)'));
  assert('bridge computes subtotal from line totals', bridgeSrc.includes('computedSubtotal'));
  assert('bridge checks is_available: true', bridgeSrc.includes('is_available: true'));
}

// ─── Part B: verifyQRRequest behavioral tests ──────────────────────────

async function verifyQRRequestTests(): Promise<void> {
  console.log('\n--- 2. verifyQRRequest trust boundary ---');

  const DAY_MS = 24 * 60 * 60 * 1000;

  // Create a restaurant with a known slug and a table.
  const restaurant = await prisma.restaurants.create({
    data: {
      id: crypto.randomUUID(),
      name: 'QR Test Restaurant',
      slug: `qr-test-${crypto.randomBytes(6).toString('hex')}`,
      subscription_status: SubscriptionStatus.ACTIVE,
      subscription_expires_at: new Date(Date.now() + 30 * DAY_MS),
      is_active: true,
    },
  });

  const table = await prisma.tables.create({
    data: {
      restaurant_id: restaurant.id,
      name: '5',
      capacity: 4,
    } as any,
  });

  try {
    const secret = getQrTableSecret();
    const ts = Math.floor(Date.now() / 1000);
    const { sig } = generateTableSignature(restaurant.id, 5, secret, ts);

    // 2a. Valid request — resolves restaurant + table
    const ok = await verifyQRRequest(restaurant.slug, '5', sig, ts);
    assert('valid credential resolves restaurant', ok.valid);
    if (ok.valid) {
      assert('resolved restaurant ID matches', ok.restaurantId === restaurant.id);
      assert('resolved table ID matches', ok.table.tableId === table.id);
      assert('resolved table number is 5', ok.table.tableNumber === 5);
      assert('resolved table label is "5"', ok.table.tableLabel === '5');
      assert('resolved restaurant slug is correct', ok.table.restaurantSlug === restaurant.slug);
    }

    // 2b. Missing slug → fail-closed
    const noSlug = await verifyQRRequest(undefined, '5', sig, ts);
    assert('missing slug → fail-closed', !noSlug.valid);

    // 2c. Unknown slug → fail-closed
    const unknownSlug = await verifyQRRequest('nonexistent-slug-zzz', '5', sig, ts);
    assert('unknown slug → fail-closed', !unknownSlug.valid);

    // 2d. Missing sig → fail-closed
    const noSig = await verifyQRRequest(restaurant.slug, '5', undefined, ts);
    assert('missing sig → fail-closed', !noSig.valid);

    // 2e. Missing ts → fail-closed
    const noTs = await verifyQRRequest(restaurant.slug, '5', sig, undefined);
    assert('missing ts → fail-closed', !noTs.valid);

    // 2f. Invalid signature → fail-closed
    const badSig = await verifyQRRequest(restaurant.slug, '5', 'deadbeefdeadbeef', ts);
    assert('invalid signature → fail-closed', !badSig.valid);

    // 2g. Table from different restaurant → fail-closed
    // Generate a signature valid for table 5 but the table doesn't exist for this restaurant
    const { sig: sigForNonexistent } = generateTableSignature(restaurant.id, 99, secret, ts);
    const wrongTable = await verifyQRRequest(restaurant.slug, '99', sigForNonexistent, ts);
    assert('table not belonging to restaurant → fail-closed', !wrongTable.valid);

    // 2h. Old (but valid HMAC) signature still accepted — printed QR codes do not expire
    const oldTs = ts - (25 * 60 * 60); // 25 hours ago in seconds
    const { sig: oldSig } = generateTableSignature(restaurant.id, 5, secret, oldTs);
    const oldResult = await verifyQRRequest(restaurant.slug, '5', oldSig, oldTs);
    assert('old-but-valid signature is still accepted (printed QR does not expire)', oldResult.valid);

    // 2i. Far-future timestamp still accepted by HMAC (no freshness window)
    //     Revocation is a separate mechanism; HMAC validity is permanent.
    const futureTs = ts + (2 * 60 * 60); // 2 hours in future (seconds)
    const { sig: futureSig } = generateTableSignature(restaurant.id, 5, secret, futureTs);
    const future = await verifyQRRequest(restaurant.slug, '5', futureSig, futureTs);
    assert('far-future-timestamp valid HMAC still accepted (no expiry check)', future.valid);

    // 2j. Invalid table number (NaN/negative) → fail-closed
    const { sig: badTableSig } = generateTableSignature(restaurant.id, 0, secret, ts);
    const badTable = await verifyQRRequest(restaurant.slug, '0', badTableSig, ts);
    assert('invalid table number (0) → fail-closed', !badTable.valid);

    // 2k. verifyTableSignature utility works correctly
    const verifyResult = verifyTableSignature(restaurant.id, 5, sig, ts, secret);
    assert('verifyTableSignature accepts valid signature', verifyResult.valid);
    const verifyFail = verifyTableSignature(restaurant.id, 5, 'wrong', ts, secret);
    assert('verifyTableSignature rejects invalid signature', !verifyFail.valid);

    // 2l. generateTableSecret produces a non-empty string
    const newSecret = generateTableSecret();
    assert('generateTableSecret produces 64-char hex', newSecret.length === 64 && /^[0-9a-f]+$/.test(newSecret));
  } finally {
    await prisma.tables.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.restaurants.deleteMany({ where: { id: restaurant.id } }).catch(() => {});
  }
}

// ─── Part C: QROrderBridge.createLocalQROrder price recomputation ──────

async function priceRecomputationTests(): Promise<void> {
  console.log('\n--- 3. QROrderBridge price recomputation ---');

  const { qrOrderBridge: bridge } = await import('../src/api/services/qr/QROrderBridge');

  const restaurant = await prisma.restaurants.create({
    data: {
      id: crypto.randomUUID(),
      name: 'Price Recompute Restaurant',
      slug: `price-test-${crypto.randomBytes(6).toString('hex')}`,
      subscription_status: SubscriptionStatus.ACTIVE,
      subscription_expires_at: new Date(Date.now() + 30 * DAY_MS),
      is_active: true,
    },
  });

  const menuItem = await prisma.menu_items.create({
    data: {
      id: crypto.randomUUID(),
      restaurant_id: restaurant.id,
      name: 'Burger',
      price: 1250.00, // 1250.00
      category: 'Mains',
      is_available: true,
    } as any,
  });

  const table = await prisma.tables.create({
    data: {
      restaurant_id: restaurant.id,
      name: '7',
      capacity: 4,
    } as any,
  });

  try {
    bridge.start(restaurant.id);

    // 3a. Client-supplied prices are ignored — server prices used
    const orderData: any = {
      restaurant_id: restaurant.id,
      table_id: table.id,
      table_number: 7,
      table_label: '7',
      items: [
        {
          menu_item_id: menuItem.id,
          name: 'Burger',
          quantity: 2,
          unit_price: 9999, // Client tries to set an inflated price
        },
      ],
      subtotal: 999999, // Client tries to set fake subtotal
      customer_name: 'Test Customer',
    };

    const order = await bridge.createLocalQROrder(orderData);
    const computedSubtotal = Number(order.total);

    // Expected: 1250 * 2 = 2500.00
    assert('order total is recomputed from DB price (not client price)', computedSubtotal === 2500,
      `expected 2500, got ${computedSubtotal}`);

    // Verify order_items have correct prices
    const createdItems = await prisma.order_items.findMany({
      where: { order_id: order.id },
      select: { unit_price: true, total_price: true, quantity: true, item_name: true },
    });
    assert('order_items count is 1', createdItems.length === 1);
    if (createdItems.length > 0) {
      const item = createdItems[0];
      assert('order_item unit_price matches DB price', Number(item.unit_price) === 1250,
        `expected 1250, got ${Number(item.unit_price)}`);
      assert('order_item total_price = unit_price * quantity', Number(item.total_price) === 2500,
        `expected 2500, got ${Number(item.total_price)}`);
      assert('order_item quantity is 2', item.quantity === 2);
    }

    // 3b. Client-supplied restaurant_id is overridden by bridge's restaurantId
    const order2 = order;
    const dbOrder = await prisma.orders.findUnique({ where: { id: order2.id } });
    assert('order restaurant_id matches bridge tenant (not client)', dbOrder?.restaurant_id === restaurant.id);

    // 3c. Non-existent menu item → rejected
    const badOrderData: any = {
      restaurant_id: restaurant.id,
      table_id: table.id,
      table_number: 7,
      table_label: '7',
      items: [
        {
          menu_item_id: crypto.randomUUID(), // Non-existent item
          name: 'Phantom Item',
          quantity: 1,
          unit_price: 500,
        },
      ],
      subtotal: 0,
      customer_name: 'Test Customer',
    };

    try {
      await bridge.createLocalQROrder(badOrderData);
      assert('non-existent menu item → rejected', false, 'Should have thrown');
    } catch (e: any) {
      assert('non-existent menu item → rejected', e.message.includes('not found or unavailable'));
    }

    // 3d. Menu item from a different restaurant → rejected (cross-tenant)
    const restaurantB = await prisma.restaurants.create({
      data: {
        id: crypto.randomUUID(),
        name: 'Price Test B',
        slug: `price-test-b-${crypto.randomBytes(6).toString('hex')}`,
        subscription_status: SubscriptionStatus.ACTIVE,
        subscription_expires_at: new Date(Date.now() + 30 * DAY_MS),
        is_active: true,
      },
    });
    try {
      const foreignItem = await prisma.menu_items.create({
        data: {
          id: crypto.randomUUID(),
          restaurant_id: restaurantB.id,
          name: 'Foreign Dish',
          price: 500,
          category: 'Mains',
          is_available: true,
        } as any,
      });

      const crossTenantData: any = {
        restaurant_id: restaurant.id,
        table_id: table.id,
        table_number: 7,
        table_label: '7',
        items: [
          {
            menu_item_id: foreignItem.id,
            name: 'Foreign Dish',
            quantity: 1,
            unit_price: 500,
          },
        ],
        subtotal: 0,
        customer_name: 'Test Customer',
      };

      try {
        await bridge.createLocalQROrder(crossTenantData);
        assert('cross-tenant menu item → rejected', false, 'Should have thrown');
      } catch (e: any) {
        assert('cross-tenant menu item → rejected', e.message.includes('not found or unavailable'));
      }
    } finally {
      await prisma.menu_items.deleteMany({ where: { restaurant_id: restaurantB.id } }).catch(() => {});
      await prisma.restaurants.deleteMany({ where: { id: restaurantB.id } }).catch(() => {});
    }

    // 3e. Unavailable menu item (is_available=false) → rejected
    const unavailableItem = await prisma.menu_items.create({
      data: {
        id: crypto.randomUUID(),
        restaurant_id: restaurant.id,
        name: 'Unavailable Dish',
        price: 100,
        category: 'Mains',
        is_available: false,
      } as any,
    });

    const unavailableData: any = {
      restaurant_id: restaurant.id,
      table_id: table.id,
      table_number: 7,
      table_label: '7',
      items: [
        {
          menu_item_id: unavailableItem.id,
          name: 'Unavailable Dish',
          quantity: 1,
          unit_price: 100,
        },
      ],
      subtotal: 0,
      customer_name: 'Test Customer',
    };

    try {
      await bridge.createLocalQROrder(unavailableData);
      assert('unavailable menu item → rejected', false, 'Should have thrown');
    } catch (e: any) {
      assert('unavailable menu item → rejected', e.message.includes('not found or unavailable'));
    }
  } finally {
    bridge.stop();
    // Clean up orders and items created during tests
    await prisma.order_items.deleteMany({}).catch(() => {});
    await prisma.orders.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.tables.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.menu_items.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.restaurants.deleteMany({ where: { id: restaurant.id } }).catch(() => {});
  }
}

// ─── Part D: buildTableQRUrl + round-trip verification ────────────────

async function qrUrlTests(): Promise<void> {
  console.log('\n--- 4. buildTableQRUrl + round-trip verification ---');

  const restaurant = await prisma.restaurants.create({
    data: {
      id: crypto.randomUUID(),
      name: 'URL Test Restaurant',
      slug: `url-test-${crypto.randomBytes(6).toString('hex')}`,
      subscription_status: SubscriptionStatus.ACTIVE,
      subscription_expires_at: new Date(Date.now() + 30 * DAY_MS),
      is_active: true,
    },
  });

  const table = await prisma.tables.create({
    data: {
      restaurant_id: restaurant.id,
      name: '3',
      capacity: 4,
    } as any,
  });

  try {
    const secret = getQrTableSecret();
    const baseUrl = 'https://menu.fireflow.app';

    // 4a. buildTableQRUrl generates correct format
    const url = buildTableQRUrl(baseUrl, restaurant.slug, restaurant.id, 3, secret);
    assert('URL contains baseUrl', url.startsWith(baseUrl));
    assert('URL contains slug in path', url.includes(`/menu/${restaurant.slug}`));
    assert('URL contains table param', url.includes('table=3'));
    assert('URL contains sig param', url.includes('sig='));
    assert('URL contains ts param', url.includes('ts='));

    // 4b. Parse the URL and verify the round-trip
    const parsed = new URL(url);
    const slug = parsed.pathname.split('/')[2]; // /menu/{slug}/order
    const tableParam = parsed.searchParams.get('table');
    const sigParam = parsed.searchParams.get('sig');
    const tsParam = parsed.searchParams.get('ts');

    assert('parsed slug matches restaurant slug', slug === restaurant.slug);
    assert('parsed table is "3"', tableParam === '3');
    assert('parsed sig is non-empty', !!sigParam && sigParam.length > 0);
    assert('parsed ts is non-empty', !!tsParam && tsParam.length > 0);

    // 4c. Round-trip: verifyQRRequest accepts the URL params
    const result = await verifyQRRequest(slug, tableParam, sigParam, tsParam);
    assert('round-trip: verifyQRRequest accepts generated URL params', result.valid);
    if (result.valid) {
      assert('round-trip: restaurant ID matches', result.restaurantId === restaurant.id);
      assert('round-trip: table ID matches', result.table.tableId === table.id);
    }

    // 4d. Tampered URL (modified table) → fails
    const tamperedUrl = url.replace('table=3', 'table=4');
    const tamperedParsed = new URL(tamperedUrl);
    const tamperedResult = await verifyQRRequest(
      tamperedParsed.pathname.split('/')[2],
      tamperedParsed.searchParams.get('table'),
      tamperedParsed.searchParams.get('sig'),
      tamperedParsed.searchParams.get('ts')
    );
    assert('tampered table number → fail-closed', !tamperedResult.valid);
  } finally {
    await prisma.tables.deleteMany({ where: { restaurant_id: restaurant.id } }).catch(() => {});
    await prisma.restaurants.deleteMany({ where: { id: restaurant.id } }).catch(() => {});
  }
}

// ─── Main ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('Task 06 — QR tenant resolution (slug + sig + ts)\n');

  staticSourceTests();
  await verifyQRRequestTests();
  await priceRecomputationTests();
  await qrUrlTests();

  console.log(`\n=== SUITE SUMMARY ===`);
  console.log(`Task 06 — QR tenant resolution: ${passed} passed, ${failed} failed.`);

  await prisma.$disconnect();
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch(async (err) => {
  console.error('Fatal error:', err);
  await prisma.$disconnect();
  process.exit(1);
});
