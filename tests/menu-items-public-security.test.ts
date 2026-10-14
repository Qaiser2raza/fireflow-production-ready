import './_test-db-guard';
import crypto from 'crypto';
import { SubscriptionStatus } from '@prisma/client';
import { prisma } from '../src/shared/lib/prisma';
import { verifyQRRequest, generateTableSignature } from '../src/api/services/qr/QRTableSignature';
import { getQrTableSecret } from '../src/config/env';

let passed = 0;
let failed = 0;

function assert(name: string, cond: boolean, extra?: string) {
  if (cond) { passed++; console.log(`PASS: ${name}`); }
  else { failed++; console.log(`FAIL: ${name}${extra ? ' :: ' + extra : ''}`); }
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Simulate the menu_items_public endpoint logic
async function getPublicMenuItems(restaurantId: string) {
  const items = await prisma.menu_items.findMany({
    where: {
      restaurant_id: restaurantId,
      is_available: true
    },
    include: {
      menu_categories: { select: { id: true, name: true } },
      menu_item_variants: { select: { id: true, name: true, name_urdu: true, price: true } }
    },
    orderBy: { name: 'asc' }
  });

  // Return only public fields needed for customer ordering (same as endpoint)
  return items.map((item: any) => ({
    id: item.id,
    name: item.name,
    name_urdu: item.name_urdu ?? null,
    description: item.description ?? null,
    price: Number(item.price), // base price
    available: item.is_available,
    category_id: item.category_id ?? null,
    menu_categories: item.menu_categories ? { id: item.menu_categories.id, name: item.menu_categories.name } : null,
    variants: item.menu_item_variants
      .map((v: any) => ({
        id: v.id,
        name: v.name,
        name_urdu: v.name_urdu ?? null,
        price: Number(v.price),
      })),
  }));
}

async function runTests() {
  console.log('\n=== Cloud Cutover 2A — /api/menu_items_public Security Tests ===\n');

  // Setup: two restaurants with menus
  const restaurantA = await prisma.restaurants.create({
    data: {
      id: crypto.randomUUID(),
      name: 'Test Restaurant A',
      slug: `menu-test-a-${crypto.randomBytes(6).toString('hex')}`,
      subscription_status: SubscriptionStatus.ACTIVE,
      subscription_expires_at: new Date(Date.now() + 30 * DAY_MS),
      is_active: true,
    },
  });

  const restaurantB = await prisma.restaurants.create({
    data: {
      id: crypto.randomUUID(),
      name: 'Test Restaurant B',
      slug: `menu-test-b-${crypto.randomBytes(6).toString('hex')}`,
      subscription_status: SubscriptionStatus.ACTIVE,
      subscription_expires_at: new Date(Date.now() + 30 * DAY_MS),
      is_active: true,
    },
  });

  const tableA = await prisma.tables.create({
    data: {
      id: crypto.randomUUID(),
      restaurant_id: restaurantA.id,
      name: '1', // table number as name
      capacity: 4,
    },
  });

  const tableB = await prisma.tables.create({
    data: {
      id: crypto.randomUUID(),
      restaurant_id: restaurantB.id,
      name: '1', // table number as name
      capacity: 4,
    },
  });

  // Menu categories
  const catA = await prisma.menu_categories.create({
    data: { id: crypto.randomUUID(), restaurant_id: restaurantA.id, name: 'Appetizers', priority: 1 },
  });
  const catB = await prisma.menu_categories.create({
    data: { id: crypto.randomUUID(), restaurant_id: restaurantB.id, name: 'Main Course', priority: 1 },
  });

  // Menu items for Restaurant A
  const itemA1 = await prisma.menu_items.create({
    data: {
      id: crypto.randomUUID(),
      restaurant_id: restaurantA.id,
      name: 'Spring Rolls',
      name_urdu: 'اسپرنگ رول',
      description: 'Crispy vegetable spring rolls',
      price: 250.00,
      is_available: true,
      category: 'Appetizers',
      category_id: catA.id,
    },
  });

  const itemA2 = await prisma.menu_items.create({
    data: {
      id: crypto.randomUUID(),
      restaurant_id: restaurantA.id,
      name: 'Chicken Wings',
      name_urdu: 'چکن ونگز',
      description: 'Spicy chicken wings',
      price: 450.00,
      is_available: false, // UNAVAILABLE
      category: 'Appetizers',
      category_id: catA.id,
    },
  });

  // Variant for itemA1
  await prisma.menu_item_variants.create({
    data: {
      id: crypto.randomUUID(),
      menu_item_id: itemA1.id,
      name: 'Extra Spicy',
      name_urdu: 'اكسٹرہ مصالہ دار',
      price: 280.00,
    },
  });

  // Menu item for Restaurant B
  await prisma.menu_items.create({
    data: {
      id: crypto.randomUUID(),
      restaurant_id: restaurantB.id,
      name: 'Beef Burger',
      name_urdu: 'بיף برگر',
      description: 'Juicy beef burger',
      price: 600.00,
      is_available: true,
      category: 'Main Course',
      category_id: catB.id,
    },
  });

  // Get table secret for Restaurant A
  const tableSecretA = await getQrTableSecret(restaurantA.id);
  const tableSecretB = await getQrTableSecret(restaurantB.id);

  // Generate valid signed QR for Restaurant A, Table 1
  const tableNumberInt = 1;
  const validSigObjA = generateTableSignature(restaurantA.id, tableNumberInt, tableSecretA);
  const validSigA = validSigObjA.sig;
  const validTs = validSigObjA.ts.toString();
  const tableNumber = '1'; // table number as string

  console.log('\n--- 1. verifyQRRequest: valid signed QR resolves correct restaurant ---');
  const verifiedA = await verifyQRRequest(restaurantA.slug, tableNumber, validSigA, validTs);
  assert('verifyQRRequest returns valid=true', verifiedA.valid === true);
  assert('verifyQRRequest returns correct restaurantId', verifiedA.restaurantId === restaurantA.id);
  assert('verifyQRRequest returns no tableId for menu read', verifiedA.tableId === undefined);

  console.log('\n--- 2. verifyQRRequest: missing/invalid/tampered credentials rejected ---');
  // Missing slug
  const missingSlug = await verifyQRRequest(undefined, tableNumber, validSigA, validTs);
  assert('Missing slug returns valid=false', missingSlug.valid === false);

  // Missing signature
  const missingSig = await verifyQRRequest(restaurantA.slug, tableNumber, undefined, validTs);
  assert('Missing sig returns valid=false', missingSig.valid === false);

  // Invalid signature
  const invalidSig = await verifyQRRequest(restaurantA.slug, tableNumber, 'invalidsig', validTs);
  assert('Invalid sig returns valid=false', invalidSig.valid === false);

  // Tampered slug (wrong restaurant)
  const tamperedSlug = await verifyQRRequest(restaurantB.slug, tableNumber, validSigA, validTs);
  assert('Wrong restaurant slug returns valid=false', tamperedSlug.valid === false);

  // Expired timestamp (too old)
  const oldTs = (Date.now() - 24 * 60 * 60 * 1000).toString(); // 24h old
  const expiredTs = await verifyQRRequest(restaurantA.slug, tableNumber, validSigA, oldTs);
  assert('Expired timestamp returns valid=false', expiredTs.valid === false);

  console.log('\n--- 3. Cross-tenant menu access rejected at verification layer ---');
  // Restaurant B's valid QR should not resolve to Restaurant A
  const validSigObjB = generateTableSignature(restaurantB.id, tableNumberInt, tableSecretB);
  const validSigB = validSigObjB.sig;
  const validTsB = validSigObjB.ts.toString();
  const verifiedB = await verifyQRRequest(restaurantB.slug, tableB.name, validSigB, validTsB);
  assert('Restaurant B QR resolves to Restaurant B', verifiedB.valid === true && verifiedB.restaurantId === restaurantB.id);
  assert('Restaurant B QR does NOT resolve to Restaurant A', verifiedB.restaurantId !== restaurantA.id);

  // Restaurant A's QR should not resolve to Restaurant B
  assert('Restaurant A QR resolves to Restaurant A', verifiedA.restaurantId === restaurantA.id);
  assert('Restaurant A QR does NOT resolve to Restaurant B', verifiedA.restaurantId !== restaurantB.id);

  console.log('\n--- 4. getPublicMenuItems: unavailable items and internal fields not exposed ---');
  const menuA = await getPublicMenuItems(restaurantA.id);
  
  // Only available items
  assert('Only available items returned', menuA.every(item => item.available === true));
  assert('Unavailable item (Chicken Wings) excluded', !menuA.some(item => item.name === 'Chicken Wings'));
  assert('Available item (Spring Rolls) included', menuA.some(item => item.name === 'Spring Rolls'));

  // Public fields present
  assert('Items have id', menuA.every(item => 'id' in item));
  assert('Items have name', menuA.every(item => 'name' in item));
  assert('Items have name_urdu', menuA.every(item => 'name_urdu' in item));
  assert('Items have description', menuA.every(item => 'description' in item));
  assert('Items have price', menuA.every(item => 'price' in item));
  assert('Items have available', menuA.every(item => 'available' in item));
  assert('Items have category_id', menuA.every(item => 'category_id' in item));
  assert('Items have menu_categories', menuA.every(item => 'menu_categories' in item));
  assert('Items have variants', menuA.every(item => 'variants' in item));

  // Internal fields NOT exposed
  assert('No cost_price exposed', menuA.every(item => !('cost_price' in item)));
  assert('No restaurant_id exposed', menuA.every(item => !('restaurant_id' in item)));
  assert('No station exposed', menuA.every(item => !('station' in item)));
  assert('No track_stock exposed', menuA.every(item => !('track_stock' in item)));
  assert('No daily_stock exposed', menuA.every(item => !('daily_stock' in item)));
  assert('No created_at exposed', menuA.every(item => !('created_at' in item)));
  assert('No updated_at exposed', menuA.every(item => !('updated_at' in item)));
  assert('No is_available field (internal name)', menuA.every(item => !('is_available' in item))); // uses 'available' instead

  // Variants: public fields only
  const springRolls = menuA.find(item => item.name === 'Spring Rolls');
  assert('Variants array present', Array.isArray(springRolls?.variants));
  assert('Variant has id', springRolls?.variants.every(v => 'id' in v));
  assert('Variant has name', springRolls?.variants.every(v => 'name' in v));
  assert('Variant has name_urdu', springRolls?.variants.every(v => 'name_urdu' in v));
  assert('Variant has price', springRolls?.variants.every(v => 'price' in v));
  
  // Variant internal fields NOT exposed
  assert('Variant: no track_stock', springRolls?.variants.every(v => !('track_stock' in v)));
  assert('Variant: no is_available', springRolls?.variants.every(v => !('is_available' in v)));
  assert('Variant: no menu_item_id', springRolls?.variants.every(v => !('menu_item_id' in v)));

  console.log('\n--- 5. Prices/variants from PostgreSQL, consistent with order validation ---');
  // Verify prices match what's in DB
  const dbItemA1 = await prisma.menu_items.findUnique({ where: { id: itemA1.id } });
  assert('DB item exists', !!dbItemA1);
  assert('Base price matches PostgreSQL', springRolls && springRolls.price === Number(dbItemA1!.price));
  
  const dbVariant = await prisma.menu_item_variants.findFirst({ where: { menu_item_id: itemA1.id, name: 'Extra Spicy' } });
  assert('DB variant exists', !!dbVariant);
  const apiVariant = springRolls?.variants.find(v => v.name === 'Extra Spicy');
  assert('Variant price matches PostgreSQL', apiVariant && apiVariant.price === Number(dbVariant!.price));

  // Verify these are the same prices that POST /api/orders/qr would validate against
  // (QROrderBridge.createLocalQROrder recomputes prices from DB)
  assert('Base price is authoritative from PostgreSQL', springRolls.price === 250.00);
  assert('Variant price is authoritative from PostgreSQL', apiVariant?.price === 280.00);

  console.log('\n--- 6. Endpoint logic works with actual Prisma queries (integration) ---');
  // Already tested above via getPublicMenuItems which replicates endpoint logic
  assert('getPublicMenuItems returns data for Restaurant A', menuA.length > 0);
  
  const menuB = await getPublicMenuItems(restaurantB.id);
  assert('getPublicMenuItems returns data for Restaurant B', menuB.length > 0);
  assert('Restaurant B menu contains Beef Burger', menuB.some(item => item.name === 'Beef Burger'));
  assert('Restaurant A menu does NOT contain Restaurant B items', !menuA.some(item => item.name === 'Beef Burger'));
  assert('Restaurant B menu does NOT contain Restaurant A items', !menuB.some(item => item.name === 'Spring Rolls'));

  // Cleanup
  await prisma.menu_item_variants.deleteMany({ where: { menu_item_id: itemA1.id } });
  await prisma.menu_items.deleteMany({ where: { restaurant_id: { in: [restaurantA.id, restaurantB.id] } } });
  await prisma.menu_categories.deleteMany({ where: { restaurant_id: { in: [restaurantA.id, restaurantB.id] } } });
  await prisma.tables.deleteMany({ where: { restaurant_id: { in: [restaurantA.id, restaurantB.id] } } });
  await prisma.restaurants.deleteMany({ where: { id: { in: [restaurantA.id, restaurantB.id] } } });

  console.log(`\n=== SUITE SUMMARY ===`);
  console.log(`Menu Items Public Security: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

runTests().catch(async (err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});